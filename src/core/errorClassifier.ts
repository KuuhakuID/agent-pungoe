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

/** Provider failure classes that the UI and auto-recovery can act on without parsing error text. */
export type RecoveryFailureKind =
  | "free-quota"
  | "rate-limit"
  | "transient"
  | "auth"
  | "region"
  | "context-overflow"
  | "network"
  | "bridge-not-ready"
  | "unknown";

export type RecoveryClassification = {
  kind: RecoveryFailureKind;
  status?: number;
  retryAfterMs?: number;
  resetAtMs?: number;
  advice?: string;
};

const RECOVERY_STATUS_FIELDS = [
  "status",
  "statusCode",
  "status_code",
  "httpStatus",
  "code",
] as const;
const RECOVERY_TEXT_FIELDS = [
  "name",
  "message",
  "type",
  "code",
  "status",
  "statusCode",
  "status_code",
  "httpStatus",
  "error",
  "cause",
  "reason",
  "description",
  "detail",
  "body",
] as const;
const RECOVERY_TRANSIENT_STATUSES = new Set([500, 502, 503, 504]);

const RECOVERY_FREE_QUOTA =
  /FreeUsageLimitError|free[\s_-]*(?:usage[\s_-]*)?limit\b|provider\.free-limit|daily free limit|free quota|kuota gratis|limit harian/i;
const RECOVERY_BRIDGE_NOT_READY =
  /\bbridge (?:is )?not ready\b|\bopencode bridge requires\b|\bbridge did not respond\b|\bport 8781\b/i;
const RECOVERY_REGION =
  /not available in (?:your|this) (?:country|region)|(?:country|region).*(?:not available|not supported|blocked|unsupported)|(?:blocked|unsupported).*(?:country|region)|geo.?block/i;
const RECOVERY_CONTEXT_OVERFLOW =
  /maximum context length|context length exceeded|context_length_exceeded|context window.*(?:exceed|limit|full|too)|(?:exceed|exceeded|over).*context|context overflow|too many tokens|prompt is too long|input.*too long|request.*too large|token limit|reduce.*context|reduce the length/i;
const RECOVERY_RATE_LIMIT =
  /\b429\b|too many requests|rate[\s_-]?limit|resource_exhausted|quota[\s_-]?exceeded?/i;
const RECOVERY_TRANSIENT =
  /\b(?:500|502|503|504)\b|timed?\s*out|timeout|ETIMEDOUT|ECONNRESET|socket hang up|service unavailable|bad gateway|gateway timeout|internal server error|did not return a valid completion|empty completion|no choices|step interrupted|stream (?:closed|ended|interrupted)|connection lost|upstream.*(?:reset|closed|interrupted)/i;
const RECOVERY_AUTH =
  /\b401\b|invalid (?:api )?key|missing (?:api )?key|api key (?:is )?(?:required|invalid|missing)|unauthori[sz]ed|oauth|sign[ -]?in|token refresh|refresh token/i;
const RECOVERY_NETWORK =
  /offline|no internet|captive portal|\benotfound\b|\beconnrefused\b|fetch failed|getaddrinfo|network (?:is )?(?:offline|unavailable|error)|eai_again/i;

const RECOVERY_DURATION_TOKEN =
  /(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?)(?![a-z])/gi;
const RETRY_AFTER_TEXT =
  /\bretry[- ]?after\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?)?\b/i;
const COUNTDOWN_TEXT =
  /\b(?:resets?|retry|try again|available|wait|cooldown)\b(?:\s*[- ]?\s*(?:after|in)\b|\s*[:=])?\s*((?:\d+(?:\.\d+)?\s*(?:ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?)\s*)+)/i;
const CLOCK_RESET_TEXT = /\bresets?\s+(?:at|@)\s*(\d{1,2}):(\d{2})\s*(?:UTC|GMT)\b/i;

const RECOVERY_ADVICE: Record<RecoveryFailureKind, string> = {
  "free-quota":
    "The provider's free quota is exhausted. Try another route or wait for the quota to reset.",
  "rate-limit":
    "The provider is rate-limiting requests. Wait for the cooldown or try another route.",
  transient: "The provider had a transient error. Wait briefly and retry.",
  auth: "Add or refresh the provider credentials before retrying.",
  region:
    "This provider or model is blocked in your region. Use a supported region or another provider.",
  "context-overflow": "Compact or shorten the conversation before retrying.",
  network: "Restore internet connectivity before retrying.",
  "bridge-not-ready": "Start or repair OpenCode Bridge, or try another route.",
  unknown: "Inspect the error details before retrying.",
};

function finiteNonNegative(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === "string" && /^\d+(?:\.\d+)?$/.test(value.trim())) {
    const numeric = Number(value.trim());
    if (Number.isFinite(numeric) && numeric >= 0) return numeric;
  }
  return undefined;
}

