// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { IDBFactory } from "fake-indexeddb";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, test, vi } from "vitest";
import { AgentController } from "../src/app/agentController";
import { App } from "../src/ui/App";
import { detectDeviceMemory, selectRamProfile } from "../src/core/ramProfile";
import { exportSession } from "../src/core/sessionExporter";
import { LocalAssetCache } from "../src/platform/localAssetCache";
import { SessionIndexDb } from "../src/platform/sessionIndexDb";
import { OutputRingBuffer } from "../src/tools/outputRingBuffer";
import { VirtualChatList, virtualWindow } from "../src/ui/VirtualChatList";
import { WorkLog, formatElapsedMs, formatWorkDelta } from "../src/ui/WorkLog";
import { ThumbActionBar } from "../src/ui/ThumbActionBar";
import { buildTurns } from "../src/ui/transcript";
import { Markdown } from "../src/ui/markdown";
import { startVoiceInput } from "../src/ui/voiceInput";
import { completionChime, hapticFeedback } from "../src/ui/feedbackSignals";
import "../src/ui/sidecars/sovereignPanelsRuntime";

const root = document.createElement("div");
document.body.append(root);
afterEach(() => {
  act(() => render(null, root));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  localStorage.clear();
});

test("#5 clamps oversized scroll and handles fractional rows and empty threads", () => {
  expect(virtualWindow(0, 99, 200, 40)).toEqual({ start: 0, end: 0, before: 0, after: 0 });
  expect(virtualWindow(1000, 401, 200, 40, 2)).toEqual({
    start: 8,
    end: 18,
    before: 320,
    after: 39280,
  });
  expect(virtualWindow(500, 1e6, 200, 40, 1)).toEqual({
    start: 494,
    end: 500,
    before: 19760,
    after: 0,
  });
  expect(() => virtualWindow(3, 0, 100, 0)).toThrow();
});

test("#5 mounts only the window of a 5,000 message thread and recycles on scroll", () => {
  const renderRow = vi.fn((text: string) => text);
  act(() =>
    render(
      h(VirtualChatList<string>, {
        items: Array.from({ length: 5000 }, (_, i) => "message " + i),
        height: 200,
        rowHeight: 40,
        overscan: 2,
        itemKey: (item) => item,
        renderRow,
      }),
      root,
    ),
  );
  expect(renderRow).toHaveBeenCalledTimes(7);
  const list = root.querySelector<HTMLElement>('[role="list"]')!;
  act(() => {
    list.scrollTop = 4000;
    list.dispatchEvent(new Event("scroll"));
  });
  expect(list.querySelectorAll('[role="listitem"]')).toHaveLength(9);
  expect(list.querySelector('[aria-posinset="101"]')?.textContent).toBe("message 100");
  expect(list.querySelector('[aria-posinset="1"]')).toBeNull();
  expect(list.querySelector('[aria-setsize="5000"]')).toBeTruthy();
});

test("#6 bounds a streaming UTF-8 suffix by line and byte count without reading the full log", async () => {
  const full = "a\r\nb\n\n😀c\n";
  const read = vi.fn(async () => full);
  const log = new OutputRingBuffer(2, 40, read);
  for (let i = 0; i < full.length; i++) log.append(full[i]!);
  expect(log.snapshot()).toEqual({
    text: "\n😀c\n",
    totalBytes: 12,
    totalLines: 4,
    truncated: true,
  });
  expect(read).not.toHaveBeenCalled();
  expect(await log.readFullLog?.()).toBe(full);
  const bytes = new OutputRingBuffer(20, 5);
  bytes.append("a".repeat(1_000_000) + "😀ok");
  expect(bytes.snapshot()).toEqual({
    text: "ok",
    totalBytes: 1000006,
    totalLines: 1,
    truncated: true,
  });
  bytes.append("é\n");
  expect(bytes.snapshot().text).toBe("oké\n");
  expect(() => new OutputRingBuffer(0)).toThrow();
});

