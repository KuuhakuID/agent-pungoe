import type { RoleModelRef } from "./sovereignSettings";

export type ModelSample = Readonly<{
  success: boolean;
  ttftMs?: number;
  tokensPerSecond?: number;
  /** Optional end-to-end latency sample (preferred over ttftMs for ewma when present). */
  latencyMs?: number;
  latency?: number;
}>;

type ModelScoreboardEntry = Readonly<{
  providerId: string;
  modelId: string;
  samples: readonly ModelSample[];
  ewmaMs?: number;
  failures?: number;
  quarantinedUntilMs?: number;
}>;

export type ModelScoreboard = readonly ModelScoreboardEntry[];

export const MODEL_HISTORY_LIMIT = 32;
export const SCOREBOARD_MODEL_LIMIT = 128;
export const DEFAULT_SLOW_MS = 3500;
export const QUARANTINE_BASE_MS = 300000;
export const QUARANTINE_MAX_MS = 21600000;
export const QUARANTINE_FAIL_LIMIT = 2;

const V2_MARKER = Symbol("modelScoreboard.v2");

type TrackedEntry = ModelScoreboardEntry & { readonly [V2_MARKER]?: boolean };

function sameModel(a: RoleModelRef, b: RoleModelRef) {
  return a.providerId === b.providerId && a.modelId === b.modelId;
}

function metric(value?: number): number | undefined {
  return value !== undefined &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= Number.MAX_SAFE_INTEGER
    ? value
    : undefined;
}

function trailingFailures(samples: readonly ModelSample[]): number {
  let count = 0;
  for (let index = samples.length - 1; index >= 0; index--) {
    if (samples[index].success) break;
    count += 1;
  }
  return count;
}

function ewmaFromSamples(samples: readonly ModelSample[]): number | undefined {
  let ewma: number | undefined;
  for (const sample of samples) {
    if (!sample.success) continue;
    const latency = metric(sample.latencyMs) ?? metric(sample.latency) ?? metric(sample.ttftMs);
    if (latency === undefined) continue;
    ewma = ewma === undefined ? Math.round(latency) : Math.round((ewma * 2 + latency) / 3);
  }
  return ewma;
}

export function recordModelSample(
  scoreboard: ModelScoreboard,
  model: RoleModelRef,
  sample: ModelSample,
  nowMs = Date.now(),
): ModelScoreboard {
  const previousEntry = scoreboard.find((entry) => sameModel(entry, model));
  const previous = previousEntry?.samples ?? [];
  const measurement: ModelSample = sample.success
    ? {
        success: true,
        ttftMs: metric(sample.ttftMs),
        tokensPerSecond: metric(sample.tokensPerSecond),
        ...(metric(sample.latencyMs) !== undefined
          ? { latencyMs: metric(sample.latencyMs) }
          : metric(sample.latency) !== undefined
            ? { latencyMs: metric(sample.latency) }
            : {}),
      }
    : { success: false };

  const previousFailures =
    previousEntry?.failures !== undefined ? previousEntry.failures : trailingFailures(previous);
  let failures = previousFailures;
  let ewmaMs = previousEntry?.ewmaMs;
  let quarantinedUntilMs = previousEntry?.quarantinedUntilMs;

  if (sample.success) {
    failures = 0;
    quarantinedUntilMs = undefined;
    const latency = metric(sample.latencyMs) ?? metric(sample.latency) ?? metric(sample.ttftMs);
    if (latency !== undefined) {
      ewmaMs = ewmaMs === undefined ? Math.round(latency) : Math.round((ewmaMs * 2 + latency) / 3);
    }
  } else {
    failures = previousFailures + 1;
    if (failures >= QUARANTINE_FAIL_LIMIT) {
      const exponent = Math.min(30, failures - QUARANTINE_FAIL_LIMIT);
      const delay = Math.min(QUARANTINE_MAX_MS, QUARANTINE_BASE_MS * 2 ** exponent);
      const now = Number.isFinite(nowMs) ? nowMs : Date.now();
      quarantinedUntilMs = Math.max(quarantinedUntilMs ?? 0, now + delay);
    }
  }

  const nextEntry: TrackedEntry = {
    providerId: model.providerId,
    modelId: model.modelId,
    samples: [...previous.slice(1 - MODEL_HISTORY_LIMIT), measurement],
    ...(ewmaMs !== undefined ? { ewmaMs } : {}),
    failures,
    ...(quarantinedUntilMs !== undefined ? { quarantinedUntilMs } : {}),
  };
  Object.defineProperty(nextEntry, V2_MARKER, { value: true, enumerable: false });

  return [
    ...scoreboard.filter((entry) => !sameModel(entry, model)).slice(1 - SCOREBOARD_MODEL_LIMIT),
    nextEntry,
  ];
}

