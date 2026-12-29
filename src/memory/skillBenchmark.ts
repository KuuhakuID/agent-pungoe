/**
 * Skill Benchmark Harness (#84): deterministic fixture benchmark comparing pass rate and
 * retries with and without a skill.
 *
 * Pure browser-safe TypeScript (no Node imports, no external calls). Every fixture is run
 * twice in deterministic order — baseline (`withSkill: false`) then with-skill
 * (`withSkill: true`) — through an injected solver. Attempts are bounded by
 * `maxAttempts` / `maxRetries`; retries are `attempts - 1`.
 */

export const DEFAULT_BENCHMARK_MAX_ATTEMPTS = 3;
export const MAX_BENCHMARK_ATTEMPTS = 20;
export const MAX_BENCHMARK_FIXTURES = 500;
export const MAX_BENCHMARK_ERROR_CHARS = 500;

export type SkillBenchmarkErrorCode =
  | "invalid_fixtures"
  | "invalid_fixture"
  | "duplicate_fixture_id"
  | "invalid_max_attempts"
  | "invalid_options"
  | "missing_solver"
  | "aborted";

export class SkillBenchmarkError extends Error {
  readonly code: SkillBenchmarkErrorCode;

  constructor(code: SkillBenchmarkErrorCode, message: string) {
    super(message);
    this.name = "SkillBenchmarkError";
    this.code = code;
  }
}

export type SkillBenchmarkMode = "baseline" | "with-skill";

export type SkillBenchmarkFixture = {
  id: string;
  prompt: string;
  expected?: string;
  checks?: readonly string[];
  maxAttempts?: number;
  maxRetries?: number;
  metadata?: Record<string, unknown>;
};

export type SkillBenchmarkContext = {
  /** The fixture being attempted (alias `fixture`). */
  case: SkillBenchmarkFixture;
  fixture: SkillBenchmarkFixture;
  withSkill: boolean;
  mode: SkillBenchmarkMode;
  /** 1-based attempt number. */
  attempt: number;
  maxAttempts: number;
  signal?: AbortSignal;
};

export type SkillBenchmarkAttemptResult = {
  ok: boolean;
  retries?: number;
  output?: string;
  error?: string;
};

export type SkillBenchmarkSolverResult = SkillBenchmarkAttemptResult | boolean;

export type SkillBenchmarkSolver = (
  fixture: SkillBenchmarkFixture,
  context: SkillBenchmarkContext,
) => SkillBenchmarkSolverResult | Promise<SkillBenchmarkSolverResult>;

/** Alias kept for callers that name the injected executor `runCase`. */
export type SkillBenchmarkExecutor = SkillBenchmarkSolver;

export type SkillBenchmarkOptions = {
  solver?: SkillBenchmarkSolver;
  solve?: SkillBenchmarkSolver;
  runCase?: SkillBenchmarkSolver;
  executor?: SkillBenchmarkSolver;
  runner?: SkillBenchmarkSolver;
  maxAttempts?: number;
  maxRetries?: number;
  signal?: AbortSignal;
};

export type SkillBenchmarkRunOptions = SkillBenchmarkOptions | SkillBenchmarkSolver;

export type SkillBenchmarkAttempt = {
  attempt: number;
  ok: boolean;
  output?: string;
  error?: string;
};

export type SkillBenchmarkCaseResult = {
  id: string;
  fixtureId: string;
  prompt: string;
  withSkill: boolean;
  mode: SkillBenchmarkMode;
  ok: boolean;
  /** Alias of `ok`. */
  passed: boolean;
  attempts: number;
  retries: number;
  maxAttempts: number;
  output?: string;
  error?: string;
  history: SkillBenchmarkAttempt[];
  /** Alias of `history`. */
  attemptsDetail: SkillBenchmarkAttempt[];
};

export type SkillBenchmarkFixtureResult = {
  id: string;
  prompt: string;
  baseline: SkillBenchmarkCaseResult;
  withSkill: SkillBenchmarkCaseResult;
  baselineOk: boolean;
  withSkillOk: boolean;
  baselineAttempts: number;
  withSkillAttempts: number;
  baselineRetries: number;
  withSkillRetries: number;
  /** Positive when the skill used fewer attempts than baseline. */
  attemptsSaved: number;
  /** Positive when the skill used fewer retries than baseline. */
  retriesSaved: number;
  improved: boolean;
};

export type SkillBenchmarkVerdict = "improved" | "regressed" | "neutral" | "empty";

export type SkillBenchmarkSummary = {
  /** True when the benchmark contains at least one fixture. */
  ok: boolean;
  total: number;
  fixtureCount: number;
  totalCases: number;
  baselinePassed: number;
  withSkillPassed: number;
  baselinePassRate: number;
  withSkillPassRate: number;
  delta: number;
  /** Total attempts across all baseline cases. */
  baselineAttempts: number;
  withSkillAttempts: number;
  baselineTotalAttempts: number;
  withSkillTotalAttempts: number;
  baselineAverageAttempts: number;
  withSkillAverageAttempts: number;
  baselineAvgAttempts: number;
  withSkillAvgAttempts: number;
  /** Total retries across all baseline cases (alias `baselineTotalRetries`). */
  baselineRetries: number;
  withSkillRetries: number;
  baselineTotalRetries: number;
  withSkillTotalRetries: number;
  baselineAverageRetries: number;
  withSkillAverageRetries: number;
  baselineAvgRetries: number;
  withSkillAvgRetries: number;
  /** `withSkill - baseline`; negative means the skill needed fewer retries. */
  retriesDelta: number;
  retriesSaved: number;
  improved: boolean;
  verdict: SkillBenchmarkVerdict;
};

