import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { BUNDLED_GLOBAL_FILES } from "../src/bundled/assets";
import { sovereignSettings } from "../src/core/sovereignSettings";
import { MutationGate } from "../src/permissions/mutationGate";
import { createWirelessAdbTools, parseMdnsTlsEndpoints } from "../src/tools/deviceAgentBridge";
import type { PungoeWorkspace } from "../src/workspace/pungoeWorkspace";
import { runTool } from "./toolHarness";

const local = "127.0.0.1:5555";
const connected = `${local}\tdevice\n`;
const tls = "192.168.1.5:38445";
const tlsConnected = `${tls}\tdevice\n`;
const mdns = `List of discovered mdns services\nadb-test\t_adb-tls-connect._tcp\t${tls}\n`;
const unauthorized = `${local}\tunauthorized\n`;
const identity = "uid=2000(shell) gid=2000(shell)";
const rishEnv =
  'RISH_APPLICATION_ID="${RISH_APPLICATION_ID:-com.foxdebug.acode}"\nexport RISH_APPLICATION_ID\n';
const workspace = {} as PungoeWorkspace;

function fixture(
  devices = [connected],
  output = "ok\n__RC__:0",
  options: {
    mdns?: string;
    localIps?: string;
    rish?: string;
    adb?: boolean;
    identity?: string;
    shizuku?: string;
  } = {},
) {
  const shellExec = vi.fn(async (cmd: string, _signal?: AbortSignal, _timeout?: number) => {
    if (cmd.startsWith("command -v adb")) return options.adb === false ? "no" : "yes";
    if (cmd === "adb devices") return "List of devices attached\n" + (devices.shift() ?? "");
    if (cmd.startsWith("adb mdns services")) return options.mdns ?? "";
    if (cmd.startsWith("timeout 2 hostname -i")) return options.localIps ?? "";
    if (cmd.includes("shell id")) return options.identity ?? identity;
    if (cmd.includes("ps -ef")) return options.shizuku ?? "shizuku_server";
    if (cmd.includes('timeout 5 "$rish" -c id')) return options.rish ?? "rish is missing";
    if (cmd.startsWith("timeout ") || cmd.startsWith(rishEnv)) return output;
    return "";
  });
  const [tool] = createWirelessAdbTools({ hasShell: true, shellExec });
  const run = async (action: string, args = {}) =>
    (await runTool(tool!, { action, ...args }, { signal: new AbortController().signal }))
      .content[0]!.text!;
  return { run, shellExec, commands: () => shellExec.mock.calls.map(([cmd]) => cmd) };
}

afterEach(() => vi.restoreAllMocks());

it("parses only TLS connect endpoints and puts unique loopback addresses first", () => {
  const listing = [
    "List of discovered mdns services",
    "adb-lan    _adb-tls-connect._tcp    192.168.1.5:65535",
    "adb-v6\t_adb-tls-connect._tcp.\t[2001:db8::1]:1",
    "adb-local6\t_adb-tls-connect._tcp\t[::1]:3000",
    "adb-local4\t_adb-tls-connect._tcp\t127.0.0.1:3001",
    "adb-v4-mapped\t_adb-tls-connect._tcp\t[::ffff:192.0.2.1]:22",
    "adb-v6-dup\t_adb-tls-connect._tcp\t[2001:db8::1]:1",
    "adb-local-dup\t_adb-tls-connect._tcp\t[::1]:3000",
    "adb-pair\t_adb-tls-pairing._tcp\t127.0.0.1:41000",
    "adb-legacy\t_adb._tcp\t127.0.0.1:5555",
    ...[
      "127.0.0.1:0",
      "127.0.0.1:65536",
      "127.0.0.1:-1",
      "127.0.0.1:1e2",
      "256.1.2.3:1",
      "127.00.0.1:1",
      "127.0.1:1",
      "localhost:1234",
      "::1:1234",
      "[foo]:1",
      "[fe80::1%wlan0]:1",
      "[:::1]:2",
      "[1::2::3]:2",
      "[1:2:3:4:5:6:7:8:9]:2",
      "[::ffff:1.2.3.256]:2",
      "[::1]:0",
      "127.0.0.1:23;id",
      "127.0.0.1:23 || id",
      "127.0.0.1:23 #comment",
      "127.0.0.1:23$(id)",
      "127.0.0.1:23/",
      "127.0.0.1:23\u0000",
    ].map((endpoint) => `adb-bad _adb-tls-connect._tcp ${endpoint}`),
    "_adb-tls-connect._tcp 127.0.0.1:23",
    "adb-bad;id _adb-tls-connect._tcp 127.0.0.1:23",
    "adb-bad _adb-tls-connect._tcp.local 127.0.0.1:23",
  ].join("\r\n");
  expect(parseMdnsTlsEndpoints(listing)).toEqual([
    "[::1]:3000",
    "127.0.0.1:3001",
    "192.168.1.5:65535",
    "[2001:db8::1]:1",
    "[::ffff:192.0.2.1]:22",
  ]);
});

