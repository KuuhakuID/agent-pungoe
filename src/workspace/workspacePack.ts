/**
 * Workspace Pack (#109): portable JSON bundle for AGENTS.md, skills, prompts, MCP presets
 * and safe command snippets.
 *
 * Format is a strict, deterministic JSON document with a format/version header:
 *
 *   {
 *     "format": "sovereign-workspace-pack",
 *     "version": 1,
 *     "exportedAt": "2026-01-01T00:00:00.000Z",
 *     "agents": "# AGENTS.md\n...",
 *     "skills": [{ "name": "demo-skill", "content": "---\nname: demo-skill\n..." }],
 *     "prompts": [{ "name": "review", "content": "..." }],
 *     "mcpPresets": { "mcpServers": { ... } },
 *     "snippets": [{ "title": "Install", "template": "adb shell pm install -r {{pkg}}" }]
 *   }
 *
 * Secrets are redacted by default on both serialization and parsing. Callers can opt out
 * with `{ redact: false }`, but shared packs should never carry credentials.
 */
import {
  MAX_SKILL_NAME_CHARS as SKILL_HARVESTER_MAX_NAME_CHARS,
  SKILL_NAME_PATTERN,
  validateSkillFrontmatter,
} from "../memory/skillHarvester";
import { redactSecrets } from "../platform/secretRedaction";

export const WORKSPACE_PACK_FORMAT = "sovereign-workspace-pack";
export const WORKSPACE_PACK_MAGIC = WORKSPACE_PACK_FORMAT;
export const WORKSPACE_PACK_VERSION = 1;

export const MAX_WORKSPACE_PACK_CHARS = 256_000;
export const MAX_AGENTS_CHARS = 32_000;
export const MAX_WORKSPACE_AGENTS_CHARS = MAX_AGENTS_CHARS;
export const MAX_SKILLS = 50;
export const MAX_SKILL_CHARS = 32_000;
export const MAX_SKILL_NAME_CHARS = SKILL_HARVESTER_MAX_NAME_CHARS;
export const MAX_PROMPTS = 100;
export const MAX_PROMPT_CHARS = 16_000;
export const MAX_PROMPT_NAME_CHARS = 64;
export const MAX_SNIPPETS = 100;
export const MAX_SNIPPET_CHARS = 4_000;
export const MAX_SNIPPET_TITLE_CHARS = 120;
export const MAX_MCP_PRESETS_CHARS = 32_000;
export const MAX_MCP_SERVERS = 50;
export const MAX_MCP_URL_CHARS = 2_048;
export const MAX_MCP_ARG_CHARS = 1_024;
export const MAX_MCP_ARGS = 64;
export const MAX_MCP_TEXT_CHARS = 2_000;
export const MAX_EXPORTED_AT_CHARS = 64;

export const PROMPT_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
export const SNIPPET_SUPPORTED_VARIABLES = ["pkg", "port"] as const;

export const WORKSPACE_PACK_FILES = [
  "AGENTS.md",
  "skills",
  "prompts",
  "mcp.presets.json",
  "snippets.json",
] as const;

export type McpPresetTransport = "http" | "stdio-via-alpine-bridge" | "sse";
export type SnippetVariableName = (typeof SNIPPET_SUPPORTED_VARIABLES)[number];

export type WorkspaceSkill = {
  readonly name: string;
  readonly content: string;
};

export type WorkspacePrompt = {
  readonly name: string;
  readonly content: string;
};

export type WorkspaceSnippet = {
  readonly title?: string;
  readonly template: string;
};

export type WorkspaceMcpPresetEntry = {
  readonly transport?: McpPresetTransport;
  readonly url?: string;
  readonly command?: string;
  readonly args?: readonly string[];
  readonly enabled?: boolean;
  readonly description?: string;
  readonly category?: string;
  readonly useAlpineRelayOnCorsError?: boolean;
};

export type WorkspaceMcpBridge = {
  readonly alpineLocalHttpPort?: number;
  readonly autoStart?: boolean;
};

export type WorkspaceMcpPresets = {
  readonly bridge?: WorkspaceMcpBridge;
  readonly mcpServers?: Readonly<Record<string, WorkspaceMcpPresetEntry>>;
};

export type WorkspacePack = {
  readonly format: typeof WORKSPACE_PACK_FORMAT;
  readonly version: typeof WORKSPACE_PACK_VERSION;
  readonly exportedAt?: string;
  readonly agents: string;
  readonly skills: readonly WorkspaceSkill[];
  readonly prompts: readonly WorkspacePrompt[];
  readonly mcpPresets: WorkspaceMcpPresets;
  readonly snippets: readonly WorkspaceSnippet[];
};

export type WorkspacePackWithAliases = WorkspacePack & {
  readonly agentsMd: string;
  readonly "AGENTS.md": string;
};

export type WorkspaceSkillInput = {
  readonly name?: unknown;
  readonly content?: unknown;
  readonly markdown?: unknown;
};

export type WorkspacePromptInput = {
  readonly name?: unknown;
  readonly content?: unknown;
  readonly markdown?: unknown;
};

export type WorkspaceSnippetInput = {
  readonly title?: unknown;
  readonly template?: unknown;
  readonly [key: string]: unknown;
};

export type WorkspacePackInput = {
  readonly format?: unknown;
  readonly version?: unknown;
  readonly exportedAt?: string;
  readonly agents?: unknown;
  readonly agentsMd?: unknown;
  readonly AGENTS?: unknown;
  readonly "AGENTS.md"?: unknown;
  readonly skills?: unknown;
  readonly prompts?: unknown;
  readonly mcpPresets?: unknown;
  readonly presets?: unknown;
  readonly "mcp.presets.json"?: unknown;
  readonly snippets?: unknown;
};

