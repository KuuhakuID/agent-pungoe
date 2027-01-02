/**
 * FirstBootBootstrapper: zero-setup seeding of all sovereign bundled assets.
 *
 * On first activation it writes the bundled skills/prompts/bootstrap into
 * `DATA_STORAGE/agent-pungoe/` (registered as global skill roots so the
 * upstream loader discovers them immediately) and stamps a version marker.
 * Re-runs preserve existing files and repair the setup script if it has no shebang.
 *
 * "Sync Sovereign Workspace" copies the workspace set (AGENTS.md, TASTE.md,
 * MEMORY.md, USER.md, hooks.json, mcp.presets.json, .pungoe-shadow-ignore)
 * into the active project, again without overwriting customized files.
 */
import plugin from "../../plugin.json";
import { readPluginTextAsset, type PluginAssetLoader } from "../platform/pluginAssets";
import type { PungoeWorkspace } from "../workspace/pungoeWorkspace";
import { LEGACY_SEED_DIRS, loadBundledAssets, SOVEREIGN_SEED_DIR } from "./runtimeAssets";

export const SOVEREIGN_VERSION = plugin.version;
const MARKER_FILE = ".sovereign-version";
const LEGACY_ASSETS_MARKER = ".legacy-global-assets-migrated";
const SETUP_SCRIPT = "bootstrap/setup-sovereign-env.sh";
const BUNDLED_SKILL_FILE = /^skills\/[^/]+\/SKILL\.md$/;

/** True only when a SKILL.md contains parseable frontmatter with valid name and description. */
export function hasValidSkillFrontmatter(content: unknown): boolean {
  if (typeof content !== "string") return false;
  const normalized = content
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .replace(/^(?:[ \t]*\n)+/, "");
  if (!normalized.startsWith("---\n")) return false;
  const end = normalized.indexOf("\n---", 4);
  if (end < 0) return false;
  let name = "";
  let description = "";
  for (const line of normalized.slice(4, end).split("\n")) {
    const match = /^([a-zA-Z][\w-]*):\s*(.*)$/.exec(line);
    if (!match?.[1]) continue;
    const raw = (match[2] ?? "").trim();
    const unquoted =
      raw.length >= 2 &&
      ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'")))
        ? raw.slice(1, -1).trim()
        : raw;
    if (match[1] === "name") name = unquoted;
    if (match[1] === "description") description = unquoted;
  }
  return Boolean(description) && /^[a-z0-9-]+$/.test(name);
}

export type SeedReport = {
  seeded: string[];
  skipped: string[];
  globalRoots: string[];
};

type FileTarget = {
  exists(path: string): Promise<boolean>;
  write(
    path: string,
    content: string,
    overwrite?: boolean | ((existing: string) => boolean),
  ): Promise<boolean>;
};

function dataStorageRoot(): string | undefined {
  const storage = (globalThis as { DATA_STORAGE?: string }).DATA_STORAGE;
  return storage || undefined;
}

function joinUri(root: string, path: string): string {
  try {
    return acode.joinUrl(root, path);
  } catch {
    return `${root.replace(/\/+$/, "")}/${path.replace(/^\/+$/, "").replace(/^\/+/, "")}`;
  }
}

function uriTarget(): FileTarget | undefined {
  const root = dataStorageRoot();
  if (!root) return undefined;
  return {
    async exists(path) {
      return acode.fsOperation(path).exists();
    },
    async write(path, content, overwrite = false) {
      const fs = acode.fsOperation(path);
      if (await fs.exists()) {
        const allowed =
          typeof overwrite === "function" ? overwrite(await fs.readFile("utf-8")) : overwrite;
        if (!allowed) return false;
        await fs.writeFile(content);
      } else {
        const slash = path.lastIndexOf("/");
        const parent = path.slice(0, slash);
        const name = path.slice(slash + 1);
        await ensureDirUri(parent);
        await acode.fsOperation(parent).createFile(name, content);
      }
      return true;
    },
  };
}

async function ensureDirUri(uri: string): Promise<void> {
  // Create missing parents one by one; acode fsOperation only creates leaf dirs.
  const root = dataStorageRoot();
  if (!root || !uri.startsWith(root)) {
    try {
      await acode.fsOperation(uri).createDirectory(uri.split("/").pop() ?? "");
    } catch {
      // Parent may already exist.
    }
    return;
  }
  const relative = uri.slice(root.length).replace(/^\/+/, "");
  let current = root;
  for (const segment of relative.split("/").filter(Boolean)) {
    const parent = current;
    current = joinUri(current, segment);
    try {
      const fs = acode.fsOperation(current);
      if (!(await fs.exists())) await acode.fsOperation(parent).createDirectory(segment);
    } catch {
      // Raced creation is fine.
    }
  }
}

async function seedInto(
  target: FileTarget,
  baseUri: string,
  files: readonly { path: string; content: string }[],
): Promise<{ seeded: string[]; skipped: string[] }> {
  const seeded: string[] = [];
  const skipped: string[] = [];
  for (const file of files) {
    const uri = joinUri(baseUri, file.path);
    const overwrite =
      file.path === SETUP_SCRIPT && file.content.startsWith("#!")
        ? (existing: string) => typeof existing === "string" && !existing.startsWith("#!")
        : BUNDLED_SKILL_FILE.test(file.path)
          ? (existing: string) => !hasValidSkillFrontmatter(existing)
          : false;
    const written = await target.write(uri, file.content, overwrite);
    (written ? seeded : skipped).push(file.path);
  }
  return { seeded, skipped };
}

