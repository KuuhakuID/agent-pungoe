#!/usr/bin/env node
/**
 * OpenCode CLI for Agent Pungoe.
 *
 * A zero-dependency, OpenCode-style terminal coding agent that runs anywhere Node 18+
 * runs — including Alpine/PRoot inside Acode Terminal. It speaks the OpenAI-compatible
 * chat-completions API (custom endpoints such as OpenRouter, oMLX, LM Studio...),
 * executes file/search/bash tools in the workspace, and can also expose a local
 * OpenAI-compatible endpoint via `serve`.
 *
 * This is an independent CLI surface inspired by OpenCode; it does not embed upstream
 * OpenCode code. Config is read from:
 *   --config <path> | $OPENCODE_CONFIG | <cwd>/.pungoe/opencode/config.json
 *   | ~/.config/opencode/opencode.json | ~/.opencode.json
 * Flags and OPENCODE_* environment variables override the file.
 */
import { exec } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";

export const VERSION = "0.1.0";
const MAX_TOOL_RESULT = 60_000;
const MAX_FILE_BYTES = 400_000;

const TOOLS = [
  {
    name: "read",
    description: "Read a text file in the workspace. Returns numbered lines.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Workspace-relative path" },
        start: { type: "number", description: "First line (1-based, optional)" },
        end: { type: "number", description: "Last line (inclusive, optional)" },
      },
      required: ["path"],
    },
  },
  {
    name: "write",
    description: "Create or overwrite a text file in the workspace.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "edit",
    description: "Replace one exact unique string in a workspace file.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        oldString: { type: "string" },
        newString: { type: "string" },
      },
      required: ["path", "oldString", "newString"],
    },
  },
  {
    name: "list",
    description: "List files and folders under a workspace directory.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory (default: workspace root)" },
        depth: { type: "number", description: "Recursion depth (default 2, max 5)" },
      },
    },
  },
  {
    name: "grep",
    description: "Search file contents with a JavaScript regular expression.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Regular expression source" },
        path: { type: "string", description: "Directory or file (default: workspace root)" },
        ignoreCase: { type: "boolean" },
        maxResults: { type: "number" },
      },
      required: ["pattern"],
    },
  },
  {
    name: "bash",
    description: "Run a shell command in the workspace. Requires --allow-bash or --yolo.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string" },
        timeoutMs: { type: "number" },
      },
      required: ["command"],
    },
  },
];

export function parseCliArgs(argv) {
  const args = [...argv];
  const flags = { _: [] };
  const takesValue = new Set([
    "config",
    "model",
    "base-url",
    "api-key",
    "cwd",
    "max-steps",
    "max-tokens",
    "temperature",
    "timeout",
    "port",
    "session",
    "system-prompt",
  ]);
  while (args.length) {
    const token = args.shift();
    if (token === "--") {
      flags._.push(...args);
      break;
    }
    if (!token.startsWith("--")) {
      flags._.push(token);
      continue;
    }
    const body = token.slice(2);
    const eq = body.indexOf("=");
    if (eq >= 0) {
      flags[body.slice(0, eq)] = body.slice(eq + 1);
      continue;
    }
    if (takesValue.has(body)) {
      const next = args.shift();
      if (next === undefined) throw new Error(`Missing value for --${body}`);
      flags[body] = next;
      continue;
    }
    flags[body] = true;
  }
  return flags;
}

export function maskKey(key) {
  if (!key) return "(none)";
  const value = String(key);
  if (value.length <= 8) return `${value.slice(0, 2)}***`;
  return `${value.slice(0, 4)}…${value.slice(-4)}`;
}

function expandHome(value, home = os.homedir()) {
  if (!value) return value;
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) return path.join(home, value.slice(2));
  return value;
}

export function configCandidates(cwd, home = os.homedir()) {
  return [
    path.join(cwd, ".pungoe", "opencode", "config.json"),
    path.join(home, ".config", "opencode", "opencode.json"),
    path.join(home, ".opencode.json"),
  ];
}

