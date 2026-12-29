// @vitest-environment happy-dom
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  OFFLINE_GGUF_BUNDLED_WEIGHTS,
  OFFLINE_GGUF_POLICY,
  buildOfflineGgufEndpoint,
  buildOfflineGgufHealthConfig,
  checkOfflineGgufHealth,
} from "../src/providers/offlineGguf";
import { GoalRunner, runGoal, type GoalRollbackContext } from "../src/session/goalRunner";
import {
  buildChangelogBullets,
  parseSpecTasks,
  parseUnifiedDiff,
  specToPr,
} from "../src/session/specToPr";
import {
  DEFAULT_HISTORY_LIMIT,
  LocalScheduler,
  SCHEDULER_LIFECYCLE,
  SCHEDULER_SPAWNS_DAEMONS,
  cronMatches,
  nextCronTime,
  parseCronExpression,
  parseSchedule,
} from "../src/tasks/localScheduler";
import {
  buildAmBroadcastCommand,
  buildAmStartCommand,
  buildIntentCommand,
} from "../src/tools/intentTester";
import { shellQuote } from "../src/tools/scopedStorageBridge";
import {
  buildGfxInfoCommand,
  buildMemInfoCommand,
  comparePerfRuns,
  formatPerfComparison,
  parseGfxInfo,
  parsePerfMemInfo,
} from "../src/tools/perfProfiler";
import { buildScreencapCommand, compareRgbaFrames } from "../src/tools/visualDiff";
import {
  HYBRID_SEARCH_OFFLINE,
  HybridSearchIndex,
  cosineSimilarity,
  hybridSearch,
  hybridSearchWithVectors,
  tokenizeSearchText,
} from "../src/tools/hybridSearch";
import {
  AbCompareModal,
  formatCompareMetadata,
  mergeResponses,
  type AbCompareSide,
} from "../src/ui/AbCompareModal";
import { AbCompareModal as SidecarAbCompareModal } from "../src/ui/sidecars/sovereignPanelsRuntime";
import {
  MultiRepoWorkspace,
  assertRepoAccess,
  normalizeRepoRelativePath,
  normalizeRepoRoot,
  parseMultiRepoManifest,
  type MultiRepoManifest,
} from "../src/workspace/multiRepo";

const root = document.createElement("div");
document.body.append(root);

