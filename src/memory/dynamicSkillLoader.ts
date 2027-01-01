/**
 * Dynamic Skill Loader (#82): trigger-keyword skill selector.
 *
 * Idle skills only receive a compact one-line index entry (name + description). Full
 * SKILL.md bodies are injected exclusively for skills whose triggers/keywords match the
 * active user prompt, and the whole injection is bounded by a total character budget.
 */
import type { PungoeWorkspace } from "../workspace/pungoeWorkspace";

export const DYNAMIC_SKILL_BUDGET_CHARS = 8_000;
export const DYNAMIC_SKILL_INDEX_FRACTION = 0.4;
export const SKILL_INDEX_LINE_MAX_CHARS = 160;
export const SKILL_BODY_MAX_CHARS = 6_000;

const STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "this",
  "that",
  "from",
  "into",
  "your",
  "you",
  "use",
  "when",
  "are",
  "not",
  "can",
  "will",
  "all",
  "any",
  "how",
  "what",
  "skill",
  "skills",
  "agent",
  "task",
  "user",
  "prompt",
  "please",
  "help",
  "about",
  "want",
  "need",
]);

export type DynamicSkillInput = {
  name?: string;
  description?: string;
  /** Full SKILL.md text (preferred). */
  content?: string;
  /** Body-only fallback when `content` is not supplied. */
  body?: string;
  triggers?: readonly string[];
  keywords?: readonly string[];
  path?: string;
};

export type DynamicSkillSource =
  | readonly DynamicSkillInput[]
  | readonly string[]
  | Record<string, string>;

export type ParsedSkill = {
  name: string;
  description: string;
  triggers: string[];
  content: string;
  body: string;
  path?: string;
};

export type SkillSelection = {
  skill: ParsedSkill;
  matched: string[];
  score: number;
};

export type ActiveSkillInjection = {
  name: string;
  content: string;
  matched: string[];
  score: number;
  truncated: boolean;
};

export type DynamicSkillPlan = {
  /** Prompt block ready to prepend/append to the active prompt. */
  prompt: string;
  /** Compact index section for idle skills (included in `prompt`). */
  index: string;
  indexLines: string[];
  /** Skills injected in full (or truncated under budget). */
  active: ActiveSkillInjection[];
  activeNames: string[];
  idleNames: string[];
  chars: number;
  budget: number;
  truncated: boolean;
};

export type DynamicSkillOptions = {
  maxChars?: number;
  budget?: number;
  indexMaxChars?: number;
  maxSkillChars?: number;
  minScore?: number;
};

function normalizeLf(value: string): string {
  return value.replace(/\r\n?/g, "\n");
}

function extractFrontmatter(content: string): {
  fields: Record<string, string>;
  listFields: Record<string, string[]>;
  body: string;
} {
  const text = normalizeLf(content);
  const lines = text.split("\n");
  if (lines[0] !== "---") return { fields: {}, listFields: {}, body: text };
  let closing = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index] === "---") {
      closing = index;
      break;
    }
  }
  if (closing < 0) return { fields: {}, listFields: {}, body: text };
  const fields: Record<string, string> = {};
  const listFields: Record<string, string[]> = {};
  let currentListKey: string | undefined;
  for (const line of lines.slice(1, closing)) {
    if (!line.trim()) continue;
    const listItem = /^\s*-\s+(.+)$/.exec(line);
    if (listItem && currentListKey) {
      const existing = listFields[currentListKey] ?? [];
      existing.push(stripQuotes(listItem[1].trim()));
      listFields[currentListKey] = existing;
      continue;
    }
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!match) {
      currentListKey = undefined;
      continue;
    }
    const key = match[1].toLowerCase();
    const rawValue = match[2].trim();
    if (!rawValue) {
      currentListKey = key;
      listFields[key] = listFields[key] ?? [];
      continue;
    }
    currentListKey = undefined;
    if (key === "triggers" || key === "keywords") {
      listFields[key] = splitInlineList(rawValue);
    } else {
      fields[key] = stripQuotes(rawValue);
    }
  }
  return { fields, listFields, body: lines.slice(closing + 1).join("\n") };
}

function stripQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function splitInlineList(raw: string): string[] {
  let value = raw.trim();
  if (value.startsWith("[") && value.endsWith("]")) value = value.slice(1, -1);
  return value
    .split(",")
    .map((item) => stripQuotes(item.trim()))
    .filter(Boolean);
}

function extractBodyTriggers(body: string): string[] {
  const lines = body.split("\n");
  const triggers: string[] = [];
  let inTriggers = false;
  for (const line of lines) {
    if (/^#{1,6}\s+/.test(line)) {
      inTriggers = /^##\s+triggers?\s*$/i.test(line.trim());
      continue;
    }
    if (!inTriggers) continue;
    const item = /^\s*[-*]\s+(.+)$/.exec(line);
    if (!item) continue;
    const value = stripQuotes(item[1].trim());
    if (value) triggers.push(value);
  }
  return triggers;
}

function deriveDescription(body: string, name: string): string {
  for (const line of body.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("-") || trimmed.startsWith("```"))
      continue;
    return trimmed.replace(/\s+/g, " ").slice(0, 200);
  }
  return `Skill ${name}`;
}

function normalizeTriggerList(values: readonly string[] | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values ?? []) {
    if (typeof value !== "string") continue;
    const clean = value.replace(/\s+/g, " ").trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

/** Parse a SKILL.md document (or structured input) into name, description and triggers. */
export function parseSkillDocument(
  input: DynamicSkillInput | string,
  fallbackName = "skill",
): ParsedSkill {
  const raw: DynamicSkillInput = typeof input === "string" ? { content: input } : (input ?? {});
  const contentRaw =
    typeof raw.content === "string" ? raw.content : typeof raw.body === "string" ? raw.body : "";
  const content = normalizeLf(contentRaw);
  const { fields, listFields, body } = extractFrontmatter(content);
  const pathName =
    typeof raw.path === "string" ? raw.path.split("/").filter(Boolean).slice(-2, -1)[0] : undefined;
  const name =
    (raw.name ?? fields.name ?? pathName ?? fallbackName)
      .toString()
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "") || fallbackName;
  const description = (raw.description ?? fields.description ?? deriveDescription(body, name))
    .toString()
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
  const triggers = normalizeTriggerList([
    ...(raw.triggers ?? []),
    ...(raw.keywords ?? []),
    ...(listFields.triggers ?? []),
    ...(listFields.keywords ?? []),
    ...extractBodyTriggers(body),
  ]);
  const fullContent =
    content ||
    `---\nname: ${name}\ndescription: ${description}\n---\n\n${
      typeof raw.body === "string" ? normalizeLf(raw.body).trim() : ""
    }\n`;
  return {
    name,
    description: description || `Skill ${name}`,
    triggers,
    content: fullContent,
    body: body.trim(),
    ...(typeof raw.path === "string" ? { path: raw.path } : {}),
  };
}

