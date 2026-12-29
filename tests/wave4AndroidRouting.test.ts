import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Window } from "happy-dom";
import { isValidElement } from "preact";
import { afterEach, describe, expect, it, vi } from "vitest";
import { checkBudget, estimateBudgetUsage, recordBudgetUsage } from "../src/core/budgetMeter";
import {
  getModelStats,
  MODEL_HISTORY_LIMIT,
  recordModelSample,
  SCOREBOARD_MODEL_LIMIT,
  type ModelScoreboard,
} from "../src/core/modelScoreboard";
import { classifyModelTask, routeTaskModel } from "../src/core/omniModelRouter";
import {
  computeCacheStats,
  SovereignPrefixReader,
  sovereignSection,
} from "../src/core/promptCache";
import { evaluateThermalGuard } from "../src/core/thermalGuard";
import { KeyRotation, redactKeyPool } from "../src/providers/keyRotation";
import { buildLocalDiscoveryTargets, scanLocalModels } from "../src/providers/localDiscovery";
import { buildApkPipeline, buildApkPipelineReport, runApkPipeline } from "../src/tools/apkPipeline";
import {
  computeBackoffMs,
  createWirelessAdbTools,
  parseMdnsTlsEndpoints,
} from "../src/tools/deviceAgentBridge";
import { parseDumpsysBattery, parseDumpsysThermalStatus } from "../src/tools/dumpsysParser";
import {
  buildScopedStagingCommand,
  buildScopedStagingScript,
  shellQuote,
} from "../src/tools/scopedStorageBridge";
import { lintShellCommand } from "../src/tools/shellDialect";
import {
  buildShizukuPermissionProbe,
  parseShizukuProbe,
  RISH_PROBE,
  SHIZUKU_PERMISSION,
} from "../src/tools/shizukuProbe";
import { parseUiAutomatorDump, tapCommandForBounds } from "../src/tools/uiAutomator";
import { ModelCapabilityBadges } from "../src/ui/ModelCapabilityBadges";