export type SkillBenchmarkReport = SkillBenchmarkSummary & {
  fixtures: SkillBenchmarkFixtureResult[];
  results: SkillBenchmarkFixtureResult[];
  cases: SkillBenchmarkCaseResult[];
  baselineCases: SkillBenchmarkCaseResult[];
  withSkillCases: SkillBenchmarkCaseResult[];
  summary: SkillBenchmarkSummary;
};

export type SkillBenchmarkSideStats = {
  ok: boolean;
  total: number;
  passed: number;
  failed: number;
  passRate: number;
  attempts: number;
  retries: number;
  averageAttempts: number;
  averageRetries: number;
};

export type SkillBenchmarkComparison = {
  ok: boolean;
  baseline: SkillBenchmarkSideStats;
  withSkill: SkillBenchmarkSideStats;
  baselinePassRate: number;
  withSkillPassRate: number;
  delta: number;
  baselineAttempts: number;
  withSkillAttempts: number;
  baselineRetries: number;
  withSkillRetries: number;
  baselineTotalRetries: number;
  withSkillTotalRetries: number;
  retriesDelta: number;
  retriesSaved: number;
  baselineAverageAttempts: number;
  withSkillAverageAttempts: number;
  baselineAverageRetries: number;
  withSkillAverageRetries: number;
  improved: boolean;
  verdict: SkillBenchmarkVerdict;
};

type NormalizedAttempt = {
  ok: boolean;
  retries?: number;
  output?: string;
  error?: string;
};

type ValidatedFixture = {
  id: string;
  prompt: string;
  maxAttempts: number;
  raw: SkillBenchmarkFixture;
};

type SummaryInput =
  | SkillBenchmarkFixtureResult[]
  | SkillBenchmarkCaseResult[]
  | SkillBenchmarkReport
  | {
      results?: unknown;
      fixtures?: unknown;
      cases?: unknown;
    }
  | SkillBenchmarkSummary
  | null
  | undefined;

const CASE_DEFAULT_ATTEMPTS = 1;

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function isAbortLike(error: unknown): boolean {
  if (!isObject(error)) return false;
  return error.name === "AbortError" || error.name === "TimeoutError";
}

function boundedError(value: unknown): string {
  const raw =
    value instanceof Error ? value.message : typeof value === "string" ? value : String(value);
  const clean = raw.replace(/[\r\n]+/g, " ").trim();
  if (clean.length <= MAX_BENCHMARK_ERROR_CHARS) return clean || "Solver failed.";
  return `${clean.slice(0, MAX_BENCHMARK_ERROR_CHARS - 1).trimEnd()}…`;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal && signal.aborted) {
    throw new SkillBenchmarkError("aborted", "Skill benchmark was aborted.");
  }
}

function assertValidMaxAttempts(value: unknown, label: string): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    Math.floor(value) !== value ||
    value < 1 ||
    value > MAX_BENCHMARK_ATTEMPTS
  ) {
    throw new SkillBenchmarkError(
      "invalid_max_attempts",
      `${label} must be an integer between 1 and ${MAX_BENCHMARK_ATTEMPTS}.`,
    );
  }
  return value;
}

function assertValidMaxRetries(value: unknown, label: string): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    Math.floor(value) !== value ||
    value < 0 ||
    value > MAX_BENCHMARK_ATTEMPTS - 1
  ) {
    throw new SkillBenchmarkError(
      "invalid_max_attempts",
      `${label} must be an integer between 0 and ${MAX_BENCHMARK_ATTEMPTS - 1}.`,
    );
  }
  return value;
}

function validateFixtures(fixtures: unknown, defaultMaxAttempts: number): ValidatedFixture[] {
  if (!Array.isArray(fixtures)) {
    throw new SkillBenchmarkError("invalid_fixtures", "Benchmark fixtures must be an array.");
  }
  if (fixtures.length > MAX_BENCHMARK_FIXTURES) {
    throw new SkillBenchmarkError(
      "invalid_fixtures",
      `Benchmark fixtures cannot exceed ${MAX_BENCHMARK_FIXTURES} entries.`,
    );
  }
  const seen = new Set<string>();
  const validated: ValidatedFixture[] = [];
  for (let index = 0; index < fixtures.length; index += 1) {
    const raw = fixtures[index] as unknown;
    if (!isObject(raw)) {
      throw new SkillBenchmarkError(
        "invalid_fixture",
        `Fixture at index ${index} must be an object with id and prompt.`,
      );
    }
    const idValue = raw.id;
    if (typeof idValue !== "string" || !idValue.trim()) {
      throw new SkillBenchmarkError(
        "invalid_fixture",
        `Fixture at index ${index} requires a non-empty string id.`,
      );
    }
    const id = idValue.trim();
    const promptValue = raw.prompt;
    if (typeof promptValue !== "string" || !promptValue.trim()) {
      throw new SkillBenchmarkError(
        "invalid_fixture",
        `Fixture "${id}" requires a non-empty string prompt.`,
      );
    }
    if (raw.expected !== undefined && typeof raw.expected !== "string") {
      throw new SkillBenchmarkError(
        "invalid_fixture",
        `Fixture "${id}" has an invalid expected value; expected must be a string.`,
      );
    }
    if (raw.checks !== undefined) {
      if (!Array.isArray(raw.checks) || raw.checks.some((check) => typeof check !== "string")) {
        throw new SkillBenchmarkError(
          "invalid_fixture",
          `Fixture "${id}" has invalid checks; checks must be an array of strings.`,
        );
      }
    }
    if (seen.has(id)) {
      throw new SkillBenchmarkError("duplicate_fixture_id", `Duplicate fixture id "${id}".`);
    }
    seen.add(id);
    let maxAttempts = defaultMaxAttempts;
    if (raw.maxAttempts !== undefined) {
      maxAttempts = assertValidMaxAttempts(raw.maxAttempts, `Fixture "${id}" maxAttempts`);
    } else if (raw.maxRetries !== undefined) {
      const maxRetries = assertValidMaxRetries(raw.maxRetries, `Fixture "${id}" maxRetries`);
      maxAttempts = maxRetries + 1;
    }
    if (raw.maxRetries !== undefined && raw.maxAttempts !== undefined) {
      assertValidMaxRetries(raw.maxRetries, `Fixture "${id}" maxRetries`);
    }
    const fixture: SkillBenchmarkFixture = {
      ...(raw as unknown as SkillBenchmarkFixture),
      id,
      prompt: promptValue,
    };
    validated.push({ id, prompt: promptValue, maxAttempts, raw: fixture });
  }
  return validated;
}

