/**
 * Skill Harvester (#78): turn a verified multi-step fix into a reviewable SKILL.md draft.
 *
 * Harvesting is deliberately a two-phase flow:
 * 1. `proposeSkillDraft` redacts secrets, normalizes the fix inputs, and renders a clean
 *    SKILL.md (frontmatter + Triggers / Commands / Pitfalls / Verification sections).
 * 2. `saveSkillDraft` (or `SkillHarvester.save`) refuses to call the injected writer until
 *    the caller explicitly passes `approved: true`. Drafts never auto-save.
 */
import { redactSecrets } from "../platform/secretRedaction";

export const SKILL_HARVESTER_SKILLS_ROOT = ".agents/skills";
export const SKILL_FRONTMATTER_DELIMITER = "---";
export const SKILL_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
export const MAX_SKILL_NAME_CHARS = 64;
export const MAX_SKILL_DESCRIPTION_CHARS = 300;
export const MAX_SKILL_TITLE_CHARS = 120;
export const MAX_SKILL_DRAFT_CHARS = 32_000;

export type SkillFrontmatter = {
  name: string;
  description: string;
  [key: string]: string;
};

export type SkillFrontmatterValidation = {
  ok: boolean;
  valid: boolean;
  errors: string[];
  frontmatter: SkillFrontmatter;
  body: string;
};

export type SkillHarvestStep =
  | string
  | {
      command?: string;
      summary?: string;
      description?: string;
    };

export type SkillHarvestInput = {
  /** Human-readable title, e.g. "Fix Android Gradle cache after SDK upgrade". */
  title: string;
  /** Optional kebab-case skill name; derived from `title` when omitted. */
  name?: string;
  description?: string;
  triggers?: readonly string[];
  commands?: readonly string[];
  pitfalls?: readonly string[];
  verification?: string | readonly string[];
  /** Optional multi-step fix list; string items or `{command, summary}` objects. */
  steps?: readonly SkillHarvestStep[];
  /** Explicitly mark the fix as verified. `false` rejects harvesting. */
  verified?: boolean;
  /** Must be explicitly `true` before the draft can be saved. */
  approved?: boolean;
};

export type SkillDraftInput = SkillHarvestInput;

export type SkillDraft = {
  name: string;
  title: string;
  description: string;
  triggers: string[];
  commands: string[];
  pitfalls: string[];
  verification: string[];
  /** Rendered SKILL.md content (LF line endings). */
  markdown: string;
  /** Alias of `markdown`. */
  content: string;
  frontmatter: SkillFrontmatter;
  approved: boolean;
  verified: boolean;
  /** True when secret redaction changed any field. */
  redacted: boolean;
};

export type SkillWriter = (path: string, content: string) => Promise<void> | void;

export type SkillSaveOptions = {
  writer?: SkillWriter;
  path?: string;
  approved?: boolean;
  root?: string;
};

export type SkillSaveResult = {
  ok: boolean;
  saved: boolean;
  path?: string;
  message: string;
  errors?: string[];
};

function normalizeLf(value: string): string {
  return value.replace(/\r\n?/g, "\n");
}

function cleanInline(value: string, maxChars: number): string {
  return normalizeLf(value).replace(/\s+/g, " ").trim().slice(0, maxChars);
}

function cleanBlock(value: string): string {
  return normalizeLf(value).trim();
}

function listFrom(value: string | readonly string[] | undefined): string[] {
  if (value === undefined) return [];
  const items = typeof value === "string" ? [value] : value;
  return items.map((item) => (typeof item === "string" ? cleanBlock(item) : "")).filter(Boolean);
}

function dedupe(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function redactList(items: readonly string[]): { items: string[]; changed: boolean } {
  let changed = false;
  const out = items.map((item) => {
    const safe = normalizeLf(redactSecrets(item));
    if (safe !== item) changed = true;
    return safe;
  });
  return { items: out, changed };
}

function redactText(value: string): { value: string; changed: boolean } {
  const safe = normalizeLf(redactSecrets(value));
  return { value: safe, changed: safe !== value };
}

/** Convert a human title into a valid kebab-case skill name. */
export function slugifySkillTitle(title: string): string {
  const slug = normalizeLf(title)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_SKILL_NAME_CHARS)
    .replace(/-+$/g, "");
  if (!slug || !SKILL_NAME_PATTERN.test(slug)) {
    throw new Error(
      "Cannot derive a kebab-case skill name from the title; pass `name` explicitly.",
    );
  }
  return slug;
}

