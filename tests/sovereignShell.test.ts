import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ok } from "@earendil-works/pi-durable/env";
import { ensureAlpineMcpDaemon } from "../src/bundled/FirstBootBootstrapper";
import { runHookCommand } from "../src/core/hookEngine";
import { OPENCODE_BRIDGE_VERSION } from "../src/opencode/bridgeSource";
import { setPluginBaseUrl } from "../src/platform/pluginAssets";
import { AgentSession, disposeOpenCodeBridges } from "../src/session/agentSession";
import type { TerminalShell } from "../src/tools/terminalShell";
import {
  parseShadowLog,
  shadowListScript,
  shadowRestoreScript,
  shadowSnapshotScript,
} from "../src/core/shadowGit";
import { createDeviceBridgeTools, createWirelessAdbTools } from "../src/tools/deviceAgentBridge";

const gitExecPath = execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim();
const shell =
  process.platform === "win32" ? resolve(gitExecPath, "../../../bin/bash.exe") : "/bin/sh";
const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sovereign-shell-"));
  tempDirs.push(dir);
  return dir.replaceAll("\\", "/");
}

function runShell(command: string, cwd?: string): string {
  return execFileSync(shell, ["-c", command], { cwd, encoding: "utf8" });
}

function expectRestoreFailure(dir: string, id: string, status: number, message: string) {
  const result = spawnSync(shell, ["-c", shadowRestoreScript(dir, id)], { encoding: "utf8" });
  expect(result.status).toBe(status);
  expect(result.stdout).toBe("");
  expect(result.stderr).toContain(message);
}