function resolveSolver(
  options: SkillBenchmarkRunOptions | undefined,
  solverArg?: SkillBenchmarkSolver,
): SkillBenchmarkSolver | undefined {
  if (typeof solverArg === "function") return solverArg;
  if (typeof options === "function") return options;
  if (!options || typeof options !== "object") return undefined;
  return options.solver ?? options.solve ?? options.runCase ?? options.executor ?? options.runner;
}

function normalizeSolverResult(raw: unknown): NormalizedAttempt {
  if (typeof raw === "boolean") return { ok: raw };
  if (isObject(raw)) {
    if (typeof raw.ok !== "boolean") {
      return { ok: false, error: "Solver returned a result without a boolean ok field." };
    }
    const out: NormalizedAttempt = { ok: raw.ok };
    if (typeof raw.retries === "number" && Number.isFinite(raw.retries)) {
      out.retries = Math.max(0, Math.floor(raw.retries));
    }
    if (typeof raw.output === "string") out.output = raw.output;
    if (typeof raw.error === "string" && raw.error.trim()) out.error = boundedError(raw.error);
    return out;
  }
  return { ok: false, error: "Solver returned no result." };
}

async function runCase(
  fixture: ValidatedFixture,
  withSkill: boolean,
  solver: SkillBenchmarkSolver,
  signal: AbortSignal | undefined,
): Promise<SkillBenchmarkCaseResult> {
  const mode: SkillBenchmarkMode = withSkill ? "with-skill" : "baseline";
  const history: SkillBenchmarkAttempt[] = [];
  let lastResult: NormalizedAttempt | undefined;
  let reportedRetries = 0;
  let loopAttempts = 0;

  for (let attempt = 1; attempt <= fixture.maxAttempts; attempt += 1) {
    throwIfAborted(signal);
    loopAttempts = attempt;
    const context: SkillBenchmarkContext = {
      case: fixture.raw,
      fixture: fixture.raw,
      withSkill,
      mode,
      attempt,
      maxAttempts: fixture.maxAttempts,
      ...(signal ? { signal } : {}),
    };
    let raw: SkillBenchmarkSolverResult;
    try {
      raw = await solver(fixture.raw, context);
    } catch (error) {
      if (signal?.aborted || isAbortLike(error)) {
        throw new SkillBenchmarkError("aborted", "Skill benchmark was aborted.");
      }
      const message = boundedError(error);
      history.push({ attempt, ok: false, error: message });
      lastResult = { ok: false, error: message };
      continue;
    }
    throwIfAborted(signal);
    const normalized = normalizeSolverResult(raw);
    if (!normalized.ok && !normalized.error) {
      normalized.error = `Attempt ${attempt} failed.`;
    }
    const record: SkillBenchmarkAttempt = {
      attempt,
      ok: normalized.ok,
      ...(normalized.output !== undefined ? { output: normalized.output } : {}),
      ...(normalized.error !== undefined ? { error: normalized.error } : {}),
    };
    history.push(record);
    lastResult = normalized;
    if (normalized.retries !== undefined) {
      reportedRetries = Math.max(reportedRetries, normalized.retries);
    }
    if (normalized.ok) break;
  }

  const passed = lastResult?.ok === true;
  const clampedReported = Math.min(fixture.maxAttempts - 1, reportedRetries);
  const retries = Math.max(loopAttempts - 1, clampedReported);
  const attempts = Math.min(fixture.maxAttempts, Math.max(loopAttempts, retries + 1));
  const output = lastResult?.output;
  const error = passed ? undefined : (lastResult?.error ?? "Failed after maximum attempts.");
  return {
    id: fixture.id,
    fixtureId: fixture.id,
    prompt: fixture.prompt,
    withSkill,
    mode,
    ok: passed,
    passed,
    attempts,
    retries,
    maxAttempts: fixture.maxAttempts,
    ...(output !== undefined ? { output } : {}),
    ...(error !== undefined ? { error } : {}),
    history,
    attemptsDetail: history,
  };
}

