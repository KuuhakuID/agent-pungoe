export type RepoAccessMode = "read" | "write";

export type RepoPermission = {
  readonly id: string;
  readonly path: string;
  readonly canRead: boolean;
  readonly canWrite: boolean;
};

export type RepoPermissionPatch = {
  readonly canRead?: boolean;
  readonly canWrite?: boolean;
};

export type MultiRepoManifest = {
  readonly version: 1;
  readonly repos: readonly RepoPermission[];
};

export type RepoAccessGrant = {
  readonly repoId: string;
  readonly root: string;
  readonly relativePath: string;
  readonly path: string;
  readonly mode: RepoAccessMode;
};

const REPO_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_REPOS = 100;
const URI_ROOT = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function decodeForSecurity(value: string): string {
  if (!/%[0-9a-fA-F]{2}/.test(value)) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function assertNoTraversal(value: string, label: string): void {
  if (hasControlCharacters(value)) throw new Error(`${label} contains control characters.`);
  for (const candidate of new Set([value, decodeForSecurity(value)])) {
    if (hasControlCharacters(candidate)) throw new Error(`${label} contains control characters.`);
    if (candidate.includes("\\")) throw new Error(`${label} cannot contain backslashes.`);
    for (const segment of candidate.split("/")) {
      if (segment === "..") throw new Error(`${label} cannot traverse parent directories.`);
    }
  }
}

export function normalizeRepoId(id: string): string {
  if (typeof id !== "string") throw new Error("Repository id must be a string.");
  const trimmed = id.trim();
  if (!trimmed || !REPO_ID.test(trimmed))
    throw new Error(
      "Repository id must start with a letter or digit and use 1-64 safe characters.",
    );
  return trimmed;
}

export function normalizeRepoRoot(path: string): string {
  if (typeof path !== "string") throw new Error("Repository path must be a string.");
  const trimmed = path.trim();
  if (!trimmed) throw new Error("Repository path is required.");
  const isUri = URI_ROOT.test(trimmed);
  const candidate = !isUri && trimmed.includes("\\") ? trimmed.replace(/\\/g, "/") : trimmed;
  if (!/^(?:\/|[A-Za-z]:\/|[A-Za-z][A-Za-z0-9+.-]*:\/\/)/.test(candidate))
    throw new Error("Repository path must be absolute (POSIX path, drive path, or URI).");
  assertNoTraversal(candidate, "Repository path");
  if (isUri) {
    const withoutTrailing = candidate.replace(/\/+$/, "");
    if (!withoutTrailing || /^[A-Za-z][A-Za-z0-9+.-]*:\/\/$/.test(withoutTrailing))
      throw new Error("Repository URI must include a host or path.");
    return withoutTrailing;
  }
  let normalized = candidate.replace(/\/{2,}/g, "/");
  if (/^[A-Za-z]:\/+$/.test(normalized)) normalized = `${normalized.slice(0, 2)}/`;
  else if (normalized.length > 1) normalized = normalized.replace(/\/+$/, "");
  return normalized || "/";
}

export function normalizeRepoRelativePath(relativePath: string): string {
  if (typeof relativePath !== "string")
    throw new Error("Repository-relative path must be a string.");
  const trimmed = relativePath.trim();
  if (!trimmed || trimmed === ".") return "";
  if (hasControlCharacters(trimmed))
    throw new Error("Repository-relative path contains control characters.");
  if (trimmed.includes("\\")) throw new Error("Use forward slashes in repository-relative paths.");
  if (
    trimmed.startsWith("/") ||
    /^[A-Za-z]:/.test(trimmed) ||
    /^[A-Za-z][A-Za-z0-9+.-]*:/.test(trimmed)
  )
    throw new Error("Repository-relative paths cannot be absolute.");
  assertNoTraversal(trimmed, "Repository-relative path");
  const segments = trimmed.split("/").filter((segment) => segment !== "" && segment !== ".");
  return segments.join("/");
}

function validateRepoPermission(input: RepoPermission): RepoPermission {
  if (!input || typeof input !== "object")
    throw new Error("Repository permission entry is required.");
  const id = normalizeRepoId(input.id);
  const path = normalizeRepoRoot(input.path);
  if (typeof input.canRead !== "boolean" || typeof input.canWrite !== "boolean")
    throw new Error(`Repository "${id}" requires boolean canRead and canWrite permissions.`);
  return { id, path, canRead: input.canRead, canWrite: input.canWrite };
}

export function parseMultiRepoManifest(value: unknown): MultiRepoManifest {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Multi-repo manifest must be an object.");
  const record = value as Record<string, unknown>;
  if (record.version !== undefined && record.version !== 1)
    throw new Error("Unsupported multi-repo manifest version.");
  if (!Array.isArray(record.repos)) throw new Error("Multi-repo manifest requires a repos array.");
  if (record.repos.length > MAX_REPOS)
    throw new Error(`Multi-repo manifest supports at most ${MAX_REPOS} repositories.`);
  const repos: RepoPermission[] = [];
  const ids = new Set<string>();
  const roots = new Set<string>();
  for (const raw of record.repos) {
    const repo = validateRepoPermission(raw as RepoPermission);
    if (ids.has(repo.id)) throw new Error(`Duplicate repository id: ${repo.id}`);
    if (roots.has(repo.path)) throw new Error(`Duplicate repository path: ${repo.path}`);
    ids.add(repo.id);
    roots.add(repo.path);
    repos.push(repo);
  }
  return { version: 1, repos };
}

function joinRepoPath(root: string, relativePath: string): string {
  if (!relativePath) return root;
  if (root === "/") return `/${relativePath}`;
  return root.endsWith("/") ? `${root}${relativePath}` : `${root}/${relativePath}`;
}

/**
 * Verify an explicit repository id, permission mode, and sandbox-safe relative path.
 * Throws before any read/write whenever the repository is unknown, permission is denied,
 * or the path escapes the repository root.
 */
export function assertRepoAccess(
  manifest: MultiRepoManifest,
  repoId: string,
  relativePath: string,
  mode: RepoAccessMode,
): RepoAccessGrant {
  if (!manifest || typeof manifest !== "object" || !Array.isArray(manifest.repos))
    throw new Error("Invalid multi-repo manifest.");
  if (mode !== "read" && mode !== "write")
    throw new Error("Repository access mode must be read or write.");
  const id = normalizeRepoId(repoId);
  const repo = manifest.repos.find((candidate) => candidate.id === id);
  if (!repo) throw new Error(`Unknown repository: ${id}`);
  if (typeof repo.canRead !== "boolean" || typeof repo.canWrite !== "boolean")
    throw new Error(`Repository "${id}" has invalid permissions.`);
  if (mode === "read" && !repo.canRead)
    throw new Error(`Read access denied for repository "${id}".`);
  if (mode === "write" && !repo.canWrite)
    throw new Error(`Write access denied for repository "${id}".`);
  const root = normalizeRepoRoot(repo.path);
  const relative = normalizeRepoRelativePath(relativePath);
  const resolved = joinRepoPath(root, relative);
  const rootPrefix = root === "/" ? "/" : root.endsWith("/") ? root : `${root}/`;
  if (resolved !== root && !resolved.startsWith(rootPrefix))
    throw new Error(`Path escapes repository "${id}".`);
  return { repoId: id, root, relativePath: relative, path: resolved, mode };
}

export class MultiRepoWorkspace {
  readonly #repos = new Map<string, RepoPermission>();

  constructor(manifest?: MultiRepoManifest | unknown) {
    if (manifest !== undefined) {
      const parsed = parseMultiRepoManifest(manifest);
      for (const repo of parsed.repos) this.#repos.set(repo.id, repo);
    }
  }

  get size(): number {
    return this.#repos.size;
  }

  addRepo(input: RepoPermission): RepoPermission {
    const repo = validateRepoPermission(input);
    if (this.#repos.has(repo.id)) throw new Error(`Duplicate repository id: ${repo.id}`);
    for (const existing of this.#repos.values()) {
      if (existing.path === repo.path) throw new Error(`Duplicate repository path: ${repo.path}`);
    }
    this.#repos.set(repo.id, repo);
    return { ...repo };
  }

  removeRepo(id: string): boolean {
    return this.#repos.delete(normalizeRepoId(id));
  }

  getRepo(id: string): RepoPermission | undefined {
    const repo = this.#repos.get(normalizeRepoId(id));
    return repo ? { ...repo } : undefined;
  }

  listRepos(): RepoPermission[] {
    return [...this.#repos.values()].map((repo) => ({ ...repo }));
  }

  updatePermissions(id: string, patch: RepoPermissionPatch): RepoPermission {
    const key = normalizeRepoId(id);
    const existing = this.#repos.get(key);
    if (!existing) throw new Error(`Unknown repository: ${key}`);
    if (!patch || typeof patch !== "object")
      throw new Error("Repository permission patch is required.");
    if (patch.canRead !== undefined && typeof patch.canRead !== "boolean")
      throw new Error("canRead must be a boolean.");
    if (patch.canWrite !== undefined && typeof patch.canWrite !== "boolean")
      throw new Error("canWrite must be a boolean.");
    const updated: RepoPermission = {
      ...existing,
      ...(patch.canRead !== undefined ? { canRead: patch.canRead } : {}),
      ...(patch.canWrite !== undefined ? { canWrite: patch.canWrite } : {}),
    };
    this.#repos.set(key, updated);
    return { ...updated };
  }

  assertRepoAccess(repoId: string, relativePath: string, mode: RepoAccessMode): RepoAccessGrant {
    return assertRepoAccess(this.toJSON(), repoId, relativePath, mode);
  }

  toJSON(): MultiRepoManifest {
    return { version: 1, repos: this.listRepos() };
  }
}