async function readJson(file) {
  const text = await fs.readFile(file, "utf8");
  return JSON.parse(text);
}

function firstProvider(config) {
  const providers = config?.provider && typeof config.provider === "object" ? config.provider : {};
  for (const [id, entry] of Object.entries(providers)) {
    if (!entry || typeof entry !== "object") continue;
    const options = entry.options && typeof entry.options === "object" ? entry.options : entry;
    const baseUrl = options.baseUrl ?? options.baseURL ?? options.url;
    if (baseUrl) return { id, ...options, baseUrl };
  }
  return undefined;
}

/**
 * Normalize the supported config shapes into one effective provider:
 *   { baseUrl, apiKey, model, models, systemPrompt }
 * Supported: flat config, `provider.<id>` with baseUrl/options.baseURL, and OpenCode-style
 * `provider.<id>.options.baseURL` + `provider.<id>.models`.
 */
export function normalizeConfig(raw, { model } = {}) {
  if (!raw || typeof raw !== "object") throw new Error("OpenCode config must be a JSON object.");
  const providers = raw.provider && typeof raw.provider === "object" ? raw.provider : undefined;
  let providerId = undefined;
  let entry = undefined;
  const requested = model ?? raw.model;
  if (providers) {
    if (requested && typeof requested === "string") {
      const prefix = requested.includes("/") ? requested.split("/")[0] : undefined;
      if (prefix && providers[prefix]) {
        providerId = prefix;
        entry = providers[prefix];
      }
    }
    if (!entry) {
      const first = firstProvider(raw);
      if (first) {
        providerId = first.id;
        entry = providers[first.id];
      }
    }
  }
  const options =
    entry && typeof entry === "object"
      ? entry.options && typeof entry.options === "object"
        ? { ...entry, ...entry.options }
        : entry
      : {};
  const baseUrl = String(
    options.baseUrl ?? options.baseURL ?? raw.baseUrl ?? raw.baseURL ?? "",
  ).trim();
  const apiKey = String(options.apiKey ?? raw.apiKey ?? "").trim();
  let configuredModel = requested ?? options.model ?? "";
  if (
    providerId &&
    typeof configuredModel === "string" &&
    configuredModel.startsWith(`${providerId}/`)
  ) {
    configuredModel = configuredModel.slice(providerId.length + 1);
  }
  const models = Array.isArray(options.models)
    ? options.models
    : options.models && typeof options.models === "object"
      ? Object.keys(options.models)
      : Array.isArray(raw.models)
        ? raw.models
        : [];
  return {
    providerId,
    baseUrl,
    apiKey,
    model: String(configuredModel ?? ""),
    models,
    systemPrompt: raw.systemPrompt,
    headers:
      options.headers && typeof options.headers === "object"
        ? options.headers
        : raw.headers && typeof raw.headers === "object"
          ? raw.headers
          : {},
  };
}

export async function loadConfig({
  cwd = process.cwd(),
  home = os.homedir(),
  configPath,
  flags = {},
  env = process.env,
} = {}) {
  const explicit = configPath ?? flags.config ?? env.OPENCODE_CONFIG;
  const candidates = explicit ? [expandHome(String(explicit), home)] : configCandidates(cwd, home);
  let raw = {};
  let source;
  const errors = [];
  for (const candidate of candidates) {
    try {
      raw = await readJson(candidate);
      source = candidate;
      break;
    } catch (error) {
      if (error?.code !== "ENOENT") errors.push(`${candidate}: ${error.message}`);
    }
  }
  if (!source && errors.length)
    throw new Error(`Cannot read OpenCode config:\n${errors.join("\n")}`);
  const config = normalizeConfig(raw, { model: flags.model ?? env.OPENCODE_MODEL });
  config.baseUrl = String(
    flags["base-url"] ?? env.OPENCODE_BASE_URL ?? config.baseUrl ?? "",
  ).trim();
  config.apiKey = String(flags["api-key"] ?? env.OPENCODE_API_KEY ?? config.apiKey ?? "").trim();
  config.model = String(flags.model ?? env.OPENCODE_MODEL ?? config.model ?? "").trim();
  config.systemPrompt = flags["system-prompt"] ?? env.OPENCODE_SYSTEM_PROMPT ?? config.systemPrompt;
  config.source = source;
  if (!config.baseUrl) {
    throw new Error(
      "No provider base URL. Create .pungoe/opencode/config.json (or ~/.config/opencode/opencode.json) " +
        'such as {"baseUrl":"https://api.example.com/v1","apiKey":"...","model":"..."} ' +
        "or pass --base-url/--api-key/--model.",
    );
  }
  if (!/^https?:\/\//i.test(config.baseUrl)) {
    throw new Error(
      `Provider base URL must start with http:// or https:// (got "${config.baseUrl}").`,
    );
  }
  if (!config.model)
    throw new Error("No model configured. Pass --model or set it in the config file.");
  return config;
}

