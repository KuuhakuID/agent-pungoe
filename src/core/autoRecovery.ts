import {
  classifyError,
  classifyRecoveryFailure,
  type ErrorKind,
  type RecoveryFailureKind,
} from "./errorClassifier";
import { isContextOverflowError } from "./contextFitter";

export type RecoveryAction =
  | "switch-to-bridge"
  | "repair-bridge"
  | "force-recheck-network"
  | "compact-and-retry"
  | "backoff-retry"
  | "rotate-model"
  | "stop";

export type RecoveryPlan = {
  action: RecoveryAction;
  reason: string;
  delayMs?: number;
  allowByok?: boolean;
  failureKind?: RecoveryFailureKind;
  resetAtMs?: number;
};

export type RecoveryBudget = {
  canTake(action: RecoveryAction, nowMs?: number): boolean;
  consume(action: RecoveryAction, nowMs?: number): boolean;
  stepsUsed(): number;
  remaining(): number;
};

export type PlanAutoRecoveryInput = {
  error: unknown;
  providerId: string;
  hasShell: boolean;
  hasHealthyAlternate: boolean;
  hasByok: boolean;
  autoHealErrors: boolean;
  autoSwitchZenToBridge: boolean;
  autoFailoverToByok: boolean;
  budget: RecoveryBudget;
  bridgeAlreadyTried?: boolean;
  egressAlreadyRechecked?: boolean;
  bridgeReady?: boolean;
  failureKind?: RecoveryFailureKind;
  resetAtMs?: number;
  alternateSameProvider?: boolean;
  nowMs?: number;
};

const DEFAULT_MAX_STEPS = 4;
const DEFAULT_BRIDGE_REPAIR_COOLDOWN_MS = 30_000;
const MIN_BACKOFF_MS = 500;
const MAX_BACKOFF_MS = 2_000;
const TRANSIENT_STATUSES = new Set([500, 502, 503, 504]);
const TERMINAL_KINDS: ReadonlySet<ErrorKind> = new Set([
  "region-blocked",
  "client-outdated",
  "auth-required",
]);

const OPENCODE_ZEN_PROVIDER_ID = "opencode-zen";
const OPENCODE_PUNGOE_PROVIDER_ID = "opencode-pungoe";

function finiteNow(nowMs: number | undefined): number {
  return typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : Date.now();
}

function nonNegativeInt(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.floor(value))
    : fallback;
}

/** Bounded recovery budget with a cooldown reserved for repeated bridge repairs. */
export function createRecoveryBudget(
  maxSteps = DEFAULT_MAX_STEPS,
  bridgeRepairCooldownMs = DEFAULT_BRIDGE_REPAIR_COOLDOWN_MS,
): RecoveryBudget {
  const limit = nonNegativeInt(maxSteps, DEFAULT_MAX_STEPS);
  const cooldown = nonNegativeInt(bridgeRepairCooldownMs, DEFAULT_BRIDGE_REPAIR_COOLDOWN_MS);
  let used = 0;
  let lastBridgeRepairAtMs: number | undefined;

  const canTake = (action: RecoveryAction, nowMs = Date.now()): boolean => {
    if (used >= limit) return false;
    if (action !== "repair-bridge" || cooldown <= 0 || lastBridgeRepairAtMs === undefined) {
      return true;
    }
    const now = finiteNow(nowMs);
    return now >= lastBridgeRepairAtMs + cooldown;
  };

  const consume = (action: RecoveryAction, nowMs = Date.now()): boolean => {
    const now = finiteNow(nowMs);
    if (!canTake(action, now)) return false;
    used += 1;
    if (action === "repair-bridge") lastBridgeRepairAtMs = now;
    return true;
  };

  return {
    canTake,
    consume,
    stepsUsed: () => used,
    remaining: () => Math.max(0, limit - used),
  };
}

const STATUS_FIELDS = ["status", "statusCode", "status_code", "httpStatus", "code"] as const;
const NESTED_ERROR_FIELDS = ["error", "cause", "response", "data", "detail", "body"] as const;
const TEXT_ERROR_FIELDS = [
  "name",
  "message",
  "code",
  "type",
  "status",
  "statusCode",
  "status_code",
  "httpStatus",
  "error",
  "cause",
  "response",
  "data",
  "detail",
  "body",
] as const;