export type WorkspacePackOptions = {
  /** Redact secrets in serialized or parsed output (default: true). */
  readonly redact?: boolean;
  /** Alias for `redact`. */
  readonly redactSecrets?: boolean;
  /** Optional pack size cap override (never above the built-in maximum). */
  readonly maxChars?: number;
  /** Optional deterministic export timestamp; omitted unless supplied. */
  readonly exportedAt?: string;
  /** Pretty-print serialized JSON with two-space indentation (default: true). */
  readonly pretty?: boolean;
};

export type WorkspacePackParseOptions = WorkspacePackOptions;

export type WorkspacePackParseResult =
  | {
      readonly ok: true;
      readonly valid: true;
      readonly pack: WorkspacePackWithAliases;
      readonly files: Record<string, string>;
      readonly redacted: boolean;
      readonly chars: number;
      readonly bytes: number;
      readonly errors: [];
      readonly agents: string;
      readonly agentsMd: string;
      readonly skills: readonly WorkspaceSkill[];
      readonly prompts: readonly WorkspacePrompt[];
      readonly mcpPresets: WorkspaceMcpPresets;
      readonly snippets: readonly WorkspaceSnippet[];
    }
  | {
      readonly ok: false;
      readonly valid: false;
      readonly error: string;
      readonly errors: string[];
      readonly pack?: undefined;
      readonly files?: undefined;
      readonly agents?: undefined;
      readonly agentsMd?: undefined;
    };

export type WorkspacePackInspection = {
  readonly ok: boolean;
  readonly valid: boolean;
  readonly error?: string;
  readonly errors: string[];
  readonly format?: string;
  readonly version?: number;
  readonly exportedAt?: string;
  readonly chars: number;
  readonly bytes: number;
  readonly redacted: boolean;
  readonly counts: {
    readonly agents: number;
    readonly skills: number;
    readonly prompts: number;
    readonly mcpServers: number;
    readonly snippets: number;
    readonly files: number;
    readonly total: number;
  };
  readonly files: string[];
  readonly pack?: WorkspacePackWithAliases;
};

export type SnippetTemplateValidation =
  | { readonly valid: true; readonly variables: readonly SnippetVariableName[] }
  | { readonly valid: false; readonly error: string };

export type WorkspacePackWriter = (path: string, content: string) => Promise<void> | void;

export type ApplyWorkspacePackOptions = {
  /** Must be explicitly `true` before any writer call happens. */
  readonly approved?: boolean;
  readonly writer?: WorkspacePackWriter;
  /** Optional safe prefix for written paths (e.g. `.agents`). */
  readonly root?: string;
};

export type ApplyWorkspacePackResult = {
  readonly ok: boolean;
  readonly applied: boolean;
  readonly saved: boolean;
  readonly files: string[];
  readonly written: number;
  readonly message: string;
  readonly errors?: string[];
};

type RedactionState = {
  redacted: boolean;
};

type BuildMode = {
  readonly strict: boolean;
  readonly normalizeLfText: boolean;
  readonly redact: boolean;
  readonly sort: boolean;
  readonly exportedAtOverride?: string;
};

type RawRecord = Record<string, unknown>;

const PACK_KEYS = new Set([
  "format",
  "version",
  "exportedAt",
  "agents",
  "agentsMd",
  "AGENTS",
  "AGENTS.md",
  "skills",
  "prompts",
  "mcpPresets",
  "presets",
  "mcp.presets.json",
  "snippets",
]);
const SKILL_ITEM_KEYS = new Set(["name", "content", "markdown"]);
const PROMPT_ITEM_KEYS = new Set(["name", "content", "markdown"]);
const SNIPPET_ITEM_KEYS = new Set(["title", "template"]);
const MCP_TOP_KEYS = new Set(["bridge", "mcpServers"]);
const MCP_BRIDGE_KEYS = new Set(["alpineLocalHttpPort", "autoStart"]);
const MCP_ENTRY_KEYS = new Set([
  "transport",
  "url",
  "command",
  "args",
  "enabled",
  "description",
  "category",
  "useAlpineRelayOnCorsError",
]);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MCP_TRANSPORTS = new Set(["http", "stdio-via-alpine-bridge", "sse"]);
const MCP_SERVER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SNIPPET_VARIABLE_NAME = /^[A-Za-z][A-Za-z0-9_]*$/;

function invalid(message: string): never {
  throw new Error(message);
}

function isPlainRecord(value: unknown): value is RawRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function hasOwn(record: RawRecord, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function hasUnsafeControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f)
      return true;
  }
  return false;
}

function normalizeLf(value: string): string {
  return value.replace(/\r\n?/g, "\n");
}

function normalizeTitle(value: string): string {
  return normalizeLf(value).replace(/\s+/g, " ").trim();
}