it("connects locally and verifies the Android shell and Shizuku", async () => {
  const { run, commands } = fixture(["other\tdevice\n" + connected]);
  expect(await run("auto_connect")).toBe(
    `adb-local connected to ${local} as uid=2000(shell). Shizuku: running.`,
  );
  expect(commands().slice(1)).toEqual([
    "adb devices",
    `adb -s '${local}' shell id 2>&1`,
    `adb -s '${local}' shell ps -ef | grep -i shizuku | grep -v grep`,
  ]);
});

it("explains how to recover after reboot or authorize the phone", async () => {
  const denied = fixture([unauthorized, unauthorized]);
  expect(await denied.run("auto_connect")).toMatch(/unauthorized.*Always allow.*Allow/);
  expect(denied.commands().some((cmd) => cmd.includes("shell id"))).toBe(false);
  expect(denied.commands()).toContain(`adb connect ${local} 2>&1`);
  expect(denied.commands()).not.toContain("adb mdns services 2>/dev/null");
  expect(await fixture([]).run("auto_connect")).toMatch(
    /Wireless Debugging.*pair.*Shizuku Start-on-boot.*device_adb reconnect.*adb tcpip 5555/,
  );
});

it("auto-connects through mDNS without restarting adbd", async () => {
  const { run, commands } = fixture(["", "", tlsConnected], undefined, { mdns, shizuku: "" });
  expect(await run("auto_connect")).toBe(
    `adb-tls connected to ${tls} as uid=2000(shell). Shizuku: not detected.`,
  );
  expect(commands().slice(1)).toEqual([
    "adb devices",
    `adb connect ${local} 2>&1`,
    "adb devices",
    "adb mdns services 2>/dev/null",
    `adb connect '${tls}' 2>&1`,
    "adb devices",
    `adb -s '${tls}' shell id 2>&1`,
    `adb -s '${tls}' shell ps -ef | grep -i shizuku | grep -v grep`,
  ]);
  expect(commands().some((cmd) => cmd.includes("tcpip 5555"))).toBe(false);
});

it("tries at most three unique TLS endpoints after the local fast path", async () => {
  const { run, commands } = fixture([], undefined, {
    mdns: [
      "192.168.1.1:1001",
      "192.168.1.1:1001",
      "192.168.1.2:1002",
      "[::1]:1003",
      "192.168.1.4:1004",
    ]
      .map((endpoint) => `adb-test _adb-tls-connect._tcp ${endpoint}`)
      .join("\n"),
  });
  await run("auto_connect");
  expect(commands().filter((cmd) => cmd.startsWith("adb connect"))).toEqual([
    `adb connect ${local} 2>&1`,
    "adb connect '[::1]:1003' 2>&1",
    "adb connect '192.168.1.1:1001' 2>&1",
    "adb connect '192.168.1.2:1002' 2>&1",
  ]);
});

it("reconnect keeps an already verified local connection", async () => {
  const { run, commands } = fixture();
  expect(await run("reconnect")).toContain("adb-local");
  expect(commands().slice(1)).toEqual([
    "adb devices",
    `adb -s '${local}' shell id 2>&1`,
    `adb -s '${local}' shell ps -ef | grep -i shizuku | grep -v grep`,
  ]);
});

