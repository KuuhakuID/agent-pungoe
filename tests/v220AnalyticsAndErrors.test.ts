import { afterEach, describe, expect, it, vi } from "vitest";
import {
  classifyError,
  formatUtcResetCountdown,
  type ErrorKind,
} from "../src/core/errorClassifier";
import { buildFailoverChain, type FailoverCandidate } from "../src/core/failoverChain";
import {
  DEFAULT_SOVEREIGN_SETTINGS,
  SovereignSettingsStore,
  parseSovereignSettings,
} from "../src/core/sovereignSettings";
import { computeUsageSummary, type UsageEventRecord } from "../src/core/usageAnalytics";
import { zenRateLimitGuidance } from "../src/opencode/zen";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("v2.2.0 error taxonomy", () => {
  const cases: Array<readonly [ErrorKind, unknown, string]> = [
    [
      "region-blocked",
      "This model is not available in your country",
      "This provider or model is blocked in your region. Use a supported region or configure another provider.",
    ],
    [
      "client-outdated",
      { status: 426, message: "Upgrade Required" },
      "Update the client to a newer version before retrying.",
    ],
    [
      "auth-required",
      { status: 401, message: "Unauthorized" },
      "Add or refresh the provider credentials before retrying.",
    ],
    [
      "shape-rejected",
      { status: 403, message: "Forbidden" },
      "This endpoint only accepts supported client request shapes; update the client or use a compatible endpoint before retrying.",
    ],
    [
      "context-overflow",
      "maximum context length exceeded",
      "Compact or shorten the conversation before retrying.",
    ],
    [
      "network-offline",
      "fetch failed: getaddrinfo ENOTFOUND api.example.test",
      "Restore internet connectivity or leave the captive portal before retrying.",
    ],
    [
      "rate-limit",
      { status: 429, message: "Too Many Requests" },
      "Wait for the provider cooldown before retrying.",
    ],
  ];

  it.each(cases)("classifies %s", (kind, error, advice) => {
    expect(classifyError(error)).toEqual({ kind, advice });
  });

  it("matches additional status and message variants", () => {
    expect(classifyError({ status: 403 }).kind).toBe("shape-rejected");
    expect(classifyError("can only be used from within OpenCode").kind).toBe("shape-rejected");
    expect(classifyError("FreeUsageLimitError: quota exceeded").kind).toBe("rate-limit");
    expect(classifyError(new Error("ECONNREFUSED")).kind).toBe("network-offline");
    expect(classifyError(new Error("client is outdated")).kind).toBe("client-outdated");
    expect(classifyError(new Error("invalid api key")).kind).toBe("auth-required");
    expect(classifyError(new Error("context_length_exceeded")).kind).toBe("context-overflow");
    expect(classifyError(new Error("something unexpected"))).toEqual({
      kind: "unknown",
      advice: "Inspect the error details before retrying.",
    });
  });
});

describe("formatUtcResetCountdown", () => {
  const at = Date.UTC(2026, 4, 10, 10, 0, 0);

  it("formats retry-after delays as UTC countdowns", () => {
    expect(formatUtcResetCountdown(at, 90_000)).toBe("Resets in 2m (10:01 UTC)");
    expect(formatUtcResetCountdown(at, 0)).toBe("Resets in 0m (10:00 UTC)");
    expect(formatUtcResetCountdown(at, 1)).toBe("Resets in 1m (10:00 UTC)");
    expect(formatUtcResetCountdown(at, -10_000)).toBe("Resets in 0m (10:00 UTC)");
    expect(formatUtcResetCountdown(at, 3_600_000)).toBe("Resets in 1h 0m (11:00 UTC)");
    expect(formatUtcResetCountdown(at, 5_400_000)).toBe("Resets in 1h 30m (11:30 UTC)");
  });

  it("defaults to the next UTC midnight", () => {
    expect(formatUtcResetCountdown(Date.UTC(2026, 4, 10, 23, 30, 0))).toBe(
      "Resets in 30m (00:00 UTC)",
    );
    expect(formatUtcResetCountdown(Date.UTC(2026, 4, 10, 12, 0, 0))).toBe(
      "Resets in 12h 0m (00:00 UTC)",
    );
  });
});