afterEach(() => {
  vi.unstubAllGlobals();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Sovereign OpenCode bridge setup", () => {
  function bridgeSession(
    run: (command: string) => string,
    startDaemon?: TerminalShell["startDaemon"],
  ) {
    const execute = vi.fn(run);
    const terminal: TerminalShell = {
      startDaemon,
      async exec(command, opts, ctx) {
        opts?.onOutput?.(execute(String(command)), ctx, { stream: "stdout" });
        return ok({ exitCode: 0 });
      },
      async cleanup() {},
    };
    setPluginBaseUrl("https://plugin.example.test");
    vi.stubGlobal("fetch", async () => new Response("fixture asset"));
    const workspace = {
      info: { rootUri: "alpine://localhost/" },
      writeText: vi.fn(async () => "disk"),
    };
    const session = new AgentSession({
      meta: {
        id: "fixture",
        title: "Fixture",
        workspaceId: "fixture",
        workspaceName: "Fixture",
        createdAt: 0,
        updatedAt: 0,
      },
      workspace: workspace as never,
      shell: terminal,
      providers: undefined as never,
      extensions: undefined as never,
      settings: () => {
        throw new Error("unexpected settings read");
      },
      store: { releaseStorage() {} } as never,
      mutationGate: { dispose() {} } as never,
    });
    const starts = () =>
      execute.mock.calls.filter(([command]) => command.includes("start-bridge.mjs"));
    return { session, starts, workspace, execute };
  }

  const modelList = '{"data":[{"id":"opencode/fixture-free"}]}';
  const models = ["opencode/fixture-free"];
  const health = JSON.stringify({ ok: true, version: OPENCODE_BRIDGE_VERSION });

  afterEach(async () => {
    await disposeOpenCodeBridges();
    setPluginBaseUrl("");
    vi.useRealTimers();
  });

  it("extracts model JSON surrounded by shell noise and reuses the healthy bridge", async () => {
    const startDaemon = vi.fn(async () => ({ stop: async () => {} }));
    const { session, starts, workspace } = bridgeSession((command) => {
      if (command.includes("/health")) return health;
      if (command.includes("OPENCODE_OK")) return "OPENCODE_OK";
      if (command.includes("--stop")) return "";
      expect(command).toContain("/v1/models?cached=1");
      return `Alpine shell\n\x1b[32m${modelList}\x1b[0m\nDone`;
    }, startDaemon);
    await expect(session.openCodeBridgeSetup(true)).resolves.toEqual({ models });
    await expect(session.openCodeBridgeSetup(true)).resolves.toEqual({ models });
    expect(workspace.writeText).toHaveBeenCalledOnce();
    expect(startDaemon).toHaveBeenCalledOnce();
    expect(starts()).toHaveLength(0);
  });

  it("keeps the foreground bridge across concurrent chats and stops only on unload", async () => {
    const stop = vi.fn(async () => {});
    const startDaemon = vi.fn(async () => ({ stop }));
    const run = (command: string) => {
      if (command.includes("/health")) return startDaemon.mock.calls.length ? health : "";
      if (command.includes("OPENCODE_OK")) return "OPENCODE_OK";
      return modelList;
    };
    const first = bridgeSession(run, startDaemon);
    const second = bridgeSession(run, startDaemon);
    await Promise.all([
      first.session.openCodeBridgeSetup(true),
      second.session.openCodeBridgeSetup(),
    ]);
    expect(startDaemon).toHaveBeenCalledExactlyOnceWith(
      "exec node .pungoe/opencode/opencode-bridge.mjs >> .pungoe/opencode/bridge.log 2>&1",
      {
        env: { OPENCODE_CLIENT: "desktop", OPENCODE_BRIDGE_TOKEN: expect.any(String) },
        onExit: expect.any(Function),
      },
    );
    expect(first.starts()).toHaveLength(0);
    expect(first.workspace.writeText).not.toHaveBeenCalledWith(
      expect.stringContaining("start-bridge"),
      expect.anything(),
    );
    expect(second.execute).toHaveBeenCalledWith(expect.stringContaining("/v1/models'"));
    await first.session.dispose();
    expect(stop).not.toHaveBeenCalled();
    await disposeOpenCodeBridges();
    expect(stop).toHaveBeenCalledOnce();
  });

  it("awaits the unhealthy daemon's stop before retrying after three probes", async () => {
    vi.useFakeTimers();
    const events: string[] = [];
    const stops: number[] = [];
    let oldExit!: (code: number) => void;
    let launches = 0;
    const { session, starts } = bridgeSession(
      (command) => {
        if (command.includes("OPENCODE_OK")) return "OPENCODE_OK";
        if (command.includes("/health")) return launches === 2 ? health : "";
        if (command.includes("--stop")) return "";
        events.push("probe");
        return launches === 2 ? modelList : "";
      },
      async (_command, opts) => {
        events.push("start");
        const id = ++launches;
        if (id === 1) oldExit = opts!.onExit!;
        return {
          async stop() {
            await Promise.resolve();
            stops.push(id);
            events.push("stop");
          },
        };
      },
    );
    const setup = session.openCodeBridgeSetup();
    await vi.runAllTimersAsync();
    await expect(setup).resolves.toEqual({ models });
    expect(events).toEqual(["start", "probe", "probe", "probe", "stop", "start", "probe"]);
    expect(starts()).toHaveLength(0);
    oldExit(143);
    await disposeOpenCodeBridges();
    expect(stops).toEqual([1, 2]);
  });

  it("cleans up a late daemon handle even when unload races startup", async () => {
    const stop = vi.fn(async () => {
      throw new Error("executor already closed");
    });
    let resolveStart!: (handle: { stop: typeof stop }) => void;
    const startDaemon = vi.fn(
      () =>
        new Promise<{ stop: typeof stop }>((resolve) => {
          resolveStart = resolve;
        }),
    );
    const { session } = bridgeSession(
      (command) => (command.includes("OPENCODE_OK") ? "OPENCODE_OK" : ""),
      startDaemon,
    );
    const setup = expect(session.openCodeBridgeSetup()).rejects.toThrow("disposed");
    await vi.waitFor(() => expect(startDaemon).toHaveBeenCalledOnce());
    const unloading = disposeOpenCodeBridges();
    resolveStart({ stop });
    await Promise.all([unloading, setup]);
    expect(stop).toHaveBeenCalledOnce();
  });

  it("reports the last log line after early exits without switching to a detached launcher", async () => {
    vi.useFakeTimers();
    const stop = vi.fn(async () => {});
    const { session, starts } = bridgeSession(
      (command) => {
        if (command.includes("OPENCODE_OK")) return "OPENCODE_OK";
        if (command.includes("tail -n 1")) return "noise\nnode failed";
        return "";
      },
      async (_command, opts) => {
        opts?.onExit?.(127);
        return { stop };
      },
    );
    const setup = expect(session.openCodeBridgeSetup()).rejects.toThrow(/exit 127.*node failed/);
    await vi.runAllTimersAsync();
    await setup;
    expect(starts()).toHaveLength(0);
    expect(stop).not.toHaveBeenCalled();
  });

  it("reports an unexpected exit with the log tail and releases the stale handle", async () => {
    const toast = vi.fn();
    vi.stubGlobal("acode", { require: () => toast });
    const stop = vi.fn(async () => {});
    let exit!: (code: number) => void;
    const { session } = bridgeSession(
      (command) => {
        if (command.includes("OPENCODE_OK")) return "OPENCODE_OK";
        if (command.includes("/health")) return health;
        if (command.includes("tail -n 1")) return "noise\nbridge stopped";
        return modelList;
      },
      async (_command, opts) => {
        exit = opts!.onExit!;
        return { stop };
      },
    );
    await session.openCodeBridgeSetup();
    exit(17);
    await vi.waitFor(() =>
      expect(toast).toHaveBeenCalledWith(expect.stringContaining("exit 17) (bridge stopped")),
    );
    await session.openCodeBridgeSetup();
    expect(stop).not.toHaveBeenCalled();
  });

  it.each([0, 1])("falls back to Node when wget returns no body with status %i", async (status) => {
    const { session, starts } = bridgeSession((command) => {
      if (command.includes("OPENCODE_OK")) return "OPENCODE_OK";
      if (command.includes("--stop") || command.includes("start-bridge.mjs")) return "";
      // Run the real probe script in Bash, substituting only wget and the HTTP response.
      return runShell(
        [
          `wget() { return ${status}; }`,
          "node() {",
          '  [ "$1" = -e ] || return 1',
          '  case "$3" in',
          `    */health) fixture='${health}' ;;`,
          `    */v1/models) fixture='${modelList}' ;;`,
          "    *) return 1 ;;",
          "  esac",
          '  FIXTURE="$fixture" command node -e "globalThis.fetch = async () => new Response(process.env.FIXTURE); $2" "$3" "$4"',
          "}",
          command,
        ].join("\n"),
      );
    });
    await expect(session.openCodeBridgeSetup()).resolves.toEqual({ models });
    await expect(session.openCodeBridgeSetup()).resolves.toEqual({ models });
    expect(starts()).toHaveLength(1);
  });

  it.each([true, false])(
    "falls back without startDaemon, retries once and reports the log, recovers=%s",
    async (recovers) => {
      vi.useFakeTimers();
      let launches = 0;
      let probes = 0;
      const { session, starts } = bridgeSession((command) => {
        if (command.includes("start-bridge.mjs")) {
          expect(command).toContain("setsid node");
          expect(command).toContain("</dev/null >> .pungoe/opencode/bridge.log 2>&1");
          launches++;
          expect(probes).toBe(launches === 1 ? 0 : 3);
          return "";
        }
        if (command.includes("OPENCODE_OK")) return "OPENCODE_OK";
        if (command.includes("--stop")) return "";
        if (command.includes("/health"))
          return launches === 2 && recovers ? health : "ECONNREFUSED";
        if (command.includes("tail -n 1")) return "opencode-bridge: startup failed";
        probes++;
        return launches === 2 && recovers ? modelList : "ECONNREFUSED";
      });
      const setup = session.openCodeBridgeSetup();
      const result = recovers
        ? expect(setup).resolves.toEqual({ models })
        : expect(setup).rejects.toThrow("opencode-bridge: startup failed");
      await vi.runAllTimersAsync();
      await result;
      expect(starts()).toHaveLength(2);
    },
  );
});