/** Normalize an epoch supplied as milliseconds or seconds to milliseconds. */
function epochMs(value: unknown): number | undefined {
  const numeric = finiteNonNegative(value);
  if (numeric !== undefined) {
    if (numeric >= 1e11) return numeric;
    if (numeric >= 1e8) return numeric * 1000;
    return numeric;
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/** A numeric Retry-After value is seconds; an HTTP-date is an absolute reset time. */
function retryAfterValue(value: unknown, now: number): { delayMs?: number; resetAtMs?: number } {
  const numeric = finiteNonNegative(value);
  if (numeric !== undefined) return { delayMs: Math.round(numeric * 1000) };
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return { resetAtMs: parsed, delayMs: Math.max(0, parsed - now) };
  }
  return {};
}

function durationToMs(text: string): number | undefined {
  let total = 0;
  let matched = false;
  for (const match of text.matchAll(RECOVERY_DURATION_TOKEN)) {
    matched = true;
    const value = Number(match[1]);
    if (!Number.isFinite(value)) continue;
    const unit = (match[2] ?? "").toLowerCase();
    let factor: number;
    if (unit.startsWith("ms") || unit.startsWith("milli")) factor = 1;
    else if (unit.startsWith("d")) factor = 86_400_000;
    else if (unit.startsWith("h")) factor = 3_600_000;
    else if (unit.startsWith("s")) factor = 1_000;
    else factor = 60_000;
    total += value * factor;
  }
  return matched && Number.isFinite(total) ? Math.max(0, Math.round(total)) : undefined;
}

type RecoveryEvidence = {
  text: string;
  status?: number;
  delayMs?: number;
  resetAtMs?: number;
};

function collectRecoveryEvidence(error: unknown, now: number): RecoveryEvidence {
  const parts: string[] = [];
  let status: number | undefined;
  let delayMs: number | undefined;
  let resetAtMs: number | undefined;
  const seen = new WeakSet<object>();

  const setStatus = (value: unknown): void => {
    if (status !== undefined) return;
    if (typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599) {
      status = value;
    } else if (typeof value === "string" && /^\d{3}$/.test(value.trim())) {
      const numeric = Number(value.trim());
      if (numeric >= 100 && numeric <= 599) status = numeric;
    }
  };
  const setDelay = (value: number | undefined): void => {
    if (delayMs === undefined && value !== undefined) delayMs = value;
  };
  const setResetAt = (value: number | undefined): void => {
    if (resetAtMs === undefined && value !== undefined) resetAtMs = value;
  };
  const readHeaders = (headers: unknown): void => {
    if (!headers || typeof headers !== "object") return;
    let get: ((name: string) => unknown) | undefined;
    if (typeof (headers as { get?: unknown }).get === "function") {
      const reader = headers as { get: (name: string) => unknown };
      get = (name) => reader.get(name);
    } else if (headers instanceof Map) {
      get = (name) => headers.get(name);
    } else {
      const record = headers as Record<string, unknown>;
      const keys = Object.keys(record);
      get = (name) => {
        const key = keys.find((candidate) => candidate.toLowerCase() === name);
        return key === undefined ? undefined : record[key];
      };
    }
    const retryAfterMsHeader = get("retry-after-ms");
    const retryAfterMsValue = finiteNonNegative(
      Array.isArray(retryAfterMsHeader) ? retryAfterMsHeader[0] : retryAfterMsHeader,
    );
    if (retryAfterMsValue !== undefined) setDelay(Math.round(retryAfterMsValue));
    const retryAfterHeader = get("retry-after");
    const headerValue = Array.isArray(retryAfterHeader) ? retryAfterHeader[0] : retryAfterHeader;
    const parsed = retryAfterValue(headerValue, now);
    if (parsed.resetAtMs !== undefined) setResetAt(parsed.resetAtMs);
    if (parsed.delayMs !== undefined) setDelay(parsed.delayMs);
  };
  const readTiming = (record: Record<string, unknown>): void => {
    let retryAfterMs: number | undefined;
    for (const key of ["retryAfterMs", "retry_after_ms", "retry-after-ms"] as const) {
      const value = finiteNonNegative(record[key]);
      if (value !== undefined) {
        retryAfterMs = value;
        break;
      }
    }
    if (retryAfterMs === undefined) {
      const key = Object.keys(record).find(
        (candidate) => candidate.toLowerCase() === "retry-after-ms",
      );
      if (key) retryAfterMs = finiteNonNegative(record[key]);
    }
    if (retryAfterMs !== undefined) setDelay(Math.round(retryAfterMs));
    let parsedRetryAfter = false;
    for (const key of ["retryAfter", "retry_after", "retry-after"] as const) {
      if (!(key in record)) continue;
      parsedRetryAfter = true;
      const parsed = retryAfterValue(record[key], now);
      if (parsed.resetAtMs !== undefined) setResetAt(parsed.resetAtMs);
      if (parsed.delayMs !== undefined) setDelay(parsed.delayMs);
    }
    if (!parsedRetryAfter) {
      const key = Object.keys(record).find(
        (candidate) => candidate.toLowerCase() === "retry-after",
      );
      if (key) {
        const parsed = retryAfterValue(record[key], now);
        if (parsed.resetAtMs !== undefined) setResetAt(parsed.resetAtMs);
        if (parsed.delayMs !== undefined) setDelay(parsed.delayMs);
      }
    }
    for (const key of ["resetAt", "resetsAt", "reset_at"] as const) {
      if (!(key in record)) continue;
      setResetAt(epochMs(record[key]));
    }
    if ("headers" in record) readHeaders(record.headers);
  };
  const visit = (value: unknown, depth: number): void => {
    if (depth > 6) return;
    if (typeof value === "string" || typeof value === "number") {
      parts.push(String(value));
      return;
    }
    if (!value || typeof value !== "object") return;
    if (seen.has(value)) return;
    seen.add(value);
    const record = value as Record<string, unknown>;
    for (const key of RECOVERY_STATUS_FIELDS) {
      if (key in record) setStatus(record[key]);
    }
    for (const key of RECOVERY_TEXT_FIELDS) {
      const entry = record[key];
      if (typeof entry === "string" || typeof entry === "number") parts.push(String(entry));
    }
    readTiming(record);
    for (const [key, entry] of Object.entries(record)) {
      if (key === "headers") continue;
      if (typeof entry === "string" || typeof entry === "number") {
        if (!(RECOVERY_TEXT_FIELDS as readonly string[]).includes(key)) parts.push(String(entry));
      } else if (entry && typeof entry === "object") {
        visit(entry, depth + 1);
      }
    }
  };
  visit(error, 0);
  return { text: parts.join(" "), status, delayMs, resetAtMs };
}

function recoveryKind(status: number | undefined, text: string): RecoveryFailureKind {
  if (RECOVERY_FREE_QUOTA.test(text)) return "free-quota";
  if (RECOVERY_BRIDGE_NOT_READY.test(text)) return "bridge-not-ready";
  if (RECOVERY_REGION.test(text)) return "region";
  if (RECOVERY_CONTEXT_OVERFLOW.test(text)) return "context-overflow";
  if (status === 429 || RECOVERY_RATE_LIMIT.test(text)) return "rate-limit";
  if (
    (status !== undefined && RECOVERY_TRANSIENT_STATUSES.has(status)) ||
    RECOVERY_TRANSIENT.test(text)
  ) {
    return "transient";
  }
  if (status === 401 || RECOVERY_AUTH.test(text)) return "auth";
  if (RECOVERY_NETWORK.test(text)) return "network";
  return "unknown";
}

function clockResetAt(text: string, now: number): number | undefined {
  const match = CLOCK_RESET_TEXT.exec(text);
  if (!match) return undefined;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return undefined;
  const date = new Date(now);
  let candidate = Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate(),
    hours,
    minutes,
    0,
    0,
  );
  if (candidate <= now) candidate += 86_400_000;
  return candidate;
}