function errorText(error: unknown): string {
  const parts: string[] = [];
  const seen = new WeakSet<object>();
  const visit = (value: unknown, depth: number): void => {
    if (depth > 5) return;
    if (typeof value === "string" || typeof value === "number") {
      parts.push(String(value));
      return;
    }
    if (value instanceof Error) {
      if (value.name) parts.push(value.name);
      if (value.message) parts.push(value.message);
      const record = value as unknown as Record<string, unknown>;
      for (const key of [...STATUS_FIELDS, ...NESTED_ERROR_FIELDS]) {
        if (key in record) visit(record[key], depth + 1);
      }
      return;
    }
    if (!value || typeof value !== "object") return;
    if (seen.has(value)) return;
    seen.add(value);
    const record = value as Record<string, unknown>;
    for (const key of TEXT_ERROR_FIELDS) {
      if (key in record) visit(record[key], depth + 1);
    }
    for (const key of Object.keys(record)) {
      if ((TEXT_ERROR_FIELDS as readonly string[]).includes(key)) continue;
      const entry = record[key];
      if (entry && typeof entry === "object") visit(entry, depth + 1);
    }
  };
  visit(error, 0);
  return parts.join(" ");
}

function statusCodes(error: unknown): number[] {
  const codes: number[] = [];
  const seen = new WeakSet<object>();
  const visit = (value: unknown, depth: number): void => {
    if (depth > 5 || !value) return;
    if (value instanceof Error) {
      const record = value as unknown as Record<string, unknown>;
      for (const key of [...STATUS_FIELDS, ...NESTED_ERROR_FIELDS]) {
        if (key in record) visit(record[key], depth + 1);
      }
      return;
    }
    if (typeof value !== "object") return;
    if (seen.has(value)) return;
    seen.add(value);
    const record = value as Record<string, unknown>;
    for (const key of STATUS_FIELDS) {
      const raw = record[key];
      const numeric =
        typeof raw === "number"
          ? raw
          : typeof raw === "string" && /^\d{3}$/.test(raw.trim())
            ? Number(raw.trim())
            : Number.NaN;
      if (Number.isInteger(numeric) && numeric >= 100 && numeric <= 599) codes.push(numeric);
    }
    for (const key of NESTED_ERROR_FIELDS) {
      if (key in record) visit(record[key], depth + 1);
    }
  };
  visit(error, 0);
  return codes;
}

function isTransientServerError(error: unknown, text: string): boolean {
  if (statusCodes(error).some((code) => TRANSIENT_STATUSES.has(code))) return true;
  return /\b(?:500|502|503|504)\b/.test(text);
}

function hasCaptivePortal(error: unknown, text: string): boolean {
  return /captive\s+portal/i.test(text) || /captive\s+portal/i.test(errorText(error));
}

function boundedJitterMs(): number {
  const span = MAX_BACKOFF_MS - MIN_BACKOFF_MS;
  const random = Math.random();
  const value = MIN_BACKOFF_MS + (Number.isFinite(random) ? random : 0.5) * span;
  return Math.min(MAX_BACKOFF_MS, Math.max(MIN_BACKOFF_MS, Math.round(value)));
}

function stopPlan(reason: string): RecoveryPlan {
  return { action: "stop", reason };
}

function terminalReason(kind: ErrorKind): string | undefined {
  switch (kind) {
    case "region-blocked":
      return "This provider or model is blocked in your region; manual action is required.";
    case "client-outdated":
      return "The client is outdated; update it before retrying.";
    case "auth-required":
      return "Remote authentication is required; add or refresh credentials before retrying.";
    default:
      return undefined;
  }
}

function nonRecoverableReason(kind: ErrorKind): string {
  switch (kind) {
    case "syntax":
      return "Syntax error requires a code fix; not auto-recoverable.";
    case "missing-dep":
      return "Missing dependency requires installation; not auto-recoverable.";
    case "permission":
      return "Permission error requires manual approval or filesystem changes.";
    case "toybox":
      return "Device command flags need correction; not auto-recoverable.";
    case "shape-rejected":
      return "Endpoint rejected the request shape and no bridge switch applies.";
    case "network-offline":
      return "Network is offline and no eligible bridge recovery applies.";
    case "rate-limit":
      return "Provider is rate-limited and no alternate route is available.";
    default:
      return "No safe auto-recovery applies to this error.";
  }
}