function trimSlash(value) {
  return String(value).replace(/\/+$/, "");
}

export function isInside(root, target) {
  const base = path.resolve(root);
  const full = path.resolve(target);
  if (process.platform === "win32") {
    const b = base.toLowerCase();
    const f = full.toLowerCase();
    return f === b || f.startsWith(b.endsWith("\\") ? b : `${b}\\`);
  }
  return full === base || full.startsWith(base.endsWith(path.sep) ? base : `${base}${path.sep}`);
}

/** Resolve a path and verify the real (symlink-free) target stays in the workspace. */
async function safePath(root, input, { forWrite = false } = {}) {
  const resolved = path.resolve(root, String(input ?? "."));
  if (!isInside(root, resolved)) throw new Error(`Path escapes the workspace: ${input}`);
  if (forWrite) {
    await fs.mkdir(path.dirname(resolved), { recursive: true });
    const parent = await fs.realpath(path.dirname(resolved));
    if (!isInside(root, parent)) throw new Error(`Path escapes the workspace: ${input}`);
    try {
      const existing = await fs.realpath(resolved);
      if (!isInside(root, existing)) throw new Error(`Path escapes the workspace: ${input}`);
      return existing;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      return resolved;
    }
  }
  const real = await fs.realpath(resolved);
  if (!isInside(root, real)) throw new Error(`Path escapes the workspace: ${input}`);
  return real;
}

async function walk(dir, out, depth, maxDepth, skip) {
  if (depth > maxDepth) return;
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (skip.has(entry.name) || entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    out.push({ path: full, entry });
    if (entry.isDirectory()) await walk(full, out, depth + 1, maxDepth, skip);
  }
}

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "coverage",
  ".gradle",
  "__pycache__",
]);

