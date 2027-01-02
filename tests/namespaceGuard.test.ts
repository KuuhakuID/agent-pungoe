import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

/**
 * Namespace guard: Agent Pungoe is 100% original in its own identifiers. The host contract
 * (the `acode.*` runtime API, `Acode.*` types, `com.foxdebug.acode` package id, host URLs and
 * the `acode-plugin-types` dev package) is the only place the host's name may appear.
 */
const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** Files allowed to mention pre-rename names — each is a one-time migration or legacy redaction. */
const MIGRATION_FILES = new Set([
  "src/core/settings.ts", // legacy settings key + provider alias
  "src/core/sovereignSettings.ts", // legacy sovereign settings key
  "src/suggestions/preferences.ts", // legacy sponsor consent key
  "src/bundled/runtimeAssets.ts", // legacy seed directory list
  "src/platform/idbFileSystem.ts", // legacy chat database copy
  "src/session/history.ts", // legacy revert entry kind
  "src/core/shadowGit.ts", // legacy shadow repo directory move
  "src/platform/secretRedaction.ts", // still redacts pre-rename secret formats
  "tests/namespaceMigration.test.ts", // exercises those migrations
  "tests/namespaceGuard.test.ts", // this allowlist itself
  "docs/development.md", // describes the tenant runtime id of the host
]);

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "reports",
  ".commandcode",
  "assets",
  "licenses",
  "locales",
]);
const TEXT_EXT = /\.(?:ts|tsx|mjs|js|cjs|css|json|md|sh|yml|yaml|html|txt)$/;
const ROOT_FILES = [
  "readme.md",
  "FEATURES.md",
  "changelogs.md",
  "CONTRIBUTING.md",
  "SECURITY.md",
  "package.json",
  "plugin.json",
  "esbuild.config.mjs",
  "pack-zip.js",
  "vitest.config.ts",
  "tsconfig.json",
  ".gitignore",
  ".gitattributes",
  ".env.example",
];

const BANNED: Array<[string, RegExp]> = [
  ["legacy underscore token", /\bacode_[a-z0-9]/],
  ["legacy bridge wire name", /\bx-acode-|\bacode_bridge\b|\bses_acode_/],
  ["legacy dashed namespace", /\bacode-(?!plugin-types)[a-z0-9]/],
  ["legacy dot directory", /(?<!foxdebug)\.acode\/(?!\/)|(?<!foxdebug)\.acode-(?:shadow|agent)/],
  [
    "legacy camel identifier",
    /\b(?:AcodeWorkspace|AcodeSelect|AcodeUi\w*|AcodeTools|AcodeMermaidRuntime|AcodeDiffViewRuntime|AcodeAiAgentPlugin|AcodeAIAgent|AcodeSovereign)\b|[a-z]Acode[A-Z]/,
  ],
  [
    "legacy storage key",
    /\bacode\.(?:ai-agent|sovereign|routeHealth|codemode|deferred-tools|edits|tasks|revert|ask\.answer|notification)/,
  ],
  ["legacy brand phrase", /Acode AI Agent|Acode Sovereign/],
  ["legacy marker constant", /\bACODE_(?:TOOL|UI_TOOL|SETTINGS_TOOL|RUN_COMMAND_TOOL|GUIDE)/],
];

function* textFiles(dir: string, fromTop = true): Generator<string> {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const info = statSync(full);
    if (info.isDirectory()) {
      if (name === "node_modules" || name === ".git") continue;
      if (fromTop && SKIP_DIRS.has(name)) continue;
      yield* textFiles(full, false);
    } else if (TEXT_EXT.test(name)) {
      yield full;
    }
  }
}

function scan() {
  const files = ROOT_FILES.map((name) => join(ROOT, name));
  for (const dir of ["src", "tests", "docs", "scripts", "companion", ".github"]) {
    try {
      files.push(...textFiles(join(ROOT, dir)));
    } catch {
      // Optional directory.
    }
  }
  const findings: string[] = [];
  for (const file of files) {
    const rel = relative(ROOT, file).split(sep).join("/");
    if (MIGRATION_FILES.has(rel)) continue;
    const lines = readFileSync(file, "utf8").split(/\r?\n/);
    lines.forEach((line, index) => {
      for (const [label, pattern] of BANNED) {
        const match = pattern.exec(line);
        if (match) findings.push(`${rel}:${index + 1} [${label}] ${match[0]}`);
      }
    });
  }
  return findings;
}

test("no legacy own-brand namespace survives outside migration shims", () => {
  expect(scan()).toEqual([]);
});

test("host contract stays intact so the plugin still runs inside the host runtime", () => {
  const controller = readFileSync(join(ROOT, "src/app/agentController.ts"), "utf8");
  expect(controller).toContain("acode.");
  expect(controller).toMatch(/Acode\.PluginContext/);
  const plugin = JSON.parse(readFileSync(join(ROOT, "plugin.json"), "utf8"));
  expect(plugin.id).toBe("id.kuuhakuid.pungoe");
});

test("source and test file names carry no legacy brand", () => {
  const offenders: string[] = [];
  for (const dir of ["src", "tests", "docs", "scripts", "companion"]) {
    for (const file of textFiles(join(ROOT, dir))) {
      if (
        /acode/i.test(relative(ROOT, file)) &&
        !MIGRATION_FILES.has(relative(ROOT, file).split(sep).join("/"))
      ) {
        // The host type package name is a dependency, not a file in these trees.
        offenders.push(relative(ROOT, file));
      }
    }
  }
  expect(offenders).toEqual([]);
});

test("manifests, docs and assets describe the original Agent Pungoe project", () => {
  const plugin = JSON.parse(readFileSync(join(ROOT, "plugin.json"), "utf8"));
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const readme = readFileSync(join(ROOT, "readme.md"), "utf8");
  const changelog = readFileSync(join(ROOT, "changelogs.md"), "utf8");
  const license = readFileSync(join(ROOT, "LICENSE"), "utf8");

  expect(plugin.name).toBe("Agent Pungoe");
  expect(plugin.author).toEqual({ name: "KuuhakuID", github: "KuuhakuID" });
  expect(plugin.contributors).toBeUndefined();
  expect(pkg.name).toBe("agent-pungoe");
  expect(pkg.version).toBe(plugin.version);
  expect(pkg.description).not.toMatch(/fork/i);
  expect(readme).toMatch(new RegExp(`v${plugin.version.replace(/\./g, "\\.")}`));
  expect(readme).not.toMatch(/forked from|fork of/i);
  expect(changelog.startsWith(`# ${plugin.version}`)).toBe(true);
  expect(license).toContain("KuuhakuID");
  expect(license).toContain("Acode Foundation"); // MIT notice for inherited portions must stay
});

test("no live API key or provider secret is committed with the source", () => {
  const secret = new RegExp("pt" + "_live_[A-Za-z0-9]{16,}");
  for (const file of [
    ...textFiles(join(ROOT, "src")),
    ...textFiles(join(ROOT, "tests")),
    ...ROOT_FILES.map((n) => join(ROOT, n)),
  ]) {
    expect(secret.test(readFileSync(file, "utf8")), relative(ROOT, file)).toBe(false);
  }
});
