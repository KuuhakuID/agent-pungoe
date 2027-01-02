import { createProvider, type ApiKeyAuth, type Model, type Provider } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { nativeFetch } from "../platform/nativeHttp";
import { catalogLimit } from "../core/catalogSync";
import { OPENCODE_ZEN_PROVIDER_ID } from "../opencode/zen";
import { sanitizeModelId } from "./customModels";

/** Must stay aligned with `PROVIDERS` in providerRegistry.ts. */
export const BUILTIN_PROVIDER_IDS = [
  "openrouter",
  "openai",
  "openai-codex",
  "chatgpt",
  "anthropic",
  "github-copilot",
  "google",
  "xai",
  "groq",
  "deepseek",
  "cerebras",
  "fireworks",
  "together",
  "moonshotai",
  "minimax",
  "zai",
  "kimi-coding",
  "qwen-token-plan",
  "ant-ling",
  "xiaomi",
] as const;

const PROVIDER_ID = /^[a-z][a-z0-9-]{0,62}$/;
export const MAX_CUSTOM_ENDPOINTS = 20;
const FETCH_TIMEOUT_MS = 8_000;

export type CustomEndpoint = {
  id: string;
  name: string;
  baseUrl: string;
  models: string[];
  fetchModels: boolean;
  vision: boolean;
  reasoning: boolean;
  localCompat: boolean;
  /** Extra `x-*` headers (e.g. OpenCode Zen session affinity). */
  headers?: Record<string, string>;
  /** Per-model context window declared by the endpoint's `/models` catalog. */
  modelLimits?: Record<string, ModelLimit>;
};

export type ModelLimit = { contextWindow: number; maxTokens?: number };

export type CustomEndpointDraft = {
  id?: string;
  name: string;
  baseUrl: string;
  models?: string[] | string;
  fetchModels?: boolean;
  vision?: boolean;
  reasoning?: boolean;
  localCompat?: boolean;
  headers?: Record<string, string>;
  modelLimits?: Record<string, ModelLimit>;
};

const RESERVED_PROVIDER_IDS = new Set<string>(BUILTIN_PROVIDER_IDS);

/** Typical OpenAI-compatible local servers. Replace the LAN IP with the machine running the server. */
export const LOCAL_ENDPOINT_PRESETS = [
  { name: "llama.cpp", baseUrl: "http://192.168.1.10:8080/v1" },
  { name: "vLLM", baseUrl: "http://192.168.1.10:8000/v1" },
  { name: "LM Studio", baseUrl: "http://192.168.1.10:1234/v1" },
  { name: "Ollama", baseUrl: "http://192.168.1.10:11434/v1" },
] as const;

export const LOCAL_OPENAI_COMPAT = {
  supportsDeveloperRole: false,
  supportsReasoningEffort: false,
  supportsUsageInStreaming: false,
  maxTokensField: "max_tokens",
} as const;

export function isReservedProviderId(id: string): boolean {
  return RESERVED_PROVIDER_IDS.has(id);
}

export function isLoopbackUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.replace(/^\[|\]$/g, "").toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1";
  } catch {
    return false;
  }
}

export function normalizeOpenAIBaseUrl(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 500) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  if (parsed.username || parsed.password) return undefined;
  if (parsed.search || parsed.hash) return undefined;
  if (!parsed.hostname || parsed.hostname === "0.0.0.0") return undefined;
  let path = parsed.pathname.replace(/\/+$/, "");
  path = path.replace(/\/(chat\/)?completions$/i, "");
  if (!path || path === "/") path = "/v1";
  return `${parsed.protocol}//${parsed.host}${path}`;
}

export function slugifyProviderId(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return PROVIDER_ID.test(slug) ? slug : "custom";
}