export function createToolset({
  cwd,
  allowBash = false,
  readOnly = false,
  bashTimeoutMs = 120_000,
  signal,
} = {}) {
  // `.native` matches fs.promises.realpath on Windows (expands 8.3 short names).
  const root = realpathSync.native(path.resolve(cwd ?? process.cwd()));
  const tools = {
    async read({ path: input, start, end }) {
      const file = await safePath(root, input);
      const stat = await fs.stat(file);
      if (stat.size > MAX_FILE_BYTES)
        throw new Error(`File is too large (${stat.size} bytes > ${MAX_FILE_BYTES}).`);
      const text = await fs.readFile(file, "utf8");
      const lines = text.split(/\r?\n/);
      const from = Math.max(1, Number(start) || 1);
      const to = Math.min(lines.length, Number(end) || lines.length);
      const numbered = lines.slice(from - 1, to).map((line, index) => `${from + index}: ${line}`);
      return numbered.join("\n") || "(empty file)";
    },
    async write({ path: input, content }) {
      if (readOnly) throw new Error("Read-only mode: write is disabled.");
      const file = await safePath(root, input, { forWrite: true });
      await fs.writeFile(file, String(content ?? ""), "utf8");
      const rel = path.relative(root, file).split(path.sep).join("/");
      return `Wrote ${String(content ?? "").length} chars to ${rel || "."}`;
    },
    async edit({ path: input, oldString, newString }) {
      if (readOnly) throw new Error("Read-only mode: edit is disabled.");
      const file = await safePath(root, input, { forWrite: true });
      const text = await fs.readFile(file, "utf8");
      const needle = String(oldString ?? "");
      if (!needle) throw new Error("oldString must not be empty.");
      const first = text.indexOf(needle);
      if (first < 0) throw new Error("oldString was not found in the file.");
      if (text.indexOf(needle, first + needle.length) >= 0) {
        throw new Error("oldString is not unique; include more surrounding context.");
      }
      await fs.writeFile(
        file,
        text.slice(0, first) + String(newString ?? "") + text.slice(first + needle.length),
        "utf8",
      );
      return `Edited ${path.relative(root, file).split(path.sep).join("/")}`;
    },
    async list({ path: input, depth }) {
      const dir = await safePath(root, input ?? ".");
      const entries = [];
      await walk(dir, entries, 1, Math.min(Math.max(Number(depth) || 2, 1), 5), SKIP_DIRS);
      return (
        entries
          .map(
            ({ path: full, entry }) =>
              `${path.relative(root, full).split(path.sep).join("/")}${entry.isDirectory() ? "/" : ""}`,
          )
          .join("\n") || "(empty directory)"
      );
    },
    async grep({ pattern, path: input, ignoreCase, maxResults }) {
      let regex;
      try {
        regex = new RegExp(String(pattern), ignoreCase ? "i" : "");
      } catch (error) {
        throw new Error(`Invalid regular expression: ${error.message}`);
      }
      const target = await safePath(root, input ?? ".");
      const limit = Math.min(Math.max(Number(maxResults) || 100, 1), 500);
      const files = [];
      const stat = await fs.stat(target);
      if (stat.isFile()) files.push(target);
      else {
        const entries = [];
        await walk(target, entries, 1, 12, SKIP_DIRS);
        for (const { path: full, entry } of entries) if (entry.isFile()) files.push(full);
      }
      const results = [];
      for (const file of files) {
        if (results.length >= limit) break;
        let text;
        try {
          const info = await fs.stat(file);
          if (info.size > MAX_FILE_BYTES) continue;
          text = await fs.readFile(file, "utf8");
        } catch {
          continue;
        }
        const lines = text.split(/\r?\n/);
        for (let index = 0; index < lines.length; index++) {
          if (!regex.test(lines[index])) continue;
          results.push(
            `${path.relative(root, file).split(path.sep).join("/")}:${index + 1}: ${lines[index].slice(0, 300)}`,
          );
          if (results.length >= limit) break;
        }
      }
      return results.join("\n") || "(no matches)";
    },
    async bash({ command, timeoutMs }) {
      if (readOnly) throw new Error("Read-only mode: bash is disabled.");
      if (!allowBash) throw new Error("bash is disabled. Re-run with --allow-bash or --yolo.");
      const timeout = Math.min(Math.max(Number(timeoutMs) || bashTimeoutMs, 1_000), 600_000);
      if (signal?.aborted) return "Error: Command aborted.";
      return await new Promise((resolve, reject) => {
        const onResult = (error, stdout, stderr) => {
          const aborted =
            error?.name === "AbortError" ||
            error?.code === "ABORT_ERR" ||
            (Boolean(error) && signal?.aborted === true);
          if (aborted) {
            const body = [stdout, stderr].filter(Boolean).join("\n").trim();
            resolve(`Error: Command aborted.${body ? `\n${body}` : ""}`.slice(0, MAX_TOOL_RESULT));
            return;
          }
          const code = error?.code ?? 0;
          const body = [stdout, stderr].filter(Boolean).join("\n").trim();
          resolve(`exit=${code}\n${body || "(no output)"}`.slice(0, MAX_TOOL_RESULT));
        };
        try {
          exec(
            String(command),
            { cwd: root, timeout, maxBuffer: 2 * 1024 * 1024, signal },
            onResult,
          );
        } catch (error) {
          if (
            error?.name === "AbortError" ||
            error?.code === "ABORT_ERR" ||
            signal?.aborted === true
          ) {
            resolve("Error: Command aborted.");
          } else {
            reject(error);
          }
        }
      });
    },
  };
  return Object.fromEntries(Object.entries(tools).map(([name, run]) => [name, run]));
}

