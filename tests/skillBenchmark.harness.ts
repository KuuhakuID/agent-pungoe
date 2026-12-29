/**
 * Deterministic fixture benchmark harness for `src/memory/skillBenchmark.ts`.
 *
 * No Vitest imports: this module can be imported by tests or run directly. It exports
 * scripted fixtures, a deterministic simulated solver, a reusable harness factory, and a
 * self-checking runner that asserts the skill improves pass rate and reduces retries.
 */
import {
  compareSkillBenchmarks,
  DEFAULT_BENCHMARK_MAX_ATTEMPTS,
  formatBenchmarkSummary,
  runSkillBenchmark,
  summarizeBenchmark,
  type SkillBenchmarkComparison,
  type SkillBenchmarkContext,
  type SkillBenchmarkFixture,
  type SkillBenchmarkFixtureResult,
  type SkillBenchmarkReport,
  type SkillBenchmarkSolver,
  type SkillBenchmarkSummary,
} from "../src/memory/skillBenchmark";

export type ScriptedOutcome = {
  /** 1-based attempt on which the case passes; `null` or omitted means it never passes. */
  passesOnAttempt?: number | null;
  /** Optional deterministic output for a passing attempt. */
  output?: string;
  /** Optional deterministic error for a failing attempt. */
  error?: string;
};

export type ScriptedBehavior = {
  baseline: ScriptedOutcome;
  withSkill: ScriptedOutcome;
};

export type ScriptedBehaviorMap = Record<string, ScriptedBehavior>;

/** Fixture set where baseline struggles/fails and the skill consistently succeeds. */
export const SCRIPTED_FIXTURES: readonly SkillBenchmarkFixture[] = [
  {
    id: "baseline-needs-retry",
    prompt: "Fix a Gradle cache mismatch after an Android SDK upgrade.",
    expected: "assembleDebug succeeds",
    checks: ["gradle --no-daemon assembleDebug"],
    maxAttempts: 2,
  },
  {
    id: "baseline-fails",
    prompt: "Diagnose an MCP server 401 after rotating its token.",
    expected: "MCP_AUTH_FIXED",
    checks: ["mcp handshake succeeds"],
    maxAttempts: 2,
  },
  {
    id: "both-solve-once",
    prompt: "Recover a conflicted rebase without losing commits.",
    expected: "REBASE_RECOVERED",
    checks: ["git status is clean", "commits preserved"],
    maxAttempts: 1,
  },
];

export const SCRIPTED_BEHAVIORS: ScriptedBehaviorMap = {
  "baseline-needs-retry": {
    baseline: { passesOnAttempt: 2, output: "baseline fixed on retry" },
    withSkill: { passesOnAttempt: 1, output: "skill fixed immediately" },
  },
  "baseline-fails": {
    baseline: { passesOnAttempt: null, error: "baseline exhausted attempts" },
    withSkill: { passesOnAttempt: 1, output: "skill fixed immediately" },
  },
  "both-solve-once": {
    baseline: { passesOnAttempt: 1, output: "baseline solved immediately" },
    withSkill: { passesOnAttempt: 1, output: "skill solved immediately" },
  },
};

const DEFAULT_SCRIPTED_BEHAVIOR: ScriptedBehavior = {
  baseline: { passesOnAttempt: 1 },
  withSkill: { passesOnAttempt: 1 },
};

function labelFor(context: SkillBenchmarkContext): string {
  return context.withSkill ? "with-skill" : "baseline";
}

/**
 * Create a deterministic solver driven by a behavior map (`fixture.id` -> script).
 * Unknown fixtures pass on the first attempt in both modes.
 */
export function createScriptedSkillBenchmarkSolver(
  behaviors: ScriptedBehaviorMap = SCRIPTED_BEHAVIORS,
): SkillBenchmarkSolver {
  return (fixture, context) => {
    const behavior = behaviors[fixture.id] ?? DEFAULT_SCRIPTED_BEHAVIOR;
    const outcome = context.withSkill ? behavior.withSkill : behavior.baseline;
    const passAt =
      typeof outcome.passesOnAttempt === "number" && outcome.passesOnAttempt >= 1
        ? Math.floor(outcome.passesOnAttempt)
        : null;
    const ok = passAt !== null && context.attempt >= passAt;
    if (ok) {
      return {
        ok: true,
        output:
          outcome.output ??
          `[${labelFor(context)}] ${fixture.id} solved on attempt ${context.attempt}.`,
      };
    }
    return {
      ok: false,
      error:
        outcome.error ??
        `[${labelFor(context)}] ${fixture.id} failed attempt ${context.attempt}/${context.maxAttempts}.`,
    };
  };
}

export type FixtureHarnessCheck = {
  name: string;
  ok: boolean;
  message?: string;
};

