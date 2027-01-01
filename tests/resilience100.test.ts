import { execFile, execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BUNDLED_GLOBAL_FILES } from "../src/bundled/assets";
import { preamble, skillCatalog } from "../src/context/contextBuilder";
import {
  isMutatingTool,
  parseShadowLog,
  prunePlan,
  shadowGitMode,
  shadowListScript,
  shadowRestoreScript,
  shadowSnapshotScript,
} from "../src/core/shadowGit";
import { sovereignSettings } from "../src/core/sovereignSettings";
import { repairToolArguments, toolRepairHook } from "../src/core/toolCallRepair";
import { buildOpenCodeConfig } from "../src/opencode/runtime";
import { freeZenModels, zenEndpoint } from "../src/opencode/zen";
import { MutationGate } from "../src/permissions/mutationGate";
import type { PermissionMode } from "../src/core/schema";
import {
  customEndpointModel,
  finalizeCustomEndpoint,
  modelsUrl,
  normalizeOpenAIBaseUrl,
  parseCustomHeaders,
  parseOpenAIModelIds,
} from "../src/providers/customEndpoints";
import { providerDescriptors } from "../src/providers/providerRegistry";
import type { Skill } from "../src/session/promptTemplates";
import { createWirelessAdbTools } from "../src/tools/deviceAgentBridge";
import { assertPublicHttpUrl, rewriteGithubBlob } from "../src/tools/web/ssrf";
import type { PungoeWorkspace } from "../src/workspace/pungoeWorkspace";
import { PathSandbox } from "../src/workspace/pathSandbox";
import { runTool } from "./toolHarness";

const workspace = {
  info: { name: "Test Lab", scheme: "content", remote: false },
  readText: async () => "old text",
  stat: async () => ({ isFile: true, size: 8 }),
} as unknown as PungoeWorkspace;
const localAdb = "127.0.0.1:5555";
const shellIdentity = "uid=2000(shell) gid=2000(shell)";
const reconnectScript = "src/bundled/bootstrap/adb-reconnect.sh";
const shell =
  process.platform === "win32"
    ? resolve(
        execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(),
        "../../../bin/sh.exe",
      )
    : "/bin/sh";
const source = (file: string) => readFileSync(file, "utf8");

afterEach(() => vi.restoreAllMocks());

describe("Tool-call JSON/XML repair and coercion", () => {
  it("preserves the identity of valid arguments", () => {
    const args = { path: "src/index.ts" };
    expect(repairToolArguments(args, { properties: { path: "string" } })).toBe(args);
  });

  it("repairs the final comma in a workspace read call", () => {
    expect(repairToolArguments('{"path":"src/index.ts","start":2,}')).toEqual({
      path: "src/index.ts",
      start: 2,
    });
  });

  it("repairs the final comma in a list of paths", () => {
    expect(repairToolArguments('{"paths":["test.ts",]}')).toEqual({ paths: ["test.ts"] });
  });

  it("closes a truncated nested array and object", () => {
    expect(repairToolArguments('{"paths":["test.ts"')).toEqual({ paths: ["test.ts"] });
  });

  it("extracts JSON from a fenced response", () => {
    expect(repairToolArguments('~~~json\n{"command":"npm test"}\n~~~')).toEqual({
      command: "npm test",
    });
  });

  it("extracts arguments from an XML envelope", () => {
    expect(
      repairToolArguments('<tool_call>{"name":"read","arguments":{"path":"test.ts"}}</tool_call>'),
    ).toEqual({ path: "test.ts" });
  });

  it("decodes stringified XML arguments", () => {
    const raw =
      "<tool_call>" + JSON.stringify({ arguments: '{"path":"notes.md"}' }) + "</tool_call>";
    expect(repairToolArguments(raw)).toEqual({ path: "notes.md" });
  });

  it("coerces a declared number without affecting an identifier", () => {
    expect(
      repairToolArguments({ offset: " 12 ", id: "007" }, { properties: { offset: "number" } }),
    ).toEqual({ offset: 12, id: "007" });
  });

  it("coerces a boolean without mutating the original arguments", () => {
    const args = { recursive: "false" };
    expect(repairToolArguments(args, { properties: { recursive: "boolean" } })).toEqual({
      recursive: false,
    });
    expect(args.recursive).toBe("false");
  });

  it("unwraps a serialized array for a declared list", () => {
    expect(
      repairToolArguments({ paths: '["a.ts","b.ts"]' }, { properties: { paths: "array" } }),
    ).toEqual({ paths: ["a.ts", "b.ts"] });
  });

  it("declines incomplete prose with no argument object", () => {
    expect(repairToolArguments("Running tests next")).toBeUndefined();
  });

  it("passes the selected tool name to the production repair hook", () => {
    const hook = toolRepairHook((name) =>
      name === "read" ? { properties: { limit: "number" } } : undefined,
    );
    expect(hook.beforeTool({ name: "read", arguments: { limit: "5" } })).toEqual({
      arguments: { limit: 5 },
    });
    expect(hook.beforeTool({ name: "write", arguments: { limit: "5" } })).toBeUndefined();
  });
});

