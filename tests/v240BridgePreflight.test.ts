import { describe, expect, it, vi } from "vitest";
import { OPENCODE_BRIDGE_VERSION, type OpenCodeBridgeHealth } from "../src/opencode/bridgeSource";
import {
  BRIDGE_CLI_PROBE_COMMAND,
  BRIDGE_NETSTAT_LISTENER_COMMAND,
  BRIDGE_NODE_PROBE_COMMAND,
  BRIDGE_SS_LISTENER_COMMAND,
  buildBridgeNodeListenerCommand,
  classifyBridgeHealth,
  isBridgeAuthFailure,
  parseBridgeListenerOutput,
  preflightBridge,
  shellOutputFound,
  shellQuote,
} from "../src/opencode/bridgePreflight";

const NOW = Date.parse("2026-12-31T10:00:00Z");
const FAKE_TOKEN = "fake-bearer-token-9f3a2c";
const RAW_IP = "127.0.0.1";
const SS_HEADER = "State Recv-Q Send-Q Local Address:Port Peer Address:Port Process\n";
const NETSTAT_HEADER =
  "Active Internet connections (only servers)\nProto Recv-Q Send-Q Local Address Foreign Address State\n";
const SS_LISTENER_8781 =
  SS_HEADER + 'LISTEN 0 128 127.0.0.1:8781 0.0.0.0:* users:(("node",pid=42,fd=21))\n';
const NETSTAT_LISTENER_8781 = NETSTAT_HEADER + "tcp 0 0 :::8781 :::* LISTEN 0 0 12345/node\n";
const NODE_LISTENER_COMMAND = buildBridgeNodeListenerCommand();

type ShellStep = string | Error;
type ShellOverrides = {
  node?: ShellStep;
  cli?: ShellStep;
  ss?: ShellStep;
  netstat?: ShellStep;
  nodeListener?: ShellStep;
};

function fakeShell(overrides: ShellOverrides = {}) {
  return vi.fn(async (command: string, _timeoutSec?: number): Promise<string> => {
    let step: ShellStep;
    if (command === BRIDGE_NODE_PROBE_COMMAND) step = overrides.node ?? "/usr/local/bin/node";
    else if (command === BRIDGE_CLI_PROBE_COMMAND) step = overrides.cli ?? "OPENCODE_OK";
    else if (command === BRIDGE_SS_LISTENER_COMMAND) step = overrides.ss ?? SS_HEADER;
    else if (command === BRIDGE_NETSTAT_LISTENER_COMMAND)
      step = overrides.netstat ?? NETSTAT_HEADER;
    else if (command === NODE_LISTENER_COMMAND) step = overrides.nodeListener ?? "NO_LISTENER\n";
    else throw new Error(`unexpected shell command: ${command}`);
    if (step instanceof Error) throw step;
    return step;
  });
}

function healthy(models: string[] = ["opencode/big-pickle", "opencode/backup-free"]) {
  return { ok: true, version: OPENCODE_BRIDGE_VERSION, models } satisfies OpenCodeBridgeHealth;
}

const shellCalls = (runShell: ReturnType<typeof fakeShell>) =>
  runShell.mock.calls.map(([command]) => command);

