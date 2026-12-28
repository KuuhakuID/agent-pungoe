#!/usr/bin/env node
/**
 * OpenCode → Acode bridge (service API edition).
 *
 * Exposes the official OpenCode background service as an OpenAI-compatible provider.
 * It talks to the same HTTP API as the OpenCode app (Basic auth `opencode:<service password>`),
 * creates one OpenCode session per Acode conversation, sends `/api/session/:id/prompt`, and
 * reads the assistant message back. This path keeps OpenCode's free-tier entitlement; the
 * standalone `opencode run` CLI can hit a different 429 limit.
 *
 * Env: OPENCODE_BRIDGE_PORT (8781), OPENCODE_CWD (cwd), OPENCODE_BRIDGE_MODELS,
 * OPENCODE_BIN, OPENCODE_RUN_TIMEOUT_MS (120000 idle, 3x hard limit).
 */
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { isIP } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

process.env.OPENCODE_CLIENT ||= "desktop";

const execFileAsync = promisify(execFile);
const OPENCODE_ENV = { ...process.env, OPENCODE_CLIENT: "desktop" };
const PORT = Math.max(1, Math.min(Number(process.env.OPENCODE_BRIDGE_PORT) || 8781, 65535));
const CWD = process.env.OPENCODE_CWD || process.cwd();
const MODEL_TIMEOUT = 8_000;
const RUN_TIMEOUT = Math.max(
  10_000, Math.min(3_600_000, Number(process.env.OPENCODE_RUN_TIMEOUT_MS) || 120_000),
);

let models = [];
let modelsAt = 0;
let refreshPromise;
let service;
let lookupFlight;
let restartFlight;
let generation = 0;
const egress = new Map();
let binary;

async function openCodeBin() {
  if (binary) return binary;
  const dirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const name of [
    process.env.OPENCODE_BIN, "opencode",
    path.join(process.env.HOME || os.homedir(), ".opencode/bin/opencode"),
    "/usr/local/bin/opencode", "/usr/bin/opencode",
  ]) {
    if (!name) continue;
    const paths = name.includes("/") || name.includes(path.sep)
      ? [name]
      : dirs.map((dir) => path.join(dir, name));
    for (const file of paths) {
      const candidate = path.resolve(CWD, file);
      try {
        await access(candidate, constants.X_OK);
        if ((await stat(candidate)).isFile()) return (binary = candidate);
      } catch {
        // Continue through the executable search path.
      }
    }
  }
  const message = "OpenCode executable not found. Set OPENCODE_BIN or install opencode on PATH.";
  console.error(message);
  throw new Error(message);
}

const FALLBACK_FREE_MODELS = [
  "opencode/big-pickle",
  "opencode/deepseek-v4.1-flash-free",
  "opencode/flint-v1.1-free",
  "opencode/hy4-flash-free",
  "opencode/iceman-free",
  "opencode/mimo-v2.6-flash-free",
  "opencode/muse-ember-1.1-free",
  "opencode/nemotron-3.5-lightning-free",
  "opencode/nemotron-3.5-super-vl-free",
  "opencode/subq-savant-1.4-free",
];
models = [...FALLBACK_FREE_MODELS];
modelsAt = Date.now();

function isFreeModel(id) {
  return id === "opencode/big-pickle" || (id.startsWith("opencode/") && id.includes("-free"));
}

async function loadModels(force = false) {
  if (!force && models.length && Date.now() - modelsAt < 5 * 60_000) return models;
  if (refreshPromise) return refreshPromise;
  const override = String(process.env.OPENCODE_BRIDGE_MODELS || "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  refreshPromise = (async () => {
    if (override.length) {
      models = override;
      modelsAt = Date.now();
      return models;
    }
    try {
      const { stdout } = await execFileAsync(await openCodeBin(), ["models"], {
        cwd: CWD,
        timeout: MODEL_TIMEOUT,
        maxBuffer: 4 * 1024 * 1024,
        env: OPENCODE_ENV,
      });
      const discovered = [
        ...new Set(
          String(stdout)
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(isFreeModel),
        ),
      ];
      if (discovered.length) models = discovered;
    } catch {
      // Retain the last successful catalog while offline.
    }
    modelsAt = Date.now();
    return models;
  })().finally(() => {
    refreshPromise = undefined;
  });
  return refreshPromise;
}