function fixtureImproved(
  baseline: SkillBenchmarkCaseResult,
  withSkill: SkillBenchmarkCaseResult,
): boolean {
  if (baseline.ok !== withSkill.ok) return withSkill.ok;
  if (withSkill.ok && baseline.ok) {
    return (
      withSkill.retries < baseline.retries ||
      (withSkill.retries === baseline.retries && withSkill.attempts < baseline.attempts)
    );
  }
  return false;
}

function buildFixtureResult(
  baseline: SkillBenchmarkCaseResult,
  withSkill: SkillBenchmarkCaseResult,
): SkillBenchmarkFixtureResult {
  return {
    id: baseline.id,
    prompt: baseline.prompt,
    baseline,
    withSkill,
    baselineOk: baseline.ok,
    withSkillOk: withSkill.ok,
    baselineAttempts: baseline.attempts,
    withSkillAttempts: withSkill.attempts,
    baselineRetries: baseline.retries,
    withSkillRetries: withSkill.retries,
    attemptsSaved: baseline.attempts - withSkill.attempts,
    retriesSaved: baseline.retries - withSkill.retries,
    improved: fixtureImproved(baseline, withSkill),
  };
}

function emptySummary(): SkillBenchmarkSummary {
  return {
    ok: false,
    total: 0,
    fixtureCount: 0,
    totalCases: 0,
    baselinePassed: 0,
    withSkillPassed: 0,
    baselinePassRate: 0,
    withSkillPassRate: 0,
    delta: 0,
    baselineAttempts: 0,
    withSkillAttempts: 0,
    baselineTotalAttempts: 0,
    withSkillTotalAttempts: 0,
    baselineAverageAttempts: 0,
    withSkillAverageAttempts: 0,
    baselineAvgAttempts: 0,
    withSkillAvgAttempts: 0,
    baselineRetries: 0,
    withSkillRetries: 0,
    baselineTotalRetries: 0,
    withSkillTotalRetries: 0,
    baselineAverageRetries: 0,
    withSkillAverageRetries: 0,
    baselineAvgRetries: 0,
    withSkillAvgRetries: 0,
    retriesDelta: 0,
    retriesSaved: 0,
    improved: false,
    verdict: "empty",
  };
}

function isFixtureResultLike(value: unknown): value is SkillBenchmarkFixtureResult {
  if (!isObject(value)) return false;
  return (
    isObject(value.baseline) &&
    isObject(value.withSkill) &&
    typeof value.baseline.ok === "boolean" &&
    typeof value.withSkill.ok === "boolean"
  );
}

function isCaseResultLike(value: unknown): value is SkillBenchmarkCaseResult {
  if (!isObject(value)) return false;
  if (typeof value.ok !== "boolean") return false;
  return typeof value.withSkill === "boolean" || typeof value.mode === "string";
}

function safeCount(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return fallback;
  return value;
}

function caseAttemptsAndRetries(value: Record<string, unknown>): {
  attempts: number;
  retries: number;
} {
  const retries = Math.floor(safeCount(value.retries, 0));
  const attempts = Math.max(retries + 1, Math.floor(safeCount(value.attempts, retries + 1)));
  return { attempts, retries };
}

function summarizePairs(
  pairs: ReadonlyArray<{ baseline: SkillBenchmarkCaseResult; withSkill: SkillBenchmarkCaseResult }>,
): SkillBenchmarkSummary {
  const total = pairs.length;
  if (total === 0) return emptySummary();
  let baselinePassed = 0;
  let withSkillPassed = 0;
  let baselineAttempts = 0;
  let withSkillAttempts = 0;
  let baselineRetries = 0;
  let withSkillRetries = 0;
  for (const pair of pairs) {
    if (pair.baseline.ok) baselinePassed += 1;
    if (pair.withSkill.ok) withSkillPassed += 1;
    baselineAttempts += Math.max(CASE_DEFAULT_ATTEMPTS, safeCount(pair.baseline.attempts, 1));
    withSkillAttempts += Math.max(CASE_DEFAULT_ATTEMPTS, safeCount(pair.withSkill.attempts, 1));
    baselineRetries += Math.max(0, safeCount(pair.baseline.retries, 0));
    withSkillRetries += Math.max(0, safeCount(pair.withSkill.retries, 0));
  }
  const baselinePassRate = baselinePassed / total;
  const withSkillPassRate = withSkillPassed / total;
  const delta = withSkillPassRate - baselinePassRate;
  const improved =
    withSkillPassRate > baselinePassRate ||
    (withSkillPassRate === baselinePassRate &&
      withSkillPassed > 0 &&
      withSkillRetries < baselineRetries);
  const regressed =
    withSkillPassRate < baselinePassRate ||
    (withSkillPassRate === baselinePassRate &&
      withSkillPassed > 0 &&
      withSkillRetries > baselineRetries);
  const verdict: SkillBenchmarkVerdict = improved
    ? "improved"
    : regressed
      ? "regressed"
      : "neutral";
  const baselineAverageAttempts = baselineAttempts / total;
  const withSkillAverageAttempts = withSkillAttempts / total;
  const baselineAverageRetries = baselineRetries / total;
  const withSkillAverageRetries = withSkillRetries / total;
  const retriesDelta = withSkillRetries - baselineRetries;
  return {
    ok: true,
    total,
    fixtureCount: total,
    totalCases: total * 2,
    baselinePassed,
    withSkillPassed,
    baselinePassRate,
    withSkillPassRate,
    delta,
    baselineAttempts,
    withSkillAttempts,
    baselineTotalAttempts: baselineAttempts,
    withSkillTotalAttempts: withSkillAttempts,
    baselineAverageAttempts,
    withSkillAverageAttempts,
    baselineAvgAttempts: baselineAverageAttempts,
    withSkillAvgAttempts: withSkillAverageAttempts,
    baselineRetries,
    withSkillRetries,
    baselineTotalRetries: baselineRetries,
    withSkillTotalRetries: withSkillRetries,
    baselineAverageRetries,
    withSkillAverageRetries,
    baselineAvgRetries: baselineAverageRetries,
    withSkillAvgRetries: withSkillAverageRetries,
    retriesDelta,
    retriesSaved: baselineRetries - withSkillRetries,
    improved,
    verdict,
  };
}