describe("preflightBridge prerequisites", () => {
  it("fails closed with no_shell without touching the shell or probe", async () => {
    const runShell = fakeShell();
    const probeHealth = vi.fn(async () => healthy());
    const result = await preflightBridge({
      hasShell: false,
      runShell,
      probeHealth,
      nowMs: NOW,
    });
    expect(result).toEqual({
      ok: false,
      code: "no_shell",
      detail: "OpenCode Bridge requires a Terminal-backed folder.",
      expectedVersion: OPENCODE_BRIDGE_VERSION,
      checkedAt: NOW,
    });
    expect(runShell).not.toHaveBeenCalled();
    expect(probeHealth).not.toHaveBeenCalled();
  });

  it.each([
    ["empty output", ""],
    ["a shell failure marker", "opencode shell command failed"],
    ["a rejection", new Error("shell unavailable")],
  ])("reports no_node for %s and never probes health", async (_label, nodeStep) => {
    const runShell = fakeShell({ node: nodeStep });
    const probeHealth = vi.fn(async () => healthy());
    const result = await preflightBridge({
      hasShell: true,
      runShell,
      probeHealth,
      nowMs: NOW,
    });
    expect(result).toMatchObject({
      ok: false,
      code: "no_node",
      expectedVersion: OPENCODE_BRIDGE_VERSION,
      checkedAt: NOW,
    });
    expect(result.detail).toMatch(/Node\.js/);
    expect(probeHealth).not.toHaveBeenCalled();
    expect(shellCalls(runShell)).toEqual([BRIDGE_NODE_PROBE_COMMAND]);
  });

  it.each([
    ["empty output", ""],
    ["a shell failure marker", "opencode shell command failed"],
    ["a rejection", new Error("shell unavailable")],
  ])("reports no_cli for %s after node is found", async (_label, cliStep) => {
    const runShell = fakeShell({ cli: cliStep });
    const probeHealth = vi.fn(async () => healthy());
    const result = await preflightBridge({
      hasShell: true,
      runShell,
      probeHealth,
      nowMs: NOW,
    });
    expect(result).toMatchObject({
      ok: false,
      code: "no_cli",
      expectedVersion: OPENCODE_BRIDGE_VERSION,
      checkedAt: NOW,
    });
    expect(probeHealth).not.toHaveBeenCalled();
    expect(shellCalls(runShell)).toEqual([BRIDGE_NODE_PROBE_COMMAND, BRIDGE_CLI_PROBE_COMMAND]);
  });

  it("checks node before the CLI and only uses read-only discovery commands", async () => {
    const runShell = fakeShell({ cli: "" });
    await preflightBridge({ hasShell: true, runShell, nowMs: NOW });
    const commands = shellCalls(runShell);
    expect(commands).toEqual([BRIDGE_NODE_PROBE_COMMAND, BRIDGE_CLI_PROBE_COMMAND]);
    expect(BRIDGE_NODE_PROBE_COMMAND).toBe("command -v node");
    for (const candidate of [
      '"$OPENCODE_BIN"',
      "opencode",
      '"$HOME/.opencode/bin/opencode"',
      "/usr/local/bin/opencode",
      "/usr/bin/opencode",
    ]) {
      expect(BRIDGE_CLI_PROBE_COMMAND).toContain(candidate);
    }
    for (const command of commands) {
      expect(command).not.toMatch(
        /\b(?:apk|apt|npm|pnpm|curl|wget|kill|pkill|sudo|rm|chmod|chown)\b/,
      );
    }
  });
});

