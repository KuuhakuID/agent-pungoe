import type { LiveState } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import { classifyRecoveryFailure, formatUtcResetCountdown } from "../src/core/errorClassifier";
import {
  createRecoveryBudget,
  planAutoRecovery,
  type PlanAutoRecoveryInput,
} from "../src/core/autoRecovery";
import { failureNotice } from "../src/session/runFailure";

const NOW = Date.UTC(2026, 0, 15, 12, 0, 0);
const DURATION_21H_33M_MS = (21 * 60 + 33) * 60_000;

function failure(reason: string, detail?: unknown) {
  return { taskId: 1, inputs: [], reason, detail } as unknown as LiveState["runFailure"];
}

function recoveryInput(overrides: Partial<PlanAutoRecoveryInput> = {}): PlanAutoRecoveryInput {
  return {
    error: { status: 429, message: "FreeUsageLimitError: free usage limit" },
    providerId: "opencode-zen",
    hasShell: true,
    hasHealthyAlternate: false,
    hasByok: false,
    autoHealErrors: true,
    autoSwitchZenToBridge: true,
    autoFailoverToByok: false,
    budget: createRecoveryBudget(100, 30_000),
    ...overrides,
  };
}

describe("classifyRecoveryFailure kinds", () => {
  it("classifies free-quota before rate-limit, including wrapped 429s", () => {
    for (const error of [
      "FreeUsageLimitError",
      { status: 429, message: "FreeUsageLimitError: free usage limit reached" },
      { status: 429, message: "provider.free-limit" },
      "daily free limit reached",
      "free quota exceeded",
      "kuota gratis habis",
      "limit harian tercapai",
      { error: { data: { message: "FreeUsageLimitError", retryAfterMs: 5000 } } },
    ]) {
      expect(classifyRecoveryFailure(error).kind).toBe("free-quota");
    }
  });

  it("separates plain rate limits and transient 429/5xx failures", () => {
    expect(classifyRecoveryFailure({ status: 429, message: "Too Many Requests" })).toMatchObject({
      kind: "rate-limit",
      status: 429,
    });
    expect(classifyRecoveryFailure("HTTP 429: slow down")).toMatchObject({
      kind: "rate-limit",
      status: 429,
    });
    expect(classifyRecoveryFailure({ status: 503, message: "Service Unavailable" })).toMatchObject({
      kind: "transient",
      status: 503,
    });
    expect(classifyRecoveryFailure("request timed out")).toMatchObject({ kind: "transient" });
    expect(classifyRecoveryFailure("socket hang up")).toMatchObject({ kind: "transient" });
    expect(
      classifyRecoveryFailure("The model provider did not return a valid completion"),
    ).toMatchObject({ kind: "transient" });
    expect(classifyRecoveryFailure("Step interrupted")).toMatchObject({ kind: "transient" });
    expect(classifyRecoveryFailure("Connection lost while reading the response")).toMatchObject({
      kind: "transient",
    });
    expect(classifyRecoveryFailure("Provider returned empty completion")).toMatchObject({
      kind: "transient",
    });
    expect(
      planAutoRecovery(
        recoveryInput({
          error: "The model provider did not return a valid completion",
          providerId: "adaption-labs",
        }),
      ),
    ).toMatchObject({ action: "backoff-retry", failureKind: "transient" });
    expect(classifyRecoveryFailure("quota exceeded for this model")).toMatchObject({
      kind: "rate-limit",
    });
  });

  it("classifies auth, region, context-overflow, network, and bridge failures", () => {
    expect(classifyRecoveryFailure({ status: 401, message: "Unauthorized" })).toMatchObject({
      kind: "auth",
      status: 401,
    });
    expect(classifyRecoveryFailure("invalid api key")).toMatchObject({ kind: "auth" });
    expect(classifyRecoveryFailure("This model is not available in your country")).toMatchObject({
      kind: "region",
    });
    expect(classifyRecoveryFailure("maximum context length exceeded")).toMatchObject({
      kind: "context-overflow",
    });
    expect(classifyRecoveryFailure("input is too long for this model")).toMatchObject({
      kind: "context-overflow",
    });
    expect(
      classifyRecoveryFailure("fetch failed: getaddrinfo ENOTFOUND api.example.test"),
    ).toMatchObject({
      kind: "network",
    });
    expect(
      classifyRecoveryFailure("OpenCode Bridge requires a running bridge on port 8781"),
    ).toMatchObject({ kind: "bridge-not-ready" });
    expect(classifyRecoveryFailure("Bridge did not respond")).toMatchObject({
      kind: "bridge-not-ready",
    });
    expect(classifyRecoveryFailure("something totally unexpected")).toMatchObject({
      kind: "unknown",
    });
  });

  it("reads numeric and three-digit string status fields", () => {
    expect(classifyRecoveryFailure({ statusCode: "429", message: "slow down" }).status).toBe(429);
    expect(classifyRecoveryFailure({ code: 401, message: "nope" }).status).toBe(401);
    expect(
      classifyRecoveryFailure({ response: { status: 503, statusText: "Service Unavailable" } })
        .status,
    ).toBe(503);
  });
});