function device(
  options: {
    devices?: string[];
    mdns?: string;
    localIps?: string;
    adb?: boolean;
    hasShell?: boolean;
    identity?: string;
    rish?: string;
    result?: string;
  } = {},
) {
  const queue = [...(options.devices ?? [])];
  const exec = vi.fn(async (command: string) => {
    if (command.startsWith("command -v adb")) return options.adb === false ? "no" : "yes";
    if (command === "adb devices") return queue.shift() ?? "";
    if (command.startsWith("adb mdns services")) return options.mdns ?? "";
    if (command.startsWith("timeout 2 hostname -i")) return options.localIps ?? "";
    if (command.endsWith("shell id 2>&1")) return options.identity ?? shellIdentity;
    if (command.includes('timeout 5 "$rish" -c id')) return options.rish ?? "rish is missing";
    if (command.includes("__RC__")) return options.result ?? "ok\n__RC__:0";
    return "";
  });
  const [tool] = createWirelessAdbTools({ hasShell: options.hasShell ?? true, shellExec: exec });
  return {
    exec,
    commands: () => exec.mock.calls.map(([command]) => command),
    run: async (action: string, args: Record<string, unknown> = {}) =>
      (await runTool(tool!, { action, ...args })).content[0]?.text,
  };
}

describe("Non-root Android device_adb recovery and fallback", () => {
  const online = localAdb + "\tdevice";
  const tls = "127.0.0.1:39000";
  const mdns = "lab _adb-tls-connect._tcp " + tls;

  it("explains the missing terminal in a file-only workspace", async () => {
    const lab = device({ hasShell: false });
    expect(await lab.run("status")).toMatch(/device_adb.*unavailable/i);
    expect(lab.exec).not.toHaveBeenCalled();
  });

  it("reuses an already verified loopback shell", async () => {
    const lab = device({ devices: [online] });
    expect(await lab.run("auto_connect")).toContain("uid=2000(shell)");
    expect(lab.commands().some((command) => command.startsWith("adb connect"))).toBe(false);
  });

  it("tries a loopback connection after a missing device listing", async () => {
    const lab = device({ devices: ["", online] });
    expect(await lab.run("auto_connect")).toContain("adb-local");
    expect(lab.commands()).toContain("adb connect 127.0.0.1:5555 2>&1");
  });

  it("returns the authorization issue without invoking an unauthorized shell", async () => {
    const denied = localAdb + "\tunauthorized";
    const lab = device({ devices: [denied, denied] });
    expect(await lab.run("auto_connect")).toContain("unauthorized");
    expect(lab.commands().some((command) => command.includes("adb -s"))).toBe(false);
  });

  it("uses a verified loopback TLS service without port promotion on auto-connect", async () => {
    const lab = device({ devices: ["", "", tls + "\tdevice"], mdns });
    expect(await lab.run("auto_connect")).toContain("adb-tls");
    expect(lab.commands().every((command) => !command.includes("tcpip"))).toBe(true);
  });

  it("promotes an own-host TLS service on explicit reconnect", async () => {
    const lab = device({ devices: ["", "", tls + "\tdevice", online], mdns });
    expect(await lab.run("reconnect")).toContain("Promoted to TCP port 5555");
    expect(lab.commands()).toContain("timeout 10 adb -s '127.0.0.1:39000' tcpip 5555 2>&1");
  });

  it("does not contact a service outside the phone on reconnect", async () => {
    const lab = device({
      mdns: "other _adb-tls-connect._tcp 192.0.2.9:39000",
      localIps: "127.0.0.1",
    });
    await lab.run("reconnect");
    expect(lab.commands().filter((command) => command.startsWith("adb connect"))).toEqual([
      "adb connect 127.0.0.1:5555 2>&1",
    ]);
  });

  it("uses a verified Shizuku fallback without the ADB binary", async () => {
    expect(await device({ adb: false, rish: shellIdentity }).run("auto_connect")).toContain(
      "Shizuku rish fallback",
    );
  });

  it("reports an unusable rish identity", async () => {
    expect(
      await device({ adb: false, rish: "uid=1000(system)" }).run("shell", { command: "id" }),
    ).toContain("rish did not verify uid=2000(shell)");
  });

  it("refuses to run a command after an unexpected ADB shell identity", async () => {
    const lab = device({ devices: [online, online], identity: "uid=0(root)" });
    expect(await lab.run("shell", { command: "id" })).toContain("could not verify uid=2000(shell)");
    expect(lab.commands().some((command) => command.includes("__RC__"))).toBe(false);
  });

  it("reports the exit code when an authorized shell command fails", async () => {
    const lab = device({ devices: [online], result: "not installed\n__RC__:1" });
    expect(await lab.run("shell", { command: "pm path com.example.lab" })).toBe(
      "not installed\n[exit code 1]",
    );
  });

  it("bounds the timeout for an authorized package check", async () => {
    const lab = device({ devices: [online] });
    expect(await lab.run("shell", { command: "pm list packages", timeoutSec: 180 })).toBe("ok");
    expect(lab.exec).toHaveBeenLastCalledWith(
      expect.stringMatching(/^timeout 90 adb /),
      undefined,
      95,
    );
  });
});