test("#6 keeps the same suffix across wraparounds, partial lines and split emoji", () => {
  for (const cap of [1, 4, 11, 100]) {
    const buffer = new OutputRingBuffer(3, cap);
    let all = "";
    for (const part of [
      "",
      "\n",
      "hi\n",
      "\ud83d",
      "\ude03",
      "x\n\n",
      "y",
      "z\n",
      "abc\n".repeat(40),
      "new",
    ]) {
      buffer.append(part);
      all += part;
      const lines = all.match(/[^\n]*\n|[^\n]+$/g) ?? [];
      const encoded = new TextEncoder().encode(lines.slice(-3).join("")).slice(-cap);
      let start = 0;
      while ((encoded[start]! & 192) === 128) start++;
      expect(buffer.snapshot()).toMatchObject({
        text: new TextDecoder().decode(encoded.slice(start)),
        totalLines: lines.length,
        totalBytes: new TextEncoder().encode(all).length,
      });
    }
  }
});

const meta = { id: "one", title: "Start", updatedAt: 1, workspaceId: "a", messageCount: 2 };

test("#7 persists exactly metadata across reopen, sorted, filtered and removable", async () => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  const first = new SessionIndexDb();
  const extra = { ...meta, content: "must not persist" };
  await first.upsert(extra);
  await first.upsert({ ...meta, id: "two", workspaceId: "b", updatedAt: 2 });
  first.close();
  const next = new SessionIndexDb();
  expect((await next.list()).map((row) => row.id)).toEqual(["two", "one"]);
  expect(await next.list("a")).toEqual([meta]);
  await next.upsert({ ...meta, messageCount: 9 });
  await next.remove("two");
  next.close();
  const last = new SessionIndexDb();
  expect(await last.list()).toEqual([{ ...meta, messageCount: 9 }]);
  last.close();
});

test.each([
  undefined,
  {
    open() {
      throw new Error("disabled");
    },
  },
])("#7 falls back to isolated memory on missing or denied IndexedDB (%#)", async (factory) => {
  vi.stubGlobal("indexedDB", factory);
  const db = new SessionIndexDb();
  await db.upsert(meta);
  (await db.get(meta.id))!.title = "mutated";
  expect(await db.list()).toEqual([meta]);
  await db.remove(meta.id);
  expect(await db.get(meta.id)).toBeUndefined();
});

const asset = "https://example.test/catalog";
test("#9 uses TTL and ETag, renews on 304 and evicts the least recently accessed entry", async () => {
  vi.useFakeTimers();
  const request = vi
    .fn()
    .mockImplementation(() => Promise.resolve(new Response("fresh")))
    .mockResolvedValueOnce(new Response("catalog", { headers: { ETag: '"v1"' } }))
    .mockResolvedValueOnce(new Response(null, { status: 304 }));
  const cache = new LocalAssetCache(100, 2, request);
  expect(await cache.get(asset)).toBe("catalog");
  vi.advanceTimersByTime(99);
  expect(await cache.get(asset)).toBe("catalog");
  expect(request).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(1);
  expect(await cache.get(asset)).toBe("catalog");
  expect(request.mock.calls[1]![1]).toMatchObject({
    headers: { "If-None-Match": '"v1"' },
    credentials: "omit",
  });
  await cache.get(asset + "/docs");
  await cache.get(asset);
  await cache.get(asset + "/schema");
  await cache.get(asset + "/docs");
  expect(request).toHaveBeenCalledTimes(5);
});

test("#9 does not cache credential-bearing, private or failed responses", async () => {
  const request = vi
    .fn()
    .mockResolvedValueOnce(new Response(null, { status: 304 }))
    .mockResolvedValueOnce(new Response("token=dummy"))
    .mockResolvedValueOnce(new Response("x", { headers: { "Cache-Control": "private" } }))
    .mockResolvedValueOnce(new Response("x", { headers: { ETag: "token=dummy" } }))
    .mockResolvedValueOnce(new Response("ok"));
  const cache = new LocalAssetCache(60000, 2, request);
  for (const url of [asset + "?key=dummy", "https://user:pass@example.test", "file:///local"])
    await expect(cache.get(url)).rejects.toThrow();
  expect(request).not.toHaveBeenCalled();
  await expect(cache.get(asset)).rejects.toThrow("304");
  for (let i = 0; i < 3; i++) await cache.get(asset);
  expect(await cache.get(asset)).toBe("ok");
  expect(request).toHaveBeenCalledTimes(5);
});