function findPairArray(input: unknown): unknown[] | undefined {
  if (Array.isArray(input)) return input;
  if (!isObject(input)) return undefined;
  if (Array.isArray(input.fixtures)) return input.fixtures;
  if (Array.isArray(input.results)) return input.results;
  if (Array.isArray(input.cases)) return input.cases;
  return undefined;
}

function pairKey(id: unknown, index: number): string {
  return typeof id === "string" && id ? id : `fixture-${index}`;
}

function extractPairs(input: unknown): Array<{
  baseline: SkillBenchmarkCaseResult;
  withSkill: SkillBenchmarkCaseResult;
}> {
  const entries = findPairArray(input);
  if (!entries) return [];
  if (entries.length === 0) return [];
  if (entries.some((entry) => isFixtureResultLike(entry))) {
    const pairs: Array<{
      baseline: SkillBenchmarkCaseResult;
      withSkill: SkillBenchmarkCaseResult;
    }> = [];
    for (const entry of entries) {
      if (!isFixtureResultLike(entry)) continue;
      pairs.push({ baseline: entry.baseline, withSkill: entry.withSkill });
    }
    return pairs;
  }
  if (entries.some((entry) => isCaseResultLike(entry))) {
    const byId = new Map<
      string,
      { baseline?: SkillBenchmarkCaseResult; withSkill?: SkillBenchmarkCaseResult }
    >();
    entries.forEach((entry, index) => {
      if (!isCaseResultLike(entry)) return;
      const record = entry as unknown as Record<string, unknown>;
      const baseId = record.fixtureId ?? record.id;
      const key = pairKey(baseId, index);
      const bucket = byId.get(key) ?? {};
      const withSkill =
        typeof record.withSkill === "boolean" ? record.withSkill : record.mode === "with-skill";
      if (withSkill) bucket.withSkill = entry;
      else bucket.baseline = entry;
      byId.set(key, bucket);
    });
    const pairs: Array<{
      baseline: SkillBenchmarkCaseResult;
      withSkill: SkillBenchmarkCaseResult;
    }> = [];
    for (const bucket of byId.values()) {
      if (bucket.baseline && bucket.withSkill) {
        pairs.push({ baseline: bucket.baseline, withSkill: bucket.withSkill });
      }
    }
    return pairs;
  }
  return [];
}

function coercePairList(input: unknown): Array<{
  baseline: SkillBenchmarkCaseResult;
  withSkill: SkillBenchmarkCaseResult;
}> {
  const pairs = extractPairs(input);
  return pairs;
}

/**
 * Summarize benchmark fixture results (or a full report / flat case list). Empty results
 * return a safe zero summary with `total: 0` and `ok: false`.
 */
export function summarizeBenchmark(results: SummaryInput | unknown): SkillBenchmarkSummary {
  if (results === null || results === undefined) return emptySummary();
  if (Array.isArray(results) || isObject(results)) {
    const pairs = coercePairList(results);
    if (pairs.length > 0) return summarizePairs(pairs);
    if (isSummaryLike(results)) return coerceSummary(results);
    return emptySummary();
  }
  throw new SkillBenchmarkError(
    "invalid_options",
    "Benchmark results must be an array, report, or summary object.",
  );
}

function isSummaryLike(value: unknown): value is SkillBenchmarkSummary {
  if (!isObject(value)) return false;
  return (
    typeof value.total === "number" &&
    typeof value.baselinePassRate === "number" &&
    typeof value.withSkillPassRate === "number" &&
    typeof value.baselineRetries === "number" &&
    typeof value.withSkillRetries === "number"
  );
}

