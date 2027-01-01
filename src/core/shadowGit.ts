/**
 * Shadow Git snapshots: a hidden git repository (`.pungoe-shadow-git`) inside the project,
 * separate from the user's own `.git`. Before a mutating turn the manager commits the
 * worktree so any turn can be rolled back with one tap.
 *
 * Terminal-backed workspaces use the Alpine shell `git`. SAF/FTP/SFTP workspaces have no
 * shell; those fall back to the upstream per-turn `EditsDoc` snapshots + `revertRun`, which
 * already covers write/edit undo. This module reports which mode applies so the UI can offer
 * the timeline without erroring on folders without a shell.
 */

export const SHADOW_GIT_DIR = ".pungoe-shadow-git";
export const SHADOW_IGNORE_FILE = ".pungoe-shadow-ignore";
/** Pre-rename names still present in workspaces created by older versions. */
const LEGACY_SHADOW_GIT_DIR = ".acode-shadow-git";
const LEGACY_SHADOW_IGNORE_FILE = ".acode-shadow-ignore";

/** Default excludes so snapshots stay fast on phones: deps, builds, binaries, model weights. */
export const DEFAULT_SHADOW_IGNORE = [
  ".git/",
  ".pungoe-shadow-git/",
  "node_modules/",
  "dist/",
  "build/",
  ".next/",
  ".nuxt/",
  ".godot/",
  "target/",
  "__pycache__/",
  ".venv/",
  "*.apk",
  "*.aab",
  "*.gguf",
  "*.bin",
  "*.onnx",
  "*.zip",
  "*.tar.gz",
  "*.mp4",
  "*.so",
  "*.o",
  "*.class",
  "*.pyc",
].join("\n");

export type ShadowGitMode = "git" | "edits-doc" | "unavailable";

export type ShadowCheckpoint = {
  id: string;
  label: string;
  timestamp: number;
  /** Shortstat summary when read from git (`git show --shortstat`), else undefined. */
  summary?: string;
};

/** Parse the retention value (older commits dropped beyond this many). */
export function prunePlan(total: number, retention: number): { keep: number; drop: number } {
  const keep = Math.max(1, Math.min(total, retention));
  return { keep, drop: Math.max(0, total - keep) };
}

/**
 * Decide the snapshot mode for a workspace.
 * - `git`: a shell is available (Terminal-backed folder).
 * - `edits-doc`: no shell, but the upstream per-turn edit snapshots exist (SAF/FTP/SFTP).
 * - `unavailable`: neither (should not happen; edits-doc covers all write/edit paths).
 */
