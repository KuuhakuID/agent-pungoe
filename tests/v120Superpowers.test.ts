import { describe, expect, it } from "vitest";
import { scanDiffForLeaks } from "../src/core/leakGuard";
import { classifyMutationRisk } from "../src/permissions/mutationGate";
import { buildSettingCommand, SAFE_SETTINGS_PRESETS } from "../src/tools/androidSettings";
import {
  buildDeviceAppCommand,
  formatAppHistory,
  isValidPackageName,
  recordAppSnapshot,
  rollbackCommandFor,
  type AppSnapshot,
  type DeviceAppAction,
} from "../src/tools/deviceApp";
import {
  parseDumpsysBattery,
  parseDumpsysMeminfo,
  parseDumpsysTopActivity,
} from "../src/tools/dumpsysParser";
import { analyzeLogcatCrashes, formatCrashSummary } from "../src/tools/logcatAnalyzer";
import { validateFileSyntax } from "../src/tools/syntaxCheck";

const PKG = "com.example.demo";

describe("Android app commands and history", () => {
  it("validates package names and rejects command injection", () => {
    expect(isValidPackageName("Example_1._2.feature")).toBe(true);
    expect(isValidPackageName(PKG)).toBe(true);
    for (const invalid of [
      "",
      "demo",
      ".example",
      "1com.example",
      "com..example",
      "com.example.",
      "com.exam-ple",
      "com.example\n",
      "com.example\r",
      "com.example ",
      "com.example;id",
      "$(id)",
      "com.example'",
      "com.exämple",
    ]) {
      expect(isValidPackageName(invalid)).toBe(false);
      expect(() => buildDeviceAppCommand("disable", invalid)).toThrow(/valid Android package/);
    }
    expect(() => buildDeviceAppCommand("list", "com.example;id")).toThrow();
    expect(() => buildDeviceAppCommand("constructor" as DeviceAppAction, PKG)).toThrow(/Unknown/);
  });

  it.each<[DeviceAppAction, string]>([
    ["info", "dumpsys package"],
    ["clear_cache", "pm clear --cache-only"],
    ["disable", "pm disable-user --user 0"],
    ["enable", "pm enable"],
    ["force_stop", "am force-stop"],
    ["uninstall", "pm uninstall --user 0"],
    ["restore", "cmd package install-existing --user 0"],
  ])("builds the %s command", (action, command) => {
    expect(buildDeviceAppCommand(action, PKG)).toBe(`${command} ${PKG}`);
    expect(() => buildDeviceAppCommand(action)).toThrow(/valid Android package/);
  });

  it("lists packages and restricts permission output to permission sections", () => {
    expect(buildDeviceAppCommand("list")).toBe("pm list packages");
    expect(buildDeviceAppCommand("list", PKG)).toBe(`pm list packages ${PKG}`);
    expect(buildDeviceAppCommand("permissions", PKG)).toContain(
      `dumpsys package ${PKG} | awk '/permissions:$/`,
    );
    expect(() => buildDeviceAppCommand("permissions")).toThrow();
  });

  it("generates rollback only when the prior state requires it", () => {
    const snapshot = { packageName: PKG, timestamp: 1 };
    expect(rollbackCommandFor({ ...snapshot, action: "disable", wasEnabled: true })).toBe(
      `pm enable ${PKG}`,
    );
    expect(rollbackCommandFor({ ...snapshot, action: "enable", wasEnabled: false })).toBe(
      `pm disable-user --user 0 ${PKG}`,
    );
    expect(rollbackCommandFor({ ...snapshot, action: "uninstall", wasInstalled: true })).toBe(
      `cmd package install-existing --user 0 ${PKG}`,
    );
    expect(rollbackCommandFor({ ...snapshot, action: "restore", wasInstalled: false })).toBe(
      `pm uninstall --user 0 ${PKG}`,
    );
    expect(
      rollbackCommandFor({ ...snapshot, action: "uninstall", wasInstalled: false }),
    ).toBeUndefined();
    expect(
      rollbackCommandFor({ ...snapshot, action: "restore", wasInstalled: true }),
    ).toBeUndefined();
    expect(
      rollbackCommandFor({ ...snapshot, action: "disable", wasEnabled: false }),
    ).toBeUndefined();
    expect(rollbackCommandFor({ ...snapshot, action: "enable" })).toBeUndefined();
    expect(rollbackCommandFor({ ...snapshot, action: "clear_cache" })).toBeUndefined();
    expect(rollbackCommandFor({ ...snapshot, action: "force_stop" })).toBeUndefined();
    expect(() =>
      rollbackCommandFor({
        ...snapshot,
        packageName: "com.example;id",
        action: "disable",
        wasEnabled: true,
      }),
    ).toThrow();
  });

  it("caps history at 100 snapshots and formats newest first without mutating inputs", () => {
    const ledger: AppSnapshot[] = Array.from({ length: 100 }, (_, timestamp) => ({
      packageName: PKG,
      timestamp,
      action: "force_stop",
    }));
    const entry = {
      packageName: PKG,
      action: "disable",
      wasEnabled: true,
      timestamp: 100,
    } as const;
    const next = recordAppSnapshot(ledger, entry);
    expect(ledger[0].timestamp).toBe(0);
    expect(next).toHaveLength(100);
    expect(next[0]).toEqual(entry);
    expect(next[99].timestamp).toBe(1);
    expect(recordAppSnapshot(next, ledger[0])).toEqual(next);
    expect(formatAppHistory([...next].reverse()).split("\n")[0]).toBe(
      `1970-01-01T00:00:00.100Z disable ${PKG} (rollback: pm enable ${PKG})`,
    );
    expect(formatAppHistory([...ledger, entry]).split("\n")).toHaveLength(100);
    expect(formatAppHistory([])).toBe("No Android app history.");
  });
});