function parseFrontmatterLines(lines: readonly string[], body: string): SkillFrontmatterValidation {
  const errors: string[] = [];
  const frontmatter: SkillFrontmatter = { name: "", description: "" };
  const seen = new Set<string>();
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!match) {
      errors.push(`Malformed frontmatter line ${index + 2}.`);
      continue;
    }
    const key = match[1];
    const rawValue = match[2].trim();
    const value =
      /^".*"$/.test(rawValue) || /^'.*'$/.test(rawValue) ? rawValue.slice(1, -1) : rawValue;
    if (seen.has(key)) {
      errors.push(`Duplicate frontmatter key "${key}".`);
      continue;
    }
    seen.add(key);
    frontmatter[key] = value;
  }
  const name = frontmatter.name.trim();
  if (!name) {
    errors.push("Frontmatter requires a non-empty `name`.");
  } else if (!SKILL_NAME_PATTERN.test(name) || name.length > MAX_SKILL_NAME_CHARS) {
    errors.push(
      `Frontmatter \`name\` must be kebab-case (a-z, 0-9, -) and at most ${MAX_SKILL_NAME_CHARS} chars.`,
    );
  }
  const description = frontmatter.description.trim();
  if (!description) {
    errors.push("Frontmatter requires a non-empty `description`.");
  } else if (description.length > MAX_SKILL_DESCRIPTION_CHARS) {
    errors.push(
      `Frontmatter \`description\` must be at most ${MAX_SKILL_DESCRIPTION_CHARS} chars.`,
    );
  }
  if (!body.trim()) errors.push("SKILL.md body is empty.");
  return {
    ok: errors.length === 0,
    valid: errors.length === 0,
    errors,
    frontmatter: { ...frontmatter, name, description },
    body,
  };
}

/**
 * Validate and parse the YAML-ish frontmatter of a SKILL.md document.
 * Strict: the very first line must be `---` and a closing `---` line is required.
 */
export function validateSkillFrontmatter(markdown: string): SkillFrontmatterValidation {
  if (typeof markdown !== "string") {
    return {
      ok: false,
      valid: false,
      errors: ["SKILL.md must be text."],
      frontmatter: { name: "", description: "" },
      body: "",
    };
  }
  const text = normalizeLf(markdown);
  const lines = text.split("\n");
  if (lines[0] !== SKILL_FRONTMATTER_DELIMITER) {
    return {
      ok: false,
      valid: false,
      errors: ["SKILL.md must start with a `---` frontmatter delimiter on line 1."],
      frontmatter: { name: "", description: "" },
      body: text,
    };
  }
  let closing = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index] === SKILL_FRONTMATTER_DELIMITER) {
      closing = index;
      break;
    }
  }
  if (closing < 0) {
    return {
      ok: false,
      valid: false,
      errors: ["SKILL.md frontmatter is missing a closing `---` delimiter."],
      frontmatter: { name: "", description: "" },
      body: text,
    };
  }
  const body = lines.slice(closing + 1).join("\n");
  return parseFrontmatterLines(lines.slice(1, closing), body);
}

/** Alias kept for callers that prefer the shorter name. */
export const parseSkillFrontmatter = validateSkillFrontmatter;