export function planAutoRecovery(input: PlanAutoRecoveryInput): RecoveryPlan {
  const recovery = classifyRecoveryFailure(input.error, input.nowMs);
  const failureKind: RecoveryFailureKind = input.failureKind ?? recovery.kind;
  const resetAtMs = input.resetAtMs ?? recovery.resetAtMs;
  const withMeta = (plan: RecoveryPlan): RecoveryPlan => {
    const result: RecoveryPlan = { ...plan, failureKind };
    if (resetAtMs !== undefined) result.resetAtMs = resetAtMs;
    return result;
  };
  const stop = (reason: string): RecoveryPlan => withMeta(stopPlan(reason));

  if (!input.autoHealErrors) return stop("Auto-heal is disabled in settings.");

  const classified = classifyError(input.error);
  const kind = classified.kind;
  const text = errorText(input.error);

  if (TERMINAL_KINDS.has(kind)) {
    return stop(terminalReason(kind) ?? classified.advice);
  }
  if (hasCaptivePortal(input.error, text)) {
    return stop("Captive portal detected; sign in to the network before retrying.");
  }
  if (input.budget.remaining() <= 0) {
    return stop("Auto-recovery budget exhausted; stopping to avoid a retry loop.");
  }

  const now = finiteNow(input.nowMs);
  const bridgeAlreadyTried = input.bridgeAlreadyTried === true;
  const egressAlreadyRechecked = input.egressAlreadyRechecked === true;
  const bridgeReady = input.bridgeReady !== false;
  const freeQuota = failureKind === "free-quota";
  const alternateAvailable = input.hasHealthyAlternate && input.alternateSameProvider !== true;
  let plan: RecoveryPlan | undefined;

  if (
    input.providerId === OPENCODE_ZEN_PROVIDER_ID &&
    (kind === "shape-rejected" || kind === "rate-limit" || freeQuota) &&
    input.hasShell &&
    input.autoSwitchZenToBridge &&
    !bridgeAlreadyTried &&
    bridgeReady
  ) {
    plan = {
      action: "switch-to-bridge",
      reason: freeQuota
        ? "OpenCode Zen free quota is exhausted; switching to OpenCode Bridge."
        : kind === "shape-rejected"
          ? "OpenCode Zen rejected the request shape; switching to OpenCode Bridge."
          : "OpenCode Zen rate-limited the request; switching to OpenCode Bridge.",
    };
  } else if (freeQuota) {
    // A same-provider sibling shares the free quota and cannot recover it.
    if (alternateAvailable) {
      plan = {
        action: "rotate-model",
        reason: "Provider free quota is exhausted; rotating to a healthy alternate route.",
      };
    } else if (input.autoFailoverToByok && input.hasByok) {
      plan = {
        action: "rotate-model",
        reason: "Provider free quota is exhausted; rotating to a BYOK route.",
        allowByok: true,
      };
    } else {
      return stop(
        input.hasHealthyAlternate && input.alternateSameProvider === true
          ? "Provider free quota is exhausted and the only healthy alternate is a same-provider sibling; no eligible alternate route is available."
          : "Provider free quota is exhausted and no eligible alternate route is available.",
      );
    }
  } else if (
    input.providerId === OPENCODE_PUNGOE_PROVIDER_ID &&
    kind === "network-offline" &&
    input.hasShell &&
    !bridgeAlreadyTried
  ) {
    plan = {
      action: "repair-bridge",
      reason: "OpenCode Bridge cannot reach the network; repairing the bridge.",
    };
  } else if (kind === "context-overflow" || isContextOverflowError(input.error)) {
    plan = {
      action: "compact-and-retry",
      reason: "Conversation exceeded the context window; compacting before retry.",
    };
  } else if (
    input.providerId === OPENCODE_PUNGOE_PROVIDER_ID &&
    kind === "rate-limit" &&
    !egressAlreadyRechecked
  ) {
    plan = {
      action: "force-recheck-network",
      reason: "OpenCode Bridge is rate-limited; forcing a network egress re-check.",
    };
  } else if (kind === "rate-limit" && input.hasHealthyAlternate) {
    plan = {
      action: "rotate-model",
      reason: "Provider rate-limited the request; rotating to a healthy alternate model.",
    };
  } else if (kind === "rate-limit" && input.autoFailoverToByok && input.hasByok) {
    plan = {
      action: "rotate-model",
      reason: "Provider rate-limited the request; rotating to a BYOK route.",
      allowByok: true,
    };
  } else if (
    kind === "timeout" ||
    failureKind === "transient" ||
    isTransientServerError(input.error, text)
  ) {
    plan = {
      action: "backoff-retry",
      reason: "Transient timeout or server error; backing off before retrying.",
      delayMs: boundedJitterMs(),
    };
  }

  if (!plan) {
    if (
      input.providerId === OPENCODE_PUNGOE_PROVIDER_ID &&
      kind === "network-offline" &&
      bridgeAlreadyTried
    ) {
      return stop("Bridge repair was already attempted; stopping to avoid a loop.");
    }
    if (
      kind === "network-offline" &&
      input.providerId === OPENCODE_PUNGOE_PROVIDER_ID &&
      !input.hasShell
    ) {
      return stop("No shell is available to repair OpenCode Bridge.");
    }
    if (kind === "rate-limit" && input.autoFailoverToByok && !input.hasByok) {
      return stop("Provider is rate-limited and no BYOK route is configured.");
    }
    return stop(nonRecoverableReason(kind));
  }

  if (!input.budget.canTake(plan.action, now)) {
    return stop(
      plan.action === "repair-bridge"
        ? "Bridge repair is cooling down or the recovery budget is exhausted."
        : "Auto-recovery budget exhausted; stopping to avoid a retry loop.",
    );
  }
  if (!input.budget.consume(plan.action, now)) {
    return stop("Auto-recovery budget could not be consumed; stopping.");
  }
  return withMeta(plan);
}