export function allocateProviderId(
  name: string,
  taken: Iterable<string>,
  preferred?: string,
): string {
  const used = new Set([...RESERVED_PROVIDER_IDS, ...taken]);
  const preferredId = preferred?.trim().toLowerCase();
  const base =
    preferredId && PROVIDER_ID.test(preferredId) && !RESERVED_PROVIDER_IDS.has(preferredId)
      ? preferredId
      : slugifyProviderId(name);
  if (!used.has(base)) return base;
  for (let n = 2; n < 100; n++) {
    const candidate = `${base.slice(0, 60)}-${n}`;
    if (!used.has(candidate)) return candidate;
  }
  throw new Error("Could not allocate a unique provider id.");
}

export function parseModelIdList(value: unknown, max = catalogLimit()): string[] {
  const raw = Array.isArray(value)
    ? value.map((item) => String(item ?? ""))
    : typeof value === "string"
      ? value.split(/[\n,]+/)
      : [];
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const id = sanitizeModelId(item);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    unique.push(id);
    if (unique.length >= max) break;
  }
  return unique;
}

function openAIModelRows(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== "object") return [];
  const { data, models } = payload as { data?: unknown; models?: unknown };
  return Array.isArray(data) ? data : Array.isArray(models) ? models : [];
}

function openAIModelRowId(row: unknown): string {
  if (typeof row === "string") return row;
  if (!row || typeof row !== "object") return "";
  const { id, name, model } = row as Record<string, unknown>;
  if (typeof id === "string") return id;
  if (typeof name === "string") return name;
  if (typeof model === "string") return model;
  return "";
}

export function parseOpenAIModelIds(payload: unknown, max = catalogLimit()): string[] {
  return parseModelIdList(openAIModelRows(payload).map(openAIModelRowId), max);
}

/** Only custom `x-*` headers; never let an endpoint override auth/host. */
export function parseCustomHeaders(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const headers: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value)) {
    const name = key.trim().toLowerCase();
    if (!/^x-[a-z0-9-]{1,60}$/.test(name) || typeof raw !== "string") continue;
    headers[name] = raw.slice(0, 500);
  }
  return Object.keys(headers).length ? headers : undefined;
}

const MAX_MODEL_LIMITS = 200;

/** Per-model context limits from an untrusted catalog; ids are sanitized like model ids. */
export function parseModelLimits(value: unknown): Record<string, ModelLimit> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: Record<string, ModelLimit> = {};
  for (const [rawId, rawLimit] of Object.entries(value as Record<string, unknown>)) {
    const id = sanitizeModelId(rawId);
    if (!id || !rawLimit || typeof rawLimit !== "object" || Array.isArray(rawLimit)) continue;
    const record = rawLimit as Record<string, unknown>;
    const contextWindow = Number(record.contextWindow);
    if (!Number.isInteger(contextWindow) || contextWindow < 1_024 || contextWindow > 20_000_000)
      continue;
    const limit: ModelLimit = { contextWindow };
    if (record.maxTokens !== undefined) {
      const maxTokens = Number(record.maxTokens);
      if (Number.isInteger(maxTokens) && maxTokens >= 256 && maxTokens <= 20_000_000) {
        limit.maxTokens = maxTokens;
      }
    }
    out[id] = limit;
    if (Object.keys(out).length >= MAX_MODEL_LIMITS) break;
  }
  return Object.keys(out).length ? out : undefined;
}

/** Extract limits from model rows that advertise a usable context window. */
export function parseOpenAIModelLimits(
  payload: unknown,
  max = MAX_MODEL_LIMITS,
): Record<string, ModelLimit> | undefined {
  const cap = Math.min(Math.floor(max), MAX_MODEL_LIMITS);
  if (!Number.isFinite(cap) || cap <= 0) return undefined;
  const limits = new Map<string, ModelLimit>();
  for (const row of openAIModelRows(payload)) {
    if (!row || typeof row !== "object") continue;
    const id = openAIModelRowId(row).trim();
    if (limits.has(id)) continue;
    const record = row as Record<string, unknown>;
    const contextWindow =
      record.context_length ?? record.max_context_length ?? record.context_window;
    if (typeof contextWindow !== "number" && typeof contextWindow !== "string") continue;
    const maxTokens = record.max_output_tokens ?? record.max_tokens;
    const parsed = parseModelLimits({
      [id]: {
        contextWindow,
        maxTokens:
          typeof maxTokens === "number" || typeof maxTokens === "string" ? maxTokens : undefined,
      },
    });
    const limit = parsed?.[id];
    if (!limit) continue;
    limits.set(id, limit);
    if (limits.size >= cap) break;
  }
  return limits.size ? Object.fromEntries(limits) : undefined;
}

