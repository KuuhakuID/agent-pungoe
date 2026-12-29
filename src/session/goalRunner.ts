export const DEFAULT_GOAL_LIMITS = {
  maxIterations: 5,
  maxMutations: 20,
  checkpointEvery: 1,
  maxRepeatedFailures: 3,
} as const;

export type GoalRunConfig = {
  readonly goal: string;
  readonly maxIterations?: number;
  readonly maxMutations?: number;
  readonly checkpointEvery?: number;
  readonly maxRepeatedFailures?: number;
};

export type GoalStepContext = {
  readonly goal: string;
  readonly iteration: number;
  readonly totalMutations: number;
  readonly remainingMutations: number;
  readonly signal: AbortSignal;
};

export type GoalStepResult = {
  readonly done: boolean;
  readonly mutations?: number;
  readonly summary?: string;
};

export type GoalVerification = {
  readonly passed: boolean;
  readonly regression?: boolean;
  readonly failedTests?: readonly string[];
  readonly summary?: string;
};

export type GoalVerifyContext = {
  readonly goal: string;
  readonly iteration: number;
  readonly signal: AbortSignal;
};

export type GoalCheckpointContext = {
  readonly goal: string;
  readonly iteration: number;
  readonly label: string;
  readonly totalMutations: number;
};

export type GoalRollbackReason = "regression" | "repeated-failure" | "max-mutations" | "aborted";

export type GoalRollbackContext = {
  readonly goal: string;
  readonly iteration: number;
  readonly reason: GoalRollbackReason;
  readonly checkpointIteration?: number;
};

export type GoalRunnerHooks = {
  readonly step: (
    context: GoalStepContext,
  ) => GoalStepResult | void | Promise<GoalStepResult | void>;
  readonly verify?: (
    context: GoalVerifyContext,
  ) => GoalVerification | boolean | Promise<GoalVerification | boolean>;
  readonly checkpoint?: (context: GoalCheckpointContext) => void | Promise<void>;
  readonly rollback?: (context: GoalRollbackContext) => void | Promise<void>;
};

export type GoalOutcome =
  | "completed"
  | "max-iterations"
  | "max-mutations"
  | "regression"
  | "repeated-failure"
  | "aborted"
  | "error";

export type GoalIterationRecord = {
  readonly iteration: number;
  mutations: number;
  summary?: string;
  verification?: GoalVerification;
  checkpointed: boolean;
  rolledBack: boolean;
  error?: string;
};

export type GoalRunResult = {
  readonly outcome: GoalOutcome;
  readonly goal: string;
  readonly iterations: number;
  readonly mutations: number;
  readonly checkpoints: number;
  readonly rollbacks: number;
  readonly records: GoalIterationRecord[];
  readonly error?: string;
  readonly rollbackError?: string;
};

type ResolvedGoalConfig = {
  readonly goal: string;
  readonly maxIterations: number;
  readonly maxMutations: number;
  readonly checkpointEvery: number;
  readonly maxRepeatedFailures: number;
};

function positiveInteger(value: unknown, fallback: number, label: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
    throw new Error(`${label} must be a positive integer.`);
  return value;
}

function resolveConfig(config: GoalRunConfig): ResolvedGoalConfig {
  if (!config || typeof config !== "object") throw new Error("Goal configuration is required.");
  if (typeof config.goal !== "string" || !config.goal.trim())
    throw new Error("Goal description is required.");
  if (config.goal.length > 4000) throw new Error("Goal description is too long.");
  return {
    goal: config.goal.trim(),
    maxIterations: positiveInteger(
      config.maxIterations,
      DEFAULT_GOAL_LIMITS.maxIterations,
      "maxIterations",
    ),
    maxMutations: positiveInteger(
      config.maxMutations,
      DEFAULT_GOAL_LIMITS.maxMutations,
      "maxMutations",
    ),
    checkpointEvery: positiveInteger(
      config.checkpointEvery,
      DEFAULT_GOAL_LIMITS.checkpointEvery,
      "checkpointEvery",
    ),
    maxRepeatedFailures: positiveInteger(
      config.maxRepeatedFailures,
      DEFAULT_GOAL_LIMITS.maxRepeatedFailures,
      "maxRepeatedFailures",
    ),
  };
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/[\r\n]+/g, " ").slice(0, 500) || "Unknown goal runner error.";
}