const scriptPath = "src/bundled/bootstrap/adb-reconnect.sh";
const shell =
  process.platform === "win32"
    ? resolve(
        execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(),
        "../../../bin/sh.exe",
      )
    : "/bin/sh";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("#16 Android reconnect", () => {
  it("uses capped exponential backoff and validates mDNS records", () => {
    expect([-2, 0, 1, 2, 4, 5, 100].map((attempt) => computeBackoffMs(attempt))).toEqual([
      250, 250, 500, 1000, 4000, 4000, 4000,
    ]);
    expect(computeBackoffMs(2, 100, 350)).toBe(350);
    expect(
      parseMdnsTlsEndpoints(
        [
          "peer _adb-tls-connect._tcp 192.168.43.2:38121",
          "phone _adb-tls-pairing._tcp 127.0.0.1:37183",
          "phone _adb-tls-connect._tcp. 127.0.0.1:38911",
          "phone _adb-tls-connect._tcp 127.0.0.1:38911",
          "bad _adb-tls-connect._tcp 127.0.0.1:70000",
          "bad _adb-tls-connect._tcp 127.0.0.1:2333;true",
          "bad _adb-tls-connect._tcp [::1::2]:38001",
        ].join("\r\n"),
      ),
    ).toEqual(["127.0.0.1:38911", "192.168.43.2:38121"]);
  });

  it("refreshes mDNS and phone addresses after a hotspot flap and checks the shell UID", async () => {
    vi.useFakeTimers();
    let discoveries = 0;
    let online = "";
    const target = "192.168.43.2:38513";
    const exec = vi.fn(async (command: string) => {
      if (command.startsWith("command -v")) return "yes";
      if (command === "adb devices") return online ? online + "\tdevice\n" : "";
      if (command.startsWith("adb mdns")) {
        discoveries++;
        return discoveries === 1
          ? "stale _adb-tls-connect._tcp 192.168.1.3:43100"
          : `other _adb-tls-connect._tcp 192.168.43.7:38513\nphone _adb-tls-connect._tcp ${target}`;
      }
      if (command.includes("hostname -i"))
        return discoveries === 1 ? "192.168.43.1" : "192.168.43.2";
      if (command.includes("tcpip 5555")) online = "127.0.0.1:5555";
      if (command.startsWith(`adb connect '${target}'`)) online = target;
      if (command.includes("shell id")) return "uid=2000(shell) gid=2000(shell)";
      return "";
    });
    const [tool] = createWirelessAdbTools({ hasShell: true, shellExec: exec });
    const result = tool.execute(
      { action: "reconnect" } as never,
      {} as never,
      { abortSignal: new AbortController().signal } as never,
    );
    await vi.advanceTimersByTimeAsync(250);
    expect(discoveries).toBe(2);
    await expect(result).resolves.toMatchObject({
      output: [{ text: expect.stringContaining("Promoted to TCP port 5555.") }],
    });
    expect(
      exec.mock.calls.map(([command]) => command).filter((cmd) => cmd.startsWith("adb connect")),
    ).toEqual([
      "adb connect 127.0.0.1:5555 2>&1",
      `adb connect '${target}' 2>&1`,
      "adb connect 127.0.0.1:5555 2>&1",
    ]);
  });

  it("cancels pending reconnect sleep without additional probes", async () => {
    vi.useFakeTimers();
    const abort = new AbortController();
    const exec = vi.fn(async (command: string) => (command.startsWith("command -v") ? "yes" : ""));
    const [tool] = createWirelessAdbTools({ hasShell: true, shellExec: exec });
    const result = tool.execute(
      { action: "reconnect" } as never,
      {} as never,
      {
        abortSignal: abort.signal,
      } as never,
    );
    const assertion = expect(result).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(0);
    const calls = exec.mock.calls.length;
    abort.abort();
    await assertion;
    await vi.runAllTimersAsync();
    expect(exec).toHaveBeenCalledTimes(calls);
  });

  it("runs the bootstrap in POSIX sh with Toybox-safe awk arguments across retries", () => {
    const script = readFileSync(scriptPath, "utf8");
    expect(script.startsWith("#!/bin/sh\n")).toBe(true);
    expect(script).not.toMatch(/\r/);
    expect(
      lintShellCommand(script, "toybox").filter((item) => item.code !== "stat-format"),
    ).toEqual([]);
    execFileSync(shell, ["-n", scriptPath]);
    const fixture = String.raw`
      seen=0
      timeout() { shift; "$@"; }
      sleep() { seen=$((seen + 1)); printf 'delay:%s\n' "$1"; }
      hostname() { printf '192.168.43.1\n192.168.43.2\n'; }
      ip() { printf '2: wlan0 inet 192.168.43.2/24 scope global\n'; }
      awk() {
        prior=
        for arg do
          if [ "$prior" = -v ]; then
            case "$arg" in
              *"
"*) echo 'multiline -v rejected' >&2; exit 9 ;;
            esac
          fi
          prior=$arg
        done
        command awk "$@"
      }
      adb() {
        case "$*" in
          "devices")
            if [ "$seen" -ge 2 ]; then printf '192.168.43.2:38513\tdevice\n'; fi ;;
          "mdns services")
            if [ "$seen" -lt 2 ]; then
              printf 'foreign _adb-tls-connect._tcp 192.168.1.3:40000\n'
            else
              printf 'phone _adb-tls-connect._tcp 192.168.43.2:38513\n'
            fi ;;
          "-s 192.168.43.2:38513 shell id") echo 'uid=2000(shell) gid=2000(shell)' ;;
        esac
        return 0
      }
      . "$0"
    `;
    const result = spawnSync(shell, ["-c", fixture, scriptPath], { encoding: "utf8" });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("delay:1\ndelay:2\n");
    expect(result.stdout).toContain("adb-tls connected to 192.168.43.2:38513 as uid=2000(shell)");
  });
});

