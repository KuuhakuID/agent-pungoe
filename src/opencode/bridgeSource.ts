import { readPluginTextAsset, type PluginAssetLoader } from "../platform/pluginAssets";

export function loadOpenCodeBridge(loadAsset?: PluginAssetLoader) {
  return readPluginTextAsset("opencode-bridge.mjs", loadAsset);
}
export const OPENCODE_BRIDGE_REL = ".pungoe/opencode/opencode-bridge.mjs";
export const OPENCODE_BRIDGE_START_REL = ".pungoe/opencode/start-bridge.mjs";
export const OPENCODE_BRIDGE_LOG_REL = ".pungoe/opencode/bridge.log";
export const OPENCODE_BRIDGE_START = [
  'import { closeSync, openSync } from "node:fs";',
  'import { spawn } from "node:child_process";',
  `const log = openSync("${OPENCODE_BRIDGE_LOG_REL}", "a");`,
  `const child = spawn(process.execPath, ["${OPENCODE_BRIDGE_REL}"], {`,
  "  cwd: process.cwd(),",
  "  detached: true,",
  '  stdio: ["ignore", log, log],',
  '  env: { ...process.env, OPENCODE_CLIENT: "desktop" },',
  "});",
  'child.once("spawn", () => {',
  "  child.unref();",
  "  closeSync(log);",
  "  process.exit(0);",
  "});",
].join("\n");
export const OPENCODE_BRIDGE_PORT = 8781;
export const OPENCODE_BRIDGE_VERSION = "1.4.0";
export const OPENCODE_BRIDGE_PROVIDER_ID = "opencode-pungoe";
export const OPENCODE_BRIDGE_NAME = "OpenCode Free (Acode)";
export const OPENCODE_BRIDGE_BASE_URL = `http://127.0.0.1:${OPENCODE_BRIDGE_PORT}/v1`;
export const OPENCODE_BRIDGE_HEALTH_URL = `http://127.0.0.1:${OPENCODE_BRIDGE_PORT}/health`;
export const OPENCODE_BRIDGE_DIAGNOSTICS_URL = `http://127.0.0.1:${OPENCODE_BRIDGE_PORT}/v1/diagnostics`;
export const OPENCODE_BRIDGE_RESET_URL = `http://127.0.0.1:${OPENCODE_BRIDGE_PORT}/v1/health/reset`;

export type OpenCodeBridgeHealth = {
  ok: boolean;
  version?: string;
  models: string[];
  error?: string;
  /** Set when the health probe itself was rejected for a bad/missing bridge token. */
  authFailed?: boolean;
  cooldownCount?: number;
  nextResetMs?: number;
  healthyCount?: number;
  slowCount?: number;
  egressGeneration?: number;
  egressHash?: string | null;
  lastWorkingModel?: string | null;
  errorCounts?: Record<string, number>;
  autoRecoveries?: {
    networkResets?: number;
    transientRotations?: number;
    contextTrims?: number;
    serviceRestarts?: number;
  };
  rankedModels?: Array<{
    id: string;
    status?: string;
    ewmaMs?: number;
    ok?: number;
    fail?: number;
    until?: number;
  }>;
  lastError?: {
    kind?: string;
    status?: number | null;
    message?: string;
    at?: number;
  } | null;
};

export function parseOpenCodeBridgeModels(raw: string): string[] {
  const data = parseOpenCodeBridgeResponse(raw)?.data;
  return Array.isArray(data)
    ? data
        .map((item) => item?.id)
        .filter((id): id is string => typeof id === "string" && id.length > 0)
    : [];
}

export function parseOpenCodeBridgeResponse(raw: string):
  | {
      ok?: boolean;
      version?: string;
      models?: number;
      cooldownCount?: number;
      nextResetMs?: number;
      healthyCount?: number;
      slowCount?: number;
      egressGeneration?: number;
      egressHash?: string | null;
      lastWorkingModel?: string | null;
      errorCounts?: Record<string, number>;
      autoRecoveries?: OpenCodeBridgeHealth["autoRecoveries"];
      rankedModels?: Array<{
        id: string;
        status?: string;
        ewmaMs?: number;
        ok?: number;
        fail?: number;
        until?: number;
      }>;
      lastError?: {
        kind?: string;
        status?: number | null;
        message?: string;
        at?: number;
      } | null;
      data?: Array<{ id?: string }>;
    }
  | undefined {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end < start) return undefined;
  try {
    return JSON.parse(raw.slice(start, end + 1));
  } catch {
    return undefined;
  }
}