const ACTION_SUMMARIES: Record<RecoveryAction, string> = {
  "switch-to-bridge": "Switching to OpenCode Bridge",
  "repair-bridge": "Repairing OpenCode Bridge",
  "force-recheck-network": "Force re-checking network egress",
  "compact-and-retry": "Compacting context and retrying",
  "backoff-retry": "Backing off before retry",
  "rotate-model": "Rotating to an alternate model",
  stop: "Stopped auto-recovery",
};

export function formatRecoverySummary(action: RecoveryAction, detail?: string): string {
  const label = ACTION_SUMMARIES[action] ?? ACTION_SUMMARIES.stop;
  const cleanDetail =
    typeof detail === "string" ? redactSensitiveText(detail).replace(/\s+/g, " ").trim() : "";
  return cleanDetail ? `${label} (${action}): ${cleanDetail}` : `${label} (${action})`;
}

export type AutoRecoveryLogEntry = Readonly<{
  timestamp: number;
  action: RecoveryAction;
  reason: string;
  providerId?: string;
  detail?: string;
  delayMs?: number;
  allowByok?: boolean;
  [key: string]: unknown;
}>;

export type RecoveryLogEntry = AutoRecoveryLogEntry;

export type AutoRecoveryLogInput = Readonly<{
  action?: RecoveryAction | string;
  reason?: string;
  detail?: string;
  providerId?: string;
  timestamp?: number | string | Date;
  [key: string]: unknown;
}>;

export const AUTO_RECOVERY_LOG_LIMIT = 25;

const VALID_ACTIONS: ReadonlySet<string> = new Set<RecoveryAction>([
  "switch-to-bridge",
  "repair-bridge",
  "force-recheck-network",
  "compact-and-retry",
  "backoff-retry",
  "rotate-model",
  "stop",
]);

