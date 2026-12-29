import { afterEach, expect, it, vi } from "vitest";
import { sovereignSettings } from "../src/core/sovereignSettings";
import { MutationGate } from "../src/permissions/mutationGate";
import { createWirelessAdbTools } from "../src/tools/deviceAgentBridge";
import type { AcodeWorkspace } from "../src/workspace/acodeWorkspace";
import { runTool } from "./toolHarness";

const local = "127.0.0.1:5555";
const connected = `${local}\tdevice\n`;
const workspace = {} as AcodeWorkspace;

function fixture(devices = [connected], output = "ok\n__RC__:0") {
  const shellExec = vi.fn(async (cmd: string, _signal?: AbortSignal, _timeout?: number) => {
    if (cmd.startsWith("command -v adb")) return "yes";
    if (cmd === "adb devices") return "List of devices attached\n" + (devices.shift() ?? "");
    if (cmd.includes("shell id")) return "uid=2000(shell) gid=2000(shell)";
    if (cmd.includes("ps -ef")) return "shizuku_server";
    if (cmd.startsWith("timeout ")) return output;
    return "";
  });
  const [tool] = createWirelessAdbTools({ hasShell: true, shellExec });
  const run = async (action: string, args = {}) =>
    (await runTool(tool!, { action, ...args }, { signal: new AbortController().signal }))
      .content[0]!.text!;
  return { run, shellExec, commands: () => shellExec.mock.calls.map(([cmd]) => cmd) };
}

afterEach(() => vi.restoreAllMocks());

it("connects locally and verifies the Android shell and Shizuku", async () => {
  const { run, commands } = fixture(["other\tdevice\n" + connected]);
  expect(await run("auto_connect")).toContain(`${local} as uid=2000(shell). Shizuku: running`);
  expect(commands().slice(1)).toEqual([
    `adb connect ${local} 2>&1`,
    "adb devices",
    `adb -s '${local}' shell id 2>&1`,
    `adb -s '${local}' shell ps -ef | grep -i shizuku | grep -v grep`,
  ]);
});

it("explains how to recover after reboot or authorize the phone", async () => {
  const denied = fixture([`${local}\tunauthorized`]);
  expect(await denied.run("auto_connect")).toMatch(/unauthorized.*Selalu izinkan.*Allow/);
  expect(denied.commands().some((cmd) => cmd.includes("shell id"))).toBe(false);
  expect(await fixture([]).run("auto_connect")).toMatch(
    /adb tcpip 5555.*Wireless Debugging.*pair.*connect/,
  );
});

it.each([
  [undefined, 20],
  [1, 3],
  [300, 90],
])("bounds shell timeout %s and preserves exit code", async (timeoutSec, expected) => {
  const { run, shellExec } = fixture(["", connected], "x".repeat(20_000) + "\n__RC__:17");
  const result = await run("shell", { command: "echo 'hi'", timeoutSec });
  expect(result.length).toBeLessThanOrEqual(16_000);
  expect(result).toMatch(/truncated …\n\[exit code 17\]$/);
  expect(shellExec).toHaveBeenLastCalledWith(
    `timeout ${expected} adb -s '${local}' shell 'echo '"'"'hi'"'"'' 2>&1; rc=$?; printf '\\n__RC__:%s' "$rc"`,
    expect.any(AbortSignal),
    expected! + 5,
  );
});

it("requires a command, honors an explicit target and strips a successful exit marker", async () => {
  const { run, commands } = fixture();
  await expect(run("shell", { command: " " })).rejects.toThrow("needs a command");
  expect(await run("shell", { command: "id", ip: "localhost", port: 4444 })).toBe("ok");
  expect(commands()).not.toContain("adb devices");
  expect(commands().at(-1)).toContain("adb -s 'localhost:4444' shell 'id'");
});

it("stops before shell on an unauthorized local target after reconnect", async () => {
  const { run, commands } = fixture(["", `${local}\tunauthorized`]);
  expect(await run("shell", { command: "id" })).toContain("Allow");
  expect(commands().at(-1)).toBe("adb devices");
});

it.each(["tap", "swipe", "intent", "logcat", "battery", "shell"])(
  "resolves the first online device for %s",
  async (action) => {
    const { run, commands } = fixture([`${local}\tunauthorized\nwifi:44\tdevice\nmore\tdevice`]);
    await run(action, { x: 0, y: 1, x2: 2, y2: 3, intentAction: "VIEW", command: "id" });
    expect(commands().at(-1)).toContain("adb -s 'wifi:44'");
    expect(commands().some((cmd) => cmd.startsWith("adb connect"))).toBe(false);
  },
);

it.each(["status", "auto_connect", "logcat", "battery"])(
  "allows %s without approval",
  async (action) => {
    const gate = new MutationGate();
    await expect(gate.request("device_adb", { action }, workspace, "ask")).resolves.toEqual({});
    expect(gate.pending).toBeUndefined();
  },
);

it.each(["shell", "tap", "swipe", "intent", "pair", "connect"])(
  "applies shell permissions to %s",
  async (action) => {
    const gate = new MutationGate();
    const args = { action, command: "id", ip: "localhost", port: 5555, code: "hidden" };
    for (const mode of ["ask", "allow-edits"] as const) {
      let preview;
      const result = await gate.request(
        "device_adb",
        args,
        workspace,
        mode,
        undefined,
        undefined,
        () => {
          preview = gate.pending;
          gate.resolve("deny");
        },
      );
      expect(preview).toMatchObject({
        title: "Run ADB device command",
        preview: `ADB (localhost:5555) · ${action} id`,
      });
      expect(result.block).toBe(true);
    }
    await expect(gate.request("device_adb", args, workspace, "full-access")).resolves.toEqual({});
    const settings = sovereignSettings();
    vi.spyOn(settings, "value", "get").mockReturnValue({ ...settings.value, godMode: true });
    await expect(gate.request("device_adb", args, workspace, "ask")).resolves.toEqual({});
  },
);
