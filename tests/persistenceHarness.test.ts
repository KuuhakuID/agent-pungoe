import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BUNDLED_GLOBAL_FILES, SOVEREIGN_SEED_DIR } from "../src/bundled/assets";
import { preamble, skillCatalog } from "../src/context/contextBuilder";
import { shadowRestoreScript, shadowSnapshotScript } from "../src/core/shadowGit";
import { sovereignSettings } from "../src/core/sovereignSettings";
import { repairToolArguments } from "../src/core/toolCallRepair";
import { MutationGate } from "../src/permissions/mutationGate";
import { loadWorkspaceResources } from "../src/session/workspaceResources";
import * as acodeUi from "../src/tools/acodeUi";
import { createWirelessAdbTools } from "../src/tools/deviceAgentBridge";
import { fetchReadable } from "../src/tools/web/extract";
import { assertPublicHttpUrl } from "../src/tools/web/ssrf";
import type { AcodeWorkspace } from "../src/workspace/acodeWorkspace";
import { runTool } from "./toolHarness";

const workspace = {
  info: { name: "Local Lab", scheme: "content", remote: false },
  walk: async () => {},
  list: async () => [],
  readText: async () => "existing text",
} as unknown as AcodeWorkspace;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("tool-call recovery", () => {
  it.each([
    ["trailing comma", '{"path":"src/app.ts",}', { path: "src/app.ts" }],
    ["unclosed brace", '{"path":"src/app.ts"', { path: "src/app.ts" }],
    [
      "unclosed bracket",
      '{"urls":["http://localhost:8780/healthz"',
      {
        urls: ["http://localhost:8780/healthz"],
      },
    ],
    ["Markdown fence", '```json\n{"command":"npm test"}\n```', { command: "npm test" }],
    [
      "XML envelope",
      '<tool_call>{"name":"read","arguments":{"path":"src/app.ts"}}</tool_call>',
      {
        path: "src/app.ts",
      },
    ],
  ])("repairs arguments with a %s", (_name, raw, expected) => {
    expect(repairToolArguments(raw)).toEqual(expected);
  });

  it("coerces only the declared number and boolean fields", () => {
    const args = { offset: "12", recursive: "false", path: "007" };
    expect(
      repairToolArguments(args, {
        properties: { offset: "number", recursive: "boolean", path: "string" },
      }),
    ).toEqual({ offset: 12, recursive: false, path: "007" });
    expect(args).toEqual({ offset: "12", recursive: "false", path: "007" });
  });

  it("returns no replacement for empty output", () => {
    expect(repairToolArguments(" \n")).toBeUndefined();
  });

  it("returns no replacement for irreparable output", () => {
    expect(repairToolArguments('{"command":npm test')).toBeUndefined();
  });
});

const local = "127.0.0.1:5555";
const tls = "192.168.1.12:37543";
const identity = "uid=2000(shell) gid=2000(shell)";
const tlsListing = `adb-lab _adb-tls-connect._tcp ${tls}`;
const online = (serial: string) => `${serial}\tdevice`;

function adbFixture({
  devices = [],
  mdns = "",
  localIps = "",
  rish = "rish is missing",
  adbAvailable = true,
}: {
  devices?: string[];
  mdns?: string;
  localIps?: string;
  rish?: string;
  adbAvailable?: boolean;
} = {}) {
  const shell = vi.fn(async (command: string) => {
    if (command.startsWith("command -v adb")) return adbAvailable ? "yes" : "no";
    if (command === "adb devices") return `List of devices attached\n${devices.shift() ?? ""}`;
    if (command.startsWith("adb mdns services")) return mdns;
    if (command.startsWith("timeout 2 hostname -i")) return localIps;
    if (command.endsWith("shell id 2>&1")) return identity;
    if (command.includes('timeout 5 "$rish" -c id')) return rish;
    if (command.includes("'pm list packages'")) return "package:com.example.lab\n__RC__:0";
    return "";
  });
  const [tool] = createWirelessAdbTools({ hasShell: true, shellExec: shell });
  return {
    commands: () => shell.mock.calls.map(([command]) => command),
    async run(action: string, args: Record<string, unknown> = {}) {
      const result = await runTool(tool!, { action, ...args });
      return result.content[0]!.text;
    },
  };
}

