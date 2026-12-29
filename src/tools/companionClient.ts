/**
 * Typed WebView client for the optional Pungoe companion server
 * (`companion/pungoe-companion.mjs`).
 *
 * The companion is an opt-in helper that listens on loopback by default.
 * Requests use bearer-token auth and are limited to an explicit allowlist of
 * read-only, side-effect-free jobs. Loopback hosts are allowed by default;
 * RFC1918 / `.local` hosts require `allowLan`, and Tailscale
 * `100.64.0.0/10` / `.ts.net` hosts require `allowTailscale`. Cloud metadata
 * hosts are always rejected.
 *
 * Chrome 90 / Android WebView safe: no Node imports and no APIs newer than
 * Chrome 90 (no array `at`, no structured clone, no AbortSignal timeout/any
 * helpers).
 */

export const COMPANION_DEFAULT_HOST = "127.0.0.1";
export const COMPANION_DEFAULT_PORT = 8765;
export const COMPANION_DEFAULT_TIMEOUT_MS = 10_000;
export const COMPANION_MAX_TIMEOUT_MS = 120_000;
export const COMPANION_MAX_PAYLOAD_BYTES = 64 * 1024;
export const COMPANION_MAX_RESPONSE_BYTES = 128 * 1024;
export const COMPANION_MAX_ECHO_LENGTH = 4096;

const COMPANION_JOB_LIST = ["ping", "echo", "time", "stat", "list-jobs"] as const;
export type CompanionJob = (typeof COMPANION_JOB_LIST)[number];
export const COMPANION_JOBS: readonly CompanionJob[] = Object.freeze([...COMPANION_JOB_LIST]);

export type CompanionFetchInit = {
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
  signal: AbortSignal;
};

export type CompanionFetchResponse = {
  ok: boolean;
  status: number;
  statusText?: string;
  headers?: { get(name: string): string | null };
  body?: unknown;
  text?: () => Promise<string>;
  json?: () => Promise<unknown>;
};

export type CompanionFetch = (
  url: string,
  init: CompanionFetchInit,
) => Promise<CompanionFetchResponse>;

export type CompanionConfig = {
  /** Full companion base URL, e.g. `http://127.0.0.1:8765`. Overrides host/port. */
  baseUrl?: string;
  /** Companion host when `baseUrl` is omitted (default `127.0.0.1`). */
  host?: string;
  /** Companion port when `baseUrl` is omitted (default `8765`). */
  port?: number;
  /** Bearer token configured on the server via `PUNGOE_COMPANION_TOKEN`. */
  token: string;
  /** Explicit opt-in for RFC1918 / `.local` LAN hosts. Loopback is always allowed. */
  allowLan?: boolean;
  /** Explicit opt-in for Tailscale `100.64.0.0/10` / `.ts.net` hosts. */
  allowTailscale?: boolean;
  /** Per-request timeout in milliseconds (default 10000). */
  timeoutMs?: number;
  /** Injectable fetch implementation for tests. */
  fetch?: CompanionFetch;
};

export type CompanionResolvedConfig = {
  baseUrl: string;
  host: string;
  port: number;
  token: string;
  allowLan: boolean;
  allowTailscale: boolean;
  timeoutMs: number;
};

export type CompanionConfigDescription = {
  baseUrl: string;
  host: string;
  port: number;
  token: "[REDACTED]";
  hasToken: boolean;
  allowLan: boolean;
  allowTailscale: boolean;
  timeoutMs: number;
};

export type CompanionJobRequest = {
  job: CompanionJob;
  payload?: unknown;
};

export type CompanionResult<T = unknown> = {
  ok: true;
  job: CompanionJob;
  result: T;
};

export type CompanionHealth = {
  ok: boolean;
  service?: string;
  name?: string;
  version?: string;
  uptimeSeconds?: number;
  authenticated?: boolean;
};

export type CompanionRequestOptions = {
  signal?: AbortSignal;
};

export type CompanionErrorCode =
  | "config"
  | "job"
  | "auth"
  | "http"
  | "timeout"
  | "aborted"
  | "network"
  | "invalid-response"
  | "response-too-large";

export type CompanionClientErrorOptions = {
  code: CompanionErrorCode;
  status?: number;
  job?: string;
  retryable?: boolean;
};

