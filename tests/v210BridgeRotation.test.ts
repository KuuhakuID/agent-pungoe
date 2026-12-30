import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { OPENCODE_BRIDGE_VERSION } from "../src/opencode/bridgeSource";

const BRIDGE_PATH = "src/bundled/bootstrap/opencode-bridge.mjs";

describe("v2.1.0 OpenCode Bridge v1.2.0 auto-rotation", () => {
  it("keeps OPENCODE_BRIDGE_VERSION in sync with opencode-bridge.mjs", () => {
    const source = readFileSync(BRIDGE_PATH, "utf8");
    expect(OPENCODE_BRIDGE_VERSION).toBe("1.3.0");
    expect(source).toContain('BRIDGE_VERSION = "1.3.0"');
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
});