describe("MutationGate permission precision and God Mode", () => {
  const edit = { path: "notes.md", content: "new text" };
  function request(
    tool: string,
    args: Record<string, unknown>,
    mode: PermissionMode = "ask",
    gate = new MutationGate(),
    decision: "allow" | "allow-session" | "deny" = "deny",
  ) {
    const prompt = vi.fn(() => {
      const pending = gate.pending;
      gate.resolve(decision);
      return pending;
    });
    return { prompt, result: gate.request(tool, args, workspace, mode, undefined, "lab", prompt) };
  }

  it("skips approval for an Android battery query in Ask mode", async () => {
    const { prompt, result } = request("device_adb", { action: "battery" });
    expect(await result).toEqual({});
    expect(prompt).not.toHaveBeenCalled();
  });

  it("shows the workspace edit preview with its request source", async () => {
    const { prompt, result } = request("write", edit);
    expect(await result).toMatchObject({ block: true });
    expect(prompt.mock.results[0]?.value).toMatchObject({
      title: "lab · Write notes.md",
      preview: expect.stringContaining("new text"),
    });
  });

  it("allows a workspace write in Allow edits mode without displaying approval", async () => {
    const { prompt, result } = request("write", edit, "allow-edits");
    expect(await result).toEqual({});
    expect(prompt).not.toHaveBeenCalled();
  });

  it("asks to remove a file even in Allow edits mode", async () => {
    const { prompt, result } = request("delete_path", { path: "notes.md" }, "allow-edits");
    expect(await result).toEqual({ block: true, reason: "User denied this delete." });
    expect(prompt.mock.results[0]?.value?.preview).toContain("Delete file notes.md");
  });

  it("includes the selected ADB target and command in the preview", async () => {
    const { prompt, result } = request("device_adb", {
      action: "shell",
      ip: "127.0.0.1",
      port: 5555,
      command: "id",
    });
    expect(await result).toMatchObject({ block: true });
    expect(prompt.mock.results[0]?.value?.preview).toBe("ADB (127.0.0.1:5555) · shell id");
  });

  it("warns before explicit ADB port promotion", async () => {
    const { prompt, result } = request("device_adb", { action: "reconnect" });
    await result;
    expect(prompt.mock.results[0]?.value?.preview).toContain("may restart adbd on TCP port 5555");
  });

  it("permits a development shell command in Full access", async () => {
    const { prompt, result } = request("bash", { command: "npm test" }, "full-access");
    expect(await result).toEqual({});
    expect(prompt).not.toHaveBeenCalled();
  });

  it("honors God Mode for a requested local terminal check", async () => {
    const settings = sovereignSettings();
    vi.spyOn(settings, "value", "get").mockReturnValue({ ...settings.value, godMode: true });
    const { prompt, result } = request("bash", { command: "npm run typecheck" });
    expect(await result).toEqual({});
    expect(prompt).not.toHaveBeenCalled();
  });

  it("keeps a session edit grant scoped away from shell commands", async () => {
    const gate = new MutationGate();
    expect(await request("write", edit, "ask", gate, "allow-session").result).toEqual({});
    expect(await request("write", edit, "ask", gate).result).toEqual({});
    expect(await request("bash", { command: "npm test" }, "ask", gate).result).toMatchObject({
      block: true,
    });
  });

  it("requests approval again when the session grant is reset", async () => {
    const gate = new MutationGate();
    await request("write", edit, "ask", gate, "allow-session").result;
    gate.resetSessionApproval();
    expect(await request("write", edit, "ask", gate).result).toMatchObject({ block: true });
  });
});