export function toolDefinitions({ allowBash = false, readOnly = false } = {}) {
  return TOOLS.filter((tool) => tool.name !== "bash" || (allowBash && !readOnly)).map((tool) => ({
    type: "function",
    function: tool,
  }));
}

async function readAgentsFile(cwd) {
  for (const candidate of [path.join(cwd, "AGENTS.md"), path.join(cwd, ".agents", "AGENTS.md")]) {
    try {
      const text = await fs.readFile(candidate, "utf8");
      return `\n\nProject instructions (${path.relative(cwd, candidate)}):\n${text.slice(0, 12_000)}`;
    } catch {
      // Not present.
    }
  }
  return "";
}

export async function buildSystemPrompt({ cwd, extra }) {
  const agents = await readAgentsFile(cwd);
  return (
    "You are OpenCode, a terminal coding agent running inside Acode on the user's machine. " +
    "Work in the current repository, read files before editing, keep changes minimal, and verify with commands when possible. " +
    "Use the provided tools; never invent file contents. Prefer concise answers.\n" +
    `Workspace: ${cwd}\n` +
    `Shell tools: ${"(enable with --allow-bash or --yolo)"}` +
    `${extra ? `\n\n${extra}` : ""}` +
    agents
  );
}

/** OpenCode Zen wants a session/client identity even on the free tier. */
function effectiveHeaders(config) {
  const headers = { ...config.headers };
  let host = "";
  try {
    host = new URL(config.baseUrl).hostname.toLowerCase();
  } catch {
    host = "";
  }
  if (host === "opencode.ai" || host.endsWith(".opencode.ai")) {
    headers["x-opencode-client"] ??= "cli";
    headers["x-opencode-project"] ??= "global";
    headers["x-opencode-session"] ??= randomUUID();
    headers.origin ??= "https://opencode.ai";
  }
  return headers;
}

async function postChat(config, body, { fetchImpl = fetch, signal } = {}) {
  const url = `${trimSlash(config.baseUrl)}/chat/completions`;
  const headers = {
    "content-type": "application/json",
    ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
    ...effectiveHeaders(config),
  };
  const response = await fetchImpl(url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal,
  });
  const text = await response.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  if (!response.ok) {
    const message = json?.error?.message ?? json?.message ?? text.slice(0, 300);
    const friendly = /Free usage limit reached/i.test(String(message))
      ? "OpenCode Zen free usage limit reached for this network (daily reset). Try another network, model, or OpenCode Go."
      : message;
    const error = new Error(`Provider HTTP ${response.status}: ${friendly}`);
    error.status = response.status;
    throw error;
  }
  return json;
}

/**
 * Non-interactive agent runner. Exported for tests; `fetchImpl` is injectable.
 * Returns { text, steps, usage, messages, sessionFile }.
 */