export type FixtureBenchmarkHarnessOptions = {
  fixtures?: readonly SkillBenchmarkFixture[];
  behaviors?: ScriptedBehaviorMap;
  maxAttempts?: number;
  maxRetries?: number;
};

export type HarnessRunOptions = {
  fixtures?: readonly SkillBenchmarkFixture[];
  maxAttempts?: number;
  maxRetries?: number;
};

export type ExpectedScriptedTotals = {
  total: number;
  baselinePassed: number;
  withSkillPassed: number;
  baselineAttempts: number;
  withSkillAttempts: number;
  baselineRetries: number;
  withSkillRetries: number;
};

export type FixtureBenchmarkHarness = {
  fixtures: readonly SkillBenchmarkFixture[];
  behaviors: ScriptedBehaviorMap;
  solver: SkillBenchmarkSolver;
  run(options?: HarnessRunOptions): Promise<SkillBenchmarkReport>;
  expected(options?: HarnessRunOptions): ExpectedScriptedTotals;
  runDeterministicCheck(options?: HarnessRunOptions): Promise<{
    deterministic: boolean;
    report: SkillBenchmarkReport;
    snapshot: string;
  }>;
  verify(report: SkillBenchmarkReport, options?: HarnessRunOptions): FixtureHarnessCheck[];
};

export type FixtureHarnessResult = Omit<SkillBenchmarkReport, "ok" | "summary"> & {
  ok: boolean;
  report: SkillBenchmarkReport;
  summary: SkillBenchmarkSummary;
  comparison: SkillBenchmarkComparison;
  formatted: string;
  checks: FixtureHarnessCheck[];
  errors: string[];
};

function resolveDefaultMaxAttempts(options: { maxAttempts?: number; maxRetries?: number }): number {
  if (options.maxAttempts !== undefined) return options.maxAttempts;
  if (options.maxRetries !== undefined) return options.maxRetries + 1;
  return DEFAULT_BENCHMARK_MAX_ATTEMPTS;
}

function expectedFixtureCase(
  fixture: SkillBenchmarkFixture,
  outcome: ScriptedOutcome | undefined,
  defaultMaxAttempts: number,
): { ok: boolean; attempts: number; retries: number } {
  const maxAttempts =
    fixture.maxAttempts !== undefined
      ? fixture.maxAttempts
      : fixture.maxRetries !== undefined
        ? fixture.maxRetries + 1
        : defaultMaxAttempts;
  const scripted = outcome ?? DEFAULT_SCRIPTED_BEHAVIOR.baseline;
  const passAt =
    typeof scripted.passesOnAttempt === "number" && scripted.passesOnAttempt >= 1
      ? Math.floor(scripted.passesOnAttempt)
      : null;
  const ok = passAt !== null && passAt <= maxAttempts;
  const attempts = ok ? Math.max(1, passAt as number) : Math.max(1, maxAttempts);
  return { ok, attempts, retries: Math.max(0, attempts - 1) };
}

function computeExpectedTotals(
  fixtures: readonly SkillBenchmarkFixture[],
  behaviors: ScriptedBehaviorMap,
  runOptions: HarnessRunOptions,
  fallback: FixtureBenchmarkHarnessOptions,
): ExpectedScriptedTotals {
  const defaultMaxAttempts = resolveDefaultMaxAttempts({
    maxAttempts: runOptions.maxAttempts ?? fallback.maxAttempts,
    maxRetries: runOptions.maxRetries ?? fallback.maxRetries,
  });
  const totals: ExpectedScriptedTotals = {
    total: fixtures.length,
    baselinePassed: 0,
    withSkillPassed: 0,
    baselineAttempts: 0,
    withSkillAttempts: 0,
    baselineRetries: 0,
    withSkillRetries: 0,
  };
  for (const fixture of fixtures) {
    const behavior = behaviors[fixture.id] ?? DEFAULT_SCRIPTED_BEHAVIOR;
    const baseline = expectedFixtureCase(fixture, behavior.baseline, defaultMaxAttempts);
    const withSkill = expectedFixtureCase(fixture, behavior.withSkill, defaultMaxAttempts);
    if (baseline.ok) totals.baselinePassed += 1;
    if (withSkill.ok) totals.withSkillPassed += 1;
    totals.baselineAttempts += baseline.attempts;
    totals.withSkillAttempts += withSkill.attempts;
    totals.baselineRetries += baseline.retries;
    totals.withSkillRetries += withSkill.retries;
  }
  return totals;
}

function buildRunOptions(
  options: HarnessRunOptions,
  fallback: FixtureBenchmarkHarnessOptions,
  solver: SkillBenchmarkSolver,
): Parameters<typeof runSkillBenchmark>[1] {
  const maxAttempts = options.maxAttempts ?? fallback.maxAttempts;
  const maxRetries = options.maxRetries ?? fallback.maxRetries;
  return {
    solver,
    ...(maxAttempts !== undefined ? { maxAttempts } : {}),
    ...(maxRetries !== undefined && maxAttempts === undefined ? { maxRetries } : {}),
  };
}

