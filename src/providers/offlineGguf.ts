import { sanitizeModelId } from "./customModels";

export const OFFLINE_GGUF_PROVIDER_ID = "offline-gguf";
export const OFFLINE_GGUF_DEFAULT_PORT = 8080;
export const OFFLINE_GGUF_DEFAULT_TIMEOUT_MS = 5_000;
/** This module never ships or downloads model weights; users host llama.cpp themselves. */
export const OFFLINE_GGUF_BUNDLED_WEIGHTS = 0;
export const OFFLINE_GGUF_POLICY = {
  bundlesWeights: false,
  downloadsWeights: false,
  requiresExplicitOptIn: true,
  allowedScopes: ["loopback", "lan"],
} as const;

export type OfflineGgufScope = "loopback" | "lan";

export type OfflineGgufPreset = {
  readonly id: "llama-cpp-loopback" | "llama-cpp-lan";
  readonly label: string;
  readonly scope: OfflineGgufScope;
  readonly defaultHost?: string;
  readonly defaultPort: number;
};

export const OFFLINE_GGUF_PRESETS: readonly OfflineGgufPreset[] = [
  {
    id: "llama-cpp-loopback",
    label: "llama.cpp (this device)",
    scope: "loopback",
    defaultHost: "127.0.0.1",
    defaultPort: OFFLINE_GGUF_DEFAULT_PORT,
  },
  {
    id: "llama-cpp-lan",
    label: "llama.cpp (private LAN)",
    scope: "lan",
    defaultPort: OFFLINE_GGUF_DEFAULT_PORT,
  },
];

export type OfflineGgufEndpointOptions = {
  /** Must be true; offline endpoints are never enabled implicitly. */
  optIn: boolean;
  scope?: OfflineGgufScope;
  preset?: OfflineGgufPreset["id"];
  host?: string;
  port?: number;
  model?: string;
  timeoutMs?: number;
};

export type OfflineGgufEndpoint = {
  readonly id: typeof OFFLINE_GGUF_PROVIDER_ID;
  readonly label: string;
  readonly scope: OfflineGgufScope;
  readonly host: string;
  readonly port: number;
  readonly baseUrl: string;
  readonly modelsUrl: string;
  readonly model?: string;
  readonly timeoutMs: number;
};

export type OfflineGgufHealthRequest = {
  readonly method: "GET";
  readonly url: string;
  readonly timeoutMs: number;
  readonly redirect: "error";
  readonly credentials: "omit";
  readonly cache: "no-store";
  readonly referrerPolicy: "no-referrer";
};

export type OfflineGgufHealthConfig = {
  readonly providerId: typeof OFFLINE_GGUF_PROVIDER_ID;
  readonly baseUrl: string;
  readonly modelsUrl: string;
  readonly request: OfflineGgufHealthRequest;
};

export type OfflineGgufHealth = {
  readonly ok: boolean;
  readonly url: string;
  readonly status?: number;
  readonly models: string[];
  readonly selectedModel?: string;
  readonly error?: string;
};

const HOST_CHARS = /^[A-Za-z0-9.:[\]-]+$/;
const IPV6_ULA = /^\[?(?:fc|fd)[0-9a-f]{2}:[0-9a-f:]+\]?$/i;
const MAX_MODELS = 100;
const MAX_HEALTH_BYTES = 256_000;

function assertPort(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 65535)
    throw new Error("Offline GGUF port must be an integer between 1 and 65535.");
  return value;
}

function assertTimeout(value: unknown): number {
  if (value === undefined) return OFFLINE_GGUF_DEFAULT_TIMEOUT_MS;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 100 || value > 120_000)
    throw new Error("Offline GGUF timeout must be an integer between 100 and 120000 ms.");
  return value;
}

