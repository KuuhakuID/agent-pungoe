#!/usr/bin/env node
/**
 * Pungoe Companion — optional, standalone, zero-dependency companion server for
 * Agent Pungoe. It lives outside plugin.zip and only runs when the user
 * explicitly opts in.
 *
 * Security model:
 * - Loopback bind by default (127.0.0.1). Non-loopback binds refuse to start
 *   without PUNGOE_COMPANION_TOKEN.
 * - Bearer-token authentication on every job endpoint; /health is public and
 *   leaks no configuration.
 * - Explicit allowlist of pure / read-only job handlers. No shell, no child
 *   processes, no filesystem writes, no eval, no outbound network calls.
 * - Bounded request bodies, bounded handlers, constant-time token comparison.
 *
 * Env:
 *   PUNGOE_COMPANION_TOKEN  Bearer token (required for non-loopback binds).
 *   PUNGOE_COMPANION_HOST   Bind address (default 127.0.0.1).
 *   PUNGOE_COMPANION_PORT   TCP port (default 8765; 0 picks a free port).
 *
 * Endpoints:
 *   GET  /health    -> JSON health information (no auth required).
 *   POST /v1/jobs   -> { job, payload? } -> { ok, job, result } (Bearer auth).
 *   POST /jobs      -> alias of /v1/jobs.
 *
 * Start: node companion/pungoe-companion.mjs [--help] [--version]
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

export const VERSION = "1.0.0";
export const SERVICE_NAME = "pungoe-companion";
export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 8765;
export const MIN_TOKEN_LENGTH = 16;
export const MAX_TOKEN_LENGTH = 4096;
export const MAX_BODY_BYTES = 64 * 1024;
export const MAX_ECHO_LENGTH = 4096;
export const BODY_TIMEOUT_MS = 10_000;
export const REQUEST_TIMEOUT_MS = 15_000;

export const ALLOWED_JOBS = Object.freeze(["ping", "echo", "time", "stat", "list-jobs"]);

const JOB_ROUTES = new Set(["/v1/jobs", "/jobs"]);

const HELP_TEXT = `Pungoe Companion ${VERSION} — optional local companion server for Agent Pungoe.

Usage:
  node companion/pungoe-companion.mjs [--help] [--version]

Environment:
  PUNGOE_COMPANION_TOKEN   Bearer token for job endpoints (>= ${MIN_TOKEN_LENGTH} chars recommended).
                           Required when binding to a non-loopback host.
  PUNGOE_COMPANION_HOST    Bind address (default: ${DEFAULT_HOST}).
  PUNGOE_COMPANION_PORT    TCP port (default: ${DEFAULT_PORT}; 0 picks a free port).

Endpoints:
  GET  /health     JSON health check (no auth required).
  POST /v1/jobs    Run an allowlisted job (Authorization: Bearer <token>).
  POST /jobs       Alias of /v1/jobs.

Jobs:
  ${ALLOWED_JOBS.join(", ")}

Request body: { "job": "ping" | "echo" | "time" | "stat" | "list-jobs", "payload"?: ... }
`;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

/**
 * Normalize a bind host from the environment. Bracketed IPv6 literals are
 * accepted for convenience and stripped for `server.listen`.
 */
export function normalizeBindHost(host) {
  if (typeof host !== "string") throw new Error("PUNGOE_COMPANION_HOST must be a string.");
  const trimmed = host.trim();
  if (!trimmed) return DEFAULT_HOST;
  if (/[\s/?#@]/.test(trimmed)) throw new Error("PUNGOE_COMPANION_HOST is invalid.");
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) return trimmed.slice(1, -1);
  return trimmed;
}

function normalizeHostname(hostname) {
  return String(hostname)
    .trim()
    .toLowerCase()
    .replace(/^\[/, "")
    .replace(/\]$/, "")
    .replace(/\.$/, "");
}

function parseIpv4(host) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return undefined;
  const octets = match.slice(1).map((part) => Number(part));
  if (octets.some((octet) => octet > 255)) return undefined;
  return octets;
}

