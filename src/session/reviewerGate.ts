import { scanDiffForLeaks } from "../core/leakGuard";
import { redactSecrets } from "../platform/secretRedaction";
import { summarizeStagedDiff } from "../tools/commitDrafter";
import { validateFileSyntax } from "../tools/syntaxCheck";

export interface ReviewFinding {
  kind: "diff-size" | "risky-path" | "syntax" | "leak";
  severity: "warn" | "block";
  message: string;
  path?: string;
  line?: number;
}

const RISKY_PATH =
  /(?:^|\/)(?:\.env(?:\.|$)|\.github\/workflows\/|\.git(?:\/|$)|(?:auth|credentials?|security)(?:\/|\.[^/]+$)|[^/]+\.(?:pem|key)$)|(?:^|\/)(?:package(?:-lock)?\.json|plugin\.json)$/i;

/** Independent static review. Provide complete post-change file bodies for syntax checks. */
export function reviewDiff(input: {
  diff: string;
  files?: readonly { path: string; content?: string }[];
  warnAtLines?: number;
  blockAtLines?: number;
}): { verdict: "pass" | "warn" | "block"; score: number; findings: ReviewFinding[] } {
  const { files, added, removed } = summarizeStagedDiff(input.diff);
  const findings: ReviewFinding[] = [];
  const changed = added + removed;
  if (changed >= (input.warnAtLines ?? 300) || changed >= (input.blockAtLines ?? 1200))
    findings.push({
      kind: "diff-size",
      severity: changed >= (input.blockAtLines ?? 1200) ? "block" : "warn",
      message: `Diff changes ${changed} lines.`,
    });
  const paths = new Set([
    ...files.flatMap(({ path, previousPath }) => (previousPath ? [path, previousPath] : [path])),
    ...(input.files ?? []).map(({ path }) => path),
  ]);
  for (const path of paths)
    if (RISKY_PATH.test(path.replace(/\\/g, "/")))
      findings.push({
        kind: "risky-path",
        severity: "warn",
        path: redactSecrets(path),
        message: "Change touches a sensitive path.",
      });
  for (const [index, line] of input.diff.split(/\r?\n/).entries())
    if (/^\+(?:<{7}|={7}|\|{7}|>{7})(?:\s|$)/.test(line))
      findings.push({
        kind: "syntax",
        severity: "block",
        message: "Possible unresolved merge marker in an added line.",
        line: index + 1,
      });
  for (const { path, content } of input.files ?? []) {
    if (content === undefined) continue;
    for (const issue of validateFileSyntax(path, content))
      findings.push({
        kind: "syntax",
        severity: issue.severity === "error" ? "block" : "warn",
        path: redactSecrets(path),
        line: issue.line,
        message: redactSecrets(issue.message),
      });
  }
  for (const { line, message } of scanDiffForLeaks(input.diff))
    findings.push({ kind: "leak", severity: "block", line, message });
  const verdict = findings.some(({ severity }) => severity === "block")
    ? "block"
    : findings.length
      ? "warn"
      : "pass";
  const score = Math.max(
    0,
    100 -
      findings.reduce((penalty, finding) => penalty + (finding.severity === "block" ? 40 : 10), 0),
  );
  return { verdict, score, findings };
}