export function sanitizeCustomEndpoint(
  value: unknown,
  taken: Iterable<string> = [],
): CustomEndpoint | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const name = typeof record.name === "string" ? record.name.trim().slice(0, 80) : "";
  const baseUrl =
    typeof record.baseUrl === "string" ? normalizeOpenAIBaseUrl(record.baseUrl) : undefined;
  if (!name || !baseUrl) return undefined;
  const existingId = typeof record.id === "string" ? record.id.trim().toLowerCase() : undefined;
  if (existingId && (!PROVIDER_ID.test(existingId) || isReservedProviderId(existingId)))
    return undefined;
  const id =
    existingId && ![...taken].includes(existingId)
      ? existingId
      : allocateProviderId(name, taken, existingId);
  return {
    id,
    name,
    baseUrl,
    models: parseModelIdList(record.models),
    fetchModels: record.fetchModels !== false,
    vision: record.vision !== false,
    reasoning: record.reasoning !== false,
    localCompat: record.localCompat !== false,
    headers: parseCustomHeaders(record.headers),
    modelLimits: parseModelLimits(record.modelLimits),
  };
}

export function sanitizeCustomEndpoints(value: unknown): CustomEndpoint[] {
  if (!Array.isArray(value)) return [];
  const endpoints: CustomEndpoint[] = [];
  const taken: string[] = [];
  let slots = MAX_CUSTOM_ENDPOINTS;
  for (const item of value) {
    const endpoint = sanitizeCustomEndpoint(item, taken);
    if (!endpoint) continue;
    if (endpoint.id !== OPENCODE_ZEN_PROVIDER_ID && slots-- <= 0) continue;
    taken.push(endpoint.id);
    endpoints.push(endpoint);
  }
  return endpoints;
}

export function finalizeCustomEndpoint(
  draft: CustomEndpointDraft,
  existing: readonly CustomEndpoint[],
): CustomEndpoint {
  const name = draft.name.trim().slice(0, 80);
  if (!name) throw new Error("Enter a name for this endpoint.");
  const baseUrl = normalizeOpenAIBaseUrl(draft.baseUrl);
  if (!baseUrl) throw new Error("Enter an http(s) base URL like http://192.168.1.10:11434/v1");
  const taken = existing
    .filter((endpoint) => endpoint.id !== draft.id)
    .map((endpoint) => endpoint.id);
  const current = draft.id ? existing.find((endpoint) => endpoint.id === draft.id) : undefined;
  if (draft.id && !current) throw new Error("That custom endpoint no longer exists.");
  const id = current?.id ?? allocateProviderId(name, taken, draft.id);
  if (isReservedProviderId(id)) throw new Error("That name is reserved for a built-in provider.");
  return {
    id,
    name,
    baseUrl,
    models: parseModelIdList(draft.models),
    fetchModels: draft.fetchModels !== false,
    vision: draft.vision !== false,
    reasoning: draft.reasoning !== false,
    localCompat: draft.localCompat !== false,
    headers: parseCustomHeaders(draft.headers) ?? current?.headers,
    modelLimits: parseModelLimits(draft.modelLimits) ?? current?.modelLimits,
  };
}

export function upsertCustomEndpoint(
  existing: readonly CustomEndpoint[],
  endpoint: CustomEndpoint,
): CustomEndpoint[] {
  const next = existing.filter((item) => item.id !== endpoint.id);
  next.unshift(endpoint);
  let slots = MAX_CUSTOM_ENDPOINTS;
  return next.filter((item) => item.id === OPENCODE_ZEN_PROVIDER_ID || slots-- > 0);
}