afterEach(() => {
  act(() => render(null, root));
  root.replaceChildren();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function buttonByText(container: ParentNode, text: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll("button")).find(
    (candidate) => candidate.textContent?.trim() === text,
  );
  if (!button) throw new Error(`Button not found: ${text}`);
  return button;
}

function typeInto(input: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  input.value = value;
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function rgbaFrame(
  width: number,
  height: number,
  fill: readonly [number, number, number, number] = [0, 0, 0, 255],
): Uint8Array {
  const data = new Uint8Array(width * height * 4);
  for (let pixel = 0; pixel < width * height; pixel++) data.set(fill, pixel * 4);
  return data;
}

function paintPixel(
  data: Uint8Array,
  width: number,
  x: number,
  y: number,
  pixel: readonly [number, number, number, number],
): void {
  data.set(pixel, (y * width + x) * 4);
}

describe("#23 visualDiff", () => {
  test("builds safe png/raw screencap commands and rejects serial injection", () => {
    expect(buildScreencapCommand("emulator-5554")).toBe(
      "adb -s 'emulator-5554' exec-out screencap -p",
    );
    expect(buildScreencapCommand()).toBe("adb exec-out screencap -p");
    expect(buildScreencapCommand("192.168.1.5:5555", { format: "raw" })).toBe(
      "adb -s '192.168.1.5:5555' exec-out screencap",
    );
    expect(() => buildScreencapCommand("emulator-5554; rm -rf /")).toThrow();
    expect(() => buildScreencapCommand("emu 1")).toThrow();
    expect(() => buildScreencapCommand("emulator-5554", { format: "gif" as never })).toThrow();
  });

  test("compares RGBA frames, masks status/nav bars, and groups changed regions", () => {
    const baseline = rgbaFrame(8, 8);
    const candidate = rgbaFrame(8, 8);
    paintPixel(candidate, 8, 2, 2, [255, 0, 0, 255]);
    paintPixel(candidate, 8, 3, 2, [0, 255, 0, 255]);
    paintPixel(candidate, 8, 6, 5, [0, 0, 255, 255]);
    paintPixel(candidate, 8, 0, 0, [255, 255, 255, 255]);
    paintPixel(candidate, 8, 0, 7, [255, 255, 255, 255]);

    const result = compareRgbaFrames(baseline, candidate, {
      width: 8,
      height: 8,
      topMaskPx: 1,
      bottomMaskPx: 1,
      tileSize: 1,
    });
    expect(result.totalPixels).toBe(48);
    expect(result.diffPixels).toBe(3);
    expect(result.diffPercent).toBeCloseTo(6.25, 10);
    expect(result.changedRegions).toEqual([
      { x: 2, y: 2, width: 2, height: 1, diffPixels: 2 },
      { x: 6, y: 5, width: 1, height: 1, diffPixels: 1 },
    ]);

    const objectForm = compareRgbaFrames(
      { width: 8, height: 8, data: baseline },
      { width: 8, height: 8, data: candidate },
      { topMaskPx: 1, bottomMaskPx: 1, tileSize: 1 },
    );
    expect(objectForm.diffPixels).toBe(3);
  });

  test("honors tolerance, overlapping masks, dimensions, and byte length validation", () => {
    const left = rgbaFrame(2, 2, [10, 20, 30, 255]);
    const right = rgbaFrame(2, 2, [12, 20, 30, 255]);
    expect(compareRgbaFrames(left, right, { width: 2, height: 2, tolerance: 1 }).diffPixels).toBe(
      4,
    );
    expect(compareRgbaFrames(left, right, { width: 2, height: 2, tolerance: 2 }).diffPixels).toBe(
      0,
    );

    const masked = compareRgbaFrames(left, right, {
      width: 2,
      height: 2,
      topMaskPx: 1,
      bottomMaskPx: 1,
    });
    expect(masked).toEqual({
      diffPixels: 0,
      totalPixels: 0,
      diffPercent: 0,
      changedRegions: [],
    });

    expect(() =>
      compareRgbaFrames(new Uint8Array(3), new Uint8Array(3), { width: 1, height: 1 }),
    ).toThrow(/Expected 4 RGBA bytes/);
    expect(() => compareRgbaFrames(left, right, { width: 2, height: 2, topMaskPx: -1 })).toThrow();
    expect(() => compareRgbaFrames(left, rgbaFrame(3, 2), { width: 2, height: 2 })).toThrow(
      /Expected 16 RGBA bytes/,
    );
    expect(() =>
      compareRgbaFrames(
        { width: 2, height: 2, data: left },
        { width: 2, height: 2, data: right },
        { width: 3 },
      ),
    ).toThrow(/does not match/);
  });
});

describe("#24 perfProfiler", () => {
  const baselineGfx = [
    "** Graphics info for pid 1234 [com.example.app] **",
    "Total frames rendered: 1,000",
    "Janky frames: 50 (5.00%)",
    "Janky frames (legacy): 999 (99.90%)",
    "50th percentile: 6ms",
    "90th percentile: 9ms",
    "95th percentile: 12ms",
    "99th percentile: 24ms",
  ].join("\n");
  const candidateGfx = baselineGfx
    .replace("Janky frames: 50 (5.00%)", "Janky frames: 80 (8.00%)")
    .replace("90th percentile: 9ms", "90th percentile: 10ms")
    .replace("95th percentile: 12ms", "95th percentile: 18ms")
    .replace("99th percentile: 24ms", "99th percentile: 30ms");
  const mem = (pss: string, rss = "250,000", swap = "1,024") =>
    `App Summary\n TOTAL PSS: ${pss} TOTAL RSS: ${rss} TOTAL SWAP PSS: ${swap}`;

  test("parses gfxinfo counters/percentiles and meminfo PSS totals", () => {
    expect(parseGfxInfo(baselineGfx)).toEqual({
      totalFrames: 1000,
      jankyFrames: 50,
      jankPercent: 5,
      p50Ms: 6,
      p90Ms: 9,
      p95Ms: 12,
      p99Ms: 24,
    });
    expect(
      parseGfxInfo("Total frames rendered: 200\nJanky frames: 50\n95th percentile: 9.5ms"),
    ).toMatchObject({ totalFrames: 200, jankyFrames: 50, jankPercent: 25, p95Ms: 9.5 });
    expect(parsePerfMemInfo(mem("120,000"))).toEqual({
      pssKb: 120000,
      rssKb: 250000,
      swapPssKb: 1024,
    });
    expect(parsePerfMemInfo("no memory totals here")).toEqual({});
  });

  test("computes PSS/frame-time deltas and regression/stable/improved verdicts", () => {
    const baseline = { gfxinfo: baselineGfx, meminfo: mem("120,000") };
    const stable = comparePerfRuns(baseline, { gfxinfo: baselineGfx, meminfo: mem("120,000") });
    expect(stable.verdict).toBe("stable");
    expect(stable.regressed).toBe(false);
    expect(stable.deltas.pssKb).toBe(0);

    const regressed = comparePerfRuns(baseline, {
      gfxinfo: candidateGfx,
      meminfo: mem("150,000"),
    });
    expect(regressed.verdict).toBe("regressed");
    expect(regressed.regressed).toBe(true);
    expect(regressed.deltas).toMatchObject({
      jankPercent: 3,
      p90Ms: 1,
      p95Ms: 6,
      p99Ms: 6,
      pssKb: 30000,
    });
    expect(regressed.reasons.join(" ")).toMatch(/Jank regressed/);
    expect(regressed.reasons.join(" ")).toMatch(/P95 frame time regressed/);
    expect(regressed.reasons.join(" ")).toMatch(/PSS regressed/);

    const improved = comparePerfRuns(baseline, {
      gfxinfo: baselineGfx
        .replace("Janky frames: 50 (5.00%)", "Janky frames: 20 (2.00%)")
        .replace("95th percentile: 12ms", "95th percentile: 8ms"),
      meminfo: mem("100,000"),
    });
    expect(improved.verdict).toBe("improved");
    expect(improved.improved).toBe(true);
    expect(improved.regressed).toBe(false);

    const customThreshold = comparePerfRuns(
      baseline,
      { gfxinfo: candidateGfx, meminfo: mem("120,000") },
      {
        jankPercentDelta: 5,
        p90MsDelta: 5,
        p95MsDelta: 6,
        p99MsDelta: 10,
        pssKbDelta: 50_000,
      },
    );
    expect(customThreshold.verdict).toBe("stable");
    expect(comparePerfRuns({}, {}).verdict).toBe("inconclusive");
    expect(formatPerfComparison(regressed)).toMatch(/Performance verdict: regressed/);
  });

  test("builds safe capture commands and rejects invalid packages", () => {
    expect(buildGfxInfoCommand("emulator-5554", "com.example.app")).toBe(
      `adb -s 'emulator-5554' shell ${shellQuote("dumpsys gfxinfo com.example.app")}`,
    );
    expect(buildMemInfoCommand("emulator-5554", "com.example.app")).toBe(
      `adb -s 'emulator-5554' shell ${shellQuote("dumpsys meminfo com.example.app")}`,
    );
    expect(() => buildGfxInfoCommand("emulator-5554", "com.example;id")).toThrow();
    expect(() => buildMemInfoCommand("emulator;id", "com.example.app")).toThrow();
  });
});

describe("#25 intentTester", () => {
  test("builds a fully shell-escaped am start command with typed extras", () => {
    const remote = [
      "am start -W",
      "-a 'android.intent.action.VIEW'",
      "-d 'https://example.test/item/7?ref=a%20b'",
      "-n 'com.example/.MainActivity'",
      "-c 'android.intent.category.BROWSABLE'",
      "-f 0x10000000",
      "--es 'com.example.EXTRA_TEXT' 'hello world'",
      "--ei 'count' 3",
      "--ez 'enabled' true",
    ].join(" ");
    expect(
      buildAmStartCommand({
        serial: "emulator-5554",
        action: "android.intent.action.VIEW",
        data: "https://example.test/item/7?ref=a%20b",
        component: "com.example/.MainActivity",
        categories: ["android.intent.category.BROWSABLE"],
        flags: 0x10000000,
        wait: true,
        extras: { "com.example.EXTRA_TEXT": "hello world", count: 3, enabled: true },
      }),
    ).toBe(`adb -s 'emulator-5554' shell ${shellQuote(remote)}`);
    expect(buildIntentCommand({ action: "com.example.OPEN" })).toBe(
      `adb shell ${shellQuote("am start -a 'com.example.OPEN'")}`,
    );
  });

  test("builds broadcast commands, typed extra arrays, string flags, and quotes values", () => {
    const broadcast = buildAmBroadcastCommand({
      action: "com.example.PING",
      flags: "0x10",
      extras: [
        { type: "string", key: "payload", value: "a'b; touch /tmp/x" },
        { type: "int", key: "attempt", value: -2 },
        { type: "bool", key: "retry", value: false },
      ],
    });
    const remote = [
      "am broadcast",
      "-a 'com.example.PING'",
      "-f 0x10",
      "--es 'payload' 'a'\"'\"'b; touch /tmp/x'",
      "--ei 'attempt' -2",
      "--ez 'retry' false",
    ].join(" ");
    expect(broadcast).toBe(`adb shell ${shellQuote(remote)}`);
    expect(broadcast).toContain("shell ");

    const componentOnly = buildAmStartCommand({
      component: "com.example/com.example.MainActivity",
      extras: { flag: true },
    });
    expect(componentOnly).toContain("com.example/com.example.MainActivity");
    expect(componentOnly).toContain("--ez");
  });

  test("rejects shell injection, malformed intents, and invalid extras", () => {
    expect(() => buildAmStartCommand({})).toThrow(/action or component/);
    expect(() => buildAmStartCommand({ action: "com.example.OPEN; rm -rf /" })).toThrow();
    expect(() => buildAmStartCommand({ component: "com.example/.MainActivity;id" })).toThrow();
    expect(() => buildAmStartCommand({ component: "com.example" })).toThrow(/package\/activity/);
    expect(() => buildAmStartCommand({ action: "com.example.OPEN", data: "not a uri" })).toThrow();
    expect(() =>
      buildAmStartCommand({ action: "com.example.OPEN", data: "content://com.example.provider/1" }),
    ).not.toThrow();
    expect(() =>
      buildAmStartCommand({ action: "com.example.OPEN", data: "relative/path" }),
    ).toThrow();
    expect(() =>
      buildAmStartCommand({ action: "com.example.OPEN", categories: ["bad category"] }),
    ).toThrow();
    expect(() =>
      buildAmStartCommand({ action: "com.example.OPEN", flags: "0x100000000" }),
    ).toThrow();
    expect(() =>
      buildAmStartCommand({ action: "com.example.OPEN", extras: { "--es": "x" } }),
    ).toThrow();
    expect(() =>
      buildAmStartCommand({ action: "com.example.OPEN", extras: { count: 1.5 } }),
    ).toThrow();
    expect(() =>
      buildAmStartCommand({
        action: "com.example.OPEN",
        extras: [{ type: "string", key: "k", value: "line\nbreak" }],
      }),
    ).toThrow();
    expect(() =>
      buildAmStartCommand({
        action: "com.example.OPEN",
        extras: [
          { type: "int", key: "dup", value: 1 },
          { type: "int", key: "dup", value: 2 },
        ],
      }),
    ).toThrow(/Duplicate/);
    expect(() => buildAmBroadcastCommand({ action: "com.example.PING", wait: true })).toThrow();
    expect(() => buildIntentCommand({ mode: "service" as never, action: "x" })).toThrow();
  });
});

describe("#37 AbCompareModal", () => {
  const sideA: AbCompareSide = {
    model: "alpha-1",
    response: "Alpha answer",
    latencyMs: 320,
    promptTokens: 120,
    completionTokens: 80,
  };
  const sideB: AbCompareSide = {
    model: "beta-2",
    response: "Beta answer",
    latencyMs: 1450,
    totalTokens: 512,
  };

  test("formats metadata and merge drafts", () => {
    expect(formatCompareMetadata(sideA)).toBe("320 ms · 200 tokens (120 in / 80 out)");
    expect(formatCompareMetadata(sideB)).toBe("1.45 s · 512 tokens");
    expect(formatCompareMetadata({ model: "bare", response: "x" })).toBe("No metadata");
    expect(mergeResponses(sideA, sideB)).toBe(
      "### alpha-1\n\nAlpha answer\n\n### beta-2\n\nBeta answer\n",
    );
    expect(SidecarAbCompareModal).toBe(AbCompareModal);
    expect(root.querySelector('[role="dialog"]')).toBeNull();
  });

  test("renders both panes with metadata and Pick A / Pick B / Merge / Close callbacks", () => {
    const onPick = vi.fn();
    const onMerge = vi.fn();
    const onClose = vi.fn();
    act(() =>
      render(
        h(AbCompareModal, {
          prompt: "Explain the tradeoff",
          a: sideA,
          b: sideB,
          onPick,
          onMerge,
          onClose,
        }),
        root,
      ),
    );
    expect(root.querySelector('[role="dialog"]')?.getAttribute("aria-modal")).toBe("true");
    expect(root.textContent).toContain("Explain the tradeoff");
    expect(root.querySelector('[data-side="a"]')?.textContent).toContain("Alpha answer");
    expect(root.querySelector('[data-side="b"]')?.textContent).toContain("Beta answer");
    expect(root.querySelector('[data-testid="ab-meta-a"]')?.textContent).toBe(
      "320 ms · 200 tokens (120 in / 80 out)",
    );
    expect(root.querySelector('[data-testid="ab-meta-b"]')?.textContent).toBe(
      "1.45 s · 512 tokens",
    );

    act(() => buttonByText(root, "Pick A").click());
    expect(onPick).toHaveBeenLastCalledWith("a", sideA);
    act(() => buttonByText(root, "Pick B").click());
    expect(onPick).toHaveBeenLastCalledWith("b", sideB);
    act(() => buttonByText(root, "Close").click());
    expect(onClose).toHaveBeenCalledTimes(1);

    act(() => buttonByText(root, "Merge").click());
    const editor = root.querySelector<HTMLTextAreaElement>(".ab-compare-merge-text");
    expect(editor).toBeTruthy();
    expect(editor?.value).toBe(mergeResponses(sideA, sideB));
    act(() => {
      if (editor) typeInto(editor, "Merged final answer");
    });
    act(() => buttonByText(root, "Use merged").click());
    expect(onMerge).toHaveBeenCalledWith("Merged final answer", { a: sideA, b: sideB });
    act(() => buttonByText(root, "Cancel merge").click());
    expect(root.querySelector(".ab-compare-merge-text")).toBeNull();
  });

  test("shows errors and disables picking/merge for failed sides", () => {
    const onPick = vi.fn();
    act(() =>
      render(
        h(AbCompareModal, {
          a: { model: "alpha-1", response: "", error: "timeout" },
          b: sideB,
          onPick,
        }),
        root,
      ),
    );
    expect(root.querySelector('[data-side="a"] [role="alert"]')?.textContent).toBe("timeout");
    const pickA = root.querySelector<HTMLButtonElement>('[data-pick="a"]');
    const pickB = root.querySelector<HTMLButtonElement>('[data-pick="b"]');
    expect(pickA?.disabled).toBe(true);
    expect(pickB?.disabled).toBe(false);
    expect(buttonByText(root, "Merge").disabled).toBe(true);
  });
});

describe("#38 offlineGguf", () => {
  const endpoint = buildOfflineGgufEndpoint({
    optIn: true,
    scope: "loopback",
    host: "localhost",
    port: 9090,
    model: "qwen2.5-coder-7b-instruct",
    timeoutMs: 2500,
  });

  test("requires explicit opt-in and loopback/LAN scope with no bundled weights", () => {
    expect(OFFLINE_GGUF_BUNDLED_WEIGHTS).toBe(0);
    expect(OFFLINE_GGUF_POLICY).toMatchObject({
      bundlesWeights: false,
      downloadsWeights: false,
      requiresExplicitOptIn: true,
    });
    expect(() => buildOfflineGgufEndpoint({ optIn: false, scope: "loopback" })).toThrow(/opt-in/);
    expect(() => buildOfflineGgufEndpoint({ optIn: true })).toThrow(/scope/);
    expect(() => buildOfflineGgufEndpoint({ optIn: true, scope: "lan" })).toThrow(
      /explicit private host/,
    );
    expect(() =>
      buildOfflineGgufEndpoint({ optIn: true, scope: "loopback", host: "192.168.1.5" }),
    ).toThrow();
    expect(() =>
      buildOfflineGgufEndpoint({ optIn: true, scope: "lan", host: "127.0.0.1" }),
    ).toThrow();
    expect(() =>
      buildOfflineGgufEndpoint({ optIn: true, scope: "lan", host: "8.8.8.8" }),
    ).toThrow();
    expect(() =>
      buildOfflineGgufEndpoint({ optIn: true, scope: "loopback", host: "0.0.0.0" }),
    ).toThrow();
    expect(() => buildOfflineGgufEndpoint({ optIn: true, scope: "loopback", port: 0 })).toThrow();
    expect(() =>
      buildOfflineGgufEndpoint({ optIn: true, scope: "loopback", model: "../weights" }),
    ).toThrow();
    expect(() =>
      buildOfflineGgufEndpoint({ optIn: true, scope: "loopback", timeoutMs: 10 }),
    ).toThrow();
  });

  test("builds presets, LAN endpoints, and health check config", () => {
    expect(endpoint).toMatchObject({
      id: "offline-gguf",
      scope: "loopback",
      host: "127.0.0.1",
      port: 9090,
      baseUrl: "http://127.0.0.1:9090/v1",
      modelsUrl: "http://127.0.0.1:9090/v1/models",
      model: "qwen2.5-coder-7b-instruct",
      timeoutMs: 2500,
    });
    const preset = buildOfflineGgufEndpoint({ optIn: true, preset: "llama-cpp-loopback" });
    expect(preset).toMatchObject({ scope: "loopback", host: "127.0.0.1", port: 8080 });
    const lan = buildOfflineGgufEndpoint({
      optIn: true,
      preset: "llama-cpp-lan",
      host: "192.168.1.50",
    });
    expect(lan).toMatchObject({ scope: "lan", host: "192.168.1.50", port: 8080 });
    expect(() =>
      buildOfflineGgufEndpoint({
        optIn: true,
        preset: "llama-cpp-lan",
        scope: "loopback",
        host: "192.168.1.50",
      }),
    ).toThrow(/scope/);
    const config = buildOfflineGgufHealthConfig(endpoint);
    expect(config.request).toEqual({
      method: "GET",
      url: "http://127.0.0.1:9090/v1/models",
      timeoutMs: 2500,
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
    });
  });

  test("probes /v1/models with a bounded no-credential fetch", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            object: "list",
            data: [{ id: "qwen2.5-coder-7b-instruct" }, { id: "other.gguf" }, { id: "bad id" }],
          }),
          { status: 200 },
        ),
    );
    const health = await checkOfflineGgufHealth(endpoint, { fetchImpl });
    expect(health).toEqual({
      ok: true,
      url: endpoint.modelsUrl,
      status: 200,
      models: ["qwen2.5-coder-7b-instruct", "other.gguf"],
      selectedModel: "qwen2.5-coder-7b-instruct",
    });
    expect(fetchImpl).toHaveBeenCalledWith(
      endpoint.modelsUrl,
      expect.objectContaining({
        method: "GET",
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
      }),
    );

    const failed = await checkOfflineGgufHealth(endpoint, {
      fetchImpl: vi.fn(async () => new Response("nope", { status: 503 })),
    });
    expect(failed).toMatchObject({ ok: false, status: 503, models: [] });
    expect(failed.error).toContain("HTTP 503");

    const invalidJson = await checkOfflineGgufHealth(endpoint, {
      fetchImpl: vi.fn(async () => new Response("not json", { status: 200 })),
    });
    expect(invalidJson).toMatchObject({ ok: false, models: [] });
    expect(invalidJson.error).toContain("invalid JSON");

    const invalidList = await checkOfflineGgufHealth(endpoint, {
      fetchImpl: vi.fn(async () => new Response(JSON.stringify({ data: "nope" }), { status: 200 })),
    });
    expect(invalidList.ok).toBe(false);

    const aborted = new AbortController();
    aborted.abort();
    const abortedHealth = await checkOfflineGgufHealth(endpoint, {
      fetchImpl,
      signal: aborted.signal,
    });
    expect(abortedHealth.ok).toBe(false);
    expect(abortedHealth.error).toContain("aborted");
  });
});