function basic(password) {
  return "Basic " + Buffer.from(`opencode:${password}`).toString("base64");
}

async function readService(signal, fallbackUrl, restarting = false) {
  signal.throwIfAborted();
  const stateHome = process.env.XDG_STATE_HOME;
  const candidates = [
    stateHome ? path.join(stateHome, "opencode", "service.json") : "",
    process.env.HOME
      ? path.join(process.env.HOME, ".local", "state", "opencode", "service.json")
      : "",
    path.join(os.homedir(), ".local", "state", "opencode", "service.json"),
    process.env.HOME ? path.join(process.env.HOME, ".config", "opencode", "service.json") : "",
    path.join(os.homedir(), ".config", "opencode", "service.json"),
    path.join(CWD, ".local", "state", "opencode", "service.json"),
    path.join(CWD, ".config", "opencode", "service.json"),
    "/public/.local/state/opencode/service.json",
    "/public/.config/opencode/service.json",
    "/root/.local/state/opencode/service.json",
    "/root/.config/opencode/service.json",
  ].filter(Boolean);
  let unauthorized;
  let statusChecked = restarting;
  const seen = new Set();
  for (const file of new Set(candidates)) {
    signal.throwIfAborted();
    try {
      const parsed = JSON.parse(await readFile(file, "utf8"));
      if (typeof parsed?.password !== "string" || !parsed.password.trim()) continue;
      if (!parsed.url && !fallbackUrl && !statusChecked) {
        statusChecked = true;
        const status = await execFileAsync(await openCodeBin(), ["service", "status"], {
          cwd: CWD, timeout: 3000, signal, env: OPENCODE_ENV,
        }).catch((error) => error);
        fallbackUrl = String(status.stdout ?? "").match(/https?:\/\/[^\s]+/)?.[0];
      }
      const local = new URL(parsed.url || fallbackUrl);
      if (!["http:", "https:"].includes(local.protocol) ||
          !["localhost", "127.0.0.1", "[::1]"].includes(local.hostname)) continue;
      const auth = { authorization: basic(parsed.password.trim()), "x-opencode-client": "desktop" };
      const key = local.origin + auth.authorization;
      if (seen.has(key)) continue;
      seen.add(key);
      const info = { url: local.origin, auth, generation };
      const status = await timed(signal, restarting ? 1000 : 1500, async (signal) => {
        const res = await fetch(info.url + "/api/info", { headers: auth, signal, redirect: "error" });
        await res.body?.cancel();
        return res.status;
      });
      if (status >= 200 && status < 300) return info;
      if (status === 401) unauthorized ??= { ...info, unauthorized: true };
    } catch {
      // A malformed URL or stale registration must not mask the next candidate.
      signal.throwIfAborted();
    }
  }
  return unauthorized;
}

export function anySignal(signals) {
  if (typeof AbortSignal.any === "function") return AbortSignal.any(signals);
  const controller = new AbortController();
  const abort = ({ target }) => {
    for (const signal of signals) signal.removeEventListener("abort", abort);
    controller.abort(target.reason);
  };
  for (const signal of signals) {
    if (signal.aborted) {
      abort({ target: signal });
      break;
    }
    signal.addEventListener("abort", abort, { once: true });
  }
  return controller.signal;
}

// End the fallback listeners immediately, including when the body finishes early.
async function timed(signal, ms, task, timeoutError) {
  const timer = new AbortController();
  const id = setTimeout(() => timer.abort(timeoutError ?? new DOMException("Timed out", "TimeoutError")), ms);
  try {
    return await task(anySignal([signal, timer.signal]));
  } catch (error) {
    if (timer.signal.aborted) throw timer.signal.reason;
    throw error;
  } finally {
    clearTimeout(id);
    timer.abort();
  }
}

