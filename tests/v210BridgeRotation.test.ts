import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { OPENCODE_BRIDGE_VERSION } from "../src/opencode/bridgeSource";

const BRIDGE_PATH = "src/bundled/bootstrap/opencode-bridge.mjs";

describe("OpenCode Bridge v1.5.0 auto-rotation", () => {
  it("keeps OPENCODE_BRIDGE_VERSION in sync with opencode-bridge.mjs", () => {
    const source = readFileSync(BRIDGE_PATH, "utf8");
    expect(OPENCODE_BRIDGE_VERSION).toBe("1.5.0");
    expect(source).toContain('BRIDGE_VERSION = "1.5.0"');
  });

  it("ships valid JavaScript syntax with rotation, opt-out, and cooldown headers", () => {
    execFileSync(process.execPath, ["--check", BRIDGE_PATH]);
    const source = readFileSync(BRIDGE_PATH, "utf8");
    expect(source).toContain("x-opencode-no-rotate");
    expect(source).toContain("x-agent-pungoe-rotated-from");
    expect(source).toContain("x-agent-pungoe-model");
    expect(source).toContain("lastWorkingModel");
    expect(source).toContain("cooldownCount");
    expect(source).toContain("nextResetMs");
  });

  it("stops only bare Node bridge commands from this workspace", async () => {
    const root = process.cwd();
    const legacy = ".old_runtime-2/opencode/opencode-bridge.mjs";
    const commands = [
      ["node", "current.mjs"],
      ["/usr/bin/nodejs", legacy],
      ["node", ".pungoe/opencode/opencode-bridge.mjs"],
      ["node", legacy], // different cwd
      ["node", "../" + legacy],
      ["node", "/other/" + legacy],
      ["node", ".old/../" + legacy],
      ["node", legacy, "--flag"],
      ["node", legacy, "", "--flag"],
      ["node", legacy, ""],
      ["other", legacy],
      ["node", ".old/opencode/unrelated.mjs"],
    ];
    const kill = vi.fn();
    const pids = commands.map((_, i) => String(100000 + i));
    const files = new Map<string, string>();
    commands.forEach((argv, index) => {
      const proc = "/proc/" + pids[index];
      files.set(proc + "/cwd", index === 3 ? join(root, "other") : root);
      files.set(proc + "/comm", "node\n");
      files.set(proc + "/cmdline", argv.join("\0") + "\0");
    });
    vi.doMock("node:fs/promises", () => ({
      realpath: async (file: string) => (file === root ? root : files.get(file)),
      readdir: async () => pids,
      readFile: async (file: string) => files.get(file),
    }));
    vi.stubGlobal("process", {
      ...process,
      cwd: () => root,
      env: {},
      pid: 1,
      argv: ["node", join(root, "current.mjs"), "--stop"],
      kill: (pid: number, signal: string) => {
        kill(pid, signal);
        files.delete("/proc/" + pid + "/cwd");
      },
    });
    try {
      await import("../src/bundled/bootstrap/opencode-bridge.mjs");
      expect(kill.mock.calls).toEqual([
        [100000, "SIGTERM"],
        [100001, "SIGTERM"],
        [100002, "SIGTERM"],
      ]);
    } finally {
      vi.unstubAllGlobals();
      vi.doUnmock("node:fs/promises");
      vi.resetModules();
    }
  });
});