describe("#46 localScheduler", () => {
  test("parses simple cron fields, schedules, and rejects unsupported syntax", () => {
    const cron = parseCronExpression("*/15 0,12 1,15 * 1,3,5");
    expect([...cron.minute.values].sort((a, b) => a - b)).toEqual([0, 15, 30, 45]);
    expect([...cron.hour.values].sort((a, b) => a - b)).toEqual([0, 12]);
    expect([...cron.dayOfMonth.values].sort((a, b) => a - b)).toEqual([1, 15]);
    expect(cron.month.values.size).toBe(12);
    expect([...cron.dayOfWeek.values].sort((a, b) => a - b)).toEqual([1, 3, 5]);
    expect(cronMatches(cron, new Date(2025, 0, 1, 12, 15))).toBe(true);
    expect(cronMatches(cron, new Date(2025, 0, 2, 12, 15))).toBe(false);
    const sunday = parseCronExpression("0 0 * * 7");
    expect([...sunday.dayOfWeek.values]).toEqual([0]);
    expect(cronMatches(sunday, new Date(2025, 0, 5, 0, 0))).toBe(true);

    for (const bad of [
      "",
      "*/0 * * * *",
      "60 * * * *",
      "* * * *",
      "1-5 * * * *",
      "* * * * * *",
      "* * 0 * *",
      "*/60 * * * *",
    ]) {
      expect(() => parseCronExpression(bad)).toThrow();
    }

    expect(parseSchedule("30s")).toEqual({ kind: "interval", everyMs: 30_000 });
    expect(parseSchedule("5m")).toEqual({ kind: "interval", everyMs: 300_000 });
    expect(parseSchedule("1h")).toEqual({ kind: "interval", everyMs: 3_600_000 });
    expect(parseSchedule(1500)).toEqual({ kind: "interval", everyMs: 1500 });
    expect(parseSchedule({ intervalMs: 2000 })).toEqual({ kind: "interval", everyMs: 2000 });
    expect(parseSchedule({ cron: "0,30 * * * *" })).toMatchObject({
      kind: "cron",
      expression: "0,30 * * * *",
    });
    expect(() => parseSchedule("500ms")).toThrow();
    expect(() => parseSchedule("30")).toThrow();
    expect(() => parseSchedule("")).toThrow();
    expect(() => parseSchedule("bad")).toThrow();
  });

  test("computes the next minute boundary for cron schedules", () => {
    const every10 = parseCronExpression("*/10 * * * *");
    const base = new Date(2025, 0, 1, 12, 7, 30).getTime();
    expect(nextCronTime(every10, base)).toBe(new Date(2025, 0, 1, 12, 10, 0).getTime());
    expect(nextCronTime(every10, new Date(2025, 0, 1, 12, 10, 0).getTime())).toBe(
      new Date(2025, 0, 1, 12, 20, 0).getTime(),
    );
  });

  test("ticks interval/cron tasks, records history, catches up once, and never spawns daemons", async () => {
    expect(SCHEDULER_LIFECYCLE).toBe("active-session");
    expect(SCHEDULER_SPAWNS_DAEMONS).toBe(false);
    const start = new Date(2025, 0, 1, 12, 0, 0, 0).getTime();
    let clock = start;
    const scheduler = new LocalScheduler({ now: () => clock, historyLimit: 5 });
    const intervalRuns: number[] = [];
    const cronRuns: number[] = [];
    const intervalTask = scheduler.addTask({
      id: "heartbeat",
      label: "Heartbeat",
      schedule: "30s",
      handler: ({ tickAt, scheduledFor, runCount }) => {
        intervalRuns.push(tickAt);
        expect(scheduledFor).toBeLessThanOrEqual(tickAt);
        expect(runCount).toBe(intervalRuns.length);
      },
    });
    expect(intervalTask).toMatchObject({
      id: "heartbeat",
      kind: "interval",
      nextRunAt: start + 30_000,
      runCount: 0,
      paused: false,
    });
    const cronTask = scheduler.addTask({
      id: "cron",
      schedule: "*/5 * * * *",
      handler: () => {
        cronRuns.push(clock);
      },
    });
    expect(cronTask.kind).toBe("cron");
    expect(cronTask.nextRunAt).toBe(new Date(2025, 0, 1, 12, 5, 0, 0).getTime());
    expect(scheduler.size).toBe(2);

    expect(await scheduler.tick(start)).toEqual([]);
    clock = start + 30_000;
    let runs = await scheduler.tick(clock);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      taskId: "heartbeat",
      label: "Heartbeat",
      scheduledFor: start + 30_000,
      ranAt: start + 30_000,
      status: "ok",
    });
    expect(intervalRuns).toEqual([start + 30_000]);
    expect(scheduler.getHistory("heartbeat")).toHaveLength(1);

    clock = new Date(2025, 0, 1, 12, 5, 0, 0).getTime();
    runs = await scheduler.tick(clock);
    expect(runs.map((run) => run.taskId)).toEqual(["heartbeat", "cron"]);
    expect(intervalRuns).toHaveLength(2);
    expect(cronRuns).toEqual([clock]);
    expect(scheduler.listTasks().find((task) => task.id === "heartbeat")?.nextRunAt).toBe(
      clock + 30_000,
    );
    expect(scheduler.getHistory().map((run) => run.taskId)).toEqual([
      "heartbeat",
      "heartbeat",
      "cron",
    ]);

    expect(() => scheduler.addTask({ id: "heartbeat", schedule: "1m" })).toThrow(/already exists/);
    expect(() => scheduler.addTask({ id: "bad", schedule: "nope" })).toThrow();
    expect(() => scheduler.pauseTask("missing")).toThrow(/Unknown/);

    vi.useFakeTimers();
    const timerScheduler = new LocalScheduler({ now: () => start });
    timerScheduler.addTask({ id: "timer-free", schedule: "5m" });
    await timerScheduler.tick(start);
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });

  test("supports pause/resume, global pause, immediate runs, errors, async handlers, and history cap", async () => {
    const start = new Date(2025, 0, 1, 12, 0, 0, 0).getTime();
    let clock = start;
    const scheduler = new LocalScheduler({ now: () => clock, historyLimit: 2 });
    scheduler.addTask({ id: "a", schedule: "30s" });
    clock = start + 30_000;
    expect((await scheduler.tick(clock)).map((run) => run.taskId)).toEqual(["a"]);

    const paused = scheduler.pauseTask("a");
    expect(paused.paused).toBe(true);
    clock += 60_000;
    expect(await scheduler.tick(clock)).toEqual([]);
    const resumed = scheduler.resumeTask("a", clock);
    expect(resumed.paused).toBe(false);
    expect(resumed.nextRunAt).toBe(clock + 30_000);
    expect(await scheduler.tick(clock)).toEqual([]);
    clock += 30_000;
    expect((await scheduler.tick(clock)).map((run) => run.taskId)).toEqual(["a"]);

    scheduler.pauseAll();
    expect(scheduler.paused).toBe(true);
    clock += 60_000;
    expect(await scheduler.tick(clock)).toEqual([]);
    scheduler.resumeAll(clock);
    expect(scheduler.paused).toBe(false);
    expect(await scheduler.tick(clock)).toEqual([]);
    expect(scheduler.getHistory()).toHaveLength(2);
    expect(DEFAULT_HISTORY_LIMIT).toBe(200);

    const order: string[] = [];
    let asyncDone = false;
    const immediate = new LocalScheduler({ now: () => start });
    const immediateTask = immediate.addTask({
      id: "boom",
      schedule: "1m",
      runImmediately: true,
      handler: () => {
        order.push("boom");
        throw new Error("boom\nfailed");
      },
    });
    expect(immediateTask.nextRunAt).toBe(start);
    immediate.addTask({
      id: "after",
      schedule: "1m",
      runImmediately: true,
      handler: async () => {
        await Promise.resolve();
        order.push("after");
        asyncDone = true;
      },
    });
    const immediateRuns = await immediate.tick(start);
    expect(order).toEqual(["boom", "after"]);
    expect(asyncDone).toBe(true);
    expect(immediateRuns).toEqual([
      expect.objectContaining({ taskId: "boom", status: "error", error: "boom failed" }),
      expect.objectContaining({ taskId: "after", status: "ok" }),
    ]);

    const limited = new LocalScheduler({ now: () => start, historyLimit: 1 });
    limited.addTask({ id: "a", schedule: "1s", runImmediately: true });
    await limited.tick(start);
    await limited.tick(start + 1000);
    await limited.tick(start + 2000);
    expect(limited.getHistory()).toHaveLength(1);
    expect(limited.getHistory()[0]?.scheduledFor).toBe(start + 2000);
    expect(limited.removeTask("a")).toBe(true);
    expect(limited.removeTask("a")).toBe(false);
    limited.clearHistory();
    expect(limited.getHistory()).toEqual([]);
  });
});

