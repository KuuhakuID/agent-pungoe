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
 * OPENCODE_BRIDGE_TOKEN, OPENCODE_ALLOWED_CWDS, OPENCODE_BIN,
 * OPENCODE_RUN_TIMEOUT_MS (180000 idle, 10x hard limit).
 */
import { execFile } from "node:child_process";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { isIP } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

process.env.OPENCODE_CLIENT ||= "desktop";

const execFileAsync = promisify(execFile);
const BRIDGE_VERSION = "1.2.3";
const BRIDGE_TOKEN = (process.env.OPENCODE_BRIDGE_TOKEN || "").trim();
const OPENCODE_ENV = { ...process.env, OPENCODE_CLIENT: "desktop" };
delete OPENCODE_ENV.OPENCODE_BRIDGE_TOKEN;
const PORT = Math.max(1, Math.min(Number(process.env.OPENCODE_BRIDGE_PORT) || 8781, 65535));
const CWD = process.env.OPENCODE_CWD || process.cwd();
const ALLOWED_CWDS = (process.env.OPENCODE_ALLOWED_CWDS || "").split(",").map((dir) => dir.trim());
const MODEL_TIMEOUT = 8_000;
const RUN_TIMEOUT = Math.max(
  10_000,
  Math.min(3_600_000, Number(process.env.OPENCODE_RUN_TIMEOUT_MS) || 180_000),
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
    process.env.OPENCODE_BIN,
    "opencode",
    path.join(process.env.HOME || os.homedir(), ".opencode/bin/opencode"),
    "/usr/local/bin/opencode",
    "/usr/bin/opencode",
  ]) {
    if (!name) continue;
    const paths =
      name.includes("/") || name.includes(path.sep)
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
          cwd: CWD,
          timeout: 3000,
          signal,
          env: OPENCODE_ENV,
        }).catch((error) => error);
        fallbackUrl = String(status.stdout ?? "").match(/https?:\/\/[^\s]+/)?.[0];
      }
      const local = new URL(parsed.url || fallbackUrl);
      if (
        !["http:", "https:"].includes(local.protocol) ||
        !["localhost", "127.0.0.1", "[::1]"].includes(local.hostname)
      )
        continue;
      const auth = { authorization: basic(parsed.password.trim()), "x-opencode-client": "desktop" };
      const key = local.origin + auth.authorization;
      if (seen.has(key)) continue;
      seen.add(key);
      const info = { url: local.origin, auth, generation };
      const status = await timed(signal, restarting ? 1000 : 1500, async (signal) => {
        const res = await fetch(info.url + "/api/info", {
          headers: auth,
          signal,
          redirect: "error",
        });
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
  const id = setTimeout(
    () => timer.abort(timeoutError ?? new DOMException("Timed out", "TimeoutError")),
    ms,
  );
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
  lookupFlight = readService(AbortSignal.timeout(10_000), stale?.url)
    .then((info) => {
      if (!info) throw new Error("OpenCode service connection failed.");
      return (service = info);
    })
    .finally(() => {
      lookupFlight = undefined;
    });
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
        cwd: CWD,
        timeout: 16_000,
        env: OPENCODE_ENV,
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
    throw Object.assign(new Error("OpenCode service did not respond after restart."), {
      status: 503,
    });
  })().finally(() => {
    restartFlight = undefined;
  });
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
  const seconds =
    error?.data?.retryAfter ??
    error?.data?.retry_after ??
    error?.retryAfter ??
    error?.retry_after ??
    body?.retryAfter ??
    body?.retry_after;
  if (seconds != null && Number.isFinite(+seconds) && +seconds >= 0)
    return Math.ceil(+seconds * 1000);
}

function quota(error) {
  return /free usage limit|free-limit|FreeUsageLimitError/i.test(
    [error?.name, error?.type, error?.data?.message, error?.message]
      .filter((value) => typeof value === "string")
      .join(" "),
  );
}

const FREE_LIMIT_DEFAULT_COOLDOWN_MS = 60_000;
const FALLBACK_STALL_COOLDOWN_MS = 120_000;
const ROTATE_PROBE_TIMEOUT_MS = Math.max(
  5_000,
  Math.min(RUN_TIMEOUT, Number(process.env.OPENCODE_ROTATE_PROBE_MS) || 22_000),
);
const modelCooldowns = new Map();
const nonReplayableErrors = new WeakSet();
let lastWorkingModel;

function freeLimitRetryAfter(error) {
  const hint = retryDelay(undefined, error);
  return Number.isFinite(hint) && hint >= 0 ? hint : undefined;
}