export function modelsUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/models`;
}

export async function probeOpenAIModels(
  baseUrl: string,
  apiKey?: string,
  signal?: AbortSignal,
  limit = catalogLimit(),
): Promise<string[]> {
  const url = normalizeOpenAIBaseUrl(baseUrl);
  if (!url) throw new Error("Enter a valid OpenAI-compatible base URL first.");
  const headers: Record<string, string> = { Accept: "application/json" };
  const key = apiKey?.trim();
  if (key) headers.Authorization = `Bearer ${key}`;
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), FETCH_TIMEOUT_MS);
  const abort = () => timeout.abort();
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) timeout.abort();
  try {
    const response = await nativeFetch(modelsUrl(url), { headers, signal: timeout.signal });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new Error(probeError(url, response.status, detail));
    }
    const ids = parseOpenAIModelIds(await response.json(), limit);
    if (!ids.length) throw new Error(`${url}/models returned no usable model ids.`);
    return ids;
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      throw new Error("The /models request timed out or was cancelled.");
    }
    throw error instanceof Error ? error : new Error(String(error));
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

export function customEndpointModel(
  endpoint: CustomEndpoint,
  modelId: string,
): Model<"openai-completions"> {
  const id = sanitizeModelId(modelId) ?? modelId;
  const limit = endpoint.modelLimits?.[id];
  // Output stays bounded even when the endpoint declares a larger maximum: the catalog's
  // max_output_tokens often equals the full input window, which providers reject per request.
  const defaultMaxTokens = 16_384;
  return {
    id,
    name: id,
    api: "openai-completions",
    provider: endpoint.id,
    baseUrl: endpoint.baseUrl,
    reasoning: endpoint.reasoning,
    input: endpoint.vision ? ["text", "image"] : ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: limit?.contextWindow ?? 128_000,
    maxTokens: Math.min(limit?.maxTokens ?? defaultMaxTokens, defaultMaxTokens),
    compat: endpoint.localCompat ? { ...LOCAL_OPENAI_COMPAT } : undefined,
  };
}

export function createOpenAICompatibleProvider(
  endpoint: CustomEndpoint,
): Provider<"openai-completions"> {
  return createProvider({
    id: endpoint.id,
    name: endpoint.name,
    baseUrl: endpoint.baseUrl,
    auth: { apiKey: customEndpointAuth(endpoint) },
    headers: endpoint.headers,
    models: endpoint.models.map((id) => customEndpointModel(endpoint, id)),
    api: openAICompletionsApi(),
  });
}

function customEndpointAuth(endpoint: CustomEndpoint): ApiKeyAuth {
  const name = `${endpoint.name} API key`;
  return {
    name,
    login: async (interaction) => {
      const key = await interaction.prompt({
        type: "secret",
        message: `Enter ${name}`,
      });
      return { type: "api_key", key };
    },
    resolve: async ({ credential }) => {
      if (credential?.key) return { auth: { apiKey: credential.key }, source: "stored credential" };
      // The SDK requires a nonempty key, but keyless endpoints must receive no bearer header.
      return { auth: { apiKey: "none", headers: { Authorization: null } }, source: "keyless" };
    },
  };
}

function probeError(baseUrl: string, status: number, detail: string): string {
  const snippet = detail.replace(/\s+/g, " ").trim().slice(0, 160);
  const suffix = snippet ? `: ${snippet}` : ".";
  if (isLoopbackUrl(baseUrl)) {
    return `GET ${baseUrl}/models returned HTTP ${status}${suffix} On Android, localhost is this phone — use your computer's LAN IP for llama.cpp, vLLM, LM Studio, or Ollama.`;
  }
  return `GET ${baseUrl}/models returned HTTP ${status}${suffix}`;
}
