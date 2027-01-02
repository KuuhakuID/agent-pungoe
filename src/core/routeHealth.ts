/**
 * Shared, persistent route health for provider/model/credential routes.
 *
 * The store is keyed by profile + provider + model + an opaque credential reference. Raw
 * credentials never enter a key or an entry: any non-canonical credential reference is
 * resolved through `hashCredentialRef` (synchronous SHA-256) before it is used. Entries only
 * carry fixed metadata (counters, timestamps, failure kind, quarantine deadline), so prompts,
 * credentials, headers, and raw IP addresses have no field to live in.
 *
 * All mutators are pure: they return a new store and never modify the input.
 */
import type { KvStore } from "../platform/kvStore";
import { normalizeProviderId } from "./settings";

export type RouteFailureKind =
  | "free-quota"
  | "rate-limit"
  | "transient"
  | "auth"
  | "region"
  | "context-overflow"
  | "network"
  | "unknown";

export type RouteRef = {
  profileId?: string;
  providerId: string;
  modelId: string;
  credentialRef?: string;
};

export type RouteHealthEntry = {
  key: string;
  profileId: string;
  providerId: string;
  modelId: string;
  credentialRef: string;
  failures: number;
  lastSuccessAt?: number;
  lastFailureAt?: number;
  lastFailureKind?: RouteFailureKind;
  quarantinedUntilMs?: number;
  updatedAt: number;
};

export type RouteHealthStore = { version: 1; entries: Record<string, RouteHealthEntry> };

export const ROUTE_HEALTH_MAX_ENTRIES = 200;
export const ROUTE_HEALTH_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const ROUTE_HEALTH_QUOTA_PROBATION_MS = 5 * 60 * 1000;
export const ROUTE_HEALTH_BACKOFF_BASE_MS = 15 * 1000;
export const ROUTE_HEALTH_BACKOFF_MAX_MS = 15 * 60 * 1000;
export const ROUTE_HEALTH_BACKOFF_JITTER = 0.15;
export const ROUTE_HEALTH_AUTH_QUARANTINE_MS = 10 * 60 * 1000;
export const ROUTE_HEALTH_NETWORK_BACKOFF_MS = 30 * 1000;
export const ROUTE_HEALTH_STORAGE_KEY = "agent-pungoe.routeHealth.v1";

const FAILURE_KINDS: readonly RouteFailureKind[] = [
  "free-quota",
  "rate-limit",
  "transient",
  "auth",
  "region",
  "context-overflow",
  "network",
  "unknown",
];
const FAILURE_KIND_SET: ReadonlySet<string> = new Set(FAILURE_KINDS);
const HASHED_CREDENTIAL_REF = /^sha256:[0-9a-f]{64}$/;
const DEFAULT_PROFILE_ID = "default";
const DEFAULT_CREDENTIAL_REF = "default";

/* -------------------------------------------------------------------------------------------
 * Synchronous SHA-256 (browser-safe, no dependencies)
 * ----------------------------------------------------------------------------------------- */

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

