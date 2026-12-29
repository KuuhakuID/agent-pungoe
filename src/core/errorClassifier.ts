export type ErrorKind =
  | "syntax"
  | "missing-dep"
  | "timeout"
  | "permission"
  | "toybox"
  | "rate-limit"
  | "unknown";

const RULES: ReadonlyArray<readonly [ErrorKind, RegExp, string]> = [
  [
    "rate-limit",
    /\b429\b|rate.?limit|too many requests/i,
    "Wait for the provider cooldown before retrying.",
  ],
  [
    "timeout",
    /\b408\b|timed?\s*out|timeout|etimedout/i,
    "Retry with a narrower operation or a longer timeout.",
  ],
  [
    "permission",
    /permission denied|operation not permitted|access denied|\beacces\b|\beperm\b/i,
    "Check the relevant workspace or device permission before retrying.",
  ],
  [
    "toybox",
    /\btoybox\b|(?:unknown|unrecognized|illegal|invalid) option|bad substitution/i,
    "Check the device command's supported flags and shell syntax.",
  ],
  [
    "missing-dep",
    /command not found|module not found|cannot find (?:module|package)|no module named|\benoent\b|(?:^|:\s)not found\b/i,
    "Check that the dependency is installed and available in this environment.",
  ],
  [
    "syntax",
    /syntax\s*error|unexpected token|unterminated|invalid json/i,
    "Correct the syntax at the reported location before retrying.",
  ],
];

export function classifyError(error: unknown): { kind: ErrorKind; advice: string } {
  const message = error instanceof Error ? error.message : String(error ?? "");
  for (const [kind, pattern, advice] of RULES) {
    if (pattern.test(message)) return { kind, advice };
  }
  return { kind: "unknown", advice: "Inspect the error details before retrying." };
}