function compareNames(left: { name: string }, right: { name: string }): number {
  if (left.name < right.name) return -1;
  if (left.name > right.name) return 1;
  return 0;
}

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (
      code >= 0xd800 &&
      code <= 0xdbff &&
      index + 1 < value.length &&
      value.charCodeAt(index + 1) >= 0xdc00 &&
      value.charCodeAt(index + 1) <= 0xdfff
    ) {
      bytes += 4;
      index += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function shouldRedact(options: WorkspacePackOptions): boolean {
  return options.redact ?? options.redactSecrets ?? true;
}

function packLimit(options: WorkspacePackOptions): number {
  const requested = options.maxChars;
  if (typeof requested === "number" && Number.isFinite(requested) && requested > 0) {
    return Math.min(Math.floor(requested), MAX_WORKSPACE_PACK_CHARS);
  }
  return MAX_WORKSPACE_PACK_CHARS;
}

function applyRedaction(value: string, mode: BuildMode, state: RedactionState): string {
  if (!mode.redact) return value;
  const safe = redactSecrets(value);
  if (safe !== value) state.redacted = true;
  return safe;
}

function assertNoForbiddenKeys(record: RawRecord, label: string): void {
  for (const key of Object.keys(record)) {
    if (FORBIDDEN_KEYS.has(key)) invalid(`${label} contains forbidden field "${key}".`);
  }
}

function assertKnownKeys(
  record: RawRecord,
  allowed: ReadonlySet<string>,
  label: string,
  strict: boolean,
): void {
  for (const key of Object.keys(record)) {
    if (FORBIDDEN_KEYS.has(key)) invalid(`${label} contains forbidden field "${key}".`);
    if (strict && !allowed.has(key)) invalid(`${label} contains unknown field "${key}".`);
  }
}

function assertSafeText(
  value: unknown,
  label: string,
  maxChars: number,
  allowEmpty: boolean,
): string {
  if (typeof value !== "string") invalid(`${label} must be text.`);
  if (value.includes("\0")) invalid(`${label} cannot contain NUL.`);
  if (hasUnsafeControlCharacters(value)) invalid(`${label} contains control characters.`);
  if (!allowEmpty && !value.trim()) invalid(`${label} is required.`);
  if (value.length > maxChars) invalid(`${label} exceeds ${maxChars} characters.`);
  return value;
}

function validateEntryName(name: unknown, label: string, maxChars: number): string {
  if (typeof name !== "string") invalid(`${label} must be a string.`);
  if (!name) invalid(`${label} is required.`);
  if (name.length > maxChars) invalid(`${label} must be at most ${maxChars} characters.`);
  if (name.startsWith(".")) invalid(`${label} cannot start with a dot.`);
  if (name.startsWith("/") || /^[A-Za-z]:/.test(name)) invalid(`${label} must be a relative name.`);
  if (name.includes("/") || name.includes("\\") || name.includes("..") || name.includes("\0"))
    invalid(`${label} cannot contain path separators or traversal segments.`);
  if (hasControlCharacters(name)) invalid(`${label} contains control characters.`);
  return name;
}

function validateSkillName(name: unknown, index: number): string {
  const label = `Skill ${index + 1} name`;
  const value = validateEntryName(name, label, MAX_SKILL_NAME_CHARS);
  if (!SKILL_NAME_PATTERN.test(value))
    invalid(
      `Invalid skill name "${value}": use kebab-case (a-z, 0-9, -), max ${MAX_SKILL_NAME_CHARS} chars.`,
    );
  return value;
}

function validatePromptName(name: unknown, index: number): string {
  const label = `Prompt ${index + 1} name`;
  const value = validateEntryName(name, label, MAX_PROMPT_NAME_CHARS);
  if (!PROMPT_NAME_PATTERN.test(value) || value.endsWith("."))
    invalid(
      `Invalid prompt name "${value}": use lowercase letters, numbers, dots, underscores and hyphens.`,
    );
  return value;
}

function validateExportedAt(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") invalid("exportedAt must be an ISO timestamp string.");
  const trimmed = value.trim();
  if (!trimmed) invalid("exportedAt must not be empty.");
  if (trimmed.length > MAX_EXPORTED_AT_CHARS)
    invalid(`exportedAt must be at most ${MAX_EXPORTED_AT_CHARS} characters.`);
  if (hasControlCharacters(trimmed)) invalid("exportedAt contains control characters.");
  return trimmed;
}

function normalizeAgents(raw: unknown, mode: BuildMode, state: RedactionState): string {
  if (raw === undefined) return "";
  if (typeof raw !== "string") invalid("AGENTS.md must be text.");
  const normalized = mode.normalizeLfText ? normalizeLf(raw) : raw;
  const safe = applyRedaction(normalized, mode, state);
  return assertSafeText(safe, "AGENTS.md", MAX_AGENTS_CHARS, true);
}

function normalizeSkills(raw: unknown, mode: BuildMode, state: RedactionState): WorkspaceSkill[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) invalid("Workspace pack skills must be an array.");
  if (raw.length > MAX_SKILLS) invalid(`Workspace pack supports at most ${MAX_SKILLS} skills.`);
  const seen = new Set<string>();
  const skills: WorkspaceSkill[] = [];
  for (const [index, item] of raw.entries()) {
    if (!isPlainRecord(item)) invalid(`Skill ${index + 1} must be an object.`);
    assertKnownKeys(item, SKILL_ITEM_KEYS, `Skill ${index + 1}`, mode.strict);
    const name = validateSkillName(item.name, index);
    if (seen.has(name)) invalid(`Duplicate skill name "${name}".`);
    const rawContent = item.content !== undefined ? item.content : item.markdown;
    if (typeof rawContent !== "string") invalid(`Skill "${name}" content must be text.`);
    const normalized = mode.normalizeLfText ? normalizeLf(rawContent) : rawContent;
    const content = applyRedaction(normalized, mode, state);
    assertSafeText(content, `Skill "${name}"`, MAX_SKILL_CHARS, true);
    const validation = validateSkillFrontmatter(content);
    if (!validation.valid)
      invalid(`Invalid SKILL.md for "${name}": ${validation.errors.join(" ")}`);
    if (validation.frontmatter.name !== name)
      invalid(`Skill "${name}" frontmatter name "${validation.frontmatter.name}" does not match.`);
    seen.add(name);
    skills.push({ name, content });
  }
  if (mode.sort) skills.sort(compareNames);
  return skills;
}

function normalizePrompts(raw: unknown, mode: BuildMode, state: RedactionState): WorkspacePrompt[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) invalid("Workspace pack prompts must be an array.");
  if (raw.length > MAX_PROMPTS) invalid(`Workspace pack supports at most ${MAX_PROMPTS} prompts.`);
  const seen = new Set<string>();
  const prompts: WorkspacePrompt[] = [];
  for (const [index, item] of raw.entries()) {
    if (!isPlainRecord(item)) invalid(`Prompt ${index + 1} must be an object.`);
    assertKnownKeys(item, PROMPT_ITEM_KEYS, `Prompt ${index + 1}`, mode.strict);
    const name = validatePromptName(item.name, index);
    if (seen.has(name)) invalid(`Duplicate prompt name "${name}".`);
    const rawContent = item.content !== undefined ? item.content : item.markdown;
    if (typeof rawContent !== "string") invalid(`Prompt "${name}" content must be text.`);
    const normalized = mode.normalizeLfText ? normalizeLf(rawContent) : rawContent;
    const content = applyRedaction(normalized, mode, state);
    assertSafeText(content, `Prompt "${name}"`, MAX_PROMPT_CHARS, false);
    seen.add(name);
    prompts.push({ name, content });
  }
  if (mode.sort) prompts.sort(compareNames);
  return prompts;
}