function fencedBlock(content: string, language: string): string[] {
  const runs = content.match(/`+/g) ?? [];
  const longest = runs.reduce((max, run) => Math.max(max, run.length), 0);
  const fence = "`".repeat(Math.max(3, longest + 1));
  return [`${fence}${language}`, content, fence];
}

function renderSkillMarkdown(input: {
  name: string;
  title: string;
  description: string;
  triggers: readonly string[];
  commands: readonly string[];
  pitfalls: readonly string[];
  verification: readonly string[];
}): string {
  const lines: string[] = [
    SKILL_FRONTMATTER_DELIMITER,
    `name: ${input.name}`,
    `description: ${input.description}`,
    SKILL_FRONTMATTER_DELIMITER,
    "",
    `# ${input.title}`,
    "",
    input.description,
    "",
    "## Triggers",
    "",
    ...input.triggers.map((item) => `- ${item}`),
    "",
    "## Commands",
    "",
    ...fencedBlock(input.commands.join("\n"), "bash"),
    "",
    "## Pitfalls",
    "",
    ...(input.pitfalls.length ? input.pitfalls.map((item) => `- ${item}`) : ["- None recorded."]),
    "",
    "## Verification",
    "",
    ...(input.verification.length
      ? input.verification.map((item) => `- ${item}`)
      : ["- Re-run the failing check and confirm it passes."]),
    "",
  ];
  return lines.join("\n");
}

/**
 * Build a clean, redacted SKILL.md draft from a verified fix.
 * Throws when the input is not a verified, non-empty workflow.
 */
export function proposeSkillDraft(input: SkillHarvestInput): SkillDraft {
  if (!input || typeof input !== "object") throw new Error("Provide a fix object to harvest.");
  if (input.verified === false) {
    throw new Error("Only a verified fix can be harvested into a skill.");
  }
  const rawTitle = cleanInline(String(input.title ?? ""), MAX_SKILL_TITLE_CHARS);
  if (!rawTitle) throw new Error("A skill title is required.");
  const titleRedacted = redactText(rawTitle);
  const title = titleRedacted.value;

  const rawName = typeof input.name === "string" ? input.name.trim().toLowerCase() : "";
  const name = rawName || slugifySkillTitle(title);
  if (!SKILL_NAME_PATTERN.test(name) || name.length > MAX_SKILL_NAME_CHARS) {
    throw new Error(
      `Invalid skill name "${name}": use kebab-case (a-z, 0-9, -), max ${MAX_SKILL_NAME_CHARS} chars.`,
    );
  }

  const rawTriggers = dedupe(listFrom(input.triggers).map((item) => cleanInline(item, 160)));
  const triggersRedacted = redactList(rawTriggers);
  const triggers = triggersRedacted.items;

  const rawCommands = [...listFrom(input.commands)];
  for (const step of input.steps ?? []) {
    if (typeof step === "string") {
      if (step.trim()) rawCommands.push(cleanBlock(step));
      continue;
    }
    if (!step || typeof step !== "object") continue;
    const command = cleanBlock(String(step.command ?? ""));
    if (command) rawCommands.push(command);
    else {
      const summary = cleanInline(String(step.summary ?? step.description ?? ""), 240);
      if (summary) rawCommands.push(`# ${summary}`);
    }
  }
  const commandsClean = dedupe(rawCommands);
  const commandsRedacted = redactList(commandsClean);
  const commands = commandsRedacted.items;
  if (!commands.length) {
    throw new Error("At least one command or step is required to harvest a skill.");
  }

  const pitfallsRedacted = redactList(dedupe(listFrom(input.pitfalls)));
  const pitfalls = pitfallsRedacted.items;

  const rawVerification = Array.isArray(input.verification)
    ? input.verification.flatMap((item) => normalizeLf(String(item)).split("\n"))
    : typeof input.verification === "string"
      ? normalizeLf(input.verification).split("\n")
      : [];
  const verificationClean = dedupe(rawVerification.map((item) => cleanBlock(item)).filter(Boolean));
  const verificationRedacted = redactList(verificationClean);
  const verification = verificationRedacted.items;
  if (!verification.length && input.verified !== true) {
    throw new Error("Provide at least one verification step (or mark the fix `verified: true`).");
  }

  const fallbackDescription = triggers.length
    ? `Use when: ${triggers.join(", ")}`
    : `Verified workflow for ${title}`;
  const descriptionRedacted = redactText(
    cleanInline(input.description?.trim() || fallbackDescription, MAX_SKILL_DESCRIPTION_CHARS),
  );
  const description = descriptionRedacted.value;
  if (!description) throw new Error("A one-line skill description is required.");

  const markdown = renderSkillMarkdown({
    name,
    title,
    description,
    triggers,
    commands,
    pitfalls,
    verification,
  });
  if (markdown.length > MAX_SKILL_DRAFT_CHARS) {
    throw new Error(`SKILL.md draft exceeds ${MAX_SKILL_DRAFT_CHARS} characters.`);
  }
  const validation = validateSkillFrontmatter(markdown);
  if (!validation.valid) {
    throw new Error(`Generated SKILL.md is invalid: ${validation.errors.join(" ")}`);
  }

  const redacted =
    titleRedacted.changed ||
    descriptionRedacted.changed ||
    triggersRedacted.changed ||
    commandsRedacted.changed ||
    pitfallsRedacted.changed ||
    verificationRedacted.changed;

  return {
    name,
    title,
    description,
    triggers,
    commands,
    pitfalls,
    verification,
    markdown,
    content: markdown,
    frontmatter: validation.frontmatter,
    approved: input.approved === true,
    verified: true,
    redacted,
  };
}

export const harvestSkill = proposeSkillDraft;
export const buildSkillDraft = proposeSkillDraft;
export const renderSkillDraft = proposeSkillDraft;
export const validateFrontmatter = validateSkillFrontmatter;

export function skillFilePath(name: string, root = SKILL_HARVESTER_SKILLS_ROOT): string {
  if (!SKILL_NAME_PATTERN.test(name) || name.length > MAX_SKILL_NAME_CHARS) {
    throw new Error(`Invalid skill name "${name}".`);
  }
  return `${root.replace(/\/+$/, "")}/${name}/SKILL.md`;
}

/**
 * Save a draft through the injected writer only after explicit approval.
 * Unapproved drafts return `{ ok: false, saved: false }` without touching the writer.
 */
export async function saveSkillDraft(
  draft: SkillDraft,
  options: SkillSaveOptions = {},
): Promise<SkillSaveResult> {
  if (!draft || typeof draft !== "object" || typeof draft.markdown !== "string") {
    return {
      ok: false,
      saved: false,
      message: "A valid skill draft is required.",
      errors: ["invalid draft"],
    };
  }
  if (options.approved !== true && draft.approved !== true) {
    return {
      ok: false,
      saved: false,
      message:
        "Skill draft requires explicit approved: true before saving. Review the draft first.",
      errors: ["not approved"],
    };
  }
  const validation = validateSkillFrontmatter(draft.markdown);
  if (!validation.valid) {
    return {
      ok: false,
      saved: false,
      message: `Refused to save invalid SKILL.md: ${validation.errors.join(" ")}`,
      errors: validation.errors,
    };
  }
  if (typeof options.writer !== "function") {
    return {
      ok: false,
      saved: false,
      message: "No writer callback was provided.",
      errors: ["missing writer"],
    };
  }
  const path = options.path ?? skillFilePath(validation.frontmatter.name, options.root);
  try {
    await options.writer(path, draft.markdown);
  } catch (error) {
    const reason = redactSecrets(error instanceof Error ? error.message : String(error));
    return {
      ok: false,
      saved: false,
      path,
      message: `Could not save skill draft: ${reason}`,
      errors: [reason],
    };
  }
  return {
    ok: true,
    saved: true,
    path,
    message: `Saved skill "${validation.frontmatter.name}" to ${path}. Reload resources to apply it.`,
  };
}

export class SkillHarvester {
  #writer: SkillWriter;
  #root: string;

  constructor(
    writer: SkillWriter | { writer: SkillWriter; root?: string },
    options: { root?: string } = {},
  ) {
    if (typeof writer === "function") {
      this.#writer = writer;
      this.#root = options.root ?? SKILL_HARVESTER_SKILLS_ROOT;
    } else {
      this.#writer = writer.writer;
      this.#root = writer.root ?? options.root ?? SKILL_HARVESTER_SKILLS_ROOT;
    }
  }

  propose(input: SkillHarvestInput): SkillDraft {
    return proposeSkillDraft(input);
  }

  async save(
    draft: SkillDraft,
    options: { approved?: boolean; path?: string } = {},
  ): Promise<SkillSaveResult> {
    const path = options.path ?? (draft?.name ? skillFilePath(draft.name, this.#root) : undefined);
    return saveSkillDraft(draft, {
      ...options,
      path,
      writer: this.#writer,
      root: this.#root,
    });
  }
}
