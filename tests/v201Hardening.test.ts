import { describe, expect, it, vi, afterEach } from "vitest";
import { createToolset } from "../src/bundled/bootstrap/opencode-cli.mjs";
import { loadRuntimeScript, setPluginBaseUrl } from "../src/platform/pluginAssets";
import { DeviceDoctorSheet } from "../src/ui/SovereignPanels";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("v2.0.1 Chrome 90 polyfills", () => {
  it("polyfills crypto.randomUUID with RFC 4122 v4 format when missing", async () => {
    const originalCrypto = Object.getOwnPropertyDescriptor(globalThis, "crypto");
    const fakeCrypto = {
      getRandomValues(bytes: Uint8Array) {
        for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 17 + 3) & 0xff;
        return bytes;
      },
    };
    Object.defineProperty(globalThis, "crypto", {
      value: fakeCrypto,
      configurable: true,
      writable: true,
    });
    vi.resetModules();
    await import("../src/platform/polyfills");
    try {
      const uuid = (fakeCrypto as unknown as { randomUUID: () => string }).randomUUID();
      expect(uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    } finally {
      if (originalCrypto) Object.defineProperty(globalThis, "crypto", originalCrypto);
    }
  });

  it("clones Date, RegExp, ArrayBuffer, DataView, TypedArray, Map, and Set via structuredClone fallback", async () => {
    const originalClone = Object.getOwnPropertyDescriptor(globalThis, "structuredClone");
    Object.defineProperty(globalThis, "structuredClone", {
      value: undefined,
      configurable: true,
      writable: true,
    });
    vi.resetModules();
    await import("../src/platform/polyfills");
    try {
      const date = new Date("2026-12-30T00:00:00Z");
      const regex = /agent-pungoe/gi;
      const bytes = new Uint8Array([1, 2, 3, 4]);
      const view = new DataView(bytes.buffer.slice(0));
      const map = new Map<string, unknown>([["k", { nested: true }]]);
      const set = new Set<unknown>(["a", 2]);
      const buf = new Uint8Array([9, 8]).buffer;

      const cloned = globalThis.structuredClone({ date, regex, bytes, view, map, set, buf });
      expect(cloned.date).not.toBe(date);
      expect(cloned.date.getTime()).toBe(date.getTime());
      expect(cloned.regex).not.toBe(regex);
      expect(cloned.regex.source).toBe(regex.source);
      expect(cloned.regex.flags).toBe(regex.flags);
      expect(cloned.bytes).not.toBe(bytes);
      expect([...cloned.bytes]).toEqual([1, 2, 3, 4]);
      expect(cloned.view).not.toBe(view);
      expect(cloned.view.getUint8(2)).toBe(3);
      expect(cloned.map).not.toBe(map);
      expect(cloned.map.get("k")).toEqual({ nested: true });
      expect(cloned.set).not.toBe(set);
      expect(cloned.set.has("a")).toBe(true);
      expect(cloned.buf).not.toBe(buf);
      expect(cloned.buf.byteLength).toBe(2);

      // Functions and arbitrary class instances must still throw DataCloneError.
      expect(() => globalThis.structuredClone(() => {})).toThrow();
      class Custom {}
      expect(() => globalThis.structuredClone(new Custom())).toThrow();
    } finally {
      if (originalClone) Object.defineProperty(globalThis, "structuredClone", originalClone);
    }
  });
});

describe("v2.0.1 OpenCode CLI bash AbortSignal", () => {
  it("returns aborted immediately when signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const tools = createToolset({ allowBash: true, signal: controller.signal });
    const out = await tools.bash({ command: "echo hi" });
    expect(out).toContain("Error: Command aborted.");
  });
});

describe("v2.0.1 loadRuntimeScript Blob URL fallback", () => {
  it("falls back to Blob URL script when primary script src fails", async () => {
    setPluginBaseUrl("file:///android_asset/pungoe");
    const created: Array<{ src: string; onload?: () => void; onerror?: () => void }> = [];
    let initialized = false;
    const fakeDocument = {
      createElement(tag: string) {
        expect(tag).toBe("script");
        const fake = {
          tagName: "SCRIPT",
          async: false,
          src: "",
          onload: undefined as undefined | (() => void),
          onerror: undefined as undefined | (() => void),
          remove: vi.fn(),
        };
        created.push(fake);
        return fake;
      },
      head: {
        append(...nodes: Array<{ src: string; onload?: () => void; onerror?: () => void }>) {
          const el = nodes[0]!;
          queueMicrotask(() => {
            if (el.src.startsWith("file://")) el.onerror?.();
            else {
              initialized = true;
              el.onload?.();
            }
          });
        },
      },
    };
    vi.stubGlobal("document", fakeDocument);

    const createObjectURL = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:pungoe/test");
    const revokeObjectURL = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("/* ok */", { status: 200 })));

    const result = await loadRuntimeScript("v201-fallback.js", "fallback panel", () =>
      initialized ? { ok: true } : undefined,
    );
    expect(result).toEqual({ ok: true });
    expect(created).toHaveLength(2);
    expect(created[0]?.src).toBe("file:///android_asset/pungoe/v201-fallback.js");
    expect(created[1]?.src).toBe("blob:pungoe/test");
    expect(createObjectURL).toHaveBeenCalledOnce();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:pungoe/test");
  });
});

describe("v2.0.1 DeviceDoctorSheet sidecar tabs", () => {
  it("exports DeviceDoctorSheet cleanly", () => {
    expect(typeof DeviceDoctorSheet).toBe("function");
  });
});
