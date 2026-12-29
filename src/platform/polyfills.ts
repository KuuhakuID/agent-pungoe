/**
 * Small runtime polyfills for older Android System WebViews. Pi's durable harness and
 * Chord use a few APIs newer than the bundle's Chrome 90 syntax target; esbuild lowers
 * syntax but does not add missing built-ins.
 */
type Resolvers<T> = {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
};

const promise = Promise as PromiseConstructor & { withResolvers?: <T>() => Resolvers<T> };
promise.withResolvers ??= <T>(): Resolvers<T> => {
  let resolve!: Resolvers<T>["resolve"];
  let reject!: Resolvers<T>["reject"];
  const created = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise: created, resolve, reject };
};

const objectConstructor = Object as ObjectConstructor & {
  hasOwn?: (target: object, key: PropertyKey) => boolean;
};
objectConstructor.hasOwn ??= (target, key) => Object.prototype.hasOwnProperty.call(target, key);

type FindLast = {
  at?: (index: number) => unknown;
  findLast?: (predicate: (value: unknown, index: number, array: unknown[]) => unknown) => unknown;
  findLastIndex?: (
    predicate: (value: unknown, index: number, array: unknown[]) => unknown,
  ) => number;
};
const arrayPrototype = Array.prototype as unknown as FindLast;
if (!arrayPrototype.at) {
  Object.defineProperty(Array.prototype, "at", {
    configurable: true,
    writable: true,
    value(this: unknown[], offset: number) {
      const index = Math.trunc(offset) || 0;
      const resolved = index < 0 ? this.length + index : index;
      return resolved >= 0 && resolved < this.length ? this[resolved] : undefined;
    },
  });
}
if (!arrayPrototype.findLastIndex) {
  Object.defineProperty(Array.prototype, "findLastIndex", {
    configurable: true,
    writable: true,
    value(
      this: unknown[],
      predicate: (value: unknown, index: number, array: unknown[]) => unknown,
    ) {
      for (let index = this.length - 1; index >= 0; index -= 1)
        if (predicate(this[index], index, this)) return index;
      return -1;
    },
  });
}
if (!arrayPrototype.findLast) {
  Object.defineProperty(Array.prototype, "findLast", {
    configurable: true,
    writable: true,
    value(
      this: unknown[],
      predicate: (value: unknown, index: number, array: unknown[]) => unknown,
    ) {
      for (let index = this.length - 1; index >= 0; index -= 1)
        if (predicate(this[index], index, this)) return this[index];
      return undefined;
    },
  });
}

const abortSignal = AbortSignal as typeof AbortSignal & {
  any?: (signals: AbortSignal[]) => AbortSignal;
  timeout?: (duration: number) => AbortSignal;
};
abortSignal.prototype.throwIfAborted ??= function (this: AbortSignal): void {
  if (this.aborted)
    throw this.reason ?? new DOMException("The operation was aborted.", "AbortError");
};
abortSignal.timeout ??= (duration: number): AbortSignal => {
  const controller = new AbortController();
  setTimeout(
    () => abortWithReason(controller, new DOMException("The operation timed out.", "TimeoutError")),
    duration,
  );
  return controller.signal;
};
abortSignal.any ??= (signals: AbortSignal[]): AbortSignal => {
  const controller = new AbortController();
  for (const signal of signals) {
    if (signal.aborted) {
      abortWithReason(controller, signal.reason);
      return controller.signal;
    }
  }
  for (const signal of signals)
    signal.addEventListener("abort", () => abortWithReason(controller, signal.reason), {
      once: true,
    });
  return controller.signal;
};

function abortWithReason(controller: AbortController, reason: unknown): void {
  if (controller.signal.aborted) return;
  if (!("reason" in controller.signal))
    Object.defineProperty(controller.signal, "reason", { value: reason });
  controller.abort(reason);
}

/** Pi and the provider SDKs use this for JSON-like documents and response data. */
globalThis.structuredClone ??= <T>(value: T): T => cloneDocument(value, new WeakMap()) as T;

function cloneDocument(value: unknown, seen: WeakMap<object, object>): unknown {
  if (typeof value === "function" || typeof value === "symbol")
    throw new DOMException("Value cannot be cloned.", "DataCloneError");
  if (value === null || typeof value !== "object") return value;
  const existing = seen.get(value);
  if (existing) return existing;
  const array = Array.isArray(value);
  const prototype: unknown = Object.getPrototypeOf(value);
  if (!array && prototype !== Object.prototype && prototype !== null)
    throw new DOMException("Value cannot be cloned.", "DataCloneError");
  const clone: object = array ? [] : {};
  if (array) (clone as unknown[]).length = value.length;
  seen.set(value, clone);
  for (const [key, item] of Object.entries(value))
    Object.defineProperty(clone, key, {
      value: cloneDocument(item, seen),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  return clone;
}

export {};
