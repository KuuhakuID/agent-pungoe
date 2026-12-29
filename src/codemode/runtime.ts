import { readPluginAsset } from "../platform/pluginAssets";
import { selectRamProfile } from "../core/ramProfile";
import type { CodemodeRuntime, WorkerLike } from "./sandbox";

/** Files the build writes next to `main.js`. */
export const CODEMODE_WORKER_ASSET = "codemode-worker.js";
export const QUICKJS_WASM_ASSET = "quickjs.wasm";

const IDLE_MS = selectRamProfile().quickJsPoolTtlMs;
type PooledRuntime = CodemodeRuntime & {
  disposeSignal: AbortSignal;
  releaseWorker(worker: WorkerLike): void;
  dispose(): void;
};
let runtime: Promise<PooledRuntime> | undefined;

/** Keep at most one warm worker. Concurrent runs always get distinct workers. */
export function createWorkerPool(wasm: WebAssembly.Module, spawn: () => WorkerLike): PooledRuntime {
  let idle: WorkerLike | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const lifetime = new AbortController();
  const expire = () => {
    clearTimeout(timer);
    idle?.terminate();
    idle = undefined;
  };
  return {
    wasm,
    disposeSignal: lifetime.signal,
    createWorker() {
      if (lifetime.signal.aborted) throw new Error("Codemode runtime disposed");
      clearTimeout(timer);
      const worker = idle ?? spawn();
      idle = undefined;
      return worker;
    },
    releaseWorker(worker) {
      if (lifetime.signal.aborted || idle) {
        worker.terminate();
        return;
      }
      idle = worker;
      timer = setTimeout(expire, IDLE_MS);
    },
    dispose() {
      lifetime.abort();
      expire();
    },
  };
}

/**
 * The worker script and the QuickJS module, loaded on the first script run and kept for the
 * session. The worker starts from a Blob URL, which works whatever scheme the plugin folder uses.
 * A failed load is retried on the next run.
 */
export function loadCodemodeRuntime(): Promise<PooledRuntime> {
  runtime ??= (async () => {
    const [script, bytes] = await Promise.all([
      readPluginAsset(CODEMODE_WORKER_ASSET),
      readPluginAsset(QUICKJS_WASM_ASSET),
    ]);
    const wasm = await WebAssembly.compile(bytes);
    const url = URL.createObjectURL(new Blob([script], { type: "text/javascript" }));
    const pool = createWorkerPool(wasm, () => new Worker(url, { name: "acode-ai-codemode" }));
    pool.disposeSignal.addEventListener(
      "abort",
      () => {
        globalThis.removeEventListener?.("pagehide", pool.dispose);
        URL.revokeObjectURL(url);
        runtime = undefined;
      },
      { once: true },
    );
    globalThis.addEventListener?.("pagehide", pool.dispose, { once: true });
    return pool;
  })().catch((error: unknown) => {
    runtime = undefined;
    throw error;
  });
  return runtime;
}