/** Error thrown by the companion client; its message never contains the token. */
export class CompanionClientError extends Error {
  readonly code: CompanionErrorCode;
  readonly status?: number;
  readonly job?: string;
  readonly retryable: boolean;

  constructor(message: string, options: CompanionClientErrorOptions) {
    super(stripBearerPatterns(stripControlCharacters(String(message))));
    this.name = "CompanionClientError";
    this.code = options.code;
    this.status = options.status;
    this.job = options.job;
    this.retryable = options.retryable === true;
    Object.setPrototypeOf(this, new.target.prototype);
  }

  toJSON(): {
    name: string;
    message: string;
    code: CompanionErrorCode;
    status?: number;
    job?: string;
    retryable: boolean;
  } {
    return {
      name: this.name,
      message: this.message,
      code: this.code,
      status: this.status,
      job: this.job,
      retryable: this.retryable,
    };
  }
}

function stripControlCharacters(text: string): string {
  let out = "";
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    out += code < 0x20 || code === 0x7f ? " " : text[index];
  }
  return out;
}

function stripBearerPatterns(text: string): string {
  return text.replace(/\bBearer[ \t]+\S+/gi, "Bearer [REDACTED]");
}

function sanitizeText(value: string, token: string): string {
  let text = stripBearerPatterns(stripControlCharacters(String(value)));
  if (token) text = text.split(token).join("[REDACTED]");
  return text;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  try {
    return String(error);
  } catch {
    return "Unknown error";
  }
}

function configError(message: string): CompanionClientError {
  return new CompanionClientError(message, { code: "config" });
}

function invalidResponse(message: string): CompanionClientError {
  return new CompanionClientError(message, { code: "invalid-response" });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isCompanionJob(value: unknown): value is CompanionJob {
  return typeof value === "string" && (COMPANION_JOBS as readonly string[]).includes(value);
}

export function isCompanionJobName(value: unknown): value is CompanionJob {
  return isCompanionJob(value);
}

function utf8Length(text: string): number {
  if (typeof TextEncoder === "function") return new TextEncoder().encode(text).length;
  return text.length;
}

function normalizeHostname(hostname: string): string {
  return String(hostname)
    .trim()
    .toLowerCase()
    .replace(/^\[/, "")
    .replace(/\]$/, "")
    .replace(/\.$/, "");
}

function parseIpv4(host: string): [number, number, number, number] | undefined {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return undefined;
  const octets = match.slice(1).map((part) => Number(part));
  if (octets.some((octet) => octet > 255)) return undefined;
  return [octets[0], octets[1], octets[2], octets[3]];
}

function parseMappedIpv4(host: string): [number, number, number, number] | undefined {
  const dotted = /^::(?:ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/.exec(host);
  if (dotted) return parseIpv4(dotted[1]);
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (!hex) return undefined;
  const hi = parseInt(hex[1], 16);
  const lo = parseInt(hex[2], 16);
  return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
}

const METADATA_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "instance-data",
  "169.254.169.254",
  "169.254.170.2",
  "100.100.100.200",
  "fd00:ec2::254",
  "::ffff:a9fe:a9fe",
  "::a9fe:a9fe",
]);

function isMetadataHost(hostname: string): boolean {
  const host = normalizeHostname(hostname);
  if (METADATA_HOSTS.has(host)) return true;
  const ipv4 = parseIpv4(host) ?? parseMappedIpv4(host);
  if (!ipv4) return false;
  return ipv4[0] === 169 && ipv4[1] === 254 && ipv4[2] === 169 && ipv4[3] === 254;
}

type HostScope = "loopback" | "lan" | "tailscale" | "blocked";

function classifyCompanionHost(hostname: string): HostScope {
  const host = normalizeHostname(hostname);
  if (!host) return "blocked";
  if (isMetadataHost(host)) return "blocked";
  if (host === "localhost" || host.endsWith(".localhost")) return "loopback";
  const ipv4 = parseIpv4(host) ?? parseMappedIpv4(host);
  if (ipv4) {
    const [a, b] = ipv4;
    if (a === 127) return "loopback";
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return "lan";
    if (a === 100 && b >= 64 && b <= 127) return "tailscale";
    return "blocked";
  }
  if (host === "::1" || host === "0:0:0:0:0:0:0:1") return "loopback";
  if (host.includes(":")) return "blocked";
  if (host === "ts.net" || host.endsWith(".ts.net")) return "tailscale";
  if (host.endsWith(".local") || host.endsWith(".lan")) return "lan";
  return "blocked";
}