function coerceSummary(value: unknown): SkillBenchmarkSummary {
  if (isSummaryLike(value)) {
    // Re-normalize derived fields so hand-built summaries are still consistent.
    const total = Math.max(0, Math.floor(value.total));
    if (total === 0) return emptySummary();
    const baselinePassRate = value.baselinePassRate;
    const withSkillPassRate = value.withSkillPassRate;
    const baselinePassed = safeCount(value.baselinePassed, Math.round(baselinePassRate * total));
    const withSkillPassed = safeCount(value.withSkillPassed, Math.round(withSkillPassRate * total));
    const baselineRetries = safeCount(value.baselineTotalRetries ?? value.baselineRetries, 0);
    const withSkillRetries = safeCount(value.withSkillTotalRetries ?? value.withSkillRetries, 0);
    const baselineAttempts = safeCount(
      value.baselineTotalAttempts ?? value.baselineAttempts,
      baselineRetries + total,
    );
    const withSkillAttempts = safeCount(
      value.withSkillTotalAttempts ?? value.withSkillAttempts,
      withSkillRetries + total,
    );
    const delta = withSkillPassRate - baselinePassRate;
    const improved =
      withSkillPassRate > baselinePassRate ||
      (withSkillPassRate === baselinePassRate &&
        withSkillPassed > 0 &&
        withSkillRetries < baselineRetries);
    const regressed =
      withSkillPassRate < baselinePassRate ||
      (withSkillPassRate === baselinePassRate &&
        withSkillPassed > 0 &&
        withSkillRetries > baselineRetries);
    return {
      ok: true,
      total,
      fixtureCount: total,
      totalCases: total * 2,
      baselinePassed,
      withSkillPassed,
      baselinePassRate,
      withSkillPassRate,
      delta,
      baselineAttempts,
      withSkillAttempts,
      baselineTotalAttempts: baselineAttempts,
      withSkillTotalAttempts: withSkillAttempts,
      baselineAverageAttempts: baselineAttempts / total,
      withSkillAverageAttempts: withSkillAttempts / total,
      baselineAvgAttempts: baselineAttempts / total,
      withSkillAvgAttempts: withSkillAttempts / total,
      baselineRetries,
      withSkillRetries,
      baselineTotalRetries: baselineRetries,
      withSkillTotalRetries: withSkillRetries,
      baselineAverageRetries: baselineRetries / total,
      withSkillAverageRetries: withSkillRetries / total,
      baselineAvgRetries: baselineRetries / total,
      withSkillAvgRetries: withSkillRetries / total,
      retriesDelta: withSkillRetries - baselineRetries,
      retriesSaved: baselineRetries - withSkillRetries,
      improved,
      verdict: improved ? "improved" : regressed ? "regressed" : "neutral",
    };
  }
  if (
    isObject(value) &&
    typeof value.baseline === "object" &&
    typeof value.withSkill === "object"
  ) {
    return summarizeBenchmark([value as unknown]);
  }
  return summarizeBenchmark(value);
}

/**
 * Run every fixture twice (baseline then with-skill) in input order. Invalid fixtures and
 * options reject with `SkillBenchmarkError`; an already-aborted signal rejects with
 * `code: "aborted"`. Empty fixtures resolve to a zero report with `ok: false`.
 */
export async function runSkillBenchmark(
  fixtures: readonly SkillBenchmarkFixture[],
  options?: SkillBenchmarkRunOptions,
  solverArg?: SkillBenchmarkSolver,
): Promise<SkillBenchmarkReport> {
  if (
    options !== undefined &&
    options !== null &&
    typeof options !== "function" &&
    !isObject(options)
  ) {
    throw new SkillBenchmarkError(
      "invalid_options",
      "Benchmark options must be an object or a solver function.",
    );
  }
  const optionRecord: SkillBenchmarkOptions = options && typeof options === "object" ? options : {};
  let defaultMaxAttempts = DEFAULT_BENCHMARK_MAX_ATTEMPTS;
  if (optionRecord.maxAttempts !== undefined) {
    defaultMaxAttempts = assertValidMaxAttempts(optionRecord.maxAttempts, "maxAttempts");
  } else if (optionRecord.maxRetries !== undefined) {
    defaultMaxAttempts = assertValidMaxRetries(optionRecord.maxRetries, "maxRetries") + 1;
  }
  if (optionRecord.maxAttempts !== undefined && optionRecord.maxRetries !== undefined) {
    assertValidMaxRetries(optionRecord.maxRetries, "maxRetries");
  }
  const validatedFixtures = validateFixtures(fixtures, defaultMaxAttempts);
  const signal =
    optionRecord.signal && typeof optionRecord.signal === "object"
      ? optionRecord.signal
      : undefined;
  throwIfAborted(signal);
  if (validatedFixtures.length === 0) {
    const summary = emptySummary();
    const report: SkillBenchmarkReport = {
      ...summary,
      fixtures: [],
      results: [],
      cases: [],
      baselineCases: [],
      withSkillCases: [],
      summary,
    };
    return report;
  }
  const solver = resolveSolver(options, solverArg);
  if (typeof solver !== "function") {
    throw new SkillBenchmarkError(
      "missing_solver",
      "A benchmark solver (solve, runCase, executor, or function) is required.",
    );
  }
  const fixtureResults: SkillBenchmarkFixtureResult[] = [];
  const cases: SkillBenchmarkCaseResult[] = [];
  for (const fixture of validatedFixtures) {
    throwIfAborted(signal);
    // Deterministic order: baseline first, then with-skill, per fixture in input order.
    const baseline = await runCase(fixture, false, solver, signal);
    cases.push(baseline);
    const withSkill = await runCase(fixture, true, solver, signal);
    cases.push(withSkill);
    fixtureResults.push(buildFixtureResult(baseline, withSkill));
  }
  const summary = summarizePairs(
    fixtureResults.map((entry) => ({ baseline: entry.baseline, withSkill: entry.withSkill })),
  );
  return {
    ...summary,
    fixtures: fixtureResults,
    results: fixtureResults,
    cases,
    baselineCases: cases.filter((entry) => !entry.withSkill),
    withSkillCases: cases.filter((entry) => entry.withSkill),
    summary,
  };
}