it.each([true, false])(
  "reconnect attempts promotion on a known local IP (promotion succeeds: %s)",
  async (promoted) => {
    const { run, commands } = fixture(
      ["", "", tlsConnected, promoted ? connected : "", tlsConnected],
      undefined,
      { mdns, localIps: "192.168.1.5" },
    );
    const result = await run("reconnect");
    expect(commands()).toContain(`adb connect '${tls}' 2>&1`);
    expect(commands()).toContain(`timeout 10 adb -s '${tls}' tcpip 5555 2>&1`);
    const tcpip = commands().findIndex((cmd) => cmd.includes("tcpip 5555"));
    expect(commands().slice(tcpip + 1, tcpip + 4)).toEqual([
      "sleep 2",
      `adb connect ${local} 2>&1`,
      "adb devices",
    ]);
    if (promoted) {
      expect(result).toBe(
        `adb-local connected to ${local} as uid=2000(shell). Shizuku: running. Promoted to TCP port 5555.`,
      );
    } else {
      expect(result).toBe(
        `adb-tls connected to ${tls} as uid=2000(shell). Shizuku: running. TCP port 5555 promotion did not stick.`,
      );
      expect(commands().slice(tcpip + 4, tcpip + 7)).toEqual([
        `adb connect '${tls}' 2>&1`,
        "adb devices",
        `adb -s '${tls}' shell id 2>&1`,
      ]);
    }
  },
);

it("reconnect skips foreign mDNS and already-online TLS targets when local IPs are known", async () => {
  const foreignDevices = tlsConnected + "adb-test._adb-tls-connect._tcp\tdevice\n";
  const { run, commands } = fixture([foreignDevices, foreignDevices], undefined, {
    mdns,
    localIps: "127.0.0.1 192.168.1.8\n::1",
    rish: identity,
  });
  expect(await run("reconnect")).toContain("Shizuku rish fallback connected");
  expect(commands().filter((cmd) => cmd.startsWith("adb connect"))).toEqual([
    `adb connect ${local} 2>&1`,
  ]);
  expect(commands().some((cmd) => cmd.includes("tcpip 5555"))).toBe(false);
});

it.each(["auto_connect", "reconnect", "shell"])(
  "supports rish when adb is absent for %s",
  async (action) => {
    const { run, commands } = fixture([], undefined, { adb: false, rish: identity });
    expect(await run(action, { command: "id" })).toBe(
      action === "shell" ? "ok" : "Shizuku rish fallback connected as uid=2000(shell).",
    );
    expect(commands()).not.toContain("adb devices");
    expect(
      commands().some(
        (cmd) => cmd.includes(rishEnv) && cmd.includes('timeout 5 "$rish" -c id 2>&1'),
      ),
    ).toBe(true);
  },
);

it.each([{ devices: [] }, { devices: [unauthorized, unauthorized] }])(
  "auto_connect can use rish with no online device ($devices)",
  async ({ devices }) => {
    const { run, commands } = fixture(devices, undefined, { rish: identity });
    expect(await run("auto_connect")).toBe("Shizuku rish fallback connected as uid=2000(shell).");
    expect(commands().some((cmd) => cmd.includes("tcpip 5555"))).toBe(false);
  },
);

it("executes an authorized rish shell with the ADB timeout and output contract", async () => {
  const { run, shellExec } = fixture(["", unauthorized], "x".repeat(20_000) + "\n__RC__:17", {
    rish: identity,
  });
  const result = await run("shell", { command: "echo 'hi'", timeoutSec: 300 });
  expect(result).toHaveLength(16_000);
  expect(result).toMatch(/truncated …\n\[exit code 17\]$/);
  expect(shellExec).toHaveBeenLastCalledWith(
    `${rishEnv}timeout 90 "$HOME/.sovereign/shizuku/rish" -c 'echo '"'"'hi'"'"'' 2>&1; rc=$?; printf '\\n__RC__:%s' "$rc"`,
    expect.any(AbortSignal),
    95,
  );
});