describe("logcat crash and ANR grouping", () => {
  it("groups threadtime crashes by process, exception and frame instead of PID or line numbers", () => {
    const crash = (pid: number, sourceLine: number) => [
      `12-29 14:01:00.001 ${pid} 101 E AndroidRuntime: FATAL EXCEPTION: main`,
      `12-29 14:01:00.002 ${pid} 101 E AndroidRuntime: Process: ${PKG}, PID: ${pid}`,
      `12-29 14:01:00.003 ${pid} 101 E AndroidRuntime: java.lang.IllegalStateException: request ${pid}`,
      `12-29 14:01:00.004 ${pid} 101 E UnrelatedTag: at com.example.Other.work(Other.java:41)`,
      `12-29 14:01:00.005 ${pid} 101 E AndroidRuntime:    at ${PKG}.Main.start(Main.java:${sourceLine})`,
      `12-29 14:01:00.006 ${pid} 101 E AndroidRuntime: Caused by: java.io.IOException: fixture`,
    ];
    const anr = [
      `12-29 14:01:00.100 321 111 E ActivityManager: ANR in ${PKG} (${PKG}/.Main)`,
      "12-29 14:01:00.110 321 111 E ActivityManager: PID: 102",
      "12-29 14:01:00.120 321 111 E ActivityManager: Reason: Input dispatching timed out",
    ];
    const raw = [...crash(102, 12), ...anr, ...crash(103, 15), ...anr].join("\r\n");
    const result = analyzeLogcatCrashes(raw);
    expect(result).toMatchObject({
      totalCrashes: 4,
      uniqueCrashes: 2,
      groups: [
        {
          kind: "crash",
          process: PKG,
          count: 2,
          exception: "java.lang.IllegalStateException: request 102",
          topFrames: [`${PKG}.Main.start(Main.java:12)`],
        },
        {
          kind: "anr",
          process: PKG,
          count: 2,
          reason: "Input dispatching timed out",
          topFrames: [],
        },
      ],
    });
    expect(result.groups[0].signature).not.toBe(result.groups[1].signature);
    expect(formatCrashSummary(result)).toContain(
      "2x ANR (com.example.demo): Input dispatching timed out",
    );
    expect(formatCrashSummary(result)).toContain(`  at ${PKG}.Main.start(Main.java:12)`);
    expect(formatCrashSummary(analyzeLogcatCrashes(raw, 1.9))).toContain("1 group omitted.");
    expect(analyzeLogcatCrashes(raw, -1)).toEqual({
      totalCrashes: 4,
      uniqueCrashes: 2,
      groups: [],
    });
    expect(analyzeLogcatCrashes(raw, NaN)).toEqual(result);
  });

  it("keeps interleaved PIDs separate and accepts brief, long, and plain stack traces", () => {
    const mixed = [
      "E/AndroidRuntime( 21): FATAL EXCEPTION: worker",
      "E/AndroidRuntime( 22): FATAL EXCEPTION: ui",
      `E/AndroidRuntime( 22): Process: ${PKG}, PID: 22`,
      `E/AndroidRuntime( 21): Process: ${PKG}:worker, PID: 21`,
      "E/AndroidRuntime( 22): java.lang.AssertionError: fixture",
      "E/AndroidRuntime( 21): java.lang.IllegalArgumentException",
      "[ 12-29 14:01:01.123    21:   21 E/AndroidRuntime ]",
      ...Array.from({ length: 6 }, (_, n) => `    at Worker.run${n}(Worker.java:${n})`),
      "",
      "AndroidRuntime: java.lang.OutOfMemoryError: fixture",
      "    at Main.alloc(Main.java:7)",
      "FATAL EXCEPTION IN SYSTEM PROCESS: main",
      "java.lang.RuntimeException: fixture",
    ].join("\n");
    const { groups, uniqueCrashes } = analyzeLogcatCrashes(mixed);
    expect(uniqueCrashes).toBe(4);
    expect(groups[0]).toMatchObject({
      process: `${PKG}:worker`,
      exception: "java.lang.IllegalArgumentException",
    });
    expect(groups[0].topFrames).toHaveLength(4);
    expect(groups[1]).toMatchObject({
      process: PKG,
      exception: "java.lang.AssertionError: fixture",
    });
    expect(groups[2].topFrames).toEqual(["Main.alloc(Main.java:7)"]);
    expect(groups[3].exception).toBe("java.lang.RuntimeException: fixture");
    expect(
      formatCrashSummary(analyzeLogcatCrashes("I/AndroidRuntime( 21): Shutting down VM")),
    ).toBe("No crashes or ANRs found.");
  });
});