describe("SSRF LAN unlock and URL safety", () => {
  const unlocked = { allowPrivate: true };

  it("accepts a public HTTPS documentation URL", () => {
    expect(assertPublicHttpUrl("https://docs.example.test/start").pathname).toBe("/start");
  });

  it("blocks a loopback fixture by default", () => {
    expect(() => assertPublicHttpUrl("http://127.0.0.1:8080/health")).toThrow(/blocked/);
  });

  it("allows a loopback health check with explicit LAN unlock", () => {
    expect(assertPublicHttpUrl("http://127.0.0.1:8080/health", unlocked).port).toBe("8080");
  });

  it("allows local development DNS with LAN unlock", () => {
    expect(assertPublicHttpUrl("http://build-lab.local:8080", unlocked).hostname).toBe(
      "build-lab.local",
    );
  });

  it("blocks internal lab DNS in default mode", () => {
    expect(() => assertPublicHttpUrl("http://build-lab.internal/")).toThrow(/internal hosts/);
  });

  it("continues blocking the Google metadata hostname with LAN unlock", () => {
    expect(() => assertPublicHttpUrl("http://metadata.google.internal/", unlocked)).toThrow(
      /blocked/,
    );
  });

  it("continues blocking the well-known metadata IP with LAN unlock", () => {
    expect(() => assertPublicHttpUrl("http://169.254.169.254/", unlocked)).toThrow(/blocked/);
  });

  it("rejects a file URI even in LAN mode", () => {
    expect(() => assertPublicHttpUrl("file:///tmp/lab.txt", unlocked)).toThrow(/http/);
  });

  it("rejects userinfo on a lab request even when LAN is enabled", () => {
    expect(() => assertPublicHttpUrl("https://placeholder@docs.example.test/", unlocked)).toThrow(
      /credentials/,
    );
  });

  it("turns a repository blob URL into its raw content URL", () => {
    expect(
      rewriteGithubBlob(assertPublicHttpUrl("https://github.com/example/lab/blob/main/setup.md")),
    ).toBe("https://raw.githubusercontent.com/example/lab/main/setup.md");
  });
});

function scratch<T>(work: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "pungoe-lab-"));
  try {
    return work(dir.replaceAll("\\", "/"));
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
}

function runShell(command: string): string {
  return execFileSync(shell, ["-s"], { input: command + "\n", encoding: "utf8" }).trim();
}

describe("Shadow Git checkpoint and restore safety", () => {
  it("uses EditsDoc when shell-based checkpoints are unavailable", () => {
    expect(shadowGitMode(false)).toBe("edits-doc");
  });

  it("keeps one checkpoint at the retention floor", () => {
    expect(prunePlan(5, 0)).toEqual({ keep: 1, drop: 4 });
  });

  it("classifies moves as mutating and file reads as read-only", () => {
    expect(isMutatingTool("move_path")).toBe(true);
    expect(isMutatingTool("read")).toBe(false);
  });

  it("parses a checkpoint timestamp and removes the log label prefix", () => {
    expect(parseShadowLog("abcdef0123456789\t5\tshadow: before save\r\n")).toEqual([
      { id: "abcdef012345", label: "before save", timestamp: 5000 },
    ]);
  });

  it("returns an empty history before the first checkpoint", () => {
    expect(parseShadowLog("none\n")).toEqual([]);
  });

  it("records a checkpoint in a separate repository", () =>
    scratch((dir) => {
      writeFileSync(join(dir, "notes.md"), "draft");
      const id = runShell(shadowSnapshotScript(dir, "before save", 2));
      expect(parseShadowLog(runShell(shadowListScript(dir)))[0]?.id).toContain(id);
      expect(existsSync(join(dir, ".git"))).toBe(false);
    }));

  it("restores a saved file without touching ignored build output", () =>
    scratch((dir) => {
      const note = join(dir, "notes.md");
      const build = join(dir, "dist");
      mkdirSync(build);
      writeFileSync(note, "before");
      const id = runShell(shadowSnapshotScript(dir, "before", 2));
      writeFileSync(note, "after");
      writeFileSync(join(build, "output.txt"), "local build");
      expect(runShell(shadowRestoreScript(dir, id))).toBe("restored");
      expect(source(note)).toBe("before");
      expect(source(join(build, "output.txt"))).toBe("local build");
    }));

  it("rejects a branch name in place of a concrete checkpoint ID", () => {
    expect(shadowRestoreScript("/unused", "main")).toBe(
      "echo 'Invalid or pruned Shadow Git checkpoint' >&2; exit 3",
    );
  });
});