/** Create a reusable deterministic benchmark harness with scripted solver and checks. */
export function createFixtureBenchmarkHarness(
  options: FixtureBenchmarkHarnessOptions = {},
): FixtureBenchmarkHarness {
  const fixtures = options.fixtures ?? SCRIPTED_FIXTURES;
  const behaviors = options.behaviors ?? SCRIPTED_BEHAVIORS;
  const solver = createScriptedSkillBenchmarkSolver(behaviors);

  const run = (runOptions: HarnessRunOptions = {}): Promise<SkillBenchmarkReport> => {
    const activeFixtures = runOptions.fixtures ?? fixtures;
    return runSkillBenchmark(activeFixtures, buildRunOptions(runOptions, options, solver));
  };

  const expected = (runOptions: HarnessRunOptions = {}): ExpectedScriptedTotals =>
    computeExpectedTotals(runOptions.fixtures ?? fixtures, behaviors, runOptions, options);

  const verify = (
    report: SkillBenchmarkReport,
    runOptions: HarnessRunOptions = {},
  ): FixtureHarnessCheck[] => {
    const expectedTotals = expected(runOptions);
    const checks: FixtureHarnessCheck[] = [];
    const add = (name: string, ok: boolean, message?: string): void => {
      checks.push({ name, ok, ...(message && !ok ? { message } : {}) });
    };
    add(
      "report-ok",
      report.ok === expectedTotals.total > 0,
      "Report ok flag should match whether fixtures ran.",
    );
    add(
      "fixture-count",
      report.total === expectedTotals.total,
      `Expected ${expectedTotals.total} fixtures, got ${report.total}.`,
    );
    add(
      "baseline-passed",
      report.baselinePassed === expectedTotals.baselinePassed,
      `Expected baseline passed ${expectedTotals.baselinePassed}, got ${report.baselinePassed}.`,
    );
    add(
      "with-skill-passed",
      report.withSkillPassed === expectedTotals.withSkillPassed,
      `Expected with-skill passed ${expectedTotals.withSkillPassed}, got ${report.withSkillPassed}.`,
    );
    add(
      "baseline-retries",
      report.baselineRetries === expectedTotals.baselineRetries,
      `Expected baseline retries ${expectedTotals.baselineRetries}, got ${report.baselineRetries}.`,
    );
    add(
      "with-skill-retries",
      report.withSkillRetries === expectedTotals.withSkillRetries,
      `Expected with-skill retries ${expectedTotals.withSkillRetries}, got ${report.withSkillRetries}.`,
    );
    add(
      "baseline-attempts",
      report.baselineTotalAttempts === expectedTotals.baselineAttempts,
      `Expected baseline attempts ${expectedTotals.baselineAttempts}, got ${report.baselineTotalAttempts}.`,
    );
    add(
      "with-skill-attempts",
      report.withSkillTotalAttempts === expectedTotals.withSkillAttempts,
      `Expected with-skill attempts ${expectedTotals.withSkillAttempts}, got ${report.withSkillTotalAttempts}.`,
    );
    const passRateOk =
      expectedTotals.total === 0 ||
      (Math.abs(report.baselinePassRate - expectedTotals.baselinePassed / expectedTotals.total) <
        1e-9 &&
        Math.abs(report.withSkillPassRate - expectedTotals.withSkillPassed / expectedTotals.total) <
          1e-9);
    add("pass-rates", passRateOk, "Pass rates should match the scripted outcomes.");
    add(
      "average-attempts",
      expectedTotals.total === 0 ||
        (Math.abs(
          report.baselineAverageAttempts - expectedTotals.baselineAttempts / expectedTotals.total,
        ) < 1e-9 &&
          Math.abs(
            report.withSkillAverageAttempts -
              expectedTotals.withSkillAttempts / expectedTotals.total,
          ) < 1e-9),
      "Average attempts should match total attempts / fixtures.",
    );
    add(
      "retries-bounded",
      report.cases.every(
        (entry) =>
          entry.attempts >= 1 &&
          entry.attempts <= entry.maxAttempts &&
          entry.retries >= 0 &&
          entry.retries <= entry.maxAttempts - 1,
      ),
      "Attempts and retries must stay within maxAttempts bounds.",
    );
    const expectedOrder = (runOptions.fixtures ?? fixtures).map((fixture) => fixture.id);
    add(
      "deterministic-order",
      report.fixtures.length === expectedOrder.length &&
        report.fixtures.every((entry, index) => entry.id === expectedOrder[index]),
      "Fixture results must preserve input order.",
    );
    add(
      "improved-verdict",
      report.improved ===
        (expectedTotals.total > 0 &&
          (expectedTotals.withSkillPassed > expectedTotals.baselinePassed ||
            (expectedTotals.withSkillPassed === expectedTotals.baselinePassed &&
              expectedTotals.withSkillPassed > 0 &&
              expectedTotals.withSkillRetries < expectedTotals.baselineRetries))),
      "Improved verdict should reflect pass rate or retry improvement.",
    );
    add(
      "summary-parity",
      report.summary.baselinePassRate === report.baselinePassRate &&
        report.summary.withSkillPassRate === report.withSkillPassRate &&
        report.summary.improved === report.improved,
      "Nested summary should match top-level report fields.",
    );
    const resummarized = summarizeBenchmark(report);
    add(
      "summarize-benchmark",
      resummarized.total === report.total &&
        resummarized.baselineRetries === report.baselineRetries &&
        resummarized.withSkillRetries === report.withSkillRetries,
      "summarizeBenchmark(report) should reproduce totals.",
    );
    const empty = summarizeBenchmark([]);
    add(
      "empty-summary",
      empty.total === 0 &&
        empty.ok === false &&
        empty.baselinePassRate === 0 &&
        empty.withSkillPassRate === 0 &&
        empty.improved === false,
      "Empty fixtures must summarize safely to zero.",
    );
    const comparison = compareSkillBenchmarks(report);
    add(
      "compare-benchmarks",
      Math.abs(comparison.delta - report.delta) < 1e-9 &&
        comparison.improved === report.improved &&
        comparison.baselineRetries === report.baselineRetries &&
        comparison.withSkillRetries === report.withSkillRetries,
      "compareSkillBenchmarks(report) should agree with the summary.",
    );
    const formatted = formatBenchmarkSummary(report);
    add(
      "format-summary",
      report.total === 0 ||
        (formatted.includes("Baseline:") &&
          formatted.includes("With skill:") &&
          formatted.includes(`Verdict: ${report.verdict}`)),
      "Formatted summary should include baseline, with-skill, and verdict lines.",
    );
    return checks;
  };

  const runDeterministicCheck = async (runOptions: HarnessRunOptions = {}) => {
    const first = await run(runOptions);
    const second = await run(runOptions);
    const firstSnapshot = JSON.stringify(first);
    const secondSnapshot = JSON.stringify(second);
    return {
      deterministic: firstSnapshot === secondSnapshot,
      report: first,
      snapshot: firstSnapshot,
    };
  };

  return { fixtures, behaviors, solver, run, expected, runDeterministicCheck, verify };
}