function assertCompanionHost(hostname: string, allowLan: boolean, allowTailscale: boolean): void {
  if (isMetadataHost(hostname)) {
    throw configError("Cloud metadata hosts are blocked.");
  }
  const scope = classifyCompanionHost(hostname);
  if (scope === "loopback") return;
  if (scope === "lan") {
    if (allowLan) return;
    throw configError("Companion LAN hosts require allowLan: true.");
  }
  if (scope === "tailscale") {
    if (allowTailscale) return;
    throw configError("Companion Tailscale hosts require allowTailscale: true.");
  }
  throw configError("Companion host is blocked; only loopback hosts are allowed by default.");
}

function validateCompanionToken(token: unknown): string {
  if (typeof token !== "string" || token.length === 0 || token.trim().length === 0) {
    throw configError("Companion bearer token is required.");
  }
  if (token.length > 4096) throw configError("Companion bearer token is too long.");
  for (let index = 0; index < token.length; index += 1) {
    const code = token.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f || code > 0xff) {
      throw configError(
        "Companion bearer token contains invalid whitespace or control characters.",
      );
    }
  }
  return token;
}

function validateTimeout(timeoutMs: unknown): number {
  if (timeoutMs === undefined) return COMPANION_DEFAULT_TIMEOUT_MS;
  if (
    typeof timeoutMs !== "number" ||
    !Number.isFinite(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > COMPANION_MAX_TIMEOUT_MS
  ) {
    throw configError(
      `Companion timeoutMs must be between 1 and ${COMPANION_MAX_TIMEOUT_MS} milliseconds.`,
    );
  }
  return Math.floor(timeoutMs);
}

function validateHostOption(host: unknown): string {
  if (host === undefined) return COMPANION_DEFAULT_HOST;
  if (typeof host !== "string") throw configError("Companion host must be a string.");
  const trimmed = host.trim();
  if (!trimmed) throw configError("Companion host must not be empty.");
  if (/[\s/?#@]/.test(trimmed)) throw configError("Companion host is invalid.");
  return trimmed;
}

function validatePort(port: unknown): number {
  if (port === undefined) return COMPANION_DEFAULT_PORT;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw configError("Companion port must be an integer from 1 to 65535.");
  }
  return port;
}

function formatUrlHost(host: string): string {
  const trimmed = host.trim();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) return trimmed;
  return trimmed.includes(":") ? `[${trimmed}]` : trimmed;
}

function safeDisplayBaseUrl(baseUrl: unknown, host: string, port: number): string {
  if (typeof baseUrl === "string") {
    try {
      const url = new URL(baseUrl);
      if (url.protocol === "http:" || url.protocol === "https:") {
        return `${url.protocol}//${url.host}`;
      }
    } catch {
      // Fall through to the configured host/port form below.
    }
  }
  return `http://${formatUrlHost(host)}:${port}`;
}

/**
 * Validate a companion config and resolve it to a normalized base URL.
 * Throws CompanionClientError (never containing the token) on invalid input.
 */
export function resolveCompanionConfig(config: CompanionConfig): CompanionResolvedConfig {
  if (!config || typeof config !== "object") {
    throw configError("Companion configuration is required.");
  }
  const token = validateCompanionToken(config.token);
  const allowLan = config.allowLan === true;
  const allowTailscale = config.allowTailscale === true;
  const timeoutMs = validateTimeout(config.timeoutMs);

  if (config.baseUrl !== undefined) {
    if (typeof config.baseUrl !== "string" || !config.baseUrl.trim()) {
      throw configError("Companion base URL must be a non-empty http(s) URL.");
    }
    let url: URL;
    try {
      url = new URL(config.baseUrl.trim());
    } catch {
      throw configError("Companion base URL is not a valid URL.");
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw configError("Companion base URL must use http or https.");
    }
    if (url.username || url.password) {
      throw configError("Companion base URL must not include credentials.");
    }
    if (url.search || url.hash) {
      throw configError("Companion base URL must not include a query string or fragment.");
    }
    const rawHost = url.hostname;
    if (!rawHost) throw configError("Companion base URL is missing a host.");
    assertCompanionHost(rawHost, allowLan, allowTailscale);
    const resolvedPort = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
    if (!Number.isInteger(resolvedPort) || resolvedPort < 1 || resolvedPort > 65535) {
      throw configError("Companion port is invalid.");
    }
    const path = url.pathname.replace(/\/+$/, "");
    return {
      baseUrl: `${url.protocol}//${url.host}${path}`,
      host: normalizeHostname(rawHost),
      port: resolvedPort,
      token,
      allowLan,
      allowTailscale,
      timeoutMs,
    };
  }

  const hostInput = validateHostOption(config.host);
  const port = validatePort(config.port);
  let url: URL;
  try {
    url = new URL(`http://${formatUrlHost(hostInput)}:${port}`);
  } catch {
    throw configError("Companion host is invalid.");
  }
  const rawHost = url.hostname;
  assertCompanionHost(rawHost, allowLan, allowTailscale);
  return {
    baseUrl: `${url.protocol}//${url.host}`,
    host: normalizeHostname(rawHost),
    port,
    token,
    allowLan,
    allowTailscale,
    timeoutMs,
  };
}

/** Safe, loggable description of a config with the token redacted. Never throws. */
export function describeCompanionConfig(config: CompanionConfig): CompanionConfigDescription {
  const raw: Record<string, unknown> = isRecord(config) ? config : {};
  try {
    const resolved = resolveCompanionConfig(config);
    return {
      baseUrl: resolved.baseUrl,
      host: resolved.host,
      port: resolved.port,
      token: "[REDACTED]",
      hasToken: resolved.token.length > 0,
      allowLan: resolved.allowLan,
      allowTailscale: resolved.allowTailscale,
      timeoutMs: resolved.timeoutMs,
    };
  } catch {
    const host =
      typeof raw.host === "string" && raw.host.trim() ? raw.host.trim() : COMPANION_DEFAULT_HOST;
    const port =
      typeof raw.port === "number" && Number.isFinite(raw.port) ? raw.port : COMPANION_DEFAULT_PORT;
    return {
      baseUrl: safeDisplayBaseUrl(raw.baseUrl, host, port),
      host,
      port,
      token: "[REDACTED]",
      hasToken: typeof raw.token === "string" && raw.token.length > 0,
      allowLan: raw.allowLan === true,
      allowTailscale: raw.allowTailscale === true,
      timeoutMs:
        typeof raw.timeoutMs === "number" && Number.isFinite(raw.timeoutMs)
          ? raw.timeoutMs
          : COMPANION_DEFAULT_TIMEOUT_MS,
    };
  }
}

export function redactCompanionConfig(config: CompanionConfig): CompanionConfigDescription {
  return describeCompanionConfig(config);
}

function ignoreError(action: () => void): void {
  try {
    action();
  } catch {
    return;
  }
}

function readContentLength(response: CompanionFetchResponse): number | undefined {
  const headers = response.headers;
  if (!headers || typeof headers.get !== "function") return undefined;
  const raw = headers.get("content-length");
  if (!raw) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return undefined;
  return value;
}

async function readCompanionResponseText(
  response: CompanionFetchResponse,
  maxBytes: number,
): Promise<string> {
  const declared = readContentLength(response);
  if (declared !== undefined && declared > maxBytes) {
    throw new CompanionClientError("Companion response exceeds the size limit.", {
      code: "response-too-large",
    });
  }
  const streamValue = response.body;
  if (
    streamValue &&
    typeof streamValue === "object" &&
    typeof (streamValue as { getReader?: unknown }).getReader === "function"
  ) {
    const reader = (streamValue as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    let total = 0;
    let text = "";
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        const value = chunk.value;
        if (value === undefined) continue;
        const bytes = value instanceof Uint8Array ? value : encoder.encode(String(value));
        total += bytes.byteLength;
        if (total > maxBytes) {
          void Promise.resolve(reader.cancel()).catch(() => undefined);
          throw new CompanionClientError("Companion response exceeds the size limit.", {
            code: "response-too-large",
          });
        }
        text += decoder.decode(bytes, { stream: true });
      }
      text += decoder.decode();
      return text;
    } finally {
      ignoreError(() => reader.releaseLock());
    }
  }
  if (typeof response.text === "function") {
    const text = await response.text();
    if (utf8Length(text) > maxBytes) {
      throw new CompanionClientError("Companion response exceeds the size limit.", {
        code: "response-too-large",
      });
    }
    return text;
  }
  if (typeof response.json === "function") {
    const parsed = await response.json();
    const text = JSON.stringify(parsed);
    if (typeof text !== "string") {
      throw new CompanionClientError("Companion response body is unavailable.", {
        code: "invalid-response",
      });
    }
    if (utf8Length(text) > maxBytes) {
      throw new CompanionClientError("Companion response exceeds the size limit.", {
        code: "response-too-large",
      });
    }
    return text;
  }
  throw new CompanionClientError("Companion response body is unavailable.", {
    code: "invalid-response",
  });
}