function normalizeStepResult(value: unknown): GoalStepResult {
  if (value === undefined || value === null) return { done: false, mutations: 0 };
  if (typeof value !== "object" || Array.isArray(value))
    throw new Error("Goal step must return a result object.");
  const record = value as Record<string, unknown>;
  if (typeof record.done !== "boolean")
    throw new Error("Goal step result must include a boolean done field.");
  const mutations = record.mutations === undefined ? 0 : record.mutations;
  if (typeof mutations !== "number" || !Number.isSafeInteger(mutations) || mutations < 0)
    throw new Error("Goal step mutations must be a nonnegative integer.");
  if (record.summary !== undefined && typeof record.summary !== "string")
    throw new Error("Goal step summary must be a string.");
  return {
    done: record.done,
    mutations,
    ...(record.summary ? { summary: record.summary.slice(0, 1000) } : {}),
  };
}

function normalizeVerification(value: unknown): GoalVerification {
  if (typeof value === "boolean") return { passed: value };
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Goal verification hook must return a boolean or verification result.");
  const record = value as Record<string, unknown>;
  if (typeof record.passed !== "boolean")
    throw new Error("Goal verification result requires a boolean passed field.");
  if (record.regression !== undefined && typeof record.regression !== "boolean")
    throw new Error("Goal verification regression must be a boolean.");
  if (
    record.failedTests !== undefined &&
    (!Array.isArray(record.failedTests) ||
      record.failedTests.some((test) => typeof test !== "string"))
  )
    throw new Error("Goal verification failedTests must be an array of strings.");
  if (record.summary !== undefined && typeof record.summary !== "string")
    throw new Error("Goal verification summary must be a string.");
  return {
    passed: record.passed,
    ...(record.regression !== undefined ? { regression: record.regression } : {}),
    ...(Array.isArray(record.failedTests)
      ? { failedTests: record.failedTests.slice(0, 50) as string[] }
      : {}),
    ...(typeof record.summary === "string" ? { summary: record.summary.slice(0, 1000) } : {}),
  };
}

function failureFingerprint(verification: GoalVerification): string {
  if (verification.failedTests && verification.failedTests.length > 0)
    return `tests:${[...new Set(verification.failedTests)].sort().join("|")}`;
  if (verification.summary)
    return `summary:${verification.summary.replace(/\s+/g, " ").trim().toLowerCase().slice(0, 500)}`;
  return "verification-failed";
}

function validateHooks(hooks: GoalRunnerHooks): void {
  if (!hooks || typeof hooks !== "object") throw new Error("Goal runner hooks are required.");
  if (typeof hooks.step !== "function") throw new Error("Goal runner requires a step hook.");
  if (hooks.verify !== undefined && typeof hooks.verify !== "function")
    throw new Error("Goal runner verify hook must be a function.");
  if (hooks.checkpoint !== undefined && typeof hooks.checkpoint !== "function")
    throw new Error("Goal runner checkpoint hook must be a function.");
  if (hooks.rollback !== undefined && typeof hooks.rollback !== "function")
    throw new Error("Goal runner rollback hook must be a function.");
}

/**
 * Run a bounded `/goal` loop. The controller enforces iteration and mutation budgets,
 * takes milestone Shadow Git checkpoints, gates completion on verification tests, and
 * stops automatically on regressions or repeated failures.
 */
