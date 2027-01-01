import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AUTO_RECOVERY_LOG_LIMIT,
  clearAutoRecoveryLog,
  createRecoveryBudget,
  formatRecoverySummary,
  getAutoRecoveryLog,
  planAutoRecovery,
  recordAutoRecovery,
  type PlanAutoRecoveryInput,
} from "../src/core/autoRecovery";
import type { ErrorKind } from "../src/core/errorClassifier";
import { DEFAULT_SOVEREIGN_SETTINGS, parseSovereignSettings } from "../src/core/sovereignSettings";

afterEach(() => {
  vi.restoreAllMocks();
  clearAutoRecoveryLog();
});

function input(overrides: Partial<PlanAutoRecoveryInput> = {}): PlanAutoRecoveryInput {
  return {
    error: new Error("something unexpected"),
    providerId: "official",
    hasShell: true,
    hasHealthyAlternate: false,
    hasByok: false,
    autoHealErrors: true,
    autoSwitchZenToBridge: true,
    autoFailoverToByok: false,
    budget: createRecoveryBudget(),
    ...overrides,
  };
}

function testBudget() {
  return createRecoveryBudget(100, 30_000);
}

describe("planAutoRecovery error kinds", () => {
  const stopCases: Array<readonly [ErrorKind, unknown]> = [
    ["syntax", "SyntaxError: unexpected token"],
    ["missing-dep", "command not found: foo"],
    ["permission", "EACCES: permission denied"],
    ["toybox", "toybox: unknown option"],
    ["unknown", "something totally unexpected"],
  ];

  it.each(stopCases)("stops for %s errors", (kind, error) => {
    const plan = planAutoRecovery(input({ error, budget: testBudget() }));
    expect(plan.action).toBe("stop");
    expect(plan.reason.length).toBeGreaterThan(0);
    expect(plan.delayMs).toBeUndefined();
  });

  const terminalCases: Array<readonly [ErrorKind, unknown]> = [
    ["region-blocked", "This model is not available in your country"],
    ["client-outdated", { status: 426, message: "Upgrade Required" }],
    ["auth-required", { status: 401, message: "Unauthorized" }],
  ];

  it.each(terminalCases)("stops for terminal %s errors", (_kind, error) => {
    const budget = testBudget();
    const plan = planAutoRecovery(input({ error, budget }));
    expect(plan.action).toBe("stop");
    expect(budget.stepsUsed()).toBe(0);
  });

  it("stops for captive portal even for opencode-pungoe network errors", () => {
    const plan = planAutoRecovery(
      input({
        providerId: "opencode-pungoe",
        error: "captive portal login required",
        budget: testBudget(),
      }),
    );
    expect(plan.action).toBe("stop");
    expect(plan.reason).toMatch(/captive portal/i);
  });

  it("compacts and retries for context overflow detection", () => {
    for (const error of [
      "maximum context length exceeded",
      { error: { message: "prompt is too long" } },
      "input is too long for this model",
    ]) {
      const plan = planAutoRecovery(input({ error, budget: testBudget() }));
      expect(plan.action).toBe("compact-and-retry");
    }
  });

  it.each([
    ["timeout", new Error("request timed out")],
    ["500", { status: 500, message: "Internal Server Error" }],
    ["502", new Error("HTTP 502 Bad Gateway")],
    ["503", { statusCode: 503, message: "Service Unavailable" }],
    ["504", "504 Gateway Timeout"],
  ])("backs off for transient %s errors", (_label, error) => {
    const plan = planAutoRecovery(input({ error, budget: testBudget() }));
    expect(plan.action).toBe("backoff-retry");
    expect(plan.delayMs).toBeGreaterThanOrEqual(500);
    expect(plan.delayMs).toBeLessThanOrEqual(2000);
  });

  it("repairs opencode-pungoe bridge on network-offline when shell is available", () => {
    const plan = planAutoRecovery(
      input({
        providerId: "opencode-pungoe",
        error: "fetch failed: getaddrinfo ENOTFOUND api.example.test",
        hasShell: true,
        budget: testBudget(),
      }),
    );
    expect(plan.action).toBe("repair-bridge");
  });

  it("stops opencode-pungoe network errors without a shell or after bridge repair was tried", () => {
    expect(
      planAutoRecovery(
        input({
          providerId: "opencode-pungoe",
          error: "network is offline",
          hasShell: false,
          budget: testBudget(),
        }),
      ).action,
    ).toBe("stop");
    expect(
      planAutoRecovery(
        input({
          providerId: "opencode-pungoe",
          error: "network is offline",
          bridgeAlreadyTried: true,
          budget: testBudget(),
        }),
      ).action,
    ).toBe("stop");
  });

  it("switches OpenCode Zen shape and rate-limit errors to bridge when allowed", () => {
    for (const error of [{ status: 403, message: "Forbidden" }, { status: 429 }]) {
      const plan = planAutoRecovery(
        input({
          providerId: "opencode-zen",
          error,
          hasShell: true,
          autoSwitchZenToBridge: true,
          budget: testBudget(),
        }),
      );
      expect(plan.action).toBe("switch-to-bridge");
    }
  });

  it("does not switch Zen to bridge when disabled, shellless, or already tried", () => {
    for (const overrides of [
      { autoSwitchZenToBridge: false },
      { hasShell: false },
      { bridgeAlreadyTried: true },
    ]) {
      const plan = planAutoRecovery(
        input({
          providerId: "opencode-zen",
          error: { status: 429, message: "Too Many Requests" },
          ...overrides,
          budget: testBudget(),
        }),
      );
      expect(plan.action).toBe("stop");
    }
  });

  it("re-checks egress for opencode-pungoe rate limits once", () => {
    const first = planAutoRecovery(
      input({
        providerId: "opencode-pungoe",
        error: { status: 429, message: "Too Many Requests" },
        egressAlreadyRechecked: false,
        budget: testBudget(),
      }),
    );
    expect(first.action).toBe("force-recheck-network");

    const afterRecheck = planAutoRecovery(
      input({
        providerId: "opencode-pungoe",
        error: { status: 429, message: "Too Many Requests" },
        egressAlreadyRechecked: true,
        hasHealthyAlternate: true,
        budget: testBudget(),
      }),
    );
    expect(afterRecheck.action).toBe("rotate-model");

    expect(
      planAutoRecovery(
        input({
          providerId: "opencode-pungoe",
          error: { status: 429, message: "Too Many Requests" },
          egressAlreadyRechecked: true,
          budget: testBudget(),
        }),
      ).action,
    ).toBe("stop");
  });

  it("rotates to a healthy alternate before considering BYOK", () => {
    const plan = planAutoRecovery(
      input({
        error: { status: 429, message: "Too Many Requests" },
        hasHealthyAlternate: true,
        hasByok: true,
        autoFailoverToByok: true,
        budget: testBudget(),
      }),
    );
    expect(plan.action).toBe("rotate-model");
    expect(plan.allowByok).toBeUndefined();
  });

  it("gates BYOK rotation on both autoFailoverToByok and hasByok", () => {
    const allowed = planAutoRecovery(
      input({
        error: { status: 429, message: "Too Many Requests" },
        hasByok: true,
        autoFailoverToByok: true,
        budget: testBudget(),
      }),
    );
    expect(allowed.action).toBe("rotate-model");
    expect(allowed.allowByok).toBe(true);

    for (const overrides of [
      { autoFailoverToByok: false, hasByok: true },
      { autoFailoverToByok: true, hasByok: false },
      { autoFailoverToByok: false, hasByok: false },
    ]) {
      const plan = planAutoRecovery(
        input({
          error: { status: 429, message: "Too Many Requests" },
          ...overrides,
          budget: testBudget(),
        }),
      );
      expect(plan.action).toBe("stop");
      expect(plan.allowByok).toBeUndefined();
    }
  });

  it("stops immediately when autoHealErrors is false", () => {
    const budget = testBudget();
    const plan = planAutoRecovery(
      input({
        error: new Error("request timed out"),
        autoHealErrors: false,
        budget,
      }),
    );
    expect(plan.action).toBe("stop");
    expect(budget.stepsUsed()).toBe(0);
  });
});

