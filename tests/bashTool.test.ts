import { afterEach, expect, test, vi } from "vitest";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { sovereignSettings, setSovereignSettingsStore } from "../src/core/sovereignSettings";
import { MutationGate } from "../src/permissions/mutationGate.ts";
import { createWorkspaceTools, DEFAULT_BASH_TIMEOUT_SECONDS } from "../src/tools/createTools.ts";
import {
  createTerminalShell,
  resolveTerminalWorkingDirectory,
} from "../src/tools/terminalShell.ts";
import { WorkspaceExecutionEnv } from "../src/tools/workspaceEnv.ts";
import type { PungoeWorkspace } from "../src/workspace/pungoeWorkspace.ts";
import { runTool } from "./toolHarness.ts";

afterEach(() => {
  setSovereignSettingsStore(undefined);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("maps terminal workspaces the Alpine proot can address", () => {
  expect(
    resolveTerminalWorkingDirectory(
      "content://com.foxdebug.acode.documents/tree/%2Fdata%2Fuser%2F0%2Fcom.foxdebug.acode%2Ffiles%2Fpublic::/data/user/0/com.foxdebug.acode/files/public/demo",
    ),
  ).toBe("/public/demo");
  expect(
    resolveTerminalWorkingDirectory(
      "content://com.foxdebug.acodefree.documents/tree/%2Fdata%2Fuser%2F0%2Fcom.foxdebug.acodefree%2Ffiles%2Fpublic",
    ),
  ).toBe("/public");
  expect(
    resolveTerminalWorkingDirectory("file:///data/user/0/com.foxdebug.acode/files/public/project"),
  ).toBe("/public/project");
  expect(
    resolveTerminalWorkingDirectory(
      "file:///data/user/0/com.foxdebug.acode/files/alpine/workspace",
    ),
  ).toBe("/workspace");
  expect(
    resolveTerminalWorkingDirectory("alpine://localhost/home/user/projects/amber-pixel-98"),
  ).toBe("/home/user/projects/amber-pixel-98");
  expect(resolveTerminalWorkingDirectory("alpine://localhost/")).toBe("/");
  expect(resolveTerminalWorkingDirectory("file:///storage/emulated/0/project")).toBe(
    "/storage/emulated/0/project",
  );
  expect(resolveTerminalWorkingDirectory("file:///sdcard/project")).toBe("/sdcard/project");
  // Other apps' private storage is readable only through SAF, not the shell.
  expect(
    resolveTerminalWorkingDirectory(
      "content://com.termux.documents/tree/%2Fdata%2Fdata%2Fcom.termux%2Ffiles%2Fhome::/data/data/com.termux/files/home/project",
    ),
  ).toBeUndefined();
  expect(
    resolveTerminalWorkingDirectory("file:///data/user/0/com.termux/files/home/project"),
  ).toBeUndefined();
  expect(
    resolveTerminalWorkingDirectory(
      "content://com.android.externalstorage.documents/tree/primary%3ADocuments",
    ),
  ).toBeUndefined();
  expect(resolveTerminalWorkingDirectory("sftp://example.com/project")).toBeUndefined();
  expect(
    resolveTerminalWorkingDirectory(
      "content://com.foxdebug.acode.documents/tree/%2Fdata%2Fuser%2F0%2Fcom.foxdebug.acode%2Ffiles%2Fpublic::/data/user/0/com.foxdebug.acode/files/public/../../files/alpine/etc",
    ),
  ).toBeUndefined();
  expect(
    resolveTerminalWorkingDirectory(
      "file:///data/user/0/com.foxdebug.acode/files/alpine/%2e%2e/databases",
    ),
  ).toBeUndefined();
  expect(
    resolveTerminalWorkingDirectory("alpine://localhost/home/../../etc/passwd"),
  ).toBeUndefined();
  expect(resolveTerminalWorkingDirectory("file:///storage/../data/secret")).toBeUndefined();
});

test("does not offer a shell outside terminal workspaces", () => {
  vi.stubGlobal("Executor", fakeExecutor());
  expect(new WorkspaceExecutionEnv(workspace("sftp://example.com/project")).shell).toBeUndefined();
  expect(
    new WorkspaceExecutionEnv(
      workspace("content://com.android.externalstorage.documents/tree/primary%3Aproject"),
    ).shell,
  ).toBeUndefined();
});

test("runs Pi's bash tool in Acode Terminal from the mapped workspace cwd", async () => {
  let started = "";
  const executor = fakeExecutor((command, onData) => {
    started = command;
    onData("stderr", "proot warning: binding host rootfs");
    onData("stdout", "hello");
    onData("stderr", "warning");
    onData("exit", "0");
  });
  vi.stubGlobal("Executor", executor);
  const result = await bash("file:///data/user/0/com.foxdebug.acode/files/public/project", {
    command: "pwd && echo ok",
  });

  expect(started).toContain("cd --");
  expect(started).toContain("/public/project");
  expect(started).toContain("pwd && echo ok");
  expect(result.content[0]?.text).toBe("hello\nwarning\n");
  expect(executor.stopped).toEqual(["process-1"]);
  expect(executor.stoppedService).toBe(1);
});

test("reports non-zero exits as tool errors", async () => {
  vi.stubGlobal(
    "Executor",
    fakeExecutor((_command, onData) => {
      onData("stderr", "failed");
      onData("exit", "7");
    }),
  );
  const result = await bash("file:///data/user/0/com.foxdebug.acode/files/public", {
    command: "false",
  });
  expect(result.isError).toBe(true);
  expect(result.content[0]?.text).toBe("failed\n");
  expect(result.diagnostics).toContainEqual(
    expect.objectContaining({ code: "exit_code", message: "Command exited with code 7" }),
  );
});

test("stops timed-out commands", async () => {
  vi.useFakeTimers();
  const executor = fakeExecutor();
  executor.start = async (_command: string, onData: (type: string, data: string) => void) => {
    onData("stdout", "still running");
    return "process-timeout";
  };
  vi.stubGlobal("Executor", executor);
  const execution = bash("file:///data/user/0/com.foxdebug.acode/files/public", {
    command: "sleep 10",
    timeout: 1,
  });
  const rejected = expect(execution).rejects.toThrow("Command timed out after 1 seconds");
  await vi.advanceTimersByTimeAsync(1_000);

  await rejected;
  expect(executor.stopped).toContain("process-timeout");
  expect(executor.stoppedService).toBe(1);
  setSovereignSettingsStore(undefined);
  vi.useRealTimers();
});

test("stops commands without a timeout after the default", async () => {
  vi.useFakeTimers();
  const executor = fakeExecutor();
  executor.start = async () => "process-runaway";
  vi.stubGlobal("Executor", executor);
  const execution = bash("file:///data/user/0/com.foxdebug.acode/files/public", {
    command: "find / -name '*.log'",
  });
  const rejected = expect(execution).rejects.toThrow(
    `Command timed out after ${DEFAULT_BASH_TIMEOUT_SECONDS} seconds`,
  );
  await vi.advanceTimersByTimeAsync(DEFAULT_BASH_TIMEOUT_SECONDS * 1_000);

  await rejected;
  expect(executor.stopped).toContain("process-runaway");
});

test("keeps the daemon and its service alive across exec and stops it only once", async () => {
  const executor = fakeExecutor();
  let send!: (type: string, data: string) => void;
  executor.start = async (command, onData, alpine) => {
    expect(alpine).toBe(true);
    if (command.includes("exec node")) {
      expect(command).toContain("bash -lc 'export OPENCODE_CLIENT=");
      expect(command).toContain("desktop");
      expect(command).toContain("; cd -- ");
      expect(command).toContain("/public/my project");
      expect(command).toContain("&& exec node server.mjs");
      send = onData;
      return "daemon";
    }
    onData("exit", "0");
    return "short";
  };
  vi.stubGlobal("Executor", executor);
  const shell = createTerminalShell("alpine://localhost/public/my%20project")!;
  const onData = vi.fn();
  const onExit = vi.fn();
  const daemon = await shell.startDaemon!("exec node server.mjs", {
    env: { OPENCODE_CLIENT: "desktop" },
    onData,
    onExit,
  });
  expect(executor.stopped).toEqual([]);
  send("stdout", "ready");
  expect(onData).toHaveBeenCalledWith("stdout", "ready\n");
  await shell.exec("true", undefined, BACKGROUND_CONTEXT);
  expect(executor.stopped).toEqual(["short"]);
  expect(executor.stoppedService).toBe(0);
  await Promise.all([daemon.stop(), daemon.stop()]);
  send("exit", "143");
  await daemon.stop();
  expect(onExit).not.toHaveBeenCalled();
  expect(executor.stopped).toEqual(["short", "daemon"]);
  expect(executor.stoppedService).toBe(1);
});

test("releases the daemon once on exit even before start resolves", async () => {
  const executor = fakeExecutor((_command, send) => {
    send("exit", "17");
    send("exit", "0");
  });
  vi.stubGlobal("Executor", executor);
  const onExit = vi.fn();
  const shell = createTerminalShell("alpine://localhost/")!;
  const daemon = await shell.startDaemon!("exec false", { onExit });
  expect(onExit.mock.calls).toEqual([[17]]);
  await daemon.stop();
  expect(executor.stopped).toEqual([]);
  expect(executor.stoppedService).toBe(1);
});

test("releases the service when daemon launch rejects", async () => {
  const executor = fakeExecutor();
  executor.start = async () => {
    throw new Error("start failed");
  };
  vi.stubGlobal("Executor", executor);
  const shell = createTerminalShell("alpine://localhost/")!;
  await expect(shell.startDaemon!("exec false")).rejects.toThrow("start failed");
  expect(executor.stoppedService).toBe(1);
});

test("stops the executor service after an agent-started command when nothing else is running", async () => {
  const executor = fakeExecutor((_command, onData) => onData("exit", "0"));
  vi.stubGlobal("Executor", executor);
  await bash("file:///data/user/0/com.foxdebug.acode/files/public", { command: "true" });
  expect(executor.stopped).toEqual(["process-1"]);
  expect(executor.stoppedService).toBe(1);
});

test("does not stop the executor service when other terminal processes are already running", async () => {
  const executor = fakeExecutor((_command, onData) => onData("exit", "0"));
  executor.listProcesses = async () => [{ id: "user-terminal" }];
  vi.stubGlobal("Executor", executor);
  await bash("file:///data/user/0/com.foxdebug.acode/files/public", { command: "true" });
  expect(executor.stopped).toEqual(["process-1"]);
  expect(executor.stoppedService).toBe(0);
});

test("requires separate shell approval even in allow-edits mode", async () => {
  const gate = new MutationGate();
  const first = gate.request(
    "bash",
    { command: "npm test" },
    workspace("file:///data/user/0/com.foxdebug.acode/files/public"),
    "allow-edits",
  );
  await vi.waitFor(() =>
    expect(gate.pending).toMatchObject({
      toolName: "bash",
      title: "Run terminal command",
      preview: "npm test",
    }),
  );
  gate.resolve("allow-session");
  expect(await first).toEqual({});
  expect(
    await gate.request(
      "bash",
      { command: "npm run build" },
      workspace("file:///data/user/0/com.foxdebug.acode/files/public"),
      "ask",
    ),
  ).toEqual({});
  gate.dispose();
});

async function bash(rootUri: string, args: { command: string; timeout?: number }) {
  const ws = workspace(rootUri);
  const env = new WorkspaceExecutionEnv(ws);
  const tool = createWorkspaceTools(ws, { maxWalkFiles: () => 10, bash: true }).find(
    (candidate) => candidate.name === "bash",
  )!;
  return runTool(tool, args, { env });
}

function workspace(rootUri: string): PungoeWorkspace {
  return {
    info: { id: "w", name: "project", rootUri, scheme: rootUri.split(":", 1)[0]!, remote: false },
  } as PungoeWorkspace;
}

function fakeExecutor(
  run?: (command: string, onData: (type: string, data: string) => void) => void,
) {
  const executor = {
    stopped: [] as string[],
    stoppedService: 0,
    start: async (
      command: string,
      onData: (type: string, data: string) => void,
      alpine?: boolean,
    ) => {
      expect(alpine).toBe(true);
      queueMicrotask(() => run?.(command, onData));
      return "process-1";
    },
    stop: async (uuid: string) => {
      executor.stopped.push(uuid);
    },
    listProcesses: async () => [] as Array<{ id?: string }>,
    stopService: async () => {
      executor.stoppedService += 1;
    },
  };
  return executor;
}

test("bash does not promise a spill file that Acode Terminal never writes", () => {
  const tool = createWorkspaceTools(
    workspace("file:///data/user/0/com.foxdebug.acode/files/public"),
    { maxWalkFiles: () => 10, bash: true },
  ).find((candidate) => candidate.name === "bash")!;
  expect(tool.description).not.toContain("temp file");
  expect(tool.description).toContain("Acode Terminal");
});

test("queues approvals instead of denying a second request, and a session grant covers the queue", async () => {
  const gate = new MutationGate();
  const ws = workspace("file:///data/user/0/com.foxdebug.acode/files/public");
  const first = gate.request("bash", { command: "a" }, ws, "ask", undefined, "Subagent");
  const second = gate.request("bash", { command: "b" }, ws, "ask");
  await vi.waitFor(() => expect(gate.pending?.title).toBe("Subagent · Run terminal command"));
  gate.resolve("allow-session");
  expect(await first).toEqual({});
  expect(await second).toEqual({});
  expect(gate.pending).toBeUndefined();
  gate.dispose();
});

test("terminal cwd uses absolute and sibling paths only with explicit cross-folder access", async () => {
  const commands: string[] = [];
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
  vi.stubGlobal(
    "Executor",
    fakeExecutor((command, onData) => {
      commands.push(command);
      onData("exit", "0");
    }),
  );
  const env = new WorkspaceExecutionEnv(workspace("alpine://localhost/projects/demo"));
  const run = (cwd: string) => env.exec("pwd", { cwd }, BACKGROUND_CONTEXT);
  expect((await run("../other")).ok).toBe(false);
  await run("/tmp");
  sovereignSettings().update({ crossFolderAccess: true });
  await run("../other");
  await run("/tmp");
  expect(commands[0]).toContain("/projects/demo/tmp");
  expect(commands[1]).toContain("/projects/other");
  expect(commands[2]).toContain("/tmp");
  expect(commands[2]).not.toContain("/projects/demo");
});