describe("dumpsys parsing", () => {
  it("parses Android 14 battery output, including units, false flags and zeroes", () => {
    const raw = `Current Battery Service state:
  AC powered: false
  USB powered: true
  Wireless powered: false
  Dock powered: false
  Max charging current: 900000
  status: 2
  health: 2
  present: true
  level: 62
  scale: 100
  voltage: 3912
  temperature: 289
  technology: Li-ion`;
    expect(parseDumpsysBattery(raw.replace(/\n/g, "\r\n"))).toEqual({
      acPowered: false,
      usbPowered: true,
      wirelessPowered: false,
      dockPowered: false,
      status: 2,
      health: 2,
      present: true,
      level: 62,
      scale: 100,
      voltageMv: 3912,
      temperatureC: 28.9,
      technology: "Li-ion",
    });
    expect(
      parseDumpsysBattery(
        "  level: 0\n  temperature: -12\n  health: unknown\n  present: maybe\n  technology:   ",
      ),
    ).toEqual({ level: 0, temperatureC: -1.2 });
    expect(parseDumpsysBattery("Permission denied")).toEqual({});
  });

  it("parses Android 14 system and per-app memory totals", () => {
    expect(
      parseDumpsysMeminfo(`Total RAM: 7,551,208K (status normal)
 Free RAM: 2,023,192K (124,308K cached pss + 98,884K cached kernel)
 Used RAM: 5,202,628K (781,624K kernel)
 Lost RAM:   325,388K
 ZRAM: 202,000K physical used
`),
    ).toEqual({ totalRamKb: 7551208, freeRamKb: 2023192, usedRamKb: 5202628, lostRamKb: 325388 });
    expect(
      parseDumpsysMeminfo(`App Summary\n TOTAL PSS: 18,448 TOTAL RSS: 67408 TOTAL SWAP PSS: 0`),
    ).toEqual({ totalPssKb: 18448, totalRssKb: 67408, totalSwapPssKb: 0 });
    expect(
      parseDumpsysMeminfo("Free RAM: 12,34K\nUsed RAM: 99999999999999999K\nTOTAL PSS: 8.25"),
    ).toEqual({});
  });

  it("prefers the top resumed Android 14 activity and falls back to focused or ACTIVITY output", () => {
    const raw = `  mCurrentFocus=Window{2222222 u0 com.example.window/.Window}
  mResumedActivity: ActivityRecord{1234567 u0 com.example.other/.Other t9}
  topResumedActivity=ActivityRecord{511c812 u10 ${PKG}/.MainActivity t42}`;
    expect(parseDumpsysTopActivity(raw)).toEqual({
      packageName: PKG,
      activity: `${PKG}.MainActivity`,
      taskId: 42,
      userId: 10,
    });
    expect(
      parseDumpsysTopActivity(
        `  mTopResumedActivity=null\nmCurrentFocus=Window{8ab u0 ${PKG}/${PKG}.MainActivity}`,
      ),
    ).toEqual({ packageName: PKG, activity: `${PKG}.MainActivity`, userId: 0 });
    expect(parseDumpsysTopActivity(`ACTIVITY ${PKG}/.MainActivity abcd pid=2031`)).toEqual({
      packageName: PKG,
      activity: `${PKG}.MainActivity`,
      pid: 2031,
    });
    expect(parseDumpsysTopActivity("  mCurrentFocus=null\nPermission denied")).toBeUndefined();
  });
});