function sideStatsFromSummary(
  summary: SkillBenchmarkSummary,
  side: "baseline" | "withSkill",
): SkillBenchmarkSideStats {
  const total = summary.total;
  const passed = side === "baseline" ? summary.baselinePassed : summary.withSkillPassed;
  const passRate = side === "baseline" ? summary.baselinePassRate : summary.withSkillPassRate;
  const attempts =
    side === "baseline"
      ? (summary.baselineTotalAttempts ?? summary.baselineAttempts)
      : (summary.withSkillTotalAttempts ?? summary.withSkillAttempts);
  const retries =
    side === "baseline"
      ? (summary.baselineTotalRetries ?? summary.baselineRetries)
      : (summary.withSkillTotalRetries ?? summary.withSkillRetries);
  return {
    ok: total > 0,
    total,
    passed,
    failed: Math.max(0, total - passed),
    passRate,
    attempts,
    retries,
    averageAttempts: total > 0 ? attempts / total : 0,
    averageRetries: total > 0 ? retries / total : 0,
  };
}

function sideStatsFromCases(
  value: unknown,
  side: "baseline" | "withSkill",
): SkillBenchmarkSideStats {
  const entries = Array.isArray(value) ? value : (findPairArray(value) ?? []);
  let cases: SkillBenchmarkCaseResult[] = [];
  if (entries.some((entry) => isFixtureResultLike(entry))) {
    for (const entry of entries) {
      if (!isFixtureResultLike(entry)) continue;
      cases.push(side === "baseline" ? entry.baseline : entry.withSkill);
    }
  } else if (entries.some((entry) => isCaseResultLike(entry))) {
    const all = entries.filter(isCaseResultLike);
    const matching = all.filter((entry) => {
      const isWith =
        typeof entry.withSkill === "boolean" ? entry.withSkill : entry.mode === "with-skill";
      return side === "withSkill" ? isWith : !isWith;
    });
    cases = matching.length > 0 ? matching : all;
  } else if (entries.some((entry) => isObject(entry) && typeof entry.ok === "boolean")) {
    cases = entries.filter(
      (entry): entry is SkillBenchmarkCaseResult =>
        isObject(entry) && typeof entry.ok === "boolean",
    );
  }
  const total = cases.length;
  let passed = 0;
  let attempts = 0;
  let retries = 0;
  for (const entry of cases) {
    const record = entry as unknown as Record<string, unknown>;
    if (entry.ok) passed += 1;
    const counts = caseAttemptsAndRetries(record);
    attempts += counts.attempts;
    retries += counts.retries;
  }
  const passRate = total > 0 ? passed / total : 0;
  return {
    ok: total > 0,
    total,
    passed,
    failed: Math.max(0, total - passed),
    passRate,
    attempts,
    retries,
    averageAttempts: total > 0 ? attempts / total : 0,
    averageRetries: total > 0 ? retries / total : 0,
  };
}

function sideStats(value: unknown, side: "baseline" | "withSkill"): SkillBenchmarkSideStats {
  if (isSummaryLike(value)) return sideStatsFromSummary(coerceSummary(value), side);
  if (isObject(value)) {
    if (typeof value.baselinePassRate === "number" && typeof value.withSkillPassRate === "number") {
      return sideStatsFromSummary(coerceSummary(value), side);
    }
    if (isFixtureResultLike(value)) {
      const entry = side === "baseline" ? value.baseline : value.withSkill;
      return sideStatsFromCases([entry], side);
    }
    if (typeof value.passRate === "number") {
      const total = safeCount(value.total, safeCount(value.fixtureCount, 0));
      const passed = safeCount(value.passed, Math.round((value.passRate as number) * total));
      const retries = safeCount(value.retries ?? value.totalRetries ?? value.averageRetries, 0);
      const attempts = safeCount(
        value.attempts ?? value.totalAttempts ?? retries + total,
        retries + total,
      );
      return {
        ok: total > 0,
        total,
        passed,
        failed: Math.max(0, total - passed),
        passRate: value.passRate as number,
        attempts,
        retries,
        averageAttempts: total > 0 ? attempts / total : 0,
        averageRetries: total > 0 ? retries / total : 0,
      };
    }
    if (isObject(value.baseline) && isObject(value.withSkill)) {
      const summary = summarizeBenchmark([value]);
      return sideStatsFromSummary(summary, side);
    }
  }
  if (Array.isArray(value)) return sideStatsFromCases(value, side);
  if (typeof value === "number" && Number.isFinite(value)) {
    const passRate = value;
    return {
      ok: true,
      total: 1,
      passed: passRate >= 1 ? 1 : 0,
      failed: passRate >= 1 ? 0 : 1,
      passRate,
      attempts: 1,
      retries: 0,
      averageAttempts: 1,
      averageRetries: 0,
    };
  }
  return sideStatsFromCases([], side);
}

function buildComparison(
  baseline: SkillBenchmarkSideStats,
  withSkill: SkillBenchmarkSideStats,
): SkillBenchmarkComparison {
  const total = Math.min(baseline.total, withSkill.total);
  const delta = withSkill.passRate - baseline.passRate;
  const improved =
    total > 0 &&
    (withSkill.passRate > baseline.passRate ||
      (withSkill.passRate === baseline.passRate &&
        withSkill.passed > 0 &&
        withSkill.retries < baseline.retries));
  const regressed =
    total > 0 &&
    (withSkill.passRate < baseline.passRate ||
      (withSkill.passRate === baseline.passRate &&
        withSkill.passed > 0 &&
        withSkill.retries > baseline.retries));
  const verdict: SkillBenchmarkVerdict =
    total === 0 ? "empty" : improved ? "improved" : regressed ? "regressed" : "neutral";
  return {
    ok: total > 0,
    baseline,
    withSkill,
    baselinePassRate: baseline.passRate,
    withSkillPassRate: withSkill.passRate,
    delta,
    baselineAttempts: baseline.attempts,
    withSkillAttempts: withSkill.attempts,
    baselineRetries: baseline.retries,
    withSkillRetries: withSkill.retries,
    baselineTotalRetries: baseline.retries,
    withSkillTotalRetries: withSkill.retries,
    retriesDelta: withSkill.retries - baseline.retries,
    retriesSaved: baseline.retries - withSkill.retries,
    baselineAverageAttempts: baseline.averageAttempts,
    withSkillAverageAttempts: withSkill.averageAttempts,
    baselineAverageRetries: baseline.averageRetries,
    withSkillAverageRetries: withSkill.averageRetries,
    improved,
    verdict,
  };
}

