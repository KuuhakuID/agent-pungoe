/**
 * Taste Bundle (#80): portable Markdown bundle for TASTE.md + AGENTS.md.
 *
 * Format is intentionally strict and length-framed so content containing Markdown
 * fences, `---`, HTML comments, or marker-like lines still round-trips byte-for-byte:
 *
 *   <!-- sovereign-taste-bundle v1 -->
 *   <!-- file: TASTE.md chars=123 -->
 *   <exact 123 characters>
 *   <!-- file: AGENTS.md chars=456 -->
 *   <exact 456 characters>
 *   <!-- /sovereign-taste-bundle -->
 *
 * Callers can opt out of automatic secret redaction, but it is on by default so bundles
 * shared between devices do not carry credentials.
 */
import { redactSecrets } from "../platform/secretRedaction";

export const TASTE_BUNDLE_VERSION = 1;
export const TASTE_BUNDLE_HEADER = "<!-- sovereign-taste-bundle v1 -->";
export const TASTE_BUNDLE_FOOTER = "<!-- /sovereign-taste-bundle -->";
export const TASTE_BUNDLE_FILE_NAMES = ["TASTE.md", "AGENTS.md"] as const;

export const MAX_TASTE_BUNDLE_CHARS = 64_000;
export const MAX_TASTE_CHARS = 32_000;
export const MAX_AGENTS_CHARS = 32_000;

/** Aliases used in prose/docs. */
export const MAX_BUNDLE_CHARS = MAX_TASTE_BUNDLE_CHARS;
export const TASTE_BUNDLE_FILES = TASTE_BUNDLE_FILE_NAMES;

export type TasteBundle = {
  taste: string;
  agents: string;
};

export type TasteBundleInput = {
  taste?: string;
  agents?: string;
  tasteMd?: string;
  agentsMd?: string;
  TASTE?: string;
  AGENTS?: string;
  "TASTE.md"?: string;
  "AGENTS.md"?: string;
};

export type TasteBundleOptions = {
  /** Redact secrets in serialized output (default: true). */
  redact?: boolean;
  /** Alias for `redact`. */
  redactSecrets?: boolean;
  /** Optional bundle size cap override (never above the built-in maximum). */
  maxChars?: number;
};

export type TasteBundleParseOptions = TasteBundleOptions;

export type TasteBundleParseResult =
  | {
      ok: true;
      valid: true;
      taste: string;
      agents: string;
      files: { "TASTE.md": string; "AGENTS.md": string };
      bundle: TasteBundle;
      tasteMd: string;
      agentsMd: string;
      chars: number;
      redacted: boolean;
      errors: [];
    }
  | {
      ok: false;
      valid: false;
      error: string;
      errors: string[];
      taste?: undefined;
      agents?: undefined;
    };

function resolveInput(
  input: TasteBundleInput | string,
  maybeAgentsOrOptions?: string | TasteBundleOptions,
  maybeOptions?: TasteBundleOptions,
): {
  taste: string;
  agents: string;
  options: TasteBundleOptions;
} {
  if (typeof input === "string") {
    const agents = typeof maybeAgentsOrOptions === "string" ? maybeAgentsOrOptions : "";
    const options =
      typeof maybeAgentsOrOptions === "string"
        ? (maybeOptions ?? {})
        : (maybeAgentsOrOptions ?? {});
    return { taste: input, agents, options };
  }
  if (!input || typeof input !== "object") throw new Error("Provide a taste bundle object.");
  const taste = input.taste ?? input.tasteMd ?? input.TASTE ?? input["TASTE.md"] ?? "";
  const agents = input.agents ?? input.agentsMd ?? input.AGENTS ?? input["AGENTS.md"] ?? "";
  if (typeof taste !== "string" || typeof agents !== "string") {
    throw new Error("TASTE.md and AGENTS.md must be text.");
  }
  return {
    taste,
    agents,
    options: (maybeAgentsOrOptions as TasteBundleOptions | undefined) ?? {},
  };
}

function shouldRedact(options: TasteBundleOptions): boolean {
  return options.redact ?? options.redactSecrets ?? true;
}

function bundleLimit(options: TasteBundleOptions): number {
  const requested = options.maxChars;
  if (typeof requested === "number" && Number.isFinite(requested) && requested > 0) {
    return Math.min(Math.floor(requested), MAX_TASTE_BUNDLE_CHARS);
  }
  return MAX_TASTE_BUNDLE_CHARS;
}

function fail(error: string): TasteBundleParseResult {
  return { ok: false, valid: false, error, errors: [error] };
}

/**
 * Serialize TASTE.md + AGENTS.md into a portable Markdown bundle.
 * Throws when a file or the resulting bundle exceeds its size cap.
 */