function sha256Hex(text: string): string {
  const data = new TextEncoder().encode(text);
  const bitLength = data.length * 8;
  const paddedLength = Math.ceil((data.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000) >>> 0, false);
  view.setUint32(paddedLength - 4, (bitLength % 0x100000000) >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let index = 0; index < 16; index += 1) {
      w[index] = view.getUint32(offset + index * 4, false);
    }
    for (let index = 16; index < 64; index += 1) {
      const s0 = rotr(w[index - 15], 7) ^ rotr(w[index - 15], 18) ^ (w[index - 15] >>> 3);
      const s1 = rotr(w[index - 2], 17) ^ rotr(w[index - 2], 19) ^ (w[index - 2] >>> 10);
      w[index] = (w[index - 16] + s0 + w[index - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let index = 0; index < 64; index += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[index] + w[index]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((value) => (value >>> 0).toString(16).padStart(8, "0"))
    .join("");
}

/* -------------------------------------------------------------------------------------------
 * Normalisation
 * ----------------------------------------------------------------------------------------- */

function finiteNow(nowMs: number | undefined): number {
  return typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : Date.now();
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function positiveNumber(value: unknown): number | undefined {
  const number = finiteNumber(value);
  return number !== undefined && number > 0 ? number : undefined;
}

function normalizeId(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function normalizeProfileId(value: unknown): string {
  const clean = normalizeId(value);
  return clean || DEFAULT_PROFILE_ID;
}

function normalizeFailureKind(value: unknown): RouteFailureKind {
  return typeof value === "string" && FAILURE_KIND_SET.has(value)
    ? (value as RouteFailureKind)
    : "unknown";
}

/**
 * Resolve a credential reference without ever exposing the secret.
 *
 * `undefined` / empty input yields `"default"`. Canonical `sha256:<64 hex>` references and
 * the `"default"` sentinel pass through unchanged, so the function is idempotent. Everything
 * else is treated as a raw secret and hashed.
 */
export function hashCredentialRef(secret?: string): string {
  if (typeof secret !== "string") return DEFAULT_CREDENTIAL_REF;
  const trimmed = secret.trim();
  if (!trimmed || trimmed === DEFAULT_CREDENTIAL_REF) return DEFAULT_CREDENTIAL_REF;
  if (HASHED_CREDENTIAL_REF.test(trimmed)) return trimmed;
  return `sha256:${sha256Hex(trimmed)}`;
}

function normalizeCredentialRef(value: unknown): string {
  return hashCredentialRef(typeof value === "string" ? value : undefined);
}

/** Deterministic route key over profile, provider, model, and an opaque credential reference. */
export function routeHealthKey(ref: RouteRef): string {
  return JSON.stringify([
    normalizeProfileId(ref?.profileId),
    normalizeProviderId(normalizeId(ref?.providerId)),
    normalizeId(ref?.modelId),
    normalizeCredentialRef(ref?.credentialRef),
  ]);
}

type RouteIdentity = {
  key: string;
  profileId: string;
  providerId: string;
  modelId: string;
  credentialRef: string;
};

function routeIdentity(ref: RouteRef): RouteIdentity {
  const profileId = normalizeProfileId(ref?.profileId);
  const providerId = normalizeProviderId(normalizeId(ref?.providerId));
  const modelId = normalizeId(ref?.modelId);
  const credentialRef = normalizeCredentialRef(ref?.credentialRef);
  return {
    key: routeHealthKey({ profileId, providerId, modelId, credentialRef }),
    profileId,
    providerId,
    modelId,
    credentialRef,
  };
}

/* -------------------------------------------------------------------------------------------
 * Store helpers
 * ----------------------------------------------------------------------------------------- */

export function emptyRouteHealthStore(): RouteHealthStore {
  return { version: 1, entries: {} };
}

function capEntries(entries: Record<string, RouteHealthEntry>): Record<string, RouteHealthEntry> {
  const list = Object.values(entries);
  if (list.length <= ROUTE_HEALTH_MAX_ENTRIES) return entries;
  list.sort((a, b) => b.updatedAt - a.updatedAt || compareKeys(a.key, b.key));
  const capped: Record<string, RouteHealthEntry> = {};
  for (const entry of list.slice(0, ROUTE_HEALTH_MAX_ENTRIES)) capped[entry.key] = entry;
  return capped;
}

function compareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Drop TTL-expired entries, then keep the 200 newest entries by `updatedAt`. */
export function pruneRouteHealth(store: RouteHealthStore, nowMs = Date.now()): RouteHealthStore {
  const now = finiteNow(nowMs);
  const cutoff = now - ROUTE_HEALTH_TTL_MS;
  const source =
    store && typeof store === "object" && store.entries && typeof store.entries === "object"
      ? store.entries
      : {};
  const entries: Record<string, RouteHealthEntry> = {};
  for (const [key, entry] of Object.entries(source)) {
    if (!entry || typeof entry !== "object") continue;
    if (typeof entry.updatedAt !== "number" || !Number.isFinite(entry.updatedAt)) continue;
    if (entry.updatedAt < cutoff) continue;
    entries[key] = { ...entry };
  }
  return { version: 1, entries: capEntries(entries) };
}

function jitteredBackoffMs(key: string, failures: number): number {
  const exponent = Math.max(0, Math.min(failures - 1, 30));
  const raw = Math.min(ROUTE_HEALTH_BACKOFF_MAX_MS, ROUTE_HEALTH_BACKOFF_BASE_MS * 2 ** exponent);
  const jittered = Math.round(
    raw * (1 + ROUTE_HEALTH_BACKOFF_JITTER * hashFraction(`${key}#${failures}`)),
  );
  return Math.min(ROUTE_HEALTH_BACKOFF_MAX_MS, Math.max(ROUTE_HEALTH_BACKOFF_BASE_MS, jittered));
}

/** Deterministic 0..1 fraction (FNV-1a) so jitter is stable across sessions and tests. */
function hashFraction(text: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0) / 0x100000000;
}

function computeQuarantineUntil(
  kind: RouteFailureKind,
  failures: number,
  key: string,
  now: number,
  failure: { kind: RouteFailureKind; resetAtMs?: number; retryAfterMs?: number } | undefined,
  previous: RouteHealthEntry | undefined,
): number | undefined {
  const previousUntil = previous?.quarantinedUntilMs;
  const activePrevious =
    typeof previousUntil === "number" && Number.isFinite(previousUntil) && previousUntil > now
      ? previousUntil
      : undefined;
  let next: number | undefined;
  switch (kind) {
    case "free-quota": {
      const resetAt = positiveNumber(failure?.resetAtMs);
      next =
        resetAt !== undefined && resetAt > now ? resetAt : now + ROUTE_HEALTH_QUOTA_PROBATION_MS;
      break;
    }
    case "rate-limit":
    case "transient":
    case "unknown": {
      const backoff = jitteredBackoffMs(key, failures);
      const retryAfter = positiveNumber(failure?.retryAfterMs);
      next = now + (retryAfter !== undefined && retryAfter > backoff ? retryAfter : backoff);
      break;
    }
    case "auth":
    case "region":
      next = now + ROUTE_HEALTH_AUTH_QUARANTINE_MS;
      break;
    case "network":
      next = now + ROUTE_HEALTH_NETWORK_BACKOFF_MS;
      break;
    case "context-overflow":
      next = undefined;
      break;
  }
  if (activePrevious !== undefined && (next === undefined || activePrevious > next)) {
    return activePrevious;
  }
  return next;
}

/* -------------------------------------------------------------------------------------------
 * Recording
 * ----------------------------------------------------------------------------------------- */

export function recordRouteSuccess(
  store: RouteHealthStore,
  ref: RouteRef,
  nowMs = Date.now(),
): RouteHealthStore {
  const now = finiteNow(nowMs);
  const pruned = pruneRouteHealth(store, now);
  const identity = routeIdentity(ref);
  const previous = pruned.entries[identity.key];
  const previousFailureAt = finiteNumber(previous?.lastFailureAt);
  const entry: RouteHealthEntry = {
    key: identity.key,
    profileId: identity.profileId,
    providerId: identity.providerId,
    modelId: identity.modelId,
    credentialRef: identity.credentialRef,
    failures: 0,
    ...(previousFailureAt !== undefined ? { lastFailureAt: previousFailureAt } : {}),
    lastSuccessAt: now,
    updatedAt: now,
  };
  return {
    version: 1,
    entries: capEntries({ ...pruned.entries, [identity.key]: entry }),
  };
}

export function recordRouteFailure(
  store: RouteHealthStore,
  ref: RouteRef,
  failure: { kind: RouteFailureKind; resetAtMs?: number; retryAfterMs?: number },
  nowMs = Date.now(),
): RouteHealthStore {
  const now = finiteNow(nowMs);
  const pruned = pruneRouteHealth(store, now);
  const identity = routeIdentity(ref);
  const previous = pruned.entries[identity.key];
  const failures = (previous?.failures ?? 0) + 1;
  const kind = normalizeFailureKind(failure?.kind);
  const quarantinedUntilMs = computeQuarantineUntil(
    kind,
    failures,
    identity.key,
    now,
    failure,
    previous,
  );
  const previousSuccessAt = finiteNumber(previous?.lastSuccessAt);
  const entry: RouteHealthEntry = {
    key: identity.key,
    profileId: identity.profileId,
    providerId: identity.providerId,
    modelId: identity.modelId,
    credentialRef: identity.credentialRef,
    failures,
    ...(previousSuccessAt !== undefined ? { lastSuccessAt: previousSuccessAt } : {}),
    lastFailureAt: now,
    lastFailureKind: kind,
    ...(quarantinedUntilMs !== undefined ? { quarantinedUntilMs } : {}),
    updatedAt: now,
  };
  return {
    version: 1,
    entries: capEntries({ ...pruned.entries, [identity.key]: entry }),
  };
}

/* -------------------------------------------------------------------------------------------
 * Queries and resets
 * ----------------------------------------------------------------------------------------- */

/** When the route may next be tried, or `undefined` when it is not quarantined. */
export function routeNextTryAt(
  store: RouteHealthStore,
  ref: RouteRef,
  nowMs = Date.now(),
): number | undefined {
  const now = finiteNow(nowMs);
  const entry = store?.entries?.[routeHealthKey(ref)];
  const until = entry?.quarantinedUntilMs;
  return typeof until === "number" && Number.isFinite(until) && until > now ? until : undefined;
}

export function isRouteQuarantined(
  store: RouteHealthStore,
  ref: RouteRef,
  nowMs = Date.now(),
): boolean {
  return routeNextTryAt(store, ref, nowMs) !== undefined;
}

/** Remove one route's entry, or every entry when `ref` is omitted. */
export function resetRouteHealth(
  store: RouteHealthStore,
  ref?: RouteRef,
  _nowMs?: number,
): RouteHealthStore {
  if (!ref) return emptyRouteHealthStore();
  const source =
    store && typeof store === "object" && store.entries && typeof store.entries === "object"
      ? store.entries
      : {};
  const entries: Record<string, RouteHealthEntry> = {};
  for (const [key, entry] of Object.entries(source)) {
    if (entry && typeof entry === "object") entries[key] = { ...entry };
  }
  delete entries[routeHealthKey(ref)];
  return { version: 1, entries };
}

/** Live (non-TTL-expired) entries, newest first. */
export function listRouteHealth(store: RouteHealthStore, nowMs = Date.now()): RouteHealthEntry[] {
  const pruned = pruneRouteHealth(store, nowMs);
  return Object.values(pruned.entries).sort(
    (a, b) => b.updatedAt - a.updatedAt || compareKeys(a.key, b.key),
  );
}

/* -------------------------------------------------------------------------------------------
 * Persistence
 * ----------------------------------------------------------------------------------------- */

/** Validate one stored entry against the canonical schema, dropping unknown fields. */
function normalizeStoredEntry(raw: unknown, mapKey: string): RouteHealthEntry | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (typeof record.key !== "string" || record.key !== mapKey) return undefined;
  if (
    typeof record.profileId !== "string" ||
    typeof record.providerId !== "string" ||
    typeof record.modelId !== "string" ||
    typeof record.credentialRef !== "string"
  ) {
    return undefined;
  }
  const providerId = normalizeProviderId(record.providerId.trim());
  const modelId = record.modelId.trim();
  const credentialRefInput = record.credentialRef.trim();
  if (!providerId || !modelId || !credentialRefInput) return undefined;
  if (
    typeof record.failures !== "number" ||
    !Number.isInteger(record.failures) ||
    record.failures < 0
  ) {
    return undefined;
  }
  const failures = record.failures;
  const updatedAt = finiteNumber(record.updatedAt);
  if (updatedAt === undefined) return undefined;

  const lastSuccessAt = optionalTimestamp(record.lastSuccessAt);
  if (lastSuccessAt === INVALID_TIMESTAMP) return undefined;
  const lastFailureAt = optionalTimestamp(record.lastFailureAt);
  if (lastFailureAt === INVALID_TIMESTAMP) return undefined;
  const quarantinedUntilMs = optionalTimestamp(record.quarantinedUntilMs);
  if (quarantinedUntilMs === INVALID_TIMESTAMP) return undefined;

  let lastFailureKind: RouteFailureKind | undefined;
  if (record.lastFailureKind !== undefined) {
    if (
      typeof record.lastFailureKind !== "string" ||
      !FAILURE_KIND_SET.has(record.lastFailureKind)
    ) {
      return undefined;
    }
    lastFailureKind = record.lastFailureKind as RouteFailureKind;
  }

  const profileId = normalizeProfileId(record.profileId);
  const credentialRef = normalizeCredentialRef(credentialRefInput);
  const key = routeHealthKey({ profileId, providerId, modelId, credentialRef });
  return {
    key,
    profileId,
    providerId,
    modelId,
    credentialRef,
    failures,
    ...(lastSuccessAt !== undefined ? { lastSuccessAt } : {}),
    ...(lastFailureAt !== undefined ? { lastFailureAt } : {}),
    ...(lastFailureKind !== undefined ? { lastFailureKind } : {}),
    ...(quarantinedUntilMs !== undefined ? { quarantinedUntilMs } : {}),
    updatedAt,
  };
}

const INVALID_TIMESTAMP = Symbol("invalid-timestamp");
type OptionalTimestamp = number | undefined | typeof INVALID_TIMESTAMP;

function optionalTimestamp(value: unknown): OptionalTimestamp {
  if (value === undefined) return undefined;
  return finiteNumber(value) ?? INVALID_TIMESTAMP;
}

function parseRouteHealthStore(raw: unknown): RouteHealthStore | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (record.version !== 1) return undefined;
  if (!record.entries || typeof record.entries !== "object" || Array.isArray(record.entries)) {
    return undefined;
  }
  const entries: Record<string, RouteHealthEntry> = {};
  for (const [mapKey, value] of Object.entries(record.entries as Record<string, unknown>)) {
    const entry = normalizeStoredEntry(value, mapKey);
    if (!entry) continue;
    const current = entries[entry.key];
    if (
      !current ||
      entry.updatedAt > current.updatedAt ||
      (entry.updatedAt === current.updatedAt && mapKey === entry.key)
    ) {
      entries[entry.key] = entry;
    }
  }
  return { version: 1, entries: capEntries(entries) };
}

function sanitizeForSave(store: RouteHealthStore): RouteHealthStore {
  const source =
    store && typeof store === "object" && store.entries && typeof store.entries === "object"
      ? store.entries
      : {};
  const entries: Record<string, RouteHealthEntry> = {};
  for (const [mapKey, value] of Object.entries(source)) {
    const entry = normalizeStoredEntry(value, mapKey);
    if (entry) entries[entry.key] = entry;
  }
  return { version: 1, entries: capEntries(entries) };
}

/** Load and validate the persisted store; malformed or missing data yields an empty store. */
export async function loadRouteHealth(kv: KvStore): Promise<RouteHealthStore> {
  try {
    let raw: unknown = await kv.get(ROUTE_HEALTH_STORAGE_KEY);
    if (typeof raw === "string") {
      try {
        raw = JSON.parse(raw) as unknown;
      } catch {
        return emptyRouteHealthStore();
      }
    }
    return parseRouteHealthStore(raw) ?? emptyRouteHealthStore();
  } catch {
    return emptyRouteHealthStore();
  }
}

/** Persist a schema-sanitised copy (canonical keys, known fields only, 200-entry cap). */
export async function saveRouteHealth(kv: KvStore, store: RouteHealthStore): Promise<void> {
  await kv.set(ROUTE_HEALTH_STORAGE_KEY, sanitizeForSave(store));
}