function extractErrorDetail(text: string, token: string): string {
  if (!text) return "";
  let detail = "";
  try {
    const parsed = JSON.parse(text) as unknown;
    if (isRecord(parsed) && typeof parsed.error === "string") {
      detail = parsed.error;
    } else if (isRecord(parsed) && typeof parsed.message === "string") {
      detail = parsed.message;
    } else {
      detail = text;
    }
  } catch {
    detail = text;
  }
  return sanitizeText(detail, token).replace(/\s+/g, " ").trim().slice(0, 300);
}

function isAbortSignal(value: unknown): value is AbortSignal {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<AbortSignal>;
  return (
    typeof candidate.aborted === "boolean" &&
    typeof candidate.addEventListener === "function" &&
    typeof candidate.removeEventListener === "function"
  );
}

function extractSignal(options: unknown): AbortSignal | undefined {
  if (isAbortSignal(options)) return options;
  if (isRecord(options) && isAbortSignal(options.signal)) return options.signal;
  return undefined;
}

function isRequestOptions(value: unknown): value is CompanionRequestOptions {
  return (
    isRecord(value) &&
    Object.keys(value).length === 1 &&
    Object.prototype.hasOwnProperty.call(value, "signal") &&
    isAbortSignal(value.signal)
  );
}

const defaultCompanionFetch: CompanionFetch = async (url, init) => {
  if (typeof fetch !== "function") throw new Error("Fetch is unavailable in this runtime.");
  const response = await fetch(url, init);
  return response;
};