describe("#17 Shizuku", () => {
  const identity = "uid=2000(shell) gid=2000(shell) groups=1015(sdcard_rw)";
  const readyOutput = `sdk=34\r\nrish.executable=yes\r\ndex.mode=664\r\ndex.mode=400\r\n${identity}\r\n`;

  it("distinguishes legacy API permission evidence from verified rish access", () => {
    const dump = `requested permissions:\n  ${SHIZUKU_PERMISSION}\nUser 0:\n  ${SHIZUKU_PERMISSION}: granted=true, flags=[ USER_SET ]`;
    expect(buildShizukuPermissionProbe("com.foxdebug.acode")).toBe(
      "dumpsys package com.foxdebug.acode",
    );
    expect(() => buildShizukuPermissionProbe("com.foxdebug.acode; id")).toThrow();
    expect(parseShizukuProbe(readyOutput, dump)).toMatchObject({
      androidSdk: 34,
      apiV23: { declared: true, grant: "granted" },
      dexMode: "400",
      dexReadOnly: true,
      ready: true,
      uid: 2000,
    });
    expect(
      parseShizukuProbe(readyOutput, dump.replace("granted=true", "granted=false")),
    ).toMatchObject({ ready: true, apiV23: { grant: "denied" } });
  });

  it("reports missing, writable and denied rish, with explicit grant and USB recovery steps", () => {
    expect(RISH_PROBE).toContain('chmod 400 "$dex"');
    expect(RISH_PROBE).toContain('[ -L "$rish" ]');
    expect(parseShizukuProbe(`sdk=34\nrish.executable=yes\ndex.mode=664\n${identity}`).ready).toBe(
      false,
    );
    expect(parseShizukuProbe("rish is missing").error).toBe("rish is missing");
    expect(parseShizukuProbe("uid=0(root) gid=0(root)").ready).toBe(false);
    expect(
      parseShizukuProbe(`rish probe failed\n${identity}\nSecurityException: Permission denied`),
    ).toMatchObject({
      ready: false,
      error: expect.stringContaining("denied rish access"),
      grantGuidance: expect.stringContaining("Allow"),
      fallback: { setupCommand: "adb tcpip 5555", connectCommand: "adb connect 127.0.0.1:5555" },
    });
  });
});