/**
 * Classify a provider failure for recovery decisions. Reset timing is only reported when the
 * provider supplied a reset time, retry delay, or retry-after hint; it is never invented.
 */
export function classifyRecoveryFailure(error: unknown, nowMs?: number): RecoveryClassification {
  const now = typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : Date.now();
  const evidence = collectRecoveryEvidence(error, now);
  const text = evidence.text;

  let status = evidence.status;
  if (status === undefined) {
    const match = /\b([45]\d{2})\b/.exec(text);
    if (match) status = Number(match[1]);
  }

  let delayMs = evidence.delayMs;
  let resetAtMs = evidence.resetAtMs;

  if (delayMs === undefined) {
    const match = RETRY_AFTER_TEXT.exec(text);
    if (match) {
      delayMs = match[2]
        ? durationToMs(`${match[1]}${match[2]}`)
        : Math.round(Number(match[1]) * 1000);
    }
  }
  if (delayMs === undefined) {
    const match = COUNTDOWN_TEXT.exec(text);
    if (match) {
      delayMs = durationToMs(match[1]);
      if (delayMs !== undefined) resetAtMs = resetAtMs ?? now + delayMs;
    }
  }
  if (delayMs === undefined && resetAtMs === undefined) {
    resetAtMs = clockResetAt(text, now);
  }
  if (resetAtMs === undefined && delayMs !== undefined) resetAtMs = now + delayMs;
  if (delayMs === undefined && resetAtMs !== undefined) delayMs = Math.max(0, resetAtMs - now);

  const kind = recoveryKind(status, text);
  return {
    kind,
    ...(status !== undefined ? { status } : {}),
    ...(delayMs !== undefined ? { retryAfterMs: delayMs } : {}),
    ...(resetAtMs !== undefined ? { resetAtMs } : {}),
    advice: RECOVERY_ADVICE[kind],
  };
}