async function copyLegacyTree(
  target: FileTarget,
  source: string,
  destination: string,
): Promise<boolean> {
  let copied = true;
  try {
    const dir = acode.fsOperation(source);
    if (!(await dir.exists())) return true;
    if (typeof dir.lsDir !== "function") return false;
    for (const entry of await dir.lsDir()) {
      const from = entry.url || joinUri(source, entry.name);
      const to = joinUri(destination, entry.name);
      if (entry.isLink) {
        copied = false;
      } else if (entry.isDirectory) {
        if (!(await copyLegacyTree(target, from, to))) copied = false;
      } else if (entry.isFile) {
        try {
          if (await target.exists(to)) continue;
          const file = acode.fsOperation(from);
          if (typeof file.copyTo === "function") {
            await ensureDirUri(destination);
            await file.copyTo(destination);
          } else {
            await target.write(to, await file.readFile("utf-8"));
          }
        } catch {
          copied = false;
        }
      }
    }
  } catch {
    return false;
  }
  return copied;
}

/**
 * Seed the global sovereign assets (skills/prompts/bootstrap) under DATA_STORAGE.
 * A current version marker skips seeding. The roots are returned on every boot.
 */
export async function seedGlobalAssets(loadAsset?: PluginAssetLoader): Promise<SeedReport> {
  const root = dataStorageRoot();
  const target = uriTarget();
  if (!root || !target) return { seeded: [], skipped: [], globalRoots: [] };
  const base = joinUri(root, SOVEREIGN_SEED_DIR);
  const directories = ["skills", "prompts"];
  const globalRoots = directories.map((dir) => joinUri(base, dir));
  const marker = joinUri(base, MARKER_FILE);
  const version = (await target.exists(marker))
    ? await acode.fsOperation(marker).readFile("utf-8")
    : "";
  let report: Omit<SeedReport, "globalRoots"> = { seeded: [], skipped: [] };
  if (typeof version !== "string" || version.trim() !== SOVEREIGN_VERSION) {
    const { global } = await loadBundledAssets(loadAsset);
    report = await seedInto(target, base, global);
    await target.write(marker, `${SOVEREIGN_VERSION}\n`, true);
  }
  const migrationMarker = joinUri(base, LEGACY_ASSETS_MARKER);
  if (!(await target.exists(migrationMarker))) {
    for (const legacy of LEGACY_SEED_DIRS) {
      for (const dir of directories) {
        const source = joinUri(joinUri(root, legacy), dir);
        if (!(await copyLegacyTree(target, source, joinUri(base, dir)))) globalRoots.push(source);
      }
    }
    if (globalRoots.length === directories.length) await target.write(migrationMarker, "");
  }
  return { ...report, globalRoots };
}

const MCP_DAEMON_ASSET = "mcp-bridge-daemon.mjs";
export const ALPINE_MCP_DAEMON_PATH = `~/.sovereign/${MCP_DAEMON_ASSET}`;

/** Install the packaged daemon atomically when the default Alpine path is missing. */
export async function ensureAlpineMcpDaemon(
  exec: (script: string) => Promise<string>,
  loadAsset?: PluginAssetLoader,
): Promise<void> {
  const dir = '"$HOME/.sovereign"';
  const file = `"$HOME/.sovereign/${MCP_DAEMON_ASSET}"`;
  const installed = `[ ! -L ${dir} ] && [ ! -L ${file} ] && [ -f ${file} ]`;
  const ready = "MCP_DAEMON_READY";
  if ((await exec(`if ${installed}; then echo ${ready}; fi`)).trim() === ready) return;
  const source = await readPluginTextAsset(MCP_DAEMON_ASSET, loadAsset);
  if (!source.trim()) throw new Error("Bundled MCP bridge daemon asset is empty.");
  const quoted = `'${source.replace(/'/g, `'"'"'`)}'`;
  const output = await exec(
    [
      "set -e",
      "umask 077",
      `[ ! -L ${dir} ]`,
      `mkdir -p ${dir}`,
      `tmp=$(mktemp -d ${dir}/.mcp-bridge.XXXXXX)`,
      `trap 'rm -f "$tmp/${MCP_DAEMON_ASSET}"; rmdir "$tmp"' EXIT`,
      `printf '%s' ${quoted} > "$tmp/${MCP_DAEMON_ASSET}"`,
      `ln "$tmp/${MCP_DAEMON_ASSET}" ${dir}/ 2>/dev/null || { ${installed}; }`,
      `echo ${ready}`,
    ].join("\n"),
  );
  if (output.trim() !== ready) throw new Error("Could not install the Alpine MCP bridge daemon.");
}

/**
 * Copy the bundled workspace set into a project without overwriting anything.
 * Existing AGENTS.md/MEMORY.md/etc. are reported as skipped.
 */
export async function syncWorkspaceAssets(
  workspace: PungoeWorkspace,
  loadAsset?: PluginAssetLoader,
): Promise<SeedReport> {
  const assets = await loadBundledAssets(loadAsset);
  const seeded: string[] = [];
  const skipped: string[] = [];
  for (const file of assets.workspace) {
    let exists = false;
    try {
      await workspace.stat(file.path);
      exists = true;
    } catch {
      exists = false;
    }
    if (exists) {
      skipped.push(file.path);
      continue;
    }
    await workspace.writeText(file.path, file.content);
    seeded.push(file.path);
  }
  return { seeded, skipped, globalRoots: [] };
}

/** Pure planning helper for tests: which files would be seeded given an existence check. */
export function planSeed(
  files: readonly { path: string }[],
  exists: (path: string) => boolean,
): { seeded: string[]; skipped: string[] } {
  const seeded: string[] = [];
  const skipped: string[] = [];
  for (const file of files) (exists(file.path) ? skipped : seeded).push(file.path);
  return { seeded, skipped };
}