describe("zenRateLimitGuidance", () => {
  const rateLimitText =
    "OpenCode Zen is rate-limited. Free models have a daily limit per network. Retry later or add your own OpenCode Go or Zen API key in Provider access.";
  const transientText =
    "OpenCode Zen is temporarily rate-limited. Wait a moment and retry, or configure another provider in Provider access.";

  it("adds a countdown only when the provider supplied reset or retry timing", () => {
    vi.useFakeTimers();
    const at = Date.UTC(2026, 4, 10, 10, 0, 0);
    vi.setSystemTime(new Date(at));

    expect(zenRateLimitGuidance({ status: 429 })).toBe(transientText);
    expect(zenRateLimitGuidance({ name: "FreeUsageLimitError" })).toBe(rateLimitText);
    expect(zenRateLimitGuidance({ statusCode: 429, retryAfterMs: 120_000 })).toBe(
      `${transientText} ${formatUtcResetCountdown(at, 120_000)}`,
    );
    expect(zenRateLimitGuidance({ message: "HTTP 429 Too Many Requests", retryAfter: 2 })).toBe(
      `${transientText} ${formatUtcResetCountdown(at, 2_000)}`,
    );
    expect(zenRateLimitGuidance({ message: "quota exceeded" })).toBe(transientText);
    const headers = { get: (name: string) => (name === "retry-after" ? "5" : null) };
    expect(zenRateLimitGuidance({ status: 429, headers })).toBe(
      `${transientText} ${formatUtcResetCountdown(at, 5_000)}`,
    );
  });

  it("maps 403, 426, 401, and region errors to specific guidance", () => {
    expect(zenRateLimitGuidance({ status: 403, message: "Forbidden" })).toBe(
      "OpenCode Zen rejected the request shape (403). This endpoint can only be used from within OpenCode; update the client or use a supported client.",
    );
    expect(zenRateLimitGuidance({ message: "can only be used from within opencode" })).toBe(
      "OpenCode Zen rejected the request shape (403). This endpoint can only be used from within OpenCode; update the client or use a supported client.",
    );
    expect(zenRateLimitGuidance({ status: 426, message: "Upgrade Required" })).toBe(
      "Your OpenCode client is outdated (426 Upgrade Required). Update the app or client before retrying.",
    );
    expect(zenRateLimitGuidance({ status: 401, message: "Unauthorized" })).toBe(
      "OpenCode Zen requires authentication (401). Add or refresh your OpenCode Zen API key in Provider access.",
    );
    expect(zenRateLimitGuidance({ message: "not available in your country" })).toBe(
      "OpenCode Zen is not available in your country or region. Switch to a supported network or configure another provider in Provider access.",
    );
    expect(zenRateLimitGuidance({ status: 500, message: "Internal server error" })).toBeUndefined();
    expect(zenRateLimitGuidance(undefined)).toBeUndefined();
  });
});

describe("buildFailoverChain opt-in paid guard", () => {
  const candidate = (providerId: string, modelId: string, free?: boolean): FailoverCandidate => ({
    providerId,
    modelId,
    ...(free === undefined ? {} : { free }),
  });
  const free1 = candidate("p", "free1", true);
  const free2 = candidate("p", "free2", true);
  const paid1 = candidate("q", "paid1", false);
  const paid2 = candidate("q", "paid2");
  const activePaid = candidate("official", "active", false);

  it("includes free BYOK routes by default and keeps paid routes out", () => {
    expect(buildFailoverChain(undefined, [free1, paid1, free2, paid2])).toEqual([free1, free2]);
    expect(buildFailoverChain(undefined, [free1, paid1, free2, paid2], false)).toEqual([
      free1,
      free2,
    ]);
    expect(buildFailoverChain(undefined, [paid2, free1])).toEqual([free1]);
  });

  it("adds paid BYOK routes only when explicitly enabled", () => {
    expect(buildFailoverChain(undefined, [free1, paid1, free2, paid2], true)).toEqual([
      free1,
      free2,
      paid1,
      paid2,
    ]);
    expect(buildFailoverChain(activePaid, [free1, paid1], true)).toEqual([
      activePaid,
      free1,
      paid1,
    ]);
    expect(buildFailoverChain(undefined, [paid2, free1], true)).toEqual([free1, paid2]);
  });

  it("keeps active routes first and deduplicates candidates", () => {
    expect(buildFailoverChain(activePaid, [free1, paid1])).toEqual([activePaid, free1]);
    expect(buildFailoverChain([free1, paid1], [free1, free2, paid1, paid2], true)).toEqual([
      free1,
      paid1,
      free2,
      paid2,
    ]);
  });
});