function parseMappedIpv4(host) {
  const dotted = /^::(?:ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/.exec(host);
  if (dotted) return parseIpv4(dotted[1]);
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (!hex) return undefined;
  const hi = parseInt(hex[1], 16);
  const lo = parseInt(hex[2], 16);
  return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
}

/** Whether a bind host only accepts loopback connections. */
export function isLoopbackHost(host) {
  if (typeof host !== "string") return false;
  const value = normalizeHostname(host);
  if (!value) return false;
  if (value === "localhost" || value === "::1" || value === "0:0:0:0:0:0:0:1") return true;
  const ipv4 = parseIpv4(value) ?? parseMappedIpv4(value);
  return Boolean(ipv4 && ipv4[0] === 127);
}

/**
 * Resolve and validate configuration from environment variables. Throws a
 * plain Error with a user-facing message on invalid values (never includes the
 * token value).
 */
export function resolveCompanionConfig(env = process.env) {
  const source = env && typeof env === "object" ? env : {};

  const rawToken = source.PUNGOE_COMPANION_TOKEN;
  if (rawToken !== undefined && rawToken !== null && typeof rawToken !== "string") {
    throw new Error("PUNGOE_COMPANION_TOKEN must be a string.");
  }
  const token = typeof rawToken === "string" ? rawToken : "";
  if (token.length > MAX_TOKEN_LENGTH) {
    throw new Error(`PUNGOE_COMPANION_TOKEN is too long (maximum ${MAX_TOKEN_LENGTH} characters).`);
  }
  for (let index = 0; index < token.length; index += 1) {
    const code = token.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f) {
      throw new Error("PUNGOE_COMPANION_TOKEN must not contain whitespace or control characters.");
    }
  }

  const rawHost = source.PUNGOE_COMPANION_HOST;
  let host = DEFAULT_HOST;
  if (rawHost !== undefined && rawHost !== null && rawHost !== "") {
    host = normalizeBindHost(rawHost);
  }

  const rawPort = source.PUNGOE_COMPANION_PORT;
  let port = DEFAULT_PORT;
  if (rawPort !== undefined && rawPort !== null && rawPort !== "") {
    if (typeof rawPort === "number") {
      if (!Number.isInteger(rawPort) || rawPort < 0 || rawPort > 65535) {
        throw new Error("PUNGOE_COMPANION_PORT must be an integer from 0 to 65535.");
      }
      port = rawPort;
    } else if (typeof rawPort === "string") {
      const trimmed = rawPort.trim();
      if (!/^\d+$/.test(trimmed)) {
        throw new Error("PUNGOE_COMPANION_PORT must be an integer from 0 to 65535.");
      }
      port = Number(trimmed);
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw new Error("PUNGOE_COMPANION_PORT must be an integer from 0 to 65535.");
      }
    } else {
      throw new Error("PUNGOE_COMPANION_PORT must be an integer from 0 to 65535.");
    }
  }

  return { token, host, port, loopback: isLoopbackHost(host) };
}

/**
 * Validate startup policy. Refuses missing tokens on non-loopback binds and
 * returns non-fatal warnings for short tokens / unauthenticated loopback mode.
 */
export function validateStartupConfig(config) {
  const warnings = [];
  if (!config || typeof config !== "object") {
    throw new Error("Companion configuration is missing.");
  }
  if (!config.token) {
    if (!config.loopback) {
      throw new Error(
        `Refusing to start without PUNGOE_COMPANION_TOKEN on non-loopback host "${config.host}". ` +
          "Set PUNGOE_COMPANION_TOKEN or bind PUNGOE_COMPANION_HOST to 127.0.0.1.",
      );
    }
    warnings.push(
      "PUNGOE_COMPANION_TOKEN is not set; job endpoints will reject requests on loopback.",
    );
  } else if (config.token.length < MIN_TOKEN_LENGTH) {
    warnings.push(
      `PUNGOE_COMPANION_TOKEN is shorter than ${MIN_TOKEN_LENGTH} characters; use a longer random token.`,
    );
  }
  return warnings;
}

/** Constant-time bearer-token verification. Never echoes the token. */
export function verifyBearer(header, expectedToken) {
  if (typeof header !== "string" || typeof expectedToken !== "string" || !expectedToken) {
    return false;
  }
  const match = /^Bearer[ \t]+(\S+)$/i.exec(header.trim());
  if (!match) return false;
  const providedDigest = createHash("sha256").update(match[1], "utf8").digest();
  const expectedDigest = createHash("sha256").update(expectedToken, "utf8").digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.headersSent) {
    res.end();
    return;
  }
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    ...extraHeaders,
  });
  res.end(body);
}

function readJsonBody(req, maxBytes, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let total = 0;
    const chunks = [];
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      finish(new HttpError(408, "Request body timed out."));
      req.resume();
    }, timeoutMs);

    const declaredLength = Number(req.headers["content-length"]);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      finish(new HttpError(413, "Payload too large."));
      req.resume();
      return;
    }

    req.on("data", (chunk) => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > maxBytes) {
        chunks.length = 0;
        finish(new HttpError(413, "Payload too large."));
        req.resume();
        return;
      }
      chunks.push(buffer);
    });
    req.on("end", () => {
      if (settled) return;
      const raw = Buffer.concat(chunks, total).toString("utf8");
      if (!raw.trim()) {
        finish(new HttpError(400, "Request body must be a JSON object."));
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        finish(new HttpError(400, "Invalid JSON body."));
        return;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        finish(new HttpError(400, "Request body must be a JSON object."));
        return;
      }
      finish(null, parsed);
    });
    req.on("error", () => finish(new HttpError(400, "Request body could not be read.")));
    req.on("aborted", () => finish(new HttpError(400, "Request aborted.")));
  });
}