function redactSensitiveText(value: string): string {
  let text = value;
  text = text.replace(
    /-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?)-----[\s\S]*?-----END \1-----/g,
    "[redacted]",
  );
  text = text.replace(/\bhttps?:\/\/[^/\s@]+@/gi, (match) =>
    match.replace(/\/\/[^@]*@/, "//[redacted]@"),
  );
  text = text.replace(/\beyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, "[redacted]");
  text = text.replace(/(authorization\s*[:=]\s*)(?:basic|bearer)?\s*[^\s,;"']+/gi, "$1[redacted]");
  text = text.replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi, "$1 [redacted]");
  text = text.replace(
    /\b(sk-[A-Za-z0-9_-]{6,}|or-[A-Za-z0-9_-]{12,}|gsk_[A-Za-z0-9_-]{12,}|xai-[A-Za-z0-9_-]{12,}|AIza[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]+|acode[_-](?:sk[_-]|(?:api[-_])?key[-_])?[A-Za-z0-9_-]{16,})\b/g,
    "[redacted]",
  );
  text = text.replace(
    /((?:pungoe_bridge\.token|x-pungoe-bridge-token|(?:[\w-]+[-_])?(?:token|password|passwd|secret|api[_-]?key|authorization|credential))["']?\s*[:=]\s*["']?)([^"'\s,;}]+)/gi,
    "$1[redacted]",
  );
  text = text.replace(
    /(?<![\da-f:])(?:[0-9a-f]{1,4}:){1,7}:(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4})*)?(?![\da-f:])/gi,
    "[redacted-ip]",
  );
  text = text.replace(
    /(?<![\da-f:])::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4})*)?(?![\da-f:])/gi,
    "[redacted-ip]",
  );
  text = text.replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "[redacted-ip]");
  text = text.replace(/\b(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{0,4}\b/gi, "[redacted-ip]");
  text = text.replace(
    /\b(?:[0-9a-f]{1,4}:)+:(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4})*)?\b/gi,
    "[redacted-ip]",
  );
  text = text.replace(/\b::(?:[0-9a-f]{1,4}:?){0,7}[0-9a-f]{0,4}\b/gi, "[redacted-ip]");
  return text;
}

function sanitizeValue(value: unknown, seen: WeakSet<object>): unknown {
  if (typeof value === "string") return redactSensitiveText(value);
  if (typeof value === "number") return value;
  if (typeof value === "boolean" || value === null || value === undefined) return value;
  if (value instanceof Error) return redactSensitiveText(`${value.name}: ${value.message}`);
  if (value instanceof Date) return value.toISOString();
  if (typeof value !== "object") return redactSensitiveText(String(value));
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  if (Array.isArray(value)) {
    const out = value.map((item) => sanitizeValue(item, seen));
    seen.delete(value);
    return out;
  }
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    out[key] = sanitizeValue(entry, seen);
  }
  seen.delete(value);
  return out;
}

function timestampFrom(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) ? time : undefined;
  }
  if (typeof value === "string" && value.trim() !== "") {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric;
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

const TIMESTAMP_FIELDS = ["timestamp", "atMs", "at", "ts", "time", "recordedAt", "nowMs"] as const;

const logEntries: AutoRecoveryLogEntry[] = [];

/** Record a privacy-safe in-memory entry, dropping the oldest entry past the 25-entry cap. */
export function recordAutoRecovery(
  entry: AutoRecoveryLogInput | string,
  nowMs?: number,
): AutoRecoveryLogEntry {
  const raw: Record<string, unknown> =
    typeof entry === "string"
      ? { action: "stop", reason: entry }
      : entry && typeof entry === "object" && !Array.isArray(entry)
        ? (entry as Record<string, unknown>)
        : { action: "stop", reason: String(entry ?? "") };
  const sanitized = sanitizeValue(raw, new WeakSet<object>()) as Record<string, unknown>;

  let timestamp: number | undefined;
  for (const key of TIMESTAMP_FIELDS) {
    const candidate = timestampFrom(raw[key]);
    if (candidate !== undefined) {
      timestamp = candidate;
      break;
    }
  }
  if (timestamp === undefined) timestamp = finiteNow(nowMs);

  const actionValue = sanitized.action;
  const action: RecoveryAction =
    typeof actionValue === "string" && VALID_ACTIONS.has(actionValue)
      ? (actionValue as RecoveryAction)
      : "stop";
  const reason =
    typeof sanitized.reason === "string"
      ? sanitized.reason
      : typeof sanitized.detail === "string"
        ? sanitized.detail
        : "";

  const record: Record<string, unknown> = {
    ...sanitized,
    timestamp,
    action,
    reason,
  };
  const normalized = record as unknown as AutoRecoveryLogEntry;
  if (logEntries.length >= AUTO_RECOVERY_LOG_LIMIT) logEntries.shift();
  logEntries.push(normalized);
  return normalized;
}

export function getAutoRecoveryLog(): AutoRecoveryLogEntry[] {
  return logEntries.slice();
}

export function clearAutoRecoveryLog(): void {
  logEntries.length = 0;
}