describe("#20 scoped staging", () => {
  it("quotes host and remote parameters and restricts staging to the shell temp directory", () => {
    const path = "/home/user/Owner's build; $(echo unexpected).apk";
    const command = buildScopedStagingCommand("127.0.0.1:39313", path, ["pm", "install", "-r"]);
    expect(command).toContain(`< ${shellQuote(path)}`);
    expect(command).toContain("/data/local/tmp/pungoe.XXXXXXXX");
    expect(command).toContain("shell -T");
    expect(() => shellQuote("a\0b")).toThrow();
    expect(() => buildScopedStagingCommand("phone", "../wrong.apk", ["cat"])).toThrow();
    expect(() => buildScopedStagingCommand("phone", "content://documents/apk", ["cat"])).toThrow();
  });

  it.each([
    { uid: "2000", mode: "400", expected: 0, consumer: "cat" },
    { uid: "2000", mode: "400", expected: 1, consumer: "false" },
    { uid: "2000", mode: "600", expected: 1, consumer: "cat" },
    { uid: "0", mode: "400", expected: 1, consumer: "cat" },
  ])(
    "cleans up staging for uid=$uid, mode=$mode and consumer=$consumer",
    ({ uid, mode, expected, consumer }) => {
      const dir = mkdtempSync(join(tmpdir(), "pungoe-staging-"));
      try {
        const script = buildScopedStagingScript([consumer]).replace("/data/local/tmp/", "./");
        const result = spawnSync(
          shell,
          [
            "-c",
            `
        id() { echo ${uid}; }
        stat() { if [ -d "$3" ]; then echo 2000:700; else echo 2000:${mode}; fi; }
        ${script}
      `,
          ],
          { cwd: dir, input: "fixture payload", encoding: "utf8" },
        );
        expect(result.status).toBe(expected);
        expect(result.stdout).toBe(expected === 0 ? "fixture payload" : "");
        expect(readdirSync(dir)).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe("#21 APK pipeline", () => {
  const input = {
    serial: "127.0.0.1:43231",
    apkPath: "/work/build/output.apk",
    packageName: "id.kuuhakuid.fixture",
    activity: ".MainActivity",
  };
  const logTime = "1798526152.123456789";
  const success = { exitCode: 0, output: "Success\n" };
  const launch = {
    exitCode: 0,
    output: "Starting: Intent { cmp=id.kuuhakuid.fixture/.MainActivity }\nStatus: ok\n",
  };
  const logs = [
    "12-29 10:21:24.456  3456  3456 E AndroidRuntime: FATAL EXCEPTION: main",
    "12-29 10:21:24.457  3456  3456 E AndroidRuntime: Process: id.kuuhakuid.fixture:worker, PID: 3456",
    "12-29 10:21:24.458  3456  3456 E AndroidRuntime: java.lang.IllegalStateException: invalid startup state",
    "12-29 10:21:24.459  3456  3456 E AndroidRuntime:   at id.kuuhakuid.fixture.Start.run(Start.java:10)",
    "12-29 10:21:24.460  1000  2433 E ActivityManager: ANR in id.kuuhakuid.fixture.other",
  ].join("\n");

  it("installs, launches, and analyzes only the target app's startup log window", async () => {
    const commands = buildApkPipeline(input);
    expect(commands.install).toMatch(/pm.*install.*-r/);
    expect(commands.launch).toContain("am start -W -n");
    expect(commands.logcat(logTime)).toContain(logTime);
    expect(() => commands.logcat("0; id")).toThrow();
    const run = vi.fn(async (cmd: string) => {
      if (cmd === commands.install) return success;
      if (cmd === commands.clock) return { exitCode: 0, output: logTime + "\n" };
      if (cmd === commands.launch) return launch;
      return { exitCode: 0, output: logs };
    });
    await expect(runApkPipeline(input, run)).resolves.toMatchObject({
      status: "startup_crash",
      crashes: {
        totalCrashes: 1,
        groups: [{ process: input.packageName + ":worker", kind: "crash" }],
      },
    });
    expect(run.mock.calls.map(([cmd]) => cmd)).toEqual([
      commands.install,
      commands.clock,
      commands.launch,
      commands.logcat(logTime),
    ]);
  });

  it("stops on package failure and distinguishes launch failure from missing crash evidence", async () => {
    const run = vi.fn(async () => ({
      exitCode: 0,
      output: "Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE]",
    }));
    await expect(runApkPipeline(input, run)).resolves.toMatchObject({ status: "install_failed" });
    expect(run).toHaveBeenCalledTimes(1);
    expect(buildApkPipelineReport(input.packageName, { install: success, launch }).status).toBe(
      "inconclusive",
    );
    const badLaunch = {
      exitCode: 0,
      output: "Error type 3\nError: Activity class does not exist.",
    };
    expect(
      buildApkPipelineReport(input.packageName, { install: success, launch: badLaunch }).status,
    ).toBe("launch_failed");
    expect(
      buildApkPipelineReport(input.packageName, {
        install: success,
        launch,
        logcat: { exitCode: 0, output: "--------- beginning of main\n" },
      }).status,
    ).toBe("started");
    expect(() => buildApkPipeline({ ...input, activity: ".Main;id" })).toThrow();
  });

  it("returns an inconclusive report when Android startup logs cannot be read", async () => {
    const commands = buildApkPipeline(input);
    const run = async (command: string) => {
      if (command === commands.install) return success;
      if (command === commands.clock) return { exitCode: 0, output: logTime };
      if (command === commands.launch) return launch;
      throw new Error("ADB transport disconnected");
    };
    await expect(runApkPipeline(input, run)).resolves.toMatchObject({
      status: "inconclusive",
      installOutput: "Success",
      crashes: undefined,
    });
  });
});

describe("#22 UI Automator", () => {
  it("decodes escaped text, redacts password and notification descendants, and validates tap bounds", () => {
    vi.stubGlobal("DOMParser", new Window().DOMParser);
    const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
      <hierarchy rotation="0">
        <node class="android.widget.Button" text="Save &amp; close" content-desc="Commit &quot;draft&quot;"
          resource-id="example:id/save" clickable="true" bounds="[600,104][700,168]" />
        <node class="android.widget.EditText" text="test-password" content-desc="Pin 0420"
          password="true" clickable="true" bounds="[0,0][1080,48]" />
        <node class="android.view.ViewGroup" package="com.android.systemui"
          resource-id="com.android.systemui:id/notification_stack_scroller">
          <node class="android.widget.TextView" text="private notification" content-desc="From a friend" />
        </node>
        <node text="Before&#10;after&#8238;" bounds="[-20,4][12,10]" />
      </hierarchy>`;
    const elements = parseUiAutomatorDump(xml);
    expect(elements[0]).toMatchObject({
      className: "android.widget.Button",
      text: "Save & close",
      contentDesc: 'Commit "draft"',
      resourceId: "example:id/save",
      clickable: true,
      bounds: [600, 104, 700, 168],
    });
    expect(elements[1]).toMatchObject({ text: "", contentDesc: "", redacted: true });
    expect(elements[3]).toMatchObject({ text: "", contentDesc: "", redacted: true });
    expect(elements[4].text).toBe("Before after");
    expect(JSON.stringify(elements)).not.toMatch(/test-password|0420|private notification/);
    expect(tapCommandForBounds(elements[0].bounds!)).toBe("input tap 650 136");
    expect(tapCommandForBounds("[-20,4][12,10]")).toBe("input tap 6 7");
    expect(tapCommandForBounds("[0,0][0,0]")).toBeUndefined();
    expect(tapCommandForBounds("[1,2][999999999999,4]")).toBeUndefined();
    const unredacted = parseUiAutomatorDump(xml, {
      redactPasswords: false,
      redactNotifications: false,
    });
    expect(unredacted[1].text).toBe("test-password");
    expect(unredacted[3].text).toBe("private notification");
    expect(() =>
      parseUiAutomatorDump('<!DOCTYPE hierarchy SYSTEM "https://example.test/x"><hierarchy/>'),
    ).toThrow("Unsupported");
    expect(() => parseUiAutomatorDump("<other/>")).toThrow("Invalid");
  });
});

describe("#26 thermal guard", () => {
  const battery = (extra = "") =>
    parseDumpsysBattery(
      `Current Battery Service state:\n  level: 28\n  scale: 200\n  status: 3\n  temperature: 368\n${extra}`,
    );

  it("uses device-wide thermal status, battery scale and charging state", () => {
    const status = parseDumpsysThermalStatus(
      "IsStatusOverride: false\r\nThermal Status: 3\r\nCached temperatures: mStatus=0",
    );
    expect(status).toBe(3);
    expect(parseDumpsysThermalStatus("Temperature: mStatus=3")).toBeUndefined();
    expect(parseDumpsysThermalStatus("Thermal Status: 7")).toBeUndefined();
    expect(evaluateThermalGuard(battery(), status)).toMatchObject({
      allowHeavyWork: false,
      suggestedDelayMs: 60_000,
    });
    expect(evaluateThermalGuard(battery(), 0)).toMatchObject({ suggestedDelayMs: 120_000 });
    expect(evaluateThermalGuard(battery("  status: 2"), 0)).toMatchObject({ allowHeavyWork: true });
    expect(evaluateThermalGuard(battery("  temperature: 435"), 1)).toMatchObject({
      suggestedDelayMs: 30_000,
    });
    expect(evaluateThermalGuard({})).toMatchObject({
      allowHeavyWork: false,
      reason: "Thermal readings are unavailable.",
    });
  });

  it("serves the guard decision from the existing uid-checked device_adb tool", async () => {
    const [tool] = createWirelessAdbTools({
      hasShell: true,
      shellExec: async (cmd) => {
        if (cmd.startsWith("command -v")) return "yes";
        if (cmd === "adb devices") return "127.0.0.1:5555\tdevice\n";
        if (cmd.includes("shell id")) return "uid=2000(shell) gid=2000(shell)";
        if (cmd.includes("dumpsys battery")) return "temperature: 370\nlevel: 63\n__RC__:0";
        return "Thermal Status: 3\n__RC__:0";
      },
    });
    const result = await tool.execute(
      { action: "dumpsys_summary", target: "thermal" } as never,
      {} as never,
      { abortSignal: new AbortController().signal } as never,
    );
    expect(result.output[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining('"allowHeavyWork": false'),
    });
  });
});

describe("#29 model scoreboard and #30 task routing", () => {
  const fast = { providerId: "proxy", modelId: "flash:free", contextWindow: 32_000, free: true };
  const deep = {
    providerId: "official",
    modelId: "architect",
    contextWindow: 128_000,
    reasoning: true,
    tools: true,
  };
  const vision = { ...deep, modelId: "vision", vision: true };
  const sample = { success: true, ttftMs: 350, tokensPerSecond: 70 };

  it("keeps pure rolling samples bounded by model and measures both success and decode speed", () => {
    const first = recordModelSample([], fast, sample);
    let board = recordModelSample(first, fast, {
      success: false,
      ttftMs: 10,
      tokensPerSecond: 1000,
    });
    board = recordModelSample(board, fast, { success: true, ttftMs: 450, tokensPerSecond: 50 });
    expect(first[0].samples).toHaveLength(1);
    expect(getModelStats(JSON.parse(JSON.stringify(board)), fast)).toEqual({
      sampleCount: 3,
      successRate: 2 / 3,
      errorRate: 1 / 3,
      ttftMs: 400,
      tokensPerSecond: 60,
    });
    expect(getModelStats(board, { ...fast, providerId: "other" }).sampleCount).toBe(0);
    for (let i = 0; i < MODEL_HISTORY_LIMIT; i++)
      board = recordModelSample(board, fast, { success: false });
    expect(getModelStats(board, fast)).toMatchObject({
      sampleCount: MODEL_HISTORY_LIMIT,
      errorRate: 1,
      ttftMs: undefined,
    });
    for (let i = 0; i < SCOREBOARD_MODEL_LIMIT; i++) {
      board = recordModelSample(board, { providerId: "local", modelId: String(i) }, sample);
    }
    expect(board).toHaveLength(SCOREBOARD_MODEL_LIMIT);
    expect(getModelStats(board, fast).sampleCount).toBe(0);
  });

  it.each([
    ["Summarize the changelog.", "chore"],
    ["Implement pagination in the router.", "coding"],
    ["Fix the startup crash.", "debug"],
    ["Design the system for offline synchronization.", "architecture"],
    ["Analyze this screenshot.", "vision"],
  ])("classifies %s as %s", (prompt, kind) => {
    expect(classifyModelTask({ prompt })).toBe(kind);
  });

  it("routes for task capabilities, cost, context, latency and learned reliability", () => {
    const models = [fast, deep, vision];
    expect(routeTaskModel({ prompt: "Plan a system design" }, models).model).toBe(deep);
    expect(routeTaskModel({ prompt: "Summarize", preferFree: true }, models).model).toBe(fast);
    expect(routeTaskModel({ prompt: "What is this?", hasImages: true }, models).model).toBe(vision);
    expect(
      routeTaskModel(
        { prompt: "Implement", requireTools: true, requiredContextTokens: 64_000 },
        models,
      ).model,
    ).toBe(deep);
    expect(
      routeTaskModel({ prompt: "Implement", requiredContextTokens: 200_000 }, models).model,
    ).toBeUndefined();

    let board: ModelScoreboard = [];
    const peer = { ...fast, modelId: "peer", free: false };
    for (let i = 0; i < 8; i++) {
      board = recordModelSample(board, fast, sample);
      board = recordModelSample(board, peer, { success: true, ttftMs: 3000, tokensPerSecond: 10 });
    }
    expect(routeTaskModel({ prompt: "Summarize" }, [peer, fast], board).model).toBe(fast);
    for (let i = 0; i < MODEL_HISTORY_LIMIT; i++)
      board = recordModelSample(board, fast, { success: false });
    expect(
      routeTaskModel({ prompt: "Summarize", preferFree: true }, [fast, peer], board).model,
    ).toBe(peer);
  });
});

describe("#32 BYOK rotation", () => {
  it("rotates eligible keys, deduplicates them, and hides keys even when labels contain secrets", () => {
    const first = "sk-fixture-alpha-4423";
    const second = "sk-fixture-beta-9812";
    const pool = [
      { key: first, label: "work " + first },
      { key: second, label: "backup" },
    ];
    const rotation = new KeyRotation([...pool, { key: ` ${first} `, label: "duplicate" }]);
    const a = rotation.next(1000)!;
    expect(a.use((key, label) => [key, label])).toEqual([first, "work " + first]);
    a.onQuota(1000, 200);
    const b = rotation.next(1050)!;
    expect(b.use((key) => key)).toBe(second);
    b.onQuota(1050, 300);
    expect(rotation.next(1199)).toBeUndefined();
    expect(rotation.next(1200)?.use((key) => key)).toBe(first);
    expect(JSON.stringify([redactKeyPool(pool), rotation, a, b])).not.toMatch(
      /sk-fixture|work|backup/,
    );
    expect(redactKeyPool(pool)).toEqual([{ label: "Key 1" }, { label: "Key 2" }]);
    expect(new KeyRotation([{ label: "empty", key: "  " }]).next(0)).toBeUndefined();
  });
});

describe("#33 local model discovery", () => {
  it("rejects targets outside the explicitly authorized LAN or loopback scope before fetching", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    await expect(scanLocalModels({ confirmed: false, host: "localhost" })).rejects.toThrow(
      "Confirm",
    );
    for (const host of [
      "example.org",
      "127.0.0.1@192.168.1.1",
      "192.168.1.1:8080",
      "http://127.0.0.1",
      "169.254.169.254",
      "100.100.100.200",
      "172.32.0.1",
      "0.0.0.0",
      "2130706433",
      "0177.0.0.1",
      "0x7f.0.0.1",
      "127.1",
      "127.0.0.1/24",
      "[::ffff:127.0.0.1]",
      "fe80::1%wlan0",
      "192.168.0.1\\@127.0.0.1",
      "[fd00::1",
    ]) {
      await expect(scanLocalModels({ confirmed: true, host })).rejects.toThrow("literal");
    }
    await expect(
      scanLocalModels({ confirmed: true, host: "localhost", providers: ["constructor" as never] }),
    ).rejects.toThrow("Unsupported");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(
      buildLocalDiscoveryTargets({ confirmed: true, host: "fd00::1", providers: ["ollama"] })[0]
        ?.url,
    ).toBe("http://[fd00::1]:11434/api/tags");
  });

  it("reads all three standard provider endpoints without credentials or redirects", async () => {
    const fetchSpy = vi.fn(async (url: string, _init?: RequestInit) => {
      if (url.includes("11434"))
        return Response.json({
          models: [{ model: "qwen2.5:7b" }, { name: "llama3.2:3b" }, { model: "qwen2.5:7b" }],
        });
      if (url.includes("1234"))
        return Response.json({ data: [{ id: "local/qwen" }, { id: "http://bad.test" }] });
      return Response.json({ data: [{ id: "small.gguf" }] });
    });
    vi.stubGlobal("fetch", fetchSpy);
    const results = await scanLocalModels({ confirmed: true, host: "localhost" });
    expect(results.map((result) => [result.url, result.models])).toEqual([
      ["http://127.0.0.1:11434/api/tags", ["qwen2.5:7b", "llama3.2:3b"]],
      ["http://127.0.0.1:1234/v1/models", ["local/qwen"]],
      ["http://127.0.0.1:8080/v1/models", ["small.gguf"]],
    ]);
    expect(results.every(({ status }) => status === "available")).toBe(true);
    for (const call of fetchSpy.mock.calls) {
      expect(call[1]).toMatchObject({
        method: "GET",
        redirect: "error",
        credentials: "omit",
        referrerPolicy: "no-referrer",
      });
    }
  });

  it("does not follow a redirect, consume oversized model lists, or start an aborted scan", async () => {
    const fetchSpy = vi.fn(async (url: string) =>
      url.includes("11434")
        ? Response.redirect("https://example.test/v1/models")
        : new Response("x".repeat(256_001)),
    );
    vi.stubGlobal("fetch", fetchSpy);
    const config = { confirmed: true, host: "192.168.1.50" };
    const results = await scanLocalModels(config);
    expect(results.map(({ status }) => status)).toEqual([
      "unavailable",
      "unavailable",
      "unavailable",
    ]);
    const abort = new AbortController();
    abort.abort();
    await expect(scanLocalModels(config, abort.signal)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });
});

describe("#34 budget meter and #35 prompt cache", () => {
  it("estimates cached and uncached usage once and keeps UTC windows and session totals", () => {
    const estimate = estimateBudgetUsage(
      {
        input: 100_000,
        output: 20_000,
        cacheRead: 400_000,
        cacheWrite: 90_000,
        cacheWrite1h: 10_000,
      },
      { input: 1, output: 4, cacheRead: 0.1, cacheWrite: 2, cacheWrite1h: 4 },
    );
    expect(estimate.tokens).toBe(610_000);
    expect(estimate.usd).toBeCloseTo(0.42);
    expect(() => estimateBudgetUsage({ cacheWrite: 10, cacheWrite1h: 11 }, {})).toThrow();
    const first = recordBudgetUsage(undefined, "a", Date.UTC(2026, 11, 30), estimate);
    const next = recordBudgetUsage(first, "b", Date.UTC(2026, 11, 31), estimate);
    expect(next.daily.tokens).toBe(610_000);
    expect(next.monthly.tokens).toBe(1_220_000);
    const final = recordBudgetUsage(next, "a", Date.UTC(2027, 0, 1), estimate);
    expect(final.monthly.tokens).toBe(610_000);
    expect(final.sessions.a.tokens).toBe(1_220_000);
    expect(final.sessions.b.tokens).toBe(610_000);
    expect(first.sessions.a.tokens).toBe(610_000);
  });

  it("warns by period and can deny a projected overage without charging it", () => {
    const now = Date.UTC(2026, 11, 29);
    const meter = recordBudgetUsage(undefined, "session", now, { tokens: 80, usd: 0.1 });
    const limits = { session: { tokens: 100 }, daily: { usd: 0.3 } };
    expect(checkBudget(meter, "session", now, { limits })).toMatchObject({
      softWarning: true,
      hardStop: false,
      warnings: [{ period: "session", overLimit: false }],
    });
    expect(
      checkBudget(meter, "session", now, { limits, hardStop: true }, { tokens: 20, usd: 0.2 })
        .hardStop,
    ).toBe(false);
    expect(
      checkBudget(meter, "session", now, { limits, hardStop: true }, { tokens: 21, usd: 0.21 })
        .hardStop,
    ).toBe(true);
    expect(checkBudget(meter, "session", now, { limits }, { tokens: 21, usd: 0.21 }).hardStop).toBe(
      false,
    );
    expect(meter.daily).toEqual({ tokens: 80, usd: 0.1 });
  });

  it("reports cache hit ratio including writes and preserves the static prefix exports", () => {
    expect(computeCacheStats({ input: 150, cacheRead: 700, cacheWrite: 150 })).toEqual({
      cacheReadTokens: 700,
      uncachedTokens: 300,
      hitRatioPercent: 70,
      estimatedSavedTokens: 700,
    });
    expect(
      computeCacheStats({ input: -10, cacheRead: Infinity, cacheWrite: 0 }).hitRatioPercent,
    ).toBe(0);
    expect(computeCacheStats({ cacheRead: 100 }).hitRatioPercent).toBe(100);
    expect(SovereignPrefixReader).toBeTypeOf("function");
    expect(sovereignSection).toBeTypeOf("function");
  });
});

describe("#36 model badges", () => {
  it("renders all advertised capabilities and omits unknown or absent capabilities", () => {
    const badges = ModelCapabilityBadges({
      vision: true,
      tools: true,
      stream: true,
      reasoning: true,
      contextWindow: 128_000,
      free: true,
    });
    expect(isValidElement(badges)).toBe(true);
    expect(
      badges?.props.children.map((badge: { props: { children: string } }) => badge.props.children),
    ).toEqual(["Vision", "Tools", "Reasoning", "Stream", "Context 128k", "Free tier"]);
    expect(ModelCapabilityBadges({ tools: false, contextWindow: Infinity })).toBeNull();
  });
});