function checkedHost(host: string, scope: OfflineGgufScope): string {
  if (typeof host !== "string" || !host.trim())
    throw new Error("Enter a loopback or private LAN host for the offline GGUF endpoint.");
  const lower = host.trim().toLowerCase();
  if (!HOST_CHARS.test(lower))
    throw new Error("Offline GGUF host contains unsupported characters.");
  const isLoopback =
    lower === "localhost" || lower === "127.0.0.1" || lower === "::1" || lower === "[::1]";
  if (isLoopback) {
    if (scope !== "loopback")
      throw new Error("LAN opt-in requires a private LAN host address, not loopback.");
    return lower === "localhost" || lower === "127.0.0.1" ? "127.0.0.1" : "[::1]";
  }
  const ipv4Parts = lower.split(".");
  if (
    ipv4Parts.length === 4 &&
    ipv4Parts.every((part) => /^(?:0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255)
  ) {
    const octets = ipv4Parts.map(Number);
    const [first, second] = octets;
    if (first === 127) {
      if (scope !== "loopback")
        throw new Error("Select the loopback scope for a loopback address.");
      return lower;
    }
    const privateLan =
      first === 10 ||
      (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && second === 168);
    if (privateLan) {
      if (scope !== "lan")
        throw new Error("Select the LAN opt-in scope for a private network host.");
      return lower;
    }
    throw new Error("Use localhost, a loopback address, or a private LAN IP address.");
  }
  if (IPV6_ULA.test(lower)) {
    const literal = lower.startsWith("[") ? lower : `[${lower}]`;
    try {
      const normalized = new URL(`http://${literal}`).hostname;
      if (scope !== "lan")
        throw new Error("Select the LAN opt-in scope for a private network host.");
      return normalized;
    } catch {
      // Fall through to the generic rejection below.
    }
  }
  throw new Error("Use localhost, a loopback address, or a private LAN IP address.");
}

/**
 * Build an explicitly opted-in llama.cpp/GGUF OpenAI-compatible endpoint.
 * No weights, model files, or default public hosts are ever bundled or contacted here.
 */
export function buildOfflineGgufEndpoint(options: OfflineGgufEndpointOptions): OfflineGgufEndpoint {
  if (!options || typeof options !== "object")
    throw new Error("Offline GGUF endpoint options are required.");
  if (options.optIn !== true)
    throw new Error("Offline GGUF endpoints are opt-in. Set optIn: true to enable.");
  const preset =
    options.preset === undefined
      ? undefined
      : OFFLINE_GGUF_PRESETS.find((candidate) => candidate.id === options.preset);
  if (options.preset !== undefined && !preset) throw new Error("Unknown offline GGUF preset.");
  if (preset && options.scope !== undefined && options.scope !== preset.scope)
    throw new Error("The selected scope does not match the offline GGUF preset.");
  const scope = options.scope ?? preset?.scope;
  if (scope !== "loopback" && scope !== "lan")
    throw new Error("Choose the loopback or LAN opt-in scope for offline GGUF.");
  const rawHost = options.host ?? preset?.defaultHost;
  if (rawHost === undefined && scope === "lan")
    throw new Error("LAN opt-in requires an explicit private host address.");
  const host = checkedHost(rawHost ?? "127.0.0.1", scope);
  const port = assertPort(options.port ?? preset?.defaultPort ?? OFFLINE_GGUF_DEFAULT_PORT);
  const timeoutMs = assertTimeout(options.timeoutMs);
  let model: string | undefined;
  if (options.model !== undefined) {
    const sanitized = sanitizeModelId(options.model);
    if (!sanitized) throw new Error("Enter a valid local GGUF model id served by llama.cpp.");
    model = sanitized;
  }
  const baseUrl = `http://${host}:${port}/v1`;
  return {
    id: OFFLINE_GGUF_PROVIDER_ID,
    label:
      preset?.label ?? (scope === "loopback" ? "llama.cpp (loopback)" : "llama.cpp (private LAN)"),
    scope,
    host,
    port,
    baseUrl,
    modelsUrl: `${baseUrl}/models`,
    ...(model !== undefined ? { model } : {}),
    timeoutMs,
  };
}

/** Describe the no-credential health check request for an opted-in local endpoint. */
export function buildOfflineGgufHealthConfig(
  endpoint: OfflineGgufEndpoint,
): OfflineGgufHealthConfig {
  if (!endpoint || typeof endpoint !== "object" || typeof endpoint.modelsUrl !== "string")
    throw new Error("Build an offline GGUF endpoint before creating health config.");
  return {
    providerId: OFFLINE_GGUF_PROVIDER_ID,
    baseUrl: endpoint.baseUrl,
    modelsUrl: endpoint.modelsUrl,
    request: {
      method: "GET",
      url: endpoint.modelsUrl,
      timeoutMs: endpoint.timeoutMs,
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
    },
  };
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    if (text.length > maxBytes) throw new Error("Offline GGUF model list is too large.");
    return text;
  }
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new Error("Offline GGUF model list is too large.");
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
  return text + decoder.decode();
}