export type ModelStats = {
  sampleCount: number;
  successRate: number | undefined;
  errorRate: number | undefined;
  ttftMs: number | undefined;
  tokensPerSecond: number | undefined;
  ewmaMs?: number;
  failures?: number;
  quarantinedUntilMs?: number;
};

export function getModelStats(scoreboard: ModelScoreboard, model: RoleModelRef): ModelStats {
  const entry = scoreboard.find((item) => sameModel(item, model)) as TrackedEntry | undefined;
  const samples = entry?.samples ?? [];
  const successful = samples.filter(({ success }) => success);
  const mean = (key: "ttftMs" | "tokensPerSecond") => {
    const values = successful
      .map((sample) => metric(sample[key]))
      .filter((value) => value !== undefined);
    return values.length
      ? values.reduce((sum, value) => sum + value, 0) / values.length
      : undefined;
  };
  const base: ModelStats = {
    sampleCount: samples.length,
    successRate: samples.length ? successful.length / samples.length : undefined,
    errorRate: samples.length ? (samples.length - successful.length) / samples.length : undefined,
    ttftMs: mean("ttftMs"),
    tokensPerSecond: mean("tokensPerSecond"),
  };

  const ewmaMs = entry?.ewmaMs ?? ewmaFromSamples(samples);
  const failures = entry?.failures ?? trailingFailures(samples);
  const quarantinedUntilMs = entry?.quarantinedUntilMs;
  const enumerable = Boolean(entry?.[V2_MARKER]);
  const extras: Array<[keyof ModelStats, number | undefined]> = [
    ["ewmaMs", ewmaMs],
    ["failures", failures],
    ["quarantinedUntilMs", quarantinedUntilMs],
  ];
  for (const [key, value] of extras) {
    if (value === undefined) continue;
    Object.defineProperty(base, key, {
      value,
      enumerable,
      writable: true,
      configurable: true,
    });
  }
  return base;
}

type RankedModel<T extends RoleModelRef> = {
  model: T;
  tier: number;
  index: number;
};

/**
 * Order candidates: fast healthy -> untested -> slow -> non-quarantined failures -> quarantined.
 * Ties preserve input order.
 */
export function rankModels<T extends RoleModelRef>(
  models: readonly T[],
  scoreboard: ModelScoreboard,
  nowMs = Date.now(),
): T[] {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const ranked: RankedModel<T>[] = models.map((model, index) => {
    const stats = getModelStats(scoreboard, model);
    const quarantinedUntil = stats.quarantinedUntilMs ?? 0;
    const quarantined = quarantinedUntil > now;
    const failures = stats.failures ?? 0;
    let tier: number;
    if (quarantined) tier = 4;
    else if (failures > 0) tier = 3;
    else if (stats.sampleCount === 0) tier = 1;
    else if (stats.ewmaMs !== undefined && stats.ewmaMs > DEFAULT_SLOW_MS) tier = 2;
    else tier = 0;
    return { model, tier, index };
  });
  ranked.sort((a, b) => a.tier - b.tier || a.index - b.index);
  return ranked.map(({ model }) => model);
}
