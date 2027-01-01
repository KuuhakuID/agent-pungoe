import { describe, expect, test } from "vitest";
import type { KvStore } from "../src/platform/kvStore.ts";
import {
  ROUTE_HEALTH_AUTH_QUARANTINE_MS,
  ROUTE_HEALTH_BACKOFF_BASE_MS,
  ROUTE_HEALTH_BACKOFF_JITTER,
  ROUTE_HEALTH_BACKOFF_MAX_MS,
  ROUTE_HEALTH_MAX_ENTRIES,
  ROUTE_HEALTH_NETWORK_BACKOFF_MS,
  ROUTE_HEALTH_QUOTA_PROBATION_MS,
  ROUTE_HEALTH_STORAGE_KEY,
  ROUTE_HEALTH_TTL_MS,
  emptyRouteHealthStore,
  hashCredentialRef,
  isRouteQuarantined,
  listRouteHealth,
  loadRouteHealth,
  pruneRouteHealth,
  recordRouteFailure,
  recordRouteSuccess,
  resetRouteHealth,
  routeHealthKey,
  routeNextTryAt,
  saveRouteHealth,
  type RouteFailureKind,
  type RouteHealthStore,
  type RouteRef,
} from "../src/core/routeHealth.ts";

const NOW = 1_800_000_000_000;

function ref(overrides: Partial<RouteRef> = {}): RouteRef {
  return { profileId: "official", providerId: "provider-a", modelId: "model-a", ...overrides };
}

function fakeKv(): KvStore & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    driver: "memory",
    data,
    async get(key: string) {
      return data.get(key);
    },
    async set(key: string, value: unknown) {
      data.set(key, value);
    },
    async delete(key: string) {
      data.delete(key);
    },
    async keys() {
      return [...data.keys()];
    },
  };
}

function maxFirstFailureDelay(): number {
  return Math.ceil(ROUTE_HEALTH_BACKOFF_BASE_MS * (1 + ROUTE_HEALTH_BACKOFF_JITTER));
}

