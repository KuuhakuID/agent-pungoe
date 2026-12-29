import { redactSecrets } from "../platform/secretRedaction";

export interface ExplorationTask {
  readonly id: string;
  /** Supply a read-only capability to the callback. The runner controls scheduling. */
  readonly run: (signal: AbortSignal) => string | Promise<string>;
}

export type ExplorationResult =
  | { id: string; status: "ok"; summary: string }
  | { id: string; status: "error"; error: string }
  | { id: string; status: "aborted" };

/** Stop waiting on abort, even when a callback ignores the signal. */
export function runAbortable<T>(signal: AbortSignal, run: () => T | Promise<T>): Promise<T> {
  const aborted = () => new DOMException("Operation aborted.", "AbortError");
  if (signal.aborted) return Promise.reject(aborted());
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(aborted());
    signal.addEventListener("abort", abort, { once: true });
    void Promise.resolve()
      .then(() => {
        if (signal.aborted) throw aborted();
        return run();
      })
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}

export async function runParallelFanout(
  tasks: readonly ExplorationTask[],
  options: { concurrency?: number; signal?: AbortSignal } = {},
): Promise<{ results: ExplorationResult[]; summary: string }> {
  const requested = options.concurrency ?? 3;
  const concurrency = Number.isFinite(requested) ? Math.max(1, Math.floor(requested)) : 3;
  const signal = options.signal ?? new AbortController().signal;
  const results = tasks.map(({ id }): ExplorationResult => ({
    id: redactSecrets(id),
    status: "aborted",
  }));
  let next = 0;
  const worker = async () => {
    while (!signal.aborted && next < tasks.length) {
      const index = next++;
      const { id } = results[index];
      try {
        const value = await runAbortable(signal, () => tasks[index].run(signal));
        if (!signal.aborted) results[index] = { id, status: "ok", summary: compact(value, 600) };
      } catch (error) {
        if (!signal.aborted)
          results[index] = {
            id,
            status: "error",
            error: compact(error instanceof Error ? error.message : String(error), 240),
          };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, worker));
  const counts = { ok: 0, error: 0, aborted: 0 };
  for (const result of results) counts[result.status]++;
  const lines = [`${counts.ok} completed, ${counts.error} failed, ${counts.aborted} aborted`];
  for (const result of results.slice(0, 12)) {
    const detail =
      result.status === "ok" ? result.summary : result.status === "error" ? result.error : "";
    lines.push(`${compact(result.id, 80)} [${result.status}]${detail ? `: ${detail}` : ""}`);
  }
  if (results.length > 12) lines.push(`… ${results.length - 12} more tasks`);
  return { results, summary: lines.join("\n") };
}

function compact(text: string, limit: number): string {
  const line = redactSecrets(text).replace(/\s+/g, " ").trim();
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
}