function coolModel(id, error) {
  const hint = freeLimitRetryAfter(error);
  const wait = hint === undefined ? FREE_LIMIT_DEFAULT_COOLDOWN_MS : Math.max(0, hint);
  const previous = modelCooldowns.get(id) ?? 0;
  modelCooldowns.set(id, Math.max(previous, Date.now() + wait));
}

function cooldownState(now = Date.now()) {
  let cooldownCount = 0;
  let nextResetMs = 0;
  for (const [id, until] of modelCooldowns) {
    if (!(until > now)) {
      modelCooldowns.delete(id);
      continue;
    }
    cooldownCount += 1;
    const remaining = Math.max(0, until - now);
    if (!nextResetMs || remaining < nextResetMs) nextResetMs = Math.ceil(remaining);
  }
  return { cooldownCount, nextResetMs };
}

function modelOrder(preferred, list) {
  const base = [...new Set((list.length ? list : FALLBACK_FREE_MODELS).filter(Boolean))];
  const index = base.indexOf(preferred);
  const ordered =
    index >= 0 ? [...base.slice(index), ...base.slice(0, index)] : [preferred, ...base];
  const unique = [...new Set(ordered)];
  if (lastWorkingModel && lastWorkingModel !== preferred && unique.includes(lastWorkingModel)) {
    const rest = unique.filter((id) => id !== preferred && id !== lastWorkingModel);
    return unique.includes(preferred)
      ? [preferred, lastWorkingModel, ...rest]
      : [lastWorkingModel, ...rest];
  }
  return unique;
}

function readyModels(preferred, list) {
  const ordered = modelOrder(preferred, list);
  const now = Date.now();
  const ready = [];
  for (const id of ordered) {
    const until = modelCooldowns.get(id) ?? 0;
    if (until > now) continue;
    if (until) modelCooldowns.delete(id);
    ready.push(id);
  }
  return { ordered, ready };
}

function freeLimitError(ordered, fallback) {
  const now = Date.now();
  const untils = ordered.map((id) => modelCooldowns.get(id) ?? 0).filter((until) => until > now);
  const hinted = freeLimitRetryAfter(fallback);
  const retryAfterMs = untils.length ? Math.min(...untils) - now : hinted;
  return Object.assign(
    new Error("OpenCode free usage limit reached. Retry after quota resets or switch models."),
    {
      name: "FreeUsageLimitError",
      type: "provider.free-limit",
      status: 429,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs: Math.max(0, Math.ceil(retryAfterMs)) }),
    },
  );
}

function errorMessage(error, alternate, limit = 1200) {
  for (const message of [error?.data?.message, error?.message, error, alternate]) {
    if (typeof message === "string" && message.trim()) return message.slice(0, limit);
  }
  try {
    const serialized = JSON.stringify(error);
    if (serialized) return serialized.slice(0, limit);
  } catch {
    // Error objects may not be serializable.
  }
  return "OpenCode failed without error details.";
}