function validateMcpServerId(id: string): void {
  if (!id) invalid("MCP server id is required.");
  if (id.length > 64) invalid(`MCP server id "${id}" must be at most 64 characters.`);
  if (FORBIDDEN_KEYS.has(id)) invalid(`MCP server id "${id}" is forbidden.`);
  if (id.startsWith(".") || id.includes("/") || id.includes("\\") || id.includes(".."))
    invalid(`MCP server id "${id}" contains unsafe path characters.`);
  if (hasControlCharacters(id)) invalid(`MCP server id "${id}" contains control characters.`);
  if (!MCP_SERVER_ID_PATTERN.test(id))
    invalid(`Invalid MCP server id "${id}": use letters, numbers, dots, underscores and hyphens.`);
}

function parseUrlForValidation(value: string): URL | undefined {
  const candidate = value.replace(/\[REDACTED[^\]]*\]/g, "redacted");
  try {
    return new URL(candidate);
  } catch {
    return undefined;
  }
}

function validateMcpUrl(value: unknown, id: string): string {
  if (typeof value !== "string") invalid(`MCP preset "${id}" url must be text.`);
  const trimmed = value.trim();
  if (!trimmed) invalid(`MCP preset "${id}" url must not be empty.`);
  if (trimmed.length > MAX_MCP_URL_CHARS)
    invalid(`MCP preset "${id}" url exceeds ${MAX_MCP_URL_CHARS} characters.`);
  if (hasControlCharacters(trimmed)) invalid(`MCP preset "${id}" url contains control characters.`);
  const parsed = parseUrlForValidation(trimmed);
  if (!parsed) invalid(`MCP preset "${id}" url must be a valid URL.`);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
    invalid(`MCP preset "${id}" url must use http or https.`);
  if (parsed.username || parsed.password)
    invalid(`MCP preset "${id}" url cannot contain credentials.`);
  return trimmed;
}

function normalizeMcpBridge(raw: unknown, mode: BuildMode): WorkspaceMcpBridge {
  if (!isPlainRecord(raw)) invalid("MCP presets bridge must be an object.");
  assertKnownKeys(raw, MCP_BRIDGE_KEYS, "MCP presets bridge", mode.strict);
  const bridge: { alpineLocalHttpPort?: number; autoStart?: boolean } = {};
  if (raw.alpineLocalHttpPort !== undefined) {
    const port = raw.alpineLocalHttpPort;
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65_535)
      invalid("MCP bridge alpineLocalHttpPort must be a whole number from 1 to 65535.");
    bridge.alpineLocalHttpPort = port;
  }
  if (raw.autoStart !== undefined) {
    if (typeof raw.autoStart !== "boolean") invalid("MCP bridge autoStart must be a boolean.");
    bridge.autoStart = raw.autoStart;
  }
  return bridge;
}

function normalizeMcpArgs(
  raw: unknown,
  id: string,
  mode: BuildMode,
  state: RedactionState,
): string[] {
  if (!Array.isArray(raw)) invalid(`MCP preset "${id}" args must be an array.`);
  if (raw.length > MAX_MCP_ARGS)
    invalid(`MCP preset "${id}" supports at most ${MAX_MCP_ARGS} arguments.`);
  const args: string[] = [];
  for (const [index, item] of raw.entries()) {
    if (typeof item !== "string") invalid(`MCP preset "${id}" argument ${index + 1} must be text.`);
    if (item.includes("\0"))
      invalid(`MCP preset "${id}" argument ${index + 1} cannot contain NUL.`);
    if (hasControlCharacters(item))
      invalid(`MCP preset "${id}" argument ${index + 1} contains control characters.`);
    if (item.length > MAX_MCP_ARG_CHARS)
      invalid(`MCP preset "${id}" argument ${index + 1} exceeds ${MAX_MCP_ARG_CHARS} characters.`);
    args.push(applyRedaction(item, mode, state));
  }
  return args;
}