test("#10 selects increasing resource budgets and survives unavailable hardware hints", () => {
  const low = selectRamProfile(2);
  const balanced = selectRamProfile(4);
  const ultra = selectRamProfile(8);
  expect([low.profile, balanced.profile, ultra.profile]).toEqual(["low", "balanced", "ultra"]);
  for (const key of [
    "domLogLines",
    "virtualOverscan",
    "cacheEntries",
    "quickJsPoolTtlMs",
  ] as const) {
    expect(low[key]).toBeLessThan(balanced[key]);
    expect(ultra[key]).toBeGreaterThan(balanced[key]);
  }
  expect(low.optionalPacks.docs).toBe(false);
  expect(ultra.optionalPacks.docs).toBe(true);
  vi.stubGlobal("navigator", { deviceMemory: 1 });
  expect(selectRamProfile()).toEqual(low);
  vi.stubGlobal("navigator", {
    get deviceMemory() {
      throw Error("blocked");
    },
  });
  expect(detectDeviceMemory()).toBeUndefined();
  expect(selectRamProfile()).toEqual(balanced);
  expect(selectRamProfile("ultra")).toEqual(ultra);
});

test("#85 formats optional elapsed and numeric counts without replacing duration or detail", () => {
  expect(formatElapsedMs()).toBe("");
  expect(formatElapsedMs(NaN)).toBe("");
  expect(formatElapsedMs(65_000)).toBe("1m 5s");
  expect(formatElapsedMs(3_661_000)).toBe("1h 1m");
  expect(formatWorkDelta({ adds: 5, dels: 0 })).toBe("+5/-0");
  expect(formatWorkDelta({ bytes: 0, lines: 6 })).toBe("0 B · 6L");
  expect(formatWorkDelta({ adds: "9", dels: -1, lines: Infinity })).toBe("");
  const [turn] = buildTurns([
    {
      role: "toolResult",
      toolName: "edit",
      toolCallId: "edit-1",
      content: [{ type: "text", text: "ok" }],
      durationMs: 2000,
      details: { added: 4, removed: 2 },
      timestamp: 1,
      isError: false,
    },
  ]);
  act(() => render(h(WorkLog, { turn: turn! }), root));
  expect(root.querySelector(".work-delta")?.textContent).toBe("+4/-2");
  expect(root.querySelector(".work-took")?.textContent).toBe("2.0s");
});

test("#6 and #85 bound terminal DOM and keep a full-output action", () => {
  const output = "start\n" + "line\n".repeat(10000) + "end";
  act(() =>
    render(
      h(WorkLog, {
        turn: {
          id: "huge",
          work: [
            {
              id: "tool",
              type: "tool",
              name: "shell",
              label: "Ran command",
              kind: "terminal",
              status: "done",
              output,
            },
          ],
        },
      }),
      root,
    ),
  );
  const text = root.querySelector(".terminal-output")!.textContent!;
  expect(text).not.toContain("start");
  expect(text.endsWith("end")).toBe(true);
  expect(root.textContent).toContain("10002 lines");
  expect(root.querySelector('[aria-label="Copy full output"]')).toBeTruthy();
});

test("#86 exposes six labeled shortcuts and respects disabled actions", () => {
  const onAction = vi.fn();
  act(() => render(h(ThumbActionBar, { onAction, disabled: ["stop"] }), root));
  const buttons = [...root.querySelectorAll("nav button[aria-label]")];
  expect(buttons.map((button) => button.textContent)).toEqual([
    "@file",
    "/prompt",
    "Stop",
    "Retry",
    "Model",
    "Scroll ↓",
  ]);
  for (const button of buttons) (button as HTMLButtonElement).click();
  expect(onAction.mock.calls.flat()).toEqual(["file", "prompt", "retry", "model", "scroll"]);
});

test("#87 mounts from the panels sidecar exactly once per upgrade even without dismissal", () => {
  const onDismiss = vi.fn();
  const mount = (version: string) =>
    window.pungoeAiSovereignPanelsRuntime!.mountWhatsNewCard(root, {
      version,
      highlights: ["Wrap code"],
      onDismiss,
    });
  const close = mount("1.9.0");
  expect(root.textContent).toContain("Wrap code");
  close();
  const repeat = mount("1.9.0");
  expect(root.textContent).toBe("");
  repeat();
  const dismiss = mount("1.10.0");
  expect(root.textContent).toContain("1.10.0");
  act(() => root.querySelector("button")!.click());
  expect(onDismiss).toHaveBeenCalledOnce();
  expect(root.textContent).toBe("");
  dismiss();
  const again = mount("1.9.0");
  expect(root.textContent).toBe("");
  again();
});

