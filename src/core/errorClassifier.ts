export type ErrorKind =
  | "syntax"
  | "missing-dep"
  | "timeout"
  | "permission"
  | "toybox"
  | "rate-limit"
  | "region-blocked"
  | "client-outdated"
  | "auth-required"
  | "shape-rejected"
  | "context-overflow"
  | "network-offline"
  | "unknown";

const RULES: ReadonlyArray<readonly [ErrorKind, RegExp, string]> = [
  [
    "region-blocked",
    /not available in (?:your|this) (?:country|region)|(?:country|region).*(?:not available|not supported|blocked|unsupported)|(?:blocked|unsupported).*(?:country|region)|geo.?block/i,
    "This provider or model is blocked in your region. Use a supported region or configure another provider.",
  ],
  [
    "client-outdated",
    /\b426\b|upgrade required|client (?:is )?(?:outdated|too old)|please upgrade/i,
    "Update the client to a newer version before retrying.",
  ],
  [
    "auth-required",
    /\b401\b|authentication required|unauthorized|invalid (?:api )?key|missing (?:api )?key|api key (?:is )?(?:required|invalid)/i,
    "Add or refresh the provider credentials before retrying.",
  ],
  [
    "shape-rejected",
    /\b403\b|can only be used from within opencode/i,
    "This endpoint only accepts supported client request shapes; update the client or use a compatible endpoint before retrying.",
  ],
  [
    "context-overflow",
    /maximum context length|context length exceeded|context_length_exceeded|too many tokens|prompt is too long|reduce the length|context window.*(?:exceed|limit|full|too)|(?:exceed|exceeded|over).*context/i,
    "Compact or shorten the conversation before retrying.",
  ],
  [
    "network-offline",
    /no internet|captive portal|\benotfound\b|\beconnrefused\b|network (?:is )?(?:offline|unavailable|error)|offline|eai_again|getaddrinfo|fetch failed/i,
    "Restore internet connectivity or leave the captive portal before retrying.",
  ],
  [
    "rate-limit",
    /\b429\b|freeusagelimiterror|rate.?limit|too many requests|quota exceed|resource_exhausted/i,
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

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.name && !error.message.includes(error.name)
      ? `${error.name}: ${error.message}`
      : error.message;
  }
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    const record = error as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of ["name", "message", "code", "type", "status", "statusCode", "error"]) {
      const value = record[key];
      if (typeof value === "string" || typeof value === "number") parts.push(String(value));
      else if (value instanceof Error) parts.push(value.message);
      else if (value && typeof value === "object") {
        try {
          parts.push(JSON.stringify(value));
        } catch {
          // Ignore non-serializable fields.
        }
      }
    }
    if (parts.length) return parts.join(" ");
  }
  return String(error ?? "");
}

export function classifyError(error: unknown): { kind: ErrorKind; advice: string } {
  const message = errorMessage(error);
  for (const [kind, pattern, advice] of RULES) {
    if (pattern.test(message)) return { kind, advice };
  }
  return { kind: "unknown", advice: "Inspect the error details before retrying." };
}

/** Format a UTC reset countdown, either to the next UTC midnight or from a retry-after delay. */
export function formatUtcResetCountdown(nowMs = Date.now(), retryAfterMs?: number): string {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  let resetAt: number;
  if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs)) {
    resetAt = now + Math.max(0, retryAfterMs);
  } else {
    const date = new Date(now);
    resetAt = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1);
  }
  const remaining = Math.max(0, resetAt - now);
  const totalMinutes = Math.max(0, Math.ceil(remaining / 60_000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  const duration = hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
  const reset = new Date(resetAt);
  const hh = String(reset.getUTCHours()).padStart(2, "0");
  const mm = String(reset.getUTCMinutes()).padStart(2, "0");
  return `Resets in ${duration} (${hh}:${mm} UTC)`;
}