describe("Engineering persistence, safety boundaries, and skill discovery", () => {
  const prompt = preamble(workspace);
  const baseSkill: Skill = {
    name: "device-compat-doctor",
    description: "Local setup",
    filePath: "/unused/SKILL.md",
    content: "unused fixture",
  };

  it("scopes hands-on diagnostics to owned workspaces and devices", () => {
    expect(prompt).toContain("user-owned workspaces, emulators, and local lab devices");
  });

  it("expects the agent to identify the runtime and shell identity", () => {
    expect(prompt).toContain(
      "Verify OS, ABI, SAF vs Terminal/PRoot, available binaries, and actual shell identity",
    );
  });

  it("distinguishes Android shell from confined Alpine root", () => {
    expect(prompt).toContain(
      "ADB and authorized Shizuku use uid=2000(shell). PRoot uid=0 is confined to Alpine.",
    );
  });

  it("offers the documented device reconnection tools", () => {
    expect(prompt).toContain("device_adb auto_connect or reconnect");
  });

  it("keeps approvals and workspace boundaries in the persistence instructions", () => {
    expect(prompt).toContain(
      "Respect approvals, device authorization, workspace boundaries, and credential privacy",
    );
  });

  it("protects provider credentials and private workspace locations", () => {
    expect(prompt).toContain("Never expose credentials, provider keys, hidden workspace URIs");
  });

  it("requires independent verification before reporting recovery", () => {
    expect(prompt).toContain("independently verify actual state before reporting success");
  });

  it("keeps file tools available in an Acode workspace without shell access", () => {
    expect(preamble(workspace, { shell: false })).toContain("continue with the file tools");
  });

  it("points a matching skill at the production load_skill action", () => {
    const catalog = skillCatalog([baseSkill]);
    expect(catalog).toContain("call load_skill directly with its listed name");
    expect(catalog).toContain("<name>device-compat-doctor</name>");
  });

  it("omits skills that opt out of model invocation", () => {
    expect(skillCatalog([{ ...baseSkill, disableModelInvocation: true }])).toBeUndefined();
  });

  it("escapes XML delimiters in a skill description", () => {
    expect(skillCatalog([{ ...baseSkill, description: "Tools <watch> & build" }])).toContain(
      "Tools &lt;watch&gt; &amp; build",
    );
  });

  it("ships the persistence recovery and Android doctor skill definitions", () => {
    const skills = BUNDLED_GLOBAL_FILES.filter((item) => item.kind === "skill");
    for (const name of ["persistence-recovery", "device-compat-doctor"]) {
      expect(
        skills.find((item) => item.path === "skills/" + name + "/SKILL.md")?.content,
      ).toContain("name: " + name);
    }
  });
});

describe("Workspace sandbox path traversal and URI rejection", () => {
  const joinUri = (root: string, path: string) => root + "/" + path;
  const sandbox = new PathSandbox("file:///work/lab", joinUri);

  it("resolves a regular relative workspace path", () => {
    expect(sandbox.resolve("fixtures/lab.json")).toEqual({
      relativePath: "fixtures/lab.json",
      uri: "file:///work/lab/fixtures/lab.json",
    });
  });

  it("normalizes redundant separators and dot segments in a local path", () => {
    expect(sandbox.normalize("./src//./index.ts")).toBe("src/index.ts");
  });

  it("rejects a sibling escape in default scope", () => {
    expect(() => sandbox.resolve("../sibling/notes.md")).toThrow();
  });

  it("rejects a percent-encoded parent segment", () => {
    expect(() => sandbox.resolve("docs/%2e%2e/notes.md")).toThrow();
  });

  it("rejects absolute paths without cross-folder access", () => {
    expect(() => sandbox.resolve("/work/other/notes.md")).toThrow();
  });

  it("rejects Android document URIs passed as file-tool arguments", () => {
    expect(() => sandbox.resolve("content://example.test/tree/another")).toThrow();
  });

  it("rejects URLs even with cross-folder access enabled", () => {
    const cross = new PathSandbox("file:///work/lab", joinUri, () => true);
    expect(() => cross.resolve("https://docs.example.test/")).toThrow();
  });

  it("resolves a sibling within the operator's explicitly expanded local scope", () => {
    const cross = new PathSandbox("file:///work/lab", joinUri, () => true);
    expect(cross.resolve("../shared/notes.md").uri).toBe("file:///work/shared/notes.md");
  });

  it("does not map a neighboring workspace with a similar name", () => {
    expect(sandbox.relative("file:///work/lab-other/index.ts")).toBeUndefined();
  });

  it("maps an index URI below the selected workspace back to a relative path", () => {
    expect(sandbox.relative("file:///work/lab/src/index.ts")).toBe("src/index.ts");
  });
});