function normalizeSkillInputs(skills: DynamicSkillSource | undefined): ParsedSkill[] {
  if (!skills) return [];
  if (Array.isArray(skills)) {
    return skills.map((entry, index) =>
      typeof entry === "string"
        ? parseSkillDocument(entry, `skill-${index + 1}`)
        : parseSkillDocument(entry, `skill-${index + 1}`),
    );
  }
  if (typeof skills === "object") {
    return Object.entries(skills as Record<string, string>).map(([name, content]) =>
      parseSkillDocument({ name, content }),
    );
  }
  return [];
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeKeyword(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function keywordMatches(prompt: string, keyword: string): boolean {
  const normalized = normalizeKeyword(keyword);
  if (!normalized) return false;
  const parts = normalized.split(" ").map(escapeRegExp);
  const pattern = `(?:^|[^a-z0-9_])${parts.join("[\\s_-]+")}(?:$|[^a-z0-9_])`;
  try {
    return new RegExp(pattern, "i").test(prompt);
  } catch {
    return false;
  }
}

function fallbackNameTriggers(skill: ParsedSkill): string[] {
  const tokens = skill.name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 3 && !STOPWORDS.has(token));
  return normalizeTriggerList(tokens);
}

/** Score how strongly a skill's triggers match the active user prompt. */
export function scoreSkillMatch(
  skill: ParsedSkill,
  userPrompt: string,
): { matched: string[]; score: number } {
  const prompt = typeof userPrompt === "string" ? userPrompt : "";
  if (!prompt.trim()) return { matched: [], score: 0 };
  const triggers = skill.triggers.length ? skill.triggers : fallbackNameTriggers(skill);
  const matched: string[] = [];
  let score = 0;
  const seen = new Set<string>();
  for (const trigger of triggers) {
    const key = normalizeKeyword(trigger);
    if (!key || seen.has(key)) continue;
    if (!keywordMatches(prompt, trigger)) continue;
    seen.add(key);
    matched.push(trigger);
    const words = key.split(" ").length;
    score += Math.max(1, words * 2) + Math.min(3, Math.floor(trigger.length / 8));
  }
  return { matched, score };
}

export const matchSkillTriggers = scoreSkillMatch;

/** Select only the skills whose triggers match the active prompt, ranked by score. */
export function selectTriggeredSkills(
  skills: DynamicSkillSource,
  userPrompt: string,
  options: DynamicSkillOptions = {},
): SkillSelection[] {
  const minScore = options.minScore ?? 1;
  return normalizeSkillInputs(skills)
    .map((skill) => {
      const { matched, score } = scoreSkillMatch(skill, userPrompt);
      return { skill, matched, score };
    })
    .filter((entry) => entry.score >= minScore)
    .sort((a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name));
}

export function renderSkillIndexLine(
  skill: ParsedSkill,
  maxChars = SKILL_INDEX_LINE_MAX_CHARS,
): string {
  const line = `- ${skill.name}: ${skill.description}`.replace(/\s+/g, " ").trim();
  if (line.length <= maxChars) return line;
  return `${line.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

export const buildSkillIndexLine = renderSkillIndexLine;

/** Build the index + active injections while respecting the total character budget. */
export function buildDynamicSkillPrompt(
  skills: DynamicSkillSource,
  userPrompt: string,
  options: DynamicSkillOptions = {},
): DynamicSkillPlan {
  const parsed = normalizeSkillInputs(skills).sort((a, b) => a.name.localeCompare(b.name));
  const requestedBudget = Math.floor(
    options.maxChars ?? options.budget ?? DYNAMIC_SKILL_BUDGET_CHARS,
  );
  const budget = Math.max(0, Number.isFinite(requestedBudget) ? requestedBudget : 0);
  const allSelections = parsed
    .map((skill) => {
      const { matched, score } = scoreSkillMatch(skill, userPrompt);
      return { skill, matched, score };
    })
    .filter((entry) => entry.score >= (options.minScore ?? 1))
    .sort((a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name));
  const selectionByName = new Map(allSelections.map((entry) => [entry.skill.name, entry]));
  const idleSkills = parsed.filter((skill) => !selectionByName.has(skill.name));
  let truncated = false;

  if (budget === 0) {
    return {
      prompt: "",
      index: "",
      indexLines: [],
      active: [],
      activeNames: [],
      idleNames: idleSkills.map((skill) => skill.name),
      chars: 0,
      budget: 0,
      truncated: parsed.length > 0,
    };
  }

  const indexLines = idleSkills.map((skill) => renderSkillIndexLine(skill));
  const indexBudget = Math.min(
    budget,
    Math.max(
      0,
      Math.floor(
        options.indexMaxChars ??
          Math.min(budget, Math.floor(budget * DYNAMIC_SKILL_INDEX_FRACTION)),
      ),
    ),
  );
  const indexPath = "## Skill index";
  const includedIndexLines: string[] = [];
  let indexSection = "";
  if (indexLines.length && indexBudget > 0) {
    let used = indexPath.length;
    for (const line of indexLines) {
      const separator = includedIndexLines.length ? 1 : 0;
      if (used + separator + line.length > indexBudget) {
        truncated = true;
        break;
      }
      includedIndexLines.push(line);
      used += separator + line.length;
    }
    if (includedIndexLines.length) {
      indexSection = `${indexPath}\n${includedIndexLines.join("\n")}`;
    }
  } else if (indexLines.length && indexBudget <= 0) {
    truncated = true;
  }

  const indexJoin = indexSection ? 2 : 0;
  let remaining = Math.max(0, budget - indexSection.length - indexJoin);
  const active: ActiveSkillInjection[] = [];
  for (const selection of allSelections) {
    const header = `## Active skill: ${selection.skill.name}`;
    const separator = active.length ? 2 : 0;
    const maxContentChars = Math.max(0, options.maxSkillChars ?? SKILL_BODY_MAX_CHARS);
    const desiredContent = selection.skill.content.slice(0, maxContentChars);
    const marker = "\n…[skill truncated]";
    const required = separator + (active.length ? header.length + 1 : header.length + 1);
    if (remaining <= required) {
      truncated = true;
      continue;
    }
    const contentBudget = remaining - required;
    let content = desiredContent;
    let skillTruncated = selection.skill.content.length > maxContentChars;
    if (content.length > contentBudget) {
      if (contentBudget <= marker.length + 8) {
        truncated = true;
        continue;
      }
      content = `${content.slice(0, Math.max(0, contentBudget - marker.length)).trimEnd()}${marker}`;
      skillTruncated = true;
    }
    if (skillTruncated) truncated = true;
    const block = `${active.length ? "\n\n" : ""}${header}\n${content}`;
    if (block.length > remaining) {
      truncated = true;
      continue;
    }
    remaining -= block.length;
    active.push({
      name: selection.skill.name,
      content,
      matched: selection.matched,
      score: selection.score,
      truncated: skillTruncated,
    });
  }

  let prompt = indexSection;
  for (const entry of active) {
    const header = `## Active skill: ${entry.name}`;
    const block = `${header}\n${entry.content}`;
    if (!prompt) prompt = block;
    else if (prompt.length + 2 + block.length <= budget) prompt = `${prompt}\n\n${block}`;
    else {
      // Safety net: should be unreachable because active blocks were budgeted above.
      const room = budget - prompt.length - 2;
      if (room > 0) {
        prompt = `${prompt}\n\n${block.slice(0, room)}`;
        truncated = true;
      }
      break;
    }
  }
  if (prompt.length > budget) {
    prompt = prompt.slice(0, budget);
    truncated = true;
  }

  return {
    prompt,
    index: indexSection,
    indexLines: includedIndexLines,
    active,
    activeNames: active.map((entry) => entry.name),
    idleNames: idleSkills.map((skill) => skill.name),
    chars: prompt.length,
    budget,
    truncated,
  };
}

/** Aliases used across callers. */
export const planDynamicSkills = buildDynamicSkillPrompt;
export const planSkillInjection = buildDynamicSkillPrompt;
export const buildSkillInjection = buildDynamicSkillPrompt;
export const buildSkillPrompt = buildDynamicSkillPrompt;
export const selectSkills = selectTriggeredSkills;
export const parseSkill = parseSkillDocument;

/** Load SKILL.md files from `.agents/skills` when a workspace is available. */
export async function loadWorkspaceSkills(
  workspace: Pick<PungoeWorkspace, "list" | "readText">,
  root = ".agents/skills",
): Promise<ParsedSkill[]> {
  try {
    const entries = await workspace.list(root);
    const skills: ParsedSkill[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory) continue;
      const path = `${root}/${entry.name}/SKILL.md`;
      try {
        const content = await workspace.readText(path);
        skills.push(parseSkillDocument({ name: entry.name, path, content }));
      } catch {
        // Skip unreadable skill directories.
      }
    }
    return skills.sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}
