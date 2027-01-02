import type { LiveState } from "@earendil-works/pi-durable";
import type { RunFailureAction, RunFailureNotice } from "../core/types";
import {
  classifyError,
  classifyRecoveryFailure,
  type RecoveryFailureKind,
} from "../core/errorClassifier";

/** Why a prompt went unanswered, for the user: Pi's detail when it has one. */
export function describeUnanswered(reason: string, detail: unknown): string {
  // Pi's detail is the round count, such as "10 turns".
  if (reason === "turn_limit")
    return `Stopped after ${typeof detail === "string" ? detail.replace(/\bturns?\b/, (word) => (word === "turn" ? "tool round" : "tool rounds")) : "the tool round limit"}. Retry to continue, or raise the limit in Pi settings.`;
  const message =
    typeof detail === "string"
      ? detail
      : detail && typeof detail === "object" && "message" in detail
        ? String((detail as { message: unknown }).message)
        : undefined;
  return message || (UNANSWERED[reason] ?? `The prompt was not answered (${reason}).`);
}

const TITLES: Record<string, string> = {
  turn_limit: "Tool round limit reached",
  interrupted: "Run interrupted",
  restart_limit: "Run interrupted",
  no_model: "No model",
};

const UNANSWERED: Record<string, string> = {
  model_error: "The model request failed.",
  no_model: "No model is available for this chat.",
  interrupted: "The app stopped while the model was answering.",
  restart_limit: "The run was cut off too many times in a row.",
  turn_limit: "The run reached its tool round limit.",
  faulted: "The run failed.",
  orphaned: "The run could not continue.",
};

/** Failures a continue can fix; aborts, resets, and empty runs are the user's own doing. */
const RETRYABLE = new Set([
  "model_error",
  "no_model",
  "interrupted",
  "restart_limit",
  "turn_limit",
  "faulted",
]);
// A 403 alone can mean a plan, region, or policy restriction; require auth context.
const SIGN_IN_ERROR =
  /oauth|refresh token|sign[ -]?in|log[ -]?in|unauthori[sz]ed|\b401\b|invalid (api )?key|authentication failed/i;
const RATE_LIMIT_ERROR = /\b429\b|rate[ -]?limit|too many requests/i;

const OPENCODE_ZEN_PROVIDER_ID = "opencode-zen";
const OPENCODE_PUNGOE_PROVIDER_ID = "opencode-pungoe";

type FailureNoticeContext = {
  providerId?: string;
  modelId?: string;
  bridgeReason?: string;
  hasSideEffects?: boolean;
};

function failureActions(
  kind: RecoveryFailureKind,
  context: FailureNoticeContext,
): RunFailureAction[] {
  const actions: RunFailureAction[] = [];
  const add = (action: RunFailureAction): void => {
    if (!actions.includes(action)) actions.push(action);
  };
  const hasSideEffects = context.hasSideEffects === true;
  // Never offer an automatic retry after a run that already changed something; resume instead.
  const retryAction: RunFailureAction = hasSideEffects ? "resume" : "wait-retry";
  const isZenDirect = context.providerId === OPENCODE_ZEN_PROVIDER_ID;
  const isBridgeProvider = context.providerId === OPENCODE_PUNGOE_PROVIDER_ID;
  const bridgeNotReady = kind === "bridge-not-ready";

  switch (kind) {
    case "free-quota":
    case "rate-limit":
      if (!hasSideEffects) add("try-another-route");
      if (isZenDirect || bridgeNotReady) add("setup-bridge");
      add(retryAction);
      // The bridge reset button is only meaningful when the bridge itself is the route.
      if (isBridgeProvider) add("reset-bridge");
      break;
    case "bridge-not-ready":
      add("setup-bridge");
      if (!hasSideEffects) add("try-another-route");
      add(retryAction);
      if (isBridgeProvider) add("reset-bridge");
      break;
    case "context-overflow":
      add(hasSideEffects ? "resume" : "compact-retry");
      if (!hasSideEffects) add("try-another-route");
      break;
    case "auth":
    case "region":
      if (hasSideEffects) add("resume");
      else add("try-another-route");
      break;
    default:
      if (!hasSideEffects) add("try-another-route");
      add(retryAction);
      break;
  }
  return actions;
}

export function failureNotice(
  failure: LiveState["runFailure"],
  error: string | undefined,
  context?: FailureNoticeContext,
): RunFailureNotice | undefined {
  if (!failure || failure.reason === "aborted") return undefined;
  // A turn limit is not an error; describe it rather than echo Pi's bare round count.
  const message =
    failure.reason === "turn_limit"
      ? describeUnanswered(failure.reason, failure.detail)
      : (error ?? describeUnanswered(failure.reason, failure.detail));
  const { kind, advice } = classifyError(message);
  const notice: RunFailureNotice = {
    title: TITLES[failure.reason] ?? "Request failed",
    message:
      failure.reason !== "turn_limit" && kind !== "unknown" ? `${message}\n${advice}` : message,
    retryable: RETRYABLE.has(failure.reason),
    signIn:
      failure.reason === "model_error" &&
      SIGN_IN_ERROR.test(message) &&
      !RATE_LIMIT_ERROR.test(message),
  };
  // Keep the legacy two-argument shape for existing callers; route-aware callers get the contract.
  if (!context) return notice;

  const recovery = classifyRecoveryFailure({ message, detail: failure.detail });
  notice.failureKind = recovery.kind;
  notice.actions = failureActions(recovery.kind, context);
  if (context.providerId !== undefined) notice.providerId = context.providerId;
  if (context.modelId !== undefined) notice.modelId = context.modelId;
  if (context.bridgeReason !== undefined) notice.bridgeReason = context.bridgeReason;
  if (recovery.resetAtMs !== undefined) notice.resetAtMs = recovery.resetAtMs;
  if (recovery.retryAfterMs !== undefined) notice.retryAfterMs = recovery.retryAfterMs;
  return notice;
}