describe("Android settings allowlist", () => {
  it("publishes only the five curated presets and their namespaces", () => {
    expect(SAFE_SETTINGS_PRESETS.map(({ id }) => id)).toEqual([
      "animator_duration_scale",
      "transition_animation_scale",
      "window_animation_scale",
      "stay_on_while_plugged_in",
      "show_touches",
    ]);
    for (const { id, namespace, key, description, allowedValues } of SAFE_SETTINGS_PRESETS) {
      expect(id).toBe(key);
      expect(description.length).toBeGreaterThan(0);
      expect(buildSettingCommand(id, allowedValues[0]).command).toBe(
        `settings put ${namespace} ${key} ${allowedValues[0]}`,
      );
    }
    expect(buildSettingCommand("show_touches", "1", "0").command).toBe(
      "settings put system show_touches 1",
    );
  });

  it("preserves stored values, restores absence and warns when previous state is missing", () => {
    expect(buildSettingCommand("animator_duration_scale", "0.5", "1.0")).toEqual({
      command: "settings put global animator_duration_scale 0.5",
      restoreCommand: "settings put global animator_duration_scale 1.0",
    });
    expect(buildSettingCommand("window_animation_scale", "0", "0.50").restoreCommand).toBe(
      "settings put global window_animation_scale 0.50",
    );
    expect(buildSettingCommand("show_touches", "0", "null").restoreCommand).toBe(
      "settings delete system show_touches",
    );
    expect(buildSettingCommand("stay_on_while_plugged_in", "15", "7").restoreCommand).toBe(
      "settings put global stay_on_while_plugged_in 7",
    );
    expect(buildSettingCommand("show_touches", "1")).toMatchObject({
      restoreCommand: undefined,
      warning: expect.any(String),
    });
  });

  it("rejects disallowed presets and values, including unsafe rollback input", () => {
    for (const id of ["constructor", "__proto__", "adb_enabled", "show_touches;id"]) {
      expect(() => buildSettingCommand(id, "1")).toThrow(/Unknown/);
    }
    for (const value of ["", "2", "1 ", "1\n", "1;id", "$(id)", "null"]) {
      expect(() => buildSettingCommand("show_touches", value)).toThrow(/allowlist/);
    }
    for (const previous of ["", "$(id)", "1.0\n", "0.51", "1.000000000000000000001", "null;id"]) {
      expect(() => buildSettingCommand("window_animation_scale", "1", previous)).toThrow(
        /Previous value/,
      );
    }
    expect(() => buildSettingCommand("stay_on_while_plugged_in", "16")).toThrow();
  });
});

