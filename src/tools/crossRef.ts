import type { PungoeWorkspace } from "../workspace/pungoeWorkspace";
import { isSearchableFile, workspaceIgnoreMatcher } from "./glob";

const SOURCE_FILE =
  /\.(?:[cm]?[jt]sx?|pyi?|kts?|dart|go|rs|java|cs|cpp|c|h|hpp|rb|php|swift|vue|svelte)$/i;
const TEST_FILE =
  /(?:^|\/)(?:tests?|__tests__|specs?)\/|(?:[._-](?:test|spec)|(?:^|\/)test_[^/]+)\.[^/]+$/i;
const MAX_FILE_CHARS = 256_000;
const MAX_FILES = 320;
const MAX_MATCHES = 60;
const C_STYLE_SPANS =
  /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|`(?:\\[\s\S]|[^`\\])*`/g;
const PYTHON_SPANS =
  /#[^\r\n]*|"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)|"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'/g;

export type CrossReference = {
  path: string;
  line: number;
  kind: "call" | "reference";
  test: boolean;
};

/** Bounded lexical search of source files and tests for an identifier. */
export async function findCrossReferences(
  workspace: Pick<PungoeWorkspace, "readText" | "walk">,
  symbol: string,
  path = "",
  signal?: AbortSignal,
): Promise<{ matches: CrossReference[]; truncated: boolean; skipped: number }> {
  if (!/^[$_\p{ID_Start}][$\p{ID_Continue}]*$/u.test(symbol))
    throw new Error("Provide a single symbol identifier.");
  const escaped = symbol.replace(/\$/g, "\\$");
  const identifier = new RegExp(`(^|[^$\\p{ID_Continue}])${escaped}(?![$\\p{ID_Continue}])`, "u");
  const call = /^\s*(?:\?\.)?(?:<[^<>]+>)?\s*\(/;
  const ignore = await workspaceIgnoreMatcher(workspace);
  const matches: CrossReference[] = [];
  let skipped = 0;
  const walk = await workspace.walk({
    path,
    signal,
    maxFiles: MAX_FILES,
    maxScanned: MAX_FILES * 8,
    filter: (entry) =>
      SOURCE_FILE.test(entry.path) && isSearchableFile(entry.path) && !ignore(entry.path),
    onEntry: async (entry) => {
      if (entry.size !== undefined && entry.size > MAX_FILE_CHARS) {
        skipped++;
        return;
      }
      let text: string;
      try {
        text = await workspace.readText(entry.path);
      } catch {
        skipped++;
        return;
      }
      if (text.length > MAX_FILE_CHARS || text.includes("\0")) {
        skipped++;
        return;
      }
      const spans = /\.(?:pyi?|rb)$/i.test(entry.path) ? PYTHON_SPANS : C_STYLE_SPANS;
      const lines = text.replace(spans, (span) => span.replace(/[^\r\n]/g, " ")).split(/\r\n?|\n/);
      const test = TEST_FILE.test(entry.path);
      for (const [index, line] of lines.entries()) {
        const match = identifier.exec(line);
        if (!match) continue;
        const before = line.slice(0, match.index + match[1].length);
        if (/\b(?:function|def|fn|func|fun|class|interface)\s*$/.test(before)) continue;
        const after = line.slice(match.index + match[0].length);
        matches.push({
          path: entry.path,
          line: index + 1,
          kind: call.test(after) ? "call" : "reference",
          test,
        });
        if (matches.length === MAX_MATCHES) return true;
      }
    },
  });
  return { matches, truncated: walk.truncated || matches.length === MAX_MATCHES, skipped };
}
