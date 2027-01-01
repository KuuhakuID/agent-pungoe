import picomatch from "picomatch";
import type { PungoeWorkspace } from "../workspace/pungoeWorkspace";
import { isBinaryPath } from "./textFiles";

const BINARY_EXTENSION =
  /\.(?:7z|apk|aab|bin|bmp|class|dll|exe|gif|gz|ico|jar|jpe?g|mp[34]|ogg|pdf|png|so|sqlite3?|tar|ttf|wasm|wav|web[mp]|woff2?|zip)$/i;

export function isSearchableFile(path: string, includeBinary = false): boolean {
  return (
    !/(?:^|\/)opencode-seed\.json$/i.test(path) &&
    (includeBinary || !(BINARY_EXTENSION.test(path) || isBinaryPath(path)))
  );
}

export async function workspaceIgnoreMatcher(workspace: Pick<PungoeWorkspace, "readText">) {
  const rules = await Promise.all(
    [".gitignore", ".pungoe-shadow-ignore"].map(async (path) => {
      try {
        return await workspace.readText(path);
      } catch {
        return "";
      }
    }),
  );
  return ignoreMatcher(rules.join("\n"));
}

/** Root-relative ignore rules. An excluded parent must be re-included before its files. */
export function ignoreMatcher(contents: string): (path: string) => boolean {
  const rules = contents.split(/\r?\n/).flatMap((line) => {
    let pattern = line.replace(/(?<!\\) +$/, "");
    if (!pattern || pattern.startsWith("#")) return [];
    const include = pattern.startsWith("!");
    if (include) pattern = pattern.slice(1);
    const directory = pattern.endsWith("/");
    if (directory) pattern = pattern.slice(0, -1);
    const anchored = pattern.includes("/");
    pattern = pattern.replace(/^\//, "");
    if (!pattern) return [];
    const match = picomatch(pattern, {
      dot: true,
      posix: true,
      nobrace: true,
      noextglob: true,
      nonegate: true,
    });
    return [{ match, anchored, directory, include }];
  });
  return (path) => {
    const segments = path.replace(/^\/+/, "").split("/");
    let prefix = "";
    return segments.some((name, index) => {
      prefix = prefix ? `${prefix}/${name}` : name;
      const directory = index < segments.length - 1;
      let excluded = false;
      for (const rule of rules) {
        if ((!rule.directory || directory) && rule.match(rule.anchored ? prefix : name))
          excluded = !rule.include;
      }
      return excluded;
    });
  };
}

export function globMatcher(pattern: string): { test: (path: string) => boolean } {
  const normalized = normalizeGlob(pattern);
  const match = picomatch(normalized, {
    nocase: true,
    // Dotfiles (.env, .github/…) are ordinary workspace files for an agent.
    dot: true,
    posix: true,
    matchBase: !normalized.includes("/"),
  });
  return { test: (path: string) => match(path.replace(/^\/+/, "")) };
}

function normalizeGlob(pattern: string): string {
  const trimmed = pattern.trim().replace(/^\.\//, "") || "*";
  if (!trimmed.includes("/") && !trimmed.startsWith("**")) return `**/${trimmed}`;
  return trimmed;
}