describe("syntax checks", () => {
  it("validates JSON with a line estimate and skips unsupported extensions", () => {
    expect(validateFileSyntax("settings.JSON", '{"ok": true}')).toEqual([]);
    expect(validateFileSyntax("settings.json", '{\r\n  "x": false,\r\n  "y": }')).toEqual([
      { line: 3, severity: "error", message: "Invalid JSON." },
    ]);
    expect(validateFileSyntax("settings.json", "{\n")[0]).toMatchObject({
      line: 2,
      severity: "error",
    });
    expect(validateFileSyntax("settings.json", "")[0].line).toBe(1);
    expect(validateFileSyntax("settings.json", "line 99 column 1")[0].line).toBe(1);
    expect(validateFileSyntax("notes.txt", "{'")).toEqual([]);
  });

  it("runs shell dialect advisories, skips heredocs and handles comments, escapes and multiline quotes", () => {
    expect(validateFileSyntax("job.sh", "[[ -e file ]] && grep -P match file\n")).toEqual([
      { severity: "warning", message: expect.stringContaining("portable shell") },
      { severity: "warning", message: expect.stringContaining("grep -P") },
    ]);
    expect(validateFileSyntax("job.bash", "[[ -e file ]]\n")).toEqual([]);
    expect(validateFileSyntax("job.sh", "#!/usr/bin/env bash\n[[ -e file ]]\n")).toEqual([]);
    const shell = [
      "#!/bin/sh",
      "echo ready # a ' comment",
      'echo escaped\\"',
      "echo 'multi",
      "line'",
      "cat <<-'END_DOC'",
      "\t' and [[",
      "\tEND_DOC",
      'echo "$(printf \'%s\' "it\'s ready")"',
    ].join("\n");
    expect(validateFileSyntax("job.sh", shell)).toEqual([]);
    expect(validateFileSyntax("job.bash", "echo $'can\\'t'\n")).toEqual([]);
    expect(validateFileSyntax("job.sh", "echo ok\necho 'unterminated")[0]).toMatchObject({
      line: 2,
      severity: "error",
    });
    expect(validateFileSyntax("job.sh", 'echo "unterminated')[0].severity).toBe("error");
  });

  it("balances JS and TS delimiters while skipping literals, regexes and comments", () => {
    const scoped = [
      "#!/usr/bin/env node",
      '/* } [ */ const array = [\'}\', "[\\"]"]; // (',
      "const re = /[})\\]]+/;",
      "const n = array.length / (2 + 1);",
      "if (n) /[}]/.test('}');",
      "const title = `raw ] } \\${ignored} ${`inner ${String({ a: ']' })}`} end`;",
    ].join("\n");
    expect(validateFileSyntax("index.mjs", scoped)).toEqual([]);
    expect(
      validateFileSyntax("index.mts", "export const list: Array<{name: string}> = [];\n"),
    ).toEqual([]);
    expect(validateFileSyntax("index.ts", "const x = {\r\n options: [1,2}\r\n}")[0]).toMatchObject({
      line: 2,
      severity: "error",
    });
    expect(validateFileSyntax("index.cjs", "// }\nconst x = { sample: 1")[0]).toMatchObject({
      line: 2,
      message: "Missing closing bracket }.",
    });
    expect(validateFileSyntax("index.js", "const x = `literal ${[1,2}`")[0].message).toContain(
      "Unexpected closing",
    );
    expect(validateFileSyntax("index.js", "/* unterminated")[0].message).toContain("block comment");
    expect(validateFileSyntax("index.js", "const x = '\\'")[0].message).toContain("string");
    expect(validateFileSyntax("index.js", "const x = `unterminated")[0].message).toContain(
      "template literal",
    );
  });
});

describe("diff leak guard", () => {
  it("flags added secrets, JWTs, PEM blocks, seed references and home paths without echoing values", () => {
    const token = "sk-" + "Example".repeat(4);
    const jwt = ["eyJhbGciOiJub25lIn0", "eyJzdWIiOiJmaWN0aW9uIn0", ""].join(".");
    const body = "QmFzZTY0RmljdGlvbiBPbmx5";
    const paths = [
      "/Users/example-user/work",
      "/home/example-user/config",
      "C:\\Users\\example-user\\work",
    ];
    const findings = scanDiffForLeaks(
      [
        `+++ b/${token}`,
        `-API_KEY=${token}`,
        ` API_KEY=${token}`,
        "+const answer = 42;",
        `+API_KEY=${token}`,
        `+authorization: Bearer ${jwt}`,
        "+-----BEGIN PRIVATE KEY-----",
        `+${body}`,
        "+-----END PRIVATE KEY-----",
        "+include ./opencode-seed.json",
        ...paths.map((path) => `+dir=${path}`),
        '+dir="C:\\\\Users\\\\example-user\\\\project"',
      ].join("\r\n"),
    );
    expect(findings.map(({ line, kind }) => [line, kind])).toEqual([
      [5, "secret"],
      [6, "secret"],
      [7, "pem"],
      [10, "seed-file"],
      [11, "home-path"],
      [12, "home-path"],
      [13, "home-path"],
      [14, "home-path"],
    ]);
    const serialized = JSON.stringify(findings);
    for (const value of [token, jwt, body, ...paths, "example-user"])
      expect(serialized).not.toContain(value);
  });

  it("flags partial PEM additions and ignores context, normal URLs and lookalike files", () => {
    expect(scanDiffForLeaks(" -----BEGIN PRIVATE KEY-----\n+-----END PRIVATE KEY-----")).toEqual([
      { line: 2, kind: "pem", message: expect.any(String) },
    ]);
    expect(
      scanDiffForLeaks(
        "+-----BEGIN CERTIFICATE-----\n+pem-placeholder\n+-----END CERTIFICATE-----",
      ),
    ).toHaveLength(1);
    expect(
      scanDiffForLeaks(
        "--- a/opencode-seed.json\n+++ b/opencode-seed.json\n-KEY=removed\n+ https://example.test/home/user\n+ ./x-opencode-seed.json\n+ opencode-seed.json.bak\n+API_KEY=[REDACTED]",
      ),
    ).toEqual([]);
    expect(
      scanDiffForLeaks(
        "+export SESSION_TOKEN='" +
          "fictitious-credential" +
          "'\n+" +
          "glpat-" +
          "Synthetic".repeat(3),
      ),
    ).toHaveLength(2);
  });

  it("detects distinct leak categories on the same added line", () => {
    const token = "sk-" + "FakeFixture".repeat(3);
    const findings = scanDiffForLeaks(`+-----BEGIN CERTIFICATE----- ${token} [/home/example-user]`);
    expect(findings.map(({ kind }) => kind)).toEqual(["pem", "secret", "home-path"]);
    expect(JSON.stringify(findings)).not.toContain(token);
  });
});

