/**
 * Model catalog auto-sync helpers.
 *
 * The upstream plugin only discovers a custom endpoint's model list when the operator
 * saves the endpoint or taps "Load from /models" manually. Sovereign keeps the catalog
 * fresh instead: on plugin start and whenever a provider is selected, the newly published
 * models from that provider's `/v1/models` are merged into the local list (existing models
 * are preserved, so a user's hand-typed ids never disappear).
 *
 * Pure functions only, so the merge/throttle logic is unit-testable without a device.
 */
import { DEFAULT_SOVEREIGN_SETTINGS, sovereignSettings } from "./sovereignSettings";
import { sanitizeModelId } from "../providers/customModels";

export const CATALOG_SYNC_KEY = "agent-pungoe.sovereign.catalog.synced.v1";
const PROVIDER_SYNC_PREFIX = "agent-pungoe.sovereign.catalog.synced.provider.";
export const DEFAULT_CATALOG_REFRESH_HOURS = 6;
export const MAX_MODELS_PER_ENDPOINT = DEFAULT_SOVEREIGN_SETTINGS.catalogMaxModels;
export const catalogLimit = () => sovereignSettings().value.catalogMaxModels;

/**
 * Merge freshly discovered model ids into the stored list.
 * - Existing ids keep their order and are never removed.
 * - New ids are appended in discovery order (deduped, sanitized).
 * - The result is capped at `max` (upstream endpoint limit).
 */
export function mergeDiscoveredModels(
  existing: readonly string[],
  discovered: readonly string[],
  max = catalogLimit(),
): { models: string[]; added: string[] } {
  const seen = new Set<string>();
  const models: string[] = [];
  for (const raw of existing) {
    const id = sanitizeModelId(raw);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push(id);
    if (models.length >= max) break;
  }
  const added: string[] = [];
  for (const raw of discovered) {
    if (models.length >= max) break;
    const id = sanitizeModelId(raw);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    models.push(id);
    added.push(id);
  }
  return { models, added };
}

/** Whether the stored last-sync timestamp is older than the configured window. */
export function isCatalogStale(
  lastSyncAt: number | undefined,
  hours: number,
  now = Date.now(),
): boolean {
  if (!lastSyncAt || !Number.isFinite(lastSyncAt) || lastSyncAt <= 0) return true;
  const windowMs = Math.max(1, hours) * 60 * 60 * 1000;
  return now - lastSyncAt >= windowMs;
}

/** Read the last catalog sync timestamp (0 when never synced or storage unavailable). */
export function readLastCatalogSync(): number {
  try {
    const value = Number(localStorage.getItem(CATALOG_SYNC_KEY) ?? 0);
    return Number.isFinite(value) && value > 0 ? value : 0;
  } catch {
    return 0;
  }
}

export function writeLastCatalogSync(at = Date.now()): void {
  try {
    localStorage.setItem(CATALOG_SYNC_KEY, String(at));
  } catch {
    // Storage unavailable: sync simply runs again next boot.
  }
}

/** Last successful sync for one provider (0 when never synced). */
export function readProviderCatalogSync(providerId: string): number {
  try {
    const value = Number(localStorage.getItem(PROVIDER_SYNC_PREFIX + providerId) ?? 0);
    return Number.isFinite(value) && value > 0 ? value : 0;
  } catch {
    return 0;
  }
}

/** Record a successful sync for one provider (e.g. right after an explicit /models probe). */
export function writeProviderCatalogSync(providerId: string, at = Date.now()): void {
  try {
    localStorage.setItem(PROVIDER_SYNC_PREFIX + providerId, String(at));
  } catch {
    // Storage unavailable: the next selection simply probes again.
  }
}
