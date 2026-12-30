/**
 * Pure, zero-LLM-turn usage analytics: aggregate recorded usage events into summary stats.
 */

export type UsageWindow = "24h" | "7d" | "30d" | "all";

export type UsageEventRecord = Readonly<{
  atMs?: number;
  timestamp?: number | string | Date;
  at?: number | string | Date;
  time?: number | string | Date;
  createdAt?: number | string | Date;
  ts?: number | string | Date;
  date?: number | string | Date;
  recordedAt?: number | string | Date;
  modelId?: string;
  model?: string;
  providerId?: string;
  provider?: string;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  durationMs?: number;
  latencyMs?: number;
  elapsedMs?: number;
  tokensPerSecond?: number;
  usage?: Readonly<Record<string, unknown>>;
  [key: string]: unknown;
}>;

export type UsageModelBreakdown = {
  modelId: string;
  model?: string;
  providerId?: string;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
};

export type UsageSummary = {
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  cacheHitRate: number;
  avgTokensPerSecond: number | undefined;
  streakDays: number;
  peakHour: number | undefined;
  byModel: UsageModelBreakdown[];
};

type NormalizedEvent = {
  at: number;
  providerId?: string;
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  durationMs?: number;
  tokensPerSecond?: number;
};

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function numberFrom(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return undefined;
}

function pickNumber(
  sources: readonly (Record<string, unknown> | undefined)[],
  keys: readonly string[],
): number | undefined {
  for (const source of sources) {
    if (!source) continue;
    for (const key of keys) {
      const value = numberFrom(source[key]);
      if (value !== undefined) return value;
    }
  }
  return undefined;
}