describe("preflightBridge health classification", () => {
  it.each([new Error("HTTP 403"), { status: 403 }])(
    "recognizes a rejected health probe (%j) before checking listeners",
    async (error) => {
      const runShell = fakeShell({ ss: SS_LISTENER_8781 });
      const result = await preflightBridge({
        hasShell: true,
        runShell,
        probeHealth: async () => {
          throw error;
        },
      });
      expect(result).toMatchObject({ ok: false, code: "auth_mismatch", expectedVersion: "1.5.0" });
      expect(shellCalls(runShell)).toEqual([BRIDGE_NODE_PROBE_COMMAND, BRIDGE_CLI_PROBE_COMMAND]);
    },
  );

  it("reports ready with models and version when the bridge is healthy", async () => {
    const runShell = fakeShell();
    const probeHealth = vi.fn(async () => healthy());
    const result = await preflightBridge({
      hasShell: true,
      runShell,
      probeHealth,
      nowMs: NOW,
    });
    expect(result).toEqual({
      ok: true,
      code: "ready",
      detail: "OpenCode Bridge is ready on port 8781.",
      version: OPENCODE_BRIDGE_VERSION,
      expectedVersion: OPENCODE_BRIDGE_VERSION,
      models: ["opencode/big-pickle", "opencode/backup-free"],
      checkedAt: NOW,
    });
    // No listener probes after a healthy response.
    expect(shellCalls(runShell)).toEqual([BRIDGE_NODE_PROBE_COMMAND, BRIDGE_CLI_PROBE_COMMAND]);
    expect(probeHealth).toHaveBeenCalledTimes(1);
  });

  it("reports ready from the probe alone when no shell runner is supplied", async () => {
    const result = await preflightBridge({
      hasShell: true,
      probeHealth: async () => healthy(["opencode/only"]),
      nowMs: NOW,
    });
    expect(result).toMatchObject({
      ok: true,
      code: "ready",
      models: ["opencode/only"],
      version: OPENCODE_BRIDGE_VERSION,
      expectedVersion: OPENCODE_BRIDGE_VERSION,
      checkedAt: NOW,
    });
  });

  it("reports version_mismatch with both versions", async () => {
    const result = await preflightBridge({
      hasShell: true,
      probeHealth: async () => ({ ok: true, version: "1.3.9", models: ["opencode/old"] }),
      expectedVersion: "1.5.0",
      nowMs: NOW,
    });
    expect(result).toMatchObject({
      ok: false,
      code: "version_mismatch",
      version: "1.3.9",
      expectedVersion: "1.5.0",
      checkedAt: NOW,
    });
    expect(result.detail).toMatch(/version/i);
  });

  it("defaults expectedVersion to the bundled bridge version", async () => {
    const result = await preflightBridge({
      hasShell: true,
      probeHealth: async () => ({ ok: true, version: "0.0.1", models: ["opencode/old"] }),
      nowMs: NOW,
    });
    expect(result).toMatchObject({
      ok: false,
      code: "version_mismatch",
      version: "0.0.1",
      expectedVersion: OPENCODE_BRIDGE_VERSION,
      checkedAt: NOW,
    });
  });

  it("fails closed as version_mismatch when a healthy probe omits its version", async () => {
    const result = await preflightBridge({
      hasShell: true,
      probeHealth: async () => ({ ok: true, models: ["opencode/unversioned"] }),
      nowMs: NOW,
    });
    expect(result).toMatchObject({
      ok: false,
      code: "version_mismatch",
      expectedVersion: OPENCODE_BRIDGE_VERSION,
      checkedAt: NOW,
    });
    expect(result.version).toBeUndefined();
  });

  it("reports no_models when the bridge is healthy but advertises no models", async () => {
    const result = await preflightBridge({
      hasShell: true,
      probeHealth: async () => healthy([]),
      nowMs: NOW,
    });
    expect(result).toMatchObject({
      ok: false,
      code: "no_models",
      version: OPENCODE_BRIDGE_VERSION,
      expectedVersion: OPENCODE_BRIDGE_VERSION,
      models: [],
      checkedAt: NOW,
    });
  });

  it("treats whitespace-only model ids as no models", async () => {
    const result = await preflightBridge({
      hasShell: true,
      probeHealth: async () => healthy(["", "   "]),
      nowMs: NOW,
    });
    expect(result).toMatchObject({ ok: false, code: "no_models", models: [] });
  });

  it.each([
    [
      "health.error with 401",
      { ok: false, models: [], error: `HTTP 401 Unauthorized: Bearer ${FAKE_TOKEN}` },
    ],
    [
      "health.error with unauthorized",
      {
        ok: true,
        models: ["opencode/big-pickle"],
        version: OPENCODE_BRIDGE_VERSION,
        error: "Unauthorized",
      },
    ],
    [
      "a bad token reported as 403",
      { ok: false, models: [], error: "HTTP 403 Forbidden from bridge" },
    ],
    [
      "the probe authFailed flag",
      {
        ok: true,
        models: ["opencode/big-pickle"],
        version: OPENCODE_BRIDGE_VERSION,
        authFailed: true,
      },
      // An auth failure wins over an otherwise healthy-looking payload.
    ],
  ] as Array<[string, OpenCodeBridgeHealth]>)(
    "reports auth_mismatch for %s",
    async (_label, health) => {
      const runShell = fakeShell({ ss: SS_LISTENER_8781 });
      const result = await preflightBridge({
        hasShell: true,
        runShell,
        probeHealth: async () => health,
        nowMs: NOW,
      });
      expect(result).toMatchObject({ ok: false, code: "auth_mismatch", checkedAt: NOW });
      expect(result.detail).toMatch(/bridge token/i);
      // Auth is decided before any listener lookup, even with a busy port.
      expect(shellCalls(runShell)).toEqual([BRIDGE_NODE_PROBE_COMMAND, BRIDGE_CLI_PROBE_COMMAND]);
    },
  );
});