async function doctor(
  options: {
    state?: string;
    uid?: string;
    mdns?: string;
    addresses?: string;
    dex?: "400" | "664";
    manufacturer?: string;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "pungoe-doctor-"));
  const env = {
    ...process.env,
    HOME: dir.replaceAll("\\", "/"),
    PATH: process.env.PATH,
    LAB_UID: options.uid ?? "2000",
    LAB_ADDRESSES: options.addresses ?? "",
    LAB_MANUFACTURER: options.manufacturer ?? "Google",
    LAB_DEX_MODE: options.dex ?? "",
  };
  const requests: string[] = [];
  const serial = "fixture-serial";
  // Only run the shell body from the checked-out script, even if a different
  // local process manages to connect to this fixture.
  const remoteBody = source(reconnectScript)
    .match(/adb_read "host:transport:\$local_adb" 'shell:([\s\S]*?)' \|\| true\)/)?.[1]
    ?.replaceAll("'\"'\"'", "'");
  const devices = options.state ? localAdb + "\t" + options.state + "\n" : "";
  const frame = (value: string) =>
    "OKAY" + Buffer.byteLength(value).toString(16).padStart(4, "0") + value;
  const server = createServer((socket) => {
    let queued = "";
    let selected = false;
    socket.on("data", (chunk) => {
      queued += chunk.toString();
      if (queued.length < 4) return;
      const length = parseInt(queued.slice(0, 4), 16);
      if (queued.length !== length + 4) return;
      const request = queued.slice(4);
      queued = "";
      requests.push(request);
      if (request === "host:devices") {
        socket.end(frame(devices + serial + "\tdevice\n"));
      } else if (request === "host:mdns:services") {
        socket.end(frame(options.mdns ?? ""));
      } else if (request === "host:transport:" + localAdb) {
        selected = true;
        socket.write("OK");
        setImmediate(() => socket.write("AY"));
      } else if (selected && remoteBody !== undefined && request === "shell:" + remoteBody) {
        try {
          const output = execFileSync(
            shell,
            ["-c", 'PATH="$HOME:$PATH"; export PATH;\n' + remoteBody],
            {
              env,
              encoding: "utf8",
              stdio: ["ignore", "pipe", "pipe"],
            },
          );
          socket.end("OKAY" + output);
        } catch {
          socket.end("FAIL");
        }
      } else {
        socket.end("FAIL");
      }
    });
  });
  const stub = (name: string, body: string) =>
    writeFileSync(join(dir, name), "#!/bin/sh\n" + body + "\n", { mode: 0o755 });

  try {
    stub(
      "adb",
      'printf "%s\\n" "$*" >> "$HOME/adb-calls"; [ "$1" = version ] || exit 9; printf "%s\\n" "Android Debug Bridge version 1.0.41" "fixture-install-location"',
    );
    stub("hostname", "echo 192.0.2.44");
    stub(
      "ip",
      'for address in $LAB_ADDRESSES; do case "$address" in *:*) family=inet6 ;; *) family=inet ;; esac; printf "1: lab %s %s/24\\n" "$family" "$address"; done',
    );
    stub("id", 'test "$1" = -u && printf "%s\\n" "$LAB_UID"');
    stub(
      "ps",
      'case "$*" in "-A -o NAME") printf "%s\\n" NAME shizuku_server ;; "-o comm") printf "%s\\n" COMMAND sh ;; *) echo fixture-process-arguments; exit 1 ;; esac',
    );
    stub(
      "getprop",
      [
        'case "$1" in',
        "  ro.build.version.release) echo 14 ;;",
        "  ro.build.version.sdk) echo 34 ;;",
        "  ro.product.cpu.abi) echo arm64-v8a ;;",
        '  ro.product.manufacturer) echo "$LAB_MANUFACTURER" ;;',
        "  ro.product.brand) echo Lab ;;",
        '  ro.product.model) echo "Lab Emulator" ;;',
        "  *) exit 1 ;;",
        "esac",
      ].join("\n"),
    );
    stub(
      "dumpsys",
      '[ "$*" = "deviceidle whitelist" ] && printf "%s\\n" "user,moe.shizuku.privileged.api,10001" "system-excidle,com.foxdebug.acode,10002"',
    );
    stub(
      "cmd",
      'case "$*" in "appops get com.foxdebug.acode RUN_ANY_IN_BACKGROUND") printf "%s\\n" "Uid mode: RUN_ANY_IN_BACKGROUND: ignore" "RUN_ANY_IN_BACKGROUND: allow; time=fixture" ;; "appops get moe.shizuku.privileged.api RUN_ANY_IN_BACKGROUND") printf "%s\\n" "No operations." "Default mode: allow" ;; *) exit 1 ;; esac',
    );
    if (options.dex) {
      mkdirSync(join(dir, ".sovereign/shizuku"), { recursive: true });
      stub(".sovereign/shizuku/rish", 'echo "fixture-rish-invoked"; exit 9');
      writeFileSync(join(dir, ".sovereign/shizuku/rish_shizuku.dex"), "fixture");
      stub("stat", 'printf "%s\\n" "$LAB_DEX_MODE"');
    }
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject).listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Lab ADB server needs a TCP port");
    const { stdout, stderr } = await promisify(execFile)(
      shell,
      ["-c", 'PATH="$HOME:$PATH"; export PATH; . "$0"', reconnectScript, "--doctor"],
      {
        env: { ...env, ANDROID_ADB_SERVER_PORT: String(address.port) },
        timeout: 15_000,
      },
    );
    const cli = source(join(dir, "adb-calls"));
    const dex = options.dex ? source(join(dir, ".sovereign/shizuku/rish_shizuku.dex")) : undefined;
    return { stdout, stderr, cli, requests, dex, serial };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("adb-reconnect.sh doctor and mDNS validation", { timeout: 25_000 }, () => {
  const connectService = "_adb-tls-connect._tcp";

  it("passes a real POSIX shell syntax check and ships the exact LF source", () => {
    expect(execFileSync(shell, ["-n", reconnectScript], { encoding: "utf8" })).toBe("");
    const script = source(reconnectScript);
    expect(script).not.toMatch(/\r|\beval\s/);
    expect(BUNDLED_GLOBAL_FILES).toContainEqual({
      path: "bootstrap/adb-reconnect.sh",
      content: script,
      kind: "bootstrap",
    });
  });

  it("reports a local shell with Android and Pixel details", async () => {
    const { stdout } = await doctor({ state: "device" });
    expect(stdout).toContain("adb.local=ready (uid=2000)");
    expect(stdout).toContain(
      "ro.build.version.release=14\nro.build.version.sdk=34\nro.product.cpu.abi=arm64-v8a",
    );
    expect(stdout).toContain("ro.product.model=Lab Emulator");
    expect(stdout).toContain("background.tip=On Pixel");
  });

  it("reports the two package checks with exact whitelist and appops results", async () => {
    const { stdout } = await doctor({ state: "device", manufacturer: "iQOO" });
    expect(stdout).toContain("moe.shizuku.privileged.api.doze=yes");
    expect(stdout).toContain("moe.shizuku.privileged.api.background=default(allow)");
    expect(stdout).toContain("com.foxdebug.acode.doze=no");
    expect(stdout).toContain("com.foxdebug.acode.background=ignore\n");
    expect(stdout).toContain("Enable Autostart");
  });

  it("prints only a version line and a Shizuku boolean, using read-only ADB queries", async () => {
    const { stdout, stderr, cli, serial, requests } = await doctor({ state: "device" });
    expect(cli.trim()).toBe("version");
    expect(stderr).toBe("");
    expect(stdout).toContain("adb=Android Debug Bridge version 1.0.41");
    expect(stdout).toContain("shizuku=yes");
    expect(stdout).not.toMatch(
      new RegExp(serial + "|fixture-install-location|fixture-process-arguments|shizuku_server"),
    );
    expect(requests.map((request) => (request.startsWith("shell:") ? "shell" : request))).toEqual([
      "host:devices",
      "host:transport:" + localAdb,
      "shell",
      "host:mdns:services",
    ]);
    expect(requests[2]).not.toMatch(/ps -ef|chmod|appops set/);
  });

  it("reports an unauthorized local transport without requesting a shell", async () => {
    const { stdout, requests } = await doctor({ state: "unauthorized" });
    expect(stdout).toContain("adb.local=unauthorized");
    expect(requests).toEqual(["host:devices", "host:mdns:services"]);
  });

  it("reports an offline local transport independently of other devices", async () => {
    const { stdout } = await doctor({ state: "offline" });
    expect(stdout).toContain("adb.local=offline");
    expect(stdout).not.toContain("ro.build.version");
  });

  it("reports an unexpected shell UID as unreachable", async () => {
    const { stdout } = await doctor({ state: "device", uid: "0" });
    expect(stdout).toContain("adb.local=unreachable");
    expect(stdout).not.toContain("ro.build.version");
  });

  it("counts all distinct own-host endpoints without printing addresses or names", async () => {
    const listing = [
      "fixture-local " + connectService + " 127.0.0.1:4010",
      "fixture-own " + connectService + " 192.0.2.20:4011",
      "fixture-own6 " + connectService + " [2001:db8::1]:4012",
      "fixture-own6-upper " + connectService + " [2001:DB8::1]:04012",
      "fixture-local6 " + connectService + " [::1]:4013",
      "fixture-duplicate " + connectService + " [::1]:4013",
    ].join("\r\n");
    const { stdout } = await doctor({ mdns: listing, addresses: "192.0.2.20 2001:db8::1" });
    expect(stdout).toContain("adb.local=unreachable");
    expect(stdout).toContain("mdns.own=4\n");
    expect(stdout).not.toMatch(/192\.0\.2|2001:db8|fixture-own/);
  });

  it("ignores foreign hosts, pairing services and invalid loopback ports", async () => {
    const listing = [
      "foreign " + connectService + " 192.0.2.44:5555",
      "pairing _adb-tls-pairing._tcp 127.0.0.1:4010",
      "invalid " + connectService + " 127.0.0.1:65536",
      "invalid6 " + connectService + " [:::1]:4011",
    ].join("\n");
    const { stdout } = await doctor({ mdns: listing });
    expect(stdout).toContain("mdns.own=0\n");
    expect(stdout).not.toContain("192.0.2.44");
  });

  it("checks Android 14 DEX permissions without changing files or launching rish", async () => {
    const writable = await doctor({ dex: "664" });
    const readonly = await doctor({ dex: "400" });
    expect(writable.stdout).toContain("dex.mode=writable");
    expect(readonly.stdout).toContain("dex.mode=read-only");
    expect(readonly.stdout).toContain("rish.executable=yes");
    expect(readonly.stdout).toMatch(/app_process=(yes|no)/);
    expect(writable.stdout + readonly.stdout).not.toContain("fixture-rish-invoked");
    expect(writable.dex).toBe("fixture");
  });
});