function parseTime(value: unknown): number | undefined {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : undefined;
  }
  const number = numberFrom(value);
  if (number !== undefined) return number;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function pickTime(record: Record<string, unknown>): number | undefined {
  for (const key of [
    "atMs",
    "tsMs",
    "epochMs",
    "timestamp",
    "at",
    "time",
    "createdAt",
    "ts",
    "recordedAt",
    "date",
    "startedAt",
    "endedAt",
  ]) {
    const parsed = parseTime(record[key]);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
}

function pickString(
  sources: readonly (Record<string, unknown> | undefined)[],
  keys: readonly string[],
): string | undefined {
  for (const source of sources) {
    if (!source) continue;
    for (const key of keys) {
      const value = source[key];
      if (typeof value === "string" && value.trim() !== "") return value.trim();
    }
  }
  return undefined;
}

function normalizeEvent(event: UsageEventRecord): NormalizedEvent | undefined {
  const record = recordOf(event);
  if (!record) return undefined;
  const at = pickTime(record);
  if (at === undefined) return undefined;
  const nested = recordOf(record.usage);
  const sources = [record, nested];
  const inputTokens =
    pickNumber(sources, [
      "inputTokens",
      "input",
      "promptTokens",
      "prompt_tokens",
      "vin",
      "input_tokens",
    ]) ?? 0;
  const outputTokens =
    pickNumber(sources, [
      "outputTokens",
      "output",
      "completionTokens",
      "completion_tokens",
      "vout",
      "output_tokens",
    ]) ?? 0;
  const cacheReadTokens =
    pickNumber(sources, [
      "cacheReadTokens",
      "cacheRead",
      "cache_read_input_tokens",
      "cacheReadInputTokens",
      "cache_read_tokens",
      "cache_read",
    ]) ?? 0;
  const cacheWriteTokens =
    pickNumber(sources, [
      "cacheWriteTokens",
      "cacheWrite",
      "cache_creation_input_tokens",
      "cacheWriteInputTokens",
      "cache_write_tokens",
      "cache_write",
    ]) ?? 0;
  const reasoningTokens =
    pickNumber(sources, ["reasoningTokens", "reasoning", "reasoning_tokens", "thinkingTokens"]) ??
    0;
  const explicitTotal = pickNumber(sources, ["totalTokens", "total_tokens", "total", "tokens"]);
  const totalTokens =
    explicitTotal ?? inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
  const providerId = pickString(sources, ["providerId", "provider", "provider_id"]);
  const modelId = pickString(sources, ["modelId", "model", "model_id"]) ?? "unknown";
  const durationMs = pickNumber(sources, [
    "durationMs",
    "totalDurationMs",
    "latencyMs",
    "latency",
    "elapsedMs",
    "duration",
    "elapsed",
  ]);
  const tokensPerSecond = pickNumber(sources, ["tokensPerSecond", "tps", "outputSpeed"]);
  return {
    at,
    ...(providerId !== undefined ? { providerId } : {}),
    modelId,
    inputTokens,
    outputTokens,
    totalTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    ...(durationMs !== undefined && durationMs > 0 ? { durationMs } : {}),
    ...(tokensPerSecond !== undefined ? { tokensPerSecond } : {}),
  };
}

function windowCutoff(window: UsageWindow, nowMs: number): number {
  switch (window) {
    case "24h":
      return nowMs - 24 * 60 * 60 * 1000;
    case "7d":
      return nowMs - 7 * 24 * 60 * 60 * 1000;
    case "30d":
      return nowMs - 30 * 24 * 60 * 60 * 1000;
    case "all":
    default:
      return -Infinity;
  }
}

function localDayKey(ms: number): string {
  const date = new Date(ms);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function computeStreak(dayKeys: ReadonlySet<string>, nowMs: number): number {
  if (dayKeys.size === 0) return 0;
  const today = new Date(nowMs);
  const todayKey = localDayKey(today.getTime());
  const yesterdayDate = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  const yesterdayKey = localDayKey(yesterdayDate.getTime());
  let cursor: Date;
  if (dayKeys.has(todayKey))
    cursor = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  else if (dayKeys.has(yesterdayKey)) cursor = yesterdayDate;
  else return 0;
  let streak = 0;
  while (dayKeys.has(localDayKey(cursor.getTime()))) {
    streak += 1;
    cursor = new Date(cursor.getFullYear(), cursor.getMonth(), cursor.getDate() - 1);
  }
  return streak;
}

export function computeUsageSummary(
  events: readonly UsageEventRecord[],
  window: UsageWindow,
  nowMs = Date.now(),
): UsageSummary {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const cutoff = windowCutoff(window, now);
  const normalized: NormalizedEvent[] = [];
  for (const event of events) {
    const item = normalizeEvent(event);
    if (!item) continue;
    if (item.at < cutoff || item.at > now) continue;
    normalized.push(item);
  }

  let totalTokens = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let reasoningTokens = 0;

  const byModelMap = new Map<string, UsageModelBreakdown>();
  const hourCounts = new Map<number, { count: number; tokens: number }>();
  const dayKeys = new Set<string>();

  let timedDurationMs = 0;
  let timedTokens = 0;
  let explicitTpsSum = 0;
  let explicitTpsCount = 0;

  for (const event of normalized) {
    totalTokens += event.totalTokens;
    inputTokens += event.inputTokens;
    outputTokens += event.outputTokens;
    cacheReadTokens += event.cacheReadTokens;
    cacheWriteTokens += event.cacheWriteTokens;
    reasoningTokens += event.reasoningTokens;

    const groupKey = `${event.providerId ?? ""}\u0000${event.modelId}`;
    let breakdown = byModelMap.get(groupKey);
    if (!breakdown) {
      breakdown = {
        modelId: event.modelId,
        ...(event.providerId !== undefined ? { providerId: event.providerId } : {}),
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
      };
      Object.defineProperty(breakdown, "model", {
        value: event.modelId,
        enumerable: false,
        writable: false,
        configurable: true,
      });
      byModelMap.set(groupKey, breakdown);
    }
    breakdown.totalTokens += event.totalTokens;
    breakdown.inputTokens += event.inputTokens;
    breakdown.outputTokens += event.outputTokens;
    breakdown.cacheReadTokens += event.cacheReadTokens;
    breakdown.cacheWriteTokens += event.cacheWriteTokens;
    breakdown.reasoningTokens += event.reasoningTokens;

    const hour = new Date(event.at).getHours();
    const hourEntry = hourCounts.get(hour) ?? { count: 0, tokens: 0 };
    hourEntry.count += 1;
    hourEntry.tokens += event.totalTokens;
    hourCounts.set(hour, hourEntry);

    dayKeys.add(localDayKey(event.at));

    if (event.tokensPerSecond !== undefined) {
      explicitTpsSum += event.tokensPerSecond;
      explicitTpsCount += 1;
    }
    if (event.durationMs !== undefined && event.durationMs > 0) {
      const tokens = event.outputTokens > 0 ? event.outputTokens : event.totalTokens;
      timedDurationMs += event.durationMs;
      timedTokens += tokens;
    }
  }

  const cacheDenominator = inputTokens + cacheReadTokens + cacheWriteTokens;
  const cacheHitRate = cacheDenominator > 0 ? cacheReadTokens / cacheDenominator : 0;

  let avgTokensPerSecond: number | undefined;
  if (explicitTpsCount > 0) {
    avgTokensPerSecond = explicitTpsSum / explicitTpsCount;
  } else if (timedDurationMs > 0) {
    avgTokensPerSecond = timedTokens / (timedDurationMs / 1000);
  } else {
    avgTokensPerSecond = undefined;
  }

  let peakHour: number | undefined;
  let peakCount = -1;
  let peakTokens = -1;
  for (const [hour, entry] of hourCounts) {
    if (
      entry.count > peakCount ||
      (entry.count === peakCount && entry.tokens > peakTokens) ||
      (entry.count === peakCount && entry.tokens === peakTokens && hour < (peakHour ?? 24))
    ) {
      peakHour = hour;
      peakCount = entry.count;
      peakTokens = entry.tokens;
    }
  }

  const byModel = [...byModelMap.values()].sort((a, b) => b.totalTokens - a.totalTokens);

  return {
    totalTokens,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    cacheHitRate,
    avgTokensPerSecond,
    streakDays: computeStreak(dayKeys, now),
    peakHour,
    byModel,
  };
}