describe("Sovereign Alpine shell scripts", () => {
  it("retains recent Git checkpoint IDs and trees across successive truncations", () => {
    const dir = tempDir();
    const ids: string[] = [];
    for (let n = 1; n <= 5; n++) {
      writeFileSync(join(dir, "tracked.txt"), `version ${n}\n`);
      runShell(shadowSnapshotScript(dir, `checkpoint ${n}`, 3));
      ids.unshift(parseShadowLog(runShell(shadowListScript(dir)))[0]!.id);
    }
    const checkpoints = parseShadowLog(runShell(shadowListScript(dir)));
    expect(checkpoints.map(({ id }) => id)).toEqual(ids.slice(0, 3));
    expect(checkpoints.map(({ label }) => label)).toEqual([
      "checkpoint 5",
      "checkpoint 4",
      "checkpoint 3",
    ]);
    expect(existsSync(join(dir, ".git"))).toBe(false);
    expect(readFileSync(join(dir, "tracked.txt"), "utf8")).toBe("version 5\n");
    expectRestoreFailure(dir, ids[3]!, 3, "Invalid or pruned");
    expect(runShell(shadowRestoreScript(dir, checkpoints[2]!.id)).trim()).toBe("restored");
    expect(readFileSync(join(dir, "tracked.txt"), "utf8")).toBe("version 3\n");
    runShell(shadowSnapshotScript(dir, "single retained snapshot", 1));
    expect(parseShadowLog(runShell(shadowListScript(dir)))).toHaveLength(1);
  }, 30_000);

  it("reclaims stale Git locks under the snapshot lock and appends missing excludes separately", () => {
    const dir = tempDir();
    const git = join(dir, ".pungoe-shadow-git");
    const exclude = join(dir, ".git/info/exclude");
    mkdirSync(join(dir, ".git/info"), { recursive: true });
    mkdirSync(git);
    const stale = new Date(Date.now() - 5 * 60_000);
    const script = shadowSnapshotScript(dir, "entry", 1);
    expect(script).toContain('mv -f "$G/shallow.$$.tmp" "$G/shallow"');
    for (const name of ["shallow.lock", "index.lock", "HEAD.lock"]) {
      const file = join(git, name);
      writeFileSync(file, "");
      utimesSync(file, stale, stale);
    }
    writeFileSync(exclude, "project\n.pungoe-shadow-git/");
    runShell(script);
    for (const name of ["shallow.lock", "index.lock", "HEAD.lock"])
      expect(existsSync(join(git, name))).toBe(false);
    expect(readFileSync(exclude, "utf8")).toBe(
      "project\n.pungoe-shadow-git/\n.pungoe-shadow-ignore\n",
    );
    writeFileSync(exclude, ".pungoe-shadow-ignore\nproject");
    runShell(script);
    expect(readFileSync(exclude, "utf8")).toBe(
      ".pungoe-shadow-ignore\nproject\n.pungoe-shadow-git/\n",
    );
    expect(existsSync(join(git, "shallow.lock"))).toBe(false);
    expect(existsSync(join(git, "shallow"))).toBe(true);
  }, 15_000);

  it("distinguishes invalid IDs, lock contention and reset errors without deleting fresh locks", () => {
    const dir = tempDir();
    const git = join(dir, ".pungoe-shadow-git");
    const id = runShell(shadowSnapshotScript(dir, "snapshot", 2)).trim();
    expectRestoreFailure(dir, "bad-id", 3, "Invalid or pruned");
    writeFileSync(join(git, "index.lock"), "active");
    expectRestoreFailure(dir, id, 4, "reset failed");
    expect(readFileSync(join(git, "index.lock"), "utf8")).toBe("active");
    mkdirSync(join(git, "pungoe-snapshot.lock"));
    expectRestoreFailure(dir, id, 2, "lock unavailable");
  }, 10_000);

  it("preserves a fresh lock and reclaims stale locks on snapshot and restore", () => {
    const dir = tempDir();
    const lock = join(dir, ".pungoe-shadow-git", "pungoe-snapshot.lock");
    const file = join(dir, "tracked.txt");
    const snapshot = shadowSnapshotScript(dir, "checkpoint", 3);
    writeFileSync(file, "original\n");
    mkdirSync(lock, { recursive: true });
    expect(spawnSync(shell, ["-c", snapshot]).status).toBe(2);
    expect(existsSync(lock)).toBe(true);

    const stale = new Date(Date.now() - 5 * 60_000);
    utimesSync(lock, stale, stale);
    const id = runShell(snapshot).trim();
    expect(existsSync(lock)).toBe(false);

    writeFileSync(file, "changed\n");
    mkdirSync(join(lock, "owner", "2147483647"), { recursive: true });
    utimesSync(lock, stale, stale);
    expect(runShell(shadowRestoreScript(dir, id)).trim()).toBe("restored");
    expect(readFileSync(file, "utf8")).toBe("original\n");
    expect(existsSync(lock)).toBe(false);
  });

  it("uses shell status for silent success and output-producing failure", async () => {
    const exec = async (script: string) => runShell(script);
    await expect(runHookCommand(exec, "true")).resolves.toEqual({ output: "", exitCode: 0 });
    await expect(runHookCommand(async () => "__EXIT:0\n", "true")).resolves.toEqual({
      output: "",
      exitCode: 0,
    });
    await expect(runHookCommand(exec, "printf 'broken' >&2; exit 23")).resolves.toEqual({
      output: "broken",
      exitCode: 23,
    });
    await expect(runHookCommand(async () => "no marker", "false")).rejects.toThrow("exit status");
  });

  it("installs the daemon byte-for-byte once and preserves an existing daemon", async () => {
    const dir = tempDir();
    const exec = async (script: string) => runShell(`export HOME="$PWD"\n${script}`, dir);
    const source = "console.log('bridge ready ✓');\n";
    const load = vi.fn(async () => Uint8Array.from(Buffer.from(source)).buffer);
    await ensureAlpineMcpDaemon(exec, load);
    const installed = join(dir, ".sovereign", "mcp-bridge-daemon.mjs");
    expect(readFileSync(installed, "utf8")).toBe(source);
    writeFileSync(installed, "operator version");
    await ensureAlpineMcpDaemon(exec, load);
    expect(readFileSync(installed, "utf8")).toBe("operator version");
    expect(load.mock.calls).toEqual([["mcp-bridge-daemon.mjs"]]);
  });
});