// A disconnect cancels only this waiter, never another chat's shared lookup/restart.
async function waitForService(flight, signal) {
  signal.throwIfAborted();
  let abort;
  const cancelled = new Promise((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([flight, cancelled]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

async function serviceInfo(signal, stale) {
  signal.throwIfAborted();
  if (restartFlight || lookupFlight) return waitForService(restartFlight || lookupFlight, signal);
  if (service && service !== stale) return service;
  service = undefined;
  lookupFlight = readService(AbortSignal.timeout(10_000), stale?.url).then((info) => {
    if (!info) throw new Error("OpenCode service connection failed.");
    return (service = info);
  }).finally(() => { lookupFlight = undefined; });
  return waitForService(lookupFlight, signal);
}

function restartService(signal, expected) {
  signal.throwIfAborted();
  if (restartFlight) return waitForService(restartFlight, signal);
  if (generation !== expected) return serviceInfo(signal);
  restartFlight = (async () => {
    await lookupFlight?.catch(() => {});
    service = undefined;
    const bin = await openCodeBin();
    let fallbackUrl;
    try {
      const { stdout } = await execFileAsync(bin, ["service", "restart"], {
        cwd: CWD, timeout: 16_000, env: OPENCODE_ENV,
      });
      fallbackUrl = stdout.match(/https?:\/\/[^\s]+/)?.[0];
    } catch {
      // A timed-out CLI can still have started the service.
    }
    const ready = AbortSignal.timeout(5000);
    try {
      while (!ready.aborted) {
        const info = await readService(ready, fallbackUrl, true);
        if (info?.unauthorized) throw Object.assign(new Error("Unauthorized"), { status: 401 });
        if (info) {
          info.generation = ++generation;
          return (service = info);
        }
        await sleep(250, null, { signal: ready });
      }
    } catch (error) {
      if (!ready.aborted) throw error;
    }
    throw Object.assign(new Error("OpenCode service tidak merespons setelah restart."), { status: 503 });
  })().finally(() => { restartFlight = undefined; });
  return waitForService(restartFlight, signal);
}

function retryDelay(headers, body) {
  const ms = headers?.get("retry-after-ms");
  if (ms && Number.isFinite(+ms) && +ms >= 0) return Math.ceil(+ms);
  const retry = headers?.get("retry-after");
  if (retry) {
    if (Number.isFinite(+retry)) return Math.max(0, Math.ceil(+retry * 1000));
    const date = Date.parse(retry);
    if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  }
  const error = body?.error ?? body;
  const value = error?.data?.retryAfterMs ?? error?.retryAfterMs ?? body?.retryAfterMs;
  if (value != null && Number.isFinite(+value) && +value >= 0) return Math.ceil(+value);
  const seconds = error?.data?.retryAfter ?? error?.data?.retry_after ??
    error?.retryAfter ?? error?.retry_after ?? body?.retryAfter ?? body?.retry_after;
  if (seconds != null && Number.isFinite(+seconds) && +seconds >= 0)
    return Math.ceil(+seconds * 1000);
}

function quota(error) {
  return /free usage limit|free-limit|FreeUsageLimitError/i.test(
    [error?.name, error?.type, error?.data?.message, error?.message]
      .filter((value) => typeof value === "string").join(" "),
  );
}

function errorMessage(error, alternate) {
  for (const message of [error?.data?.message, error?.message, error, alternate]) {
    if (typeof message === "string" && message.trim()) return message.slice(0, 1200);
  }
  try {
    const serialized = JSON.stringify(error);
    if (serialized) return serialized.slice(0, 1200);
  } catch {
    // Error objects may not be serializable.
  }
  return "OpenCode gagal tanpa detail.";
}

async function api(pathname, signal, options = {}, run) {
  const request = (info) => timed(signal, 10_000, async (signal) => {
    signal.throwIfAborted();
    if (info.unauthorized) return { res: { status: 401 }, text: "Unauthorized" };
    if (run && options.method === "POST") run.service = info;
    const res = await fetch(info.url + pathname, {
      ...options,
      redirect: "error",
      signal,
      headers: { ...info.auth, "content-type": "application/json" },
    });
    return { res, text: await res.text() };
  });
  let info = await serviceInfo(signal);
  const expected = info.generation;
  let { res, text } = await request(info);
  if (res.status === 401) {
    const fresh = await serviceInfo(signal, info).catch(() => {
      signal.throwIfAborted();
      return info;
    });
    if (fresh.url !== info.url || fresh.auth.authorization !== info.auth.authorization ||
        fresh.generation !== expected || (info.unauthorized && !fresh.unauthorized)) {
      info = fresh;
      ({ res, text } = await request(info));
    }
    if (res.status === 401 && !run?.noReplay && generation === expected) {
      info = await restartService(signal, expected);
      ({ res, text } = await request(info));
    }
    if (res.status === 401 && service === info) service = undefined;
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch { /* Plain-text HTTP errors are handled below. */ }
  if (!res.ok) {
    const detail = json?.error ?? json;
    const message = errorMessage(detail ?? (text || res.statusText), json?.message);
    throw Object.assign(new Error(message), {
      status: res.status,
      type: detail?.type ?? detail?.name ?? json?.type,
      retryAfterMs: retryDelay(res.headers, json),
    });
  }
  return json ?? {};
}

const SESSION_MAP_FILE = path.join(CWD, ".acode", "opencode", "sessions.json");
const SESSION_MAP_VERSION = 3;
const SEED_FILE = path.join(CWD, ".acode", "opencode", "seed-session.json");
let sessionMap;
let entitledSource;
let entitledAt = 0;
let seedLoad;

async function loadSessionMap() {
  if (sessionMap) return sessionMap;
  try {
    const parsed = JSON.parse(await readFile(SESSION_MAP_FILE, "utf8"));
    sessionMap ??=
      parsed?.version === SESSION_MAP_VERSION &&
      parsed.sessions &&
      typeof parsed.sessions === "object"
        ? parsed.sessions
        : {};
  } catch {
    sessionMap ??= {};
  }
  return sessionMap;
}

let mapQueue = Promise.resolve();
function updateSessionMapping(id, entry) {
  const update = mapQueue.then(async () => {
    const map = await loadSessionMap();
    if (entry) map[id] = entry;
    else if (map[id]) delete map[id];
    else return;
    const temp = SESSION_MAP_FILE + "." + randomUUID() + ".tmp";
    try {
      await mkdir(path.dirname(SESSION_MAP_FILE), { recursive: true });
      await writeFile(temp, JSON.stringify({ version: SESSION_MAP_VERSION, sessions: map }, null, 2),
        { encoding: "utf8", flag: "wx" });
      await rename(temp, SESSION_MAP_FILE);
    } catch {
      // The map is a cache. Preserve the last valid file on disk.
      await unlink(temp).catch(() => {});
    }
  });
  mapQueue = update.catch(() => {});
  return update;
}

function isFreeID(id) {
  return id === "big-pickle" || (typeof id === "string" && id.includes("-free"));
}

async function findEntitledSource(signal) {
  if (entitledSource && Date.now() - entitledAt < 60_000) return entitledSource;
  const listing = await api("/api/session?limit=100&order=desc", signal);
  const candidates = (listing.data ?? []).filter(
    (item) =>
      item?.model?.providerID === "opencode" &&
      isFreeID(item.model.id) &&
      (item.outcome === "succeeded" || (!item.outcome && (item.tokens?.output ?? 0) > 0)),
  );
  entitledSource = (candidates.find((item) => (item.tokens?.output ?? 0) > 0) ?? candidates[0])?.id;
  entitledAt = Date.now();
  return entitledSource;
}

async function forkEntitled(sourceId, signal) {
  let firstId = null;
  try {
    const messages = await api(
      `/api/session/${encodeURIComponent(sourceId)}/message?limit=100&order=asc`,
      signal,
    );
    firstId = messages.data?.[0]?.id ?? null;
  } catch (error) {
    if (signal.aborted || ![400, 404].includes(error.status)) throw error;
    // Fork the full history if the first message cannot be read.
  }
  const fork = await api(`/api/session/${encodeURIComponent(sourceId)}/fork`, signal, {
    method: "POST",
    body: JSON.stringify({ before: firstId }),
  });
  return fork?.data?.id;
}

async function setSessionModel(sessionID, modelID, signal) {
  try {
    await api(`/api/session/${encodeURIComponent(sessionID)}/model`, signal, {
      method: "POST",
      body: JSON.stringify({
        model: { id: modelID, providerID: "opencode", variant: "default" },
      }),
    });
  } catch (error) {
    if (signal.aborted || ![400, 404, 422].includes(error.status)) throw error;
    // Keep the inherited source model if switching is not possible.
  }
}

async function importSeedSession(signal) {
  seedLoad ??= readFile(SEED_FILE, "utf8").then(JSON.parse).catch(() => undefined);
  const seedTransfer = await seedLoad;
  if (!seedTransfer?.info?.id) return undefined;
  const seedID = seedTransfer.info.id;
  try {
    await api("/api/experimental/session/import", signal, {
      method: "POST",
      body: JSON.stringify({
        info: seedTransfer.info,
        messages: seedTransfer.messages ?? [],
        location: { directory: CWD },
      }),
    });
  } catch (error) {
    if (signal.aborted || isRetryableError(error) || [401, 429].includes(error.status) || quota(error))
      throw error;
    if (![400, 409, 422].includes(Number(error.status))) {
      try {
        await api(`/api/session/${encodeURIComponent(seedID)}`, signal);
      } catch (missing) {
        if (missing.status !== 404) throw missing;
        return undefined;
      }
    }
  }
  entitledSource = seedID;
  entitledAt = Date.now();
  return seedID;
}

async function ensureSession(id, modelID, prompt, signal) {
  await mapQueue;
  const map = await loadSessionMap();
  const existing = map[id];
  if (existing?.id && prompt.matchesPrefix(existing)) {
    try {
      const info = await api(`/api/session/${encodeURIComponent(existing.id)}`, signal);
      if (info.data && info.data.outcome !== "failed") {
        if (info.data.model?.id !== modelID) await setSessionModel(existing.id, modelID, signal);
        return existing;
      }
    } catch (error) {
      if (signal.aborted || error.status !== 404) throw error;
    }
  }

  const source = (await importSeedSession(signal)) ?? (await findEntitledSource(signal));
  const forkID = source && (await forkEntitled(source, signal));
  if (forkID) {
    await setSessionModel(forkID, modelID, signal);
    return { id: forkID, turns: 0 };
  }

  // No seed on a fresh install. Never resume stale history when resetting.
  const fresh = id + "_" + randomUUID().replaceAll("-", "");
  const created = await api("/api/session", signal, {
    method: "POST",
    body: JSON.stringify({
      id: fresh,
      title: "Acode",
      model: { id: modelID, providerID: "opencode", variant: "default" },
      location: { directory: CWD },
    }),
  });
  return { id: created.data?.id ?? fresh, turns: 0 };
}

function textOfContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (part?.type === "text") return part.text ?? "";
      if (["tool", "tool-call", "tool_call", "toolCall"].includes(part?.type)) {
        const name = part.tool ?? part.toolName ?? part.name ?? part.function?.name ?? "tool";
        return `\n[Tool: ${String(name).slice(0, 80)}]\n`;
      }
      return "";
    })
    .join("");
}

function buildPrompt(messages) {
  const system = [];
  const transcript = [];
  const inputs = [];
  const inputOffsets = [];
  let firstUser;
  for (const message of messages) {
    const role = message?.role;
    const text = textOfContent(message?.content);
    const calls = (message?.tool_calls ?? [])
      .map((call) => `[Tool: ${call.function?.name ?? "tool"}]`)
      .join("\n");
    const content = [text, calls].filter(Boolean).join("\n");
    if (!content.trim()) continue;
    const line = `${role}: ${content}`;
    if (role === "system" || role === "developer") system.push(line);
    if (role === "user") firstUser ??= content;
    if (role === "user" || role === "tool") {
      inputOffsets.push(transcript.length);
      inputs.push(line);
    }
    if (["user", "assistant", "tool"].includes(role)) transcript.push(line);
  }
  if (!inputs.length) return;
  const context = system.join("\n\n");
  const systemHash = createHash("sha256").update(context).digest("hex");
  const fingerprint = (lines) => createHash("sha256").update(JSON.stringify(lines)).digest("hex").slice(0, 24);
  const prefixHash = fingerprint(transcript);
  return {
    firstUser: firstUser ?? inputs[0],
    turns: inputs.length,
    systemHash,
    prefixHash,
    completedPrefix(text) {
      return fingerprint([...transcript, `assistant: ${text}`]);
    },
    matchesPrefix(previous) {
      const offset = inputOffsets[previous.turns];
      if (!offset || !previous.prefixHash) return false;
      const hash = fingerprint(transcript.slice(0, offset));
      return hash === previous.prefixHash || hash === previous.completedPrefixHash;
    },
    forSession(previous) {
      const lines = previous.turns ? inputs.slice(previous.turns) : transcript;
      if (previous.systemHash === systemHash) return lines.join("\n\n");
      const prefix = context || (previous.turns ? "system: [previous instructions cleared]" : "");
      return [prefix, ...lines].filter(Boolean).join("\n\n");
    },
  };
}

function isRetryableError(error) {
  const status = Number(error.status ?? error.statusCode ?? error.data?.statusCode);
  if (quota(error) || status === 429 || /rate.?limit/i.test(error.type)) return false;
  if (status) return [408, 500, 502, 503, 504].includes(status);
  return (
    error.name === "TimeoutError" ||
    error.type === "provider.error" ||
    /fetch|network|econn|etimedout|socket|connection|timeout|timed out|502|503|504/i.test(
      error.message,
    )
  );
}

// Race both probes, but compare only answers from the same source and address family.

async function egressIP(signal) {
  const done = new AbortController();
  async function probe(url, trace) {
    const res = await fetch(url, {
      redirect: "error",
      signal: anySignal([signal, done.signal, AbortSignal.timeout(4000)]),
    });
    if (!res.ok || res.redirected || /html/i.test(res.headers.get("content-type")))
      throw new Error();
    const text = await res.text();
    if (text.includes("<")) throw new Error();
    const ip = trace ? /^ip=([^\s]+)\r?$/m.exec(text)?.[1] : JSON.parse(text)?.ip;
    if (typeof ip !== "string" || ip.includes("%") || !isIP(ip)) throw new Error();
    return { key: (trace ? "cf" : "ipify") + isIP(ip), ip };
  }
  try {
    return await Promise.any([
      probe("https://api64.ipify.org?format=json", false),
      probe("https://1.1.1.1/cdn-cgi/trace", true),
    ]);
  } catch {
    signal.throwIfAborted();
    throw Object.assign(
      new Error("Internet tidak tersedia. Periksa Wi-Fi, data, atau login jaringan."),
      {
        type: "network",
        status: 503,
      },
    );
  } finally {
    done.abort();
  }
}

const isTool = (item) => /^tool(?:[-_]?(?:call|result))?$/i.test(item?.type);

function hasToolProgress(item) {
  return isTool(item) || item.tool_calls?.length || /^tool[-_]?calls?$/i.test(item.finish) ||
    [item.parts, item.content].some((parts) => Array.isArray(parts) && parts.some(isTool));
}

async function runOpenCode(model, prompt, session, { signal, onDelta, onStart }) {
  const modelID = model.replace(/^opencode\//, "");
  const { key, ip } = await egressIP(signal);
  const changed = egress.has(key) && egress.get(key) !== ip;
  egress.set(key, ip);
  let expected = generation;
  let sentLen = 0;
  let sent = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    signal.throwIfAborted();
    if (attempt || changed) {
      await Promise.all([updateSessionMapping(session), restartService(signal, expected)]);
    }
    expected = generation;
    const run = { noReplay: false };
    const timeout = Object.assign(new Error("Batas waktu OpenCode tercapai."), { status: 504 });
    let active;
    try {
      const resolved = await ensureSession(session, modelID, prompt, signal);
      active = `/api/session/${encodeURIComponent(resolved.id)}`;
      const promptResult = await api(active + "/prompt", signal, {
        method: "POST",
        body: JSON.stringify({ text: prompt.forSession(resolved), delivery: "queue" }),
      }, run);
      const promptID = promptResult?.data?.id;
      signal.throwIfAborted();
      onStart?.();
      const hardDeadline = Date.now() + 3 * RUN_TIMEOUT;
      let deadline = Date.now() + RUN_TIMEOUT;
      let previous;
      while (Date.now() < deadline) {
        const listing = await timed(signal, deadline - Date.now(), async (pollSignal) => {
          await sleep(500, null, { signal: pollSignal });
          pollSignal.throwIfAborted();
          return api(active + "/message?limit=100&order=desc", pollSignal, {}, run);
        }, timeout);
        signal.throwIfAborted();
        if (Date.now() >= deadline) break;
        const data = listing.data ?? [];
        const index = promptID ? data.findIndex((message) => message?.id === promptID) : -1;
        if (promptID && index < 0) continue;
        // Newest first. When the prompt is still at index zero, all other
        // entries belong to previous turns, even if they look complete.
        const after = (index < 0 ? data : data.slice(0, index)).reverse();
        const assistants = after.filter((message) => message?.type === "assistant");
        const last = assistants.at(-1);
        const progress = after.filter((item) => item?.type === "assistant" || isTool(item));
        if (progress.length) {
          const state = JSON.stringify(progress.map(({ id, parts, content, state, finish, tool_calls }) =>
            [id, parts, content, state, finish, tool_calls]));
          if (state !== previous) {
            deadline = Math.min(hardDeadline, Date.now() + RUN_TIMEOUT);
            previous = state;
          }
          if (progress.some(hasToolProgress)) run.noReplay = true;
        }
        const failure = assistants.find((item) => item.error)?.error;
        if (failure) throw failure;
        if (last?.finish === "error") {
          throw Object.assign(new Error("OpenCode gagal tanpa detail."), { status: 502 });
        }
        const finished =
          after.some((message) => message?.type === "idle") ||
          (last &&
            (last.finish || last.time?.completed) &&
            !/^tool[-_]?calls?$/i.test(last.finish));
        const text =
          assistants
            .map((item) => textOfContent(item.parts?.length ? item.parts : item.content))
            .join("") || (finished ? "(OpenCode selesai tanpa teks balasan)" : "");
        if (onDelta && (text.length > sentLen || finished)) {
          // A single live stream must extend the prefix already delivered to Acode.
          if (!text.startsWith(sent)) throw new Error("OpenCode mengubah balasan saat streaming.");
          if (text.length > sentLen) onDelta(text.slice(sentLen));
          sent = text;
          sentLen = text.length;
          if (sentLen > 0) run.noReplay = true;
        }
        if (!finished) continue;
        await updateSessionMapping(session, {
          id: resolved.id,
          turns: prompt.turns,
          systemHash: prompt.systemHash,
          prefixHash: prompt.prefixHash,
          completedPrefixHash: prompt.completedPrefix(text),
        });
        return text;
      }
      throw timeout;
    } catch (error) {
      if (signal.aborted || error === timeout) {
        // Do not consult the mutable cache or restart a service to cancel a run.
        if (active && run.service) {
          void fetch(run.service.url + active + "/abort", {
            headers: run.service.auth, method: "POST", redirect: "error", signal: AbortSignal.timeout(1500),
          }).then((res) => res.body?.cancel()).catch(() => {});
        }
        await updateSessionMapping(session);
        if (signal.aborted) return;
        throw error;
      }
      if (attempt || run.noReplay || !isRetryableError(error)) throw error;
      expected = run.service?.generation ?? expected;
    }
  }
}

function json(res, status, body, extraHeaders = {}) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": "*",
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

function completionResponse(model, text) {
  return {
    id: `chatcmpl-${Date.now().toString(36)}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  };
}

function streamCompletion(res, model) {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
    "access-control-allow-origin": "*",
  });
  const id = `chatcmpl-${Date.now().toString(36)}`;
  const created = Math.floor(Date.now() / 1000);
  const chunk = (delta, finish = null) =>
    `data: ${JSON.stringify({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    })}\n\n`;
  res.write(chunk({ role: "assistant" }));
  return chunk;
}

function sessionId(model, firstUser, headers) {
  const client = [headers["x-acode-session"], headers["x-opencode-session"]]
    .find((value) => typeof value === "string" && value.trim());
  const key = client ? JSON.stringify([model, client.trim()]) : `${model}\n${firstUser}`;
  const hash = createHash("sha1").update(key).digest("hex").slice(0, 24);
  return `ses_acode_${hash}`;
}

const server = createServer(async (req, res) => {
  const host = req.headers.host;
  if (host !== undefined && !/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i.test(host)) {
    res.writeHead(403);
    return res.end("Loopback Host required");
  }
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("access-control-allow-headers", "authorization, content-type, x-acode-session, x-opencode-session");
  res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
  if (req.method === "OPTIONS") {
    res.writeHead(204).end();
    return;
  }
  const ctrl = new AbortController();
  const { signal } = ctrl;
  req.on("aborted", () => ctrl.abort());
  res.on("close", () => {
    if (!res.writableEnded) ctrl.abort();
  });
  const closed = () => signal.aborted || res.destroyed || res.writableEnded;
  let heartbeat;
  try {
    if (req.method === "GET" && (req.url === "/health" || req.url === "/")) {
      return json(res, 200, { ok: true, models: models.length, cwd: CWD });
    }
    if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
      if (!req.url.includes("cached=1")) await loadModels(true);
      if (closed()) return;
      return json(res, 200, {
        object: "list",
        data: models.map((id) => ({ id, object: "model", owned_by: "opencode" })),
      });
    }
    if (req.method === "POST" && req.url?.startsWith("/v1/chat/completions")) {
      req.setEncoding("utf8");
      let body = "";
      for await (const chunk of req) body += chunk;
      const payload = JSON.parse(body || "{}");
      if (closed()) return;
      const requested = String(payload.model ?? "").trim();
      const list = models.length ? models : await loadModels();
      if (closed()) return;
      const model =
        (list.includes(requested) && requested) ||
        list.find((id) => id.endsWith(requested) || requested.endsWith(id)) ||
        list[0];
      if (!model) return json(res, 503, { error: { message: "Tidak ada model OpenCode free." } });
      const messages = Array.isArray(payload.messages) ? payload.messages : [];
      const prompt = buildPrompt(messages);
      if (!prompt) return json(res, 400, { error: { message: "Pesan user kosong." } });
      let chunk;
      const text = await runOpenCode(model, prompt, sessionId(model, prompt.firstUser, req.headers), {
        signal,
        onStart: payload.stream
          ? () => {
              if (chunk || closed()) return;
              chunk = streamCompletion(res, model);
              heartbeat = setInterval(() => {
                if (!closed()) res.write(": ping\n\n");
              }, 5000);
            }
          : undefined,
        onDelta: payload.stream
          ? (content) => {
              if (!closed()) res.write(chunk({ content }));
            }
          : undefined,
      });
      if (closed()) return;
      if (!chunk) return json(res, 200, completionResponse(model, text));
      res.write(chunk({}, "stop"));
      return res.end("data: [DONE]\n\n");
    }
    return json(res, 404, { error: { message: "Not found" } });
  } catch (cause) {
    if (closed()) return;
    const limited = quota(cause);
    const code = Number(cause?.status ?? cause?.statusCode ?? cause?.data?.statusCode);
    const status = limited
      ? 429
      : Number.isInteger(code) && code >= 400 && code < 600
        ? code
        : /rate.?limit/i.test(cause?.type)
          ? 429
          : cause?.name === "TimeoutError"
            ? 504
            : 500;
    const retryAfterMs = retryDelay(undefined, cause);
    const error = {
      type: limited ? "provider.free-limit" : (cause?.type ?? "bridge.error"),
      message: limited
        ? "Kuota gratis OpenCode habis. Coba lagi setelah kuota diperbarui."
        : errorMessage(cause),
      status,
      retryAfterMs,
    };
    if (res.headersSent) return res.end(`data: ${JSON.stringify({ error })}\n\ndata: [DONE]\n\n`);
    const headers =
      retryAfterMs === undefined
        ? {}
        : {
            "retry-after-ms": String(retryAfterMs),
            "retry-after": String(Math.ceil(retryAfterMs / 1000)),
          };
    return json(res, status, { error }, headers);
  } finally {
    clearInterval(heartbeat);
  }
});

server.on("error", (error) => {
  const detail = error.code === "EADDRINUSE"
    ? `EADDRINUSE: 127.0.0.1:${PORT} is already in use`
    : error.message;
  console.error("opencode-bridge:", detail);
  process.exitCode = 1;
});

server.listen(PORT, "127.0.0.1", async () => {
  console.log(`opencode-bridge listening on http://127.0.0.1:${PORT}/v1 (cwd ${CWD})`);
  await loadModels(true).catch((error) => console.error("models:", error?.message ?? error));
});