describe("classifyRecoveryFailure reset timing", () => {
  it("parses resets-in durations without inventing the next clock reset", () => {
    const result = classifyRecoveryFailure("Rate limited. Resets in 21h 33m (12:00 UTC)", NOW);
    expect(result.kind).toBe("rate-limit");
    expect(result.resetAtMs).toBe(NOW + DURATION_21H_33M_MS);
    expect(result.resetAtMs).not.toBe(Date.UTC(2026, 0, 16, 12, 0, 0));
    expect(result.retryAfterMs).toBe(DURATION_21H_33M_MS);
    expect(formatUtcResetCountdown(NOW, result.retryAfterMs)).toBe("Resets in 21h 33m (09:33 UTC)");
  });

  it("parses retry-after text and duration fields", () => {
    expect(classifyRecoveryFailure("retry after 30s", NOW)).toMatchObject({
      retryAfterMs: 30_000,
      resetAtMs: NOW + 30_000,
    });
    expect(classifyRecoveryFailure("retry-after: 120", NOW)).toMatchObject({
      retryAfterMs: 120_000,
      resetAtMs: NOW + 120_000,
    });
    expect(classifyRecoveryFailure({ retryAfter: 30 }, NOW).retryAfterMs).toBe(30_000);
    expect(classifyRecoveryFailure({ retry_after: 45 }, NOW).retryAfterMs).toBe(45_000);
    expect(classifyRecoveryFailure({ retryAfterMs: 2_500 }, NOW).retryAfterMs).toBe(2_500);
    expect(classifyRecoveryFailure({ "retry-after": 10 }, NOW).retryAfterMs).toBe(10_000);
    expect(classifyRecoveryFailure({ "Retry-After": "20" }, NOW).retryAfterMs).toBe(20_000);
  });

  it("parses resetAt fields as ISO, epoch milliseconds, and epoch seconds", () => {
    const iso = "2026-01-15T15:00:00.000Z";
    expect(classifyRecoveryFailure({ resetAt: iso }, NOW).resetAtMs).toBe(Date.parse(iso));
    expect(classifyRecoveryFailure({ resetsAt: NOW + 600_000 }, NOW).resetAtMs).toBe(NOW + 600_000);
    expect(classifyRecoveryFailure({ reset_at: Math.floor(NOW / 1000) + 600 }, NOW).resetAtMs).toBe(
      NOW + 600_000,
    );
    expect(classifyRecoveryFailure({ error: { resetAt: iso } }, NOW).resetAtMs).toBe(
      Date.parse(iso),
    );
  });

  it("parses Retry-After headers from plain objects, nested responses, and get-style headers", () => {
    expect(classifyRecoveryFailure({ headers: { "retry-after": "120" } }, NOW).retryAfterMs).toBe(
      120_000,
    );
    expect(
      classifyRecoveryFailure({ response: { headers: { "Retry-After": "90" } } }, NOW).retryAfterMs,
    ).toBe(90_000);
    expect(
      classifyRecoveryFailure(
        {
          headers: {
            get: (name: string) => (name.toLowerCase() === "retry-after" ? "45" : null),
          },
        },
        NOW,
      ).retryAfterMs,
    ).toBe(45_000);
    expect(
      classifyRecoveryFailure(
        {
          headers: {
            get: (name: string) => (name.toLowerCase() === "retry-after-ms" ? "1500" : null),
          },
        },
        NOW,
      ).retryAfterMs,
    ).toBe(1_500);
  });

  it("reports no reset or retry timing when the provider supplied none", () => {
    for (const error of [
      "Rate limited. Try again later.",
      { status: 429, message: "Too Many Requests" },
      { status: 503, message: "Service Unavailable" },
      new Error("something totally unexpected"),
    ]) {
      const result = classifyRecoveryFailure(error, NOW);
      expect(result.resetAtMs).toBeUndefined();
      expect(result.retryAfterMs).toBeUndefined();
    }
  });
});