describe("mutation risk classification", () => {
  it.each<[string, string | undefined, string]>([
    ["read", undefined, "read"],
    ["syntax_check", undefined, "read"],
    ["logcat_analyzer", undefined, "read"],
    ["dumpsys", undefined, "read"],
    ["leak_guard", undefined, "read"],
    ["write", undefined, "workspace"],
    ["edit", undefined, "workspace"],
    ["move_path", undefined, "workspace"],
    ["delete_path", undefined, "destructive"],
    ["device_app", "list", "read"],
    ["device_app", "info", "read"],
    ["device_app", "permissions", "read"],
    ["device_app", "history", "read"],
    ["device_app", "enable", "device"],
    ["device_app", "disable", "device"],
    ["device_app", "clear_cache", "device"],
    ["device_app", "force_stop", "device"],
    ["device_app", "restore", "device"],
    ["device_app", "uninstall", "destructive"],
    ["device_app", undefined, "destructive"],
    ["android_settings", undefined, "device"],
    ["android_settings", "get", "read"],
    ["android_settings", "restore", "device"],
    ["device_adb", "status", "read"],
    ["device_adb", "logcat", "read"],
    ["device_adb", "battery", "read"],
    ["device_adb", "auto_connect", "device"],
    ["device_adb", "reconnect", "device"],
    ["device_adb", "tap", "device"],
    ["device_adb", "intent", "device"],
    ["device_adb", "shell", "destructive"],
    ["pungoe_settings", undefined, "read"],
    ["pungoe_update_settings", undefined, "workspace"],
    ["pungoe_run_command", undefined, "destructive"],
    ["pungoe_ui", "snapshot", "read"],
    ["pungoe_ui", "back", "workspace"],
    ["pungoe_ui", "click", "destructive"],
    ["pungoe_plugins", "search", "read"],
    ["pungoe_plugins", "install", "device"],
    ["bash", undefined, "destructive"],
    ["unknown", undefined, "destructive"],
  ])("classifies %s %s as %s", (tool, action, tier) => {
    expect(classifyMutationRisk(tool, action ? { action } : undefined)).toEqual(
      expect.objectContaining({ tier, label: expect.any(String) }),
    );
  });

  it("provides appropriate rollback hints without touching opaque arguments", () => {
    expect(classifyMutationRisk("device_app", { action: "uninstall" }).rollbackHint).toContain(
      "App data may be lost",
    );
    expect(
      classifyMutationRisk("device_app", { action: "force_stop" }).rollbackHint,
    ).toBeUndefined();
    expect(classifyMutationRisk("android_settings", { action: "set" }).rollbackHint).toContain(
      "previous setting",
    );
    expect(classifyMutationRisk("delete_path").rollbackHint).toContain("backup");
    const opaque = {
      toString: () => {
        throw new Error("Do not coerce action");
      },
    };
    expect(classifyMutationRisk("device_app", { action: opaque }).tier).toBe("destructive");
  });
});