export async function runAgent({
  config,
  prompt,
  cwd = process.cwd(),
  history = [],
  maxSteps = 12,
  maxTokens = 2048,
  temperature = 0,
  allowBash = false,
  readOnly = false,
  timeoutMs = 300_000,
  fetchImpl = fetch,
  onEvent,
  systemPrompt,
  saveSession = true,
} = {}) {
  const root = path.resolve(cwd);
  const controller = new AbortController();
  const tools = createToolset({ cwd: root, allowBash, readOnly, signal: controller.signal });
  const definitions = toolDefinitions({ allowBash, readOnly });
  const system =
    systemPrompt ?? (await buildSystemPrompt({ cwd: root, extra: config.systemPrompt }));
  const messages = [
    { role: "system", content: system },
    ...history,
    { role: "user", content: String(prompt ?? "") },
  ];
  const steps = [];
  let usage;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    for (let step = 0; step < Math.max(1, Number(maxSteps) || 12); step++) {
      if (controller.signal.aborted) throw abortError(controller.signal);
      const body = {
        model: config.model,
        messages,
        max_tokens: Math.max(1, Number(maxTokens) || 2048),
        temperature: Number.isFinite(Number(temperature)) ? Number(temperature) : 0,
      };
      if (definitions.length) {
        body.tools = definitions;
        body.tool_choice = "auto";
      }
      let json;
      try {
        json = await postChat(config, body, { fetchImpl, signal: controller.signal });
      } catch (error) {
        if ((error.status === 429 || error.status >= 500) && step < 2) {
          await new Promise((resolve) => setTimeout(resolve, 800));
          json = await postChat(config, body, { fetchImpl, signal: controller.signal });
        } else {
          throw error;
        }
      }
      usage = json?.usage ?? usage;
      const message = json?.choices?.[0]?.message;
      if (!message) throw new Error("Provider returned no message.");
      messages.push(message);
      const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
      if (!calls.length) {
        const text = typeof message.content === "string" ? message.content : "";
        if (!text.trim() && step === 0) throw new Error("Provider returned an empty answer.");
        const sessionFile = saveSession ? await saveSessionFile(root, messages, steps) : undefined;
        return { text, steps, usage, messages, sessionFile };
      }
      for (const call of calls) {
        const name = call?.function?.name;
        let args = {};
        let rawArgs = call?.function?.arguments ?? "{}";
        try {
          args = typeof rawArgs === "string" ? JSON.parse(rawArgs) : rawArgs;
        } catch {
          args = {};
        }
        let result;
        const started = Date.now();
        if (!tools[name]) {
          result = `Error: unknown tool "${name}". Available: ${Object.keys(tools).join(", ")}`;
        } else {
          try {
            result = await tools[name](args);
          } catch (error) {
            result = `Error: ${error.message}`;
          }
        }
        if (controller.signal.aborted) throw abortError(controller.signal);
        const record = {
          tool: name,
          args,
          result: String(result).slice(0, 4_000),
          ms: Date.now() - started,
        };
        steps.push(record);
        onEvent?.({ type: "tool", ...record });
        messages.push({
          role: "tool",
          tool_call_id: call.id ?? `call_${steps.length}`,
          content: String(result).slice(0, MAX_TOOL_RESULT),
        });
      }
      onEvent?.({ type: "step", step: step + 1, usage });
    }
    const sessionFile = saveSession ? await saveSessionFile(root, messages, steps) : undefined;
    return {
      text: "(step limit reached without a final answer)",
      steps,
      usage,
      messages,
      sessionFile,
    };
  } finally {
    clearTimeout(timer);
  }
}

