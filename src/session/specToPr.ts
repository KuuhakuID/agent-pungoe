export type SpecTask = {
  readonly id: string;
  readonly text: string;
  readonly checked: boolean;
  readonly section?: string;
};

export type DiffFileStatus = "added" | "modified" | "deleted" | "renamed";

export type DiffFileSummary = {
  path: string;
  status: DiffFileStatus;
  previousPath?: string;
  additions: number;
  deletions: number;
  binary?: boolean;
};

export type DiffSummary = {
  readonly files: DiffFileSummary[];
  readonly additions: number;
  readonly deletions: number;
};

export type SpecToPrVerification = {
  readonly passed: boolean;
  readonly command?: string;
  readonly summary?: string;
};

export type SpecToPrInput = {
  readonly spec: string;
  readonly diff?: string;
  readonly completedTaskIds?: readonly string[];
  readonly verification?: SpecToPrVerification;
  readonly testCommand?: string;
};

export type EditStageState = {
  readonly name: "edit";
  readonly status: "active" | "done";
  readonly remainingTaskIds: string[];
  readonly completedTaskIds: string[];
};

export type VerifyStageState = {
  readonly name: "verify";
  readonly status: "pending" | "active" | "done" | "blocked";
  readonly command: string;
  readonly passed?: boolean;
  readonly summary?: string;
};

export type SpecToPrStages = {
  readonly current: "edit" | "verify" | "done";
  readonly edit: EditStageState;
  readonly verify: VerifyStageState;
};

export type PullRequestDraft = {
  readonly title: string;
  readonly body: string;
  readonly testPlan: string[];
  readonly changedFiles: DiffFileSummary[];
  readonly additions: number;
  readonly deletions: number;
};

export type SpecToPrDraft = {
  readonly title: string;
  readonly tasks: SpecTask[];
  readonly stages: SpecToPrStages;
  readonly changelogBullets: string[];
  readonly changelog: string;
  readonly diff: DiffSummary;
  readonly pullRequest: PullRequestDraft;
};

function normalizeMarkdown(markdown: string): string {
  if (typeof markdown !== "string") throw new Error("Spec markdown must be a string.");
  return markdown.replace(/\r\n?/g, "\n");
}

function stripInlineMarkdown(value: string): string {
  return value.replace(/[*_`]/g, "").replace(/\s+/g, " ").trim();
}

function extractTitle(markdown: string): string {
  const lines = normalizeMarkdown(markdown).split("\n");
  let inFence = false;
  let fenceMarker = "";
  let firstLine = "";
  for (const line of lines) {
    const trimmed = line.trim();
    const fence = /^(```+|~~~+)/.exec(trimmed);
    if (fence) {
      const marker = fence[1][0];
      if (!inFence) {
        inFence = true;
        fenceMarker = marker;
      } else if (marker === fenceMarker) {
        inFence = false;
        fenceMarker = "";
      }
      continue;
    }
    if (inFence || !trimmed) continue;
    const heading = /^#\s+(.+?)\s*#*\s*$/.exec(trimmed);
    if (heading) {
      const title = stripInlineMarkdown(heading[1]);
      if (title) return title.slice(0, 120);
    }
    if (!firstLine && !/^[-*+]\s/.test(trimmed) && !/^\d+[.)]\s/.test(trimmed)) {
      firstLine = stripInlineMarkdown(trimmed);
    }
  }
  return firstLine.slice(0, 120) || "Spec update";
}