export async function runGoal(
  config: GoalRunConfig,
  hooks: GoalRunnerHooks,
  signal?: AbortSignal,
): Promise<GoalRunResult> {
  const resolved = resolveConfig(config);
  validateHooks(hooks);
  const effectiveSignal = signal ?? new AbortController().signal;
  const records: GoalIterationRecord[] = [];
  let totalMutations = 0;
  let checkpoints = 0;
  let rollbacks = 0;
  let lastCheckpointIteration: number | undefined;
  let rollbackError: string | undefined;
  let lastFailureFingerprint: string | undefined;
  let consecutiveFailures = 0;

  const finish = (outcome: GoalOutcome, error?: string): GoalRunResult => ({
    outcome,
    goal: resolved.goal,
    iterations: records.length,
    mutations: totalMutations,
    checkpoints,
    rollbacks,
    records,
    ...(error !== undefined ? { error } : {}),
    ...(rollbackError !== undefined ? { rollbackError } : {}),
  });

  const rollback = async (iteration: number, reason: GoalRollbackReason): Promise<void> => {
    if (!hooks.rollback) return;
    try {
      await hooks.rollback({
        goal: resolved.goal,
        iteration,
        reason,
        ...(lastCheckpointIteration !== undefined
          ? { checkpointIteration: lastCheckpointIteration }
          : {}),
      });
      rollbacks += 1;
      const latest = records[records.length - 1];
      if (latest) latest.rolledBack = true;
      if (lastCheckpointIteration !== undefined) {
        const checkpointRecord = records.find(
          (record) => record.iteration === lastCheckpointIteration,
        );
        if (checkpointRecord) checkpointRecord.rolledBack = true;
      }
    } catch (error) {
      rollbackError = errorMessage(error);
    }
  };

  const recordFailure = (fingerprint: string): boolean => {
    if (lastFailureFingerprint === fingerprint) consecutiveFailures += 1;
    else {
      lastFailureFingerprint = fingerprint;
      consecutiveFailures = 1;
    }
    return consecutiveFailures >= resolved.maxRepeatedFailures;
  };

  const resetFailures = () => {
    lastFailureFingerprint = undefined;
    consecutiveFailures = 0;
  };

  for (let iteration = 1; iteration <= resolved.maxIterations; iteration++) {
    if (effectiveSignal.aborted) {
      if (totalMutations > 0 || lastCheckpointIteration !== undefined)
        await rollback(iteration, "aborted");
      return finish("aborted");
    }
    if (totalMutations >= resolved.maxMutations) {
      await rollback(iteration, "max-mutations");
      return finish("max-mutations");
    }
    const record: GoalIterationRecord = {
      iteration,
      mutations: 0,
      checkpointed: false,
      rolledBack: false,
    };
    records.push(record);

    let returned: unknown;
    try {
      returned = await hooks.step({
        goal: resolved.goal,
        iteration,
        totalMutations,
        remainingMutations: resolved.maxMutations - totalMutations,
        signal: effectiveSignal,
      });
    } catch (error) {
      if (effectiveSignal.aborted) {
        if (totalMutations > 0 || lastCheckpointIteration !== undefined)
          await rollback(iteration, "aborted");
        return finish("aborted");
      }
      const message = errorMessage(error);
      record.error = message;
      if (recordFailure(`step:${message}`)) {
        await rollback(iteration, "repeated-failure");
        return finish("repeated-failure");
      }
      continue;
    }
    if (effectiveSignal.aborted) {
      if (totalMutations > 0 || lastCheckpointIteration !== undefined)
        await rollback(iteration, "aborted");
      return finish("aborted");
    }
    let stepResult: GoalStepResult;
    try {
      stepResult = normalizeStepResult(returned);
    } catch (error) {
      const message = errorMessage(error);
      record.error = message;
      return finish("error", message);
    }
    const stepMutations = stepResult.mutations ?? 0;
    record.mutations = stepMutations;
    if (stepResult.summary) record.summary = stepResult.summary;
    totalMutations += stepMutations;
    if (totalMutations > resolved.maxMutations) {
      await rollback(iteration, "max-mutations");
      return finish("max-mutations");
    }
    if (effectiveSignal.aborted) {
      await rollback(iteration, "aborted");
      return finish("aborted");
    }

    if (hooks.checkpoint && iteration % resolved.checkpointEvery === 0) {
      try {
        await hooks.checkpoint({
          goal: resolved.goal,
          iteration,
          label: `goal iteration ${iteration}`,
          totalMutations,
        });
        record.checkpointed = true;
        checkpoints += 1;
        lastCheckpointIteration = iteration;
      } catch (error) {
        const message = errorMessage(error);
        record.error = message;
        return finish("error", `Shadow Git checkpoint failed: ${message}`);
      }
    }
    if (effectiveSignal.aborted) {
      await rollback(iteration, "aborted");
      return finish("aborted");
    }

    if (hooks.verify) {
      let verification: GoalVerification;
      try {
        verification = normalizeVerification(
          await hooks.verify({
            goal: resolved.goal,
            iteration,
            signal: effectiveSignal,
          }),
        );
      } catch (error) {
        if (effectiveSignal.aborted) {
          await rollback(iteration, "aborted");
          return finish("aborted");
        }
        verification = {
          passed: false,
          summary: `Verification hook failed: ${errorMessage(error)}`,
        };
      }
      record.verification = verification;
      if (effectiveSignal.aborted) {
        await rollback(iteration, "aborted");
        return finish("aborted");
      }
      if (verification.regression === true) {
        await rollback(iteration, "regression");
        return finish("regression");
      }
      if (!verification.passed) {
        if (recordFailure(failureFingerprint(verification))) {
          await rollback(iteration, "repeated-failure");
          return finish("repeated-failure");
        }
        continue;
      }
      resetFailures();
    }

    if (stepResult.done === true) return finish("completed");
  }

  return finish("max-iterations");
}

export class GoalRunner {
  readonly #config: GoalRunConfig;
  readonly #hooks: GoalRunnerHooks;

  constructor(config: GoalRunConfig, hooks: GoalRunnerHooks) {
    this.#config = config;
    this.#hooks = hooks;
  }

  run(signal?: AbortSignal): Promise<GoalRunResult> {
    return runGoal(this.#config, this.#hooks, signal);
  }
}