function parseModelsPayload(payload: unknown): string[] {
  const rows =
    payload && typeof payload === "object" ? (payload as { data?: unknown }).data : undefined;
  if (!Array.isArray(rows)) throw new Error("Invalid offline GGUF model list.");
  const models: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const rawId = row && typeof row === "object" ? (row as { id?: unknown }).id : undefined;
    const id = typeof rawId === "string" ? sanitizeModelId(rawId) : undefined;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push(id);
    if (models.length >= MAX_MODELS) break;
  }
  return models;
}

/** Probe an opted-in local llama.cpp server's `/v1/models` endpoint. */
export async function checkOfflineGgufHealth(
  endpoint: OfflineGgufEndpoint,
  options: { fetchImpl?: typeof fetch; signal?: AbortSignal } = {},
): Promise<OfflineGgufHealth> {
  const config = buildOfflineGgufHealthConfig(endpoint);
  if (options.signal?.aborted)
    return {
      ok: false,
      url: config.modelsUrl,
      models: [],
      error: "Offline GGUF health check aborted.",
    };
  const fetchImpl =
    options.fetchImpl ??
    (typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : undefined);
  if (typeof fetchImpl !== "function")
    return { ok: false, url: config.modelsUrl, models: [], error: "HTTP fetch is unavailable." };
  const controller = new AbortController();
  const abort = () => controller.abort();
  options.signal?.addEventListener("abort", abort, { once: true });
  if (options.signal?.aborted) abort();
  const timeout = setTimeout(abort, config.request.timeoutMs);
  try {
    const response = await fetchImpl(config.request.url, {
      method: config.request.method,
      mode: "cors",
      redirect: config.request.redirect,
      credentials: config.request.credentials,
      cache: config.request.cache,
      referrerPolicy: config.request.referrerPolicy,
      signal: controller.signal,
    });
    if (response.redirected) {
      void response.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        url: config.modelsUrl,
        status: response.status,
        models: [],
        error: "Offline GGUF health check rejected a redirect.",
      };
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        url: config.modelsUrl,
        status: response.status,
        models: [],
        error: `Offline GGUF endpoint returned HTTP ${response.status}.`,
      };
    }
    const text = await readBoundedText(response, MAX_HEALTH_BYTES);
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      return {
        ok: false,
        url: config.modelsUrl,
        status: response.status,
        models: [],
        error: "Offline GGUF endpoint returned invalid JSON.",
      };
    }
    const models = parseModelsPayload(payload);
    const selectedModel =
      endpoint.model && models.includes(endpoint.model) ? endpoint.model : undefined;
    return {
      ok: true,
      url: config.modelsUrl,
      status: response.status,
      models,
      ...(selectedModel !== undefined ? { selectedModel } : {}),
    };
  } catch (error) {
    const timedOut = controller.signal.aborted && !options.signal?.aborted;
    const message = timedOut
      ? "Offline GGUF health check timed out."
      : error instanceof Error
        ? error.message
        : String(error);
    return { ok: false, url: config.modelsUrl, models: [], error: message };
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener("abort", abort);
  }
}
