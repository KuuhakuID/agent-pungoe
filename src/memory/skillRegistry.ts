/**
 * Community Skill Registry (#83): GitHub-backed SKILL.md browser/fetcher.
 *
 * Browser-safe (no Node imports) and zero new dependencies. Every download is built from
 * strictly validated inputs so the only URL that can ever be fetched is
 * `https://raw.githubusercontent.com/<owner>/<repo>/<ref>/<path>` where `<path>` ends in
 * `SKILL.md`. Installation is a two-phase flow:
 *
 * 1. `previewSkillInstall` validates the manifest, computes bytes + SHA-256, collects
 *    warnings, and returns a preview object with `requiresApproval: true`. It never writes.
 * 2. `installSkill` refuses to call the injected writer until the caller passes
 *    `approved: true`, then re-validates the previewed content and digest before saving.
 */
import { redactSecrets } from "../platform/secretRedaction";
import {
  MAX_SKILL_DESCRIPTION_CHARS,
  MAX_SKILL_DRAFT_CHARS,
  MAX_SKILL_NAME_CHARS,
  SKILL_HARVESTER_SKILLS_ROOT,
  SKILL_NAME_PATTERN,
  skillFilePath,
  validateSkillFrontmatter,
  type SkillFrontmatter,
  type SkillFrontmatterValidation,
  type SkillSaveResult,
  type SkillWriter,
} from "./skillHarvester";

/* -------------------------------------------------------------------------------------------
 * Constants
 * ----------------------------------------------------------------------------------------- */

export const GITHUB_RAW_HOST = "raw.githubusercontent.com";
export const GITHUB_API_HOST = "api.github.com";
export const GITHUB_RAW_BASE = `https://${GITHUB_RAW_HOST}`;
export const GITHUB_API_BASE = `https://${GITHUB_API_HOST}`;
export const DEFAULT_SKILL_REF = "main";
export const SKILL_FILENAME = "SKILL.md";
export const MAX_REPO_OWNER_CHARS = 39;
export const MAX_REPO_NAME_CHARS = 100;
export const MAX_REPO_CHARS = MAX_REPO_OWNER_CHARS + 1 + MAX_REPO_NAME_CHARS;
export const MAX_SKILL_PATH_CHARS = 256;
export const MAX_REF_CHARS = 200;
export const MAX_SKILL_URL_CHARS = 1024;
export const MAX_SKILL_BYTES = 256 * 1024;
export const MAX_TREE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_FETCH_TIMEOUT_MS = 15_000;
export const MAX_FETCH_TIMEOUT_MS = 60_000;
export const MAX_LISTED_SKILLS = 100;
export const MAX_CATALOG_ENTRIES = 500;
export const MAX_ERROR_CHARS = 240;

/**
 * Optional repository allowlist. Empty by default so any safe public `owner/repo` works;
 * pass `allowedRepos` to any API below (or the constant content) to restrict downloads.
 */
export const COMMUNITY_SKILL_REPO_ALLOWLIST: readonly string[] = [];

const REPO_CHARSET_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const REPO_OWNER_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/;
const REPO_NAME_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const REF_CHARSET_PATTERN = /^[A-Za-z0-9._/-]+$/;
const PATH_CHARSET_PATTERN = /^[A-Za-z0-9._/-]+$/;
const SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/;
const ROOT_SEGMENT_PATTERN = /^[A-Za-z0-9._-]+$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

/* -------------------------------------------------------------------------------------------
 * Types
 * ----------------------------------------------------------------------------------------- */

export type SkillRegistryErrorCode =
  | "invalid_repo"
  | "invalid_ref"
  | "invalid_path"
  | "invalid_url"
  | "invalid_manifest"
  | "invalid_digest"
  | "invalid_response"
  | "invalid_options"
  | "http_error"
  | "too_large"
  | "unsupported_content"
  | "timeout"
  | "aborted"
  | "network_error"
  | "missing_fetcher"
  | "digest_mismatch"
  | "not_approved"
  | "missing_writer";

export class SkillRegistryError extends Error {
  readonly code: SkillRegistryErrorCode;
  readonly status?: number;

  constructor(code: SkillRegistryErrorCode, message: string, status?: number) {
    super(message);
    this.name = "SkillRegistryError";
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

export type RepoValidation = {
  ok: boolean;
  valid: boolean;
  errors: string[];
  repo: string;
  owner: string;
  name: string;
  repoName: string;
};

export type RefValidation = {
  ok: boolean;
  valid: boolean;
  errors: string[];
  ref: string;
};

export type SkillPathValidation = {
  ok: boolean;
  valid: boolean;
  errors: string[];
  path: string;
  segments: string[];
};

export type SkillUrlValidation = {
  ok: boolean;
  valid: boolean;
  errors: string[];
  url: string;
};

export type RepoValidationOptions = {
  allowedRepos?: readonly string[];
};

export type SkillManifest = {
  ok: boolean;
  valid: boolean;
  errors: string[];
  name: string;
  description: string;
  triggers: string[];
  tags: string[];
  frontmatter: SkillFrontmatter;
  body: string;
  markdown: string;
};

export type FetcherInit = RequestInit;
export type FetchResponseLike = {
  ok: boolean;
  status?: number;
  statusText?: string;
  headers?: HeadersLike;
  text?: () => Promise<string>;
  url?: string;
  redirected?: boolean;
};
export type HeadersLike =
  | { get?: (name: string) => string | null }
  | Record<string, string | undefined>;
export type Fetcher = (
  url: string,
  init?: FetcherInit,
) => Promise<FetchResponseLike> | FetchResponseLike;

export type RawSkillUrlInput = {
  repo: string;
  ref?: string;
  path: string;
  allowedRepos?: readonly string[];
};

export type SkillSourceInfo = {
  repo: string;
  owner: string;
  repoName: string;
  ref: string;
  path: string;
  url: string;
};

export type FetchedSkill = {
  /** Skill name from frontmatter. */
  name: string;
  description: string;
  triggers: string[];
  tags: string[];
  repo: string;
  owner: string;
  repoName: string;
  ref: string;
  path: string;
  url: string;
  source: SkillSourceInfo;
  markdown: string;
  /** Alias of `markdown`. */
  content: string;
  bytes: number;
  sha256: string;
  /** Alias of `sha256`. */
  digest: string;
  frontmatter: SkillFrontmatter;
  manifest: SkillManifest;
  metadata: SkillManifest;
  validation: SkillFrontmatterValidation;
  warnings: string[];
};

export type FetchSkillOptions = {
  repo: string;
  ref?: string;
  path: string;
  /** Optional expected SHA-256 digest (hex, case-insensitive, optional `sha256:` prefix). */
  sha256?: string;
  /** Alias of `sha256`. */
  expectedSha256?: string;
  /** Optional GitHub token; only used in the Authorization header and never echoed. */
  token?: string;
  fetcher?: Fetcher;
  timeoutMs?: number;
  maxBytes?: number;
  signal?: AbortSignal;
  allowedRepos?: readonly string[];
  headers?: Record<string, string>;
};

export type FetchSkillResult = {
  ok: boolean;
  skill?: FetchedSkill;
  error?: string;
  errors?: string[];
  code?: SkillRegistryErrorCode;
  status?: number;
};

export type RepoTreeSkill = {
  path: string;
  name: string;
  sha?: string;
  url?: string;
};

export type RepoTreeParseOptions = {
  repo?: string;
  ref?: string;
  maxSkills?: number;
  prefix?: string;
};

export type RepoTreeParseResult = {
  ok: boolean;
  valid: boolean;
  skills: RepoTreeSkill[];
  paths: string[];
  errors: string[];
  truncated: boolean;
};

export type ListCommunitySkillsOptions = {
  repo: string;
  ref?: string;
  fetcher?: Fetcher;
  token?: string;
  timeoutMs?: number;
  maxBytes?: number;
  signal?: AbortSignal;
  allowedRepos?: readonly string[];
  maxSkills?: number;
  prefix?: string;
};

export type ListCommunitySkillsResult = {
  ok: boolean;
  valid: boolean;
  repo: string;
  owner: string;
  repoName: string;
  ref: string;
  skills: RepoTreeSkill[];
  paths: string[];
  errors: string[];
  error?: string;
  code?: SkillRegistryErrorCode;
  status?: number;
  truncated?: boolean;
};

export type SkillCatalogEntry = {
  repo: string;
  ref: string;
  path: string;
  sha256?: string;
  name?: string;
  description?: string;
  url?: string;
};

export type SkillCatalogParseResult = {
  ok: boolean;
  valid: boolean;
  entries: SkillCatalogEntry[];
  errors: string[];
};

export type PreviewSkillInstallOptions = {
  markdown?: string;
  content?: string;
  repo?: string;
  ref?: string;
  /** Remote relative path ending in `SKILL.md` (when `repo` is supplied) or source metadata. */
  path?: string;
  sourcePath?: string;
  targetPath?: string;
  installPath?: string;
  root?: string;
  fetcher?: Fetcher;
  token?: string;
  timeoutMs?: number;
  maxBytes?: number;
  signal?: AbortSignal;
  allowedRepos?: readonly string[];
  /** Expected SHA-256 digest to verify against the fetched/previewed markdown. */
  sha256?: string;
  expectedSha256?: string;
  preview?: SkillInstallPreview;
  skill?: FetchedSkill;
};

export type SkillInstallPreview = {
  ok: boolean;
  valid: boolean;
  /** Always true: a preview is never approval to install. */
  requiresApproval: true;
  name: string;
  description: string;
  /** Target install path (`<root>/<name>/SKILL.md`). */
  path: string;
  /** Alias of `path`. */
  installPath: string;
  /** Remote/source relative path when known. */
  sourcePath?: string;
  /** Alias of `sourcePath`. */
  remotePath?: string;
  source?: SkillSourceInfo;
  repo?: string;
  ref?: string;
  url?: string;
  bytes: number;
  sha256: string;
  /** Alias of `sha256`. */
  digest?: string;
  frontmatter: SkillFrontmatter;
  manifest: SkillManifest;
  markdown: string;
  /** Alias of `markdown`. */
  content: string;
  warnings: string[];
  errors: string[];
  /** True when the content looks like it contains secrets (content is never rewritten). */
  redacted: boolean;
  containsSecrets?: boolean;
  code?: SkillRegistryErrorCode;
  status?: number;
};

export type InstallSkillOptions = PreviewSkillInstallOptions & {
  preview?: SkillInstallPreview;
  /** Digest of the preview that was approved; guards against content changing after preview. */
  previewSha256?: string;
  writer?: SkillWriter;
  /** Must be exactly `true`; anything else refuses without writing. */
  approved?: boolean;
};

export type InstallSkillResult = SkillSaveResult & {
  name?: string;
  sha256?: string;
  digest?: string;
  bytes?: number;
  warnings?: string[];
  requiresApproval?: boolean;
};

export type SkillRegistryOptions = {
  fetcher?: Fetcher;
  token?: string;
  root?: string;
  allowedRepos?: readonly string[];
  timeoutMs?: number;
  maxBytes?: number;
  writer?: SkillWriter;
};

/* -------------------------------------------------------------------------------------------
 * Small helpers
 * ----------------------------------------------------------------------------------------- */

function normalizeLf(value: string): string {
  return value.replace(/\r\n?/g, "\n");
}

function boundedRedacted(value: unknown, maxChars = MAX_ERROR_CHARS): string {
  const raw =
    value instanceof Error ? value.message : typeof value === "string" ? value : String(value);
  const clean = stripControlChars(redactSecrets(normalizeLf(raw)))
    .replace(/\s+/g, " ")
    .trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function stripControlChars(value: string): string {
  let out = "";
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    out += code < 0x20 || code === 0x7f ? " " : value.charAt(index);
  }
  return out;
}

function hasUnsafeWhitespace(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f || /\s/.test(value.charAt(index))) return true;
  }
  return false;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  if (typeof error === "string") return error;
  return "unknown error";
}