test("#88 unsupported and blocked speech return honest results", () => {
  vi.stubGlobal("SpeechRecognition", undefined);
  vi.stubGlobal("webkitSpeechRecognition", undefined);
  const onDraft = vi.fn();
  expect(startVoiceInput({ onDraft })).toMatchObject({
    ok: false,
    error: expect.stringMatching(/unsupported.*WebView/),
  });
  vi.stubGlobal(
    "SpeechRecognition",
    class {
      start() {
        throw Error("permission");
      }
    },
  );
  expect(startVoiceInput({ onDraft })).toMatchObject({
    ok: false,
    error: expect.stringMatching(/microphone/),
  });
  expect(onDraft).not.toHaveBeenCalled();
});

test.each(["SpeechRecognition", "webkitSpeechRecognition"])(
  "#88 %s drafts, stops cleanly and ignores late results after abort",
  (name) => {
    const onDraft = vi.fn();
    const onError = vi.fn();
    const speech = {
      start: vi.fn(),
      stop: vi.fn(),
      abort: vi.fn(),
      onresult: vi.fn(),
      onerror: vi.fn(),
    };
    vi.stubGlobal(
      name,
      vi.fn(function () {
        return speech;
      }),
    );
    const input = startVoiceInput({ onDraft, onError, language: "id-ID" });
    if (!input.ok) throw Error(input.error);
    expect(speech).toMatchObject({ interimResults: true, lang: "id-ID" });
    const part = (transcript: string, isFinal: boolean) => ({ 0: { transcript }, isFinal });
    speech.onresult({ results: [part("tes", false)] });
    expect(onDraft).toHaveBeenLastCalledWith("tes", false);
    input.stop();
    input.stop();
    expect(speech.stop).toHaveBeenCalledOnce();
    speech.onresult({ results: [part("tes", true), part(" satu", true)] });
    expect(onDraft).toHaveBeenLastCalledWith("tes satu", true);
    const late = speech.onresult;
    input.abort();
    late({ results: [part("late", true)] });
    expect(onDraft).toHaveBeenCalledTimes(2);
    expect(speech.abort).toHaveBeenCalledOnce();
    startVoiceInput({ onDraft, onError });
    speech.onerror({ error: "not-allowed" });
    expect(onError).toHaveBeenCalledWith("not-allowed");
  },
);

test("#89 feedback is opt-in, closes audio resources and tolerates WebView restrictions", () => {
  const vibrate = vi.fn(() => true);
  vi.stubGlobal("navigator", { vibrate });
  const close = vi.fn(async () => {});
  const tone = {
    frequency: { value: 0 },
    connect: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
    onended: vi.fn(),
  };
  const gain = {
    setValueAtTime: vi.fn(),
    linearRampToValueAtTime: vi.fn(),
    exponentialRampToValueAtTime: vi.fn(),
  };
  const audio = vi.fn(function () {
    return {
      state: "running",
      currentTime: 0,
      createOscillator: () => tone,
      createGain: () => ({ gain, connect: vi.fn() }),
      close,
    };
  });
  vi.stubGlobal("AudioContext", audio);
  expect(hapticFeedback()).toBe(false);
  expect(completionChime()).toBe(false);
  expect(vibrate).not.toHaveBeenCalled();
  expect(audio).not.toHaveBeenCalled();
  expect(hapticFeedback(true)).toBe(true);
  expect(vibrate).toHaveBeenCalledWith(12);
  expect(completionChime(true)).toBe(true);
  expect(tone.stop).toHaveBeenCalledWith(0.17);
  tone.onended();
  expect(close).toHaveBeenCalledOnce();
  vi.stubGlobal("navigator", {});
  vi.stubGlobal("AudioContext", undefined);
  expect(hapticFeedback(true)).toBe(false);
  expect(completionChime(true)).toBe(false);
});