describe("#48 specToPr", () => {
  const spec = [
    "# Add Task Triage",
    "",
    "Context paragraph.",
    "",
    "## Tasks",
    "- [x] Parse issues",
    "- [ ] Add labels",
    "- [ ] Write docs",
    "",
    "```markdown",
    "- [ ] Ignored code fence task",
    "```",
    "",
    "## Acceptance",
    "1. Build passes",
  ].join("\n");
  const diff = [
    "diff --git a/src/a.ts b/src/a.ts",
    "index 1111111..2222222 100644",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1,2 +1,3 @@",
    " line",
    "-old",
    "+new",
    "+added",
    "diff --git a/src/new.ts b/src/new.ts",
    "new file mode 100644",
    "--- /dev/null",
    "+++ b/src/new.ts",
    "@@ -0,0 +1,2 @@",
    "+export const x = 1;",
    "+export const y = 2;",
    "diff --git a/src/gone.ts b/src/gone.ts",
    "deleted file mode 100644",
    "--- a/src/gone.ts",
    "+++ /dev/null",
    "@@ -1,1 +0,0 @@",
    "-bye",
    "diff --git a/src/old.ts b/src/renamed.ts",
    "similarity index 100%",
    "rename from src/old.ts",
    "rename to src/renamed.ts",
  ].join("\n");

  test("extracts checklist tasks and ignores fenced code examples", () => {
    expect(parseSpecTasks(spec)).toEqual([
      { id: "t1", text: "Parse issues", checked: true, section: "Tasks" },
      { id: "t2", text: "Add labels", checked: false, section: "Tasks" },
      { id: "t3", text: "Write docs", checked: false, section: "Tasks" },
    ]);
    expect(parseSpecTasks("# Plan\n\n- First step\n- Second step")).toEqual([
      { id: "t1", text: "First step", checked: false, section: "Plan" },
      { id: "t2", text: "Second step", checked: false, section: "Plan" },
    ]);
  });

  test("parses unified diffs into file statuses and +/- totals", () => {
    const summary = parseUnifiedDiff(diff);
    expect(summary.files).toEqual([
      { path: "src/a.ts", status: "modified", additions: 2, deletions: 1 },
      { path: "src/new.ts", status: "added", additions: 2, deletions: 0 },
      { path: "src/gone.ts", status: "deleted", additions: 0, deletions: 1 },
      {
        path: "src/renamed.ts",
        status: "renamed",
        previousPath: "src/old.ts",
        additions: 0,
        deletions: 0,
      },
    ]);
    expect(summary.additions).toBe(4);
    expect(summary.deletions).toBe(2);
    expect(parseUnifiedDiff("")).toEqual({ files: [], additions: 0, deletions: 0 });
  });

  test("builds tasks, edit/verify stages, changelog bullets, and diff-grounded PR draft", () => {
    const draft = specToPr({
      spec,
      diff,
      completedTaskIds: ["t3"],
      verification: { passed: true, command: "npm test", summary: "12 passed" },
      testCommand: "npm run typecheck",
    });
    expect(draft.title).toBe("Add Task Triage");
    expect(draft.tasks.map((task) => task.checked)).toEqual([true, false, true]);
    expect(draft.stages).toEqual({
      current: "edit",
      edit: {
        name: "edit",
        status: "active",
        remainingTaskIds: ["t2"],
        completedTaskIds: ["t1", "t3"],
      },
      verify: {
        name: "verify",
        status: "done",
        command: "npm test",
        passed: true,
        summary: "12 passed",
      },
    });
    expect(draft.changelogBullets).toEqual(["- Parse issues", "- Add labels", "- Write docs"]);
    expect(draft.changelog).toBe(draft.changelogBullets.join("\n"));
    expect(draft.pullRequest).toMatchObject({
      title: "Add Task Triage",
      additions: 4,
      deletions: 2,
      testPlan: ["- [x] `npm test` — passed: 12 passed"],
    });
    expect(draft.pullRequest.changedFiles).toHaveLength(4);
    const body = draft.pullRequest.body;
    expect(body).toContain("## Summary");
    expect(body).toContain("Implements: **Add Task Triage**");
    expect(body).toContain("- [x] Parse issues");
    expect(body).toContain("- [ ] Add labels");
    expect(body).toContain("- [x] Write docs");
    expect(body).not.toContain("Ignored code fence task");
    expect(body).toContain("Files changed: 4 (+4 / -2)");
    expect(body).toContain("- `src/new.ts` (added, +2/-0)");
    expect(body).toContain("- `src/renamed.ts` (renamed from `src/old.ts`) (renamed, +0/-0)");
    expect(body).toContain("- [x] `npm test` — passed: 12 passed");
    expect(body).toContain("## Changelog");

    const completed = specToPr({
      spec,
      diff,
      completedTaskIds: ["t2", "t3"],
      verification: { passed: true },
    });
    expect(completed.tasks.every((task) => task.checked)).toBe(true);
    expect(completed.stages.current).toBe("done");
    expect(completed.stages.edit).toMatchObject({
      status: "done",
      remainingTaskIds: [],
      completedTaskIds: ["t1", "t2", "t3"],
    });
    expect(completed.stages.verify).toMatchObject({
      status: "done",
      command: "npm test",
      passed: true,
    });
    expect(completed.pullRequest.body).toContain("- [x] `npm test` — passed");

    const failed = specToPr({
      spec,
      diff,
      completedTaskIds: ["t2", "t3"],
      verification: { passed: false, command: "npm test", summary: "2 failed" },
    });
    expect(failed.stages.current).toBe("verify");
    expect(failed.stages.verify.status).toBe("blocked");
    expect(failed.stages.verify.passed).toBe(false);
    expect(failed.pullRequest.body).toContain("- [ ] `npm test` — failed: 2 failed");

    const pending = specToPr({
      spec: "# Quick\n\n- [x] Done\n- [ ] Todo",
      testCommand: "npm run typecheck",
    });
    expect(pending.stages.current).toBe("edit");
    expect(pending.stages.verify).toEqual({
      name: "verify",
      status: "pending",
      command: "npm run typecheck",
    });
    expect(pending.pullRequest.testPlan).toEqual(["- [ ] `npm run typecheck`"]);
    expect(pending.pullRequest.body).toContain("No diff provided.");
    expect(pending.changelogBullets).toEqual(["- Done", "- Todo"]);
  });

  test("falls back to diff-based changelog and bare spec titles", () => {
    const parsed = parseUnifiedDiff(diff);
    expect(buildChangelogBullets([], parsed)).toEqual([
      "- Update src/a.ts",
      "- Update src/new.ts",
      "- Update src/gone.ts",
      "- Update src/old.ts → src/renamed.ts",
    ]);
    const bare = specToPr({ spec: "Plain issue text with no checklist", diff });
    expect(bare.title).toBe("Plain issue text with no checklist");
    expect(bare.tasks).toEqual([]);
    expect(bare.stages.edit.status).toBe("done");
    expect(bare.stages.current).toBe("verify");
    expect(bare.changelogBullets[0]).toBe("- Update src/a.ts");
    expect(bare.pullRequest.body).toContain("No checklist items found in spec.");
    expect(() => specToPr({ spec: "" })).not.toThrow();
    expect(() => specToPr({ spec: 1 as never })).toThrow();
  });
});