describe("failureNotice structured actions", () => {
  it("preserves HTTP status and Retry-After from structured failure detail", () => {
    const notice = failureNotice(
      failure("model_error", { status: 429, headers: { "retry-after": "42" }, message: "Busy" }),
      "Provider request failed",
      { providerId: "official" },
    );
    expect(notice).toMatchObject({
      message: "Provider request failed",
      failureKind: "rate-limit",
      retryAfterMs: 42_000,
    });
  });

  it("combines textual failure detail with the display message for recovery", () => {
    const notice = failureNotice(failure("model_error", "429 Busy"), "Retry after 15s", {
      providerId: "official",
    });
    expect(notice).toMatchObject({ failureKind: "rate-limit", retryAfterMs: 15_000 });
  });

  it("offers bridge setup but never reset-bridge for Zen direct failures", () => {
    for (const error of [
      { status: 429, message: "FreeUsageLimitError: free usage limit" },
      { status: 429, message: "Too Many Requests" },
      "OpenCode Bridge requires a running bridge on port 8781",
      "fetch failed: getaddrinfo ENOTFOUND api.example.test",
      { status: 503, message: "Service Unavailable" },
    ]) {
      const notice = failureNotice(
        failure("model_error"),
        typeof error === "string" ? error : error.message,
        {
          providerId: "opencode-zen",
          modelId: "zen-free",
        },
      );
      expect(notice).toBeDefined();
      expect(notice?.providerId).toBe("opencode-zen");
      expect(notice?.modelId).toBe("zen-free");
      expect(notice?.actions).toBeDefined();
      expect(notice?.actions).not.toContain("reset-bridge");
      expect(notice?.actions?.some((action) => action.startsWith("reset"))).toBe(false);
    }
  });

  it("classifies Zen free-quota and rate-limit actions with setup-bridge", () => {
    const freeQuota = failureNotice(
      failure("model_error"),
      "FreeUsageLimitError: free usage limit",
      { providerId: "opencode-zen" },
    );
    expect(freeQuota).toMatchObject({
      failureKind: "free-quota",
      actions: ["try-another-route", "setup-bridge", "wait-retry"],
    });

    const rateLimited = failureNotice(failure("model_error"), "429 Too Many Requests", {
      providerId: "opencode-zen",
    });
    expect(rateLimited).toMatchObject({
      failureKind: "rate-limit",
      actions: ["try-another-route", "setup-bridge", "wait-retry"],
    });
    expect(rateLimited?.retryAfterMs).toBeUndefined();
    expect(rateLimited?.resetAtMs).toBeUndefined();
  });

  it("may offer reset-bridge when the bridge is the active provider", () => {
    const rateLimited = failureNotice(failure("model_error"), "429 Too Many Requests", {
      providerId: "opencode-pungoe",
    });
    expect(rateLimited?.actions).toContain("reset-bridge");
    expect(rateLimited?.actions).toContain("try-another-route");
    expect(rateLimited?.actions).toContain("wait-retry");

    const freeQuota = failureNotice(
      failure("model_error"),
      "FreeUsageLimitError: free usage limit",
      { providerId: "opencode-pungoe" },
    );
    expect(freeQuota?.actions).toContain("reset-bridge");

    const bridgeNotReady = failureNotice(
      failure("model_error"),
      "OpenCode Bridge requires a running bridge on port 8781",
      { providerId: "opencode-pungoe" },
    );
    expect(bridgeNotReady?.failureKind).toBe("bridge-not-ready");
    expect(bridgeNotReady?.actions).toEqual(
      expect.arrayContaining(["setup-bridge", "try-another-route", "wait-retry", "reset-bridge"]),
    );
  });

  it("never offers reset-bridge for non-bridge providers or auth failures", () => {
    const rateLimited = failureNotice(failure("model_error"), "429 Too Many Requests", {
      providerId: "official",
    });
    expect(rateLimited?.actions).toEqual(["try-another-route", "wait-retry"]);

    const auth = failureNotice(failure("model_error"), "401 Unauthorized: invalid API key", {
      providerId: "opencode-pungoe",
    });
    expect(auth?.failureKind).toBe("auth");
    expect(auth?.signIn).toBe(true);
    expect(auth?.actions).not.toContain("reset-bridge");
  });

  it("offers setup-bridge, another route, and retry for bridge-not-ready on Zen direct", () => {
    const notice = failureNotice(
      failure("model_error"),
      "OpenCode Bridge requires a running bridge on port 8781",
      { providerId: "opencode-zen" },
    );
    expect(notice).toMatchObject({
      failureKind: "bridge-not-ready",
      actions: ["setup-bridge", "try-another-route", "wait-retry"],
    });
  });

  it("offers compact-retry for context overflow and resume when the run has side effects", () => {
    const overflow = failureNotice(failure("model_error"), "maximum context length exceeded", {
      providerId: "official",
    });
    expect(overflow?.failureKind).toBe("context-overflow");
    expect(overflow?.actions).toContain("compact-retry");
    expect(overflow?.actions).toContain("try-another-route");
    expect(overflow?.actions).not.toContain("wait-retry");

    const overflowWithSideEffects = failureNotice(
      failure("model_error"),
      "maximum context length exceeded",
      { providerId: "official", hasSideEffects: true },
    );
    expect(overflowWithSideEffects?.actions).toContain("resume");
    expect(overflowWithSideEffects?.actions).not.toContain("compact-retry");
    expect(overflowWithSideEffects?.actions).not.toContain("wait-retry");

    const rateLimitedWithSideEffects = failureNotice(
      failure("model_error"),
      "429 Too Many Requests",
      { providerId: "opencode-pungoe", hasSideEffects: true },
    );
    expect(rateLimitedWithSideEffects?.actions).toContain("resume");
    expect(rateLimitedWithSideEffects?.actions).not.toContain("wait-retry");
    expect(rateLimitedWithSideEffects?.actions).toContain("reset-bridge");
  });

  it.each([
    ["503 Service Unavailable", "transient"],
    ["fetch failed: getaddrinfo ENOTFOUND api.example.test", "network"],
    ["something totally unexpected", "unknown"],
  ])("offers try-another-route and retry for %s", (message, kind) => {
    const notice = failureNotice(failure("model_error"), message, { providerId: "official" });
    expect(notice?.failureKind).toBe(kind);
    expect(notice?.actions).toEqual(["try-another-route", "wait-retry"]);
    expect(notice?.actions).not.toContain("reset-bridge");
  });

  it("passes reset timing and bridgeReason through to the notice", () => {
    const before = Date.now();
    const notice = failureNotice(
      failure("model_error"),
      "429 Too Many Requests. Resets in 21h 33m (12:00 UTC)",
      { providerId: "opencode-zen", bridgeReason: "port 8781 closed" },
    );
    const after = Date.now();
    expect(notice?.failureKind).toBe("rate-limit");
    expect(notice?.retryAfterMs).toBe(DURATION_21H_33M_MS);
    expect(notice?.resetAtMs).toBeGreaterThanOrEqual(before + DURATION_21H_33M_MS);
    expect(notice?.resetAtMs).toBeLessThanOrEqual(after + DURATION_21H_33M_MS);
    expect(notice?.bridgeReason).toBe("port 8781 closed");
  });

  it("keeps the legacy two-argument notice shape for existing callers", () => {
    const notice = failureNotice(failure("model_error"), "429 Too Many Requests");
    expect(notice).toEqual({
      title: "Request failed",
      message: "429 Too Many Requests\nWait for the provider cooldown before retrying.",
      retryable: true,
      signIn: false,
    });
    expect(notice?.actions).toBeUndefined();
    expect(notice?.failureKind).toBeUndefined();
  });
});