/**
 * Compare two benchmark sides (arrays of results, reports, or summaries). With one
 * argument, summarizes the fixture results and compares its baseline/with-skill sides.
 */
export function compareSkillBenchmarks(
  baseline: unknown,
  withSkill?: unknown,
): SkillBenchmarkComparison {
  if (withSkill === undefined) {
    const summary = coerceSummary(baseline);
    return buildComparison(
      sideStatsFromSummary(summary, "baseline"),
      sideStatsFromSummary(summary, "withSkill"),
    );
  }
  return buildComparison(sideStats(baseline, "baseline"), sideStats(withSkill, "withSkill"));
}

function formatRate(rate: number): string {
  const rounded = Math.round(rate * 1000) / 10;
  return `${rounded}%`;
}

function formatAverage(value: number): string {
  return (Math.round(value * 100) / 100).toFixed(2);
}

/** Human-readable multi-line summary of a benchmark report, results array, or summary. */
export function formatBenchmarkSummary(input: unknown): string {
  let summary: SkillBenchmarkSummary;
  try {
    if (isSummaryLike(input)) summary = coerceSummary(input);
    else if (isObject(input) && (Array.isArray(input.fixtures) || Array.isArray(input.results))) {
      summary = summarizeBenchmark(input);
    } else if (Array.isArray(input)) {
      summary = summarizeBenchmark(input);
    } else {
      summary = coerceSummary(input);
    }
  } catch {
    summary = emptySummary();
  }
  if (summary.total === 0) return "Skill benchmark: no fixtures (total 0).";
  const deltaSign = summary.delta > 0 ? "+" : "";
  const lines = [
    `Skill benchmark: ${summary.total} fixture${summary.total === 1 ? "" : "s"}`,
    `Baseline: ${formatRate(summary.baselinePassRate)} (${summary.baselinePassed}/${summary.total}), avg attempts ${formatAverage(summary.baselineAverageAttempts)}, retries ${summary.baselineTotalRetries}`,
    `With skill: ${formatRate(summary.withSkillPassRate)} (${summary.withSkillPassed}/${summary.total}), avg attempts ${formatAverage(summary.withSkillAverageAttempts)}, retries ${summary.withSkillTotalRetries}`,
    `Delta: ${deltaSign}${formatRate(summary.delta)}`,
    `Verdict: ${summary.verdict}`,
  ];
  return lines.join("\n");
}

export class SkillBenchmarkRunner {
  #options: SkillBenchmarkRunOptions;

  constructor(options: SkillBenchmarkRunOptions = {}) {
    this.#options = options;
  }

  run(
    fixtures: readonly SkillBenchmarkFixture[],
    options?: SkillBenchmarkRunOptions,
  ): Promise<SkillBenchmarkReport> {
    if (typeof options === "function") return runSkillBenchmark(fixtures, options);
    if (typeof this.#options === "function") {
      return options
        ? runSkillBenchmark(fixtures, options, this.#options)
        : runSkillBenchmark(fixtures, this.#options);
    }
    if (options && typeof options === "object") {
      return runSkillBenchmark(fixtures, { ...this.#options, ...options });
    }
    return runSkillBenchmark(fixtures, this.#options);
  }

  summarize(results: unknown): SkillBenchmarkSummary {
    return summarizeBenchmark(results);
  }

  format(results: unknown): string {
    return formatBenchmarkSummary(results);
  }
}

/** Small built-in fixture set for smoke tests and demos (pure data, no side effects). */
export const SAMPLE_SKILL_FIXTURES: readonly SkillBenchmarkFixture[] = [
  {
    id: "gradle-cache-fix",
    prompt: "Fix the Gradle cache after an Android SDK upgrade.",
    expected: "assembleDebug succeeds",
    checks: ["gradle --no-daemon assembleDebug"],
    maxAttempts: 2,
  },
  {
    id: "mcp-auth-401",
    prompt: "Diagnose an MCP server 401 after rotating its token.",
    expected: "MCP_AUTH_FIXED",
    maxAttempts: 2,
  },
  {
    id: "git-rebase-recovery",
    prompt: "Recover a conflicted rebase without losing commits.",
    expected: "REBASE_RECOVERED",
    maxAttempts: 1,
  },
];

/* -------------------------------------------------------------------------------------------
 * Convenience aliases
 * ----------------------------------------------------------------------------------------- */

export const benchmarkSkill = runSkillBenchmark;
export const runBenchmark = runSkillBenchmark;
export const summarizeSkillBenchmark = summarizeBenchmark;
export const formatSkillBenchmarkSummary = formatBenchmarkSummary;
export const compareBenchmarks = compareSkillBenchmarks;
export const createSkillBenchmarkRunner = (options: SkillBenchmarkRunOptions = {}) =>
  new SkillBenchmarkRunner(options);