describe("route health keys and credential refs", () => {
  test("routeHealthKey is deterministic and distinct per route component", () => {
    const base = routeHealthKey(ref());
    expect(routeHealthKey(ref())).toBe(base);
    expect(routeHealthKey(ref({ profileId: "proxy" }))).not.toBe(base);
    expect(routeHealthKey(ref({ providerId: "provider-b" }))).not.toBe(base);
    expect(routeHealthKey(ref({ modelId: "model-b" }))).not.toBe(base);
    const keyOne = routeHealthKey(ref({ credentialRef: hashCredentialRef("key-one") }));
    const keyTwo = routeHealthKey(ref({ credentialRef: hashCredentialRef("key-two") }));
    expect(keyOne).not.toBe(base);
    expect(keyOne).not.toBe(keyTwo);
    // Missing, empty, and "default" references all collapse to the same canonical route.
    expect(routeHealthKey(ref({ credentialRef: undefined }))).toBe(
      routeHealthKey(ref({ credentialRef: "" })),
    );
    expect(routeHealthKey(ref({ credentialRef: "default" }))).toBe(
      routeHealthKey(ref({ credentialRef: "" })),
    );
    expect(routeHealthKey({ providerId: "provider-a", modelId: "model-a", profileId: "" })).toBe(
      routeHealthKey(ref({ profileId: undefined, credentialRef: undefined })),
    );
  });

  test("hashCredentialRef is an opaque, idempotent SHA-256 reference", () => {
    const secret = "sk-live-ROUTE-HEALTH-SECRET-0123456789";
    const hashed = hashCredentialRef(secret);
    expect(hashed).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(hashed).not.toContain(secret);
    expect(hashCredentialRef("abc")).toBe(
      "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(hashCredentialRef(secret)).toBe(hashed);
    expect(hashCredentialRef(hashed)).toBe(hashed);
    expect(hashCredentialRef("other-secret")).not.toBe(hashed);
    expect(hashCredentialRef(undefined)).toBe("default");
    expect(hashCredentialRef("")).toBe("default");
    expect(hashCredentialRef("   ")).toBe("default");
    // Raw secret passed as a credentialRef is hashed before entering the key.
    const rawKey = routeHealthKey(ref({ credentialRef: secret }));
    const hashedKey = routeHealthKey(ref({ credentialRef: hashed }));
    expect(rawKey).toBe(hashedKey);
    expect(rawKey).not.toContain(secret);
  });
});

describe("failure policies", () => {
  test("free-quota quarantines until a future reset timestamp", () => {
    const resetAt = NOW + 47 * 60_000;
    const store = recordRouteFailure(
      emptyRouteHealthStore(),
      ref(),
      { kind: "free-quota", resetAtMs: resetAt },
      NOW,
    );
    const entry = store.entries[routeHealthKey(ref())]!;
    expect(entry.quarantinedUntilMs).toBe(resetAt);
    expect(entry.quarantinedUntilMs).not.toBe(NOW + 24 * 60 * 60 * 1000);
    expect(entry.failures).toBe(1);
    expect(entry.lastFailureKind).toBe("free-quota");
    expect(entry.lastFailureAt).toBe(NOW);
    expect(entry.updatedAt).toBe(NOW);
    expect(isRouteQuarantined(store, ref(), NOW)).toBe(true);
    expect(isRouteQuarantined(store, ref(), resetAt - 1)).toBe(true);
    expect(isRouteQuarantined(store, ref(), resetAt)).toBe(false);
    expect(routeNextTryAt(store, ref(), NOW)).toBe(resetAt);
    expect(routeNextTryAt(store, ref(), resetAt)).toBeUndefined();
  });

  test("free-quota without a future reset falls back to 5 minute probation", () => {
    expect(ROUTE_HEALTH_QUOTA_PROBATION_MS).toBe(5 * 60_000);
    for (const resetAtMs of [undefined, NOW, NOW - 1, Number.NaN]) {
      const store = recordRouteFailure(
        emptyRouteHealthStore(),
        ref(),
        { kind: "free-quota", resetAtMs },
        NOW,
      );
      const entry = store.entries[routeHealthKey(ref())]!;
      expect(entry.quarantinedUntilMs).toBe(NOW + ROUTE_HEALTH_QUOTA_PROBATION_MS);
      expect(routeNextTryAt(store, ref(), NOW)).toBe(NOW + ROUTE_HEALTH_QUOTA_PROBATION_MS);
      expect(routeNextTryAt(store, ref(), NOW + ROUTE_HEALTH_QUOTA_PROBATION_MS)).toBeUndefined();
    }
  });

  test("transient failures use exponential backoff with bounded jitter and a 15 minute cap", () => {
    const route = ref({ modelId: "transient-model" });
    let store = emptyRouteHealthStore();
    const delays: number[] = [];
    for (let attempt = 1; attempt <= 8; attempt += 1) {
      const at = NOW + attempt * 1_000;
      store = recordRouteFailure(store, route, { kind: "transient" }, at);
      const entry = store.entries[routeHealthKey(route)]!;
      expect(entry.failures).toBe(attempt);
      const delay = entry.quarantinedUntilMs! - at;
      delays.push(delay);
      const base = Math.min(
        ROUTE_HEALTH_BACKOFF_MAX_MS,
        ROUTE_HEALTH_BACKOFF_BASE_MS * 2 ** (attempt - 1),
      );
      expect(delay).toBeGreaterThanOrEqual(base);
      expect(delay).toBeLessThanOrEqual(
        Math.min(ROUTE_HEALTH_BACKOFF_MAX_MS, Math.ceil(base * (1 + ROUTE_HEALTH_BACKOFF_JITTER))),
      );
      expect(routeNextTryAt(store, route, at)).toBe(at + delay);
    }
    expect(ROUTE_HEALTH_BACKOFF_BASE_MS).toBe(15_000);
    expect(ROUTE_HEALTH_BACKOFF_MAX_MS).toBe(15 * 60_000);
    expect(delays[0]).toBeGreaterThanOrEqual(ROUTE_HEALTH_BACKOFF_BASE_MS);
    expect(delays[0]).toBeLessThanOrEqual(maxFirstFailureDelay());
    expect(delays[1]).toBeGreaterThan(delays[0]!);
    expect(delays[1]).toBeLessThanOrEqual(2 * maxFirstFailureDelay());
    expect(delays.at(-1)).toBe(ROUTE_HEALTH_BACKOFF_MAX_MS);
    expect(Math.max(...delays)).toBe(ROUTE_HEALTH_BACKOFF_MAX_MS);
  });

  test("Retry-After is honored when larger than the computed backoff", () => {
    const route = ref({ modelId: "retry-after" });
    const retryAfterMs = 120_000;
    const store = recordRouteFailure(
      emptyRouteHealthStore(),
      route,
      { kind: "rate-limit", retryAfterMs },
      NOW,
    );
    expect(routeNextTryAt(store, route, NOW)).toBe(NOW + retryAfterMs);
    // Larger than the 15 minute exponential cap is still honored.
    const longer = 20 * 60_000;
    const longerStore = recordRouteFailure(
      emptyRouteHealthStore(),
      route,
      { kind: "rate-limit", retryAfterMs: longer },
      NOW,
    );
    expect(routeNextTryAt(longerStore, route, NOW)).toBe(NOW + longer);
    // Smaller than computed backoff: computed backoff wins.
    const smallStore = recordRouteFailure(
      emptyRouteHealthStore(),
      route,
      { kind: "rate-limit", retryAfterMs: 1_000 },
      NOW,
    );
    const delay = routeNextTryAt(smallStore, route, NOW)! - NOW;
    expect(delay).toBeGreaterThanOrEqual(ROUTE_HEALTH_BACKOFF_BASE_MS);
    expect(delay).toBeLessThanOrEqual(maxFirstFailureDelay());
  });

  test("auth, region, network, context-overflow, and unknown kinds follow their policies", () => {
    const authRoute = ref({ modelId: "auth-model" });
    const auth = recordRouteFailure(emptyRouteHealthStore(), authRoute, { kind: "auth" }, NOW);
    expect(routeNextTryAt(auth, authRoute, NOW)).toBe(NOW + ROUTE_HEALTH_AUTH_QUARANTINE_MS);
    expect(ROUTE_HEALTH_AUTH_QUARANTINE_MS).toBe(10 * 60_000);

    const regionRoute = ref({ modelId: "region-model" });
    const region = recordRouteFailure(
      emptyRouteHealthStore(),
      regionRoute,
      { kind: "region" },
      NOW,
    );
    expect(routeNextTryAt(region, regionRoute, NOW)).toBe(NOW + ROUTE_HEALTH_AUTH_QUARANTINE_MS);

    const networkRoute = ref({ modelId: "network-model" });
    const network = recordRouteFailure(
      emptyRouteHealthStore(),
      networkRoute,
      { kind: "network" },
      NOW,
    );
    expect(routeNextTryAt(network, networkRoute, NOW)).toBe(NOW + ROUTE_HEALTH_NETWORK_BACKOFF_MS);
    expect(ROUTE_HEALTH_NETWORK_BACKOFF_MS).toBe(30_000);

    const contextRoute = ref({ modelId: "context-model" });
    const context = recordRouteFailure(
      emptyRouteHealthStore(),
      contextRoute,
      { kind: "context-overflow" },
      NOW,
    );
    const contextEntry = context.entries[routeHealthKey(contextRoute)]!;
    expect(contextEntry.failures).toBe(1);
    expect(contextEntry.lastFailureKind).toBe("context-overflow");
    expect("quarantinedUntilMs" in contextEntry).toBe(false);
    expect(isRouteQuarantined(context, contextRoute, NOW)).toBe(false);
    expect(routeNextTryAt(context, contextRoute, NOW)).toBeUndefined();
    const twice = recordRouteFailure(context, contextRoute, { kind: "context-overflow" }, NOW + 1);
    expect(twice.entries[routeHealthKey(contextRoute)]!.failures).toBe(2);

    const unknownRoute = ref({ modelId: "unknown-model" });
    const unknown = recordRouteFailure(
      emptyRouteHealthStore(),
      unknownRoute,
      { kind: "unknown" },
      NOW,
    );
    const unknownDelay = routeNextTryAt(unknown, unknownRoute, NOW)! - NOW;
    expect(unknownDelay).toBeGreaterThanOrEqual(ROUTE_HEALTH_BACKOFF_BASE_MS);
    expect(unknownDelay).toBeLessThanOrEqual(maxFirstFailureDelay());
  });

  test("success clears failures, lastFailureKind, and quarantine", () => {
    const route = ref();
    const failed = recordRouteFailure(emptyRouteHealthStore(), route, { kind: "auth" }, NOW);
    expect(isRouteQuarantined(failed, route, NOW)).toBe(true);
    const succeededAt = NOW + 60_000;
    const store = recordRouteSuccess(failed, route, succeededAt);
    const entry = store.entries[routeHealthKey(route)]!;
    expect(entry.failures).toBe(0);
    expect(entry.lastFailureKind).toBeUndefined();
    expect(entry.quarantinedUntilMs).toBeUndefined();
    expect("lastFailureKind" in entry).toBe(false);
    expect("quarantinedUntilMs" in entry).toBe(false);
    expect(entry.lastFailureAt).toBe(NOW);
    expect(entry.lastSuccessAt).toBe(succeededAt);
    expect(entry.updatedAt).toBe(succeededAt);
    expect(isRouteQuarantined(store, route, succeededAt)).toBe(false);
    expect(routeNextTryAt(store, route, succeededAt)).toBeUndefined();

    const other = ref({ modelId: "success-only" });
    const fresh = recordRouteSuccess(emptyRouteHealthStore(), other, NOW);
    const freshEntry = fresh.entries[routeHealthKey(other)]!;
    expect(freshEntry.failures).toBe(0);
    expect(freshEntry.lastSuccessAt).toBe(NOW);
    expect(freshEntry.lastFailureAt).toBeUndefined();
    expect(isRouteQuarantined(fresh, other, NOW)).toBe(false);
  });
});

describe("pruning, caps, and resets", () => {
  test("TTL pruning removes expired entries and keeps the exact boundary", () => {
    const route = ref({ modelId: "ttl-model" });
    const store = recordRouteFailure(emptyRouteHealthStore(), route, { kind: "transient" }, NOW);
    const key = routeHealthKey(route);
    expect(ROUTE_HEALTH_TTL_MS).toBe(7 * 24 * 60 * 60 * 1000);
    expect(pruneRouteHealth(store, NOW + ROUTE_HEALTH_TTL_MS).entries[key]).toBeDefined();
    expect(pruneRouteHealth(store, NOW + ROUTE_HEALTH_TTL_MS + 1).entries[key]).toBeUndefined();
    expect(listRouteHealth(store, NOW + ROUTE_HEALTH_TTL_MS + 1)).toEqual([]);

    const other = ref({ modelId: "fresh-model" });
    const later = NOW + ROUTE_HEALTH_TTL_MS + 1;
    const updated = recordRouteSuccess(store, other, later);
    expect(updated.entries[key]).toBeUndefined();
    expect(Object.keys(updated.entries)).toEqual([routeHealthKey(other)]);
    // Input store is never mutated by pruning.
    expect(store.entries[key]).toBeDefined();
  });

  test("stores are capped at the 200 newest entries by updatedAt", () => {
    expect(ROUTE_HEALTH_MAX_ENTRIES).toBe(200);
    let store = emptyRouteHealthStore();
    const keys: string[] = [];
    for (let index = 0; index < ROUTE_HEALTH_MAX_ENTRIES + 50; index += 1) {
      const route = ref({ modelId: `model-${String(index).padStart(3, "0")}` });
      keys.push(routeHealthKey(route));
      store = recordRouteFailure(store, route, { kind: "context-overflow" }, NOW + index * 1_000);
      expect(Object.keys(store.entries).length).toBeLessThanOrEqual(ROUTE_HEALTH_MAX_ENTRIES);
    }
    expect(Object.keys(store.entries)).toHaveLength(ROUTE_HEALTH_MAX_ENTRIES);
    for (const oldest of keys.slice(0, 50)) expect(store.entries[oldest]).toBeUndefined();
    for (const newest of keys.slice(50)) expect(store.entries[newest]).toBeDefined();
    const listed = listRouteHealth(store, NOW + 250_000);
    expect(listed).toHaveLength(ROUTE_HEALTH_MAX_ENTRIES);
    expect(listed[0]!.modelId).toBe("model-249");
    expect(listed.at(-1)!.modelId).toBe("model-050");

    // pruneRouteHealth also caps a hand-built oversized store.
    const oversized: RouteHealthStore = { version: 1, entries: {} };
    for (let index = 0; index < ROUTE_HEALTH_MAX_ENTRIES + 5; index += 1) {
      const route = ref({ modelId: `prune-${index}` });
      const one = recordRouteFailure(
        emptyRouteHealthStore(),
        route,
        { kind: "context-overflow" },
        NOW + index * 1_000,
      );
      for (const entry of Object.values(one.entries)) oversized.entries[entry.key] = entry;
    }
    const pruned = pruneRouteHealth(oversized, NOW + 300_000);
    expect(Object.keys(pruned.entries)).toHaveLength(ROUTE_HEALTH_MAX_ENTRIES);
    expect(pruned.entries[routeHealthKey(ref({ modelId: "prune-0" }))]).toBeUndefined();
    expect(pruned.entries[routeHealthKey(ref({ modelId: "prune-204" }))]).toBeDefined();
  });

  test("reset clears a single route or the whole store without mutating input", () => {
    const routeA = ref({ modelId: "a", credentialRef: hashCredentialRef("key-a") });
    const routeB = ref({ modelId: "b", credentialRef: hashCredentialRef("key-b") });
    let store = recordRouteFailure(emptyRouteHealthStore(), routeA, { kind: "auth" }, NOW);
    store = recordRouteFailure(store, routeB, { kind: "rate-limit" }, NOW);
    const single = resetRouteHealth(store, routeA, NOW);
    expect(single.entries[routeHealthKey(routeA)]).toBeUndefined();
    expect(single.entries[routeHealthKey(routeB)]).toBeDefined();
    expect(isRouteQuarantined(single, routeA, NOW)).toBe(false);
    expect(isRouteQuarantined(single, routeB, NOW)).toBe(true);
    expect(store.entries[routeHealthKey(routeA)]).toBeDefined();

    const all = resetRouteHealth(store, undefined, NOW);
    expect(all).toEqual(emptyRouteHealthStore());
    expect(Object.keys(store.entries)).toHaveLength(2);

    const missing = resetRouteHealth(single, ref({ modelId: "absent" }), NOW);
    expect(missing).toEqual(single);
  });

  test("mutators are pure and never mutate their inputs", () => {
    const initial = emptyRouteHealthStore();
    const route = ref();
    const failed = recordRouteFailure(initial, route, { kind: "transient" }, NOW);
    expect(initial).toEqual(emptyRouteHealthStore());
    const snapshot = JSON.stringify(failed);
    const succeeded = recordRouteSuccess(failed, route, NOW + 1_000);
    expect(JSON.stringify(failed)).toBe(snapshot);
    expect(succeeded).not.toBe(failed);
    const reset = resetRouteHealth(succeeded, route);
    expect(succeeded.entries[routeHealthKey(route)]).toBeDefined();
    expect(reset.entries).toEqual({});
    const pruned = pruneRouteHealth(failed, NOW + ROUTE_HEALTH_TTL_MS + 1);
    expect(pruned.entries).toEqual({});
    expect(failed.entries[routeHealthKey(route)]).toBeDefined();
  });
});

describe("persistence and privacy", () => {
  test("loadRouteHealth/saveRouteHealth round-trip through an in-memory fake KV", async () => {
    const kv = fakeKv();
    const route = ref({ credentialRef: hashCredentialRef("sk-roundtrip-secret") });
    let store = emptyRouteHealthStore();
    store = recordRouteFailure(store, route, { kind: "rate-limit", retryAfterMs: 90_000 }, NOW);
    store = recordRouteSuccess(store, ref({ modelId: "other-model" }), NOW + 1_000);
    await saveRouteHealth(kv, store);
    expect(kv.data.has(ROUTE_HEALTH_STORAGE_KEY)).toBe(true);
    const loaded = await loadRouteHealth(kv);
    expect(loaded).toEqual(store);
    expect(loaded).not.toBe(store);
    expect(await loadRouteHealth(fakeKv())).toEqual(emptyRouteHealthStore());
    // A string-encoded document (host KV adapter) is also accepted.
    const stringKv = fakeKv();
    await stringKv.set(ROUTE_HEALTH_STORAGE_KEY, JSON.stringify(store));
    expect(await loadRouteHealth(stringKv)).toEqual(store);
  });

  test("loadRouteHealth returns an empty store on malformed data and drops bad entries", async () => {
    const kv = fakeKv();
    const validRoute = ref({ modelId: "valid-model" });
    const valid = recordRouteFailure(
      emptyRouteHealthStore(),
      validRoute,
      { kind: "transient" },
      NOW,
    );
    const validKey = routeHealthKey(validRoute);
    const validEntry = valid.entries[validKey]!;

    for (const malformed of [
      undefined,
      null,
      "not json",
      42,
      [],
      { version: 2, entries: {} },
      { version: 1, entries: [] },
      { version: 1 },
      { version: 1, entries: "nope" },
    ]) {
      await kv.set(ROUTE_HEALTH_STORAGE_KEY, malformed);
      expect(await loadRouteHealth(kv)).toEqual(emptyRouteHealthStore());
    }

    await kv.set(ROUTE_HEALTH_STORAGE_KEY, {
      version: 1,
      entries: { [validKey]: { ...validEntry, failures: -1 } },
    });
    expect(await loadRouteHealth(kv)).toEqual(emptyRouteHealthStore());

    await kv.set(ROUTE_HEALTH_STORAGE_KEY, {
      version: 1,
      entries: { [validKey]: { ...validEntry, lastFailureKind: "bogus-kind" } },
    });
    expect(await loadRouteHealth(kv)).toEqual(emptyRouteHealthStore());

    await kv.set(ROUTE_HEALTH_STORAGE_KEY, {
      version: 1,
      entries: {
        [validKey]: validEntry,
        bogus: { ...validEntry, key: "bogus" },
      },
    });
    const partial = await loadRouteHealth(kv);
    expect(Object.keys(partial.entries)).toEqual([validKey]);
    expect(partial.entries[validKey]).toEqual(validEntry);

    const failingKv: KvStore = {
      driver: "memory",
      async get() {
        throw new Error("storage unavailable");
      },
      async set() {},
      async delete() {},
      async keys() {
        return [];
      },
    };
    expect(await loadRouteHealth(failingKv)).toEqual(emptyRouteHealthStore());
  });

  test("loadRouteHealth strips unknown fields and re-canonicalises stored credential refs", async () => {
    const kv = fakeKv();
    const secret = "sk-stored-secret-LEAK-CHECK-123456";
    const validRoute = ref({ modelId: "tampered-model" });
    const valid = recordRouteFailure(
      emptyRouteHealthStore(),
      validRoute,
      { kind: "transient" },
      NOW,
    );
    const validKey = routeHealthKey(validRoute);
    const validEntry = valid.entries[validKey]!;
    await kv.set(ROUTE_HEALTH_STORAGE_KEY, {
      version: 1,
      entries: {
        [validKey]: {
          ...validEntry,
          credentialRef: secret,
          prompt: "PRIVATE PROMPT TEXT",
          apiKey: secret,
          ip: "203.0.113.9",
        },
      },
    });
    const loaded = await loadRouteHealth(kv);
    expect(JSON.stringify(loaded)).not.toContain(secret);
    expect(JSON.stringify(loaded)).not.toContain("PRIVATE PROMPT TEXT");
    expect(JSON.stringify(loaded)).not.toContain("203.0.113.9");
    expect(Object.keys(loaded.entries)).toEqual([
      routeHealthKey({ ...validRoute, credentialRef: secret }),
    ]);
    expect(
      loaded.entries[routeHealthKey({ ...validRoute, credentialRef: secret })]!.credentialRef,
    ).toBe(hashCredentialRef(secret));
  });

  test("no credentials, prompts, or raw IPs are serialized into the store", async () => {
    const secret = "sk-very-secret-api-key-ANTHROPIC-1234567890";
    const prompt = "PROMPT: do not persist me";
    const ip = "203.0.113.77";
    const credentialRef = hashCredentialRef(secret);
    const route = {
      profileId: "official",
      providerId: "openrouter",
      modelId: "meta/model",
      credentialRef,
      prompt,
      apiKey: secret,
      ip,
    } as unknown as RouteRef;
    const failure = {
      kind: "rate-limit" as RouteFailureKind,
      retryAfterMs: 30_000,
      prompt,
      apiKey: secret,
      ip,
      authorization: `Bearer ${secret}`,
    };
    let store = recordRouteFailure(emptyRouteHealthStore(), route, failure, NOW);
    store = recordRouteSuccess(store, route, NOW + 1_000);
    store = recordRouteFailure(store, route, failure, NOW + 2_000);

    const serialized = JSON.stringify(store);
    for (const needle of [secret, prompt, ip, "authorization", "apiKey"]) {
      expect(serialized).not.toContain(needle);
    }
    const entry = store.entries[routeHealthKey(route)]!;
    expect(entry.credentialRef).toBe(credentialRef);
    expect(entry.credentialRef).not.toContain(secret);
    expect(entry.failures).toBe(1);
    expect(Object.keys(entry).sort()).toEqual(
      [
        "credentialRef",
        "failures",
        "key",
        "lastFailureAt",
        "lastFailureKind",
        "lastSuccessAt",
        "modelId",
        "profileId",
        "providerId",
        "quarantinedUntilMs",
        "updatedAt",
      ].sort(),
    );
    expect(Object.values(store.entries).every((item) => item.key === routeHealthKey(item))).toBe(
      true,
    );

    const rawRoute = ref({
      providerId: "openrouter",
      modelId: "meta/model",
      credentialRef: secret,
    });
    const rawStore = recordRouteFailure(
      emptyRouteHealthStore(),
      rawRoute,
      { kind: "transient" },
      NOW,
    );
    expect(JSON.stringify(rawStore)).not.toContain(secret);
    expect(Object.keys(rawStore.entries)).toEqual([
      routeHealthKey(ref({ providerId: "openrouter", modelId: "meta/model", credentialRef })),
    ]);
    const kv = fakeKv();
    await saveRouteHealth(kv, rawStore);
    expect(JSON.stringify([...kv.data.values()])).not.toContain(secret);
    const loaded = await loadRouteHealth(kv);
    expect(JSON.stringify(loaded)).not.toContain(secret);
    expect(loaded.entries[routeHealthKey(rawRoute)]!.credentialRef).toBe(credentialRef);
  });
});