function isAbortLike(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = (error as { name?: unknown }).name;
  return name === "AbortError" || name === "TimeoutError";
}

function utf8Bytes(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function utf8ByteLength(value: string): number {
  return utf8Bytes(value).length;
}

function dedupeStrings(items: readonly string[]): string[] {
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

function normalizePositiveInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined || typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const floored = Math.floor(value);
  if (floored < min) return min;
  if (floored > max) return max;
  return floored;
}

function sanitizeHeaderValue(value: string): string {
  return value.replace(/[\r\n]+/g, "").trim();
}

function getAllowedRepos(options: RepoValidationOptions): string[] {
  const list = options.allowedRepos ?? [];
  if (!Array.isArray(list)) return [];
  return list
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

/* -------------------------------------------------------------------------------------------
 * Validation
 * ----------------------------------------------------------------------------------------- */

function failedRepo(errors: string[]): RepoValidation {
  return { ok: false, valid: false, errors, repo: "", owner: "", name: "", repoName: "" };
}

/**
 * Validate a GitHub repository in strict `owner/repo` form.
 * Owner: 1-39 alphanumeric/hyphen chars, alphanumeric at both ends, no `--`.
 * Repo: 1-100 safe chars (alphanumeric, `.`, `_`, `-`), no `..`, no leading/trailing dot,
 * no leading hyphen and no `--`.
 */
export function validateGitHubRepo(
  repo: unknown,
  options: RepoValidationOptions = {},
): RepoValidation {
  const errors: string[] = [];
  if (typeof repo !== "string" || !repo) {
    return failedRepo(["GitHub repository must be a non-empty string in owner/repo form."]);
  }
  if (repo.length > MAX_REPO_CHARS) {
    return failedRepo([`GitHub repository exceeds ${MAX_REPO_CHARS} characters.`]);
  }
  if (hasUnsafeWhitespace(repo)) {
    return failedRepo(["GitHub repository must not contain whitespace or control characters."]);
  }
  if (!REPO_CHARSET_PATTERN.test(repo)) {
    return failedRepo([
      "GitHub repository must match owner/repo using only letters, digits, '.', '_' and '-'.",
    ]);
  }
  const parts = repo.split("/");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return failedRepo([
      "GitHub repository must contain exactly one '/' separating owner and repo.",
    ]);
  }
  const owner = parts[0];
  const repoName = parts[1];
  if (owner.length > MAX_REPO_OWNER_CHARS) {
    errors.push(`GitHub owner must be at most ${MAX_REPO_OWNER_CHARS} characters.`);
  }
  if (!REPO_OWNER_PATTERN.test(owner) || owner.includes("--")) {
    errors.push(
      "GitHub owner must use 1-39 letters/digits/hyphens, start and end with a letter or digit, and contain no '--'.",
    );
  }
  if (repoName.length > MAX_REPO_NAME_CHARS) {
    errors.push(`GitHub repository name must be at most ${MAX_REPO_NAME_CHARS} characters.`);
  }
  if (
    !REPO_NAME_PATTERN.test(repoName) ||
    repoName.endsWith(".") ||
    repoName.includes("..") ||
    repoName.includes("--")
  ) {
    errors.push(
      "GitHub repository name must use safe characters, cannot start/end with '.', and cannot contain '..' or '--'.",
    );
  }
  if (errors.length) return failedRepo(errors);

  const allowed = getAllowedRepos(options);
  if (allowed.length && !allowed.includes(repo.toLowerCase())) {
    return failedRepo(["GitHub repository is not in the allowed community skill repository list."]);
  }
  return {
    ok: true,
    valid: true,
    errors: [],
    repo,
    owner,
    name: repoName,
    repoName,
  };
}

export function isValidGitHubRepo(repo: unknown, options: RepoValidationOptions = {}): boolean {
  return validateGitHubRepo(repo, options).valid;
}

/** Validate a branch, tag, or commit ref (safe charset, relative segments, no traversal). */
export function validateRef(ref: unknown): RefValidation {
  const errors: string[] = [];
  const failed = (): RefValidation => ({ ok: false, valid: false, errors, ref: "" });
  if (typeof ref !== "string" || !ref) {
    errors.push("GitHub ref must be a non-empty string.");
    return failed();
  }
  if (ref.length > MAX_REF_CHARS) {
    errors.push(`GitHub ref exceeds ${MAX_REF_CHARS} characters.`);
    return failed();
  }
  if (hasUnsafeWhitespace(ref)) {
    errors.push("GitHub ref must not contain whitespace or control characters.");
    return failed();
  }
  if (!REF_CHARSET_PATTERN.test(ref)) {
    errors.push("GitHub ref may only contain letters, digits, '.', '_', '-' and '/'.");
    return failed();
  }
  if (ref.startsWith("/") || ref.endsWith("/") || ref.includes("//")) {
    errors.push("GitHub ref must not start/end with '/' or contain empty path segments.");
  }
  if (ref.includes("..") || ref.includes("@{") || ref === "@" || ref.startsWith("-")) {
    errors.push("GitHub ref contains an unsafe sequence.");
  }
  if (ref.endsWith(".") || ref.endsWith(".lock")) {
    errors.push("GitHub ref must not end with '.' or '.lock'.");
  }
  for (const segment of ref.split("/")) {
    if (!segment || segment === "." || segment === ".." || segment.startsWith(".")) {
      errors.push("GitHub ref must contain safe, normalized path segments.");
      break;
    }
    if (!SEGMENT_PATTERN.test(segment)) {
      errors.push("GitHub ref contains an unsafe path segment.");
      break;
    }
  }
  if (errors.length) return failed();
  return { ok: true, valid: true, errors: [], ref };
}

export function isValidRef(ref: unknown): boolean {
  return validateRef(ref).valid;
}

/**
 * Validate a relative skill path ending in `SKILL.md` (no absolute paths, backslashes,
 * nulls, traversal, empty segments, or unsafe characters). Max 256 chars.
 */
export function validateSkillPath(rawPath: unknown): SkillPathValidation {
  const errors: string[] = [];
  const failed = (): SkillPathValidation => ({
    ok: false,
    valid: false,
    errors,
    path: "",
    segments: [],
  });
  if (typeof rawPath !== "string" || !rawPath) {
    errors.push("Skill path must be a non-empty relative path ending in SKILL.md.");
    return failed();
  }
  if (rawPath.length > MAX_SKILL_PATH_CHARS) {
    errors.push(`Skill path exceeds ${MAX_SKILL_PATH_CHARS} characters.`);
    return failed();
  }
  if (hasUnsafeWhitespace(rawPath) || rawPath.includes("\\")) {
    errors.push("Skill path must not contain whitespace, backslashes, or control characters.");
    return failed();
  }
  if (rawPath.startsWith("/") || /^[A-Za-z]:/.test(rawPath)) {
    errors.push("Skill path must be relative and must not start with '/' or a drive letter.");
    return failed();
  }
  if (rawPath.includes("..")) {
    errors.push("Skill path must not contain '..' traversal.");
    return failed();
  }
  if (!PATH_CHARSET_PATTERN.test(rawPath)) {
    errors.push("Skill path may only contain letters, digits, '.', '_', '-' and '/'.");
    return failed();
  }
  if (rawPath.endsWith("/") || rawPath.includes("//")) {
    errors.push("Skill path must not contain empty segments or a trailing '/'.");
    return failed();
  }
  const segments = rawPath.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === ".." || !SEGMENT_PATTERN.test(segment)) {
      errors.push("Skill path must contain only safe, normalized segments.");
      return failed();
    }
  }
  if (segments[segments.length - 1] !== SKILL_FILENAME) {
    errors.push("Skill path must end with SKILL.md.");
    return failed();
  }
  return { ok: true, valid: true, errors: [], path: rawPath, segments };
}

export function isValidSkillPath(rawPath: unknown): boolean {
  return validateSkillPath(rawPath).valid;
}

function validateRoot(root: unknown): string[] {
  const errors: string[] = [];
  if (typeof root !== "string" || !root) return ["Skill root must be a non-empty relative path."];
  if (root.length > 160 || hasUnsafeWhitespace(root) || root.includes("\\")) {
    return ["Skill root must not contain whitespace, backslashes, or control characters."];
  }
  if (root.startsWith("/") || /^[A-Za-z]:/.test(root)) {
    return ["Skill root must be relative."];
  }
  if (root.includes("..") || root.includes("//") || root.startsWith("./")) {
    return ["Skill root must not contain traversal or empty segments."];
  }
  for (const segment of root.replace(/\/+$/, "").split("/")) {
    if (!segment || segment === "." || segment === ".." || !ROOT_SEGMENT_PATTERN.test(segment)) {
      return ["Skill root must contain only safe, normalized segments."];
    }
  }
  return errors;
}

/** Validate that a URL is an https raw.githubusercontent.com URL with no credentials/query. */
export function validateSkillUrl(url: unknown): SkillUrlValidation {
  const errors: string[] = [];
  const failed = (): SkillUrlValidation => ({ ok: false, valid: false, errors, url: "" });
  if (typeof url !== "string" || !url) {
    errors.push("Skill URL must be a non-empty string.");
    return failed();
  }
  if (url.length > MAX_SKILL_URL_CHARS) {
    errors.push(`Skill URL exceeds ${MAX_SKILL_URL_CHARS} characters.`);
    return failed();
  }
  if (hasUnsafeWhitespace(url) || url.includes("\\") || url.includes("..")) {
    errors.push("Skill URL contains unsafe characters or traversal sequences.");
    return failed();
  }
  if (!url.startsWith(`${GITHUB_RAW_BASE}/`)) {
    errors.push("Skill URL must be served from raw.githubusercontent.com.");
    return failed();
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    errors.push("Skill URL is not a valid URL.");
    return failed();
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname !== GITHUB_RAW_HOST ||
    parsed.username ||
    parsed.password ||
    parsed.port ||
    parsed.search ||
    parsed.hash
  ) {
    errors.push("Skill URL must be https://raw.githubusercontent.com without credentials/query.");
    return failed();
  }
  if (!parsed.pathname.endsWith(`/${SKILL_FILENAME}`)) {
    errors.push("Skill URL path must end with SKILL.md.");
    return failed();
  }
  return { ok: true, valid: true, errors: [], url };
}

export function isAllowedSkillUrl(url: unknown): boolean {
  return validateSkillUrl(url).valid;
}

/* -------------------------------------------------------------------------------------------
 * URL building
 * ----------------------------------------------------------------------------------------- */

function normalizeRawUrlInput(
  first: RawSkillUrlInput | string,
  second?: string,
  third?: string,
): RawSkillUrlInput {
  if (typeof first === "string") {
    if (third !== undefined) return { repo: first, ref: second, path: third };
    if (second && second.endsWith(SKILL_FILENAME)) return { repo: first, path: second };
    return { repo: first, ref: second, path: "" };
  }
  return first;
}

/**
 * Build the only fetchable raw skill URL for validated inputs.
 * Accepts `{ repo, ref?, path }` or positional `(repo, ref, path)`.
 * Throws `SkillRegistryError` for any invalid repository, ref, or path.
 */
