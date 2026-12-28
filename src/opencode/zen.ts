/**
 * OpenCode Zen free-tier integration.
 *
 * Zen is OpenCode's OpenAI-compatible gateway. Free models need no account and are
 * identified by the `-free` suffix (plus the `big-pickle` stealth model). The gateway
 * asks for a per-session `x-opencode-session` header for routing/affinity, and free
 * usage is capped per network per day.
 */
import type { CustomEndpoint } from "../providers/customEndpoints";

export const OPENCODE_ZEN_BASE_URL = "https://opencode.ai/zen/v1";
export const OPENCODE_ZEN_PROVIDER_ID = "opencode-zen";
export const OPENCODE_ZEN_NAME = "OpenCode Zen (Free)";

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