export function shadowGitMode(hasShell: boolean): ShadowGitMode {
  return hasShell ? "git" : "edits-doc";
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

const SNAPSHOT_LOCK = [
  `lock_failed() { echo 'Shadow Git lock unavailable' >&2; exit 2; }`,
  `L="$G/pungoe-snapshot.lock"`,
  `if ! mkdir "$L" 2>/dev/null; then`,
  `  [ -n "$(find "$L" -maxdepth 0 -type d -mmin +2 -print 2>/dev/null)" ] || lock_failed`,
  `  if [ -d "$L/owner" ] && [ ! -L "$L/owner" ]; then`,
  `    for owner in "$L/owner/"[0-9]*; do`,
  `      [ -d "$owner" ] || continue`,
  `      if kill -0 "\${owner##*/}" 2>/dev/null; then lock_failed; fi`,
  `      rmdir "$owner" || lock_failed`,
  `    done`,
  `    rmdir "$L/owner" || lock_failed`,
  `  fi`,
  `  rmdir "$L" || lock_failed`,
  `  mkdir "$L" || lock_failed`,
  `fi`,
  // An active owner keeps the lock nonempty, including during a competing stale check.
  `mkdir "$L/owner" || lock_failed`,
  `mkdir "$L/owner/$$" || lock_failed`,
  `owns_shallow=0`,
  `trap 'rm -f "$G/shallow.$$.tmp"; if [ "$owns_shallow" = 1 ]; then rm -f "$G/shallow.lock"; fi; rmdir "$L/owner/$$" && rmdir "$L/owner" && rmdir "$L"' EXIT`,
  `trap 'exit 1' HUP INT TERM`,
  `for lock in "$G/shallow.lock" "$G/index.lock" "$G/HEAD.lock"; do`,
  `  [ -f "$lock" ] || continue`,
  `  find "$lock" -maxdepth 0 -type f -mmin +2 -exec rm -f {} \\;`,
  `done`,
];

/**
 * Build the shell script that initializes (once) and snapshots the shadow repo.
 * Idempotent: safe to run before every mutating turn. Append `.pungoe-shadow-git/` and the
 * ignore file to `.git/info/exclude` so the user's own repo never sees the shadow files.
 */
export function shadowSnapshotScript(projectDir: string, label: string, retention: number): string {
  const dir = projectDir.replace(/\/+$/, "") || "/";
  const gitDir = `${dir}/${SHADOW_GIT_DIR}`;
  const ignoreFile = `${dir}/${SHADOW_IGNORE_FILE}`;
  const message = `shadow: ${label.replace(/[\r\n]+/g, " ").slice(0, 120)}`;
  const keep = Number.isSafeInteger(retention) ? Math.max(1, retention) : 1;
  return [
    `set -e`,
    `cd ${shellQuote(dir)}`,
    `G=${shellQuote(gitDir)}; W=${shellQuote(dir)}`,
    `shadow_git() { git --git-dir="$G" --work-tree="$W" "$@"; }`,
    `if [ -d "$W/${LEGACY_SHADOW_GIT_DIR}" ] && [ ! -e "$G" ]; then mv "$W/${LEGACY_SHADOW_GIT_DIR}" "$G" 2>/dev/null || true; fi`,
    `if [ ! -f ${shellQuote(ignoreFile)} ] && [ -f ${shellQuote(`${dir}/${LEGACY_SHADOW_IGNORE_FILE}`)} ]; then cp ${shellQuote(`${dir}/${LEGACY_SHADOW_IGNORE_FILE}`)} ${shellQuote(ignoreFile)} 2>/dev/null || true; fi`,
    `mkdir -p "$G"`,
    ...SNAPSHOT_LOCK,
    `[ -f "$G/HEAD" ] || shadow_git init -q`,
    `if [ -d .git ] && [ ! -L .git ]; then (`,
    `  mkdir -p .git/info || exit 1`,
    `  exclude=.git/info/exclude`,
    `  for entry in '${SHADOW_GIT_DIR}/' '${SHADOW_IGNORE_FILE}'; do`,
    `    grep -qxF "$entry" "$exclude" && continue`,
    `    if [ -s "$exclude" ] && [ -n "$(tail -c 1 "$exclude")" ]; then printf '\\n' >> "$exclude"; fi`,
    `    printf '%s\\n' "$entry" >> "$exclude"`,
    `  done`,
    `) 2>/dev/null || true; fi`,
    `ignore="$G/pungoe-excludes"`,
    `if [ -f ${shellQuote(ignoreFile)} ]; then cat ${shellQuote(ignoreFile)} > "$ignore"; else printf '%s\\n' ${shellQuote(DEFAULT_SHADOW_IGNORE)} > "$ignore"; fi`,
    `printf '\\n%s\\n' '/${SHADOW_GIT_DIR}/' '/${SHADOW_IGNORE_FILE}' >> "$ignore"`,
    `shadow_git rm -qrf --cached --ignore-unmatch -- '${SHADOW_GIT_DIR}' '${SHADOW_IGNORE_FILE}'`,
    `shadow_git -c core.excludesFile="$ignore" check-ignore -q -- '${SHADOW_GIT_DIR}/'`,
    `shadow_git -c core.excludesFile="$ignore" -c core.autocrlf=false add -A`,
    `shadow_git -c user.email=sovereign@local -c user.name='Agent Pungoe' -c gc.auto=0 commit -q --allow-empty -m ${shellQuote(message)}`,
    `count=$(shadow_git rev-list --count HEAD)`,
    // The oldest retained commit becomes a shallow root. HEAD, trees and checkpoint IDs stay intact.
    `if [ "$count" -gt "${keep}" ]; then`,
    `  boundary=$(shadow_git rev-parse "HEAD~${keep - 1}")`,
    `  (set -C; : > "$G/shallow.lock") || lock_failed`,
    `  owns_shallow=1`,
    `  (set -C; printf '%s\\n' "$boundary" > "$G/shallow.$$.tmp")`,
    `  mv -f "$G/shallow.$$.tmp" "$G/shallow"`,
    `  rm -f "$G/shallow.lock"; owns_shallow=0`,
    `  shadow_git reflog expire --expire-unreachable=now --all || true`,
    `  shadow_git gc --auto --quiet || true`,
    `fi`,
    `shadow_git rev-parse --short HEAD`,
  ].join("\n");
}

/** Script to list shadow checkpoints (newest first). */
export function shadowListScript(projectDir: string, limit = 50): string {
  const dir = projectDir.replace(/\/+$/, "") || "/";
  const gitDir = `${dir}/${SHADOW_GIT_DIR}`;
  return `git --git-dir=${shellQuote(gitDir)} --work-tree=${shellQuote(dir)} log --format='%H%x09%ct%x09%s' -${limit} 2>/dev/null || echo none`;
}

/** Read only the changed-file summary for a shadow checkpoint. */
export function shadowInspectScript(projectDir: string, id: string): string {
  if (!/^[0-9a-f]{7,64}$/i.test(id)) throw new Error("Invalid Shadow Git checkpoint.");
  const dir = projectDir.replace(/\/+$/, "") || "/";
  const gitDir = `${dir}/${SHADOW_GIT_DIR}`;
  return `git --git-dir=${shellQuote(gitDir)} --work-tree=${shellQuote(dir)} show --no-ext-diff --format= --stat --stat-count=30 ${shellQuote(id)} --`;
}

/** Parse `git log --format='%H%x09%ct%x09%s'` output into checkpoints. */
export function parseShadowLog(output: string): ShadowCheckpoint[] {
  const checkpoints: ShadowCheckpoint[] = [];
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed === "none") continue;
    const [hash, tsText, ...rest] = trimmed.split("\t");
    if (!hash) continue;
    const timestamp = Number(tsText) * 1000;
    checkpoints.push({
      id: hash.slice(0, 12),
      label: rest.join("\t").replace(/^shadow:\s*/, "") || "snapshot",
      timestamp: Number.isFinite(timestamp) ? timestamp : Date.now(),
    });
  }
  return checkpoints;
}

