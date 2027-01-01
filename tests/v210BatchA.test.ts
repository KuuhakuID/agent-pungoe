import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { hasValidSkillFrontmatter } from "../src/bundled/FirstBootBootstrapper";
import mcpPresets from "../src/bundled/workspace/mcp.presets.json";
import { loadWorkspaceResources } from "../src/session/workspaceResources";

describe("v2.1.0 Batch A fixes", () => {
  it("validates bundled skill frontmatter across BOM, CRLF, and broken files", () => {
    expect(hasValidSkillFrontmatter("---\nname: demo-skill\ndescription: Works\n---\n# Hi")).toBe(
      true,
    );
    expect(
      hasValidSkillFrontmatter(
        "\uFEFF\n  \r\n---\r\nname: bom-skill\r\ndescription: 'Ok'\r\n---\r\n",
      ),
    ).toBe(true);
    expect(hasValidSkillFrontmatter("---\nname: missing-desc\n---\n# Body")).toBe(false);
    expect(hasValidSkillFrontmatter("---\ndescription: No name\n---\n# Body")).toBe(false);
    expect(hasValidSkillFrontmatter("---\nname: Bad Name\ndescription: Invalid\n---\n")).toBe(
      false,
    );
    expect(hasValidSkillFrontmatter("")).toBe(false);
    expect(hasValidSkillFrontmatter(null)).toBe(false);
  });

  it("loads SKILL.md with UTF-8 BOM and leading blank lines", async () => {
    const content =
      "\uFEFF\n\r\n---\r\nname: bom-test\r\ndescription: Handles BOM cleanly.\r\n---\r\n# Body\n";
    const workspace = {
      async walk({
        path,
        onEntry,
      }: {
        path: string;
        onEntry: (entry: { name: string; path: string }) => void;
      }) {
        if (path === ".agents/skills") {
          onEntry({ name: "SKILL.md", path: ".agents/skills/bom-test/SKILL.md" });
        }
      },
      async list() {
        return [];
      },
      async readText(file: string) {
        if (file === ".agents/skills/bom-test/SKILL.md") return content;
        throw new Error("ENOENT");
      },
    } as unknown as Parameters<typeof loadWorkspaceResources>[0];
    const loaded = await loadWorkspaceResources(workspace, []);
    expect(loaded.skills.map((s) => s.name)).toContain("bom-test");
  });

  it("uses English descriptions in bundled mcp.presets.json", () => {
    const descriptions = Object.values(mcpPresets.mcpServers).map((entry) => entry.description);
    expect(descriptions.length).toBeGreaterThanOrEqual(3);
    for (const description of descriptions) {
      expect(description).not.toMatch(/Server MCP lokal|Bridge ke Laptop|sekunder|HP worker/i);
    }
  });

  it("ships dark-mode Snippet Vault, mobile A/B Compare, and Setup Wizard CSS", () => {
    const css = readFileSync("src/ui/styles.css", "utf8");
    expect(css).toContain(".pungoe-agent-root .snippet-vault");
    expect(css).toContain(".pungoe-agent-root .snippet-form textarea");
    expect(css).toContain(".pungoe-agent-root .ab-compare-grid");
    expect(css).toContain("grid-template-columns: 1fr !important");
    expect(css).toContain(".pungoe-agent-root .setup-wizard");
  });
});
