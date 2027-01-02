import {
  OPENCODE_BRIDGE_PORT,
  OPENCODE_BRIDGE_VERSION,
  type OpenCodeBridgeHealth,
} from "./bridgeSource";

export type BridgeReadinessCode =
  | "ready"
  | "no_shell"
  | "no_node"
  | "no_cli"
  | "port_busy"
  | "auth_mismatch"
  | "version_mismatch"
  | "no_models"
  | "unreachable";

export type BridgeReadiness = {
  ok: boolean;
  code: BridgeReadinessCode;
  detail?: string;
  version?: string;
  expectedVersion?: string;
  models?: string[];
  checkedAt: number;
};

export type BridgePreflightOptions = {
  hasShell: boolean;
  probeHealth?: () => Promise<OpenCodeBridgeHealth>;
  runShell?: (command: string, timeoutSec?: number) => Promise<string>;
  expectedVersion?: string;
  nowMs?: number;
};

/**
 * Read-only shell checks. The preflight only runs `command -v`, listener
 * listings, and a single loopback `net.connect`. It never installs, stops,
 * starts, or rebinds anything, and needs no root access.
 */
export const BRIDGE_NODE_PROBE_COMMAND = "command -v node";
export const BRIDGE_CLI_PROBE_COMMAND =
  'for bin in "$OPENCODE_BIN" opencode "$HOME/.opencode/bin/opencode" /usr/local/bin/opencode /usr/bin/opencode; do ' +
  'file=$(command -v "$bin" 2>/dev/null) && [ -f "$file" ] && [ -x "$file" ] && { echo OPENCODE_OK; break; }; done';
export const BRIDGE_SS_LISTENER_COMMAND = "ss -ltn 2>/dev/null";
export const BRIDGE_NETSTAT_LISTENER_COMMAND = "netstat -ltn 2>/dev/null";

const PORT = OPENCODE_BRIDGE_PORT;
const STEP_TIMEOUT_SEC = 20;
const LISTENER_TIMEOUT_SEC = 5;
const SHELL_FAILURE_PATTERN =
  /\b(?:opencode shell command failed|command failed|not found|no such file|not recognized|not installed|no_node|permission denied)\b/i;
const AUTH_FAILURE_PATTERN =
  /(?:^|\D)(?:401|403)(?:\D|$)|unauthori[sz]ed|forbidden|invalid[\s_-]*(?:bridge[\s_-]*)?(?:token|bearer|credential)|bad[\s_-]*(?:token|bearer)|missing[\s_-]*(?:token|bearer)/i;

const detail = {
  noShell: "OpenCode Bridge requires a Terminal-backed folder.",
  noNode: "Node.js was not found in the shell; OpenCode Bridge needs Node.js on port 8781.",
  noCli: "The OpenCode CLI was not found in the shell.",
  auth: "OpenCode Bridge rejected the bridge token on port 8781.",
  version: "OpenCode Bridge version does not match the expected version.",
  models: "OpenCode Bridge reported no available models.",
  portBusy: "Port 8781 is already in use by another service; it was left untouched.",
  unreachable: "OpenCode Bridge did not respond on port 8781.",
  ready: "OpenCode Bridge is ready on port 8781.",
} as const;