export function buildRawSkillUrl(input: RawSkillUrlInput): string;
export function buildRawSkillUrl(repo: string, ref: string | undefined, path: string): string;
export function buildRawSkillUrl(
  first: RawSkillUrlInput | string,
  second?: string,
  third?: string,
): string {
  const input = normalizeRawUrlInput(first, second, third);
  if (!input || typeof input !== "object") {
    throw new SkillRegistryError(
      "invalid_options",
      "Provide repo, ref and path to build a skill URL.",
    );
  }
  const repoResult = validateGitHubRepo(input.repo, { allowedRepos: input.allowedRepos });
  if (!repoResult.valid) {
    throw new SkillRegistryError("invalid_repo", repoResult.errors.join(" "));
  }
  const refValue = input.ref === undefined ? DEFAULT_SKILL_REF : input.ref;
  const refResult = validateRef(refValue);
  if (!refResult.valid) {
    throw new SkillRegistryError("invalid_ref", refResult.errors.join(" "));
  }
  const pathResult = validateSkillPath(input.path);
  if (!pathResult.valid) {
    throw new SkillRegistryError("invalid_path", pathResult.errors.join(" "));
  }
  const url = `${GITHUB_RAW_BASE}/${repoResult.repo}/${refResult.ref}/${pathResult.path}`;
  const urlResult = validateSkillUrl(url);
  if (!urlResult.valid) {
    throw new SkillRegistryError("invalid_url", urlResult.errors.join(" "));
  }
  return urlResult.url;
}

/* -------------------------------------------------------------------------------------------
 * SHA-256 (Web Crypto with pure-JS fallback)
 * ----------------------------------------------------------------------------------------- */

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let index = 0; index < bytes.length; index += 1) {
    out += bytes[index].toString(16).padStart(2, "0");
  }
  return out;
}