export class CompanionClient {
  #baseUrl: string;
  #host: string;
  #port: number;
  #token: string;
  #allowLan: boolean;
  #allowTailscale: boolean;
  #timeoutMs: number;
  #fetch: CompanionFetch;

  constructor(config: CompanionConfig);
  constructor(baseUrl: string, token: string, options?: Omit<CompanionConfig, "baseUrl" | "token">);
  constructor(
    configOrBaseUrl: CompanionConfig | string,
    token?: string,
    options?: Omit<CompanionConfig, "baseUrl" | "token">,
  ) {
    let config: CompanionConfig;
    if (typeof configOrBaseUrl === "string") {
      config = { ...options, baseUrl: configOrBaseUrl, token: token ?? "" };
    } else if (configOrBaseUrl && typeof configOrBaseUrl === "object") {
      config = configOrBaseUrl;
    } else {
      throw configError("Companion configuration is required.");
    }
    const resolved = resolveCompanionConfig(config);
    this.#baseUrl = resolved.baseUrl;
    this.#host = resolved.host;
    this.#port = resolved.port;
    this.#token = resolved.token;
    this.#allowLan = resolved.allowLan;
    this.#allowTailscale = resolved.allowTailscale;
    this.#timeoutMs = resolved.timeoutMs;
    this.#fetch = typeof config.fetch === "function" ? config.fetch : defaultCompanionFetch;
  }

  get baseUrl(): string {
    return this.#baseUrl;
  }

  get host(): string {
    return this.#host;
  }

  get port(): number {
    return this.#port;
  }

  get hasToken(): boolean {
    return this.#token.length > 0;
  }

  get allowLan(): boolean {
    return this.#allowLan;
  }

  get allowTailscale(): boolean {
    return this.#allowTailscale;
  }

  get timeoutMs(): number {
    return this.#timeoutMs;
  }

  get config(): CompanionConfigDescription {
    return {
      baseUrl: this.#baseUrl,
      host: this.#host,
      port: this.#port,
      token: "[REDACTED]",
      hasToken: this.#token.length > 0,
      allowLan: this.#allowLan,
      allowTailscale: this.#allowTailscale,
      timeoutMs: this.#timeoutMs,
    };
  }

