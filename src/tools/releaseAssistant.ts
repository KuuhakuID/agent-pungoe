import { shellQuote } from "./scopedStorageBridge";

export const SEMVER_BUMPS = ["patch", "minor", "major"] as const;
export type SemverBump = (typeof SEMVER_BUMPS)[number];

const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:[0-9A-Za-z-]+)(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

export type ParsedSemver = {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease?: string;
  readonly build?: string;
};

export function parseSemver(version: string): ParsedSemver {
  if (typeof version !== "string") throw new Error("Use a valid SemVer version like 1.2.3.");
  const match = SEMVER.exec(version);
  if (!match) throw new Error("Use a valid SemVer version like 1.2.3.");
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (![major, minor, patch].every((part) => Number.isSafeInteger(part)))
    throw new Error("SemVer numbers must be safe integers.");
  if (match[4]) {
    for (const identifier of match[4].split(".")) {
      if (/^\d+$/.test(identifier) && /^0\d+$/.test(identifier))
        throw new Error("SemVer numeric prerelease identifiers must not have leading zeros.");
    }
  }
  return {
    major,
    minor,
    patch,
    ...(match[4] === undefined ? {} : { prerelease: match[4] }),
    ...(match[5] === undefined ? {} : { build: match[5] }),
  };
}

export function bumpSemver(version: string, bump: SemverBump): string {
  const parsed = parseSemver(version);
  switch (bump) {
    case "major":
      return `${parsed.major + 1}.0.0`;
    case "minor":
      return `${parsed.major}.${parsed.minor + 1}.0`;
    case "patch":
      return `${parsed.major}.${parsed.minor}.${parsed.patch + 1}`;
    default:
      throw new Error("Unknown SemVer bump type.");
  }
}

const CHANGELOG_SECTIONS = [
  ["added", "Added"],
  ["changed", "Changed"],
  ["fixed", "Fixed"],
  ["removed", "Removed"],
  ["security", "Security"],
] as const;

export type ChangelogDraftInput = {
  version: string;
  date?: string;
  added?: readonly string[];
  changed?: readonly string[];
  fixed?: readonly string[];
  removed?: readonly string[];
  security?: readonly string[];
  notes?: string;
};

function validateDate(date: string): string {
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date))
    throw new Error("Use an ISO date like 2025-01-31.");
  const [year, month, day] = date.split("-").map(Number);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  )
    throw new Error("Use a real calendar date like 2025-01-31.");
  return date;
}

function stripControlChars(value: string): string {
  let clean = "";
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (
      code <= 0x08 ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f) ||
      code === 0x7f
    )
      continue;
    clean += value[index];
  }
  return clean;
}

function cleanText(value: string, label: string): string {
  if (typeof value !== "string") throw new Error(`${label} must be text.`);
  const clean = stripControlChars(value.replace(/\r\n?/g, "\n")).trim();
  if (label === "Changelog note" && clean.includes("\n"))
    return clean
      .split("\n")
      .map((line) => line.trimEnd())
      .join("\n");
  return clean.replace(/\s*\n+\s*/g, " ");
}

export function draftChangelogEntry(input: ChangelogDraftInput): string {
  parseSemver(input.version);
  const version = input.version;
  const date = validateDate(input.date ?? new Date().toISOString().slice(0, 10));
  const lines: string[] = [`## [${version}] - ${date}`];
  let hasEntry = false;
  for (const [key, heading] of CHANGELOG_SECTIONS) {
    const items = (input[key] ?? [])
      .map((item) => cleanText(item, "Changelog item"))
      .filter(Boolean);
    if (!items.length) continue;
    hasEntry = true;
    lines.push("", `### ${heading}`, ...items.map((item) => `- ${item}`));
  }
  if (input.notes !== undefined) {
    const notes = cleanText(input.notes, "Changelog note");
    if (notes) {
      hasEntry = true;
      lines.push("", notes);
    }
  }
  if (!hasEntry) throw new Error("Provide at least one changelog item or note.");
  return `${lines.join("\n")}\n`;
}