const css = readFileSync("src/ui/styles.css", "utf8");
test("#90 OLED and high-contrast palette provide AA text and visible focus", () => {
  expect(css).toMatch(/prefers-color-scheme: dark[\s\S]*?--bg: #000/);
  const palette = css.split('.pungoe-agent-root[data-contrast="high"] {')[1]!.split("}")[0]!;
  const luminance = (name: string) => {
    const hex = new RegExp("--" + name + ": #([a-f0-9]+)").exec(palette)![1]!;
    const rgb = hex.length === 3 ? [...hex].map((c) => c + c) : hex.match(/../g)!;
    return rgb.reduce((n, c, i) => {
      const v = parseInt(c, 16) / 255;
      return (
        n + [0.2126, 0.7152, 0.0722][i]! * (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
      );
    }, 0);
  };
  for (const name of ["fg", "muted", "accent", "danger", "ok"]) {
    for (const bg of ["bg", "surface"])
      expect((luminance(name) + 0.05) / (luminance(bg) + 0.05)).toBeGreaterThanOrEqual(4.5);
  }
  expect((luminance("accent") + 0.05) / (luminance("accent-ink") + 0.05)).toBeGreaterThanOrEqual(
    4.5,
  );
  expect(css).toContain('[data-contrast="high"] :focus-visible');
});

test("#91 the session sidebar is hidden on phones and splits at 720px with Chrome 90-safe styles", () => {
  const [mobile, wide] = css.split("@media (min-width: 720px)");
  expect(mobile).toMatch(/\.session-sidebar\s*\{\s*display: none/);
  expect(wide).toMatch(/\.agent-shell\.split\s*\{\s*grid-template-columns: [^;]+minmax\(0, 1fr\)/);
  expect(wide).toMatch(/\.session-sidebar\s*\{\s*display: block/);
  const additions = [
    css.slice(
      css.indexOf("@media (prefers-color-scheme: dark)"),
      css.indexOf(".pungoe-agent-root *,"),
    ),
    css.slice(css.indexOf(".thumb-actions"), css.indexOf(".agent-dock-panels")),
    css.slice(css.indexOf(".work-delta"), css.indexOf(".work-took", css.indexOf(".work-delta"))),
    css.slice(
      css.indexOf(".session-sidebar"),
      css.indexOf("@media (prefers-reduced-motion: reduce)"),
    ),
  ];
  for (const block of additions) {
    expect(block.length).toBeGreaterThan(40);
    expect(block).not.toMatch(/:has\(|@container|container-type|popover|color-mix\(/i);
  }
  expect(readFileSync("esbuild.config.mjs", "utf8")).toContain('target: ["chrome90"]');
});

test("#91 resizing the IDE pane mounts a windowed session navigator and preserves the composer", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  vi.stubGlobal("indexedDB", new IDBFactory());
  let resize: (width: number) => void;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private callback: ResizeObserverCallback) {}
      observe(target: Element) {
        if (target.matches(".agent-shell"))
          resize = (width) =>
            this.callback(
              [{ target, contentRect: { width, height: 520 } } as ResizeObserverEntry],
              this,
            );
      }
      unobserve() {}
      disconnect() {}
    },
  );
  const controller = new AgentController(null);
  const chats = Array.from({ length: 500 }, (_, index) => ({
    ...meta,
    id: String(index),
    workspaceName: "Docs",
    running: false,
  }));
  vi.spyOn(controller, "state", "get").mockReturnValue({ ...controller.state, chats });
  const select = vi.spyOn(controller, "selectChat").mockResolvedValue(undefined);
  try {
    await act(() => render(h(App, { controller, isTabActive: () => true }), root));
    const composer = root.querySelector(".composer");
    expect(composer).toBeTruthy();
    act(() => resize(719));
    expect(root.querySelector(".session-sidebar")).toBeNull();
    act(() => resize(720));
    const buttons = root.querySelectorAll<HTMLButtonElement>(
      ".agent-shell.split .session-sidebar button",
    );
    expect(buttons.length).toBeGreaterThanOrEqual(10);
    expect(buttons.length).toBeLessThan(30);
    buttons[1]!.click();
    expect(select).toHaveBeenCalledWith("1");
    act(() => resize(400));
    expect(root.querySelector(".session-sidebar")).toBeNull();
    expect(root.querySelector(".composer")).toBe(composer);
  } finally {
    await act(() => render(null, root));
    await controller.dispose();
  }
});

test("#92 retains Copy and Wrap, dispatches only supplied hooks and confirms Alpine", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
  vi.stubGlobal("confirm", confirm);
  const codeActions = { insertAtCursor: vi.fn(), createFile: vi.fn(), runInAlpine: vi.fn() };
  const text = "Example\n\n~~~sh\necho '<a>'\n~~~";
  act(() => render(h(Markdown, { text, codeActions }), root));
  const wrap = root.querySelector<HTMLButtonElement>("[data-wrap]")!;
  expect(root.querySelector('[data-copy][aria-label="Copy code"]')).toBeTruthy();
  wrap.click();
  expect(wrap.getAttribute("aria-pressed")).toBe("false");
  const buttons = [...root.querySelectorAll<HTMLButtonElement>(".code-tools button")];
  expect(buttons.map((b) => b.textContent)).toEqual([
    "Insert at cursor",
    "Create file",
    "Run in Alpine",
  ]);
  buttons.forEach((button) => button.click());
  expect(codeActions.runInAlpine).not.toHaveBeenCalled();
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining("change files"));
  buttons[2]!.click();
  for (const fn of Object.values(codeActions))
    expect(fn).toHaveBeenCalledExactlyOnceWith("echo '<a>'", "sh");
  act(() =>
    render(
      h(Markdown, {
        text,
        codeActions: { createFile: vi.fn().mockRejectedValue(Error("failed")) },
      }),
      root,
    ),
  );
  expect(root.querySelectorAll(".code-tools button")).toHaveLength(1);
  root.querySelector<HTMLButtonElement>(".code-tools button")!.click();
  await vi.waitFor(() => expect(root.textContent).toContain("Create file failed"));
  act(() => render(h(Markdown, { text: "Example\n\n~~~sh\nunfinished", codeActions }), root));
  expect(root.querySelector(".md-code[data-pending]")).toBeTruthy();
  expect(root.querySelector(".code-tools")).toBeNull();
  act(() => render(h(Markdown, { text }), root));
  expect(root.querySelector(".code-tools")).toBeNull();
});

test.each(["json", "markdown", "html"] as const)(
  "#93 %s shares only redacted text and never executes markup",
  (format) => {
    const script = '</pre><script>alert("x")</script> & <img src=x onerror=alert(1)>';
    const session = {
      title: "</title> token=demoTitle 192.0.2.1",
      messages: [
        {
          role: "user",
          content:
            "Bearer demoBearer123456 2001:db8::1 [::ffff:192.0.2.7] https://demoUser:demoPass@example.test?key=demoQuery",
        },
        {
          role: "assistant",
          content: [
            { type: "thinking", text: "hiddenReason" },
            { type: "image", data: "hiddenImage" },
            { type: "text", text: "sk-demo" },
            { type: "text", text: "LongValue1234567 " + script },
          ],
          extra: "hiddenExtra",
        },
        {
          role: "toolResult",
          content: "api_key=demoKey\n[fe80::12] ::1 2001:0db8:1234:0000:0000:abcd:0000:1234",
        },
        { role: "compactionSummary", summary: "useful summary" },
        { role: "runNotice" },
      ],
    };
    const result = exportSession(session, format);
    expect(result).not.toMatch(/demo|hidden|192\.0\.2|2001:|::1|::ffff|fe80|LongValue/);
    expect(result).toContain("useful summary");
    expect(result).toContain("Stopped");
    expect(result).toContain("REDACTED");
    expect(session.title).toContain("demoTitle");
    if (format === "json") expect(JSON.parse(result).messages[1].text).toContain(script);
    if (format === "markdown") expect(result).toContain("## assistant\n\n    ");
    if (format === "html") {
      expect(result).toMatch(/^<!doctype html>/);
      expect(result).toContain("&lt;script&gt;");
      expect(result).not.toMatch(/<script|<img/);
      const doc = new DOMParser().parseFromString(result, "text/html");
      expect(doc.querySelector("script,img")).toBeNull();
      expect(doc.querySelectorAll("article")).toHaveLength(5);
      expect(doc.body.textContent).toContain(script);
    }
  },
);