  toJSON(): CompanionConfigDescription {
    return this.config;
  }

  toString(): string {
    return `CompanionClient(${this.#baseUrl})`;
  }

  /** Allowlisted job names supported by the companion server. */
  listJobs(): readonly CompanionJob[] {
    return COMPANION_JOBS;
  }

  async health(options?: CompanionRequestOptions | AbortSignal): Promise<CompanionHealth> {
    const parsed = await this.#request("GET", "/health", undefined, options);
    if (!isRecord(parsed))
      throw invalidResponse("Companion health response must be a JSON object.");
    if (typeof parsed.ok !== "boolean")
      throw invalidResponse("Companion health response is missing ok.");
    const health: CompanionHealth = { ok: parsed.ok };
    if (typeof parsed.service === "string") health.service = parsed.service;
    if (typeof parsed.name === "string") health.name = parsed.name;
    if (typeof parsed.version === "string") health.version = parsed.version;
    if (typeof parsed.uptimeSeconds === "number" && Number.isFinite(parsed.uptimeSeconds)) {
      health.uptimeSeconds = parsed.uptimeSeconds;
    }
    if (typeof parsed.authenticated === "boolean") health.authenticated = parsed.authenticated;
    return health;
  }

  async ping(
    options?: CompanionRequestOptions | AbortSignal,
  ): Promise<CompanionResult<{ pong: boolean }>> {
    return this.runJob<{ pong: boolean }>("ping", undefined, options);
  }