function abortError(signal) {
  const reason = signal?.reason;
  if (reason !== undefined) return reason;
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

async function saveSessionFile(cwd, messages, steps) {
  try {
    const dir = path.join(cwd, ".pungoe", "opencode", "sessions");
    await fs.mkdir(dir, { recursive: true });
    const name = `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}.json`;
    const file = path.join(dir, name);
    await fs.writeFile(
      file,
      JSON.stringify({ version: VERSION, at: new Date().toISOString(), messages, steps }, null, 2),
      "utf8",
    );
    return file;
  } catch {
    return undefined;
  }
}

async function listModels(config, fetchImpl = fetch) {
  const url = `${trimSlash(config.baseUrl)}/models`;
  const response = await fetchImpl(url, {
    headers: {
      accept: "application/json",
      ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
      ...effectiveHeaders(config),
    },
  });
  const text = await response.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  if (!response.ok) throw new Error(`Models HTTP ${response.status}: ${text.slice(0, 200)}`);
  const ids = Array.isArray(json?.data)
    ? json.data.map((model) => model.id).filter(Boolean)
    : Array.isArray(json?.models)
      ? json.models
      : config.models;
  return ids;
}

async function runDoctor(config, { cwd, flags }) {
  const report = {
    version: VERSION,
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    cwd,
    config: config.source ?? "(flags/env only)",
    baseUrl: config.baseUrl,
    model: config.model,
    apiKey: maskKey(config.apiKey),
    checks: {},
  };
  try {
    const ids = await listModels(config, fetch);
    report.checks.models = { ok: true, count: ids.length };
    report.modelsSample = ids.slice(0, 10);
  } catch (error) {
    report.checks.models = { ok: false, error: error.message };
  }
  if (flags.json) return report;
  return [
    `opencode ${report.version} (node ${report.node}, ${report.platform})`,
    `cwd      ${report.cwd}`,
    `config   ${report.config}`,
    `baseUrl  ${report.baseUrl}`,
    `model    ${report.model}`,
    `apiKey   ${report.apiKey}`,
    `models   ${report.checks.models.ok ? `OK (${report.checks.models.count})` : `FAIL: ${report.checks.models.error}`}`,
  ].join("\n");
}

function helpText() {
  return `opencode ${VERSION} — terminal coding agent for Acode

Usage:
  opencode run <prompt...> [options]     Run one coding task
  opencode chat [options]                Interactive session
  opencode models [--json]               List provider models
  opencode doctor [--json]               Show config and connectivity
  opencode serve [--port 4096]           Local OpenAI-compatible proxy
  opencode help

Options:
  --config <file>        Config JSON (default: .pungoe/opencode/config.json, ~/.config/opencode/opencode.json)
  --model <id>           Model id
  --base-url <url>       OpenAI-compatible base URL (…/v1)
  --api-key <key>        API key
  --cwd <dir>            Workspace (default: current directory)
  --max-steps <n>        Max tool iterations (default 12)
  --max-tokens <n>       Max completion tokens (default 2048)
  --temperature <n>      Sampling temperature (default 0)
  --timeout <ms>         Whole-run timeout (default 300000)
  --allow-bash           Enable the bash tool
  --yolo                 Enable bash + writes (same as --allow-bash here)
  --read-only            Disable write/edit/bash
  --json                 Machine-readable output
  --no-session           Do not save the transcript under .pungoe/opencode/sessions
  --port <n>             Port for serve (default 4096)

Env: OPENCODE_CONFIG, OPENCODE_BASE_URL, OPENCODE_API_KEY, OPENCODE_MODEL
`;
}

async function runCommand(flags, config, cwd) {
  const prompt = flags._.slice(1).join(" ").trim();
  if (!prompt) throw new Error("Usage: opencode run <prompt...>");
  const result = await runAgent({
    config,
    prompt,
    cwd,
    maxSteps: Number(flags["max-steps"]) || 12,
    maxTokens: Number(flags["max-tokens"]) || 2048,
    temperature: flags.temperature ?? 0,
    allowBash: Boolean(flags["allow-bash"] || flags.yolo),
    readOnly: Boolean(flags["read-only"]),
    timeoutMs: Number(flags.timeout) || 300_000,
    saveSession: !flags["no-session"],
    onEvent:
      flags.verbose && !flags.json
        ? (event) => console.error(`[${event.type}] ${event.tool ?? ""}`)
        : undefined,
  });
  if (flags.json) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          text: result.text,
          steps: result.steps,
          usage: result.usage,
          session: result.sessionFile,
        },
        null,
        2,
      ),
    );
  } else {
    if (result.steps.length && flags.verbose)
      console.error(`(${result.steps.length} tool call${result.steps.length === 1 ? "" : "s"})`);
    console.log(result.text);
  }
  return 0;
}