/** Extract checklist tasks from Markdown while ignoring fenced code examples. */
export function parseSpecTasks(markdown: string): SpecTask[] {
  const lines = normalizeMarkdown(markdown).split("\n");
  const checkboxes: { text: string; checked: boolean; section?: string }[] = [];
  const fallback: { text: string; section?: string }[] = [];
  let inFence = false;
  let fenceMarker = "";
  let section: string | undefined;
  for (const line of lines) {
    const trimmed = line.trim();
    const fence = /^(```+|~~~+)/.exec(trimmed);
    if (fence) {
      const marker = fence[1][0];
      if (!inFence) {
        inFence = true;
        fenceMarker = marker;
      } else if (marker === fenceMarker) {
        inFence = false;
        fenceMarker = "";
      }
      continue;
    }
    if (inFence) continue;
    const heading = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(trimmed);
    if (heading) {
      const name = stripInlineMarkdown(heading[1]);
      if (name) section = name;
      continue;
    }
    const checkbox = /^[-*+]\s+\[([ xX])\]\s+(.+?)\s*$/.exec(trimmed);
    if (checkbox) {
      const text = checkbox[2].trim();
      if (text)
        checkboxes.push({
          text,
          checked: checkbox[1].toLowerCase() === "x",
          ...(section ? { section } : {}),
        });
      continue;
    }
    const item = /^(?:[-*+]|\d+[.)])\s+(.+?)\s*$/.exec(trimmed);
    if (item) {
      const text = item[1].trim();
      if (text && !/^\[[ xX]\]/.test(text))
        fallback.push({ text, ...(section ? { section } : {}) });
    }
  }
  const source = checkboxes.length
    ? checkboxes
    : fallback.map((item) => ({ ...item, checked: false }));
  return source.map((item, index) => ({
    id: `t${index + 1}`,
    text: item.text,
    checked: item.checked,
    ...(item.section ? { section: item.section } : {}),
  }));
}

function cleanRawDiffPath(value: string): string {
  let path = value.trim();
  const tab = path.indexOf("\t");
  if (tab >= 0) path = path.slice(0, tab);
  if (path.startsWith('"') && path.endsWith('"') && path.length > 1) path = path.slice(1, -1);
  return path;
}

function cleanPrefixedDiffPath(value: string): string {
  let path = cleanRawDiffPath(value);
  if (path === "/dev/null") return path;
  if (path.startsWith("a/") || path.startsWith("b/")) path = path.slice(2);
  return path;
}

/** Parse a unified diff into changed files and added/removed line counts. */
export function parseUnifiedDiff(diff: string): DiffSummary {
  if (typeof diff !== "string") throw new Error("Diff must be a string.");
  const lines = normalizeMarkdown(diff).split("\n");
  const files: DiffFileSummary[] = [];
  let current: DiffFileSummary | undefined;
  let expectingHeaders = false;
  let inHunk = false;

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (line.startsWith("diff --git ")) {
      const match = /^diff --git a\/(.*?) b\/(.*)$/.exec(line);
      const oldPath = match ? cleanRawDiffPath(match[1]) : "";
      const newPath = match ? cleanRawDiffPath(match[2]) : "";
      current = {
        path: newPath || oldPath || "unknown",
        status: oldPath && newPath && oldPath !== newPath ? "renamed" : "modified",
        ...(oldPath && newPath && oldPath !== newPath ? { previousPath: oldPath } : {}),
        additions: 0,
        deletions: 0,
      };
      files.push(current);
      expectingHeaders = true;
      inHunk = false;
      continue;
    }
    if (line.startsWith("--- ") && lines[index + 1]?.startsWith("+++ ")) {
      const oldPath = cleanPrefixedDiffPath(line.slice(4));
      const newPath = cleanPrefixedDiffPath(lines[index + 1].slice(4));
      if (!current || !expectingHeaders) {
        if (oldPath === "/dev/null") {
          current = { path: newPath, status: "added", additions: 0, deletions: 0 };
        } else if (newPath === "/dev/null") {
          current = { path: oldPath, status: "deleted", additions: 0, deletions: 0 };
        } else {
          current = {
            path: newPath,
            status: oldPath !== newPath ? "renamed" : "modified",
            ...(oldPath !== newPath ? { previousPath: oldPath } : {}),
            additions: 0,
            deletions: 0,
          };
        }
        files.push(current);
      } else {
        if (oldPath === "/dev/null") {
          current.status = "added";
          current.path = newPath;
          delete current.previousPath;
        } else if (newPath === "/dev/null") {
          current.status = "deleted";
          current.path = oldPath;
          delete current.previousPath;
        } else {
          current.path = newPath;
          if (oldPath && oldPath !== newPath) {
            current.status = "renamed";
            current.previousPath = oldPath;
          }
        }
      }
      expectingHeaders = false;
      inHunk = false;
      index += 1;
      continue;
    }
    if (line.startsWith("@@")) {
      inHunk = true;
      expectingHeaders = false;
      continue;
    }
    if (line.startsWith("Binary files ") || line.startsWith("GIT binary patch")) {
      if (current) current.binary = true;
      expectingHeaders = false;
      continue;
    }
    if (current && inHunk) {
      if (line.startsWith("+")) current.additions += 1;
      else if (line.startsWith("-")) current.deletions += 1;
    }
  }

  let additions = 0;
  let deletions = 0;
  for (const file of files) {
    additions += file.additions;
    deletions += file.deletions;
  }
  return { files, additions, deletions };
}

function buildStages(
  tasks: readonly SpecTask[],
  verification: SpecToPrVerification | undefined,
  testCommand: string | undefined,
): SpecToPrStages {
  const completedTaskIds = tasks.filter((task) => task.checked).map((task) => task.id);
  const remainingTaskIds = tasks.filter((task) => !task.checked).map((task) => task.id);
  const edit: EditStageState = {
    name: "edit",
    status: remainingTaskIds.length > 0 ? "active" : "done",
    remainingTaskIds,
    completedTaskIds,
  };
  const command = verification?.command ?? testCommand ?? "npm test";
  const verify: VerifyStageState = {
    name: "verify",
    status: verification ? (verification.passed ? "done" : "blocked") : "pending",
    command,
    ...(verification ? { passed: verification.passed } : {}),
    ...(verification?.summary ? { summary: verification.summary } : {}),
  };
  const current =
    remainingTaskIds.length > 0 ? "edit" : verification?.passed === true ? "done" : "verify";
  return { current, edit, verify };
}

/** Draft short changelog bullets from tasks, falling back to the changed files. */
export function buildChangelogBullets(tasks: readonly SpecTask[], diff: DiffSummary): string[] {
  const bullets: string[] = [];
  const seen = new Set<string>();
  for (const task of tasks) {
    const text = stripInlineMarkdown(task.text);
    if (!text || seen.has(text.toLowerCase())) continue;
    seen.add(text.toLowerCase());
    bullets.push(`- ${text}`);
  }
  if (!bullets.length) {
    for (const file of diff.files) {
      const label =
        file.status === "renamed" && file.previousPath
          ? `${file.previousPath} → ${file.path}`
          : file.path;
      bullets.push(`- Update ${label}`);
    }
  }
  if (!bullets.length) bullets.push("- Update project");
  return bullets;
}

/** Convert a Markdown spec/issue and optional diff into a grounded PR drafting plan. */
export function specToPr(input: string | SpecToPrInput): SpecToPrDraft {
  const source: SpecToPrInput = typeof input === "string" ? { spec: input } : input;
  if (!source || typeof source !== "object" || typeof source.spec !== "string")
    throw new Error("A Markdown spec is required.");
  if (source.verification !== undefined && typeof source.verification.passed !== "boolean")
    throw new Error("Verification state requires a boolean passed field.");
  const completedIds = new Set(
    Array.isArray(source.completedTaskIds)
      ? source.completedTaskIds.filter((id): id is string => typeof id === "string")
      : [],
  );
  const tasks = parseSpecTasks(source.spec).map((task) =>
    completedIds.has(task.id) ? { ...task, checked: true } : task,
  );
  const title = extractTitle(source.spec);
  const diff = parseUnifiedDiff(source.diff ?? "");
  const stages = buildStages(tasks, source.verification, source.testCommand);
  const changelogBullets = buildChangelogBullets(tasks, diff);
  const testPlan: string[] = [];
  if (source.verification) {
    const summary = source.verification.summary ? `: ${source.verification.summary}` : "";
    testPlan.push(
      `- [${source.verification.passed ? "x" : " "}] \`${stages.verify.command}\` — ${
        source.verification.passed ? "passed" : "failed"
      }${summary}`,
    );
  } else {
    testPlan.push(`- [ ] \`${stages.verify.command}\``);
  }
  const taskLines = tasks.length
    ? tasks.map((task) => `- [${task.checked ? "x" : " "}] ${task.text}`)
    : ["- [ ] No checklist items found in spec."];
  const changeLines = diff.files.length
    ? [
        `Files changed: ${diff.files.length} (+${diff.additions} / -${diff.deletions})`,
        "",
        ...diff.files.map((file) => {
          const renamed = file.previousPath ? ` (renamed from \`${file.previousPath}\`)` : "";
          const binary = file.binary ? " [binary]" : "";
          return `- \`${file.path}\`${renamed} (${file.status}, +${file.additions}/-${file.deletions})${binary}`;
        }),
      ]
    : ["No diff provided."];
  const body = [
    "## Summary",
    "",
    `Implements: **${title}**`,
    "",
    "## Tasks",
    "",
    ...taskLines,
    "",
    "## Changes",
    "",
    ...changeLines,
    "",
    "## Test plan",
    "",
    ...testPlan,
    "",
    "## Changelog",
    "",
    ...changelogBullets,
  ].join("\n");
  return {
    title,
    tasks,
    stages,
    changelogBullets,
    changelog: changelogBullets.join("\n"),
    diff,
    pullRequest: {
      title,
      body,
      testPlan,
      changedFiles: diff.files,
      additions: diff.additions,
      deletions: diff.deletions,
    },
  };
}