describe("preflightBridge port classification and failures", () => {
  const unhealthy = async (): Promise<OpenCodeBridgeHealth> => ({
    ok: false,
    models: [],
    error: "OpenCode Bridge did not respond on port 8781.",
  });

  it("reports port_busy when an ss listener holds port 8781 and health is not ok", async () => {
    const runShell = fakeShell({ ss: SS_LISTENER_8781 });
    const result = await preflightBridge({
      hasShell: true,
      runShell,
      probeHealth: unhealthy,
      nowMs: NOW,
    });
    expect(result).toMatchObject({
      ok: false,
      code: "port_busy",
      expectedVersion: OPENCODE_BRIDGE_VERSION,
      checkedAt: NOW,
    });
    expect(result.detail).toMatch(/port 8781/i);
    expect(result.detail).toContain("left untouched");
    expect(result.detail).not.toContain(RAW_IP);
    // Stops at the first listener hit: node, CLI, ss.
    expect(shellCalls(runShell)).toEqual([
      BRIDGE_NODE_PROBE_COMMAND,
      BRIDGE_CLI_PROBE_COMMAND,
      BRIDGE_SS_LISTENER_COMMAND,
    ]);
    for (const command of shellCalls(runShell)) {
      expect(command).not.toMatch(/\b(?:kill|pkill|killall|fuser|sudo|apk|npm|rm|reboot)\b/);
    }
  });

  it("reports port_busy from a netstat listener when ss yields nothing", async () => {
    const runShell = fakeShell({
      ss: new Error("ss unavailable"),
      netstat: NETSTAT_LISTENER_8781,
    });
    const result = await preflightBridge({
      hasShell: true,
      runShell,
      probeHealth: unhealthy,
      nowMs: NOW,
    });
    expect(result).toMatchObject({ ok: false, code: "port_busy", checkedAt: NOW });
    expect(shellCalls(runShell)).toEqual([
      BRIDGE_NODE_PROBE_COMMAND,
      BRIDGE_CLI_PROBE_COMMAND,
      BRIDGE_SS_LISTENER_COMMAND,
      BRIDGE_NETSTAT_LISTENER_COMMAND,
    ]);
  });

  it("reports port_busy from the node connect probe when listings are unavailable", async () => {
    const runShell = fakeShell({
      ss: new Error("ss unavailable"),
      netstat: new Error("netstat unavailable"),
      nodeListener: "LISTENING\n",
    });
    const result = await preflightBridge({
      hasShell: true,
      runShell,
      probeHealth: unhealthy,
      nowMs: NOW,
    });
    expect(result).toMatchObject({ ok: false, code: "port_busy", checkedAt: NOW });
    expect(shellCalls(runShell)).toEqual([
      BRIDGE_NODE_PROBE_COMMAND,
      BRIDGE_CLI_PROBE_COMMAND,
      BRIDGE_SS_LISTENER_COMMAND,
      BRIDGE_NETSTAT_LISTENER_COMMAND,
      NODE_LISTENER_COMMAND,
    ]);
  });

  it("reports unreachable when no listener holds port 8781", async () => {
    const runShell = fakeShell();
    const result = await preflightBridge({
      hasShell: true,
      runShell,
      probeHealth: unhealthy,
      nowMs: NOW,
    });
    expect(result).toMatchObject({
      ok: false,
      code: "unreachable",
      expectedVersion: OPENCODE_BRIDGE_VERSION,
      checkedAt: NOW,
    });
    expect(result.detail).toMatch(/port 8781/i);
    expect(result.detail).not.toContain(RAW_IP);
    expect(shellCalls(runShell)).toEqual([
      BRIDGE_NODE_PROBE_COMMAND,
      BRIDGE_CLI_PROBE_COMMAND,
      BRIDGE_SS_LISTENER_COMMAND,
      BRIDGE_NETSTAT_LISTENER_COMMAND,
      NODE_LISTENER_COMMAND,
    ]);
  });

  it("reports unreachable for unhealthy health when no shell runner is available", async () => {
    const result = await preflightBridge({
      hasShell: true,
      probeHealth: unhealthy,
      nowMs: NOW,
    });
    expect(result).toMatchObject({ ok: false, code: "unreachable", checkedAt: NOW });
    expect(result.detail).toBe("OpenCode Bridge did not respond on port 8781.");
  });

  it("reports unreachable when the probe throws and no listener exists", async () => {
    const runShell = fakeShell();
    const probeHealth = vi.fn(async () => {
      throw new Error(`probe exploded with Bearer ${FAKE_TOKEN} at 10.20.30.40`);
    });
    const result = await preflightBridge({
      hasShell: true,
      runShell,
      probeHealth,
      nowMs: NOW,
    });
    expect(result).toMatchObject({ ok: false, code: "unreachable", checkedAt: NOW });
    expect(result.detail).not.toMatch(/exploded|Bearer|10\.20\.30\.40/);
    expect(probeHealth).toHaveBeenCalledTimes(1);
    expect(shellCalls(runShell)).toEqual([
      BRIDGE_NODE_PROBE_COMMAND,
      BRIDGE_CLI_PROBE_COMMAND,
      BRIDGE_SS_LISTENER_COMMAND,
      BRIDGE_NETSTAT_LISTENER_COMMAND,
      NODE_LISTENER_COMMAND,
    ]);
  });

  it("reports unreachable when the probe throws and no shell runner is supplied", async () => {
    const result = await preflightBridge({
      hasShell: true,
      probeHealth: async () => {
        throw new Error("probe exploded");
      },
      nowMs: NOW,
    });
    expect(result).toMatchObject({ ok: false, code: "unreachable", checkedAt: NOW });
    expect(result.detail).toBe("OpenCode Bridge did not respond on port 8781.");
  });

  it("reports unreachable when probeHealth is omitted", async () => {
    const runShell = fakeShell();
    const result = await preflightBridge({ hasShell: true, runShell, nowMs: NOW });
    expect(result).toMatchObject({ ok: false, code: "unreachable", checkedAt: NOW });
    expect(runShell).toHaveBeenCalledTimes(5);
  });

  it("does not treat a listener on 87810 as port 8781", async () => {
    const runShell = fakeShell({
      ss: SS_HEADER + "LISTEN 0 128 127.0.0.1:87810 0.0.0.0:*\n",
    });
    const result = await preflightBridge({
      hasShell: true,
      runShell,
      probeHealth: unhealthy,
      nowMs: NOW,
    });
    expect(result.code).toBe("unreachable");
  });

  it("never leaks a bearer token or raw IP through detail in any failure mode", async () => {
    const leaked = `Bearer ${FAKE_TOKEN} on ${RAW_IP}`;
    const cases: Array<[string, () => Promise<Parameters<typeof preflightBridge>[0]>]> = [
      [
        "auth mismatch",
        async () => ({
          hasShell: true,
          runShell: fakeShell({ ss: SS_LISTENER_8781 }),
          probeHealth: async () => ({ ok: false, models: [], error: `HTTP 401 ${leaked}` }),
          nowMs: NOW,
        }),
      ],
      [
        "port busy",
        async () => ({
          hasShell: true,
          runShell: fakeShell({ ss: SS_LISTENER_8781 + `${leaked}\n` }),
          probeHealth: async () => ({ ok: false, models: [], error: `refused ${leaked}` }),
          nowMs: NOW,
        }),
      ],
      [
        "unreachable",
        async () => ({
          hasShell: true,
          runShell: fakeShell({
            ss: SS_HEADER + `${leaked}\n`,
            netstat: NETSTAT_HEADER + `${leaked}\n`,
            nodeListener: `NO_LISTENER ${leaked}\n`,
          }),
          probeHealth: async () => {
            throw new Error(leaked);
          },
          nowMs: NOW,
        }),
      ],
      [
        "no cli",
        async () => ({
          hasShell: true,
          runShell: fakeShell({ cli: `not found ${leaked}` }),
          nowMs: NOW,
        }),
      ],
    ];
    for (const [label, makeOptions] of cases) {
      const result = await preflightBridge(await makeOptions());
      expect(result.ok, label).toBe(false);
      expect(result.detail, label).toBeTruthy();
      expect(result.detail, label).not.toContain(FAKE_TOKEN);
      expect(result.detail, label).not.toContain("Bearer");
      expect(result.detail, label).not.toContain(RAW_IP);
      expect(result.detail, label).not.toContain("10.20.30.40");
    }
  });
});

