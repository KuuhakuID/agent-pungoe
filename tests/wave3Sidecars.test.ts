// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { buildSync } from "esbuild";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, test, vi } from "vitest";
import { AgentController } from "../src/app/agentController";
import { createWorkerPool } from "../src/codemode/runtime";
import { CodemodeSandbox, type WorkerLike } from "../src/codemode/sandbox";
import { markBoot, resetBootMetrics } from "../src/core/bootMetrics";
import { sovereignSettings, setSovereignSettingsStore } from "../src/core/sovereignSettings";
import {
  loadDiffViewRuntime,
  loadMermaidRuntime,
  setPluginBaseUrl,
} from "../src/platform/pluginAssets";
import { App } from "../src/ui/App";
import { loadSidecarRuntime } from "../src/ui/sidecarLoader";
import { inProcessRuntime } from "./toolHarness";

const root = document.createElement("div");
document.body.append(root);
let controller: AgentController | undefined;

afterEach(async () => {
  vi.useRealTimers();
  await act(() => render(null, root));
  await controller?.dispose();
  controller = undefined;
  root.replaceChildren();
  delete window.acodeAiSovereignPanelsRuntime;
  delete window.acodeAiOpenCodePanelRuntime;
  delete window.acodeAiSettingsSheetRuntime;
  delete window.acodeAiMermaidRuntime;
  setPluginBaseUrl("");
  resetBootMetrics();
  setSovereignSettingsStore(undefined);
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function captureScripts() {
  setPluginBaseUrl("https://plugin.test/");
  const scripts: HTMLScriptElement[] = [];
  vi.spyOn(document.head, "append").mockImplementation((node) => {
    if (node instanceof HTMLScriptElement) scripts.push(node);
  });
  return scripts;
}

test("one request per sidecar, retry on network or registration failure, reuse the global", async () => {
  const scripts = captureScripts();
  const pending = loadSidecarRuntime("artifacts");
  expect(loadSidecarRuntime("doctor")).toBe(pending);
  expect(scripts).toHaveLength(1);
  expect(scripts[0]!.src).toBe("https://plugin.test/sovereign-panels.js");
  scripts[0]!.dispatchEvent(new Event("error"));
  await expect(pending).rejects.toThrow("Could not load");
  const retry = loadSidecarRuntime("checkpoints");
  scripts[1]!.dispatchEvent(new Event("load"));
  await expect(retry).rejects.toThrow("did not initialize");
  const ready = loadSidecarRuntime("doctor");
  const runtime = { mount: vi.fn() };
  window.acodeAiSovereignPanelsRuntime = runtime;
  scripts[2]!.dispatchEvent(new Event("load"));
  await expect(ready).resolves.toBe(runtime);
  await expect(loadSidecarRuntime("artifacts")).resolves.toBe(runtime);
  expect(scripts).toHaveLength(3);
  window.acodeAiMermaidRuntime = runtime;
  await expect(loadMermaidRuntime()).resolves.toBe(runtime);
});

async function openApp() {
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  controller = new AgentController(null);
  await act(() => render(h(App, { controller: controller!, isTabActive: () => true }), root));
  return controller;
}

const click = (selector: string) => act(() => root.querySelector<HTMLElement>(selector)!.click());

test("the host loads only on open, offers retry, and ignores completion after close", async () => {
  const scripts = captureScripts();
  await openApp();
  expect(scripts).toHaveLength(0);
  await click('[aria-label="Open OpenCode panel"]');
  expect(root.textContent).toContain("Loading panel");
  expect(scripts[0]!.src).toMatch(/opencode-panel\.js$/);
  await act(async () => {
    scripts[0]!.dispatchEvent(new Event("error"));
  });
  await vi.waitFor(() => expect(root.textContent).toContain("Retry"));
  await click(".sheet-header button");
  expect(scripts).toHaveLength(2);
  await click(".sheet-dim");
  const mount = vi.fn();
  window.acodeAiOpenCodePanelRuntime = { mount };
  await act(async () => {
    scripts[1]!.dispatchEvent(new Event("load"));
  });
  expect(mount).not.toHaveBeenCalled();
  expect(root.querySelector(".sheet-layer")).toBeNull();
});

test("isolated Preact bundles run hooks, share main settings and boot marks, and clean up", async () => {
  const agent = await openApp();
  const stop = vi.spyOn(agent, "stopOpenCode").mockImplementation(() => {});
  vi.spyOn(agent, "getOpenCodeBridgeHealth").mockResolvedValue({ ok: true, models: [] });
  vi.spyOn(agent, "getZenHealth").mockResolvedValue("Offline (Cached)");
  markBoot("shared_mark");
  // Bundle each entry separately, including its own Preact and hooks.
  const bundles = buildSync({
    entryPoints: ["sovereignPanelsRuntime", "opencodePanelRuntime", "settingsSheetRuntime"].map(
      (name) => `src/ui/sidecars/${name}.ts`,
    ),
    outdir: "dist",
    write: false,
    bundle: true,
    format: "iife",
    target: ["chrome90"],
  });
  for (const file of bundles.outputFiles) window.eval(file.text);
  await click('[aria-label="Device Doctor"]');
  await vi.waitFor(() => expect(root.textContent).toContain("Online"));
  expect(root.textContent).toContain("shared_mark");
  await click(".sheet-dim");
  await vi.waitFor(() => expect(root.querySelector(".sheet")).toBeNull());
  await click('[aria-label="Sovereign settings"]');
  await vi.waitFor(() => expect(root.querySelector(".sovereign-settings")).toBeTruthy());
  await click('input[name="lanUnlock"]');
  await act(() => root.querySelector<HTMLFormElement>(".sovereign-settings")!.requestSubmit());
  await vi.waitFor(() => expect(sovereignSettings().value.lanUnlock).toBe(true));
  expect(root.querySelector(".sovereign-lan")?.getAttribute("aria-pressed")).toBe("true");
  await click('[aria-label="Open OpenCode panel"]');
  await vi.waitFor(() => expect(agent.getZenHealth).toHaveBeenCalledOnce());
  const input = root.querySelector<HTMLTextAreaElement>(".oc-textarea")!;
  input.value = "example";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await vi.waitFor(() =>
    expect(root.querySelector<HTMLButtonElement>(".oc-run")?.disabled).toBe(false),
  );
  await click(".sheet-dim");
  await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
}, 15000);

test("read-only diff stays unchanged, opt-in selection preserves CRLF, offsets and final newline", async () => {
  await import("../src/ui/diffViewRuntime");
  const runtime = await loadDiffViewRuntime();
  const input = {
    path: "demo.txt",
    oldContents: "keep\r\ndrop\r\nmiddle\r\nend",
    newContents: "add\r\nkeep\r\nmiddle\r\nlast\r\n",
  };
  const close = runtime.mount(root, input);
  expect(root.querySelector("input, button")).toBeNull();
  close();
  const apply = vi.fn();
  const unmount = runtime.mount(root, { ...input, onApplySelection: apply });
  const boxes = root.querySelectorAll<HTMLInputElement>('input[type="checkbox"]');
  expect(boxes).toHaveLength(3);
  const button = root.querySelector("button")!;
  expect(apply).not.toHaveBeenCalled();
  button.click();
  expect(apply).toHaveBeenLastCalledWith(input.newContents);
  boxes[0]!.click();
  boxes[2]!.click();
  button.click();
  expect(apply).toHaveBeenLastCalledWith("keep\r\nmiddle\r\nend");
  boxes[1]!.click();
  button.click();
  expect(apply).toHaveBeenLastCalledWith(input.oldContents);
  unmount();
  expect(root.childElementCount).toBe(0);
  expect(root.hasAttribute("aria-label")).toBe(false);
});

test("consecutive runs reuse one worker with fresh VMs, abort discards it", async () => {
  const runtime = await inProcessRuntime()();
  const spawn = vi.fn(() => {
    const worker = runtime.createWorker();
    const target = new EventTarget();
    worker.addEventListener("message", ({ data }) =>
      target.dispatchEvent(new MessageEvent("message", { data })),
    );
    return Object.assign(target, {
      postMessage: worker.postMessage,
      terminate: vi.fn(worker.terminate),
    }) as WorkerLike;
  });
  const pool = createWorkerPool(runtime.wasm, spawn);
  const signal = new AbortController();
  const sandbox = new CodemodeSandbox({
    runtime: async () => pool,
    tools: [
      {
        name: "wait",
        execute: () => {
          signal.abort();
        },
      },
    ],
  });
  try {
    expect(await sandbox.execute("globalThis.previous = 1; return 7")).toMatchObject({
      ok: true,
      value: 7,
    });
    expect(await sandbox.execute("return typeof previous")).toMatchObject({
      ok: true,
      value: "undefined",
    });
    const result = await sandbox.execute("await tools.wait({})", { signal: signal.signal });
    expect(result).toMatchObject({ ok: false, error: { kind: "aborted" } });
    expect(spawn).toHaveBeenCalledOnce();
    expect(spawn.mock.results[0]!.value.terminate).toHaveBeenCalledOnce();
    expect(await sandbox.execute("return 9")).toMatchObject({ ok: true, value: 9 });
    expect(spawn).toHaveBeenCalledTimes(2);
  } finally {
    await sandbox.close();
    pool.dispose();
  }
  expect(spawn.mock.results[1]!.value.terminate).toHaveBeenCalledOnce();
});

test("pool disposal cancels an active run and rejects further work", async () => {
  const worker = { addEventListener: vi.fn(), postMessage: vi.fn(), terminate: vi.fn() };
  const pool = createWorkerPool({} as WebAssembly.Module, () => worker);
  const sandbox = new CodemodeSandbox({ runtime: async () => pool });
  const run = sandbox.execute("return 1");
  await vi.waitFor(() => expect(worker.postMessage).toHaveBeenCalledOnce());
  pool.dispose();
  await expect(run).resolves.toMatchObject({ ok: false, error: { kind: "aborted" } });
  expect(worker.terminate).toHaveBeenCalledOnce();
  expect(() => pool.createWorker()).toThrow("disposed");
  await sandbox.close();
});

test("idle TTL never terminates a checked-out worker, and concurrent workers are exclusive", () => {
  vi.useFakeTimers();
  const pool = createWorkerPool({} as WebAssembly.Module, () => ({
    addEventListener: vi.fn(),
    postMessage: vi.fn(),
    terminate: vi.fn(),
  }));
  const first = pool.createWorker();
  const second = pool.createWorker();
  expect(first).not.toBe(second);
  pool.releaseWorker(first);
  pool.releaseWorker(second);
  expect(second.terminate).toHaveBeenCalledOnce();
  expect(pool.createWorker()).toBe(first);
  vi.advanceTimersByTime(60_000);
  expect(first.terminate).not.toHaveBeenCalled();
  pool.releaseWorker(first);
  vi.advanceTimersByTime(60_000);
  expect(first.terminate).toHaveBeenCalledOnce();
  pool.dispose();
});