/** Pure-JS synchronous SHA-256 over UTF-8 text (or raw bytes). Browser-safe. */
export function sha256HexSync(input: string | Uint8Array): string {
  const data = typeof input === "string" ? utf8Bytes(input) : input;
  if (!(data instanceof Uint8Array)) {
    throw new SkillRegistryError("invalid_options", "SHA-256 input must be text or bytes.");
  }
  const bitLength = data.length * 8;
  const paddedLength = Math.ceil((data.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  const high = Math.floor(bitLength / 0x100000000) >>> 0;
  const low = (bitLength % 0x100000000) >>> 0;
  view.setUint32(paddedLength - 8, high, false);
  view.setUint32(paddedLength - 4, low, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let index = 0; index < 16; index += 1) {
      w[index] = view.getUint32(offset + index * 4, false);
    }
    for (let index = 16; index < 64; index += 1) {
      const s0 = rotr(w[index - 15], 7) ^ rotr(w[index - 15], 18) ^ (w[index - 15] >>> 3);
      const s1 = rotr(w[index - 2], 17) ^ rotr(w[index - 2], 19) ^ (w[index - 2] >>> 10);
      w[index] = (w[index - 16] + s0 + w[index - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let index = 0; index < 64; index += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[index] + w[index]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((value) => (value >>> 0).toString(16).padStart(8, "0"))
    .join("");
}

/** SHA-256 over UTF-8 text/bytes using Web Crypto when available, pure JS otherwise. */
export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const bytes = typeof input === "string" ? utf8Bytes(input) : input;
  if (!(bytes instanceof Uint8Array)) {
    throw new SkillRegistryError("invalid_options", "SHA-256 input must be text or bytes.");
  }
  const cryptoApi = typeof globalThis === "undefined" ? undefined : globalThis.crypto;
  const subtle = cryptoApi && cryptoApi.subtle ? cryptoApi.subtle : undefined;
  if (subtle && typeof subtle.digest === "function") {
    try {
      const digest = await subtle.digest("SHA-256", bytes as unknown as BufferSource);
      return bytesToHex(new Uint8Array(digest));
    } catch {
      // Non-secure context or restricted Web Crypto: fall back to the pure-JS implementation.
    }
  }
  return sha256HexSync(bytes);
}

/** Normalize an expected digest: trim, lowercase, strip `sha256:` or `sha256=` prefix. */
export function normalizeSha256Digest(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let clean = value.trim().toLowerCase();
  if (clean.startsWith("sha256:")) clean = clean.slice("sha256:".length).trim();
  else if (clean.startsWith("sha256=")) clean = clean.slice("sha256=".length).trim();
  if (!SHA256_HEX_PATTERN.test(clean)) return null;
  return clean;
}

/** Constant-time-ish comparison of two normalized 64-char hex digests. */
function constantTimeHexEqual(left: string, right: string): boolean {
  if (left.length !== 64 || right.length !== 64) return false;
  let diff = 0;
  for (let index = 0; index < 64; index += 1) {
    diff |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return diff === 0;
}

/** Verify content against an expected SHA-256 digest (case-insensitive, optional prefix). */
export async function verifySkillSha256(
  content: string | Uint8Array,
  expectedSha256: string,
): Promise<boolean> {
  const expected = normalizeSha256Digest(expectedSha256);
  if (!expected) return false;
  const actual = await sha256Hex(content);
  return constantTimeHexEqual(actual, expected);
}

/* -------------------------------------------------------------------------------------------
 * Manifest parsing
 * ----------------------------------------------------------------------------------------- */

function splitListValue(raw: string | undefined): string[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  let value = raw.trim();
  if (
    (value.startsWith("[") && value.endsWith("]")) ||
    (value.startsWith("(") && value.endsWith(")"))
  ) {
    value = value.slice(1, -1);
  }
  const parts = value.includes(",") ? value.split(",") : value.split("|");
  return dedupeStrings(
    parts
      .map((item) =>
        item
          .trim()
          .replace(/^["'`]+|["'`]+$/g, "")
          .replace(/\s+/g, " ")
          .slice(0, 120),
      )
      .filter(Boolean),
  );
}

function extractBodyList(body: string, headingPattern: RegExp): string[] {
  const items: string[] = [];
  let inSection = false;
  for (const line of body.split("\n")) {
    if (/^#{1,6}\s+/.test(line)) {
      inSection = headingPattern.test(line.trim());
      continue;
    }
    if (!inSection) continue;
    const match = /^\s*[-*]\s+(.+)$/.exec(line);
    if (!match) continue;
    const item = match[1]
      .trim()
      .replace(/^["'`]+|["'`]+$/g, "")
      .replace(/\s+/g, " ");
    if (item) items.push(item.slice(0, 120));
  }
  return items;
}

function emptyManifest(errors: string[] = []): SkillManifest {
  return {
    ok: false,
    valid: false,
    errors,
    name: "",
    description: "",
    triggers: [],
    tags: [],
    frontmatter: { name: "", description: "" },
    body: "",
    markdown: "",
  };
}

/** Parse and validate a SKILL.md manifest (strict frontmatter, triggers, tags). */
export function parseSkillManifest(markdown: unknown): SkillManifest {
  if (typeof markdown !== "string") {
    return emptyManifest(["SKILL.md must be text."]);
  }
  const normalized = normalizeLf(markdown);
  const validation = validateSkillFrontmatter(normalized);
  const frontmatter = validation.frontmatter;
  const body = validation.body;
  const triggers = dedupeStrings([
    ...splitListValue(frontmatter.triggers),
    ...splitListValue(frontmatter.keywords),
    ...extractBodyList(body, /^##\s+triggers?\s*$/i),
  ]);
  const tags = dedupeStrings([
    ...splitListValue(frontmatter.tags),
    ...extractBodyList(body, /^##\s+tags?\s*$/i),
  ]);
  const name = (frontmatter.name ?? "").trim();
  const description = (frontmatter.description ?? "").trim().slice(0, MAX_SKILL_DESCRIPTION_CHARS);
  return {
    ok: validation.valid,
    valid: validation.valid,
    errors: validation.errors,
    name,
    description,
    triggers,
    tags,
    frontmatter,
    body,
    markdown: normalized,
  };
}

export function collectSkillWarnings(markdown: string): string[] {
  const warnings: string[] = [];
  if (typeof markdown !== "string" || !markdown) return warnings;
  if (redactSecrets(markdown) !== markdown) {
    warnings.push(
      "SKILL.md appears to contain secret-like text (tokens or credentials); review the content before installing.",
    );
  }
  if (markdown.length > MAX_SKILL_DRAFT_CHARS) {
    warnings.push(
      `SKILL.md exceeds ${MAX_SKILL_DRAFT_CHARS} characters and may be truncated by skill loaders.`,
    );
  }
  return warnings;
}

/* -------------------------------------------------------------------------------------------
 * Network fetching (bounded, timeout via AbortController, redacted errors)
 * ----------------------------------------------------------------------------------------- */

type RequestFailure = {
  ok: false;
  code: SkillRegistryErrorCode;
  error: string;
  status?: number;
};

type RequestSuccess = {
  ok: true;
  text: string;
  contentType: string;
  bytes: number;
};

type RequestResult = RequestSuccess | RequestFailure;

function requestFailure(
  code: SkillRegistryErrorCode,
  message: unknown,
  status?: number,
): RequestFailure {
  const safe = boundedRedacted(message);
  return status === undefined
    ? { ok: false, code, error: safe }
    : { ok: false, code, error: safe, status };
}

function getHeader(headers: HeadersLike | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const maybeGet = (headers as { get?: unknown }).get;
  if (typeof maybeGet === "function") {
    try {
      const value = (maybeGet as (headerName: string) => string | null).call(headers, name);
      return typeof value === "string" ? value : undefined;
    } catch {
      return undefined;
    }
  }
  const record = headers as Record<string, string | undefined>;
  const wanted = name.toLowerCase();
  for (const key of Object.keys(record)) {
    if (key.toLowerCase() === wanted) {
      const value = record[key];
      return typeof value === "string" ? value : undefined;
    }
  }
  return undefined;
}

function isAllowedContentType(contentType: string, allowed: "raw" | "json" | "any"): boolean {
  if (!contentType) return true;
  const base = contentType.split(";")[0].trim().toLowerCase();
  if (!base) return true;
  if (allowed === "any") return true;
  if (allowed === "json") {
    return (
      base === "application/json" ||
      base === "application/vnd.github+json" ||
      base === "application/vnd.github.v3+json" ||
      base.endsWith("+json") ||
      base === "text/plain"
    );
  }
  return (
    base === "text/plain" ||
    base === "text/markdown" ||
    base === "text/x-markdown" ||
    base === "text/md" ||
    base === "application/markdown" ||
    base === "application/x-markdown" ||
    base === "application/octet-stream"
  );
}

function resolveFetcher(fetcher?: Fetcher): Fetcher | undefined {
  if (typeof fetcher === "function") return fetcher;
  const globalFetch = typeof globalThis === "undefined" ? undefined : globalThis.fetch;
  if (typeof globalFetch === "function") {
    return globalFetch.bind(globalThis) as unknown as Fetcher;
  }
  return undefined;
}

type RequestTextOptions = {
  url: string;
  fetcher: Fetcher;
  headers?: Record<string, string>;
  timeoutMs: number;
  maxBytes: number;
  signal?: AbortSignal;
  contentType: "raw" | "json" | "any";
  label: string;
};

async function requestText(options: RequestTextOptions): Promise<RequestResult> {
  const { url, fetcher, timeoutMs, maxBytes, signal, label } = options;
  if (signal?.aborted) return requestFailure("aborted", `Fetching ${label} was aborted.`);
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const abortFromCaller = () => controller.abort();
  if (signal) {
    signal.addEventListener("abort", abortFromCaller, { once: true });
    if (signal.aborted) controller.abort();
  }
  const timeoutMessage = `Timed out while fetching ${label} from GitHub.`;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(new SkillRegistryError("timeout", timeoutMessage));
    }, timeoutMs);
  });

  const work = (async (): Promise<RequestResult> => {
    let response: FetchResponseLike;
    try {
      response = await fetcher(url, {
        method: "GET",
        headers: options.headers,
        signal: controller.signal,
        redirect: "error",
      });
    } catch (error) {
      if (timedOut) return requestFailure("timeout", timeoutMessage);
      if (controller.signal.aborted || isAbortLike(error)) {
        return requestFailure("aborted", `Fetching ${label} was aborted.`);
      }
      return requestFailure(
        "network_error",
        `Could not fetch ${label} from GitHub: ${boundedRedacted(errorMessage(error))}`,
      );
    }
    if (controller.signal.aborted && !timedOut) {
      return requestFailure("aborted", `Fetching ${label} was aborted.`);
    }
    if (timedOut) return requestFailure("timeout", timeoutMessage);
    if (!response || typeof response !== "object") {
      return requestFailure(
        "invalid_response",
        `GitHub returned an invalid response for ${label}.`,
      );
    }
    const status = typeof response.status === "number" ? response.status : 0;
    const responseOk =
      typeof response.ok === "boolean" ? response.ok : status >= 200 && status < 300;
    if (!responseOk) {
      const hint =
        status === 403 || status === 429
          ? " Check repository visibility or GitHub rate limits."
          : status === 404
            ? " Check the repository, ref and SKILL.md path."
            : "";
      return requestFailure(
        "http_error",
        `GitHub returned HTTP ${status || "error"} while fetching ${label}.${hint}`,
        status || undefined,
      );
    }
    const contentType = (getHeader(response.headers, "content-type") ?? "").toLowerCase();
    if (!isAllowedContentType(contentType, options.contentType)) {
      return requestFailure(
        "unsupported_content",
        `GitHub returned an unsupported content type for ${label}.`,
      );
    }
    const declaredLength = getHeader(response.headers, "content-length");
    if (declaredLength) {
      const parsedLength = Number(declaredLength);
      if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
        return requestFailure(
          "too_large",
          `Refused to download ${label}: response exceeds the ${maxBytes} byte limit.`,
        );
      }
    }
    if (typeof response.text !== "function") {
      return requestFailure("invalid_response", `GitHub returned no text body for ${label}.`);
    }
    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      if (timedOut) return requestFailure("timeout", timeoutMessage);
      if (controller.signal.aborted || isAbortLike(error)) {
        return requestFailure("aborted", `Fetching ${label} was aborted.`);
      }
      return requestFailure(
        "network_error",
        `Could not read ${label} from GitHub: ${boundedRedacted(errorMessage(error))}`,
      );
    }
    if (typeof text !== "string") {
      return requestFailure("invalid_response", `GitHub returned a non-text body for ${label}.`);
    }
    if (text.length > maxBytes) {
      return requestFailure(
        "too_large",
        `Refused to download ${label}: response exceeds the ${maxBytes} byte limit.`,
      );
    }
    const byteLength = utf8ByteLength(text);
    if (byteLength > maxBytes) {
      return requestFailure(
        "too_large",
        `Refused to download ${label}: response exceeds the ${maxBytes} byte limit.`,
      );
    }
    return { ok: true, text, contentType, bytes: byteLength };
  })();

  try {
    const result = await Promise.race([work, timeoutPromise]);
    if (timedOut && !result.ok) return requestFailure("timeout", timeoutMessage);
    return result;
  } catch (error) {
    if (timedOut || (error instanceof SkillRegistryError && error.code === "timeout")) {
      return requestFailure("timeout", timeoutMessage);
    }
    return requestFailure(
      "network_error",
      `Could not fetch ${label} from GitHub: ${boundedRedacted(errorMessage(error))}`,
    );
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", abortFromCaller);
  }
}

function buildGitHubHeaders(
  token: string | undefined,
  accept: string,
  extra?: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = { Accept: accept };
  const cleanToken = typeof token === "string" ? sanitizeHeaderValue(token) : "";
  if (cleanToken) headers.Authorization = `Bearer ${cleanToken}`;
  if (extra) {
    for (const key of Object.keys(extra)) {
      const value = extra[key];
      if (typeof value === "string") headers[key] = sanitizeHeaderValue(value);
    }
  }
  return headers;
}

/* -------------------------------------------------------------------------------------------
 * Fetching a SKILL.md from GitHub
 * ----------------------------------------------------------------------------------------- */

function normalizeFetchOptions(
  optionsOrRepo: FetchSkillOptions | string,
  second?: Fetcher | string | Partial<FetchSkillOptions>,
  third?: string,
  fourth?: Partial<FetchSkillOptions> | Fetcher,
): { options: FetchSkillOptions; fetcher?: Fetcher } {
  if (typeof optionsOrRepo === "string") {
    const ref = typeof second === "string" ? second : undefined;
    const extra = fourth && typeof fourth === "object" && !Array.isArray(fourth) ? fourth : {};
    const options: FetchSkillOptions = {
      ...extra,
      repo: optionsOrRepo,
      ref: ref ?? extra.ref,
      path: third ?? extra.path ?? "",
    };
    if (second && typeof second === "object" && !Array.isArray(second)) {
      options.fetcher = (second as Partial<FetchSkillOptions>).fetcher ?? options.fetcher;
    }
    if (typeof fourth === "function") {
      return { options, fetcher: fourth as Fetcher };
    }
    return { options };
  }
  let options: FetchSkillOptions = optionsOrRepo ?? ({} as FetchSkillOptions);
  let fetcher: Fetcher | undefined;
  if (typeof second === "function") {
    fetcher = second;
  } else if (second && typeof second === "object" && !Array.isArray(second)) {
    const extra = second as Partial<FetchSkillOptions>;
    options = { ...options, ...extra };
    if (typeof extra.fetcher === "function") fetcher = extra.fetcher;
  }
  return { options, fetcher };
}

/**
 * Validate inputs, fetch a single `SKILL.md` from raw.githubusercontent.com, verify size
 * and optional digest, and parse the manifest. Never throws for network/validation errors;
 * returns `{ ok: false, code, error, errors }` with a redacted, bounded message.
 */
export async function fetchSkillFromGitHub(
  options: FetchSkillOptions,
  fetcher?: Fetcher,
): Promise<FetchSkillResult>;
export async function fetchSkillFromGitHub(
  repo: string,
  ref: string | undefined,
  path: string,
  options?: Partial<FetchSkillOptions> | Fetcher,
): Promise<FetchSkillResult>;
export async function fetchSkillFromGitHub(
  optionsOrRepo: FetchSkillOptions | string,
  second?: Fetcher | string | Partial<FetchSkillOptions>,
  third?: string,
  fourth?: Partial<FetchSkillOptions> | Fetcher,
): Promise<FetchSkillResult> {
  const normalized = normalizeFetchOptions(optionsOrRepo, second, third, fourth);
  const options = normalized.options;
  if (!options || typeof options !== "object") {
    return {
      ok: false,
      error: "Provide fetch options with repo, ref and path.",
      errors: ["invalid options"],
      code: "invalid_options",
    };
  }
  const repoResult = validateGitHubRepo(options.repo, { allowedRepos: options.allowedRepos });
  if (!repoResult.valid) {
    return {
      ok: false,
      error: repoResult.errors.join(" "),
      errors: repoResult.errors,
      code: "invalid_repo",
    };
  }
  const refValue = options.ref === undefined ? DEFAULT_SKILL_REF : options.ref;
  const refResult = validateRef(refValue);
  if (!refResult.valid) {
    return {
      ok: false,
      error: refResult.errors.join(" "),
      errors: refResult.errors,
      code: "invalid_ref",
    };
  }
  const pathResult = validateSkillPath(options.path);
  if (!pathResult.valid) {
    return {
      ok: false,
      error: pathResult.errors.join(" "),
      errors: pathResult.errors,
      code: "invalid_path",
    };
  }
  let url: string;
  try {
    url = buildRawSkillUrl({
      repo: repoResult.repo,
      ref: refResult.ref,
      path: pathResult.path,
      allowedRepos: options.allowedRepos,
    });
  } catch (error) {
    if (error instanceof SkillRegistryError) {
      return {
        ok: false,
        error: boundedRedacted(error.message),
        errors: [boundedRedacted(error.message)],
        code: error.code,
      };
    }
    return {
      ok: false,
      error: "Could not build a safe GitHub skill URL.",
      errors: ["invalid url"],
      code: "invalid_url",
    };
  }
  const expectedRaw = options.expectedSha256 ?? options.sha256;
  let expectedDigest: string | undefined;
  if (expectedRaw !== undefined) {
    const normalizedDigest = normalizeSha256Digest(expectedRaw);
    if (!normalizedDigest) {
      const message =
        "Expected SHA-256 digest must be 64 hex characters (optionally prefixed with sha256:).";
      return {
        ok: false,
        error: message,
        errors: [message],
        code: "invalid_digest",
      };
    }
    expectedDigest = normalizedDigest;
  }
  const fetcher = normalized.fetcher ?? options.fetcher ?? resolveFetcher();
  if (!fetcher) {
    return {
      ok: false,
      error: "No fetch implementation is available for GitHub skill downloads.",
      errors: ["missing fetcher"],
      code: "missing_fetcher",
    };
  }
  const timeoutMs = normalizePositiveInt(
    options.timeoutMs,
    DEFAULT_FETCH_TIMEOUT_MS,
    1,
    MAX_FETCH_TIMEOUT_MS,
  );
  const maxBytes = normalizePositiveInt(options.maxBytes, MAX_SKILL_BYTES, 1, MAX_TREE_BYTES);
  const headers = buildGitHubHeaders(
    options.token,
    "text/plain, text/markdown;q=0.9",
    options.headers,
  );
  const response = await requestText({
    url,
    fetcher,
    headers,
    timeoutMs,
    maxBytes,
    signal: options.signal,
    contentType: "raw",
    label: SKILL_FILENAME,
  });
  if (!response.ok) {
    return {
      ok: false,
      error: response.error,
      errors: [response.error],
      code: response.code,
      ...(response.status !== undefined ? { status: response.status } : {}),
    };
  }
  const markdown = normalizeLf(response.text);
  const manifest = parseSkillManifest(markdown);
  if (!manifest.ok) {
    const message = boundedRedacted(
      `Fetched file is not a valid SKILL.md: ${manifest.errors.join(" ")}`,
    );
    return {
      ok: false,
      error: message,
      errors: manifest.errors,
      code: "invalid_manifest",
    };
  }
  const sha256 = await sha256Hex(markdown);
  if (expectedDigest && !constantTimeHexEqual(sha256, expectedDigest)) {
    const message = "Fetched SKILL.md SHA-256 did not match the expected digest.";
    return {
      ok: false,
      error: message,
      errors: [message],
      code: "digest_mismatch",
    };
  }
  const bytes = utf8ByteLength(markdown);
  const warnings = collectSkillWarnings(markdown);
  const source: SkillSourceInfo = {
    repo: repoResult.repo,
    owner: repoResult.owner,
    repoName: repoResult.repoName,
    ref: refResult.ref,
    path: pathResult.path,
    url,
  };
  const validation: SkillFrontmatterValidation = {
    ok: manifest.ok,
    valid: manifest.valid,
    errors: manifest.errors,
    frontmatter: manifest.frontmatter,
    body: manifest.body,
  };
  const skill: FetchedSkill = {
    name: manifest.name,
    description: manifest.description,
    triggers: manifest.triggers,
    tags: manifest.tags,
    repo: repoResult.repo,
    owner: repoResult.owner,
    repoName: repoResult.repoName,
    ref: refResult.ref,
    path: pathResult.path,
    url,
    source,
    markdown,
    content: markdown,
    bytes,
    sha256,
    digest: sha256,
    frontmatter: manifest.frontmatter,
    manifest,
    metadata: manifest,
    validation,
    warnings,
  };
  return { ok: true, skill };
}

/* -------------------------------------------------------------------------------------------
 * Repository tree listing + catalogue parsing
 * ----------------------------------------------------------------------------------------- */

function deriveSkillFolderName(skillPath: string): string {
  const segments = skillPath.split("/");
  if (segments.length >= 2) return segments[segments.length - 2];
  return "skill";
}

function parseRepoTreeInput(value: unknown): {
  tree?: unknown[];
  rootTruncated?: boolean;
  error?: string;
} {
  let parsed: unknown = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      return { error: "Repository tree response is not valid JSON." };
    }
  }
  if (Array.isArray(parsed)) return { tree: parsed };
  if (parsed && typeof parsed === "object") {
    const record = parsed as { tree?: unknown; truncated?: unknown };
    if (Array.isArray(record.tree)) {
      return {
        tree: record.tree,
        rootTruncated: record.truncated === true,
      };
    }
  }
  return { error: "Repository tree response is missing a `tree` array." };
}

/** Extract validated `SKILL.md` candidate paths from a GitHub git-tree response. */
export function parseRepoTree(
  input: unknown,
  options: RepoTreeParseOptions = {},
): RepoTreeParseResult {
  const parsed = parseRepoTreeInput(input);
  if (parsed.error || !parsed.tree) {
    const message = parsed.error ?? "Repository tree response is invalid.";
    return { ok: false, valid: false, skills: [], paths: [], errors: [message], truncated: false };
  }
  const prefix = typeof options.prefix === "string" && options.prefix ? options.prefix : undefined;
  if (prefix !== undefined) {
    const prefixCheck = validateSkillPath(`${prefix.replace(/\/+$/, "")}/SKILL.md`);
    if (!prefixCheck.valid) {
      return {
        ok: false,
        valid: false,
        skills: [],
        paths: [],
        errors: ["Repository tree prefix contains unsafe path segments."],
        truncated: false,
      };
    }
  }
  const maxSkills = normalizePositiveInt(
    options.maxSkills,
    MAX_LISTED_SKILLS,
    1,
    MAX_LISTED_SKILLS,
  );
  const repoResult =
    typeof options.repo === "string"
      ? validateGitHubRepo(options.repo)
      : { valid: false, repo: "", owner: "", repoName: "" };
  const refResult =
    typeof options.ref === "string" ? validateRef(options.ref) : { valid: false, ref: "" };
  const seen = new Set<string>();
  const candidates: RepoTreeSkill[] = [];
  for (const entry of parsed.tree) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as { path?: unknown; type?: unknown; sha?: unknown };
    if (typeof record.path !== "string") continue;
    if (record.type !== undefined && record.type !== "blob") continue;
    const candidatePath = record.path;
    if (!candidatePath.endsWith(SKILL_FILENAME)) continue;
    if (prefix !== undefined && !candidatePath.startsWith(`${prefix.replace(/\/+$/, "")}/`)) {
      continue;
    }
    const pathResult = validateSkillPath(candidatePath);
    if (!pathResult.valid) continue;
    const key = pathResult.path.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    let url: string | undefined;
    if (repoResult.valid && refResult.valid) {
      try {
        url = buildRawSkillUrl({
          repo: repoResult.repo,
          ref: refResult.ref,
          path: pathResult.path,
        });
      } catch {
        url = undefined;
      }
    }
    candidates.push({
      path: pathResult.path,
      name: deriveSkillFolderName(pathResult.path),
      ...(typeof record.sha === "string" && /^[0-9a-f]{40,64}$/i.test(record.sha)
        ? { sha: record.sha }
        : {}),
      ...(url ? { url } : {}),
    });
  }
  candidates.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  const truncated = parsed.rootTruncated === true || candidates.length > maxSkills;
  const skills = candidates.slice(0, maxSkills);
  return {
    ok: true,
    valid: true,
    skills,
    paths: skills.map((skill) => skill.path),
    errors: [],
    truncated,
  };
}

function buildTreeApiUrl(repo: RepoValidation, ref: string): string {
  const url = `${GITHUB_API_BASE}/repos/${repo.owner}/${repo.repoName}/git/trees/${encodeURIComponent(ref)}?recursive=1`;
  if (url.length > MAX_SKILL_URL_CHARS) {
    throw new SkillRegistryError("invalid_url", "Repository tree API URL is too long.");
  }
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" || parsed.hostname !== GITHUB_API_HOST) {
    throw new SkillRegistryError("invalid_url", "Repository tree URL must use api.github.com.");
  }
  return url;
}

function normalizeListOptions(
  optionsOrRepo: ListCommunitySkillsOptions | string,
  second?: Fetcher | string,
  third?: Partial<ListCommunitySkillsOptions> | Fetcher,
): { options: ListCommunitySkillsOptions; fetcher?: Fetcher } {
  if (typeof optionsOrRepo === "string") {
    const ref = typeof second === "string" ? second : undefined;
    const extra =
      third && typeof third === "object" && typeof third !== "function"
        ? (third as Partial<ListCommunitySkillsOptions>)
        : {};
    const fetcher = typeof third === "function" ? third : (extra as { fetcher?: Fetcher }).fetcher;
    return {
      options: { ...extra, repo: optionsOrRepo, ref: ref ?? extra.ref },
      fetcher,
    };
  }
  const options: ListCommunitySkillsOptions = optionsOrRepo ?? ({} as ListCommunitySkillsOptions);
  return {
    options,
    fetcher: typeof second === "function" ? second : options.fetcher,
  };
}

/** List candidate `SKILL.md` files in a public GitHub repository via the trees API. */
export async function listCommunitySkills(
  options: ListCommunitySkillsOptions,
  fetcher?: Fetcher,
): Promise<ListCommunitySkillsResult>;
export async function listCommunitySkills(
  repo: string,
  ref?: string,
  options?: Partial<ListCommunitySkillsOptions> | Fetcher,
): Promise<ListCommunitySkillsResult>;
export async function listCommunitySkills(
  optionsOrRepo: ListCommunitySkillsOptions | string,
  second?: Fetcher | string,
  third?: Partial<ListCommunitySkillsOptions> | Fetcher,
): Promise<ListCommunitySkillsResult> {
  const normalized = normalizeListOptions(optionsOrRepo, second, third);
  const options = normalized.options;
  if (!options || typeof options !== "object") {
    return {
      ok: false,
      valid: false,
      repo: "",
      owner: "",
      repoName: "",
      ref: "",
      skills: [],
      paths: [],
      errors: ["Provide list options with a GitHub repo."],
      error: "Provide list options with a GitHub repo.",
      code: "invalid_options",
    };
  }
  const repoResult = validateGitHubRepo(options.repo, { allowedRepos: options.allowedRepos });
  if (!repoResult.valid) {
    return {
      ok: false,
      valid: false,
      repo: typeof options.repo === "string" ? options.repo : "",
      owner: "",
      repoName: "",
      ref: options.ref ?? DEFAULT_SKILL_REF,
      skills: [],
      paths: [],
      errors: repoResult.errors,
      error: repoResult.errors.join(" "),
      code: "invalid_repo",
    };
  }
  const refValue = options.ref === undefined ? DEFAULT_SKILL_REF : options.ref;
  const refResult = validateRef(refValue);
  if (!refResult.valid) {
    return {
      ok: false,
      valid: false,
      repo: repoResult.repo,
      owner: repoResult.owner,
      repoName: repoResult.repoName,
      ref: "",
      skills: [],
      paths: [],
      errors: refResult.errors,
      error: refResult.errors.join(" "),
      code: "invalid_ref",
    };
  }
  let url: string;
  try {
    url = buildTreeApiUrl(repoResult, refResult.ref);
  } catch (error) {
    const message =
      error instanceof SkillRegistryError ? boundedRedacted(error.message) : "Invalid tree URL.";
    return {
      ok: false,
      valid: false,
      repo: repoResult.repo,
      owner: repoResult.owner,
      repoName: repoResult.repoName,
      ref: refResult.ref,
      skills: [],
      paths: [],
      errors: [message],
      error: message,
      code: "invalid_url",
    };
  }
  const fetcher = normalized.fetcher ?? options.fetcher ?? resolveFetcher();
  if (!fetcher) {
    return {
      ok: false,
      valid: false,
      repo: repoResult.repo,
      owner: repoResult.owner,
      repoName: repoResult.repoName,
      ref: refResult.ref,
      skills: [],
      paths: [],
      errors: ["No fetch implementation is available for GitHub skill listings."],
      error: "No fetch implementation is available for GitHub skill listings.",
      code: "missing_fetcher",
    };
  }
  const timeoutMs = normalizePositiveInt(
    options.timeoutMs,
    DEFAULT_FETCH_TIMEOUT_MS,
    1,
    MAX_FETCH_TIMEOUT_MS,
  );
  const maxBytes = normalizePositiveInt(options.maxBytes, MAX_TREE_BYTES, 1, MAX_TREE_BYTES);
  const headers = buildGitHubHeaders(options.token, "application/vnd.github+json", {
    "X-GitHub-Api-Version": "2022-11-28",
  });
  const response = await requestText({
    url,
    fetcher,
    headers,
    timeoutMs,
    maxBytes,
    signal: options.signal,
    contentType: "json",
    label: "repository tree",
  });
  if (!response.ok) {
    return {
      ok: false,
      valid: false,
      repo: repoResult.repo,
      owner: repoResult.owner,
      repoName: repoResult.repoName,
      ref: refResult.ref,
      skills: [],
      paths: [],
      errors: [response.error],
      error: response.error,
      code: response.code,
      ...(response.status !== undefined ? { status: response.status } : {}),
    };
  }
  const parsed = parseRepoTree(response.text, {
    repo: repoResult.repo,
    ref: refResult.ref,
    maxSkills: options.maxSkills,
    prefix: options.prefix,
  });
  if (!parsed.ok) {
    return {
      ok: false,
      valid: false,
      repo: repoResult.repo,
      owner: repoResult.owner,
      repoName: repoResult.repoName,
      ref: refResult.ref,
      skills: [],
      paths: [],
      errors: parsed.errors,
      error: parsed.errors.join(" "),
      code: "invalid_response",
    };
  }
  return {
    ok: true,
    valid: true,
    repo: repoResult.repo,
    owner: repoResult.owner,
    repoName: repoResult.repoName,
    ref: refResult.ref,
    skills: parsed.skills,
    paths: parsed.paths,
    errors: [],
    truncated: parsed.truncated,
  };
}

/** Parse a community skill catalogue (JSON array/object or simple markdown list). */
export function parseSkillCatalog(input: unknown): SkillCatalogParseResult {
  const errors: string[] = [];
  const entries: SkillCatalogEntry[] = [];
  const seen = new Set<string>();

  const addEntry = (raw: unknown, label: string): void => {
    if (entries.length >= MAX_CATALOG_ENTRIES) {
      errors.push(`${label}: catalogue exceeds ${MAX_CATALOG_ENTRIES} entries.`);
      return;
    }
    if (!raw || typeof raw !== "object") {
      errors.push(`${label}: entry must be an object with repo, ref and path.`);
      return;
    }
    const record = raw as Record<string, unknown>;
    const repoResult = validateGitHubRepo(record.repo);
    if (!repoResult.valid) {
      errors.push(`${label}: ${repoResult.errors.join(" ")}`);
      return;
    }
    const refValue = record.ref === undefined ? DEFAULT_SKILL_REF : record.ref;
    const refResult = validateRef(refValue);
    if (!refResult.valid) {
      errors.push(`${label}: ${refResult.errors.join(" ")}`);
      return;
    }
    const pathResult = validateSkillPath(record.path);
    if (!pathResult.valid) {
      errors.push(`${label}: ${pathResult.errors.join(" ")}`);
      return;
    }
    let sha256: string | undefined;
    if (record.sha256 !== undefined) {
      const normalized = normalizeSha256Digest(record.sha256);
      if (!normalized) {
        errors.push(`${label}: sha256 must be 64 hex characters.`);
        return;
      }
      sha256 = normalized;
    }
    const key = `${repoResult.repo.toLowerCase()}@${refResult.ref}@${pathResult.path}`;
    if (seen.has(key)) return;
    seen.add(key);
    let url: string | undefined;
    if (typeof record.url === "string" && record.url) {
      const urlResult = validateSkillUrl(record.url);
      if (!urlResult.valid) {
        errors.push(`${label}: ${urlResult.errors.join(" ")}`);
        return;
      }
      url = urlResult.url;
    } else {
      try {
        url = buildRawSkillUrl({
          repo: repoResult.repo,
          ref: refResult.ref,
          path: pathResult.path,
        });
      } catch {
        url = undefined;
      }
    }
    const entry: SkillCatalogEntry = {
      repo: repoResult.repo,
      ref: refResult.ref,
      path: pathResult.path,
      ...(sha256 ? { sha256 } : {}),
      ...(typeof record.name === "string" && record.name.trim()
        ? { name: record.name.trim().slice(0, MAX_SKILL_NAME_CHARS) }
        : {}),
      ...(typeof record.description === "string" && record.description.trim()
        ? { description: record.description.trim().slice(0, MAX_SKILL_DESCRIPTION_CHARS) }
        : {}),
      ...(url ? { url } : {}),
    };
    entries.push(entry);
  };

  const parseJsonCatalog = (value: unknown): void => {
    let source: unknown = value;
    if (typeof value === "string") {
      try {
        source = JSON.parse(value);
      } catch {
        errors.push("Skill catalogue is not valid JSON.");
        return;
      }
    }
    if (Array.isArray(source)) {
      source.forEach((item, index) => addEntry(item, `Entry ${index + 1}`));
      return;
    }
    if (source && typeof source === "object") {
      const record = source as { skills?: unknown; entries?: unknown; catalog?: unknown };
      const list = Array.isArray(record.skills)
        ? record.skills
        : Array.isArray(record.entries)
          ? record.entries
          : Array.isArray(record.catalog)
            ? record.catalog
            : undefined;
      if (!list) {
        errors.push("Skill catalogue must be an array or an object with a skills array.");
        return;
      }
      list.forEach((item, index) => addEntry(item, `Entry ${index + 1}`));
      return;
    }
    errors.push("Skill catalogue must be JSON array/object or markdown list.");
  };

  const parseMarkdownCatalog = (markdown: string): void => {
    const lines = normalizeLf(markdown).split("\n");
    lines.forEach((rawLine, index) => {
      const line = rawLine.trim();
      if (!line || line.startsWith("#") || line.startsWith("<!--")) return;
      const withoutBullet = line.replace(/^[-*+]\s+/, "").trim();
      if (!withoutBullet) return;
      const label = `Line ${index + 1}`;
      const tokens = withoutBullet
        .replace(/[`|]/g, " ")
        .split(/\s+/)
        .map((token) => token.replace(/^[([{"']+|[)\]}"',]+$/g, ""))
        .filter(Boolean);
      let repoToken: string | undefined;
      let refToken: string | undefined;
      let pathToken: string | undefined;
      let shaToken: string | undefined;
      let repoIndex = -1;
      let pathIndex = -1;
      const used = new Set<number>();
      for (let tokenIndex = 0; tokenIndex < tokens.length; tokenIndex += 1) {
        const token = tokens[tokenIndex];
        const rawBaseIndex = token.indexOf(`${GITHUB_RAW_BASE}/`);
        if (rawBaseIndex >= 0) {
          const rest = token
            .slice(rawBaseIndex + GITHUB_RAW_BASE.length + 1)
            .split(")")[0]
            .split("]")[0];
          const parts = rest.split("/");
          if (parts.length >= 4) {
            const candidateRepo = `${parts[0]}/${parts[1]}`;
            const candidatePath = parts.slice(3).join("/");
            if (validateGitHubRepo(candidateRepo).valid) {
              if (!repoToken) {
                repoToken = candidateRepo;
                repoIndex = tokenIndex;
              }
              if (!refToken && validateRef(parts[2]).valid) refToken = parts[2];
              if (!pathToken && validateSkillPath(candidatePath).valid) {
                pathToken = candidatePath;
                pathIndex = tokenIndex;
              }
              used.add(tokenIndex);
              continue;
            }
          }
        }
        if (!pathToken && token.endsWith(SKILL_FILENAME)) {
          pathToken = token.replace(/^[`'"]+|[`'"]+$/g, "");
          pathIndex = tokenIndex;
          used.add(tokenIndex);
          continue;
        }
        if (!repoToken && token.includes("/") && !token.startsWith("http")) {
          const atIndex = token.indexOf("@");
          let candidateRepo = token;
          if (atIndex > 0) {
            candidateRepo = token.slice(0, atIndex);
            const after = token.slice(atIndex + 1);
            if (after.includes(":")) {
              const colon = after.indexOf(":");
              refToken = after.slice(0, colon);
              if (!pathToken) pathToken = after.slice(colon + 1);
            } else if (after.endsWith(SKILL_FILENAME)) {
              pathToken = after;
            } else if (after) {
              refToken = after;
            }
          }
          if (validateGitHubRepo(candidateRepo).valid) {
            repoToken = candidateRepo;
            repoIndex = tokenIndex;
            used.add(tokenIndex);
            continue;
          }
        }
        const normalizedDigest = normalizeSha256Digest(token);
        if (!shaToken && normalizedDigest) {
          shaToken = normalizedDigest;
          used.add(tokenIndex);
        }
      }
      if (!refToken) {
        for (let tokenIndex = 0; tokenIndex < tokens.length; tokenIndex += 1) {
          if (used.has(tokenIndex)) continue;
          if (repoIndex >= 0 && tokenIndex <= repoIndex) continue;
          if (pathIndex >= 0 && tokenIndex >= pathIndex) continue;
          const candidate = tokens[tokenIndex];
          if (candidate === SKILL_FILENAME) continue;
          if (validateRef(candidate).valid) {
            refToken = candidate;
            break;
          }
        }
      }
      if (!repoToken) {
        errors.push(`${label}: could not find a valid GitHub repo.`);
        return;
      }
      addEntry(
        {
          repo: repoToken,
          ref: refToken ?? DEFAULT_SKILL_REF,
          path: pathToken ?? "",
          ...(shaToken ? { sha256: shaToken } : {}),
        },
        label,
      );
    });
  };

  if (typeof input === "string") {
    const trimmed = input.trim();
    if (!trimmed) {
      return { ok: false, valid: false, entries: [], errors: ["Skill catalogue is empty."] };
    }
    if (trimmed.startsWith("[") || trimmed.startsWith("{")) parseJsonCatalog(trimmed);
    else parseMarkdownCatalog(trimmed);
  } else {
    parseJsonCatalog(input);
  }
  return {
    ok: errors.length === 0,
    valid: errors.length === 0,
    entries,
    errors,
  };
}

/* -------------------------------------------------------------------------------------------
 * Preview-before-install approval gate
 * ----------------------------------------------------------------------------------------- */

function isFetchedSkillLike(value: unknown): value is FetchedSkill {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<FetchedSkill>;
  return typeof record.markdown === "string" && typeof record.path === "string";
}

function isPreviewLike(value: unknown): value is SkillInstallPreview {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<SkillInstallPreview>;
  return (
    record.requiresApproval === true &&
    typeof record.markdown === "string" &&
    typeof record.sha256 === "string" &&
    typeof record.path === "string"
  );
}

function safeErrors(errors: readonly string[]): string[] {
  return dedupeStrings(
    errors.map((item) => boundedRedacted(item)).filter((item) => item.length > 0),
  ).slice(0, 12);
}

function failedPreview(
  errors: readonly string[],
  extra: Partial<SkillInstallPreview> = {},
): SkillInstallPreview {
  const safe = safeErrors(errors);
  const manifest = extra.manifest ?? emptyManifest(safe);
  const frontmatter = extra.frontmatter ?? manifest.frontmatter;
  const path = extra.path ?? "";
  const warnings = extra.warnings ?? [];
  const markdown = extra.markdown ?? "";
  const sha256 = extra.sha256 ?? "";
  return {
    ...extra,
    ok: false,
    valid: false,
    requiresApproval: true,
    name: extra.name ?? manifest.name ?? "",
    description: extra.description ?? manifest.description ?? "",
    path,
    installPath: extra.installPath ?? path,
    ...(extra.sourcePath !== undefined ? { sourcePath: extra.sourcePath } : {}),
    ...(extra.remotePath !== undefined ? { remotePath: extra.remotePath } : {}),
    ...(extra.sourcePath !== undefined && extra.remotePath === undefined
      ? { remotePath: extra.sourcePath }
      : {}),
    bytes: extra.bytes ?? (markdown ? utf8ByteLength(markdown) : 0),
    sha256,
    ...(sha256 ? { digest: sha256 } : {}),
    frontmatter,
    manifest,
    markdown,
    content: extra.content ?? markdown,
    warnings,
    errors: safe,
    redacted: extra.redacted ?? false,
    containsSecrets: extra.containsSecrets ?? extra.redacted ?? false,
  };
}

function normalizePreviewInput(
  input: PreviewSkillInstallOptions | FetchedSkill | SkillInstallPreview | null | undefined,
  fetcher?: Fetcher,
): PreviewSkillInstallOptions {
  if (!input || typeof input !== "object") return {};
  const record = input as Record<string, unknown>;
  let options: PreviewSkillInstallOptions;
  if (record.preview === undefined && record.skill === undefined && isPreviewLike(input)) {
    options = { preview: input };
  } else if (
    record.preview === undefined &&
    record.skill === undefined &&
    isFetchedSkillLike(input) &&
    typeof record.sha256 === "string" &&
    typeof record.url === "string" &&
    record.source !== null &&
    typeof record.source === "object"
  ) {
    options = { skill: input as FetchedSkill };
  } else {
    options = { ...(input as PreviewSkillInstallOptions) };
  }
  if (fetcher && !options.fetcher) options.fetcher = fetcher;
  return options;
}

/**
 * Build a non-writing installation preview for a SKILL.md from GitHub or raw markdown.
 * Always returns an object with `requiresApproval: true`; check `ok` before asking the
 * user to approve. Never throws for validation/fetch failures.
 */
export async function previewSkillInstall(
  input: PreviewSkillInstallOptions | FetchedSkill | SkillInstallPreview | null | undefined,
  fetcher?: Fetcher,
): Promise<SkillInstallPreview> {
  try {
    const options = normalizePreviewInput(input, fetcher);
    const repoProvided =
      typeof options.repo === "string" && options.repo.length > 0 ? options.repo : undefined;
    const existingSkill = isFetchedSkillLike(options.skill) ? options.skill : undefined;
    const existingPreview = isPreviewLike(options.preview) ? options.preview : undefined;
    const explicitMarkdown =
      typeof options.markdown === "string"
        ? options.markdown
        : typeof options.content === "string"
          ? options.content
          : undefined;
    const sourceErrors: string[] = [];
    let markdownRaw: string | undefined =
      explicitMarkdown ?? existingSkill?.markdown ?? existingPreview?.markdown;
    let source: SkillSourceInfo | undefined = existingSkill?.source ?? existingPreview?.source;
    let sourcePath: string | undefined = existingSkill?.path ?? existingPreview?.sourcePath;

    if (markdownRaw === undefined && repoProvided !== undefined) {
      const remotePath = options.sourcePath ?? options.path ?? "";
      const fetched = await fetchSkillFromGitHub(
        {
          repo: repoProvided,
          ref: options.ref,
          path: remotePath,
          sha256: options.expectedSha256 ?? options.sha256,
          token: options.token,
          fetcher: options.fetcher ?? fetcher,
          timeoutMs: options.timeoutMs,
          maxBytes: options.maxBytes,
          signal: options.signal,
          allowedRepos: options.allowedRepos,
        },
        options.fetcher ?? fetcher,
      );
      if (!fetched.ok || !fetched.skill) {
        const message = fetched.error ?? "Could not fetch SKILL.md from GitHub.";
        const failure = failedPreview(fetched.errors?.length ? fetched.errors : [message], {
          ...(typeof options.ref === "string" ? { ref: options.ref } : {}),
          ...(repoProvided ? { repo: repoProvided } : {}),
          ...(remotePath ? { sourcePath: remotePath, remotePath } : {}),
          ...(fetched.code ? { code: fetched.code } : {}),
          ...(fetched.status !== undefined ? { status: fetched.status } : {}),
        });
        return failure;
      }
      markdownRaw = fetched.skill.markdown;
      source = fetched.skill.source;
      sourcePath = fetched.skill.path;
    }

    if (markdownRaw === undefined) {
      return failedPreview([
        repoProvided
          ? "Could not download SKILL.md from GitHub."
          : "Provide SKILL.md markdown or a GitHub repository with a SKILL.md path to preview.",
      ]);
    }

    const explicitSourcePath =
      typeof options.sourcePath === "string"
        ? options.sourcePath
        : repoProvided !== undefined && typeof options.path === "string"
          ? options.path
          : undefined;
    if (source === undefined) {
      const remoteCandidate =
        explicitSourcePath ??
        sourcePath ??
        (typeof options.path === "string" ? options.path : undefined);
      if (repoProvided !== undefined) {
        const repoResult = validateGitHubRepo(repoProvided, { allowedRepos: options.allowedRepos });
        const refValue = options.ref === undefined ? DEFAULT_SKILL_REF : options.ref;
        const refResult = validateRef(refValue);
        if (!repoResult.valid) sourceErrors.push(...repoResult.errors);
        if (!refResult.valid) sourceErrors.push(...refResult.errors);
        if (remoteCandidate === undefined) {
          sourceErrors.push("A relative SKILL.md path is required for a GitHub skill.");
        } else {
          const pathResult = validateSkillPath(remoteCandidate);
          if (!pathResult.valid) sourceErrors.push(...pathResult.errors);
          if (repoResult.valid && refResult.valid && pathResult.valid) {
            let url: string | undefined;
            try {
              url = buildRawSkillUrl({
                repo: repoResult.repo,
                ref: refResult.ref,
                path: pathResult.path,
                allowedRepos: options.allowedRepos,
              });
            } catch (error) {
              sourceErrors.push(
                error instanceof SkillRegistryError ? error.message : "Could not build skill URL.",
              );
            }
            if (url) {
              source = {
                repo: repoResult.repo,
                owner: repoResult.owner,
                repoName: repoResult.repoName,
                ref: refResult.ref,
                path: pathResult.path,
                url,
              };
              sourcePath = pathResult.path;
            }
          } else {
            sourcePath = pathResult.valid ? pathResult.path : sourcePath;
          }
        }
      } else if (remoteCandidate !== undefined) {
        const pathResult = validateSkillPath(remoteCandidate);
        if (!pathResult.valid) sourceErrors.push(...pathResult.errors);
        else sourcePath = pathResult.path;
      }
    } else if (repoProvided !== undefined) {
      // Content was supplied explicitly but the caller also pinned a source: validate it.
      const repoResult = validateGitHubRepo(repoProvided, { allowedRepos: options.allowedRepos });
      if (!repoResult.valid) sourceErrors.push(...repoResult.errors);
      const remoteCandidate =
        explicitSourcePath ??
        source.path ??
        (typeof options.path === "string" ? options.path : undefined);
      if (remoteCandidate === undefined) {
        sourceErrors.push("A relative SKILL.md path is required for a GitHub skill.");
      } else {
        const pathResult = validateSkillPath(remoteCandidate);
        if (!pathResult.valid) sourceErrors.push(...pathResult.errors);
      }
    }

    const markdown = normalizeLf(markdownRaw);
    const manifest = parseSkillManifest(markdown);
    const bytes = utf8ByteLength(markdown);
    const sha256 = await sha256Hex(markdown);
    const warnings = collectSkillWarnings(markdown);
    const redacted = redactSecrets(markdown) !== markdown;
    const errors: string[] = [...sourceErrors, ...manifest.errors];

    const expectedRaw = options.expectedSha256 ?? options.sha256;
    if (expectedRaw === undefined && existingPreview) {
      const previewDigest = normalizeSha256Digest(existingPreview.sha256);
      if (!previewDigest) {
        errors.push("Existing preview has an invalid SHA-256 digest.");
      } else if (!constantTimeHexEqual(sha256, previewDigest)) {
        errors.push("SKILL.md content changed since the preview was generated.");
      }
    } else if (expectedRaw !== undefined) {
      const expectedDigest = normalizeSha256Digest(expectedRaw);
      if (!expectedDigest) {
        errors.push(
          "Expected SHA-256 digest is invalid; use 64 hex characters (optionally prefixed with sha256:).",
        );
      } else if (!constantTimeHexEqual(sha256, expectedDigest)) {
        errors.push("SKILL.md SHA-256 digest does not match the expected digest.");
      }
    }

    const root = options.root ?? SKILL_HARVESTER_SKILLS_ROOT;
    let targetPath = options.targetPath ?? options.installPath;
    if (
      targetPath === undefined &&
      existingPreview &&
      typeof options.path === "string" &&
      options.path !== existingPreview.path &&
      options.path !== existingPreview.sourcePath
    ) {
      targetPath = options.path;
    }
    if (
      targetPath === undefined &&
      existingPreview === undefined &&
      repoProvided === undefined &&
      typeof options.path === "string"
    ) {
      targetPath = options.path;
    }
    if (targetPath === undefined) targetPath = existingPreview?.path;
    if (targetPath !== undefined) {
      const targetResult = validateSkillPath(targetPath);
      if (!targetResult.valid) {
        errors.push("Install path must be a safe relative path ending in SKILL.md.");
        targetPath = "";
      } else {
        targetPath = targetResult.path;
      }
    } else if (
      manifest.name &&
      SKILL_NAME_PATTERN.test(manifest.name) &&
      manifest.name.length <= MAX_SKILL_NAME_CHARS
    ) {
      const rootErrors = validateRoot(root);
      if (rootErrors.length) {
        errors.push(...rootErrors);
        targetPath = "";
      } else {
        try {
          targetPath = skillFilePath(manifest.name, root);
        } catch {
          errors.push("Could not derive a safe install path for the skill name.");
          targetPath = "";
        }
      }
    } else {
      targetPath = "";
    }

    const safe = safeErrors(errors);
    const ok = safe.length === 0 && !!markdown;
    if (!ok) {
      return failedPreview(safe.length ? safe : ["SKILL.md preview failed."], {
        name: manifest.name,
        description: manifest.description,
        path: targetPath,
        installPath: targetPath,
        ...(sourcePath !== undefined ? { sourcePath, remotePath: sourcePath } : {}),
        ...(source ? { source } : {}),
        ...((source?.repo ?? repoProvided) ? { repo: source?.repo ?? repoProvided } : {}),
        ...((source?.ref ?? options.ref) ? { ref: source?.ref ?? options.ref } : {}),
        ...(source?.url ? { url: source.url } : {}),
        bytes,
        sha256,
        frontmatter: manifest.frontmatter,
        manifest,
        markdown,
        content: markdown,
        warnings,
        redacted,
        containsSecrets: redacted,
      });
    }

    return {
      ok: true,
      valid: true,
      requiresApproval: true,
      name: manifest.name,
      description: manifest.description,
      path: targetPath,
      installPath: targetPath,
      ...(sourcePath !== undefined ? { sourcePath, remotePath: sourcePath } : {}),
      ...(source ? { source } : {}),
      ...((source?.repo ?? repoProvided) ? { repo: source?.repo ?? repoProvided } : {}),
      ...((source?.ref ?? options.ref) ? { ref: source?.ref ?? options.ref } : {}),
      ...(source?.url ? { url: source.url } : {}),
      bytes,
      sha256,
      digest: sha256,
      frontmatter: manifest.frontmatter,
      manifest,
      markdown,
      content: markdown,
      warnings,
      errors: [],
      redacted,
      containsSecrets: redacted,
    };
  } catch (error) {
    return failedPreview([
      `Could not prepare skill preview: ${boundedRedacted(errorMessage(error))}`,
    ]);
  }
}

function normalizeInstallInput(
  input: InstallSkillOptions | SkillInstallPreview,
  maybeOptions?: InstallSkillOptions,
): InstallSkillOptions {
  const first = input;
  if (maybeOptions && typeof maybeOptions === "object") {
    return {
      ...maybeOptions,
      ...(isPreviewLike(first) ? { preview: first } : {}),
    };
  }
  if (isPreviewLike(first)) {
    return {
      ...(first as unknown as InstallSkillOptions),
      preview: first,
    };
  }
  return (first && typeof first === "object" ? first : {}) as InstallSkillOptions;
}

function refusedInstall(
  message: string,
  errors: readonly string[],
  extra: Partial<InstallSkillResult> = {},
): InstallSkillResult {
  const base: InstallSkillResult = {
    ok: false,
    saved: false,
    message: boundedRedacted(message),
    errors: safeErrors(errors),
    requiresApproval: true,
  };
  return {
    ...extra,
    ok: false,
    saved: false,
    message: base.message,
    errors: base.errors,
    requiresApproval: extra.requiresApproval ?? base.requiresApproval,
  };
}

/**
 * Install a previewed skill through the injected writer. Refuses unless `approved === true`;
 * re-validates the manifest, digest, and target path before writing.
 */
export function installSkill(options: InstallSkillOptions): Promise<InstallSkillResult>;
export function installSkill(
  preview: SkillInstallPreview,
  options: InstallSkillOptions,
): Promise<InstallSkillResult>;
export async function installSkill(
  input: InstallSkillOptions | SkillInstallPreview,
  maybeOptions?: InstallSkillOptions,
): Promise<InstallSkillResult> {
  const options = normalizeInstallInput(input, maybeOptions);
  if (options.approved !== true) {
    return refusedInstall(
      "Skill installation requires explicit approved: true after reviewing the preview. Refusing to write.",
      ["not approved"],
    );
  }
  if (typeof options.writer !== "function") {
    return {
      ok: false,
      saved: false,
      message: "No writer callback was provided.",
      errors: ["missing writer"],
    };
  }
  if (options.preview !== undefined) {
    if (!isPreviewLike(options.preview)) {
      return refusedInstall("A valid skill preview is required before installation.", [
        "invalid preview",
      ]);
    }
    if (options.preview.ok === false) {
      const previewErrors = options.preview.errors?.length
        ? options.preview.errors
        : ["invalid preview"];
      return refusedInstall(
        `Refused to install an invalid or failed skill preview: ${previewErrors.join(" ")}`,
        previewErrors,
        {
          ...(options.preview.path ? { path: options.preview.path } : {}),
          ...(options.preview.warnings?.length ? { warnings: options.preview.warnings } : {}),
        },
      );
    }
  }
  const preview = await previewSkillInstall(options, options.fetcher);
  if (!preview.ok) {
    const errors = preview.errors.length ? preview.errors : ["invalid preview"];
    return refusedInstall(`Refused to install invalid SKILL.md: ${errors.join(" ")}`, errors, {
      ...(preview.path ? { path: preview.path } : {}),
      ...(preview.warnings.length ? { warnings: preview.warnings } : {}),
    });
  }
  if (preview.requiresApproval !== true) {
    return refusedInstall("Skill preview is missing the approval gate marker.", [
      "invalid preview",
    ]);
  }
  if (options.preview !== undefined) {
    const approvedPreviewDigest = normalizeSha256Digest(options.preview.sha256);
    if (!approvedPreviewDigest) {
      return refusedInstall("Skill preview has an invalid SHA-256 digest.", ["invalid preview"], {
        path: preview.path,
      });
    }
    if (!constantTimeHexEqual(approvedPreviewDigest, preview.sha256)) {
      return refusedInstall(
        "Skill content changed since the preview was generated; regenerate the preview and approve again.",
        ["preview digest mismatch"],
        { path: preview.path, warnings: preview.warnings },
      );
    }
  }
  if (options.expectedSha256 !== undefined || options.previewSha256 !== undefined) {
    const expectedRaw = options.previewSha256 ?? options.expectedSha256;
    const expected = normalizeSha256Digest(expectedRaw);
    if (!expected) {
      return refusedInstall(
        "Expected SHA-256 digest is invalid; use 64 hex characters (optionally prefixed with sha256:).",
        ["invalid digest"],
        { path: preview.path },
      );
    }
    if (!constantTimeHexEqual(expected, preview.sha256)) {
      return refusedInstall(
        "SKILL.md SHA-256 digest does not match the approved digest.",
        ["digest mismatch"],
        { path: preview.path, sha256: preview.sha256 },
      );
    }
  }
  const targetResult = validateSkillPath(preview.path);
  if (!targetResult.valid) {
    return refusedInstall("Install path must be a safe relative path ending in SKILL.md.", [
      "invalid install path",
    ]);
  }
  try {
    await options.writer(targetResult.path, preview.markdown);
  } catch (error) {
    const reason = boundedRedacted(errorMessage(error));
    return {
      ok: false,
      saved: false,
      path: targetResult.path,
      message: boundedRedacted(`Could not save skill: ${reason}`),
      errors: [reason],
      name: preview.name,
      sha256: preview.sha256,
      digest: preview.sha256,
      bytes: preview.bytes,
      warnings: preview.warnings,
    };
  }
  return {
    ok: true,
    saved: true,
    path: targetResult.path,
    message: boundedRedacted(
      `Saved skill "${preview.name}" to ${targetResult.path}. Reload resources to apply it.`,
    ),
    name: preview.name,
    sha256: preview.sha256,
    digest: preview.sha256,
    bytes: preview.bytes,
    warnings: preview.warnings,
  };
}

/* -------------------------------------------------------------------------------------------
 * Registry facade
 * ----------------------------------------------------------------------------------------- */

export type ListSkillsMethodOptions = Omit<
  ListCommunitySkillsOptions,
  "fetcher" | "token" | "timeoutMs" | "maxBytes" | "allowedRepos"
> & {
  fetcher?: Fetcher;
  token?: string;
  timeoutMs?: number;
  maxBytes?: number;
  allowedRepos?: readonly string[];
};

export class SkillRegistry {
  #fetcher: Fetcher | undefined;
  #token: string | undefined;
  #root: string | undefined;
  #allowedRepos: readonly string[] | undefined;
  #timeoutMs: number | undefined;
  #maxBytes: number | undefined;
  #writer: SkillWriter | undefined;

  constructor(options: SkillRegistryOptions = {}) {
    this.#fetcher = options.fetcher;
    this.#token = options.token;
    this.#root = options.root;
    this.#allowedRepos = options.allowedRepos;
    this.#timeoutMs = options.timeoutMs;
    this.#maxBytes = options.maxBytes;
    this.#writer = options.writer;
  }

  validateRepo(repo: unknown): RepoValidation {
    return validateGitHubRepo(repo, { allowedRepos: this.#allowedRepos });
  }

  validateRef(ref: unknown): RefValidation {
    return validateRef(ref);
  }

  validateSkillPath(skillPath: unknown): SkillPathValidation {
    return validateSkillPath(skillPath);
  }

  buildRawUrl(repo: string, ref: string | undefined, skillPath: string): string {
    return buildRawSkillUrl({
      repo,
      ref,
      path: skillPath,
      allowedRepos: this.#allowedRepos,
    });
  }

  async fetchSkill(options: FetchSkillOptions): Promise<FetchSkillResult> {
    return fetchSkillFromGitHub({
      ...options,
      fetcher: options.fetcher ?? this.#fetcher,
      token: options.token ?? this.#token,
      timeoutMs: options.timeoutMs ?? this.#timeoutMs,
      maxBytes: options.maxBytes ?? this.#maxBytes,
      allowedRepos: options.allowedRepos ?? this.#allowedRepos,
    });
  }

  async listSkills(options: ListSkillsMethodOptions): Promise<ListCommunitySkillsResult> {
    return listCommunitySkills({
      ...options,
      fetcher: options.fetcher ?? this.#fetcher,
      token: options.token ?? this.#token,
      timeoutMs: options.timeoutMs ?? this.#timeoutMs,
      maxBytes: options.maxBytes ?? this.#maxBytes,
      allowedRepos: options.allowedRepos ?? this.#allowedRepos,
    });
  }

  async previewInstall(
    input: PreviewSkillInstallOptions | FetchedSkill | SkillInstallPreview = {},
  ): Promise<SkillInstallPreview> {
    const merged: PreviewSkillInstallOptions = {
      ...input,
      fetcher: (input as PreviewSkillInstallOptions).fetcher ?? this.#fetcher,
      token: (input as PreviewSkillInstallOptions).token ?? this.#token,
      root: (input as PreviewSkillInstallOptions).root ?? this.#root,
      allowedRepos: (input as PreviewSkillInstallOptions).allowedRepos ?? this.#allowedRepos,
      timeoutMs: (input as PreviewSkillInstallOptions).timeoutMs ?? this.#timeoutMs,
      maxBytes: (input as PreviewSkillInstallOptions).maxBytes ?? this.#maxBytes,
    };
    return previewSkillInstall(merged);
  }

  async install(
    input: InstallSkillOptions | SkillInstallPreview,
    options?: InstallSkillOptions,
  ): Promise<InstallSkillResult> {
    if (options && typeof options === "object") {
      if (isPreviewLike(input)) return this.installPreview(input, options);
      return installSkill({ ...(input as InstallSkillOptions), ...options });
    }
    const record = (input && typeof input === "object" ? input : {}) as InstallSkillOptions;
    const merged: InstallSkillOptions = {
      ...record,
      preview: record.preview ?? (isPreviewLike(input) ? input : undefined),
      fetcher: record.fetcher ?? this.#fetcher,
      token: record.token ?? this.#token,
      root: record.root ?? this.#root,
      allowedRepos: record.allowedRepos ?? this.#allowedRepos,
      timeoutMs: record.timeoutMs ?? this.#timeoutMs,
      maxBytes: record.maxBytes ?? this.#maxBytes,
      writer: record.writer ?? this.#writer,
    };
    return installSkill(merged);
  }

  async installPreview(
    preview: SkillInstallPreview,
    options: Omit<InstallSkillOptions, "preview"> = {},
  ): Promise<InstallSkillResult> {
    return installSkill(preview, {
      ...options,
      writer: options.writer ?? this.#writer,
      fetcher: options.fetcher ?? this.#fetcher,
      token: options.token ?? this.#token,
      root: options.root ?? this.#root,
      allowedRepos: options.allowedRepos ?? this.#allowedRepos,
      timeoutMs: options.timeoutMs ?? this.#timeoutMs,
      maxBytes: options.maxBytes ?? this.#maxBytes,
    });
  }

  preview(
    input: PreviewSkillInstallOptions | FetchedSkill | SkillInstallPreview = {},
  ): Promise<SkillInstallPreview> {
    return this.previewInstall(input);
  }

  previewSkillInstall(
    input: PreviewSkillInstallOptions | FetchedSkill | SkillInstallPreview = {},
  ): Promise<SkillInstallPreview> {
    return this.previewInstall(input);
  }

  installSkill(
    input: InstallSkillOptions | SkillInstallPreview,
    options?: InstallSkillOptions,
  ): Promise<InstallSkillResult> {
    return this.install(input, options);
  }

  async sha256(content: string | Uint8Array): Promise<string> {
    return sha256Hex(content);
  }

  async verifyDigest(content: string | Uint8Array, expectedSha256: string): Promise<boolean> {
    return verifySkillSha256(content, expectedSha256);
  }
}

export class CommunitySkillRegistry extends SkillRegistry {}
export class GitHubSkillRegistry extends SkillRegistry {}

/* -------------------------------------------------------------------------------------------
 * Convenience aliases
 * ----------------------------------------------------------------------------------------- */

export const validateSkillRepo = validateGitHubRepo;
export const validateRepo = validateGitHubRepo;
export const validateGitHubRepository = validateGitHubRepo;
export const validateSkillRef = validateRef;
export const validateGitHubRef = validateRef;
export const buildSkillRawUrl = buildRawSkillUrl;
export const buildSkillUrl = buildRawSkillUrl;
export const parseSkillManifestMetadata = parseSkillManifest;
export const parseSkillMetadata = parseSkillManifest;
export const parseSkillIndex = parseSkillCatalog;
export const parseCommunitySkillCatalog = parseSkillCatalog;
export const parseSkillTree = parseRepoTree;
export const parseCommunityTree = parseRepoTree;
export const fetchSkill = fetchSkillFromGitHub;
export const fetchCommunitySkill = fetchSkillFromGitHub;
export const listSkills = listCommunitySkills;
export const listSkillsInRepo = listCommunitySkills;
export const listRepoSkills = listCommunitySkills;
export const computeSha256 = sha256Hex;
export const computeSkillSha256 = sha256Hex;
export const hashSkillContent = sha256Hex;
export const verifySha256 = verifySkillSha256;
export const verifySkillDigest = verifySkillSha256;
export const verifyDigest = verifySkillSha256;
export const normalizeSha256 = normalizeSha256Digest;
export const prepareSkillInstall = previewSkillInstall;
export const createInstallPreview = previewSkillInstall;
export const approveAndInstallSkill = installSkill;
export const saveInstalledSkill = installSkill;
export const installApprovedSkill = installSkill;
export const fetchSkillOrThrow = async (
  options: FetchSkillOptions,
  fetcher?: Fetcher,
): Promise<FetchedSkill> => {
  const result = await fetchSkillFromGitHub(options, fetcher);
  if (!result.ok || !result.skill) {
    throw new SkillRegistryError(
      result.code ?? "network_error",
      result.error ?? "Could not fetch skill from GitHub.",
      result.status,
    );
  }
  return result.skill;
};