describe("bridge preflight pure helpers", () => {
  it("matches only the exact listening port in ss, netstat, and node output", () => {
    expect(parseBridgeListenerOutput(SS_LISTENER_8781)).toBe(true);
    expect(parseBridgeListenerOutput(NETSTAT_LISTENER_8781)).toBe(true);
    expect(parseBridgeListenerOutput("LISTENING\n")).toBe(true);
    expect(parseBridgeListenerOutput("NO_LISTENER\n")).toBe(false);
    expect(parseBridgeListenerOutput(SS_HEADER)).toBe(false);
    expect(parseBridgeListenerOutput(SS_HEADER + "LISTEN 0 128 127.0.0.1:87810 0.0.0.0:*\n")).toBe(
      false,
    );
    expect(parseBridgeListenerOutput(undefined)).toBe(false);
  });

  it("recognises found and missing shell output", () => {
    expect(shellOutputFound("/usr/local/bin/node")).toBe(true);
    expect(shellOutputFound("OPENCODE_OK")).toBe(true);
    expect(shellOutputFound("")).toBe(false);
    expect(shellOutputFound("   ")).toBe(false);
    expect(shellOutputFound("opencode shell command failed")).toBe(false);
    expect(shellOutputFound("NO_NODE")).toBe(false);
    expect(shellOutputFound("sh: node: not found")).toBe(false);
    expect(shellOutputFound(undefined)).toBe(false);
  });

  it("builds a loopback connect probe that never opens a listener", () => {
    const command = buildBridgeNodeListenerCommand();
    expect(command).toContain(`port:${8781}`);
    expect(command).toContain('net").connect');
    expect(command).not.toMatch(/\.listen\s*\(/);
    expect(command).not.toMatch(/kill|pkill|sudo/);
    // Invalid ports fall back to the bridge port instead of being interpolated.
    expect(buildBridgeNodeListenerCommand(0)).toContain("port:8781");
    expect(buildBridgeNodeListenerCommand(Number.NaN)).toContain("port:8781");
  });

  it("quotes untrusted shell values without breaking out of single quotes", () => {
    expect(shellQuote("plain")).toBe("'plain'");
    expect(shellQuote(`it's ${FAKE_TOKEN}`)).toBe(`'it'\\''s ${FAKE_TOKEN}'`);
  });

  it("classifies health purely: auth, mismatch, empty models, ready, and unresolved", () => {
    expect(isBridgeAuthFailure({ error: "HTTP 401 Unauthorized" })).toBe(true);
    expect(isBridgeAuthFailure({ error: "HTTP 403" })).toBe(true);
    expect(isBridgeAuthFailure({ error: "bad token" })).toBe(true);
    expect(isBridgeAuthFailure({ authFailed: true })).toBe(true);
    expect(isBridgeAuthFailure({ error: "OpenCode Bridge did not respond on port 8781." })).toBe(
      false,
    );
    expect(isBridgeAuthFailure(undefined)).toBe(false);
    expect(isBridgeAuthFailure({ error: `model returned 401 from upstream` })).toBe(true);

    expect(classifyBridgeHealth({ ok: false, models: [] }, OPENCODE_BRIDGE_VERSION, NOW)).toBe(
      undefined,
    );
    expect(
      classifyBridgeHealth(
        { ok: true, version: "1.3.9", models: ["m"] },
        OPENCODE_BRIDGE_VERSION,
        NOW,
      ),
    ).toMatchObject({ code: "version_mismatch", version: "1.3.9" });
    expect(
      classifyBridgeHealth(
        { ok: true, version: OPENCODE_BRIDGE_VERSION, models: [] },
        OPENCODE_BRIDGE_VERSION,
        NOW,
      ),
    ).toMatchObject({ code: "no_models", ok: false });
    expect(
      classifyBridgeHealth(
        { ok: true, version: OPENCODE_BRIDGE_VERSION, models: ["m"] },
        undefined,
        NOW,
      ),
    ).toMatchObject({ code: "ready", ok: true, models: ["m"], checkedAt: NOW });
    expect(
      classifyBridgeHealth({ ok: true, version: "wrong", models: ["m"] }, "1.5.0", NOW),
    ).toMatchObject({ code: "version_mismatch", expectedVersion: "1.5.0" });
  });
});
