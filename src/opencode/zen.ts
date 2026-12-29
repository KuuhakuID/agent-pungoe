/**
 * OpenCode Zen free-tier integration.
 *
 * Zen is OpenCode's OpenAI-compatible gateway. Free models need no account and are
 * identified by the `-free` suffix (plus the `big-pickle` stealth model). The gateway
 * asks for a per-session `x-opencode-session` header for routing/affinity, and free
 * usage is capped per network per day.
 */
import type { CustomEndpoint } from "../providers/customEndpoints";
import { sanitizeModelId } from "../providers/customModels";

export const OPENCODE_ZEN_BASE_URL = "https://opencode.ai/zen/v1";
export const OPENCODE_ZEN_PROVIDER_ID = "opencode-zen";
export const OPENCODE_ZEN_NAME = "OpenCode Zen (Free)";
export const OPENCODE_ZEN_PUBLIC_KEY = "public";
export const OPENCODE_ZEN_DEFAULT_FREE_MODELS = [
  "deepseek-v4.1-flash-free",
  "big-pickle",
  "mimo-v2.6-flash-free",
  "iceman-free",
  "nemotron-3.5-super-vl-free",
  "jev-1.13-free",
  "nemotron-3.5-lightning-free",
  "hy4-flash-free",
  "muse-ember-1.1-free",
  "flint-v1.1-free",
];

export function isZenFreeModel(id: string): boolean {
  const model = String(id ?? "").trim();
  return model === "big-pickle" || model.endsWith("-free");
}

export function freeZenModels(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const free: string[] = [];
  for (const id of ids) {
    if (!isZenFreeModel(id) || seen.has(id)) continue;
    seen.add(id);
    free.push(id);
  }
  return free;
}

/** A fallback returns the bundled list itself so callers can identify an offline refresh. */
export async function fetchZenFreeModels(
  fetchFn: typeof fetch,
  timeoutMs = 8000,
): Promise<string[]> {
  const fallback = OPENCODE_ZEN_DEFAULT_FREE_MODELS;
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        const response = await fetchFn(`${OPENCODE_ZEN_BASE_URL}/models`, { signal: abort.signal });
        if (!response.ok) return fallback;
        const payload = await response.json();
        if (!Array.isArray(payload?.data)) return fallback;
        const free = freeZenModels(
          payload.data.map((row: { id?: unknown } | null) =>
            typeof row?.id === "string" ? (sanitizeModelId(row.id) ?? "") : "",
          ),
        );
        const preferred = fallback.slice(0, 3).filter((id) => free.includes(id));
        return free.length ? [...new Set([...preferred, ...free])] : fallback;
      })(),
      new Promise<string[]>((resolve) => {
        timer = setTimeout(() => {
          abort.abort();
          resolve(fallback);
        }, timeoutMs);
      }),
    ]);
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

const ZEN_RATE_LIMIT_GUIDANCE =
  "OpenCode Zen is rate-limited. Free models have a daily limit per network. Retry later, switch networks, or add your own OpenCode Go or Zen API key in Provider access.";

export function zenRateLimitGuidance(error: unknown): string | undefined {
  const { name, status, statusCode, message } = (error ?? {}) as Record<string, unknown>;
  const detail = String(message ?? error);
  if (
    status === 429 ||
    statusCode === 429 ||
    name === "FreeUsageLimitError" ||
    detail === ZEN_RATE_LIMIT_GUIDANCE ||
    /FreeUsageLimitError|(?:^|\bHTTP\s+)429\b/i.test(detail)
  ) {
    return ZEN_RATE_LIMIT_GUIDANCE;
  }
  return undefined;
}

export type ZenHealth = "Zen Ready" | "Offline (Cached)" | "429 Rate Limited";

export function zenHealthLabel(probe: ZenHealth, latestZenError?: unknown): ZenHealth {
  return zenRateLimitGuidance(latestZenError) ? "429 Rate Limited" : probe;
}

export async function probeZenHealth(fetchFn: typeof fetch): Promise<ZenHealth> {
  let rateLimited = false;
  const models = await fetchZenFreeModels(async (input, init) => {
    const response = await fetchFn(input, init);
    rateLimited = Boolean(zenRateLimitGuidance(response));
    return response;
  });
  return rateLimited
    ? "429 Rate Limited"
    : models === OPENCODE_ZEN_DEFAULT_FREE_MODELS
      ? "Offline (Cached)"
      : "Zen Ready";
}

export function zenSessionId(): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi && typeof cryptoApi.randomUUID === "function") return cryptoApi.randomUUID();
  return `zen-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export function zenEndpoint(models: readonly string[], session = zenSessionId()): CustomEndpoint {
  return {
    id: OPENCODE_ZEN_PROVIDER_ID,
    name: OPENCODE_ZEN_NAME,
    baseUrl: OPENCODE_ZEN_BASE_URL,
    models: [...models],
    // Keep the curated free list: probing /models would re-add every paid model.
    fetchModels: false,
    vision: false,
    reasoning: true,
    localCompat: true,
    headers: {
      "x-opencode-session": session,
      "x-opencode-client": "cli",
      "x-opencode-project": "global",
    },
  };
}