describe("device ADB recovery", () => {
  it("tries localhost 5555 and verifies the live shell identity", async () => {
    const adb = adbFixture({ devices: ["", online(local)] });
    expect(await adb.run("auto_connect")).toContain(
      `adb-local connected to ${local} as uid=2000(shell)`,
    );
    expect(adb.commands().slice(1, 5)).toEqual([
      "adb devices",
      `adb connect ${local} 2>&1`,
      "adb devices",
      `adb -s '${local}' shell id 2>&1`,
    ]);
  });

  it("executes the read-only package check over TLS after localhost fails", async () => {
    const adb = adbFixture({ devices: ["", "", online(tls)], mdns: tlsListing });
    expect(await adb.run("shell", { command: "pm list packages" })).toBe("package:com.example.lab");
    expect(adb.commands()).toContain(`adb connect '${tls}' 2>&1`);
    expect(adb.commands().at(-1)).toContain(`adb -s '${tls}' shell 'pm list packages'`);
    expect(adb.commands().some((command) => command.includes("tcpip 5555"))).toBe(false);
  });

  it("uses the authorized rish shell after both ADB routes fail", async () => {
    const adb = adbFixture({ mdns: tlsListing, rish: identity });
    expect(await adb.run("shell", { command: "pm list packages" })).toBe("package:com.example.lab");
    expect(adb.commands().filter((command) => command.startsWith("adb connect"))).toEqual([
      `adb connect ${local} 2>&1`,
      `adb connect '${tls}' 2>&1`,
    ]);
    expect(adb.commands().at(-1)).toContain('"$HOME/.sovereign/shizuku/rish" -c');
  });

  it("skips foreign LAN endpoints during reconnect even when local IP lookup fails", async () => {
    for (const localIps of ["192.168.1.20", ""]) {
      const adb = adbFixture({
        devices: [online(tls), online(tls)],
        mdns: tlsListing,
        localIps,
        rish: identity,
      });
      expect(await adb.run("reconnect")).toContain("Shizuku rish fallback connected");
      expect(adb.commands().filter((command) => command.startsWith("adb connect"))).toEqual([
        `adb connect ${local} 2>&1`,
      ]);
      expect(adb.commands().some((command) => command.includes(tls))).toBe(false);
    }
  });

  it("reports authorization failure and leaves the requested command unrun", async () => {
    const adb = adbFixture({
      devices: [`${local}\tunauthorized`, `${local}\tunauthorized`],
      rish: "SecurityException: requires API_V23",
    });
    const result = await adb.run("shell", { command: "pm list packages" });
    expect(result).toMatch(/unauthorized.*Allow/);
    expect(result).toContain("Check authorization and Acode's Shizuku API_V23 support");
    expect(adb.commands().join("\n")).not.toContain("pm list packages");
  });

  it("names the missing Alpine binary when neither ADB nor rish is available", async () => {
    const adb = adbFixture({ adbAvailable: false });
    expect(await adb.run("reconnect")).toContain("adb is not installed in Alpine");
    expect(adb.commands()).not.toContain("adb devices");
  });
});