describe("OpenCode and custom endpoint header safety", () => {
  it("preserves the selected local model and trims the base URL's trailing slash", () => {
    expect(
      buildOpenCodeConfig({ baseUrl: "http://127.0.0.1:4000/v1/", model: "lab-coder" }),
    ).toEqual({ baseUrl: "http://127.0.0.1:4000/v1", model: "lab-coder" });
  });

  it("omits an empty authorization key and header set from OpenCode config", () => {
    const config = buildOpenCodeConfig({
      baseUrl: "https://lab.example.test/v1",
      model: "coder",
      apiKey: "",
      headers: {},
    });
    expect(config).not.toHaveProperty("apiKey");
    expect(config).not.toHaveProperty("headers");
  });

  it("normalizes a full chat URL before constructing the models endpoint", () => {
    const baseUrl = normalizeOpenAIBaseUrl("http://127.0.0.1:8080/v1/chat/completions");
    expect(baseUrl && modelsUrl(baseUrl)).toBe("http://127.0.0.1:8080/v1/models");
  });

  it("rejects a custom endpoint with query parameters", () => {
    expect(normalizeOpenAIBaseUrl("https://lab.example.test/v1?profile=dev")).toBeUndefined();
  });

  it("rejects an endpoint containing URL userinfo", () => {
    expect(normalizeOpenAIBaseUrl("https://placeholder@lab.example.test/v1")).toBeUndefined();
  });

  it("only forwards supported custom header names", () => {
    expect(
      parseCustomHeaders({
        " X-Lab-Client ": "test",
        authorization: "fixture",
        host: "lab.example.test",
      }),
    ).toEqual({ "x-lab-client": "test" });
  });

  it("limits custom header length and discards non-string values", () => {
    expect(parseCustomHeaders({ "x-lab-client": "x".repeat(510), "x-lab-count": 5 })).toEqual({
      "x-lab-client": "x".repeat(500),
    });
  });

  it("passes the approved lab routing header into the OpenCode config", () => {
    const headers = parseCustomHeaders({ "x-lab-route": "sandbox" });
    expect(
      buildOpenCodeConfig({ baseUrl: "https://lab.example.test", model: "coder", headers }).headers,
    ).toEqual({ "x-lab-route": "sandbox" });
  });
});

