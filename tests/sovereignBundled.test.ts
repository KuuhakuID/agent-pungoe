import { describe, expect, it, vi } from "vitest";
import plugin from "../plugin.json";
import { BUNDLED_GLOBAL_FILES, BUNDLED_WORKSPACE_FILES } from "../src/bundled/assets";
import { planSeed, seedGlobalAssets } from "../src/bundled/FirstBootBootstrapper";

describe("bundled assets registry", () => {
  it("contains the full blueprint workspace set", () => {
    const paths = BUNDLED_WORKSPACE_FILES.map((f) => f.path).sort();
    expect(paths).toEqual([
      ".acode-shadow-ignore",
      "AGENTS.md",
      "MEMORY.md",
      "TASTE.md",
      "USER.md",
      "hooks.json",
      "mcp.presets.json",
    ]);
  });

  it("contains 8 skills, 6 prompts and the setup script", () => {
    const skills = BUNDLED_GLOBAL_FILES.filter((f) => f.kind === "skill");
    const prompts = BUNDLED_GLOBAL_FILES.filter((f) => f.kind === "prompt");
    const bootstrap = BUNDLED_GLOBAL_FILES.filter((f) => f.kind === "bootstrap");
    expect(skills).toHaveLength(8);
    expect(prompts).toHaveLength(6);
    expect(bootstrap).toHaveLength(1);
    expect(bootstrap[0]!.path).toContain("setup-sovereign-env.sh");
    for (const skill of skills) {
      expect(skill.content).toContain("name:");
      expect(skill.content).toContain("description:");
    }
  });

  it("every bundled file has non-empty content", () => {
    for (const file of [...BUNDLED_WORKSPACE_FILES, ...BUNDLED_GLOBAL_FILES]) {
      expect(file.content.trim().length, file.path).toBeGreaterThan(0);
    }
  });
});

describe("first-boot seed planning is idempotent and non-destructive", () => {
  it("seeds missing files on upgrade and registers the same roots on later boots", async () => {
    const base = "/data/acode-sovereign";
    const marker = `${base}/.sovereign-version`;
    const customized = `${base}/skills/antigravity-architect/SKILL.md`;
    const files = new Map([[marker, "1.0.0\n"], [customized, "custom content"]]);
    const dirs = new Set(["/data"]);
    vi.stubGlobal("DATA_STORAGE", "/data");
    vi.stubGlobal("acode", {
      joinUrl: (parent: string, name: string) => `${parent}/${name}`,
      fsOperation: (path: string) => ({
        exists: async () => files.has(path) || dirs.has(path),
        readFile: async () => files.get(path),
        writeFile: async (content: string) => files.set(path, content),
        createDirectory: async (name: string) => dirs.add(`${path}/${name}`),
        createFile: async (name: string, content: string) => files.set(`${path}/${name}`, content),
      }),
    });
    try {
      const upgraded = await seedGlobalAssets();
      expect(upgraded.seeded).toHaveLength(BUNDLED_GLOBAL_FILES.length - 1);
      expect(upgraded.skipped).toEqual(["skills/antigravity-architect/SKILL.md"]);
      expect(files.get(customized)).toBe("custom content");
      expect(files.get(marker)).toBe(`${plugin.version}\n`);
      expect(await seedGlobalAssets()).toEqual({
        seeded: [],
        skipped: [],
        globalRoots: upgraded.globalRoots,
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("seeds everything when nothing exists", () => {
    const plan = planSeed(BUNDLED_WORKSPACE_FILES, () => false);
    expect(plan.seeded).toHaveLength(BUNDLED_WORKSPACE_FILES.length);
    expect(plan.skipped).toEqual([]);
  });

  it("skips everything when all files exist (second boot)", () => {
    const plan = planSeed(BUNDLED_WORKSPACE_FILES, () => true);
    expect(plan.seeded).toEqual([]);
    expect(plan.skipped).toHaveLength(BUNDLED_WORKSPACE_FILES.length);
  });

  it("protects customized files (mixed state)", () => {
    const plan = planSeed(BUNDLED_WORKSPACE_FILES, (p) => p === "AGENTS.md" || p === "MEMORY.md");
    expect(plan.skipped).toEqual(["AGENTS.md", "MEMORY.md"]);
    expect(plan.seeded).not.toContain("AGENTS.md");
  });
});
