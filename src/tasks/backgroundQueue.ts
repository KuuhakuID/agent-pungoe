import { Signal } from "../core/events";

export type BackgroundJob = Readonly<{
  id: number;
  label: string;
  status: "queued" | "running" | "done" | "failed";
  cancelled?: true;
}>;

export class BackgroundQueue {
  readonly changes = new Signal<BackgroundJob>();
  #tail = Promise.resolve();
  #nextId = 0;
  #active = new Map<number, AbortController>();

  enqueue(label: string, run: (signal: AbortSignal) => void | Promise<void>) {
    const id = ++this.#nextId;
    const controller = new AbortController();
    this.#active.set(id, controller);
    const publish = (status: BackgroundJob["status"]): BackgroundJob => {
      const state: BackgroundJob = controller.signal.aborted
        ? { id, label, status, cancelled: true }
        : { id, label, status };
      this.changes.emit(state);
      return state;
    };
    const done = this.#tail.then(async () => {
      let status: "done" | "failed" = "failed";
      try {
        if (!controller.signal.aborted) {
          publish("running");
          await run(controller.signal);
          if (!controller.signal.aborted) status = "done";
        }
      } catch {
        status = "failed";
      } finally {
        this.#active.delete(id);
      }
      return publish(status);
    });
    this.#tail = done.then(
      () => undefined,
      () => undefined,
    );
    publish("queued");
    return { id, done };
  }

  cancel(id: number): boolean {
    const controller = this.#active.get(id);
    if (!controller || controller.signal.aborted) return false;
    controller.abort();
    return true;
  }

  cancelAll(): void {
    for (const id of this.#active.keys()) this.cancel(id);
  }
}