async function chatCommand(flags, config, cwd) {
  if (!process.stdin.isTTY)
    throw new Error("chat needs an interactive terminal; use `opencode run` instead.");
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: "opencode> ",
  });
  let history = [];
  console.log(
    `opencode ${VERSION} — ${config.model} @ ${trimSlash(config.baseUrl)} (type /help, /exit)`,
  );
  rl.prompt();
  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (line === "/exit" || line === "/quit") break;
    if (line === "/clear") {
      history = [];
      console.log("(history cleared)");
      rl.prompt();
      continue;
    }
    if (line === "/help") {
      console.log("Commands: /exit, /clear, /model <id>, /help. Shell tools need --allow-bash.");
      rl.prompt();
      continue;
    }
    if (line.startsWith("/model ")) {
      config.model = line.slice(7).trim();
      console.log(`model = ${config.model}`);
      rl.prompt();
      continue;
    }
    if (!line) {
      rl.prompt();
      continue;
    }
    try {
      const result = await runAgent({
        config,
        prompt: line,
        cwd,
        history,
        maxSteps: Number(flags["max-steps"]) || 12,
        maxTokens: Number(flags["max-tokens"]) || 2048,
        temperature: flags.temperature ?? 0,
        allowBash: Boolean(flags["allow-bash"] || flags.yolo),
        readOnly: Boolean(flags["read-only"]),
        timeoutMs: Number(flags.timeout) || 300_000,
        saveSession: false,
      });
      history = result.messages.filter((message) => message.role !== "system");
      console.log(`\n${result.text}\n`);
    } catch (error) {
      console.error(`error: ${error.message}`);
    }
    rl.prompt();
  }
  rl.close();
  if (!flags["no-session"]) await saveSessionFile(cwd, history, []);
  return 0;
}

async function serveCommand(flags, config, cwd) {
  const port = Math.max(1, Math.min(Number(flags.port) || 4096, 65535));
  const base = trimSlash(config.baseUrl);
  const headersFor = {
    ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}),
    ...effectiveHeaders(config),
  };
  const server = createServer(async (req, res) => {
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader("access-control-allow-headers", "authorization, content-type");
    res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
    if (req.method === "OPTIONS") {
      res.writeHead(204).end();
      return;
    }
    try {
      if (req.method === "GET" && (req.url === "/health" || req.url === "/")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, version: VERSION, model: config.model }));
        return;
      }
      if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
        const ids = await listModels(config, fetch);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            object: "list",
            data: ids.map((id) => ({
              id,
              object: "model",
              owned_by: config.providerId ?? "opencode",
            })),
          }),
        );
        return;
      }
      if (req.method === "POST" && req.url?.startsWith("/v1/chat/completions")) {
        let body = "";
        for await (const chunk of req) body += chunk;
        const payload = JSON.parse(body || "{}");
        const upstream = await fetch(`${base}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", ...headersFor },
          body: JSON.stringify({ ...payload, model: payload.model ?? config.model }),
        });
        res.writeHead(upstream.status, {
          "content-type": upstream.headers.get("content-type") ?? "application/json",
          "cache-control": "no-cache",
        });
        if (upstream.body) {
          for await (const chunk of upstream.body) res.write(chunk);
        }
        res.end();
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Not found" } }));
    } catch (error) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: error.message } }));
    }
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  console.log(`opencode serve listening on http://127.0.0.1:${port}/v1 (cwd ${cwd})`);
  await new Promise(() => undefined);
}

export async function main(argv = process.argv.slice(2)) {
  const flags = parseCliArgs(argv);
  const command = flags._[0] ?? "help";
  const cwd = path.resolve(flags.cwd ?? process.cwd());
  if (flags.version || command === "version") {
    console.log(VERSION);
    return 0;
  }
  if (command === "help" || flags.help) {
    console.log(helpText());
    return 0;
  }
  if (command === "serve") {
    const config = await loadConfig({ cwd, flags });
    return await serveCommand(flags, config, cwd);
  }
  const config = await loadConfig({ cwd, flags });
  if (command === "models") {
    const ids = await listModels(config, fetch);
    if (flags.json) console.log(JSON.stringify(ids, null, 2));
    else console.log(ids.join("\n"));
    return 0;
  }
  if (command === "doctor") {
    console.log(await runDoctor(config, { cwd, flags }));
    return 0;
  }
  if (command === "run") return await runCommand(flags, config, cwd);
  if (command === "chat") return await chatCommand(flags, config, cwd);
  throw new Error(`Unknown command "${command}". Run: opencode help`);
}

const invokedDirectly =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  main().then(
    (code) => process.exit(code ?? 0),
    (error) => {
      console.error(`opencode: ${error.message}`);
      process.exit(1);
    },
  );
}