function normalizeMcpServerEntry(
  raw: unknown,
  id: string,
  mode: BuildMode,
  state: RedactionState,
): WorkspaceMcpPresetEntry {
  if (!isPlainRecord(raw)) invalid(`MCP preset "${id}" must be an object.`);
  assertKnownKeys(raw, MCP_ENTRY_KEYS, `MCP preset "${id}"`, mode.strict);
  const entry: {
    transport?: McpPresetTransport;
    url?: string;
    command?: string;
    args?: string[];
    enabled?: boolean;
    description?: string;
    category?: string;
    useAlpineRelayOnCorsError?: boolean;
  } = {};
  if (raw.transport !== undefined) {
    if (typeof raw.transport !== "string" || !MCP_TRANSPORTS.has(raw.transport))
      invalid(`MCP preset "${id}" has an unsupported transport.`);
    entry.transport = raw.transport as McpPresetTransport;
  }
  if (raw.url !== undefined) {
    const url = validateMcpUrl(raw.url, id);
    entry.url = applyRedaction(url, mode, state);
  }
  if (raw.command !== undefined) {
    if (typeof raw.command !== "string") invalid(`MCP preset "${id}" command must be text.`);
    const command = raw.command.trim();
    if (!command) invalid(`MCP preset "${id}" command must not be empty.`);
    if (command.length > 512) invalid(`MCP preset "${id}" command exceeds 512 characters.`);
    if (hasControlCharacters(command))
      invalid(`MCP preset "${id}" command contains control characters.`);
    entry.command = applyRedaction(command, mode, state);
  }
  if (raw.args !== undefined) entry.args = normalizeMcpArgs(raw.args, id, mode, state);
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== "boolean") invalid(`MCP preset "${id}" enabled must be a boolean.`);
    entry.enabled = raw.enabled;
  }
  if (raw.description !== undefined) {
    if (typeof raw.description !== "string")
      invalid(`MCP preset "${id}" description must be text.`);
    const descriptionRaw = mode.normalizeLfText ? normalizeLf(raw.description) : raw.description;
    const description = applyRedaction(descriptionRaw, mode, state);
    assertSafeText(description, `MCP preset "${id}" description`, MAX_MCP_TEXT_CHARS, true);
    entry.description = description;
  }
  if (raw.category !== undefined) {
    if (typeof raw.category !== "string") invalid(`MCP preset "${id}" category must be text.`);
    const category = raw.category.trim();
    if (category.length > 64) invalid(`MCP preset "${id}" category exceeds 64 characters.`);
    if (hasControlCharacters(category))
      invalid(`MCP preset "${id}" category contains control characters.`);
    entry.category = applyRedaction(category, mode, state);
  }
  if (raw.useAlpineRelayOnCorsError !== undefined) {
    if (typeof raw.useAlpineRelayOnCorsError !== "boolean")
      invalid(`MCP preset "${id}" useAlpineRelayOnCorsError must be a boolean.`);
    entry.useAlpineRelayOnCorsError = raw.useAlpineRelayOnCorsError;
  }
  return entry;
}

function normalizeMcpServers(
  raw: unknown,
  mode: BuildMode,
  state: RedactionState,
): Record<string, WorkspaceMcpPresetEntry> {
  if (!isPlainRecord(raw)) invalid("MCP presets mcpServers must be an object.");
  const keys = Object.keys(raw);
  if (keys.length > MAX_MCP_SERVERS)
    invalid(`MCP presets support at most ${MAX_MCP_SERVERS} servers.`);
  const servers: Record<string, WorkspaceMcpPresetEntry> = {};
  for (const id of [...keys].sort(compareStrings)) {
    validateMcpServerId(id);
    servers[id] = normalizeMcpServerEntry(raw[id], id, mode, state);
  }
  return servers;
}

function normalizeMcpPresets(
  raw: unknown,
  mode: BuildMode,
  state: RedactionState,
): WorkspaceMcpPresets {
  if (raw === undefined) return {};
  if (raw === null) invalid("MCP presets must be a JSON object.");
  let source: unknown = raw;
  if (typeof raw === "string") {
    if (raw.length > MAX_MCP_PRESETS_CHARS)
      invalid(`MCP presets exceed ${MAX_MCP_PRESETS_CHARS} characters.`);
    try {
      source = JSON.parse(raw) as unknown;
    } catch {
      invalid("MCP presets must be valid JSON.");
    }
  }
  if (!isPlainRecord(source)) invalid("MCP presets must be a JSON object.");
  assertNoForbiddenKeys(source, "MCP presets");
  for (const key of Object.keys(source)) {
    if (!MCP_TOP_KEYS.has(key)) invalid(`MCP presets contain unknown field "${key}".`);
  }
  const presets: {
    bridge?: WorkspaceMcpBridge;
    mcpServers?: Record<string, WorkspaceMcpPresetEntry>;
  } = {};
  if (source.bridge !== undefined) presets.bridge = normalizeMcpBridge(source.bridge, mode);
  if (source.mcpServers !== undefined)
    presets.mcpServers = normalizeMcpServers(source.mcpServers, mode, state);
  const serialized = JSON.stringify(presets);
  if (serialized.length > MAX_MCP_PRESETS_CHARS)
    invalid(`MCP presets exceed ${MAX_MCP_PRESETS_CHARS} characters.`);
  return presets;
}

/** Validate a command snippet template like SnippetVault, without importing TSX. */
export function validateWorkspaceSnippetTemplate(template: string): SnippetTemplateValidation {
  if (typeof template !== "string" || !template.trim())
    return { valid: false, error: "Snippet template is required." };
  if (template.includes("\0"))
    return { valid: false, error: "Snippet template cannot contain NUL." };
  if (template.length > MAX_SNIPPET_CHARS)
    return { valid: false, error: "Snippet template is too long." };
  const text = normalizeLf(template);
  const variables: SnippetVariableName[] = [];
  const pattern = /\{\{([^{}]*)\}\}/g;
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) {
    const between = text.slice(cursor, match.index);
    if (between.includes("{{") || between.includes("}}"))
      return { valid: false, error: "Snippet template has an unclosed or malformed placeholder." };
    const rawName = match[1].trim();
    if (!SNIPPET_VARIABLE_NAME.test(rawName))
      return { valid: false, error: "Use simple placeholder names like {{pkg}} or {{port}}." };
    if (!SNIPPET_SUPPORTED_VARIABLES.includes(rawName as SnippetVariableName))
      return { valid: false, error: `Unsupported snippet variable: {{${rawName}}}.` };
    const name = rawName as SnippetVariableName;
    if (!variables.includes(name)) variables.push(name);
    cursor = match.index + match[0].length;
  }
  const tail = text.slice(cursor);
  if (tail.includes("{{") || tail.includes("}}"))
    return { valid: false, error: "Snippet template has an unclosed or malformed placeholder." };
  return { valid: true, variables };
}

/** Alias mirroring SnippetVault's pure validator for callers that prefer the short name. */
export const validateSnippetTemplate = validateWorkspaceSnippetTemplate;