describe("RecoveryBudget circuit breaker", () => {
  it("tracks consumed steps and remaining budget", () => {
    const budget = createRecoveryBudget();
    expect(budget.stepsUsed()).toBe(0);
    expect(budget.remaining()).toBe(4);
    expect(budget.canTake("backoff-retry", 1_000)).toBe(true);
    expect(budget.consume("backoff-retry", 1_000)).toBe(true);
    expect(budget.stepsUsed()).toBe(1);
    expect(budget.remaining()).toBe(3);
    for (let index = 0; index < 3; index++) {
      expect(budget.consume("rotate-model", 1_000 + index)).toBe(true);
    }
    expect(budget.stepsUsed()).toBe(4);
    expect(budget.remaining()).toBe(0);
    expect(budget.canTake("backoff-retry", 2_000)).toBe(false);
    expect(budget.consume("backoff-retry", 2_000)).toBe(false);
  });

  it("enforces the bridge repair cooldown without blocking other actions", () => {
    const budget = createRecoveryBudget(4, 30_000);
    expect(budget.consume("repair-bridge", 1_000)).toBe(true);
    expect(budget.canTake("repair-bridge", 30_999)).toBe(false);
    expect(budget.consume("repair-bridge", 30_999)).toBe(false);
    expect(budget.canTake("repair-bridge", 31_000)).toBe(true);
    expect(budget.canTake("rotate-model", 1_001)).toBe(true);
    expect(budget.consume("repair-bridge", 31_000)).toBe(true);
  });

  it("stops planning once the budget is exhausted and when bridge repair is cooling down", () => {
    const budget = createRecoveryBudget(1);
    const timedOut = input({ error: new Error("timed out"), budget, nowMs: 1_000 });
    expect(planAutoRecovery(timedOut).action).toBe("backoff-retry");
    expect(budget.stepsUsed()).toBe(1);
    const second = planAutoRecovery(timedOut);
    expect(second.action).toBe("stop");
    expect(second.reason).toMatch(/budget/i);

    const bridgeBudget = createRecoveryBudget(4, 30_000);
    const bridgeInput = input({
      providerId: "opencode-pungoe",
      error: "network is offline",
      budget: bridgeBudget,
      nowMs: 1_000,
    });
    expect(planAutoRecovery(bridgeInput).action).toBe("repair-bridge");
    expect(planAutoRecovery(bridgeInput).action).toBe("stop");
    expect(
      planAutoRecovery({ ...bridgeInput, nowMs: 31_000, bridgeAlreadyTried: false }).action,
    ).toBe("repair-bridge");
  });

  it("supports a zero-step budget and stops every recovery", () => {
    const budget = createRecoveryBudget(0);
    const plan = planAutoRecovery(
      input({ error: { status: 503 }, budget, providerId: "opencode-zen" }),
    );
    expect(plan.action).toBe("stop");
    expect(budget.remaining()).toBe(0);
  });
});