/** Script to restore a checkpoint (hard reset of the worktree to that commit). */
export function shadowRestoreScript(projectDir: string, checkpointId: string): string {
  const dir = projectDir.replace(/\/+$/, "") || "/";
  const gitDir = `${dir}/${SHADOW_GIT_DIR}`;
  const invalid = "echo 'Invalid or pruned Shadow Git checkpoint' >&2; exit 3";
  if (!/^[0-9a-f]{7,64}$/i.test(checkpointId)) return invalid;
  return [
    `cd ${shellQuote(dir)} || exit 1`,
    `G=${shellQuote(gitDir)}; W=${shellQuote(dir)}`,
    ...SNAPSHOT_LOCK,
    `shadow_git() { git --git-dir="$G" --work-tree="$W" "$@"; }`,
    `target=$(shadow_git rev-parse --verify '${checkpointId}^{commit}' 2>/dev/null) || { ${invalid}; }`,
    `[ -n "$target" ] && shadow_git merge-base --is-ancestor "$target" HEAD || { ${invalid}; }`,
    `shadow_git -c core.autocrlf=false reset -q --hard "$target" 2>/dev/null || { echo 'Shadow Git reset failed' >&2; exit 4; }`,
    `echo restored`,
  ].join("\n");
}

const MUTATING_TOOLS = new Set([
  "write",
  "edit",
  "delete_path",
  "move_path",
  "rename_path",
  "copy_path",
  "create_directory",
  "bash",
  "codemode",
]);

/** Whether a tool call mutates the workspace and therefore deserves a pre-turn snapshot. */
export function isMutatingTool(toolName: string): boolean {
  return MUTATING_TOOLS.has(toolName);
}