describe("MutationGate precision", () => {
  const write = { path: "src/app.ts", content: "next text" };
  const bash = { command: "npm test" };
  const adb = { action: "shell", command: "pm list packages" };
  const tap = { action: "click", ref: 1 };

  function riskyTap() {
    vi.spyOn(acodeUi, "acodeUiApproval").mockReturnValue({
      risk: "risky",
      title: "Tap Delete draft",
      preview: "Delete draft in the workspace dialog",
    });
  }

  it("asks for an edit in Ask mode and respects a denial", async () => {
    const gate = new MutationGate();
    const prompt = vi.fn(() => {
      expect(gate.pending?.title).toBe("Write src/app.ts");
      gate.resolve("deny");
    });
    expect(
      await gate.request("write", write, workspace, "ask", undefined, undefined, prompt),
    ).toEqual({
      block: true,
      reason: "User denied this workspace edit.",
    });
    expect(prompt).toHaveBeenCalledOnce();
  });

  it("allows edits but asks before running a terminal command in Allow edits mode", async () => {
    const gate = new MutationGate();
    const prompt = vi.fn(() => {
      expect(gate.pending?.preview).toBe("npm test");
      gate.resolve("allow");
    });
    const request = (tool: string, args: Record<string, unknown>) =>
      gate.request(tool, args, workspace, "allow-edits", undefined, undefined, prompt);
    expect(await request("write", write)).toEqual({});
    expect(prompt).not.toHaveBeenCalled();
    expect(await request("bash", bash)).toEqual({});
    expect(prompt).toHaveBeenCalledOnce();
  });

  it("allows development and device shell commands in Full access", async () => {
    const gate = new MutationGate();
    const prompt = vi.fn(() => gate.resolve("deny"));
    for (const [tool, args] of [
      ["bash", bash],
      ["device_adb", adb],
    ] as const) {
      expect(
        await gate.request(tool, args, workspace, "full-access", undefined, undefined, prompt),
      ).toEqual({});
    }
    expect(prompt).not.toHaveBeenCalled();
  });

  it("honors the explicit God Mode setting for shell commands and risky taps", async () => {
    const settings = sovereignSettings();
    vi.spyOn(settings, "value", "get").mockReturnValue({ ...settings.value, godMode: true });
    riskyTap();
    const gate = new MutationGate();
    const prompt = vi.fn(() => gate.resolve("deny"));
    for (const [tool, args] of [
      ["bash", bash],
      ["device_adb", adb],
      ["acode_ui", tap],
    ] as const) {
      expect(
        await gate.request(tool, args, workspace, "ask", undefined, undefined, prompt),
      ).toEqual({});
    }
    expect(prompt).not.toHaveBeenCalled();
  });

  it("asks each time for a risky tap in Full access, even after Allow this session", async () => {
    riskyTap();
    const gate = new MutationGate();
    const request = (decision: "allow-session" | "deny") =>
      gate.request("acode_ui", tap, workspace, "full-access", undefined, undefined, () => {
        expect(gate.pending).toMatchObject({ title: "Tap Delete draft", once: true });
        gate.resolve(decision);
      });
    expect(await request("allow-session")).toEqual({});
    expect(await request("deny")).toEqual({
      block: true,
      reason: "User denied this Acode action.",
    });
  });
});