describe("#49 multiRepo", () => {
  const manifest: MultiRepoManifest = {
    version: 1,
    repos: [
      { id: "app", path: "/repos/app", canRead: true, canWrite: true },
      { id: "docs", path: "/repos/docs", canRead: true, canWrite: false },
      { id: "secret", path: "/repos/secret", canRead: false, canWrite: true },
    ],
  };

  test("normalizes roots/relative paths and enforces per-repo permissions + traversal sandbox", () => {
    expect(normalizeRepoRoot("/repos/app/")).toBe("/repos/app");
    expect(normalizeRepoRoot("C:\\repos\\app\\")).toBe("C:/repos/app");
    expect(normalizeRepoRoot("content://com.example.provider/tree/primary%3Arepo/")).toBe(
      "content://com.example.provider/tree/primary%3Arepo",
    );
    expect(normalizeRepoRelativePath("./src//lib/./a.ts")).toBe("src/lib/a.ts");
    expect(normalizeRepoRelativePath("")).toBe("");
    expect(() => normalizeRepoRoot("relative/path")).toThrow(/absolute/);
    expect(() => normalizeRepoRoot("/repos/../etc")).toThrow(/traverse/);
    expect(() => normalizeRepoRelativePath("/etc/passwd")).toThrow(/absolute/);
    expect(() => normalizeRepoRelativePath("C:/Windows")).toThrow(/absolute/);
    expect(() => normalizeRepoRelativePath("a\\b")).toThrow(/forward slashes/);

    expect(assertRepoAccess(manifest, "app", "src/index.ts", "read")).toEqual({
      repoId: "app",
      root: "/repos/app",
      relativePath: "src/index.ts",
      path: "/repos/app/src/index.ts",
      mode: "read",
    });
    expect(assertRepoAccess(manifest, "app", "src/index.ts", "write").path).toBe(
      "/repos/app/src/index.ts",
    );
    expect(assertRepoAccess(manifest, "app", "", "read").path).toBe("/repos/app");
    expect(assertRepoAccess(manifest, "secret", "out.txt", "write").path).toBe(
      "/repos/secret/out.txt",
    );

    expect(() => assertRepoAccess(manifest, "docs", "README.md", "write")).toThrow(/write access/i);
    expect(() => assertRepoAccess(manifest, "secret", "in.txt", "read")).toThrow(/read access/i);
    expect(() => assertRepoAccess(manifest, "missing", "a.ts", "read")).toThrow(/Unknown/);
    expect(() => assertRepoAccess(manifest, "app", "a.ts", "delete" as never)).toThrow(/mode/);
    for (const traversal of [
      "../secret.txt",
      "a/../../b",
      "/etc/passwd",
      "a\\b",
      "%2e%2e/secret",
      "sub/%2e%2e/%2e%2e/etc",
      "https://evil.test/x",
    ]) {
      expect(() => assertRepoAccess(manifest, "app", traversal, "read")).toThrow();
    }
  });

  test("manages manifest CRUD, validation, and roundtrips", () => {
    const workspace = new MultiRepoWorkspace(manifest);
    expect(workspace.size).toBe(3);
    expect(workspace.listRepos()).toHaveLength(3);
    expect(workspace.getRepo("app")).toEqual(manifest.repos[0]);
    expect(workspace.assertRepoAccess("app", "src/a.ts", "write").path).toBe("/repos/app/src/a.ts");

    expect(() =>
      workspace.addRepo({ id: "app", path: "/repos/other", canRead: true, canWrite: true }),
    ).toThrow(/Duplicate repository id/);
    expect(() =>
      workspace.addRepo({ id: "other", path: "/repos/app", canRead: true, canWrite: true }),
    ).toThrow(/Duplicate repository path/);
    expect(() =>
      workspace.addRepo({
        id: "bad",
        path: "/repos/bad",
        canRead: "yes" as never,
        canWrite: true,
      }),
    ).toThrow(/boolean/);
    expect(() =>
      workspace.addRepo({ id: "rel", path: "relative", canRead: true, canWrite: true }),
    ).toThrow(/absolute/);

    const added = workspace.addRepo({
      id: "api",
      path: "/repos/api",
      canRead: true,
      canWrite: false,
    });
    expect(added).toEqual({ id: "api", path: "/repos/api", canRead: true, canWrite: false });
    expect(workspace.updatePermissions("api", { canWrite: true })).toMatchObject({
      id: "api",
      canWrite: true,
    });
    expect(workspace.assertRepoAccess("api", "server.ts", "write").path).toBe(
      "/repos/api/server.ts",
    );
    expect(() => workspace.updatePermissions("api", { canRead: "nope" as never })).toThrow();
    expect(() => workspace.updatePermissions("missing", { canRead: true })).toThrow(/Unknown/);

    const json = workspace.toJSON();
    expect(json.version).toBe(1);
    const parsed = parseMultiRepoManifest(JSON.parse(JSON.stringify(json)));
    expect(parsed).toEqual(json);
    expect(new MultiRepoWorkspace(parsed).listRepos()).toEqual(json.repos);
    expect(workspace.removeRepo("api")).toBe(true);
    expect(workspace.removeRepo("api")).toBe(false);
    expect(workspace.getRepo("api")).toBeUndefined();
    expect(() => parseMultiRepoManifest({ version: 2, repos: [] })).toThrow(/version/);
    expect(() => parseMultiRepoManifest({ repos: "nope" })).toThrow(/repos/);
    expect(() =>
      parseMultiRepoManifest({
        version: 1,
        repos: [
          { id: "a", path: "/a", canRead: true, canWrite: true },
          { id: "a", path: "/b", canRead: true, canWrite: true },
        ],
      }),
    ).toThrow(/Duplicate repository id/);
  });
});

