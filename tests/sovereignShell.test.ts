import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureAlpineMcpDaemon } from "../src/bundled/FirstBootBootstrapper";
import { runHookCommand } from "../src/core/hookEngine";
import { parseShadowLog, shadowListScript, shadowRestoreScript, shadowSnapshotScript } from "../src/core/shadowGit";
import { createDeviceBridgeTools, createWirelessAdbTools } from "../src/tools/deviceAgentBridge";

const gitExecPath = execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim();
const shell = process.platform === "win32"
  ? resolve(gitExecPath, "../../../bin/bash.exe")
  : "/bin/sh";
const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "sovereign-shell-"));
  tempDirs.push(dir);
  return dir.replaceAll("\\", "/");
}

function runShell(command: string, cwd?: string): string {
  return execFileSync(shell, ["-c", command], { cwd, encoding: "utf8" });
}

afterEach(() => {
  vi.unstubAllGlobals();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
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
      "checkpoint 5", "checkpoint 4", "checkpoint 3",
    ]);
    expect(existsSync(join(dir, ".git"))).toBe(false);
    expect(readFileSync(join(dir, "tracked.txt"), "utf8")).toBe("version 5\n");
    expect(runShell(shadowRestoreScript(dir, ids[3]!)).trim()).toBe("restore-failed");
    expect(runShell(shadowRestoreScript(dir, checkpoints[2]!.id)).trim()).toBe("restored");
    expect(readFileSync(join(dir, "tracked.txt"), "utf8")).toBe("version 3\n");
    runShell(shadowSnapshotScript(dir, "single retained snapshot", 1));
    expect(parseShadowLog(runShell(shadowListScript(dir)))).toHaveLength(1);
  }, 20_000);

  it("preserves a fresh lock and reclaims stale locks on snapshot and restore", () => {
    const dir = tempDir();
    const lock = join(dir, ".acode-shadow-git", "acode-snapshot.lock");
    const file = join(dir, "tracked.txt");
    const snapshot = shadowSnapshotScript(dir, "checkpoint", 3);
    writeFileSync(file, "original\n");
    mkdirSync(lock, { recursive: true });
    expect(() => runShell(snapshot)).toThrow();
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
  const fetch = vi.fn(async () => { throw new TypeError("local network blocked"); });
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
  expect(fetch).toHaveBeenCalledWith("https://localhost/hook", expect.objectContaining({ method: "PATCH" }));
  expect(shellExec).toHaveBeenCalledWith(
    expect.stringContaining("--proto '=http,https' --proto-redir '=http,https' -X 'PATCH'"), undefined,
  );
});

it("quotes the ADB serial for every action using -s", async () => {
  const shellExec = vi.fn(async (_command: string) => "yes");
  const [adb] = createWirelessAdbTools({ hasShell: true, shellExec });
  const target = { ip: "device' label", port: 5555, x: 0, y: 0, x2: 10, y2: 10, intentAction: "VIEW" };
  for (const action of ["tap", "swipe", "intent", "logcat", "battery"]) {
    await adb!.execute({ ...target, action } as never, {} as never, {} as never);
  }
  const commands = shellExec.mock.calls.map(([cmd]) => cmd).filter((cmd) => cmd.includes("adb -s"));
  expect(commands).toHaveLength(5);
  const targetArgs = commands.join("\n").match(/adb -s [^\n]+/g)!;
  expect(targetArgs.every((cmd) => cmd.startsWith(`adb -s 'device'"'"' label:5555'`))).toBe(true);
  expect(commands.at(-1)!.split(`adb -s 'device'"'"' label:5555'`)).toHaveLength(3);
});
