import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_SOVEREIGN_SETTINGS,
  SovereignSettingsStore,
  parseSovereignSettings,
  setSovereignSettingsStore,
} from "../src/core/sovereignSettings";
import {
  isMutatingTool,
  parseShadowLog,
  prunePlan,
  shadowGitMode,
  shadowSnapshotScript,
} from "../src/core/shadowGit";
import { assertPublicHttpUrl } from "../src/tools/web/ssrf";
import { wrapUpReminder } from "../src/session/subagents";
import type { Message } from "@earendil-works/pi-ai";

const assistant = (n: number): Message[] =>
  Array.from({ length: n }, (_, i) => ({
    role: "assistant",
    content: [{ type: "text", text: `step ${i}` }],
  })) as unknown as Message[];

function fakeStorage(values: Record<string, string> = {}) {
  const map = new Map(Object.entries(values));
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => map.set(k, v),
    removeItem: (k: string) => map.delete(k),
  });
  return map;
}

afterEach(() => {
  vi.unstubAllGlobals();
  setSovereignSettingsStore(undefined);
});

describe("Sovereign settings", () => {
  it("defaults are conservative (God Mode and LAN unlock off)", () => {
    fakeStorage();
    const store = new SovereignSettingsStore();
    expect(store.value.godMode).toBe(false);
    expect(store.value.lanUnlock).toBe(false);
    expect(store.value.subagentMaxTurns).toBe(200);
    expect(store.value.subagentMaxDepth).toBe(4);
    expect(store.value.harnessMode).toBe("antigravity");
    expect(store.value.profileId).toBe("official");
  });

  it("round-trips through localStorage and sanitizes bad values", () => {
    const map = fakeStorage();
    const store = new SovereignSettingsStore();
    store.update({ godMode: true, subagentMaxTurns: 0, harnessMode: "god" });
    expect(map.get("acode.sovereign.settings.v1")).toBeTruthy();

    const reread = new SovereignSettingsStore();
    expect(reread.value.godMode).toBe(true);
    expect(reread.value.subagentMaxTurns).toBe(0);

    const parsed = parseSovereignSettings({
      godMode: "yes",
      subagentMaxTurns: 99_999,
      harnessMode: "bogus",
      profileId: "bogus",
    });
    expect(parsed.godMode).toBe(DEFAULT_SOVEREIGN_SETTINGS.godMode);
    expect(parsed.subagentMaxTurns).toBe(DEFAULT_SOVEREIGN_SETTINGS.subagentMaxTurns);
    expect(parsed.harnessMode).toBe("antigravity");
    expect(parsed.profileId).toBe("official");
  });

  it("parses role models, key pools, and fallback chains, dropping malformed entries", () => {
    const parsed = parseSovereignSettings({
      roleModels: {
        architect: { providerId: "anthropic", modelId: "claude-sonnet-4-5" },
        coder: { providerId: "", modelId: "x" },
        vision: "nope",
      },
      keyPools: { openrouter: ["k1", "k2", 42, ""], anthropic: "not-an-array" },
      fallbackChains: {
        coder: [
          { providerId: "groq", modelId: "llama-3.3-70b-versatile" },
          { providerId: "x" },
        ],
      },
    });
    expect(parsed.roleModels.architect).toEqual({
      providerId: "anthropic",
      modelId: "claude-sonnet-4-5",
    });
    expect(parsed.roleModels.coder).toBeUndefined();
    expect(parsed.roleModels.vision).toBeUndefined();
    expect(parsed.keyPools.openrouter).toEqual(["k1", "k2"]);
    expect(parsed.keyPools.anthropic).toBeUndefined();
    expect(parsed.fallbackChains.coder).toEqual([
      { providerId: "groq", modelId: "llama-3.3-70b-versatile" },
    ]);
  });
});

describe("SSRF LAN unlock", () => {
  it("blocks private hosts by default", () => {
    expect(() => assertPublicHttpUrl("http://192.168.1.10:1234/v1")).toThrow(
      /Private network/,
    );
    expect(() => assertPublicHttpUrl("http://localhost:8080/v1")).toThrow(/Local and internal/);
    expect(() => assertPublicHttpUrl("https://example.com/page")).not.toThrow();
  });

  it("allows private/LAN hosts when allowPrivate is set", () => {
    expect(assertPublicHttpUrl("http://192.168.1.10:1234/v1", { allowPrivate: true }).hostname).toBe(
      "192.168.1.10",
    );
    expect(assertPublicHttpUrl("http://127.0.0.1:8080/v1", { allowPrivate: true }).hostname).toBe(
      "127.0.0.1",
    );
  });

  it("keeps cloud metadata endpoints blocked even with LAN unlock", () => {
    expect(() =>
      assertPublicHttpUrl("http://metadata.google.internal/computeMetadata/v1", {
        allowPrivate: true,
      }),
    ).toThrow(/Local and internal/);
  });
});

describe("subagent budget", () => {
  it("upstream default budget is 30 when no Sovereign budget is passed", () => {
    expect(wrapUpReminder(assistant(29))).toBeUndefined();
    expect(wrapUpReminder(assistant(30))).toBeDefined();
  });

  it("0 means unlimited (no reminder ever)", () => {
    expect(wrapUpReminder(assistant(500), 0)).toBeUndefined();
  });

  it("custom budget triggers at the configured step", () => {
    expect(wrapUpReminder(assistant(199), 200)).toBeUndefined();
    const reminder = wrapUpReminder(assistant(200), 200);
    expect(reminder).toBeDefined();
    expect(String(reminder!.content)).toContain("200-step budget");
  });
});

describe("Shadow Git helpers", () => {
  it("picks git mode with a shell and edits-doc fallback without", () => {
    expect(shadowGitMode(true)).toBe("git");
    expect(shadowGitMode(false)).toBe("edits-doc");
  });

  it("plans pruning to the retention cap", () => {
    expect(prunePlan(10, 40)).toEqual({ keep: 10, drop: 0 });
    expect(prunePlan(55, 40)).toEqual({ keep: 40, drop: 15 });
  });

  it("identifies mutating tools", () => {
    expect(isMutatingTool("write")).toBe(true);
    expect(isMutatingTool("edit")).toBe(true);
    expect(isMutatingTool("bash")).toBe(true);
    expect(isMutatingTool("read")).toBe(false);
    expect(isMutatingTool("grep")).toBe(false);
  });

  it("snapshot script initializes, excludes, commits and reports HEAD", () => {
    const script = shadowSnapshotScript("/public/proj", "edit a.ts", 40);
    expect(script).toContain(".acode-shadow-git");
    expect(script).toContain(".acode-shadow-ignore");
    expect(script).toContain(".git/info/exclude");
    expect(script).toContain("commit -q --allow-empty");
    expect(script).toContain("rev-parse --short HEAD");
  });

  it("parses shadow log output and tolerates empty output", () => {
    expect(parseShadowLog("none\n")).toEqual([]);
    expect(parseShadowLog("")).toEqual([]);
    const parsed = parseShadowLog(
      "abc123def456\t1700000000\tshadow: edit a.ts\ndef456abc123\t1699999000\tshadow: write b.ts\n",
    );
    expect(parsed).toHaveLength(2);
    expect(parsed[0]!.label).toBe("edit a.ts");
    expect(parsed[0]!.id).toBe("abc123def456");
    expect(parsed[0]!.timestamp).toBe(1700000000 * 1000);
  });
});