function extractEchoText(payload, token) {
  let value = "";
  if (payload === undefined || payload === null) {
    value = "";
  } else if (typeof payload === "string") {
    value = payload;
  } else if (typeof payload === "object" && !Array.isArray(payload)) {
    const source = Object.prototype.hasOwnProperty.call(payload, "text")
      ? payload.text
      : Object.prototype.hasOwnProperty.call(payload, "message")
        ? payload.message
        : undefined;
    if (source === undefined) {
      value = "";
    } else if (typeof source === "string") {
      value = source;
    } else {
      throw new HttpError(400, "Echo payload text must be a string.");
    }
  } else {
    throw new HttpError(400, "Echo payload must be a string or an object with a text field.");
  }
  if (value.length > MAX_ECHO_LENGTH) {
    throw new HttpError(400, `Echo payload is too long (maximum ${MAX_ECHO_LENGTH} characters).`);
  }
  if (token && value.includes(token)) {
    value = value.split(token).join("[REDACTED]");
  }
  return value;
}

function executeJob(job, payload, state) {
  switch (job) {
    case "ping":
      return { pong: true };
    case "echo":
      return { text: extractEchoText(payload, state.token) };
    case "time": {
      const nowMs = state.now();
      return { now: new Date(nowMs).toISOString(), epochMs: nowMs };
    }
    case "stat":
      return {
        version: state.version,
        uptimeSeconds: Math.max(0, Math.floor((state.now() - state.startedAt) / 1000)),
        jobs: [...ALLOWED_JOBS],
      };
    case "list-jobs":
      return { jobs: [...ALLOWED_JOBS] };
    default:
      throw new HttpError(400, "Unknown job.");
  }
}

async function handleRequest(req, res, state) {
  let pathname = "/";
  try {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    pathname = url.pathname;
  } catch {
    sendJson(res, 400, { ok: false, error: "Invalid request URL." });
    return;
  }

  if (pathname === "/health" || pathname === "/healthz") {
    if (req.method !== "GET") {
      sendJson(res, 405, { ok: false, error: "Method not allowed." }, { Allow: "GET" });
      return;
    }
    const uptimeSeconds = Math.max(0, Math.floor((state.now() - state.startedAt) / 1000));
    sendJson(res, 200, {
      ok: true,
      service: SERVICE_NAME,
      name: SERVICE_NAME,
      version: state.version,
      uptimeSeconds,
      authenticated: verifyBearer(req.headers.authorization, state.token),
    });
    return;
  }

  if (JOB_ROUTES.has(pathname)) {
    if (!verifyBearer(req.headers.authorization, state.token)) {
      sendJson(res, 401, { ok: false, error: "Unauthorized." }, { "WWW-Authenticate": "Bearer" });
      req.resume();
      return;
    }
    if (req.method !== "POST") {
      sendJson(res, 405, { ok: false, error: "Method not allowed." }, { Allow: "POST" });
      req.resume();
      return;
    }

    let body;
    try {
      body = await readJsonBody(req, state.maxBodyBytes, state.bodyTimeoutMs);
    } catch (error) {
      if (error instanceof HttpError) {
        const extra = error.status === 413 || error.status === 408 ? { Connection: "close" } : {};
        sendJson(res, error.status, { ok: false, error: error.message }, extra);
        return;
      }
      throw error;
    }

    const job = body.job;
    if (typeof job !== "string" || !job) {
      sendJson(res, 400, { ok: false, error: "Missing or invalid job." });
      return;
    }
    if (!ALLOWED_JOBS.includes(job)) {
      sendJson(res, 400, { ok: false, error: "Unknown job." });
      return;
    }
    try {
      const result = executeJob(job, body.payload, state);
      sendJson(res, 200, { ok: true, job, result });
    } catch (error) {
      if (error instanceof HttpError) {
        sendJson(res, error.status, { ok: false, error: error.message });
        return;
      }
      throw error;
    }
    return;
  }

  sendJson(res, 404, { ok: false, error: "Not found." });
}

/**
 * Create the companion HTTP server without binding it. Callers may pass a
 * custom token, clock, and limits for tests.
 */