describe("#50 goalRunner", () => {
  test("completes after bounded iterations with milestone checkpoints and verification gate", async () => {
    const checkpoints: unknown[] = [];
    let steps = 0;
    const result = await runGoal(
      { goal: "Fix tests", maxIterations: 4, maxMutations: 10, checkpointEvery: 1 },
      {
        step: () => {
          steps += 1;
          return { done: steps === 2, mutations: 1, summary: `iter ${steps}` };
        },
        checkpoint: (context) => {
          checkpoints.push(context);
        },
        verify: () => ({ passed: true }),
      },
    );
    expect(result.outcome).toBe("completed");
    expect(result.iterations).toBe(2);
    expect(result.mutations).toBe(2);
    expect(result.checkpoints).toBe(2);
    expect(result.rollbacks).toBe(0);
    expect(result.records).toHaveLength(2);
    expect(result.records[0]).toMatchObject({
      iteration: 1,
      mutations: 1,
      checkpointed: true,
      rolledBack: false,
      summary: "iter 1",
      verification: { passed: true },
    });
    expect(checkpoints).toEqual([
      { goal: "Fix tests", iteration: 1, label: "goal iteration 1", totalMutations: 1 },
      { goal: "Fix tests", iteration: 2, label: "goal iteration 2", totalMutations: 2 },
    ]);
    const classResult = await new GoalRunner(
      { goal: "Class run", maxIterations: 2 },
      { step: () => ({ done: true }) },
    ).run();
    expect(classResult.outcome).toBe("completed");
    expect(classResult.checkpoints).toBe(0);
  });

  test("enforces maxIterations and maxMutations with rollback on budget breach", async () => {
    const maxIterations = await runGoal(
      { goal: "Loop", maxIterations: 2, maxMutations: 10 },
      { step: () => ({ done: false, mutations: 0 }), verify: () => true },
    );
    expect(maxIterations.outcome).toBe("max-iterations");
    expect(maxIterations.iterations).toBe(2);
    expect(maxIterations.records.every((record) => record.verification?.passed === true)).toBe(
      true,
    );

    const rollbackReasons: GoalRollbackContext[] = [];
    const maxMutations = await runGoal(
      { goal: "Edit many", maxIterations: 5, maxMutations: 3 },
      {
        step: () => ({ done: false, mutations: 2 }),
        checkpoint: () => {},
        rollback: (context) => {
          rollbackReasons.push(context);
        },
      },
    );
    expect(maxMutations.outcome).toBe("max-mutations");
    expect(maxMutations.iterations).toBe(2);
    expect(maxMutations.mutations).toBe(4);
    expect(maxMutations.checkpoints).toBe(1);
    expect(maxMutations.rollbacks).toBe(1);
    expect(rollbackReasons).toEqual([
      { goal: "Edit many", iteration: 2, reason: "max-mutations", checkpointIteration: 1 },
    ]);
    expect(maxMutations.records[1]?.rolledBack).toBe(true);

    let calls = 0;
    const precheck = await runGoal(
      { goal: "Budget spent", maxIterations: 5, maxMutations: 2 },
      {
        step: () => {
          calls += 1;
          return { done: false, mutations: 2 };
        },
        checkpoint: () => {},
        rollback: () => {},
      },
    );
    expect(precheck.outcome).toBe("max-mutations");
    expect(precheck.iterations).toBe(1);
    expect(calls).toBe(1);
    expect(precheck.rollbacks).toBe(1);
  });

  test("aborts on regression and repeated failures, rolling back the last checkpoint", async () => {
    const regressionRollback: GoalRollbackContext[] = [];
    const regression = await runGoal(
      { goal: "Regression", maxIterations: 3, maxMutations: 5 },
      {
        step: () => ({ done: false, mutations: 1 }),
        checkpoint: () => {},
        verify: () => ({ passed: false, regression: true, summary: "P95 regressed" }),
        rollback: (context) => {
          regressionRollback.push(context);
        },
      },
    );
    expect(regression.outcome).toBe("regression");
    expect(regression.iterations).toBe(1);
    expect(regression.checkpoints).toBe(1);
    expect(regression.rollbacks).toBe(1);
    expect(regressionRollback).toEqual([
      { goal: "Regression", iteration: 1, reason: "regression", checkpointIteration: 1 },
    ]);
    expect(regression.records[0]?.verification?.regression).toBe(true);

    const repeated = await runGoal(
      { goal: "Repeated", maxIterations: 5, maxMutations: 5, maxRepeatedFailures: 2 },
      {
        step: () => ({ done: false, mutations: 0 }),
        checkpoint: () => {},
        verify: () => ({ passed: false, failedTests: ["test A"] }),
        rollback: () => {},
      },
    );
    expect(repeated.outcome).toBe("repeated-failure");
    expect(repeated.iterations).toBe(2);
    expect(repeated.checkpoints).toBe(2);
    expect(repeated.rollbacks).toBe(1);
    expect(repeated.records[1]?.rolledBack).toBe(true);

    let verifyCalls = 0;
    const recovered = await runGoal(
      { goal: "Recover", maxIterations: 4, maxMutations: 5, maxRepeatedFailures: 2 },
      {
        step: () => ({ done: verifyCalls >= 2, mutations: 0 }),
        checkpoint: () => {},
        verify: () => {
          verifyCalls += 1;
          if (verifyCalls === 1) return { passed: false, failedTests: ["a"] };
          if (verifyCalls === 2) return { passed: false, failedTests: ["b"] };
          return { passed: true };
        },
        rollback: () => {},
      },
    );
    expect(recovered.outcome).toBe("completed");
    expect(recovered.iterations).toBe(3);
    expect(recovered.rollbacks).toBe(0);
  });

  test("handles step errors, aborts, checkpoint failures, invalid limits, and invalid results", async () => {
    let attempts = 0;
    const transient = await runGoal(
      { goal: "Transient", maxIterations: 4, maxMutations: 5, maxRepeatedFailures: 2 },
      {
        step: () => {
          attempts += 1;
          if (attempts === 1) throw new Error("transient");
          return { done: true, mutations: 1 };
        },
        verify: () => true,
        checkpoint: () => {},
        rollback: () => {},
      },
    );
    expect(transient.outcome).toBe("completed");
    expect(transient.iterations).toBe(2);
    expect(transient.records[0]?.error).toBe("transient");
    expect(transient.records[1]?.checkpointed).toBe(true);

    const repeatedStepError = await runGoal(
      { goal: "Broken", maxIterations: 5, maxMutations: 5, maxRepeatedFailures: 2 },
      {
        step: () => {
          throw new Error("broken");
        },
        checkpoint: () => {},
        rollback: () => {},
      },
    );
    expect(repeatedStepError.outcome).toBe("repeated-failure");
    expect(repeatedStepError.iterations).toBe(2);
    expect(repeatedStepError.rollbacks).toBe(1);

    const abortedBefore = new AbortController();
    abortedBefore.abort();
    const beforeResult = await runGoal(
      { goal: "Abort", maxIterations: 3 },
      {
        step: () => {
          throw new Error("should not run");
        },
      },
      abortedBefore.signal,
    );
    expect(beforeResult.outcome).toBe("aborted");
    expect(beforeResult.iterations).toBe(0);
    expect(beforeResult.rollbacks).toBe(0);

    const abortController = new AbortController();
    const midRollback: GoalRollbackContext[] = [];
    const midResult = await runGoal(
      { goal: "Abort mid", maxIterations: 3, maxMutations: 5 },
      {
        step: () => ({ done: false, mutations: 1 }),
        checkpoint: () => {},
        verify: () => {
          abortController.abort();
          return true;
        },
        rollback: (context) => {
          midRollback.push(context);
        },
      },
      abortController.signal,
    );
    expect(midResult.outcome).toBe("aborted");
    expect(midResult.iterations).toBe(1);
    expect(midResult.rollbacks).toBe(1);
    expect(midRollback).toEqual([
      { goal: "Abort mid", iteration: 1, reason: "aborted", checkpointIteration: 1 },
    ]);

    const checkpointFailure = await runGoal(
      { goal: "Check fail", maxIterations: 2 },
      {
        step: () => ({ done: true }),
        checkpoint: () => {
          throw new Error("disk full");
        },
      },
    );
    expect(checkpointFailure.outcome).toBe("error");
    expect(checkpointFailure.iterations).toBe(1);
    expect(checkpointFailure.error).toContain("Shadow Git checkpoint failed: disk full");

    const invalidStep = await runGoal(
      { goal: "Invalid", maxIterations: 2 },
      { step: () => ({ done: "yes" }) as never },
    );
    expect(invalidStep.outcome).toBe("error");
    expect(invalidStep.error).toContain("boolean done");

    await expect(runGoal({ goal: "" }, { step: () => ({ done: true }) })).rejects.toThrow(
      /Goal description/,
    );
    await expect(
      runGoal({ goal: "x", maxIterations: 0 }, { step: () => ({ done: true }) }),
    ).rejects.toThrow(/maxIterations/);
    await expect(runGoal({ goal: "x" }, { step: "nope" as never })).rejects.toThrow(/step hook/);
  });
});