  runJob<T = unknown>(
    request: CompanionJobRequest,
    options?: CompanionRequestOptions | AbortSignal,
  ): Promise<CompanionResult<T>>;
  runJob<T = unknown>(
    job: CompanionJob | string,
    payload?: unknown,
    options?: CompanionRequestOptions | AbortSignal,
  ): Promise<CompanionResult<T>>;
  async runJob<T = unknown>(
    jobOrRequest: CompanionJob | string | CompanionJobRequest,
    payload?: unknown,
    options?: CompanionRequestOptions | AbortSignal,
  ): Promise<CompanionResult<T>> {
    let jobValue: unknown;
    let payloadValue: unknown;
    let requestOptions: unknown;

    if (isRecord(jobOrRequest) && !Array.isArray(jobOrRequest)) {
      jobValue = jobOrRequest.job;
      payloadValue = jobOrRequest.payload;
      requestOptions = payload ?? options;
    } else {
      jobValue = jobOrRequest;
      payloadValue = payload;
      requestOptions = options;
      if (requestOptions === undefined && isRequestOptions(payloadValue)) {
        requestOptions = payloadValue;
        payloadValue = undefined;
      } else if (requestOptions === undefined && isAbortSignal(payloadValue)) {
        requestOptions = payloadValue;
        payloadValue = undefined;
      }
    }

    if (!isCompanionJob(jobValue)) {
      const label = sanitizeText(String(jobValue), this.#token).slice(0, 80);
      throw new CompanionClientError(`Unknown companion job: ${label || "(empty)"}.`, {
        code: "job",
      });
    }
    const job = jobValue;

    const bodyObject: Record<string, unknown> = { job };
    if (payloadValue !== undefined) bodyObject.payload = payloadValue;
    let body: string;
    try {
      const serialized = JSON.stringify(bodyObject);
      if (typeof serialized !== "string") throw new Error("Payload is not serializable.");
      body = serialized;
    } catch {
      throw new CompanionClientError("Companion job payload is not JSON serializable.", {
        code: "job",
        job,
      });
    }
    if (utf8Length(body) > COMPANION_MAX_PAYLOAD_BYTES) {
      throw new CompanionClientError("Companion job payload exceeds the 64 KiB limit.", {
        code: "job",
        job,
      });
    }

    const parsed = await this.#request("POST", "/v1/jobs", body, requestOptions);
    if (!isRecord(parsed)) {
      throw invalidResponse("Companion job response must be a JSON object.");
    }
    if (parsed.ok === false) {
      const detail =
        typeof parsed.error === "string" ? sanitizeText(parsed.error, this.#token) : "";
      throw new CompanionClientError(
        `Companion job "${job}" failed${detail ? `: ${detail.slice(0, 300)}` : ""}.`,
        { code: "http", job },
      );
    }
    if (parsed.ok !== true) {
      throw invalidResponse("Companion job response is missing ok.");
    }
    const hasResult = Object.prototype.hasOwnProperty.call(parsed, "result");
    const hasData = Object.prototype.hasOwnProperty.call(parsed, "data");
    if (!hasResult && !hasData) {
      throw invalidResponse("Companion job response is missing result.");
    }
    if (typeof parsed.job === "string" && parsed.job !== job) {
      throw invalidResponse("Companion job response did not match the requested job.");
    }
    return { ok: true, job, result: (hasResult ? parsed.result : parsed.data) as T };
  }

  async #request(
    method: "GET" | "POST",
    path: string,
    body: string | undefined,
    options?: unknown,
  ): Promise<unknown> {
    const externalSignal = extractSignal(options);
    if (externalSignal && externalSignal.aborted) {
      throw new CompanionClientError("Companion request was cancelled.", { code: "aborted" });
    }

    const controller = new AbortController();
    let timedOut = false;
    let cancelled = false;
    let rejectInterrupt: ((error: CompanionClientError) => void) | undefined;
    const interrupt = new Promise<never>((_resolve, reject) => {
      rejectInterrupt = reject;
    });
    const timeoutError = new CompanionClientError(
      `Companion request timed out after ${this.#timeoutMs}ms.`,
      { code: "timeout", retryable: true },
    );
    const cancelError = new CompanionClientError("Companion request was cancelled.", {
      code: "aborted",
    });
    const onExternalAbort = () => {
      cancelled = true;
      controller.abort();
      rejectInterrupt?.(cancelError);
    };
    if (externalSignal) externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      rejectInterrupt?.(timeoutError);
    }, this.#timeoutMs);

    const headers: Record<string, string> = {
      Accept: "application/json",
      Authorization: `Bearer ${this.#token}`,
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const url = `${this.#baseUrl}${path}`;
    const init: CompanionFetchInit = {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      signal: controller.signal,
    };

    try {
      try {
        const fetchPromise = Promise.resolve().then(() => this.#fetch(url, init));
        const response = await Promise.race([fetchPromise, interrupt]);
        const text = await Promise.race([
          readCompanionResponseText(response, COMPANION_MAX_RESPONSE_BYTES),
          interrupt,
        ]);
        const status = typeof response.status === "number" ? response.status : 0;
        const ok = typeof response.ok === "boolean" ? response.ok : status >= 200 && status < 300;
        if (!ok) {
          const detail = extractErrorDetail(text, this.#token);
          if (status === 401 || status === 403) {
            throw new CompanionClientError(
              `Companion authentication failed (HTTP ${status})${detail ? `: ${detail}` : ""}.`,
              { code: "auth", status },
            );
          }
          throw new CompanionClientError(
            `Companion request failed with HTTP ${status}${detail ? `: ${detail}` : ""}.`,
            { code: "http", status, retryable: status === 429 || status >= 500 },
          );
        }
        if (!text.trim()) {
          throw new CompanionClientError("Companion returned an empty response.", {
            code: "invalid-response",
            status,
          });
        }
        try {
          return JSON.parse(text) as unknown;
        } catch {
          throw new CompanionClientError("Companion returned invalid JSON.", {
            code: "invalid-response",
            status,
          });
        }
      } catch (error) {
        if (error instanceof CompanionClientError) throw error;
        if (timedOut) throw timeoutError;
        if (cancelled || externalSignal?.aborted) throw cancelError;
        const message = sanitizeText(errorMessage(error), this.#token)
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 300);
        throw new CompanionClientError(
          `Companion request failed${message ? `: ${message}` : ""}.`,
          { code: "network", retryable: true },
        );
      }
    } finally {
      clearTimeout(timer);
      if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
    }
  }
}

export function createCompanionClient(config: CompanionConfig): CompanionClient;
export function createCompanionClient(
  baseUrl: string,
  token: string,
  options?: Omit<CompanionConfig, "baseUrl" | "token">,
): CompanionClient;
export function createCompanionClient(
  configOrBaseUrl: CompanionConfig | string,
  token?: string,
  options?: Omit<CompanionConfig, "baseUrl" | "token">,
): CompanionClient {
  if (typeof configOrBaseUrl === "string") {
    return new CompanionClient(configOrBaseUrl, token ?? "", options);
  }
  return new CompanionClient(configOrBaseUrl);
}

export default CompanionClient;