describe("backoff jitter bounds", () => {
  it("stays within 500-2000ms across random values", () => {
    const random = vi.spyOn(Math, "random");
    for (const value of [0, 0.0001, 0.25, 0.5, 0.75, 0.9999, 1]) {
      random.mockReturnValue(value);
      const plan = planAutoRecovery(input({ error: new Error("timed out"), budget: testBudget() }));
      expect(plan.action).toBe("backoff-retry");
      expect(plan.delayMs).toBeGreaterThanOrEqual(500);
      expect(plan.delayMs).toBeLessThanOrEqual(2000);
      expect(Number.isInteger(plan.delayMs)).toBe(true);
    }
    random.mockReturnValue(0);
    expect(
      planAutoRecovery(input({ error: new Error("timed out"), budget: testBudget() })).delayMs,
    ).toBe(500);
    random.mockReturnValue(1);
    expect(
      planAutoRecovery(input({ error: new Error("timed out"), budget: testBudget() })).delayMs,
    ).toBe(2000);
  });
});

describe("auto recovery summary and ring buffer", () => {
  it("formats a summary with action and redacted detail", () => {
    const plain = formatRecoverySummary("rotate-model", "switched to backup");
    expect(plain).toContain("rotate-model");
    expect(plain).toContain("switched to backup");
    expect(formatRecoverySummary("stop")).toContain("stop");
    const redacted = formatRecoverySummary("backoff-retry", "token=supersecret from 203.0.113.7");
    expect(redacted).not.toContain("supersecret");
    expect(redacted).not.toContain("203.0.113.7");
  });

  it("caps entries at 25 and keeps the newest entries", () => {
    expect(AUTO_RECOVERY_LOG_LIMIT).toBe(25);
    for (let index = 0; index < 30; index++) {
      recordAutoRecovery({
        action: "rotate-model",
        providerId: "opencode-zen",
        reason: `entry-${index}`,
        timestamp: index,
      });
    }
    const log = getAutoRecoveryLog();
    expect(log).toHaveLength(25);
    expect(log[0]?.reason).toBe("entry-5");
    expect(log[24]?.reason).toBe("entry-29");
    log.pop();
    expect(getAutoRecoveryLog()).toHaveLength(25);
    clearAutoRecoveryLog();
    expect(getAutoRecoveryLog()).toEqual([]);
  });

  it("redacts secrets, tokens, and raw IPs including nested fields", () => {
    recordAutoRecovery({
      action: "backoff-retry",
      providerId: "opencode-pungoe",
      reason:
        "token=supersecret bearer abcdef123456 sk-leak123456789 https://user:pass@example.test 203.0.113.7 2001:db8:abcd:12::1",
      detail: {
        authorization: "Bearer topsecretvalue123",
        nested: "api_key=sk-nested123456",
        ip: "192.168.1.50",
      },
      timestamp: 123,
    });
    const log = getAutoRecoveryLog();
    expect(log).toHaveLength(1);
    const serialized = JSON.stringify(log[0]);
    for (const secret of [
      "supersecret",
      "abcdef123456",
      "sk-leak123456789",
      "user:pass",
      "203.0.113.7",
      "2001:db8:abcd:12::1",
      "topsecretvalue123",
      "sk-nested123456",
      "192.168.1.50",
    ]) {
      expect(serialized).not.toContain(secret);
    }
    expect(serialized).toContain("[redacted]");
    expect(serialized).toContain("[redacted-ip]");
    expect(log[0]?.timestamp).toBe(123);
    expect(log[0]?.action).toBe("backoff-retry");
  });
});

describe("sovereignSettings auto-recovery defaults", () => {
  it("defaults autoHealErrors and autoSwitchZenToBridge to true and parses booleans", () => {
    expect(DEFAULT_SOVEREIGN_SETTINGS.autoHealErrors).toBe(true);
    expect(DEFAULT_SOVEREIGN_SETTINGS.autoSwitchZenToBridge).toBe(true);
    expect(parseSovereignSettings({})).toMatchObject({
      autoHealErrors: true,
      autoSwitchZenToBridge: true,
    });
    expect(
      parseSovereignSettings({ autoHealErrors: false, autoSwitchZenToBridge: false }),
    ).toMatchObject({
      autoHealErrors: false,
      autoSwitchZenToBridge: false,
    });
    expect(
      parseSovereignSettings({ autoHealErrors: "no", autoSwitchZenToBridge: 0 }),
    ).toMatchObject({
      autoHealErrors: true,
      autoSwitchZenToBridge: true,
    });
  });
});