describe("#61 hybridSearch", () => {
  const docs = [
    {
      id: "auth",
      title: "Auth handler",
      text: "parse user profile from token",
      symbols: ["parseUserProfile"],
    },
    {
      id: "render",
      title: "Profile renderer",
      text: "render profile view and user avatar",
      symbols: ["renderProfileView"],
    },
    {
      id: "db",
      title: "Database pool",
      text: "database connection pool",
      symbols: ["createPool"],
    },
  ];

  test("tokenizes identifiers and ranks BM25 results with symbol boosts offline", () => {
    expect(tokenizeSearchText("parseUserProfile")).toEqual(["parse", "user", "profile"]);
    expect(tokenizeSearchText("HTTPServer")).toEqual(["http", "server"]);
    expect(tokenizeSearchText("snake_case-name")).toEqual(["snake", "case", "name"]);
    expect(tokenizeSearchText("")).toEqual([]);

    const index = new HybridSearchIndex(docs);
    expect(index.size).toBe(3);
    expect(index.search("")).toEqual([]);
    const results = index.search("parse user profile");
    expect(results[0]?.id).toBe("auth");
    expect(results.some((result) => result.id === "db")).toBe(false);
    expect(results[0]?.bm25).toBeGreaterThan(0);
    expect(results[0]?.symbolBoost).toBeGreaterThan(0);
    expect(results[0]?.score).toBeCloseTo(results[0]!.lexicalScore, 10);
    expect(results.every((result) => result.score > 0)).toBe(true);
    expect(index.search("profile", { limit: 1 })).toHaveLength(1);
    expect(index.search("profile", { minScore: 1e9 })).toEqual([]);
    expect(() => index.search("profile", { limit: 0 })).toThrow();
    expect(() => index.search("profile", { k1: 0 })).toThrow();

    const symbolDocs = [
      { id: "plain", text: "deploy release pipeline", symbols: [] },
      { id: "symbol", text: "deploy release pipeline", symbols: ["deployRelease"] },
    ];
    const symbolResults = hybridSearch(symbolDocs, "deployRelease");
    expect(symbolResults.map((result) => result.id)).toEqual(["symbol", "plain"]);
    expect(symbolResults[0]!.symbolBoost).toBeGreaterThan(symbolResults[1]!.symbolBoost);
    expect(symbolResults[0]!.bm25).toBeCloseTo(symbolResults[1]!.bm25, 10);

    expect(() => new HybridSearchIndex([{ id: "", text: "x" }])).toThrow();
    expect(
      () =>
        new HybridSearchIndex([
          { id: "dup", text: "x" },
          { id: "dup", text: "y" },
        ]),
    ).toThrow(/Duplicate/);
    expect(() => new HybridSearchIndex([{ id: "a", text: 1 as never }])).toThrow();
    expect(() => new HybridSearchIndex([{ id: "a", text: "x", symbols: [1] as never }])).toThrow();
  });

  test("computes cosine similarity and blends optional BYOK vectors without external calls", async () => {
    expect(cosineSimilarity([1, 0], [1, 0])).toBe(1);
    expect(cosineSimilarity([1, 0], [0, 1])).toBe(0);
    expect(cosineSimilarity([1, 2], [1, 2])).toBeCloseTo(1, 10);
    expect(cosineSimilarity([1, 0], [1])).toBe(0);
    expect(cosineSimilarity([0, 0], [1, 0])).toBe(0);

    const fetchSpy = vi.fn(() => {
      throw new Error("network disabled");
    });
    vi.stubGlobal("fetch", fetchSpy);
    expect(HYBRID_SEARCH_OFFLINE).toBe(true);
    expect(hybridSearch(docs, "profile").length).toBeGreaterThan(0);
    expect(fetchSpy).not.toHaveBeenCalled();

    const vectorDocs = [
      { id: "alpha", text: "alpha guide", symbols: [] },
      { id: "beta", text: "beta guide", symbols: [] },
    ];
    const blended = await hybridSearchWithVectors(vectorDocs, "unrelated", {
      queryVector: [1, 0],
      documentVectors: { alpha: [1, 0], beta: [0, 1] },
      vectorWeight: 0.4,
    });
    expect(blended).toHaveLength(1);
    expect(blended[0]).toMatchObject({
      id: "alpha",
      lexicalScore: 0,
      bm25: 0,
      vectorScore: 1,
    });
    expect(blended[0]!.score).toBeCloseTo(0.4, 10);

    const embed = vi.fn(async (texts: readonly string[]) =>
      texts.map((text): readonly number[] => (text.includes("alpha") ? [1, 0] : [0, 1])),
    );
    const index = new HybridSearchIndex(vectorDocs);
    const first = await index.searchWithVectors("semantic query", {
      embed,
      vectorWeight: 0.5,
    });
    expect(first.map((result) => result.id)).toEqual(["beta"]);
    expect(first[0]!.vectorScore).toBe(1);
    expect(embed).toHaveBeenCalledTimes(1);
    expect(embed.mock.calls[0]?.[0]).toHaveLength(3);
    const second = await index.searchWithVectors("semantic query", {
      embed,
      vectorWeight: 0.5,
    });
    expect(second.map((result) => result.id)).toEqual(["beta"]);
    expect(embed).toHaveBeenCalledTimes(2);
    expect(embed.mock.calls[1]?.[0]).toHaveLength(1);
    expect(fetchSpy).not.toHaveBeenCalled();

    const mixed = await hybridSearchWithVectors(vectorDocs, "alpha", {
      queryVector: [0, 1],
      documentVectors: { alpha: [1, 0], beta: [0, 1] },
      vectorWeight: 0.5,
    });
    expect(mixed.map((result) => result.id)).toEqual(["alpha", "beta"]);
    expect(mixed[0]!.score).toBeCloseTo(0.5, 10);
    expect(mixed[1]!.score).toBeCloseTo(0.5, 10);

    const uncached = new HybridSearchIndex(vectorDocs);
    await expect(
      uncached.searchWithVectors("semantic query", {
        embed: async () => [[1, 0]],
        vectorWeight: 0.5,
      }),
    ).rejects.toThrow(/unexpected number/);
    await expect(
      index.searchWithVectors("semantic query", {
        queryVector: [],
        vectorWeight: 0.5,
      }),
    ).rejects.toThrow(/non-empty array/);
  });
});
