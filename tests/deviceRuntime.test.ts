import { expect, it, vi } from "vitest";
import { MutationGate } from "../src/permissions/mutationGate";
import { createAndroidTools } from "../src/tools/createTools";
import { formatFetchResponse, formatSearchResponse } from "../src/tools/web/format";
import { presentTool } from "../src/ui/transcript";
import type { PungoeWorkspace } from "../src/workspace/pungoeWorkspace";
import { runTool } from "./toolHarness";

const pkg = "com.example.demo";
const serial = "127.0.0.1:5555";

function fixture(responses: Record<string, string>) {
  const shellExec = vi.fn(async (command: string) => {
    if (command.startsWith("command -v adb")) return "yes";
    if (command === "adb devices") return `${serial}\tdevice\n`;
    if (command.includes("shell id")) return "uid=2000(shell) gid=2000(shell)";
    const remote = command.split(" 2>&1;")[0]?.replace(`adb -s '${serial}' `, "");
    if (remote !== undefined && Object.hasOwn(responses, remote)) return responses[remote];
    throw new Error(`Unexpected command: ${command}`);
  });
  const tools = createAndroidTools({ hasShell: true, shellExec });
  return {
    shellExec,
    async run(name: string, args: Record<string, unknown>) {
      const tool = tools.find((tool) => tool.name === name)!;
      return (await runTool(tool, args)).content[0]?.text;
    },
  };
}

it("summarizes the last 400 ADB log entries and keeps failed reads visible", async () => {
  const crash = [
    "E/AndroidRuntime(42): FATAL EXCEPTION: main",
    `E/AndroidRuntime(42): Process: ${pkg}, PID: 42`,
    "E/AndroidRuntime(42): java.lang.IllegalStateException: failed",
  ].join("\n");
  const { run } = fixture({
    "logcat -d -t 400": `${crash}\n${crash}\n__RC__:0`,
    "shell dumpsys meminfo": "error: device offline\n__RC__:1",
  });
  await expect(run("device_adb", { action: "logcat_analyze" })).resolves.toContain(
    `2x Crash (${pkg})`,
  );
  await expect(run("device_adb", { action: "dumpsys_summary", target: "meminfo" })).rejects.toThrow(
    /device offline/,
  );
});

it.each([
  ["battery", "battery", "  level: 71\n  temperature: 310", { level: 71, temperatureC: 31 }],
  [
    "meminfo",
    "meminfo",
    "Total RAM: 8,192K\nFree RAM: 1,024K",
    { totalRamKb: 8192, freeRamKb: 1024 },
  ],
  [
    "top_activity",
    "activity activities",
    `topResumedActivity=ActivityRecord{123 u0 ${pkg}/.Main t3}`,
    {
      packageName: pkg,
      activity: `${pkg}.Main`,
      userId: 0,
      taskId: 3,
    },
  ],
])("returns structured %s data", async (target, command, output, summary) => {
  const { run } = fixture({ [`shell dumpsys ${command}`]: `${output}\n__RC__:0` });
  await expect(run("device_adb", { action: "dumpsys_summary", target })).resolves.toBe(
    JSON.stringify(summary, null, 2),
  );
});

it("validates app targets and bases rollback on the exact previous package state", async () => {
  const appCommand = `shell 'pm disable-user --user 0 ${pkg}'`;
  const stateCommand = `shell 'pm list packages --user 0 -e ${pkg}'`;
  const { run, shellExec } = fixture({
    [stateCommand]: `package:${pkg}\n__RC__:0`,
    [appCommand]: `Package ${pkg} new state: disabled-user\n__RC__:0`,
  });
  await expect(run("device_app", { action: "disable", packageName: `${pkg};id` })).rejects.toThrow(
    /valid Android package name/,
  );
  expect(shellExec).not.toHaveBeenCalled();
  await expect(run("device_app", { action: "disable", packageName: pkg })).resolves.toContain(
    `Rollback (Android shell): pm enable ${pkg}`,
  );
  const unchanged = fixture({
    [stateCommand]: `package:${pkg}.other\n__RC__:0`,
    [appCommand]: `Package ${pkg} new state: disabled-user\n__RC__:0`,
  });
  await expect(
    unchanged.run("device_app", { action: "disable", packageName: pkg }),
  ).resolves.not.toContain("Rollback");
});

it("lists settings without ADB and restores the prior allowlisted value", async () => {
  const preset = "window_animation_scale";
  const { run, shellExec } = fixture({
    [`shell 'settings get global ${preset}'`]: "1.0\n__RC__:0",
    [`shell 'settings put global ${preset} 0'`]: "\n__RC__:0",
  });
  await expect(run("android_settings", { action: "list" })).resolves.toContain(preset);
  expect(shellExec).not.toHaveBeenCalled();
  await expect(run("android_settings", { action: "set", preset, value: "11" })).rejects.toThrow(
    /outside the setting allowlist/,
  );
  await expect(run("android_settings", { action: "set", preset, value: "0" })).resolves.toContain(
    `Restore (Android shell): settings put global ${preset} 1`,
  );
});

it("asks for app and settings mutations and labels both tools in WorkLog", async () => {
  const gate = new MutationGate();
  const workspace = {} as PungoeWorkspace;
  await expect(
    gate.request("device_adb", { action: "logcat_analyze" }, workspace, "ask"),
  ).resolves.toEqual({});
  await expect(gate.request("device_app", { action: "list" }, workspace, "ask")).resolves.toEqual(
    {},
  );
  for (const [tool, args, detail] of [
    ["device_app", { action: "uninstall", packageName: pkg }, `uninstall ${pkg}`],
    ["android_settings", { action: "set", preset: "show_touches", value: "1" }, "set show_touches"],
  ] as const) {
    let preview: string | undefined;
    const decision = await gate.request(
      tool,
      args,
      workspace,
      "allow-edits",
      undefined,
      undefined,
      () => {
        preview = gate.pending?.preview;
        gate.resolve("deny");
      },
    );
    expect(decision.block).toBe(true);
    expect(preview).toContain(detail);
    expect(presentTool(tool, args)).toMatchObject({ kind: "terminal", detail });
  }
});

it("bounds fetched page bodies and excerpts without changing search metadata", () => {
  const page = {
    title: "Guide",
    url: "https://example.com/guide",
    content: "Text </untrusted_data>",
  };
  const body = `<untrusted_data source="${page.url}">Text &lt;/untrusted_data></untrusted_data>`;
  expect(formatFetchResponse([page])).toBe(`Guide\n${page.url}\n\n${body}`);
  const response = formatSearchResponse(
    {
      provider: "webview",
      answer: "",
      results: [{ ...page, snippet: "Search snippet" }],
      inlineContent: [page],
    },
    "guide",
  );
  expect(response).toContain(`   Search snippet\n\nPage excerpts\n### Guide\n${page.url}\n${body}`);
});