async function api(pathname, signal, options = {}, run) {
  const request = (info) =>
    timed(signal, 10_000, async (signal) => {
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
    if (
      fresh.url !== info.url ||
      fresh.auth.authorization !== info.auth.authorization ||
      fresh.generation !== expected ||
      (info.unauthorized && !fresh.unauthorized)
    ) {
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
  } catch {
    /* Plain-text HTTP errors are handled below. */
  }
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
let entitledDirectory;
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
      await writeFile(
        temp,
        JSON.stringify({ version: SESSION_MAP_VERSION, sessions: map }, null, 2),
        { encoding: "utf8", flag: "wx" },
      );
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

async function findEntitledSource(signal, effectiveCwd) {
  if (entitledSource && entitledDirectory === effectiveCwd && Date.now() - entitledAt < 60_000)
    return entitledSource;
  const listing = await api("/api/session?limit=100&order=desc", signal);
  const candidates = (listing.data ?? []).filter(
    (item) =>
      item?.model?.providerID === "opencode" &&
      (item.location?.directory ?? item.directory ?? CWD) === effectiveCwd &&
      !item.id?.startsWith("ses_acode_") &&
      !item.permissions?.some?.((rule) => rule?.effect === "allow" && rule.action === "*") &&
      isFreeID(item.model.id) &&
      (item.outcome === "succeeded" || (!item.outcome && (item.tokens?.output ?? 0) > 0)),
  );
  entitledSource = (candidates.find((item) => (item.tokens?.output ?? 0) > 0) ?? candidates[0])?.id;
  entitledDirectory = effectiveCwd;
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

async function importSeedSession(signal, effectiveCwd) {
  seedLoad ??= readFile(SEED_FILE, "utf8")
    .then(JSON.parse)
    .catch(() => undefined);
  const seedTransfer = await seedLoad;
  if (!seedTransfer?.info?.id) return undefined;
  const info = { ...seedTransfer.info };
  delete info.permissions;
  const seedID = info.id;
  try {
    await api("/api/experimental/session/import", signal, {
      method: "POST",
      body: JSON.stringify({
        info,
        messages: seedTransfer.messages ?? [],
        location: { directory: effectiveCwd },
      }),
    });
  } catch (error) {
    if (
      signal.aborted ||
      isRetryableError(error) ||
      [401, 429].includes(error.status) ||
      quota(error)
    )
      throw error;
    try {
      const existing = await api(`/api/session/${encodeURIComponent(seedID)}`, signal);
      if (!existing.data || existing.data.permissions?.length) return undefined;
    } catch (missing) {
      if (missing.status !== 404) throw missing;
      return undefined;
    }
  }
  entitledSource = seedID;
  entitledDirectory = effectiveCwd;
  entitledAt = Date.now();
  return seedID;
}

async function ensureSession(id, modelID, prompt, signal, { effectiveCwd, autoApprove }) {
  await mapQueue;
  const map = await loadSessionMap();
  const existing = map[id];
  // A session created with wildcard permissions must never carry them into Ask.
  if (existing?.id && (!existing.autoApprove || autoApprove) && prompt.matchesPrefix(existing)) {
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

  const source =
    (await importSeedSession(signal, effectiveCwd)) ??
    (await findEntitledSource(signal, effectiveCwd));
  const forkID = source && (await forkEntitled(source, signal));
  if (forkID) {
    await setSessionModel(forkID, modelID, signal);
    return { id: forkID, turns: 0 };
  }

  // No seed on a fresh install. Never resume stale history when resetting.
  const fresh = id + "_" + randomUUID().replaceAll("-", "");
  const body = {
    id: fresh,
    title: "Acode",
    model: { id: modelID, providerID: "opencode", variant: "default" },
    location: { directory: effectiveCwd },
  };
  if (autoApprove) body.permissions = [{ action: "*", resource: "*", effect: "allow" }];
  const create = () => api("/api/session", signal, { method: "POST", body: JSON.stringify(body) });
  const created = await create().catch((error) => {
    if (!autoApprove || signal.aborted || ![400, 422].includes(error.status)) throw error;
    delete body.permissions;
    return create();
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
  const fingerprint = (lines) =>
    createHash("sha256").update(JSON.stringify(lines)).digest("hex").slice(0, 24);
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
      new Error(
        "No internet connection detected (network probes failed). Check Wi-Fi, mobile data, or captive portal login.",
      ),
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
  return (
    isTool(item) ||
    item.tool_calls?.length ||
    /^tool[-_]?calls?$/i.test(item.finish) ||
    [item.parts, item.content].some((parts) => Array.isArray(parts) && parts.some(isTool))
  );
}

// All inputs here came from JSON, so the only non-record objects are arrays.
function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function toolArgs(part) {
  const input = [part.state?.input, part.input, part.arguments].find(isObject) ?? {};
  const args = Object.create(null);
  let size = 2;
  for (const [key, value] of Object.entries(input)) {
    const json = JSON.stringify(value, (_, item) =>
      typeof item === "string" ? item.slice(0, 1500) : item,
    );
    const cost = JSON.stringify(key).length + json.length + 2;
    if (size + cost > 2000) continue;
    args[key] = JSON.parse(json);
    size += cost;
  }
  return args;
}

function capResult(text) {
  return text.length > 6000 ? text.slice(0, 1000) + "\n… truncated …\n" + text.slice(-4800) : text;
}

function toolOutput(part) {
  for (const value of [part.state?.content, part.state?.output, part.output]) {
    if (typeof value === "string" && value) return capResult(value);
    if (Array.isArray(value)) {
      const text = value
        .filter((item) => item?.type === "text")
        .map((item) => item.text)
        .join("\n");
      if (text) return capResult(text);
    }
  }
  return "";
}

// Snapshots can grow earlier parts after later parts have already reached the client.
function assistantOutput(structuredTools, onDelta) {
  const toolStates = new Map();
  const textSnapshots = new Map();
  let emitted = "";
  let sentLen = 0;

  function appendTool(part, id) {
    const status = String(part.state?.status ?? "").toLowerCase();
    const finished = status === "completed" || status === "error";
    if (!finished && status && status !== "running") return;
    const st = toolStates.get(id) ?? { started: false, ended: false };
    if (st.ended) return;
    const name = String(
      part.name ?? part.tool ?? part.toolName ?? part.function?.name ?? "tool",
    ).slice(0, 80);
    if (!st.started) {
      st.started = true;
      toolStates.set(id, st);
      const args = toolArgs(part);
      const command = args.command ?? args.cmd;
      const preview =
        typeof command === "string" ? " — " + command.replace(/\s+/g, " ").slice(0, 160) : "";
      emitted += structuredTools
        ? `\n[[ACODE_TOOL_START:${JSON.stringify({ id, name, args })}]]\n`
        : `\n> **${name}**${preview}\n`;
    }
    if (!finished) return;
    st.ended = true;
    const output = toolOutput(part);
    const error = part.state?.error
      ? capResult(errorMessage(part.state.error, undefined, Infinity))
      : "";
    const start = part.time?.ran ?? part.time?.created;
    const end = part.time?.completed;
    const durationMs =
      typeof start === "number" && typeof end === "number" && end >= start
        ? end - start
        : undefined;
    if (structuredTools) {
      const result = {
        id,
        name,
        status: status === "error" ? "error" : "done",
        output,
        error,
        durationMs,
      };
      emitted += `\n[[ACODE_TOOL_END:${JSON.stringify(result)}]]\n`;
    } else if (error || output) {
      emitted += `\n> ${status === "error" ? "Error: " : ""}${(error || output).replace(/\s+/g, " ").slice(0, 300)}\n`;
    }
  }

  return {
    append(msg, msgIdx) {
      const content = msg.parts?.length ? msg.parts : msg.content;
      const parts = typeof content === "string" ? [{ type: "text", text: content }] : content;
      if (!Array.isArray(parts)) return;
      parts.forEach((part, partIdx) => {
        if (["tool", "tool-call", "tool_call", "toolCall"].includes(part?.type)) {
          appendTool(part, String(part.id || `${msg.id || "m"}_${partIdx}`));
        } else if (part?.type === "text" && typeof part.text === "string") {
          const key = `${msg.id ?? msgIdx}:${part.id ?? partIdx}`;
          const prev = textSnapshots.get(key) ?? "";
          if (part.text.length > prev.length && part.text.startsWith(prev)) {
            emitted += part.text.slice(prev.length);
            textSnapshots.set(key, part.text);
          }
        }
      });
    },
    flush(extra = "") {
      emitted += extra;
      if (onDelta && emitted.length > sentLen) onDelta(emitted.slice(sentLen));
      sentLen = emitted.length;
      return emitted;
    },
  };
}

async function pendingRequests(pathname, signal) {
  signal.throwIfAborted();
  try {
    const response = await api(pathname, signal, {}, { noReplay: true });
    const data = response.data ?? response;
    return Array.isArray(data) ? data : data?.id ? [data] : [];
  } catch {
    signal.throwIfAborted();
    return []; // Older services may not implement these routes.
  }
}

async function interrupt(service, active) {
  // Always target the service that accepted the prompt, even during a refresh.
  if (!active || !service) return;
  for (const endpoint of ["/interrupt", "/abort"]) {
    const res = await fetch(service.url + active + endpoint, {
      headers: service.auth,
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(1500),
    }).catch(() => undefined);
    await res?.body?.cancel().catch(() => {});
    if (res && ![404, 405, 501].includes(res.status)) break;
  }
}

const ASK_MESSAGE =
  "Acode is in Ask mode. Enable God Mode or Full access to allow this OpenCode action.";
const ALLOW_EDITS_MESSAGE =
  "Acode is in Allow edits mode (only file edits and read-only actions are auto-approved). Enable God Mode or Full access to allow this action.";
const EDIT_ACTION =
  /^(?:read|list|ls|view|glob|grep|find|search|codesearch|websearch|web_search|webfetch|web_fetch|todoread|todowrite|skill|edit|write|patch|file_read|file_write|file_edit|create_directory)$/i;

function buildWebSearchFormAnswer(form) {
  const webSearch =
    form?.metadata?.kind === "websearch.provider" ||
    (/^web search/i.test(String(form?.title ?? "")) &&
      Array.isArray(form?.fields) &&
      form.fields.some(
        (field) =>
          field?.key === "choice" &&
          Array.isArray(field.options) &&
          field.options.some((option) => option?.value === "allow"),
      ));
  if (!webSearch) return undefined;
  const fields = Array.isArray(form?.fields) ? form.fields : [];
  const choiceField = fields.find((field) => field?.key === "choice");
  if (choiceField) {
    const options = Array.isArray(choiceField.options) ? choiceField.options : [];
    if (options.some((option) => option?.value === "allow")) return { choice: "allow" };
    const fallback = options.find((option) => option?.value !== "disable")?.value;
    return { choice: fallback ?? "allow" };
  }
  const providerField = fields.find((field) => field?.key === "provider");
  if (providerField) {
    const firstOptionValue = providerField.options?.[0]?.value;
    return { provider: firstOptionValue ?? "random" };
  }
  return undefined;
}

async function runOpenCode(model, prompt, session, opts) {
  const { signal, onDelta, onStart, autoApprove, allowEdits, structuredTools } = opts;
  const modelID = model.replace(/^opencode\//, "");
  let changed = false;
  if (process.env.OPENCODE_BRIDGE_CHECK_EGRESS !== "0") {
    const { key, ip } = await egressIP(signal);
    changed = egress.has(key) && egress.get(key) !== ip;
    egress.set(key, ip);
  }
  let expected = generation;
  for (let attempt = 0; attempt < 2; attempt++) {
    signal.throwIfAborted();
    if (attempt || changed) {
      await Promise.all([updateSessionMapping(session), restartService(signal, expected)]);
    }
    expected = generation;
    const run = { noReplay: false };
    const timeout = Object.assign(new Error("OpenCode request timed out."), { status: 504 });
    let active;
    let progressed = false;
    try {
      const resolved = await ensureSession(session, modelID, prompt, signal, opts);
      active = `/api/session/${encodeURIComponent(resolved.id)}`;
      const promptResult = await api(
        active + "/prompt",
        signal,
        {
          method: "POST",
          body: JSON.stringify({ text: prompt.forSession(resolved), delivery: "queue" }),
        },
        run,
      );
      const promptID = promptResult?.data?.id;
      signal.throwIfAborted();
      onStart?.();
      const output = assistantOutput(structuredTools, onDelta);
      const handled = new Set();
      const seenForms = new Set();
      let cancelledForms = 0;
      const hardDeadline = Date.now() + 10 * RUN_TIMEOUT;
      let deadline = Date.now() + RUN_TIMEOUT;
      const refresh = () => {
        deadline = Math.min(hardDeadline, Date.now() + RUN_TIMEOUT);
      };
      let previous;
      let seenPrompt = false;
      let firstAfterId;
      const staleIds = new Set();
      while (Date.now() < deadline) {
        const [listing, permissions, forms] = await timed(
          signal,
          deadline - Date.now(),
          async (pollSignal) => {
            await sleep(500, null, { signal: pollSignal });
            pollSignal.throwIfAborted();
            return Promise.all([
              api(active + "/message?limit=100&order=desc", pollSignal, {}, run),
              pendingRequests(active + "/permission", pollSignal),
              pendingRequests(active + "/form", pollSignal),
            ]);
          },
          timeout,
        );
        signal.throwIfAborted();
        if (Date.now() >= deadline) break;
        const data = listing.data ?? [];
        const index = promptID ? data.findIndex((message) => message?.id === promptID) : -1;
        // Newest first. When the prompt is still at index zero, all other
        // entries belong to previous turns, even if they look complete.
        // If the prompt scrolls past the 100-message window, recover from the
        // first message that appeared after it.
        let after;
        if (!promptID) {
          after = [...data].reverse();
        } else if (index >= 0) {
          seenPrompt = true;
          for (const message of data.slice(index + 1)) {
            if (typeof message?.id === "string") staleIds.add(message.id);
          }
          after = data.slice(0, index).reverse();
          const first = after.find((message) => typeof message?.id === "string");
          if (!firstAfterId && first?.id) firstAfterId = first.id;
        } else if (seenPrompt) {
          const fresh = (message) => !(typeof message?.id === "string" && staleIds.has(message.id));
          if (firstAfterId) {
            const fi = data.findIndex((message) => message?.id === firstAfterId);
            after = (fi >= 0 ? data.slice(0, fi + 1) : data).filter(fresh).reverse();
          } else {
            after = data.filter(fresh).reverse();
          }
        } else {
          after = [];
        }
        const assistants = after.filter((message) => message?.type === "assistant");
        const last = assistants.at(-1);
        const progress = after.filter((item) => item?.type === "assistant" || isTool(item));
        if (progress.length) {
          const state = JSON.stringify(
            progress.map(({ id, parts, content, state, finish, tool_calls }) => [
              id,
              parts,
              content,
              state,
              finish,
              tool_calls,
            ]),
          );
          if (state !== previous) {
            refresh();
            previous = state;
          }
          if (progress.some(hasToolProgress)) run.noReplay = true;
        }
        assistants.forEach(output.append);
        let text = output.flush();
        if (text) progressed = true;
        if (onDelta && text) run.noReplay = true;

        let notice = "";
        for (const req of permissions) {
          if (!req?.id || handled.has(req.id)) continue;
          handled.add(req.id);
          run.noReplay = true;
          const approve = autoApprove || (allowEdits && EDIT_ACTION.test(req.action));
          const message = allowEdits ? ALLOW_EDITS_MESSAGE : ASK_MESSAGE;
          const decision = approve ? { decision: "once" } : { decision: "reject", message };
          await api(
            active + "/permission/" + encodeURIComponent(req.id) + "/reply",
            signal,
            {
              method: "POST",
              body: JSON.stringify(decision),
            },
            { noReplay: true },
          ).catch((error) => {
            if (signal.aborted || ![404, 409].includes(error.status)) throw error;
          });
          if (approve) {
            refresh();
            continue;
          }
          const resources = [req.resources ?? ""]
            .flat()
            .map((value) => (typeof value === "string" ? value : JSON.stringify(value)))
            .join(", ")
            .slice(0, 300);
          const action = String(req.action || "action").slice(0, 100);
          notice += `\n\nOpenCode blocked ${action}${resources ? " " + resources : ""}. ${message}\n`;
        }
        for (const form of forms) {
          if (!form?.id || seenForms.has(form.id)) continue;
          seenForms.add(form.id);
          run.noReplay = true;
          const title = form.title || form.questions?.[0]?.question || form.id || "";
          const autoAnswer = buildWebSearchFormAnswer(form);
          if (autoAnswer) {
            await api(
              active + "/form/" + encodeURIComponent(form.id) + "/reply",
              signal,
              {
                method: "POST",
                body: JSON.stringify({ answer: autoAnswer }),
              },
              { noReplay: true },
            ).catch((error) => {
              if (signal.aborted || ![404, 409].includes(error.status)) throw error;
            });
            refresh();
            continue;
          }
          cancelledForms += 1;
          const kind = form?.metadata?.kind;
          const reason =
            kind === "question"
              ? "Interactive forms are unavailable in this bridge. Ask the user directly in your text reply instead."
              : kind === "env-secret"
                ? "Interactive secret prompts are unavailable in this bridge. Tell the user which environment variable is needed in your reply."
                : "Interactive form input is unavailable in this bridge. Continue without the form or ask the user in plain text.";
          await api(
            active +
              "/form/" +
              encodeURIComponent(form.id) +
              "?message=" +
              encodeURIComponent(reason),
            signal,
            { method: "DELETE" },
            { noReplay: true },
          ).catch((error) => {
            if (signal.aborted || ![404, 409].includes(error.status)) throw error;
          });
          if (cancelledForms <= 3) {
            refresh();
            continue;
          }
          notice += `\n\nOpenCode repeatedly requested an interactive form (${String(title).slice(0, 240)}). Stopped so the session does not loop.\n`;
        }
        if (notice) {
          text = output.flush(notice);
          await interrupt(run.service, active);
          await updateSessionMapping(session);
          return text;
        }
        const failure = assistants.find((item) => item.error)?.error;
        if (failure) throw failure;
        if (last?.finish === "error") {
          throw Object.assign(new Error("OpenCode failed without error details."), {
            status: 502,
          });
        }
        const finished =
          after.some((message) => message?.type === "idle") ||
          (last &&
            (last.finish || last.time?.completed) &&
            !/^tool[-_]?calls?$/i.test(last.finish));
        if (!finished) continue;
        if (!text) text = output.flush("(OpenCode finished with no text response)");
        await updateSessionMapping(session, {
          id: resolved.id,
          autoApprove,
          turns: prompt.turns,
          systemHash: prompt.systemHash,
          prefixHash: prompt.prefixHash,
          completedPrefixHash: prompt.completedPrefix(text),
        });
        return text;
      }
      throw timeout;
    } catch (error) {
      if (error && typeof error === "object" && (progressed || run.noReplay)) {
        nonReplayableErrors.add(error);
      }
      if (signal.aborted || error === timeout || error.name === "TimeoutError") {
        await interrupt(run.service, active);
        await updateSessionMapping(session);
        if (signal.aborted) return;
        if (error === timeout) throw error;
      }
      if (attempt || run.noReplay || !isRetryableError(error)) throw error;
      expected = run.service?.generation ?? expected;
    }
  }
}

function json(res, status, body, extraHeaders = {}) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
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

function tokenMatches(token) {
  if (typeof token !== "string") return false;
  const expected = Buffer.from(BRIDGE_TOKEN);
  const received = Buffer.from(token);
  return received.length === expected.length && timingSafeEqual(received, expected);
}

async function workspaceCwd(candidate, trusted) {
  const root = await realpath(CWD);
  if ((BRIDGE_TOKEN && !trusted) || typeof candidate !== "string" || !path.isAbsolute(candidate))
    return root;
  try {
    const dir = await realpath(candidate);
    if (!(await stat(dir)).isDirectory()) return root;
    const roots = trusted ? ALLOWED_CWDS.filter((dir) => path.isAbsolute(dir)) : [];
    for (const allowed of [root, ...roots]) {
      const base = allowed === root ? root : await realpath(allowed).catch(() => undefined);
      if (!base) continue;
      const rel = path.relative(base, dir);
      if (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) return dir;
    }
  } catch {
    /* Use the bridge workspace for missing or inaccessible paths. */
  }
  return root;
}

async function bridgeOptions(payload, headers) {
  const opts = isObject(payload.acode_bridge) ? payload.acode_bridge : {};
  const trusted =
    BRIDGE_TOKEN.length > 0 &&
    (tokenMatches(opts.token) || tokenMatches(headers["x-acode-bridge-token"]));
  const permissionMode = trusted
    ? opts.permissionMode || headers["x-acode-permission-mode"] || "ask"
    : "ask";
  const godMode = trusted && (opts.godMode === true || headers["x-acode-god-mode"] === "true");
  const fullAuto = Boolean(godMode || permissionMode === "full-access");
  const candidate =
    typeof opts.cwd === "string" && opts.cwd.trim() ? opts.cwd : headers["x-acode-cwd"];
  const noRotate =
    opts.noRotate === true ||
    /^(?:1|true)$/i.test(String(headers["x-opencode-no-rotate"] ?? "").trim());
  return {
    clientSession: opts.sessionId || headers["x-acode-session"] || headers["x-opencode-session"],
    autoApprove: fullAuto,
    allowEdits: !fullAuto && permissionMode === "allow-edits",
    structuredTools: opts.structuredTools === true || headers["x-acode-structured-tools"] === "1",
    noRotate,
    effectiveCwd: await workspaceCwd(candidate, trusted),
  };
}

function sessionId(model, firstUser, headers, effectiveCwd, clientSession) {
  const client = [clientSession, headers["x-acode-session"], headers["x-opencode-session"]].find(
    (value) => typeof value === "string" && value.trim(),
  );
  const key = JSON.stringify([
    model,
    client?.trim() ?? null,
    effectiveCwd,
    client ? null : firstUser,
  ]);
  const hash = createHash("sha1").update(key).digest("hex").slice(0, 24);
  return `ses_acode_${hash}`;
}

const server = createServer(async (req, res) => {
  res.setHeader("vary", "Origin");
  const origin = req.headers.origin;
  if (origin !== undefined) {
    if (
      origin !== "capacitor://localhost" &&
      !/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/.test(origin)
    ) {
      return res.writeHead(403).end("Origin not allowed");
    }
    res.setHeader("access-control-allow-origin", origin);
  }
  const host = req.headers.host;
  if (host !== undefined && !/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i.test(host)) {
    res.writeHead(403);
    return res.end("Loopback Host required");
  }
  res.setHeader(
    "access-control-allow-headers",
    "authorization, content-type, x-acode-session, x-opencode-session, " +
      "x-acode-permission-mode, x-acode-god-mode, x-acode-cwd, x-acode-structured-tools, x-acode-bridge-token, x-opencode-no-rotate",
  );
  res.setHeader(
    "access-control-expose-headers",
    "x-agent-pungoe-model, x-agent-pungoe-rotated-from, retry-after-ms, retry-after",
  );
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
      const token = req.headers["x-acode-bridge-token"];
      if (token !== undefined && (!BRIDGE_TOKEN || !tokenMatches(token)))
        return json(res, 403, { ok: false });
      const cooldowns = cooldownState();
      return json(res, 200, {
        ok: true,
        version: BRIDGE_VERSION,
        models: models.length,
        cooldownCount: cooldowns.cooldownCount,
        nextResetMs: cooldowns.nextResetMs,
      });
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
        (requested && list.find((id) => id.endsWith(requested) || requested.endsWith(id))) ||
        (lastWorkingModel && list.includes(lastWorkingModel) ? lastWorkingModel : list[0]);
      if (!model)
        return json(res, 503, { error: { message: "No free OpenCode models available." } });
      const messages = Array.isArray(payload.messages) ? payload.messages : [];
      const prompt = buildPrompt(messages);
      if (!prompt) return json(res, 400, { error: { message: "User message is empty." } });
      let chunk;
      let emitted = false;
      const bridgeOpts = await bridgeOptions(payload, req.headers);
      const { ordered, ready } = bridgeOpts.noRotate
        ? { ordered: [model], ready: [model] }
        : readyModels(model, list);
      if (!ready.length) throw freeLimitError(ordered);
      let lastQuotaError;
      for (const candidate of ready) {
        if (closed()) return;
        try {
          res.setHeader("x-agent-pungoe-model", candidate);
          if (candidate !== model) res.setHeader("x-agent-pungoe-rotated-from", model);
        } catch {
          // Response headers were already flushed by a stream before this rotation.
        }
        const session = sessionId(
          candidate,
          prompt.firstUser,
          req.headers,
          bridgeOpts.effectiveCwd,
          bridgeOpts.clientSession,
        );
        const isFallback = candidate !== model && !bridgeOpts.noRotate;
        const probeCtrl = isFallback ? new AbortController() : undefined;
        let probeTimedOut = false;
        let probeTimer;
        const onParentAbort = () => probeCtrl?.abort(signal.reason);
        if (probeCtrl) {
          signal.addEventListener("abort", onParentAbort, { once: true });
          probeTimer = setTimeout(() => {
            if (!emitted && !chunk && !res.headersSent) {
              probeTimedOut = true;
              probeCtrl.abort(new DOMException("Fallback model timed out", "TimeoutError"));
            }
          }, ROTATE_PROBE_TIMEOUT_MS);
        }
        try {
          const text = await runOpenCode(candidate, prompt, session, {
            ...bridgeOpts,
            signal: probeCtrl?.signal ?? signal,
            onStart: payload.stream
              ? () => {
                  if (chunk || closed()) return;
                  chunk = streamCompletion(res, candidate);
                  heartbeat = setInterval(() => {
                    if (!closed()) res.write(": ping\n\n");
                  }, 5000);
                }
              : undefined,
            onDelta: payload.stream
              ? (content) => {
                  emitted = true;
                  clearTimeout(probeTimer);
                  if (!closed()) res.write(chunk({ content }));
                }
              : undefined,
          });
          if (closed()) return;
          const trimmed = String(text ?? "").trim();
          if (
            isFallback &&
            !emitted &&
            !chunk &&
            !res.headersSent &&
            (probeTimedOut || !trimmed || trimmed === "(OpenCode finished with no text response)")
          ) {
            modelCooldowns.set(candidate, Date.now() + FALLBACK_STALL_COOLDOWN_MS);
            continue;
          }
          modelCooldowns.delete(candidate);
          lastWorkingModel = candidate;
          if (!chunk) return json(res, 200, completionResponse(candidate, text));
          res.write(chunk({}, "stop"));
          return res.end("data: [DONE]\n\n");
        } catch (cause) {
          if (closed()) return;
          const nonReplayable = Boolean(
            cause && typeof cause === "object" && nonReplayableErrors.has(cause),
          );
          if (probeTimedOut && !nonReplayable && !emitted && !chunk && !res.headersSent) {
            modelCooldowns.set(candidate, Date.now() + FALLBACK_STALL_COOLDOWN_MS);
            continue;
          }
          if (!quota(cause) || nonReplayable || emitted || chunk || res.headersSent) throw cause;
          coolModel(candidate, cause);
          if (bridgeOpts.noRotate) throw cause;
          lastQuotaError ??= cause;
        } finally {
          clearTimeout(probeTimer);
          signal.removeEventListener("abort", onParentAbort);
        }
      }
      throw freeLimitError(ordered, lastQuotaError);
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
        ? "OpenCode free usage limit reached. Retry after quota resets or switch models."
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
  const detail =
    error.code === "EADDRINUSE" ? `EADDRINUSE: 127.0.0.1:${PORT} is already in use` : error.message;
  console.error("opencode-bridge:", detail);
  process.exitCode = 1;
});

async function stopWorkspaceBridge() {
  const root = await realpath(process.cwd());
  const script = path.relative(root, process.argv[1]);
  // Older detached launchers have no Executor handle or PID file.
  async function isWorkspaceBridge(pid) {
    try {
      const proc = `/proc/${pid}`;
      if ((await realpath(`${proc}/cwd`)) !== root) return false;
      if (!/^(?:node|nodejs)\n$/.test(await readFile(`${proc}/comm`, "utf8"))) return false;
      const [bin, entry, extra] = (await readFile(`${proc}/cmdline`, "utf8")).split("\0");
      return /^(?:node|nodejs)$/.test(path.basename(bin)) && entry === script && !extra;
    } catch {
      return false;
    }
  }
  for (const pid of await readdir("/proc")) {
    if (!/^\d+$/.test(pid) || Number(pid) === process.pid || !(await isWorkspaceBridge(pid)))
      continue;
    try {
      process.kill(Number(pid), "SIGTERM");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
    for (let attempt = 0; attempt < 20 && (await isWorkspaceBridge(pid)); attempt++)
      await sleep(50);
  }
}

if (process.argv[2] === "--stop") {
  await stopWorkspaceBridge();
} else {
  server.listen(PORT, "127.0.0.1", async () => {
    console.log(`opencode-bridge listening on http://127.0.0.1:${PORT}/v1 (cwd ${CWD})`);
    await loadModels(true).catch((error) => console.error("models:", error?.message ?? error));
  });
}