export const LF_CHECK_COMMAND = `if git grep -Il "$(printf '\\r')" -- .; then exit 1; else exit 0; fi`;

export type PreflightStepId = "lf" | "oxfmt" | "oxlint" | "vitest" | "build";

export type PreflightCheck = {
  readonly id: PreflightStepId;
  readonly label: string;
  readonly command: string;
  readonly rationale: string;
};

export const PREFLIGHT_CHECKLIST: readonly PreflightCheck[] = Object.freeze([
  {
    id: "lf",
    label: "LF line endings",
    command: LF_CHECK_COMMAND,
    rationale: "Reject CR bytes in tracked files.",
  },
  {
    id: "oxfmt",
    label: "Formatting",
    command: "npx oxfmt --check",
    rationale: "Verify formatted TypeScript and TSX files.",
  },
  {
    id: "oxlint",
    label: "Lint",
    command: "npx oxlint",
    rationale: "Catch correctness and TypeScript lint errors.",
  },
  {
    id: "vitest",
    label: "Tests",
    command: "npx vitest run",
    rationale: "Run the test suite once.",
  },
  {
    id: "build",
    label: "Build",
    command: "npm run build",
    rationale: "Typecheck, bundle, check size limits and package the plugin.",
  },
]);

export function createPreflightChecklist(): PreflightCheck[] {
  return PREFLIGHT_CHECKLIST.map((check) => ({ ...check }));
}

export function formatPreflightChecklist(checklist = PREFLIGHT_CHECKLIST): string {
  return checklist
    .map(({ id, label, command }) => `- [ ] **${id}** · ${label}\n  \`${command}\``)
    .join("\n");
}

export type ReleaseTagPreviewInput = {
  version: string;
  tagPrefix?: string;
  remote?: string;
  tagMessage?: string;
};

export type ReleaseTagPreview = {
  readonly dryRun: true;
  readonly version: string;
  readonly tag: string;
  readonly remote: string;
  readonly tagCommand: string;
  readonly pushCommand: string;
  readonly commands: readonly string[];
  readonly preview: string;
  readonly warning: string;
};

function validateTagPrefix(prefix: string): string {
  if (typeof prefix !== "string" || prefix.length > 32 || !/^[A-Za-z0-9._-]*$/.test(prefix))
    throw new Error("Use a simple tag prefix like v or empty.");
  if (prefix.includes("..") || prefix.startsWith("-")) throw new Error("Invalid tag prefix.");
  return prefix;
}

function validateTag(tag: string): string {
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/.test(tag) ||
    tag.includes("..") ||
    tag.endsWith(".lock")
  )
    throw new Error("Invalid release tag name.");
  return tag;
}

function validateRemote(remote: string): string {
  if (typeof remote !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(remote))
    throw new Error("Use a configured git remote name like origin.");
  return remote;
}

/** Pure preview only: tag and push commands are never executed by this module. */
export function buildReleaseTagPreview(input: ReleaseTagPreviewInput): ReleaseTagPreview {
  parseSemver(input.version);
  const tag = validateTag(`${validateTagPrefix(input.tagPrefix ?? "v")}${input.version}`);
  const remote = validateRemote(input.remote ?? "origin");
  const message = cleanText(input.tagMessage ?? `Release ${tag}`, "Tag message");
  if (!message) throw new Error("Tag message cannot be empty.");
  const tagCommand = `git tag -a ${tag} -m ${shellQuote(message)}`;
  const pushCommand = `git push ${remote} ${tag}`;
  const warning =
    "Dry run only. Review these commands and run them manually; nothing is pushed automatically.";
  return {
    dryRun: true,
    version: input.version,
    tag,
    remote,
    tagCommand,
    pushCommand,
    commands: Object.freeze([tagCommand, pushCommand]),
    preview: `# ${warning}\n${tagCommand}\n${pushCommand}`,
    warning,
  };
}
