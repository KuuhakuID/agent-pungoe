/**
 * Skill Synthesizer (Hermes closed-loop): create/update/curate skills in
 * `.agents/skills/<name>/SKILL.md` from completed workflows.
 *
 * The upstream loader already discovers `.agents/skills` and `.pi/skills`; skills written
 * here are picked up on the next resource reload. Creation is guarded: name must be
 * kebab-case, a description is required (loader ignores skills without one), and existing
 * skills are never overwritten by `create` — use `update` for those.
 */
import type { PungoeWorkspace } from "../workspace/pungoeWorkspace";

export const SKILLS_ROOT = ".agents/skills";
const NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const MAX_BODY_CHARS = 32_000;

export type SkillWriteResult = {
  ok: boolean;
  message: string;
  path?: string;
};

export function skillPath(name: string): string {
  return `${SKILLS_ROOT}/${name}/SKILL.md`;
}

export function renderSkillFile(input: {
  name: string;
  description: string;
  body: string;
  triggers?: string[];
}): string {
  const lines = [
    "---",
    `name: ${input.name}`,
    `description: ${input.description.trim().replace(/\s+/g, " ").slice(0, 300)}`,
    "---",
    "",
    `# ${input.name}`,
    "",
  ];
  if (input.triggers?.length) {
    lines.push("## Triggers", "", ...input.triggers.map((t) => `- ${t}`), "");
  }
  lines.push(input.body.trim().slice(0, MAX_BODY_CHARS), "");
  return lines.join("\n");
}

export class SkillSynthesizer {
  #workspace: PungoeWorkspace;

  constructor(workspace: PungoeWorkspace) {
    this.#workspace = workspace;
  }

  async exists(name: string): Promise<boolean> {
    try {
      await this.#workspace.stat(skillPath(name));
      return true;
    } catch {
      return false;
    }
  }

  async create(input: {
    name: string;
    description: string;
    body: string;
    triggers?: string[];
  }): Promise<SkillWriteResult> {
    const name = input.name.trim().toLowerCase();
    if (!NAME_PATTERN.test(name) || name.length > 64) {
      return {
        ok: false,
        message: `Invalid skill name "${input.name}": use kebab-case (a-z, 0-9, -), max 64 chars.`,
      };
    }
    if (!input.description.trim()) {
      return {
        ok: false,
        message:
          "A one-line description is required (the skill loader ignores skills without one).",
      };
    }
    if (!input.body.trim()) {
      return { ok: false, message: "Skill body is empty." };
    }
    if (await this.exists(name)) {
      return {
        ok: false,
        message: `Skill "${name}" already exists at ${skillPath(name)}. Use skill_update to change it.`,
      };
    }
    const path = skillPath(name);
    await this.#workspace.createDirectory(`${SKILLS_ROOT}/${name}`);
    await this.#workspace.writeText(path, renderSkillFile({ ...input, name }));
    return {
      ok: true,
      message: `Created skill "${name}" at ${path}. It loads on the next /reload.`,
      path,
    };
  }

  async update(
    name: string,
    input: { description?: string; body: string; triggers?: string[] },
  ): Promise<SkillWriteResult> {
    const clean = name.trim().toLowerCase();
    const path = skillPath(clean);
    if (!(await this.exists(clean))) {
      return {
        ok: false,
        message: `Skill "${clean}" does not exist at ${path}. Use skill_create first.`,
      };
    }
    if (!input.body.trim()) return { ok: false, message: "Skill body is empty." };
    let description = input.description?.trim();
    if (!description) {
      // Keep the existing description from frontmatter.
      try {
        const existing = await this.#workspace.readText(path);
        const match = /^description:\s*(.+)$/m.exec(existing);
        description = match?.[1]?.trim();
      } catch {
        description = undefined;
      }
    }
    if (!description) {
      return { ok: false, message: "No description given and none found in the existing skill." };
    }
    await this.#workspace.writeText(
      path,
      renderSkillFile({ name: clean, description, body: input.body, triggers: input.triggers }),
    );
    return { ok: true, message: `Updated skill "${clean}" at ${path}. Reload to apply.`, path };
  }

  /** List skill names in the project skills root (cheap directory read). */
  async list(): Promise<string[]> {
    try {
      const entries = await this.#workspace.list(SKILLS_ROOT);
      return entries
        .filter((entry) => entry.isDirectory)
        .map((entry) => entry.name)
        .sort();
    } catch {
      return [];
    }
  }
}