it.each([
  ["rish is missing", /rish is missing/],
  ["rish probe failed\nSecurityException: requires API_V23", /Shizuku denied rish access.*API_V23/],
  ["rish needs /system/bin/app_process, unavailable in this PRoot", /app_process.*PRoot/],
  ["uid=0(root) gid=0(root)", /rish did not verify uid=2000\(shell\)/],
] as const)("reports shell recovery steps when the rish probe fails (%s)", async (rish, reason) => {
  const { run, commands } = fixture([unauthorized, unauthorized], undefined, { rish });
  const result = await run("shell", { command: "id" });
  expect(result).toMatch(/unauthorized.*device_adb reconnect/);
  expect(result).toMatch(reason);
  expect(commands().some((cmd) => cmd.includes("timeout 20"))).toBe(false);
});

it("reports rish authorization loss after a good probe", async () => {
  const { run } = fixture([], "SecurityException: Shizuku permission denied\n__RC__:1", {
    rish: identity,
  });
  expect(await run("shell", { command: "id" })).toMatch(
    /ADB shell unavailable.*Shizuku denied rish access.*API_V23/,
  );
});

it("refuses to execute device commands as uid=0", async () => {
  const { run, commands } = fixture([connected, connected], undefined, { identity: "uid=0(root)" });
  expect(await run("shell", { command: "id" })).toMatch(/could not verify uid=2000\(shell\)/);
  expect(commands().some((cmd) => cmd.includes("timeout 20"))).toBe(false);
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
  expect(commands().at(-1)).toContain('timeout 5 "$rish" -c id');
  expect(commands().some((cmd) => cmd.includes("timeout 20"))).toBe(false);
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

it("lets ADB-only device operations discover TLS but never execute through rish", async () => {
  const online = fixture(["", "", tlsConnected], undefined, { mdns });
  expect(await online.run("tap", { x: 10, y: 20 })).toBe("tap sent.");
  expect(online.commands().at(-1)).toBe(`adb -s '${tls}' shell input tap 10 20`);
  const offline = fixture([], undefined, { rish: identity });
  expect(await offline.run("battery")).toContain("This action requires ADB.");
  expect(offline.commands().some((cmd) => cmd.includes("rish"))).toBe(false);
});

it.each(["status", "auto_connect", "logcat", "battery"])(
  "allows %s without approval",
  async (action) => {
    const gate = new MutationGate();
    await expect(gate.request("device_adb", { action }, workspace, "ask")).resolves.toEqual({});
    expect(gate.pending).toBeUndefined();
  },
);

it.each(["shell", "tap", "swipe", "intent", "pair", "connect", "reconnect"])(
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
        preview:
          action === "reconnect"
            ? "ADB (auto) · reconnect may restart adbd on TCP port 5555"
            : `ADB (localhost:5555) · ${action} id`,
      });
      expect(result).toEqual({ block: true, reason: "User denied this terminal command." });
    }
    await expect(gate.request("device_adb", args, workspace, "full-access")).resolves.toEqual({});
    const settings = sovereignSettings();
    vi.spyOn(settings, "value", "get").mockReturnValue({ ...settings.value, godMode: true });
    await expect(gate.request("device_adb", args, workspace, "ask")).resolves.toEqual({});
    await expect(gate.request("device_adb", args, workspace, "allow-edits")).resolves.toEqual({});
  },
);

it("bundles the POSIX reconnect script with strict mDNS validation and opt-in promotion", () => {
  const path = "bootstrap/adb-reconnect.sh";
  const source = readFileSync(new URL(`../src/bundled/${path}`, import.meta.url), "utf8");
  expect(source.startsWith("#!/bin/sh\n")).toBe(true);
  expect(source.endsWith("\n")).toBe(true);
  expect(source).not.toMatch(/\r|\beval\s/);
  expect(source).toContain("set -eu");
  expect(source).toContain('"--tcpip"');
  expect(source).toContain("_adb-tls-connect[.]_tcp");
  expect(source).toContain("valid_endpoint($3)");
  expect(source).toContain('adb mdns services 2>/dev/null | mdns_endpoints "$addresses" || true)');
  expect(source).toContain(
    rishEnv.replaceAll("\n", "\n    ") + 'identity=$(timeout 5 "$rish" -c id 2>&1)',
  );
  expect(BUNDLED_GLOBAL_FILES).toContainEqual({ path, content: source, kind: "bootstrap" });
});