/** Run the scripted benchmark twice and return the report plus self-check assertions. */
export async function runSkillBenchmarkFixture(
  options: FixtureBenchmarkHarnessOptions = {},
): Promise<FixtureHarnessResult> {
  const harness = createFixtureBenchmarkHarness(options);
  const runOptions = options.fixtures ? { fixtures: options.fixtures } : {};
  const first = await harness.run(runOptions);
  const second = await harness.run(runOptions);
  const deterministic = JSON.stringify(first) === JSON.stringify(second);
  const checks = [
    ...harness.verify(first, runOptions),
    {
      name: "deterministic-runs",
      ok: deterministic,
      ...(deterministic ? {} : { message: "Two identical runs produced different reports." }),
    } satisfies FixtureHarnessCheck,
  ];
  const errors = checks
    .filter((check) => !check.ok)
    .map((check) => check.message ?? `${check.name} failed.`);
  const summary = summarizeBenchmark(first);
  const comparison = compareSkillBenchmarks(first);
  const formatted = formatBenchmarkSummary(first);
  return {
    ...first,
    ok: errors.length === 0,
    report: first,
    summary,
    comparison,
    formatted,
    checks,
    errors,
  };
}

export const SAMPLE_HARNESS_FIXTURES = SCRIPTED_FIXTURES;
export const createScriptedSolver = createScriptedSkillBenchmarkSolver;
export const runSkillBenchmarkHarness = runSkillBenchmarkFixture;
export const runFixtureBenchmark = runSkillBenchmarkFixture;
export const runHarnessSelfCheck = runSkillBenchmarkFixture;
export const expectedScriptedTotals = (
  options: HarnessRunOptions & FixtureBenchmarkHarnessOptions = {},
): ExpectedScriptedTotals =>
  createFixtureBenchmarkHarness(options).expected({
    ...(options.fixtures ? { fixtures: options.fixtures } : {}),
    ...(options.maxAttempts !== undefined ? { maxAttempts: options.maxAttempts } : {}),
    ...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
  });

/** Convenience type re-exports for harness consumers. */
export type {
  SkillBenchmarkComparison,
  SkillBenchmarkFixture,
  SkillBenchmarkFixtureResult,
  SkillBenchmarkReport,
  SkillBenchmarkSolver,
  SkillBenchmarkSummary,
};
