import { redactSecrets } from "../platform/secretRedaction";
import { runAbortable } from "./parallelFanout";

export interface TestFailure {
  test?: string;
  message: string;
  frames: { file: string; line: number; column?: number }[];
}

export interface TestRun {
  exitCode: number;
  output: string;
  failedTests?: readonly string[];
  regression?: boolean;
}

export interface AppliedPatch {
  summary: string;
  files: readonly string[];
  rollback?: () => void | Promise<void>;
}

type StopReason =
  | "passed"
  | "aborted"
  | "max-attempts"
  | "repeated-error"
  | "regression"
  | "no-patch"
  | "test-error"
  | "patch-error"
  | "rollback-error";

export interface HealingResult {
  status: StopReason;
  runs: number;
  failures: TestFailure[];
  patches: { attempt: number; summary: string; files: string[]; rolledBack: boolean }[];
}

// Test runners add ANSI escape sequences to headings and stack frames.
// oxlint-disable-next-line eslint/no-control-regex
const ANSI_CODE = /\u001b\[[0-?]*[ -/]*[@-~]/g;

export function parseTestFailures(output: string): TestFailure[] {
  const failures: TestFailure[] = [];
  let current: TestFailure | undefined;
  const begin = (test?: string, message = "Test failed.") => {
    current = { test, message, frames: [] };
    failures.push(current);
    return current;
  };
  for (const line of redactSecrets(output.replace(ANSI_CODE, "")).split(/\r?\n/)) {
    const value = line.trim().replace(/^E\s+(?=\S)/, "");
    const heading =
      /^(?:●\s+|(?:FAIL|ERROR):\s+)(.+)$/.exec(value) ??
      /^FAIL(?:ED)?\s+(\S+(?:\s+>\s+.+)?)(?:\s+-\s+.*)?$/.exec(value);
    if (heading) {
      if (current?.test !== heading[1]) begin(heading[1]);
      continue;
    }
    const diagnostic =
      /^(.*)\((\d+),(\d+)\):\s+(error\s+TS\d+:.*)$/.exec(value) ??
      /^(.*):(\d+):(\d+)\s+-\s+(error\s+TS\d+:.*)$/.exec(value);
    const error =
      /^(?:[\w.]*?(?:Error|Exception)\s*:|error\s+TS\d+\s*:|Expected:|Received:)/.test(value) ||
      /^E\s{2,}\S/.test(line.trimStart());
    if (diagnostic || error) {
      const failure =
        current && (current.message === "Test failed." || !current.frames.length)
          ? current
          : begin(current?.test);
      const message = diagnostic?.[4] ?? value;
      failure.message =
        failure.message === "Test failed." ? message : `${failure.message}\n${message}`;
      if (diagnostic)
        failure.frames.push({ file: diagnostic[1], line: +diagnostic[2], column: +diagnostic[3] });
      continue;
    }
    const python = /^File ["'](.+?)["'], line (\d+)/.exec(value);
    const js = /^(?:at\s+|[❯›]\s+)(?:.*?\s+\()?(.+?):(\d+):(\d+)\)?$/.exec(value);
    if (python || js) {
      const match = python ?? js!;
      (current ?? begin()).frames.push({
        file: match[1],
        line: +match[2],
        ...(js && !python ? { column: +js[3] } : {}),
      });
    }
  }
  return failures;
}

/** Run a baseline and verify each applied patch. maxAttempts counts repairs, excluding the baseline. */
export async function runTddHealer(options: {
  runTests: (signal: AbortSignal) => TestRun | Promise<TestRun>;
  applyPatch: (
    failures: readonly TestFailure[],
    attempt: number,
    signal: AbortSignal,
  ) => AppliedPatch | undefined | Promise<AppliedPatch | undefined>;
  maxAttempts?: number;
  signal?: AbortSignal;
}): Promise<HealingResult> {
  const maxAttempts = options.maxAttempts ?? 3;
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 0)
    throw new Error("maxAttempts must be a nonnegative integer.");
  const signal = options.signal ?? new AbortController().signal;
  const patches: HealingResult["patches"] = [];
  const seen = new Set<string>();
  let failures: TestFailure[] = [];
  let failedTests = new Set<string>();
  let runs = 0;
  const finish = (status: StopReason): HealingResult => ({ status, runs, failures, patches });
  let pendingPatch: AppliedPatch | undefined;

  const discardPatch = async (reason: StopReason) => {
    if (pendingPatch?.rollback) {
      try {
        await pendingPatch.rollback();
        patches[patches.length - 1].rolledBack = true;
      } catch {
        return finish("rollback-error");
      }
    }
    return finish(reason);
  };

  for (let attempt = 0; ; attempt++) {
    if (signal.aborted) return discardPatch("aborted");
    let run: TestRun;
    try {
      run = await runAbortable(signal, () => {
        runs++;
        return options.runTests(signal);
      });
    } catch {
      return discardPatch(signal.aborted ? "aborted" : "test-error");
    }
    if (signal.aborted) return discardPatch("aborted");
    failures = run.exitCode === 0 ? [] : parseTestFailures(run.output);
    const nextTests = new Set(
      run.failedTests ?? failures.flatMap(({ test }) => (test ? [test] : [])),
    );
    if (
      run.regression ||
      (attempt && failedTests.size && [...nextTests].some((test) => !failedTests.has(test)))
    )
      return discardPatch("regression");
    if (run.exitCode === 0) return finish("passed");
    if (!failures.length)
      failures = [
        {
          message:
            redactSecrets(run.output.replace(ANSI_CODE, "")).trim().slice(0, 1000) ||
            `Test command exited with code ${run.exitCode}.`,
          frames: [],
        },
      ];
    const fingerprint = JSON.stringify(
      failures
        .map(({ test, message, frames }) =>
          JSON.stringify([test, message, frames.map(({ file }) => file)]),
        )
        .sort(),
    );
    if (seen.has(fingerprint)) return discardPatch("repeated-error");
    if (attempt >= maxAttempts) return finish("max-attempts");
    seen.add(fingerprint);
    failedTests = nextTests;
    pendingPatch = undefined;
    try {
      // Wait for a mutating callback to settle so a completed patch can be rolled back on abort.
      pendingPatch = await options.applyPatch(failures, attempt + 1, signal);
      if (pendingPatch)
        patches.push({
          attempt: attempt + 1,
          summary: redactSecrets(pendingPatch.summary),
          files: pendingPatch.files.map(redactSecrets),
          rolledBack: false,
        });
    } catch {
      return finish(signal.aborted ? "aborted" : "patch-error");
    }
    if (signal.aborted) return discardPatch("aborted");
    if (!pendingPatch) return finish("no-patch");
  }
}