describe("Provider and UI compatibility with Chrome 90", () => {
  it("continues targeting Chrome 90 in the production bundle", () => {
    expect(source("esbuild.config.mjs")).toMatch(/target:\s*\["chrome90"\]/);
  });

  it("enforces a strict 3,100,000-byte main bundle ceiling", () => {
    const config = source("esbuild.config.mjs");
    expect(config).toContain("const mainLimit = 3_100_000;");
    expect(config).toMatch(/if \(output\.bytes >= mainLimit\) \{\s*throw new Error/);
  });

  it("keeps Array.at calls out of WebView UI source files", () => {
    const ui = "src/ui";
    const files = readdirSync(ui, { recursive: true, encoding: "utf8" }).filter((file) =>
      /\.tsx?$/.test(file),
    );
    expect(files.length).toBeGreaterThan(0);
    const incompatible = files.filter((file) => /\.at\s*\(\s*-1\s*\)/.test(source(join(ui, file))));
    expect(incompatible).toEqual([]);
  });

  it("registers Agent Pungoe as the sidebar label and tab fallback", () => {
    expect(source("src/ui/sidebar/SidebarApp.tsx")).toContain("<b>Agent Pungoe</b>");
    expect(source("src/main.ts")).toContain('chat?.title || "Agent Pungoe"');
  });

  it("exposes a custom provider alongside the built-in provider list", () => {
    const endpoint = finalizeCustomEndpoint(
      { name: "Lab Runner", baseUrl: "http://127.0.0.1:8080" },
      [],
    );
    expect(providerDescriptors([endpoint]).map((provider) => provider.id)).toEqual(
      expect.arrayContaining(["openai", "lab-runner"]),
    );
  });

  it("creates a text-only provider model when vision is disabled", () => {
    const endpoint = finalizeCustomEndpoint(
      { name: "Lab", baseUrl: "http://127.0.0.1:8080", vision: false },
      [],
    );
    expect(customEndpointModel(endpoint, "lab-coder")).toMatchObject({
      api: "openai-completions",
      input: ["text"],
    });
  });

  it("recognizes OpenCode free models and excludes paid models", () => {
    expect(freeZenModels(["lab-coder-free", "lab-pro"])).toEqual(["lab-coder-free"]);
    expect(zenEndpoint(["lab-coder-free"], "lab-session").id).toBe("opencode-zen");
  });

  it("deduplicates provider catalog entries in discovery order", () => {
    expect(parseOpenAIModelIds({ data: [{ id: "lab-coder" }, { id: "lab-coder" }] })).toEqual([
      "lab-coder",
    ]);
  });
});