describe("sovereignSettings autoFailoverToByok", () => {
  it("defaults to false and parses only explicit boolean opt-ins", () => {
    expect(DEFAULT_SOVEREIGN_SETTINGS.autoFailoverToByok).toBe(false);
    expect(parseSovereignSettings({}).autoFailoverToByok).toBe(false);
    expect(parseSovereignSettings({ autoFailoverToByok: true }).autoFailoverToByok).toBe(true);
    expect(parseSovereignSettings({ autoFailoverToByok: "yes" }).autoFailoverToByok).toBe(false);
  });

  it("persists the opt-in through the settings store", () => {
    const values = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value);
      },
    });
    const store = new SovereignSettingsStore();
    expect(store.value.autoFailoverToByok).toBe(false);
    expect(store.update({ autoFailoverToByok: true }).autoFailoverToByok).toBe(true);
    expect(JSON.parse(values.get("agent-pungoe.sovereign.settings.v1")!)).toMatchObject({
      autoFailoverToByok: true,
    });
    expect(new SovereignSettingsStore().value.autoFailoverToByok).toBe(true);
    store.update({ autoFailoverToByok: false });
    expect(new SovereignSettingsStore().value.autoFailoverToByok).toBe(false);
  });
});

describe("computeUsageSummary", () => {
  const local = (year: number, month: number, day: number, hour: number, minute = 0) =>
    new Date(year, month, day, hour, minute, 0, 0).getTime();

  it("aggregates totals, windows, cache hit rate, throughput, and model breakdown", () => {
    const now = local(2026, 4, 10, 13);
    const events: UsageEventRecord[] = [
      {
        timestamp: local(2026, 4, 10, 9),
        providerId: "p1",
        modelId: "alpha",
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 50,
        cacheWriteTokens: 10,
        reasoningTokens: 5,
        durationMs: 2_000,
      },
      {
        timestamp: local(2026, 4, 8, 9),
        providerId: "p2",
        modelId: "beta",
        inputTokens: 200,
        outputTokens: 100,
        cacheReadTokens: 200,
        cacheWriteTokens: 50,
        reasoningTokens: 10,
        durationMs: 4_000,
      },
      {
        timestamp: local(2026, 3, 25, 9),
        providerId: "p1",
        modelId: "alpha",
        usage: {
          prompt_tokens: 300,
          completion_tokens: 150,
          cache_read_input_tokens: 100,
        },
        durationMs: 5_000,
      },
      {
        timestamp: local(2026, 1, 1, 22),
        providerId: "p3",
        modelId: "gamma",
        inputTokens: 10,
        outputTokens: 5,
        totalTokens: 25,
        durationMs: 1_000,
      },
      {
        timestamp: now + 60_000,
        providerId: "future",
        modelId: "future",
        inputTokens: 9_999,
      },
      { modelId: "no-time", inputTokens: 1 },
    ];

    const day = computeUsageSummary(events, "24h", now);
    expect(day).toMatchObject({
      totalTokens: 210,
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 50,
      cacheWriteTokens: 10,
      reasoningTokens: 5,
      cacheHitRate: 50 / 160,
      avgTokensPerSecond: 25,
      streakDays: 1,
      peakHour: 9,
    });
    expect(day.byModel).toHaveLength(1);
    expect(day.byModel[0]).toMatchObject({
      modelId: "alpha",
      providerId: "p1",
      totalTokens: 210,
      inputTokens: 100,
      outputTokens: 50,
      cacheReadTokens: 50,
      cacheWriteTokens: 10,
      reasoningTokens: 5,
    });
    expect(day.byModel[0]?.model).toBe("alpha");

    const week = computeUsageSummary(events, "7d", now);
    expect(week).toMatchObject({
      totalTokens: 760,
      inputTokens: 300,
      outputTokens: 150,
      cacheReadTokens: 250,
      cacheWriteTokens: 60,
      reasoningTokens: 15,
      cacheHitRate: 250 / 610,
      avgTokensPerSecond: 25,
      streakDays: 1,
      peakHour: 9,
    });
    expect(week.byModel.map((model) => [model.modelId, model.totalTokens])).toEqual([
      ["beta", 550],
      ["alpha", 210],
    ]);

    const month = computeUsageSummary(events, "30d", now);
    expect(month).toMatchObject({
      totalTokens: 1_310,
      inputTokens: 600,
      outputTokens: 300,
      cacheReadTokens: 350,
      cacheWriteTokens: 60,
      reasoningTokens: 15,
      cacheHitRate: 350 / 1_010,
      avgTokensPerSecond: 300 / 11,
      streakDays: 1,
      peakHour: 9,
    });
    expect(month.byModel.map((model) => [model.modelId, model.totalTokens])).toEqual([
      ["alpha", 760],
      ["beta", 550],
    ]);
    expect(month.byModel[0]).toMatchObject({
      inputTokens: 400,
      outputTokens: 200,
      cacheReadTokens: 150,
      cacheWriteTokens: 10,
      reasoningTokens: 5,
    });

    const all = computeUsageSummary(events, "all", now);
    expect(all).toMatchObject({
      totalTokens: 1_335,
      inputTokens: 610,
      outputTokens: 305,
      cacheReadTokens: 350,
      cacheWriteTokens: 60,
      reasoningTokens: 15,
      cacheHitRate: 350 / 1_020,
      avgTokensPerSecond: 305 / 12,
      streakDays: 1,
      peakHour: 9,
    });
    expect(all.byModel.map((model) => [model.modelId, model.totalTokens])).toEqual([
      ["alpha", 760],
      ["beta", 550],
      ["gamma", 25],
    ]);
  });

  it("tracks explicit throughput, streaks, peak hour, provider groups, and 24h filtering", () => {
    const now = local(2026, 4, 10, 15);
    const events: UsageEventRecord[] = [
      {
        atMs: local(2026, 4, 10, 9),
        providerId: "p1",
        modelId: "alpha",
        inputTokens: 10,
        outputTokens: 20,
        tokensPerSecond: 10,
        durationMs: 999_999,
      },
      {
        timestamp: local(2026, 4, 10, 9, 30),
        providerId: "p2",
        modelId: "beta",
        inputTokens: 5,
        outputTokens: 5,
        tokensPerSecond: 30,
      },
      {
        at: new Date(local(2026, 4, 10, 14)),
        providerId: "p3",
        modelId: "gamma",
        inputTokens: 1,
        outputTokens: 1,
        tokensPerSecond: 50,
      },
      {
        createdAt: local(2026, 4, 9, 10),
        providerId: "p2",
        modelId: "alpha",
        inputTokens: 2,
        outputTokens: 2,
      },
      {
        ts: local(2026, 4, 8, 10),
        providerId: "p3",
        modelId: "gamma",
        inputTokens: 3,
        outputTokens: 3,
        totalTokens: 9,
      },
      {
        date: local(2026, 4, 6, 10),
        providerId: "p3",
        modelId: "gamma",
        inputTokens: 4,
        outputTokens: 4,
      },
    ];

    const week = computeUsageSummary(events, "7d", now);
    expect(week).toMatchObject({
      totalTokens: 63,
      avgTokensPerSecond: 30,
      streakDays: 3,
      peakHour: 10,
    });
    expect(
      week.byModel.map((model) => [model.providerId, model.modelId, model.totalTokens]),
    ).toEqual([
      ["p1", "alpha", 30],
      ["p3", "gamma", 19],
      ["p2", "beta", 10],
      ["p2", "alpha", 4],
    ]);

    const day = computeUsageSummary(events, "24h", now);
    expect(day).toMatchObject({
      totalTokens: 42,
      avgTokensPerSecond: 30,
      streakDays: 1,
      peakHour: 9,
    });

    const empty = computeUsageSummary([], "all", now);
    expect(empty.totalTokens).toBe(0);
    expect(empty.cacheHitRate).toBe(0);
    expect(empty.avgTokensPerSecond).toBeUndefined();
    expect(empty.streakDays).toBe(0);
    expect(empty.peakHour).toBeUndefined();
    expect(empty.byModel).toEqual([]);
  });
});