describe("planAutoRecovery free-quota contract", () => {
  const freeQuotaError = { status: 429, message: "FreeUsageLimitError: free usage limit" };

  it("prefers the bridge for free-quota on Zen when the bridge is ready", () => {
    const plan = planAutoRecovery(
      recoveryInput({
        error: freeQuotaError,
        hasHealthyAlternate: true,
        alternateSameProvider: false,
        bridgeReady: true,
        nowMs: NOW,
      }),
    );
    expect(plan.action).toBe("switch-to-bridge");
    expect(plan.failureKind).toBe("free-quota");
  });

  it("does not switch to an unready bridge and never rotates to a same-provider sibling", () => {
    const noAlternate = planAutoRecovery(
      recoveryInput({
        error: freeQuotaError,
        bridgeReady: false,
        hasHealthyAlternate: true,
        alternateSameProvider: true,
        autoFailoverToByok: false,
        nowMs: NOW,
      }),
    );
    expect(noAlternate.action).toBe("stop");
    expect(noAlternate.reason).toMatch(/free quota/i);

    const otherProviderAlternate = planAutoRecovery(
      recoveryInput({
        error: freeQuotaError,
        bridgeReady: false,
        hasHealthyAlternate: true,
        alternateSameProvider: false,
        nowMs: NOW,
      }),
    );
    expect(otherProviderAlternate.action).toBe("rotate-model");
    expect(otherProviderAlternate.allowByok).toBeUndefined();
  });

  it("falls back to a non-sibling alternate after the bridge was already tried", () => {
    const plan = planAutoRecovery(
      recoveryInput({
        error: freeQuotaError,
        bridgeAlreadyTried: true,
        hasHealthyAlternate: true,
        alternateSameProvider: false,
        nowMs: NOW,
      }),
    );
    expect(plan.action).toBe("rotate-model");
    expect(plan.failureKind).toBe("free-quota");

    const blocked = planAutoRecovery(
      recoveryInput({
        error: freeQuotaError,
        bridgeAlreadyTried: true,
        hasHealthyAlternate: true,
        alternateSameProvider: true,
        nowMs: NOW,
      }),
    );
    expect(blocked.action).toBe("stop");
  });

  it("respects the BYOK opt-in for free-quota on non-Zen providers", () => {
    const byokError = { status: 429, message: "daily free limit reached" };
    for (const overrides of [
      { autoFailoverToByok: false, hasByok: true },
      { autoFailoverToByok: true, hasByok: false },
      { autoFailoverToByok: false, hasByok: false },
    ]) {
      const plan = planAutoRecovery(
        recoveryInput({
          providerId: "official",
          error: byokError,
          hasHealthyAlternate: true,
          alternateSameProvider: true,
          ...overrides,
          nowMs: NOW,
        }),
      );
      expect(plan.action).toBe("stop");
      expect(plan.allowByok).toBeUndefined();
    }

    const allowed = planAutoRecovery(
      recoveryInput({
        providerId: "official",
        error: byokError,
        hasHealthyAlternate: true,
        alternateSameProvider: true,
        hasByok: true,
        autoFailoverToByok: true,
        nowMs: NOW,
      }),
    );
    expect(allowed.action).toBe("rotate-model");
    expect(allowed.allowByok).toBe(true);
    expect(allowed.failureKind).toBe("free-quota");
  });

  it("honors an explicit failureKind override and includes failureKind and resetAtMs in plans", () => {
    const override = planAutoRecovery(
      recoveryInput({
        providerId: "official",
        error: { status: 429, message: "Too Many Requests" },
        failureKind: "free-quota",
        hasHealthyAlternate: true,
        alternateSameProvider: true,
        nowMs: NOW,
      }),
    );
    expect(override.action).toBe("stop");
    expect(override.failureKind).toBe("free-quota");

    const timed = planAutoRecovery(
      recoveryInput({
        providerId: "official",
        error: "429 Too Many Requests. Retry after 30s",
        hasHealthyAlternate: true,
        nowMs: NOW,
      }),
    );
    expect(timed.action).toBe("rotate-model");
    expect(timed.failureKind).toBe("rate-limit");
    expect(timed.resetAtMs).toBe(NOW + 30_000);
  });
});