function normalizeSnippets(
  raw: unknown,
  mode: BuildMode,
  state: RedactionState,
): WorkspaceSnippet[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) invalid("Workspace pack snippets must be an array.");
  if (raw.length > MAX_SNIPPETS)
    invalid(`Workspace pack supports at most ${MAX_SNIPPETS} snippets.`);
  const snippets: WorkspaceSnippet[] = [];
  for (const [index, item] of raw.entries()) {
    if (!isPlainRecord(item)) invalid(`Snippet ${index + 1} must be an object.`);
    assertKnownKeys(item, SNIPPET_ITEM_KEYS, `Snippet ${index + 1}`, mode.strict);
    if (typeof item.template !== "string") invalid(`Snippet ${index + 1} template must be text.`);
    const normalizedTemplate = mode.normalizeLfText ? normalizeLf(item.template) : item.template;
    const template = applyRedaction(normalizedTemplate, mode, state);
    const validation = validateWorkspaceSnippetTemplate(template);
    if (!validation.valid) invalid(`Snippet ${index + 1}: ${validation.error}`);
    let title: string | undefined;
    if (item.title !== undefined) {
      if (typeof item.title !== "string") invalid(`Snippet ${index + 1} title must be text.`);
      if (item.title.includes("\0")) invalid(`Snippet ${index + 1} title cannot contain NUL.`);
      if (hasUnsafeControlCharacters(item.title))
        invalid(`Snippet ${index + 1} title contains control characters.`);
      const redactedTitle = applyRedaction(item.title, mode, state);
      title = normalizeTitle(redactedTitle);
      if (!title) invalid(`Snippet ${index + 1} title must be non-empty.`);
      if (title.length > MAX_SNIPPET_TITLE_CHARS)
        invalid(`Snippet ${index + 1} title exceeds ${MAX_SNIPPET_TITLE_CHARS} characters.`);
    }
    snippets.push(title === undefined ? { template } : { title, template });
  }
  return snippets;
}

function buildWorkspacePack(
  raw: unknown,
  mode: BuildMode,
): { pack: WorkspacePack; redacted: boolean } {
  if (!isPlainRecord(raw)) invalid("Workspace pack must be a JSON object.");
  const state: RedactionState = { redacted: false };
  if (mode.strict) {
    for (const key of Object.keys(raw)) {
      if (FORBIDDEN_KEYS.has(key)) invalid(`Workspace pack contains forbidden field "${key}".`);
      if (!PACK_KEYS.has(key)) invalid(`Unknown workspace pack field "${key}".`);
    }
    if (raw.format !== WORKSPACE_PACK_FORMAT)
      invalid(
        raw.format === undefined
          ? "Workspace pack is missing its format header."
          : "Unsupported workspace pack format.",
      );
    if (raw.version !== WORKSPACE_PACK_VERSION)
      invalid(
        raw.version === undefined
          ? "Workspace pack is missing its version."
          : `Unsupported workspace pack version: ${String(raw.version)}.`,
      );
  } else {
    assertNoForbiddenKeys(raw, "Workspace pack");
    if (raw.format !== undefined && raw.format !== WORKSPACE_PACK_FORMAT)
      invalid("Unsupported workspace pack format.");
    if (raw.version !== undefined && raw.version !== WORKSPACE_PACK_VERSION)
      invalid("Unsupported workspace pack version.");
  }

  const fallbackExportedAt = hasOwn(raw, "exportedAt") ? raw.exportedAt : mode.exportedAtOverride;
  const validatedExportedAt = validateExportedAt(fallbackExportedAt);
  const exportedAt =
    validatedExportedAt === undefined
      ? undefined
      : applyRedaction(validatedExportedAt, mode, state);

  let agentsSource: unknown = raw.agents;
  if (agentsSource === undefined) agentsSource = raw.agentsMd;
  if (agentsSource === undefined) agentsSource = raw.AGENTS;
  if (agentsSource === undefined) agentsSource = raw["AGENTS.md"];
  const agents = normalizeAgents(agentsSource, mode, state);

  const skills = normalizeSkills(raw.skills, mode, state);
  const prompts = normalizePrompts(raw.prompts, mode, state);

  let mcpSource: unknown = raw.mcpPresets;
  if (mcpSource === undefined) mcpSource = raw.presets;
  if (mcpSource === undefined) mcpSource = raw["mcp.presets.json"];
  const mcpPresets = normalizeMcpPresets(mcpSource, mode, state);
  const snippets = normalizeSnippets(raw.snippets, mode, state);

  const pack: WorkspacePack = {
    format: WORKSPACE_PACK_FORMAT,
    version: WORKSPACE_PACK_VERSION,
    ...(exportedAt !== undefined ? { exportedAt } : {}),
    agents,
    skills,
    prompts,
    mcpPresets,
    snippets,
  };
  return { pack, redacted: state.redacted };
}

function withAliases(pack: WorkspacePack): WorkspacePackWithAliases {
  Object.defineProperty(pack, "agentsMd", {
    value: pack.agents,
    enumerable: false,
    configurable: true,
  });
  Object.defineProperty(pack, "AGENTS.md", {
    value: pack.agents,
    enumerable: false,
    configurable: true,
  });
  return pack as WorkspacePackWithAliases;
}

/**
 * Serialize a workspace pack to deterministic, pretty-printed JSON with LF endings.
 * Throws when any entry is invalid or exceeds its size cap.
 */
export function serializeWorkspacePack(
  input: WorkspacePackInput | WorkspacePack,
  options: WorkspacePackOptions = {},
): string {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new Error("Provide a workspace pack object.");
  const limit = packLimit(options);
  const built = buildWorkspacePack(input, {
    strict: false,
    normalizeLfText: true,
    redact: shouldRedact(options),
    sort: true,
    exportedAtOverride: options.exportedAt,
  });
  const output = `${JSON.stringify(built.pack, null, options.pretty === false ? 0 : 2)}\n`;
  if (output.length > limit) throw new Error(`Workspace pack exceeds ${limit} characters.`);
  return output;
}