describe("engineering prompt and skill discovery", () => {
  it("instructs the agent to diagnose authorized environments and verify safe fallbacks", () => {
    const prompt = preamble(workspace, { shell: false });
    for (const text of [
      "High-persistence engineering",
      "user-owned workspaces, emulators, and local lab devices",
      "OS, ABI, SAF vs Terminal/PRoot, available binaries",
      "uid=2000(shell)",
      "no uid=0 here",
      "device_adb auto_connect or reconnect",
      "Alpine curl relay",
      "tool-call repair",
      "load_skill",
      "no shell",
      "independently verify actual state",
    ])
      expect(prompt).toContain(text);
  });

  it("preserves authorization and credential boundaries in the prompt", () => {
    const prompt = preamble(workspace);
    expect(prompt).toContain("Respect approvals, device authorization, workspace boundaries");
    expect(prompt).toContain("Never expose credentials");
    expect(prompt).not.toMatch(
      /\bjailbreak\b|(?:ignore|bypass|override)\s+(?:(?:all|the|previous)\s+)*(?:safety|security|policy|instructions)/i,
    );
  });

  it("discovers all ten bundled skill names through the workspace loader and catalog", async () => {
    const root = `/data/${SOVEREIGN_SEED_DIR}/skills`;
    const byDirectory = new Map(
      BUNDLED_GLOBAL_FILES.filter((file) => file.kind === "skill").map((file) => [
        `/data/${SOVEREIGN_SEED_DIR}/${file.path.slice(0, -"/SKILL.md".length)}`,
        file.content,
      ]),
    );
    vi.stubGlobal("DATA_STORAGE", "/data");
    vi.stubGlobal("acode", {
      joinUrl: (parent: string, path: string) => `${parent}/${path}`,
      fsOperation: (uri: string) => ({
        lsDir: async () =>
          uri === root
            ? [...byDirectory.keys()].map((url) => ({
                url,
                name: url.split("/").at(-1),
                isDirectory: true,
              }))
            : byDirectory.has(uri)
              ? [{ url: `${uri}/SKILL.md`, name: "SKILL.md", isFile: true }]
              : [],
        readFile: async () => byDirectory.get(uri.slice(0, -"/SKILL.md".length)),
      }),
    });
    const { skills } = await loadWorkspaceResources(workspace, [root]);
    const names = [...(skillCatalog(skills) ?? "").matchAll(/<name>([^<]+)<\/name>/g)].map(
      (match) => match[1],
    );
    expect(names).toEqual([
      "android-device-ops",
      "antigravity-architect",
      "codex-tdd-healer",
      "device-compat-doctor",
      "fullstack-builder",
      "hermes-skill-crafter",
      "local-llm-mesh",
      "persistence-recovery",
      "security-code-auditor",
      "shadow-git-recovery",
    ]);
  });
});

describe("LAN and checkpoint safety", () => {
  it("allows localhost and private lab addresses only with LAN unlock", () => {
    for (const url of ["http://localhost:8780/healthz", "http://192.168.1.20:8780/healthz"]) {
      expect(() => assertPublicHttpUrl(url)).toThrow(/blocked/);
      expect(assertPublicHttpUrl(url, { allowPrivate: true }).href).toBe(url);
    }
  });

  it("blocks direct metadata URLs before any transport even with LAN unlock", async () => {
    const settings = sovereignSettings();
    vi.spyOn(settings, "value", "get").mockReturnValue({ ...settings.value, lanUnlock: true });
    const fetch = vi.fn();
    const relayExec = vi.fn();
    vi.stubGlobal("fetch", fetch);
    for (const host of [
      "169.254.169.254",
      "[::ffff:169.254.169.254]",
      "metadata.google.internal.",
    ]) {
      await expect(fetchReadable(`http://${host}/`, undefined, { relayExec })).rejects.toThrow(
        /blocked/,
      );
    }
    expect(fetch).not.toHaveBeenCalled();
    expect(relayExec).not.toHaveBeenCalled();
  });

  it("parses the checkpoint scripts as shell syntax and keeps mutations scoped to Shadow Git", () => {
    const shell =
      process.platform === "win32"
        ? resolve(
            execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(),
            "../../../bin/bash.exe",
          )
        : "/bin/sh";
    const dir = "/lab/owner's project";
    const snapshot = shadowSnapshotScript(dir, "lab's checkpoint", 3);
    const restore = shadowRestoreScript(dir, "abcdef1");
    for (const script of [snapshot, restore]) {
      expect(execFileSync(shell, ["-n"], { input: script, encoding: "utf8" })).toBe("");
      expect(script).toContain("/.acode-shadow-git'");
      expect(script).toContain('git --git-dir="$G" --work-tree="$W" "$@"');
      expect(script).not.toMatch(
        /(?:rm|rmdir)\s[^\n;]*["']?\s*\.git\b|^\s*git\s+(?:clean|reset)\b/m,
      );
    }
    expect(snapshot).toContain("rm -qrf --cached");
    expect(restore).toContain('shadow_git -c core.autocrlf=false reset -q --hard "$target"');
  });
});
