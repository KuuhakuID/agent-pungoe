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
import {
  classifyError,
  classifyRecoveryFailure,
  formatUtcResetCountdown,
} from "../core/errorClassifier";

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
  "OpenCode Zen is rate-limited. Free models have a daily limit per network. Retry later or add your own OpenCode Go or Zen API key in Provider access.";

const ZEN_TRANSIENT_RATE_LIMIT_GUIDANCE =
  "OpenCode Zen is temporarily rate-limited. Wait a moment and retry, or configure another provider in Provider access.";

const ZEN_REGION_GUIDANCE =
  "OpenCode Zen is not available in your country or region. Switch to a supported network or configure another provider in Provider access.";

const ZEN_SHAPE_GUIDANCE =
  "OpenCode Zen rejected the request shape (403). This endpoint can only be used from within OpenCode; update the client or use a supported client.";

const ZEN_OUTDATED_GUIDANCE =
  "Your OpenCode client is outdated (426 Upgrade Required). Update the app or client before retrying.";

const ZEN_AUTH_GUIDANCE =
  "OpenCode Zen requires authentication (401). Add or refresh your OpenCode Zen API key in Provider access.";

/** Append a countdown only when the provider actually supplied a reset or retry delay. */
function rateLimitGuidance(error: unknown): string {
  const timing = classifyRecoveryFailure(error);
  // A generic 429 is transient; only an explicit free-limit signal gets the daily-quota text.
  const base =
    timing.kind === "free-quota" ? ZEN_RATE_LIMIT_GUIDANCE : ZEN_TRANSIENT_RATE_LIMIT_GUIDANCE;
  const resetMs =
    timing.retryAfterMs ??
    (timing.resetAtMs !== undefined ? Math.max(0, timing.resetAtMs - Date.now()) : undefined);
  if (resetMs === undefined) return base;
  return `${base} ${formatUtcResetCountdown(Date.now(), resetMs)}`;
}

export function zenRateLimitGuidance(error: unknown): string | undefined {
  const { name, status, statusCode, message } = (error ?? {}) as Record<string, unknown>;
  const detail = String(message ?? error);
  if (detail === ZEN_RATE_LIMIT_GUIDANCE || detail === ZEN_TRANSIENT_RATE_LIMIT_GUIDANCE)
    return detail;
  if (
    status === 429 ||
    statusCode === 429 ||
    name === "FreeUsageLimitError" ||
    /FreeUsageLimitError|(?:^|\bHTTP\s+)429\b/i.test(detail)
  ) {
    return rateLimitGuidance(error);
  }
  const kind = classifyError(error).kind;
  switch (kind) {
    case "rate-limit":
      return rateLimitGuidance(error);
    case "region-blocked":
      return ZEN_REGION_GUIDANCE;
    case "shape-rejected":
      return ZEN_SHAPE_GUIDANCE;
    case "client-outdated":
      return ZEN_OUTDATED_GUIDANCE;
    case "auth-required":
      return ZEN_AUTH_GUIDANCE;
    default:
      return undefined;
  }
}

export type ZenHealth = "Zen Ready" | "Offline (Cached)" | "429 Rate Limited";

export function zenHealthLabel(probe: ZenHealth, latestZenError?: unknown): ZenHealth {
  // A live probe that says Zen is ready wins over an older 429 left in the transcript.
  if (probe === "Zen Ready") return "Zen Ready";
  return latestZenError !== undefined && classifyError(latestZenError).kind === "rate-limit"
    ? "429 Rate Limited"
    : probe;
}

export async function probeZenHealth(fetchFn: typeof fetch): Promise<ZenHealth> {
  let rateLimited = false;
  const models = await fetchZenFreeModels(async (input, init) => {
    const response = await fetchFn(input, init);
    rateLimited = classifyError(response).kind === "rate-limit";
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