function fail(error: string): WorkspacePackParseResult {
  const message = redactSecrets(error);
  return { ok: false, valid: false, error: message, errors: [message] };
}

/**
 * Parse and strictly validate a workspace pack. Never throws; malformed JSON, unknown
 * headers, unsafe paths, oversized entries and duplicate names return `{ ok: false }`.
 * Secrets are redacted by default (`{ redact: false }` opts out).
 */
export function parseWorkspacePack(
  text: unknown,
  options: WorkspacePackParseOptions = {},
): WorkspacePackParseResult {
  const limit = packLimit(options);
  let raw: unknown;
  let chars: number;
  let bytes: number;
  if (typeof text === "string") {
    if (text.length > limit) return fail(`Workspace pack exceeds ${limit} characters.`);
    if (!text.trim()) return fail("Workspace pack is empty.");
    chars = text.length;
    bytes = utf8ByteLength(text);
    try {
      raw = JSON.parse(text) as unknown;
    } catch {
      return fail("Workspace pack is not valid JSON.");
    }
  } else {
    if (!text || typeof text !== "object" || Array.isArray(text))
      return fail("Workspace pack must be JSON text or a pack object.");
    let serializedInput: string;
    try {
      const serialized = JSON.stringify(text);
      if (typeof serialized !== "string") return fail("Workspace pack must be JSON serializable.");
      serializedInput = serialized;
    } catch {
      return fail("Workspace pack must be JSON serializable.");
    }
    if (serializedInput.length > limit) return fail(`Workspace pack exceeds ${limit} characters.`);
    chars = serializedInput.length;
    bytes = utf8ByteLength(serializedInput);
    raw = text;
  }
  try {
    const built = buildWorkspacePack(raw, {
      strict: true,
      normalizeLfText: false,
      redact: shouldRedact(options),
      sort: false,
    });
    const serializedPack = JSON.stringify(built.pack);
    if (serializedPack.length > limit) return fail(`Workspace pack exceeds ${limit} characters.`);
    const pack = withAliases(built.pack);
    const files = workspacePackToFiles(pack);
    return {
      ok: true,
      valid: true,
      pack,
      files,
      redacted: built.redacted,
      chars,
      bytes,
      errors: [],
      agents: pack.agents,
      agentsMd: pack.agents,
      skills: pack.skills,
      prompts: pack.prompts,
      mcpPresets: pack.mcpPresets,
      snippets: pack.snippets,
    };
  } catch (error) {
    return fail(error instanceof Error ? error.message : "Invalid workspace pack.");
  }
}

/** Alias for callers that treat parsing as validation. */
export const validateWorkspacePack = parseWorkspacePack;

/** Short aliases. */
export const encodeWorkspacePack = serializeWorkspacePack;
export const decodeWorkspacePack = parseWorkspacePack;

/** Redact a pack without serializing. */
export function redactWorkspacePack(
  input: WorkspacePackInput | WorkspacePack,
): WorkspacePackWithAliases {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new Error("Provide a workspace pack object.");
  const built = buildWorkspacePack(input, {
    strict: false,
    normalizeLfText: true,
    redact: true,
    sort: true,
  });
  return withAliases(built.pack);
}

function assertSafeRelativePath(relativePath: string): string {
  if (!relativePath) invalid("Workspace pack file path is required.");
  if (relativePath.startsWith("/") || /^[A-Za-z]:/.test(relativePath))
    invalid(`Unsafe workspace pack file path "${relativePath}".`);
  if (relativePath.includes("\\") || relativePath.includes("\0"))
    invalid(`Unsafe workspace pack file path "${relativePath}".`);
  if (hasControlCharacters(relativePath))
    invalid(`Unsafe workspace pack file path "${relativePath}".`);
  for (const segment of relativePath.split("/")) {
    if (!segment || segment === "." || segment === ".." || segment.startsWith("."))
      invalid(`Unsafe workspace pack file path "${relativePath}".`);
  }
  return relativePath;
}

function assertSafePathPrefix(prefix: string): string {
  if (!prefix) return prefix;
  if (prefix.startsWith("/") || /^[A-Za-z]:/.test(prefix))
    invalid(`Unsafe workspace pack root "${prefix}".`);
  if (prefix.includes("\\") || prefix.includes("\0") || hasControlCharacters(prefix))
    invalid(`Unsafe workspace pack root "${prefix}".`);
  for (const segment of prefix.split("/")) {
    if (!segment || segment === "." || segment === "..")
      invalid(`Unsafe workspace pack root "${prefix}".`);
  }
  return prefix;
}

/**
 * Map a validated pack to safe workspace-relative files:
 * `AGENTS.md`, `skills/<name>/SKILL.md`, `prompts/<name>.md`, `mcp.presets.json`,
 * `snippets.json`. Throws when the pack or any generated path is invalid.
 */
export function workspacePackToFiles(
  pack: WorkspacePack | WorkspacePackInput | string,
): Record<string, string> {
  let normalized: WorkspacePack;
  if (typeof pack === "string") {
    const parsed = parseWorkspacePack(pack, { redact: false });
    if (!parsed.ok) throw new Error(parsed.error);
    normalized = parsed.pack;
  } else {
    if (!pack || typeof pack !== "object" || Array.isArray(pack))
      throw new Error("Provide a workspace pack object.");
    const record = pack as RawRecord;
    const strict = record.format !== undefined || record.version !== undefined;
    const built = buildWorkspacePack(pack, {
      strict,
      normalizeLfText: false,
      redact: false,
      sort: false,
    });
    normalized = built.pack;
  }
  const files: Record<string, string> = {};
  if (normalized.agents.length > 0) files[assertSafeRelativePath("AGENTS.md")] = normalized.agents;
  for (const skill of normalized.skills) {
    const path = assertSafeRelativePath(`skills/${skill.name}/SKILL.md`);
    files[path] = skill.content;
  }
  for (const prompt of normalized.prompts) {
    const path = assertSafeRelativePath(`prompts/${prompt.name}.md`);
    files[path] = prompt.content;
  }
  const servers = normalized.mcpPresets.mcpServers;
  const hasMcp =
    normalized.mcpPresets.bridge !== undefined ||
    (servers !== undefined && Object.keys(servers).length > 0);
  if (hasMcp) {
    files[assertSafeRelativePath("mcp.presets.json")] = `${JSON.stringify(
      normalized.mcpPresets,
      null,
      2,
    )}\n`;
  }
  if (normalized.snippets.length > 0) {
    files[assertSafeRelativePath("snippets.json")] = `${JSON.stringify(
      normalized.snippets,
      null,
      2,
    )}\n`;
  }
  return files;
}