it("validates webhooks before either transport and constrains the curl relay", async () => {
  const fetch = vi.fn(async () => {
    throw new TypeError("local network blocked");
  });
  vi.stubGlobal("fetch", fetch);
  const shellExec = vi.fn(async (_command: string) => "HTTP:200");
  const [, webhook] = createDeviceBridgeTools({ hasShell: true, shellExec });
  const run = (url: string, method?: string) =>
    webhook!.execute({ url, method }, {} as never, {} as never);

  await expect(run("http://localhost/hook", "TRACE")).rejects.toThrow("method");
  for (const url of ["file:///fixture", "ftp://localhost/hook", "invalid-url"]) {
    await expect(run(url)).rejects.toThrow("http or https");
  }
  expect(fetch).not.toHaveBeenCalled();
  expect(shellExec).not.toHaveBeenCalled();

  const result = await run("https://localhost/hook", "patch");
  expect(result.output).toMatchObject([{ text: "Via Alpine relay:\nHTTP:200" }]);
  expect(fetch).toHaveBeenCalledWith(
    "https://localhost/hook",
    expect.objectContaining({ method: "PATCH" }),
  );
  expect(shellExec).toHaveBeenCalledWith(
    expect.stringContaining("--proto '=http,https' --proto-redir '=http,https' -X 'PATCH'"),
    undefined,
  );
});

it("quotes the ADB serial for every action using -s", async () => {
  const shellExec = vi.fn(async (command: string) =>
    command.endsWith("shell id 2>&1") ? "uid=2000(shell) gid=2000(shell)" : "yes",
  );
  const [adb] = createWirelessAdbTools({ hasShell: true, shellExec });
  const target = {
    ip: "device' label",
    port: 5555,
    x: 0,
    y: 0,
    x2: 10,
    y2: 10,
    intentAction: "VIEW",
  };
  for (const action of ["tap", "swipe", "intent", "logcat", "battery"]) {
    await adb!.execute({ ...target, action } as never, {} as never, {} as never);
  }
  const commands = shellExec.mock.calls.map(([cmd]) => cmd).filter((cmd) => cmd.includes("adb -s"));
  expect(commands).toHaveLength(10);
  const targetArgs = commands.join("\n").match(/adb -s [^\n]+/g)!;
  expect(targetArgs.every((cmd) => cmd.startsWith(`adb -s 'device'"'"' label:5555'`))).toBe(true);
  expect(commands.at(-1)!.split(`adb -s 'device'"'"' label:5555'`)).toHaveLength(3);
});
