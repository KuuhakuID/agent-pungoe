import type { RoleModelRef } from "./sovereignSettings";

export type ModelSample = Readonly<{ success: boolean; ttftMs?: number; tokensPerSecond?: number }>;
export type ModelScoreboard = readonly Readonly<{
  providerId: string;
  modelId: string;
  samples: readonly ModelSample[];
}>[];

export const MODEL_HISTORY_LIMIT = 32;
export const SCOREBOARD_MODEL_LIMIT = 128;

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

export function recordModelSample(
  scoreboard: ModelScoreboard,
  model: RoleModelRef,
  sample: ModelSample,
): ModelScoreboard {
  const previous = scoreboard.find((entry) => sameModel(entry, model))?.samples ?? [];
  const measurement: ModelSample = sample.success
    ? {
        success: true,
        ttftMs: metric(sample.ttftMs),
        tokensPerSecond: metric(sample.tokensPerSecond),
      }
    : { success: false };
  return [
    ...scoreboard.filter((entry) => !sameModel(entry, model)).slice(1 - SCOREBOARD_MODEL_LIMIT),
    {
      providerId: model.providerId,
      modelId: model.modelId,
      samples: [...previous.slice(1 - MODEL_HISTORY_LIMIT), measurement],
    },
  ];
}

export function getModelStats(scoreboard: ModelScoreboard, model: RoleModelRef) {
  const samples = scoreboard.find((entry) => sameModel(entry, model))?.samples ?? [];
  const successful = samples.filter(({ success }) => success);
  const mean = (key: "ttftMs" | "tokensPerSecond") => {
    const values = successful
      .map((sample) => metric(sample[key]))
      .filter((value) => value !== undefined);
    return values.length
      ? values.reduce((sum, value) => sum + value, 0) / values.length
      : undefined;
  };
  return {
    sampleCount: samples.length,
    successRate: samples.length ? successful.length / samples.length : undefined,
    errorRate: samples.length ? (samples.length - successful.length) / samples.length : undefined,
    ttftMs: mean("ttftMs"),
    tokensPerSecond: mean("tokensPerSecond"),
  };
}
