/**
 * Process-wide runtime around the pure route health store.
 *
 * Sessions, subagents, the controller, and the Usage & Health panel all read the same
 * in-memory snapshot, persisted locally through the plugin kv store. Mutations are
 * serialized so concurrent failures from parallel sessions cannot lose updates.
 *
 * The state lives on `globalThis` so a duplicated module instance (for example a test
 * setup file importing this module separately from the app bundle) still sees one store.
 */
import { createKvStore, MemoryKvStore, type KvStore } from "../platform/kvStore";
import {
  emptyRouteHealthStore,
  isRouteQuarantined,
  listRouteHealth,
  loadRouteHealth,
  recordRouteFailure,
  recordRouteSuccess,
  resetRouteHealth,
  routeNextTryAt,
  saveRouteHealth,
  type RouteFailureKind,
  type RouteHealthEntry,
  type RouteHealthStore,
  type RouteRef,
} from "./routeHealth";

type RuntimeState = {
  kvStore?: KvStore;
  storePromise?: Promise<RouteHealthStore>;
  queue: Promise<unknown>;
  /** Bumped by a test reset so an in-flight write from before the reset is dropped. */
  generation: number;
};

const STATE_KEY = Symbol.for("agent-pungoe.routeHealth.runtime.v1");

function runtime(): RuntimeState {
  const scope = globalThis as unknown as Record<symbol, RuntimeState | undefined>;
  scope[STATE_KEY] ??= { queue: Promise.resolve(), generation: 0 };
  return scope[STATE_KEY]!;
}

function storage(): KvStore {
  const state = runtime();
  state.kvStore ??= createKvStore();
  return state.kvStore;
}

/** Load the shared store once; malformed storage or a denied backend yields an empty store. */
export function getRouteHealthStore(): Promise<RouteHealthStore> {
  const state = runtime();
  state.storePromise ??= loadRouteHealth(storage())
    .then((store) => store ?? emptyRouteHealthStore())
    .catch(() => emptyRouteHealthStore());
  return state.storePromise;
}

function mutate(
  change: (current: RouteHealthStore) => RouteHealthStore,
): Promise<RouteHealthStore> {
  const state = runtime();
  const generation = state.generation;
  const run = state.queue.then(async () => {
    if (state.generation !== generation) {
      return state.storePromise ? state.storePromise : emptyRouteHealthStore();
    }
    const next = change(await getRouteHealthStore());
    state.storePromise = Promise.resolve(next);
    try {
      await saveRouteHealth(storage(), next);
    } catch {
      // Persistence is best-effort; the in-memory snapshot still serves this process.
    }
    return next;
  });
  state.queue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export function noteRouteSuccess(ref: RouteRef, nowMs = Date.now()): Promise<RouteHealthStore> {
  return mutate((store) => recordRouteSuccess(store, ref, nowMs));
}

export function noteRouteFailure(
  ref: RouteRef,
  failure: { kind: RouteFailureKind; resetAtMs?: number; retryAfterMs?: number },
  nowMs = Date.now(),
): Promise<RouteHealthStore> {
  return mutate((store) => recordRouteFailure(store, ref, failure, nowMs));
}

export function resetSharedRouteHealth(
  ref?: RouteRef | { allModelsForProvider: string },
  nowMs = Date.now(),
): Promise<RouteHealthStore> {
  return mutate((store) => {
    if (!ref || !("allModelsForProvider" in ref)) return resetRouteHealth(store, ref, nowMs);
    // Reset the provider in one queued write, including failures still waiting to be saved.
    const entries = { ...store.entries };
    for (const [key, entry] of Object.entries(entries)) {
      if (entry.providerId === ref.allModelsForProvider) delete entries[key];
    }
    return { ...store, entries };
  });
}

export async function routeHealthEntries(nowMs = Date.now()): Promise<RouteHealthEntry[]> {
  return listRouteHealth(await getRouteHealthStore(), nowMs);
}

export async function isSharedRouteQuarantined(
  ref: RouteRef,
  nowMs = Date.now(),
): Promise<boolean> {
  return isRouteQuarantined(await getRouteHealthStore(), ref, nowMs);
}

export async function sharedRouteNextTryAt(
  ref: RouteRef,
  nowMs = Date.now(),
): Promise<number | undefined> {
  return routeNextTryAt(await getRouteHealthStore(), ref, nowMs);
}

/** Test hook: forget the loaded snapshot so a fresh backend can be injected. */
export function resetRouteHealthRuntimeForTests(kv?: KvStore): void {
  const state = runtime();
  state.kvStore = kv ?? new MemoryKvStore();
  state.storePromise = undefined;
  state.queue = Promise.resolve();
  state.generation += 1;
}
