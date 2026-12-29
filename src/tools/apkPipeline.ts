import { isValidPackageName } from "./deviceApp";
import { analyzeLogcatCrashes, type CrashSummary } from "./logcatAnalyzer";
import {
  buildNonRootAdbShellCommand,
  buildScopedStagingCommand,
  shellQuote,
} from "./scopedStorageBridge";

export type ApkPipelineInput = {
  serial: string;
  apkPath: string;
  packageName: string;
  activity: string;
};
type CommandResult = { exitCode: number; output: string };
type ApkRun = (command: string, signal?: AbortSignal) => Promise<CommandResult>;
type PipelineOutputs = {
  install: CommandResult;
  launch?: CommandResult;
  logcat?: CommandResult;
};

const LOGCAT_TIME = /^\d{9,12}\.\d{9}$/;
const FAILURE = /^(?:Error\b|Failure\b|Failed\b|Exception\b|java\.\w+)/im;

export function buildApkPipeline(input: ApkPipelineInput) {
  const { serial, apkPath, packageName, activity } = input;
  if (!/\.apk$/i.test(apkPath)) throw new Error("Choose a local APK file.");
  if (!isValidPackageName(packageName) || !/^\.?[\w$]+(?:\.[\w$]+)*$/.test(activity))
    throw new Error("Use an Android package name and activity class.");
  return {
    install: buildScopedStagingCommand(serial, apkPath, ["pm", "install", "-r"]),
    clock: buildNonRootAdbShellCommand(serial, "date '+%s.%N'"),
    launch: buildNonRootAdbShellCommand(
      serial,
      `am start -W -n ${shellQuote(packageName + "/" + activity)}`,
    ),
    logcat(since: string) {
      if (!LOGCAT_TIME.test(since)) throw new Error("Android logcat timestamp unavailable.");
      return buildNonRootAdbShellCommand(
        serial,
        `sleep 2; logcat -b crash -b main -b system -d -T ${shellQuote(since)} -v threadtime -v usec 'AndroidRuntime:E' 'ActivityManager:I' 'ActivityTaskManager:I' '*:S'`,
      );
    },
  };
}

function installed(result: CommandResult) {
  return (
    result.exitCode === 0 && /^Success\s*$/m.test(result.output) && !FAILURE.test(result.output)
  );
}

export function buildApkPipelineReport(packageName: string, outputs: PipelineOutputs) {
  const { install, launch, logcat } = outputs;
  const launchOk =
    launch?.exitCode === 0 &&
    /^Status: ok\s*$/m.test(launch.output) &&
    !FAILURE.test(launch.output);
  let crashes: CrashSummary | undefined;
  if (logcat?.exitCode === 0 && !FAILURE.test(logcat.output)) {
    const groups = analyzeLogcatCrashes(logcat.output, Number.MAX_SAFE_INTEGER).groups.filter(
      ({ process }) => process === packageName || process?.startsWith(packageName + ":"),
    );
    crashes = {
      groups: groups.slice(0, 10),
      uniqueCrashes: groups.length,
      totalCrashes: groups.reduce((sum, group) => sum + group.count, 0),
    };
  }
  return {
    packageName,
    status: !installed(install)
      ? "install_failed"
      : !launch
        ? "inconclusive"
        : crashes?.totalCrashes
          ? "startup_crash"
          : !launchOk
            ? "launch_failed"
            : crashes
              ? "started"
              : "inconclusive",
    installOutput: install.output.trim().slice(0, 800),
    launchOutput: launch?.output.trim().slice(0, 800),
    crashes,
  } as const;
}

/** Preserve an install result and report an unverified startup if the log capture fails. */
export async function runApkPipeline(input: ApkPipelineInput, run: ApkRun, signal?: AbortSignal) {
  const commands = buildApkPipeline(input);
  const exec = (command: string) => {
    if (signal?.aborted) throw new DOMException("APK pipeline aborted", "AbortError");
    return run(command, signal);
  };
  const diagnostic = (command: string) =>
    exec(command).catch((error: unknown) => {
      if (signal?.aborted) throw error;
      return undefined;
    });
  const install = await exec(commands.install);
  if (!installed(install)) return buildApkPipelineReport(input.packageName, { install });
  const clock = await diagnostic(commands.clock);
  const launch = await exec(commands.launch);
  const since = clock?.output.trim() ?? "";
  const logcat =
    clock?.exitCode === 0 && LOGCAT_TIME.test(since)
      ? await diagnostic(commands.logcat(since))
      : undefined;
  return buildApkPipelineReport(input.packageName, { install, launch, logcat });
}
