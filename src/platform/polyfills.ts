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

type CryptoWithRandom = {
  randomUUID?: () => string;
  getRandomValues?: (array: Uint8Array) => Uint8Array;
};
const cryptoApi: CryptoWithRandom | undefined = globalThis.crypto;
if (
  cryptoApi &&
  typeof cryptoApi.randomUUID !== "function" &&
  typeof cryptoApi.getRandomValues === "function"
) {
  const getRandomValues = cryptoApi.getRandomValues!;
  try {
    Object.defineProperty(cryptoApi, "randomUUID", {
      configurable: true,
      writable: true,
      value(): string {
        const bytes = new Uint8Array(16);
        getRandomValues.call(cryptoApi, bytes);
        bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
        bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
        const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0"));
        return (
          `${hex.slice(0, 4).join("")}-${hex.slice(4, 6).join("")}-` +
          `${hex.slice(6, 8).join("")}-${hex.slice(8, 10).join("")}-` +
          `${hex.slice(10, 16).join("")}`
        );
      },
    });
  } catch {
    // Some host crypto objects are non-writable; leave randomUUID absent rather than crash.
  }
}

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
  if (value instanceof Date) return new Date(value.getTime());
  if (value instanceof RegExp) return new RegExp(value.source, value.flags);
  if (value instanceof ArrayBuffer) return value.slice(0);
  if (ArrayBuffer.isView(value)) {
    const view = value as ArrayBufferView & { buffer: ArrayBuffer };
    const buffer = view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength);
    if (value instanceof DataView) return new DataView(buffer);
    const TypedArray = value.constructor as new (buffer: ArrayBuffer) => ArrayBufferView;
    return new TypedArray(buffer);
  }
  if (value instanceof Map) {
    const clone = new Map();
    seen.set(value, clone);
    for (const [key, item] of value) clone.set(cloneDocument(key, seen), cloneDocument(item, seen));
    return clone;
  }
  if (value instanceof Set) {
    const clone = new Set();
    seen.set(value, clone);
    for (const item of value) clone.add(cloneDocument(item, seen));
    return clone;
  }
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
