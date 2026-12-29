import { redactSecrets } from "../platform/secretRedaction";

export interface ChangedFile {
  path: string;
  previousPath?: string;
  status: "added" | "modified" | "deleted" | "renamed" | "copied";
}

export interface VerifiedCheck {
  command: string;
  status: "passed" | "failed" | "skipped";
}

function gitPath(value: string, stripPrefix = false): string {
  if (value.startsWith('"') && value.endsWith('"')) {
    const bytes: number[] = [];
    const escapes: Record<string, string> = {
      t: "\t",
      n: "\n",
      r: "\r",
      b: "\b",
      f: "\f",
      v: "\v",
      a: "\x07",
    };
    for (const [part] of value.slice(1, -1).matchAll(/\\[0-7]{3}|\\.|[^\\]+/g)) {
      if (/^\\[0-7]{3}$/.test(part)) bytes.push(parseInt(part.slice(1), 8));
      else
        bytes.push(
          ...new TextEncoder().encode(part.startsWith("\\") ? (escapes[part[1]] ?? part[1]) : part),
        );
    }
    value = new TextDecoder().decode(Uint8Array.from(bytes));
  }
  return stripPrefix ? value.replace(/^[ab]\//, "") : value;
}

export function summarizeStagedDiff(diff: string): {
  files: ChangedFile[];
  added: number;
  removed: number;
} {
  const files: ChangedFile[] = [];
  let added = 0;
  let removed = 0;
  let file: ChangedFile | undefined;
  let inHunk = false;
  for (const line of diff.split(/\r?\n/)) {
    if (line.startsWith("diff --git ")) {
      if (file?.path) files.push(file);
      const pair = line.slice(11);
      const target =
        /(?:^| )("(?:\\.|[^"\\])*")$/.exec(pair)?.[1] ??
        /^a\/(.+) b\/\1$/.exec(pair)?.[1] ??
        / b\/(\S+)$/.exec(pair)?.[1] ??
        "";
      file = { path: target.startsWith('"') ? gitPath(target, true) : target, status: "modified" };
      inHunk = false;
      continue;
    }
    if (line.startsWith("@@ ")) inHunk = true;
    if (inHunk) {
      if (line.startsWith("+")) added++;
      if (line.startsWith("-")) removed++;
      continue;
    }
    if (line.startsWith("--- ")) {
      const path = gitPath(line.slice(4).split("\t", 1)[0], true);
      file ??= { path: "", status: "modified" };
      file.path = path === "/dev/null" ? "" : path;
      if (!file.path) file.status = "added";
    }
    if (!file) continue;
    if (line.startsWith("new file mode ")) file.status = "added";
    if (line.startsWith("deleted file mode ")) file.status = "deleted";
    if (/^(?:rename|copy) from /.test(line))
      file.previousPath = gitPath(line.slice(line.indexOf(" from ") + 6));
    if (/^(?:rename|copy) to /.test(line)) {
      file.status = line.startsWith("rename") ? "renamed" : "copied";
      file.path = gitPath(line.slice(line.indexOf(" to ") + 4));
    }
    if (line.startsWith("+++ ")) {
      const path = gitPath(line.slice(4).split("\t", 1)[0], true);
      if (path === "/dev/null") file.status = "deleted";
      else file.path = path;
    }
  }
  if (file?.path) files.push(file);
  return { files, added, removed };
}

function safeLabel(value: string): string {
  return redactSecrets(value).replace(/\s+/g, " ").trim();
}

function asCode(value: string): string {
  const text = safeLabel(value);
  const fence = "`".repeat(1 + Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length)));
  return `${fence} ${text} ${fence}`;
}

/** Draft from staged evidence. The caller supplies only checks with an observed result. */
export function draftCommit(input: {
  stagedDiff: string;
  changedFiles?: readonly ChangedFile[];
  verifiedChecks?: readonly VerifiedCheck[];
}): { commitMessage: string; prTitle: string; prDescription: string } | undefined {
  const { files: inferred, added, removed } = summarizeStagedDiff(input.stagedDiff);
  const files = input.changedFiles ?? inferred;
  if (!files.length) return undefined;
  const paths = files.map(({ path }) => path);
  const type = paths.every((path) => /(?:^|\/)docs\/|\.(?:md|rst|adoc)$/i.test(path))
    ? "docs"
    : paths.every((path) => /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[^.]+$/i.test(path))
      ? "test"
      : "chore";
  const status = files[0].status;
  const verb = files.every((file) => file.status === status)
    ? { added: "add", modified: "update", deleted: "remove", renamed: "rename", copied: "copy" }[
        status
      ]
    : "update";
  const filename = safeLabel(paths[0].split("/").pop() ?? paths[0]);
  const subject = `${type}: ${verb} ${files.length === 1 ? filename : `${files.length} staged files`}`;
  const changes = files.map(
    ({ path, previousPath, status }) =>
      `- ${status} ${previousPath ? `${asCode(previousPath)} → ` : ""}${asCode(path)}`,
  );
  const checks = input.verifiedChecks?.map(
    ({ status, command }) => `- ${status} ${asCode(command)}`,
  );
  return {
    commitMessage: subject,
    prTitle: subject,
    prDescription: [
      "## Staged changes",
      `+${added} / −${removed} lines`,
      ...changes,
      "",
      "## Verification",
      ...(checks?.length ? checks : ["No verified checks supplied."]),
    ].join("\n"),
  };
}
