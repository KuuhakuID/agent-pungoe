import { readPluginTextAsset, type PluginAssetLoader } from "../platform/pluginAssets";

export function loadOpenCodeBridgeAssets(loadAsset?: PluginAssetLoader) {
  return Promise.all([
    readPluginTextAsset("opencode-bridge.mjs", loadAsset),
    readPluginTextAsset("opencode-seed.json", loadAsset),
  ]);
}
export const OPENCODE_SEED_REL = ".acode/opencode/seed-session.json";
export const OPENCODE_BRIDGE_REL = ".acode/opencode/opencode-bridge.mjs";
export const OPENCODE_BRIDGE_START_REL = ".acode/opencode/start-bridge.mjs";
export const OPENCODE_BRIDGE_START = [
  'import { openSync } from "node:fs";',
  'import { spawn } from "node:child_process";',
  'const log = openSync(".acode/opencode/bridge.log", "a");',
  'const child = spawn(process.execPath, [".acode/opencode/opencode-bridge.mjs"], {',
  "  cwd: process.cwd(),",
  "  detached: true,",
  '  stdio: ["ignore", log, log],',
  '  env: { ...process.env, OPENCODE_CLIENT: "desktop" },',
  "});",
  "child.unref();",
  "console.log(child.pid);",
].join("\n");
export const OPENCODE_BRIDGE_PORT = 8781;
export const OPENCODE_BRIDGE_PROVIDER_ID = "opencode-acode";
export const OPENCODE_BRIDGE_NAME = "OpenCode Free (Acode)";
export const OPENCODE_BRIDGE_BASE_URL = `http://127.0.0.1:${OPENCODE_BRIDGE_PORT}/v1`;