function resolveApplyArgs(
  writerOrOptions?: WorkspacePackWriter | ApplyWorkspacePackOptions,
  maybeOptions?: ApplyWorkspacePackOptions,
): { writer?: WorkspacePackWriter; options: ApplyWorkspacePackOptions } {
  if (typeof writerOrOptions === "function") {
    return { writer: writerOrOptions, options: maybeOptions ?? {} };
  }
  const options = writerOrOptions && typeof writerOrOptions === "object" ? writerOrOptions : {};
  return { writer: options.writer, options };
}

/**
 * Apply a validated pack through an injected writer. Requires explicit `approved: true`
 * and never calls the writer for unapproved or invalid packs. Paths are validated again
 * immediately before writing.
 */
export async function applyWorkspacePack(
  pack: WorkspacePack | WorkspacePackInput | string,
  writerOrOptions?: WorkspacePackWriter | ApplyWorkspacePackOptions,
  maybeOptions?: ApplyWorkspacePackOptions,
): Promise<ApplyWorkspacePackResult> {
  const { writer, options } = resolveApplyArgs(writerOrOptions, maybeOptions);
  if (options.approved !== true) {
    return {
      ok: false,
      applied: false,
      saved: false,
      files: [],
      written: 0,
      message:
        "Workspace pack requires explicit approved: true before applying. Review the pack first.",
      errors: ["not approved"],
    };
  }
  if (typeof writer !== "function") {
    return {
      ok: false,
      applied: false,
      saved: false,
      files: [],
      written: 0,
      message: "No writer callback was provided.",
      errors: ["missing writer"],
    };
  }
  let fileMap: Record<string, string>;
  try {
    fileMap = workspacePackToFiles(pack);
  } catch (error) {
    const reason = redactSecrets(error instanceof Error ? error.message : String(error));
    return {
      ok: false,
      applied: false,
      saved: false,
      files: [],
      written: 0,
      message: `Invalid workspace pack: ${reason}`,
      errors: [reason],
    };
  }
  const requestedRoot = typeof options.root === "string" ? options.root.replace(/\/+$/, "") : "";
  if (requestedRoot) assertSafePathPrefix(requestedRoot);
  const paths: string[] = [];
  let written = 0;
  for (const [relativePath, content] of Object.entries(fileMap)) {
    let target: string;
    try {
      const safeRelative = assertSafeRelativePath(relativePath);
      target = requestedRoot ? `${requestedRoot}/${safeRelative}` : safeRelative;
    } catch (error) {
      const reason = redactSecrets(error instanceof Error ? error.message : String(error));
      return {
        ok: false,
        applied: false,
        saved: false,
        files: paths,
        written,
        message: `Refused unsafe workspace pack path: ${reason}`,
        errors: [reason],
      };
    }
    paths.push(target);
    try {
      await writer(target, content);
      written += 1;
    } catch (error) {
      const reason = redactSecrets(error instanceof Error ? error.message : String(error));
      return {
        ok: false,
        applied: false,
        saved: false,
        files: paths,
        written,
        message: `Could not apply workspace pack: ${reason}`,
        errors: [reason],
      };
    }
  }
  return {
    ok: true,
    applied: true,
    saved: true,
    files: paths,
    written,
    message: `Applied ${paths.length} workspace pack file${paths.length === 1 ? "" : "s"}.`,
    errors: [],
  };
}

/** Summarize a pack without writing files. Never throws. */
export function inspectWorkspacePack(
  text: unknown,
  options: WorkspacePackParseOptions = {},
): WorkspacePackInspection {
  const fallbackChars = typeof text === "string" ? text.length : 0;
  const fallbackBytes = typeof text === "string" ? utf8ByteLength(text) : 0;
  const parsed = parseWorkspacePack(text, options);
  if (!parsed.ok) {
    return {
      ok: false,
      valid: false,
      error: parsed.error,
      errors: parsed.errors,
      chars: fallbackChars,
      bytes: fallbackBytes,
      redacted: false,
      counts: {
        agents: 0,
        skills: 0,
        prompts: 0,
        mcpServers: 0,
        snippets: 0,
        files: 0,
        total: 0,
      },
      files: [],
    };
  }
  const pack = parsed.pack;
  const files = Object.keys(parsed.files);
  const mcpServers =
    pack.mcpPresets.mcpServers !== undefined ? Object.keys(pack.mcpPresets.mcpServers).length : 0;
  return {
    ok: true,
    valid: true,
    errors: [],
    format: pack.format,
    version: pack.version,
    ...(pack.exportedAt !== undefined ? { exportedAt: pack.exportedAt } : {}),
    chars: parsed.chars,
    bytes: parsed.bytes,
    redacted: parsed.redacted,
    counts: {
      agents: pack.agents.length,
      skills: pack.skills.length,
      prompts: pack.prompts.length,
      mcpServers,
      snippets: pack.snippets.length,
      files: files.length,
      total:
        (pack.agents.length > 0 ? 1 : 0) +
        pack.skills.length +
        pack.prompts.length +
        mcpServers +
        pack.snippets.length,
    },
    files,
    pack,
  };
}

export const previewWorkspacePack = inspectWorkspacePack;