export function serializeTasteBundle(
  input: TasteBundleInput | string,
  maybeAgentsOrOptions?: string | TasteBundleOptions,
  maybeOptions?: TasteBundleOptions,
): string {
  const resolved = resolveInput(input, maybeAgentsOrOptions, maybeOptions);
  const options = resolved.options;
  const redact = shouldRedact(options);
  const taste = redact ? redactSecrets(resolved.taste) : resolved.taste;
  const agents = redact ? redactSecrets(resolved.agents) : resolved.agents;
  if (taste.length > MAX_TASTE_CHARS) {
    throw new Error(`TASTE.md exceeds ${MAX_TASTE_CHARS} characters.`);
  }
  if (agents.length > MAX_AGENTS_CHARS) {
    throw new Error(`AGENTS.md exceeds ${MAX_AGENTS_CHARS} characters.`);
  }
  const text = [
    TASTE_BUNDLE_HEADER,
    `<!-- file: TASTE.md chars=${taste.length} -->`,
    taste,
    `<!-- file: AGENTS.md chars=${agents.length} -->`,
    agents,
    TASTE_BUNDLE_FOOTER,
  ].join("\n");
  const output = `${text}\n`;
  if (output.length > bundleLimit(options)) {
    throw new Error(`Taste bundle exceeds ${bundleLimit(options)} characters.`);
  }
  return output;
}

function readLine(text: string, cursor: number): { line: string; next: number } | undefined {
  if (cursor >= text.length) return undefined;
  const lf = text.indexOf("\n", cursor);
  if (lf < 0) {
    const line = text.slice(cursor).replace(/\r$/, "");
    return { line, next: text.length };
  }
  const line = text.slice(cursor, lf).replace(/\r$/, "");
  return { line, next: lf + 1 };
}

function consumeLineBreak(text: string, cursor: number): number {
  if (text[cursor] === "\r" && text[cursor + 1] === "\n") return cursor + 2;
  if (text[cursor] === "\n") return cursor + 1;
  return -1;
}

/**
 * Parse a bundle emitted by `serializeTasteBundle`. Never throws; malformed headers,
 * missing sections, oversized files and trailing junk return `{ ok: false, error }`.
 */
export function parseTasteBundle(
  markdown: string,
  options: TasteBundleParseOptions = {},
): TasteBundleParseResult {
  if (typeof markdown !== "string") return fail("Taste bundle must be text.");
  const limit = bundleLimit(options);
  if (markdown.length > limit) return fail(`Taste bundle exceeds ${limit} characters.`);
  let cursor = 0;
  const header = readLine(markdown, cursor);
  if (!header) return fail("Taste bundle is empty.");
  if (header.line !== TASTE_BUNDLE_HEADER) {
    return fail("Missing or invalid taste bundle header delimiter.");
  }
  cursor = header.next;

  const readFile = (
    expectedName: string,
    maxChars: number,
  ): { value: string } | { error: string } => {
    const fileHeader = readLine(markdown, cursor);
    if (!fileHeader) return { error: `Missing file header for ${expectedName}.` };
    const match = /^<!-- file: (TASTE\.md|AGENTS\.md) chars=(\d+) -->$/.exec(fileHeader.line);
    if (!match) return { error: `Invalid file header delimiter before ${expectedName}.` };
    if (match[1] !== expectedName) {
      return { error: `Expected ${expectedName} section, found ${match[1]}.` };
    }
    const chars = Number(match[2]);
    if (!Number.isSafeInteger(chars) || chars < 0) {
      return { error: `Invalid character count for ${expectedName}.` };
    }
    if (chars > maxChars) {
      return { error: `${expectedName} exceeds ${maxChars} characters.` };
    }
    cursor = fileHeader.next;
    const value = markdown.slice(cursor, cursor + chars);
    if (value.length !== chars) return { error: `Truncated content for ${expectedName}.` };
    cursor += chars;
    const next = consumeLineBreak(markdown, cursor);
    if (next < 0) return { error: `Malformed delimiter after ${expectedName}.` };
    cursor = next;
    return { value };
  };

  const taste = readFile("TASTE.md", MAX_TASTE_CHARS);
  if ("error" in taste) return fail(taste.error);
  const agents = readFile("AGENTS.md", MAX_AGENTS_CHARS);
  if ("error" in agents) return fail(agents.error);

  const footer = readLine(markdown, cursor);
  if (!footer) return fail("Missing taste bundle footer delimiter.");
  if (footer.line !== TASTE_BUNDLE_FOOTER) {
    return fail("Invalid taste bundle footer delimiter.");
  }
  if (markdown.slice(footer.next).trim().length) {
    return fail("Unexpected content after taste bundle footer.");
  }

  const redact = options.redact ?? options.redactSecrets ?? false;
  const safeTaste = redact ? redactSecrets(taste.value) : taste.value;
  const safeAgents = redact ? redactSecrets(agents.value) : agents.value;
  const redacted = safeTaste !== taste.value || safeAgents !== agents.value;
  return {
    ok: true,
    valid: true,
    taste: safeTaste,
    agents: safeAgents,
    files: { "TASTE.md": safeTaste, "AGENTS.md": safeAgents },
    bundle: { taste: safeTaste, agents: safeAgents },
    tasteMd: safeTaste,
    agentsMd: safeAgents,
    chars: markdown.length,
    redacted,
    errors: [],
  };
}

/** Alias for callers that treat parsing as validation. */
export const validateTasteBundle = parseTasteBundle;

/** Redact both files without serializing. */
export function redactTasteBundle(input: TasteBundleInput): TasteBundle {
  const taste = input.taste ?? input.tasteMd ?? input.TASTE ?? input["TASTE.md"] ?? "";
  const agents = input.agents ?? input.agentsMd ?? input.AGENTS ?? input["AGENTS.md"] ?? "";
  return { taste: redactSecrets(taste), agents: redactSecrets(agents) };
}