/** Single-quote a value for POSIX shells. */
export function shellQuote(value: string): string {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

/**
 * A shell step counts as found only when it printed something and that output
 * is not a known failure marker. Rejected steps are handled by the caller.
 */
export function shellOutputFound(output: unknown): boolean {
  const text = typeof output === "string" ? output.trim() : "";
  return text.length > 0 && !SHELL_FAILURE_PATTERN.test(text);
}

/**
 * Interpret a listener listing or the node connect probe. Matches only the
 * exact port (so 87810 does not count as 8781) and never returns addresses.
 */
export function parseBridgeListenerOutput(output: unknown, port: number = PORT): boolean {
  const text = typeof output === "string" ? output : "";
  if (!text) return false;
  if (/\bNO_LISTENER\b/.test(text)) return false;
  if (/\bLISTENING\b/.test(text)) return true;
  const escaped = String(port).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?::|\\.)${escaped}(?![0-9])`).test(text);
}

/** Auth failures are reported either by the probe flag or by its error text. */
export function isBridgeAuthFailure(
  health: Pick<OpenCodeBridgeHealth, "error" | "authFailed"> | null | undefined,
): boolean {
  if (!health) return false;
  if (health.authFailed === true) return true;
  return typeof health.error === "string" && AUTH_FAILURE_PATTERN.test(health.error);
}

/**
 * Pure classification for a resolved probe. Returns undefined when the bridge
 * did not report itself healthy (and this was not an auth failure), leaving
 * the caller to distinguish a foreign listener from an absent one.
 */
export function classifyBridgeHealth(
  health: OpenCodeBridgeHealth | null | undefined,
  expectedVersion: string = OPENCODE_BRIDGE_VERSION,
  checkedAt: number = Date.now(),
): BridgeReadiness | undefined {
  if (!health || typeof health !== "object") return undefined;
  const version =
    typeof health.version === "string" && health.version.trim() ? health.version.trim() : undefined;
  const expected =
    typeof expectedVersion === "string" && expectedVersion.trim()
      ? expectedVersion.trim()
      : undefined;
  const models = Array.isArray(health.models)
    ? health.models.filter(
        (model): model is string => typeof model === "string" && model.trim().length > 0,
      )
    : [];
  const base = {
    checkedAt,
    ...(version === undefined ? {} : { version }),
    ...(expected === undefined ? {} : { expectedVersion: expected }),
  };
  if (isBridgeAuthFailure(health)) {
    return { ...base, ok: false, code: "auth_mismatch", detail: detail.auth };
  }
  if (health.ok !== true) return undefined;
  if (expected !== undefined && version !== expected) {
    return { ...base, ok: false, code: "version_mismatch", detail: detail.version };
  }
  if (models.length === 0) {
    return { ...base, ok: false, code: "no_models", models: [], detail: detail.models };
  }
  return { ...base, ok: true, code: "ready", models, detail: detail.ready };
}

/** Build the loopback connect probe without ever opening a listener. */
export function buildBridgeNodeListenerCommand(port: number = PORT): string {
  const safePort = Number.isInteger(port) && port > 0 && port < 65536 ? port : PORT;
  const script =
    `const s=require("net").connect({host:"127.0.0.1",port:${safePort}});` +
    's.setTimeout(1500,()=>{console.log("NO_LISTENER");s.destroy();});' +
    's.on("connect",()=>{console.log("LISTENING");s.destroy();});' +
    's.on("error",()=>{console.log("NO_LISTENER");});';
  return `node -e ${shellQuote(script)}`;
}

async function runShellStep(
  runShell: NonNullable<BridgePreflightOptions["runShell"]>,
  command: string,
  timeoutSec: number,
): Promise<string | undefined> {
  try {
    const output = await runShell(command, timeoutSec);
    return typeof output === "string" ? output : "";
  } catch {
    // A rejected step is treated as missing evidence, never as success.
    return undefined;
  }
}

/**
 * Fail-closed readiness check for the Agent Pungoe OpenCode bridge. Never
 * throws, never installs or kills anything, and never puts probe output, raw
 * addresses, or credentials into `detail`.
 */
export async function preflightBridge(options: BridgePreflightOptions): Promise<BridgeReadiness> {
  const checkedAt =
    options && typeof options.nowMs === "number" && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();
  const requestedExpected =
    typeof options?.expectedVersion === "string" && options.expectedVersion.trim()
      ? options.expectedVersion.trim()
      : undefined;
  const expectedVersion = requestedExpected ?? OPENCODE_BRIDGE_VERSION;
  const base = { checkedAt, expectedVersion };
  if (!options || options.hasShell !== true) {
    return { ...base, ok: false, code: "no_shell", detail: detail.noShell };
  }
  try {
    const runShell = typeof options.runShell === "function" ? options.runShell : undefined;
    let nodePresent = false;
    if (runShell) {
      const node = await runShellStep(runShell, BRIDGE_NODE_PROBE_COMMAND, STEP_TIMEOUT_SEC);
      if (!shellOutputFound(node)) {
        return { ...base, ok: false, code: "no_node", detail: detail.noNode };
      }
      nodePresent = true;
      const cli = await runShellStep(runShell, BRIDGE_CLI_PROBE_COMMAND, STEP_TIMEOUT_SEC);
      if (!shellOutputFound(cli)) {
        return { ...base, ok: false, code: "no_cli", detail: detail.noCli };
      }
    }
    let health: OpenCodeBridgeHealth | undefined;
    if (typeof options.probeHealth === "function") {
      try {
        health = await options.probeHealth();
      } catch (error) {
        const status =
          error && typeof error === "object" && "status" in error ? error.status : undefined;
        const message = error instanceof Error ? error.message : String(error);
        if (status === 401 || status === 403 || isBridgeAuthFailure({ error: message })) {
          return { ...base, ok: false, code: "auth_mismatch", detail: detail.auth };
        }
        health = undefined;
      }
    }
    const classified = classifyBridgeHealth(health, expectedVersion, checkedAt);
    if (classified) return classified;
    // Unhealthy or missing health: only a listener lookup may explain it.
    if (runShell) {
      let listener = false;
      for (const command of [BRIDGE_SS_LISTENER_COMMAND, BRIDGE_NETSTAT_LISTENER_COMMAND]) {
        const output = await runShellStep(runShell, command, LISTENER_TIMEOUT_SEC);
        if (output !== undefined && parseBridgeListenerOutput(output)) {
          listener = true;
          break;
        }
      }
      if (!listener && nodePresent) {
        const output = await runShellStep(
          runShell,
          buildBridgeNodeListenerCommand(),
          LISTENER_TIMEOUT_SEC,
        );
        if (output !== undefined && parseBridgeListenerOutput(output)) listener = true;
      }
      if (listener) {
        return { ...base, ok: false, code: "port_busy", detail: detail.portBusy };
      }
    }
    return { ...base, ok: false, code: "unreachable", detail: detail.unreachable };
  } catch {
    return { ...base, ok: false, code: "unreachable", detail: detail.unreachable };
  }
}
