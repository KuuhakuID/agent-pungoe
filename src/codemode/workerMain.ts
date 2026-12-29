import { startVm, type VmSession } from "pi-codemode-internal/vm";
import {
  isHostToWorkerMessage,
  isWorkerInit,
  type HostToWorkerMessage,
  type MessagePortLike,
  type WorkerToHostMessage,
} from "./protocol";

/**
 * Each init gets a fresh VM. Delay the terminal message until outside the VM's post callback:
 * dispose must never re-enter QuickJS, and the next init must never see the old session.
 */
export function runCodemodeWorker(port: MessagePortLike): void {
  let deliver: ((message: HostToWorkerMessage) => void) | undefined;
  const crash = (error: unknown) => {
    deliver = undefined;
    port.postMessage({
      type: "crash",
      message: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
    });
  };

  port.addEventListener("message", ({ data }) => {
    if (!isWorkerInit(data)) {
      if (isHostToWorkerMessage(data)) deliver?.(data);
      return;
    }
    if (deliver) return;
    const queued: HostToWorkerMessage[] = [];
    deliver = (message) => queued.push(message);
    const interrupt = data.interrupt ? new Int32Array(data.interrupt) : undefined;
    let terminal: WorkerToHostMessage | undefined;
    const finish = (session: VmSession) => {
      if (!terminal) return;
      deliver = undefined;
      session.dispose();
      port.postMessage(terminal);
    };
    void startVm({
      data: data.data,
      wasm: data.wasm,
      maxStackSize: data.maxStackSize,
      post(message) {
        if (message.type === "crash" || message.type === "done") terminal = message;
        else if (!terminal) port.postMessage(message);
      },
      shouldInterrupt: interrupt ? () => Atomics.load(interrupt, 0) !== 0 : () => false,
    })
      .then((session) => {
        deliver = (message) => {
          session.deliver(message);
          finish(session);
        };
        finish(session);
        for (const message of queued) deliver?.(message);
      })
      .catch(crash);
  });
}
