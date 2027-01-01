// @vitest-environment happy-dom
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AbCompareModal,
  type AbCompareModelOption,
  type AbCompareSide,
} from "../src/ui/AbCompareModal";
import { BridgeHealthStatus, evaluateSetupChecklist } from "../src/ui/SovereignPanels";

const root = document.createElement("div");
document.body.append(root);

afterEach(() => {
  act(() => render(null, root));
  root.replaceChildren();
  vi.restoreAllMocks();
});

function buttonByText(container: ParentNode, text: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll("button")).find(
    (candidate) => candidate.textContent?.trim() === text,
  );
  if (!button) throw new Error(`Button not found: ${text}`);
  return button;
}

describe("evaluateSetupChecklist", () => {
  it("returns three idle checklist items before checks run", () => {
    const items = evaluateSetupChecklist(undefined, "");
    expect(items.map((item) => item.id)).toEqual(["bridge", "adb", "reconnect"]);
    expect(items.map((item) => item.label)).toEqual([
      "OpenCode Bridge 127.0.0.1:8781",
      "Non-root ADB/Shizuku uid=2000",
      "Post-reboot Auto-Reconnect",
    ]);
    expect(items.every((item) => item.status === "idle")).toBe(true);
    expect(items.every((item) => item.detail.trim().length > 0)).toBe(true);
    expect(items[2]?.detail).toContain("reconnect-adb.sh");
  });

  it("marks healthy bridge and uid=2000 shell as ok, failures as warn", () => {
    const ready = evaluateSetupChecklist(
      { ok: true, version: "1.2.0", models: ["a", "b"] },
      "adb-local connected to phone as uid=2000(shell).",
    );
    expect(ready.map((item) => item.status)).toEqual(["ok", "ok", "idle"]);
    expect(ready[0]?.detail).toContain("1.2.0");
    expect(ready[0]?.detail).toContain("2 models");
    expect(ready[1]?.detail).toContain("uid=2000");

    const broken = evaluateSetupChecklist(
      { ok: false, models: [], error: "bridge offline" },
      "No ADB device is online. Enable Wireless Debugging.",
    );
    expect(broken.map((item) => item.status)).toEqual(["warn", "warn", "idle"]);
    expect(broken[0]?.detail).toContain("bridge offline");
    expect(broken[1]?.detail).toContain("No ADB device is online.");
  });

  it("shows optional bridge cooldown details when present", () => {
    act(() =>
      render(
        h(BridgeHealthStatus, {
          health: {
            ok: true,
            models: ["a"],
            cooldownCount: 2,
            nextResetMs: 30_000,
          },
        }),
        root,
      ),
    );
    expect(root.textContent).toContain("2 cooldowns");
    expect(root.textContent).toContain("next reset 30 s");
  });
});

describe("AbCompareModal live runner props", () => {
  const sideA: AbCompareSide = { model: "alpha-1", response: "Alpha answer" };
  const sideB: AbCompareSide = { model: "beta-2", response: "Beta answer" };
  const availableModels: AbCompareModelOption[] = [
    {
      key: "opencode-pungoe::alpha-1",
      label: "OpenCode Free · alpha-1",
      providerId: "opencode-pungoe",
      modelId: "alpha-1",
    },
    {
      key: "custom-local::beta-2",
      label: "Local vLLM · beta-2",
      providerId: "custom-local",
      modelId: "beta-2",
    },
  ];

  it("keeps legacy rendering when live runner props are absent", () => {
    act(() =>
      render(
        h(AbCompareModal, {
          prompt: "Legacy prompt",
          a: sideA,
          b: sideB,
          onPick: vi.fn(),
          onMerge: vi.fn(),
          onClose: vi.fn(),
        }),
        root,
      ),
    );
    expect(root.querySelector(".ab-compare-runner")).toBeNull();
    expect(root.querySelector('[data-side="a"]')?.textContent).toContain("Alpha answer");
    expect(root.querySelector('[data-side="b"]')?.textContent).toContain("Beta answer");
    expect(root.querySelector(".ab-compare-grid")).toBeTruthy();

    act(() =>
      render(
        h(AbCompareModal, {
          a: sideA,
          b: sideB,
          availableModels,
        }),
        root,
      ),
    );
    expect(root.querySelector(".ab-compare-runner")).toBeNull();
  });

  it("renders runner controls and wires run/cancel/select/prompt callbacks", () => {
    const onSelectA = vi.fn();
    const onSelectB = vi.fn();
    const onPromptChange = vi.fn();
    const onRunCompare = vi.fn();
    const onCancelCompare = vi.fn();
    const props = {
      prompt: "Initial prompt",
      a: sideA,
      b: sideB,
      availableModels,
      selectedA: availableModels[0]!.key,
      selectedB: availableModels[1]!.key,
      onSelectA,
      onSelectB,
      onPromptChange,
      onRunCompare,
      onCancelCompare,
    };
    act(() => render(h(AbCompareModal, { ...props, running: false }), root));
    expect(root.querySelector(".ab-compare-runner")).toBeTruthy();
    const selects = root.querySelectorAll<HTMLSelectElement>(".ab-compare-selects select");
    expect(selects).toHaveLength(2);
    expect(selects[0]?.value).toBe("opencode-pungoe::alpha-1");
    expect(selects[1]?.value).toBe("custom-local::beta-2");
    expect(selects[0]?.getAttribute("aria-label")).toBe("Model A");
    expect(selects[1]?.getAttribute("aria-label")).toBe("Model B");

    const promptInput = root.querySelector<HTMLTextAreaElement>(".ab-compare-runner textarea")!;
    act(() => {
      promptInput.value = "Compare these answers";
      promptInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(onPromptChange).toHaveBeenCalledWith("Compare these answers");

    act(() => {
      selects[0]!.value = "custom-local::beta-2";
      selects[0]!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onSelectA).toHaveBeenCalledWith("custom-local::beta-2");
    act(() => {
      selects[1]!.value = "opencode-pungoe::alpha-1";
      selects[1]!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onSelectB).toHaveBeenCalledWith("opencode-pungoe::alpha-1");

    act(() => buttonByText(root, "Run A/B Compare").click());
    expect(onRunCompare).toHaveBeenCalledTimes(1);

    act(() => render(h(AbCompareModal, { ...props, running: true }), root));
    expect(root.querySelector(".ab-compare-runner")).toBeTruthy();
    act(() => buttonByText(root, "Cancel").click());
    expect(onCancelCompare).toHaveBeenCalledTimes(1);
  });
});
