import { describe, expect, it, vi } from "vitest";
import plugin from "../plugin.json";
import { BUNDLED_GLOBAL_FILES, BUNDLED_WORKSPACE_FILES } from "../src/bundled/assets";
import { planSeed, seedGlobalAssets } from "../src/bundled/FirstBootBootstrapper";

describe("bundled assets registry", () => {
  it("contains the full blueprint workspace set", () => {
    const paths = BUNDLED_WORKSPACE_FILES.map((f) => f.path).sort();
    expect(paths).toEqual([
      ".pungoe-shadow-ignore",
      "AGENTS.md",
      "MEMORY.md",
      "TASTE.md",
      "USER.md",
      "hooks.json",
      "mcp.presets.json",
    ]);
  });

  it("contains 10 skills, 6 prompts and both bootstrap scripts", () => {
    const skills = BUNDLED_GLOBAL_FILES.filter((f) => f.kind === "skill");
    const prompts = BUNDLED_GLOBAL_FILES.filter((f) => f.kind === "prompt");
    const bootstrap = BUNDLED_GLOBAL_FILES.filter((f) => f.kind === "bootstrap");
    expect(skills).toHaveLength(10);
    expect(prompts).toHaveLength(6);
    expect(bootstrap.map(({ path }) => path)).toEqual([
      "bootstrap/setup-sovereign-env.sh",
      "bootstrap/adb-reconnect.sh",
    ]);
    expect(bootstrap.every(({ content }) => content.startsWith("#!/bin/sh\n"))).toBe(true);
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
  const setupPath = "bootstrap/setup-sovereign-env.sh";
  const bundledSetup = BUNDLED_GLOBAL_FILES.find((file) => file.path === setupPath)!;
  const shadowIgnore = BUNDLED_WORKSPACE_FILES.find(
    (file) => file.path === ".pungoe-shadow-ignore",
  )!;

  it.each([
    { name: "missing", content: undefined, expected: "seeded" },
    {
      name: "corrupted with shadow-ignore content",
      content: shadowIgnore.content,
      expected: "seeded",
    },
    { name: "empty", content: "", expected: "seeded" },
    {
      name: "customized",
      content: "#!/bin/sh\n# .pungoe-shadow-git/\necho custom\n",
      expected: "skipped",
    },
  ] as const)(
    "handles a $name setup script on upgrade from 1.0.5",
    async ({ content, expected }) => {
      const base = "/data/agent-pungoe";
      const marker = `${base}/.sovereign-version`;
      const setup = `${base}/${setupPath}`;
      const skillPath = "skills/antigravity-architect/SKILL.md";
      const promptPath = "prompts/plan.md";
      const customSkill =
        "---\nname: antigravity-architect\ndescription: Custom skill\n---\ncustom skill";
      const files = new Map([
        [marker, "1.0.5\n"],
        [`${base}/${skillPath}`, customSkill],
        [`${base}/${promptPath}`, "custom prompt"],
      ]);
      if (content !== undefined) files.set(setup, content);
      const dirs = new Set(["/data"]);
      vi.stubGlobal("DATA_STORAGE", "/data");
      vi.stubGlobal("acode", {
        joinUrl: (parent: string, name: string) => `${parent}/${name}`,
        fsOperation: (path: string) => ({
          exists: async () => files.has(path) || dirs.has(path),
          readFile: async () => files.get(path),
          writeFile: async (content: string) => files.set(path, content),
          createDirectory: async (name: string) => dirs.add(`${path}/${name}`),
          createFile: async (name: string, content: string) =>
            files.set(`${path}/${name}`, content),
        }),
      });
      try {
        const upgraded = await seedGlobalAssets(
          async () =>
            new TextEncoder().encode(
              JSON.stringify({
                version: plugin.version,
                workspace: BUNDLED_WORKSPACE_FILES,
                global: BUNDLED_GLOBAL_FILES,
              }),
            ).buffer,
        );
        expect(upgraded[expected]).toContain(setupPath);
        expect(upgraded.skipped).toEqual(
          expected === "skipped" ? [skillPath, promptPath, setupPath] : [skillPath, promptPath],
        );
        expect(upgraded.seeded).toHaveLength(BUNDLED_GLOBAL_FILES.length - upgraded.skipped.length);
        expect(files.get(setup)).toBe(expected === "skipped" ? content : bundledSetup.content);
        expect(files.get(`${base}/${skillPath}`)).toBe(customSkill);
        expect(files.get(`${base}/${promptPath}`)).toBe("custom prompt");
        expect(files.get(marker)).toBe(`${plugin.version}\n`);
        expect(await seedGlobalAssets()).toEqual({
          seeded: [],
          skipped: [],
          globalRoots: upgraded.globalRoots,
        });
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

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