export function createCompanionServer(options = {}) {
  const config = options && typeof options === "object" ? options : {};
  const token = typeof config.token === "string" ? config.token : "";
  const version = typeof config.version === "string" ? config.version : VERSION;
  const startedAt =
    typeof config.startedAt === "number" && Number.isFinite(config.startedAt)
      ? config.startedAt
      : Date.now();
  const now = typeof config.now === "function" ? config.now : Date.now;
  const maxBodyBytes =
    Number.isInteger(config.maxBodyBytes) && config.maxBodyBytes > 0
      ? config.maxBodyBytes
      : MAX_BODY_BYTES;
  const bodyTimeoutMs =
    Number.isInteger(config.bodyTimeoutMs) && config.bodyTimeoutMs > 0
      ? config.bodyTimeoutMs
      : BODY_TIMEOUT_MS;
  const requestTimeoutMs =
    Number.isInteger(config.requestTimeoutMs) && config.requestTimeoutMs > 0
      ? config.requestTimeoutMs
      : REQUEST_TIMEOUT_MS;

  const state = { token, version, startedAt, now, maxBodyBytes, bodyTimeoutMs };

  const server = createServer((req, res) => {
    handleRequest(req, res, state).catch(() => {
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: "Internal server error." });
      } else {
        res.end();
      }
    });
  });
  server.requestTimeout = requestTimeoutMs;
  server.headersTimeout = Math.min(requestTimeoutMs, 10_000);
  server.keepAliveTimeout = 5_000;
  server.on("clientError", (_error, socket) => {
    if (socket && socket.writable) {
      socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    }
  });
  return server;
}

function formatHostForUrl(host) {
  if (host.startsWith("[") && host.endsWith("]")) return host;
  return host.includes(":") ? `[${host}]` : host;
}

function installShutdown(server) {
  let closing = false;
  const shutdown = (signal) => {
    if (closing) return;
    closing = true;
    process.stderr.write(`[${SERVICE_NAME}] received ${signal}, shutting down.\n`);
    const forceExit = setTimeout(() => {
      if (typeof server.closeAllConnections === "function") server.closeAllConnections();
      process.exit(0);
    }, 1_000);
    if (typeof forceExit.unref === "function") forceExit.unref();
    server.close(() => {
      clearTimeout(forceExit);
      process.exit(0);
    });
    if (typeof server.closeIdleConnections === "function") server.closeIdleConnections();
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
}

/**
 * CLI entry point. Returns an exit code for immediate exits, or null while the
 * server is listening (the process stays alive until a signal or error).
 */
export function runCli(argv = process.argv.slice(2), env = process.env) {
  if (Array.isArray(argv) && argv.length > 0) {
    const flag = String(argv[0]);
    if (flag === "--help" || flag === "-h") {
      process.stdout.write(HELP_TEXT);
      return 0;
    }
    if (flag === "--version" || flag === "-v") {
      process.stdout.write(`${VERSION}\n`);
      return 0;
    }
    process.stderr.write(
      `[${SERVICE_NAME}] unknown argument: ${flag.slice(0, 40)}\nRun with --help for usage.\n`,
    );
    return 2;
  }

  let resolved;
  try {
    resolved = resolveCompanionConfig(env);
    const warnings = validateStartupConfig(resolved);
    for (const warning of warnings) {
      process.stderr.write(`[${SERVICE_NAME}] warning: ${warning}\n`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Invalid configuration.";
    process.stderr.write(`[${SERVICE_NAME}] configuration error: ${message}\n`);
    return 1;
  }

  const server = createCompanionServer({ token: resolved.token });
  let started = false;
  server.on("error", (error) => {
    const message = error instanceof Error ? error.message : "Unknown server error.";
    process.stderr.write(
      `[${SERVICE_NAME}] failed to listen on ${formatHostForUrl(resolved.host)}:${resolved.port}: ${message}\n`,
    );
    process.exitCode = 1;
    if (started) {
      server.close();
    }
  });
  installShutdown(server);
  server.listen(resolved.port, resolved.host, () => {
    started = true;
    const address = server.address();
    const actualPort =
      address && typeof address === "object" && typeof address.port === "number"
        ? address.port
        : resolved.port;
    process.stdout.write(
      `[${SERVICE_NAME}] listening on http://${formatHostForUrl(resolved.host)}:${actualPort}\n`,
    );
  });
  return null;
}

function isDirectExecution() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const entryUrl = pathToFileURL(entry).href;
    if (process.platform === "win32") {
      return import.meta.url.toLowerCase() === entryUrl.toLowerCase();
    }
    return import.meta.url === entryUrl;
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  const code = runCli();
  if (typeof code === "number" && code !== 0) process.exitCode = code;
}
