/**
 * Android Device Agent Bridge: unified device tools on top of the upstream `pungoe_ui`.
 *
 * - `pungoe_ui_sovereign`: same snapshot/click/type/back surface as upstream `pungoe_ui`,
 *   but the approval gate is Sovereign: with God Mode on, risky taps (destructive,
 *   dialogs, typing) execute without prompting (handled in MutationGate); this tool
 *   additionally guarantees the highlight/approval bypass never resurfaces a prompt.
 * - `device_daemon`: manage Alpine PRoot background daemons (start/stop/logs/health)
 *   for Terminal-backed workspaces — used to run the MCP bridge and user services.
 * - `device_webhook`: fire local HTTP webhook triggers (localhost/LAN) for automation.
 *   Routing goes through the Alpine relay when WebView blocks the target.
 * - `device_adb` (OPTIONAL/EXPERIMENTAL, isolated): Wireless ADB via Alpine
 *   `android-tools`. Ports change on every reconnect/reboot on Android 11+, so this
 *   module is fully isolated: its absence or failure never affects plugin startup.
 *
 * In non-Terminal folders (SAF/FTP/SFTP) shell-backed actions degrade gracefully with
 * an explanatory message instead of errors.
 */
import { num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { ALPINE_MCP_DAEMON_PATH, ensureAlpineMcpDaemon } from "../bundled/FirstBootBootstrapper";
import { evaluateThermalGuard } from "../core/thermalGuard";
import { nativeFetch } from "../platform/nativeHttp";
import { buildSettingCommand, SAFE_SETTINGS_PRESETS } from "./androidSettings";
import { buildDeviceAppCommand, isValidPackageName, rollbackCommandFor } from "./deviceApp";
import {
  parseDumpsysBattery,
  parseDumpsysMeminfo,
  parseDumpsysThermalStatus,
  parseDumpsysTopActivity,
} from "./dumpsysParser";
import { analyzeLogcatCrashes, formatCrashSummary } from "./logcatAnalyzer";
import { shellQuote } from "./scopedStorageBridge";
import { lintShellCommand } from "./shellDialect";
import {
  RISH,
  RISH_ENV,
  RISH_MISSING,
  RISH_PROBE,
  SHELL_UID,
  parseShizukuProbe,
  rishLaunchError,
} from "./shizukuProbe";

export type DeviceBridgeDeps = {
  hasShell: boolean;
  /** Run a command in the Terminal shell, return stdout. "" when unavailable. */
  shellExec?: (command: string, signal?: AbortSignal, timeoutSec?: number) => Promise<string>;
  /** Workspace shell root (guest path) for daemon working dirs. */
  shellRoot?: string;
};

const DAEMON_DIR = "/root/.sovereign/daemons";
const WEBHOOK_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);

function unavailable(action: string): string {
  return (
    `${action} needs a Terminal-backed folder (Acode Terminal / Alpine). ` +
    "This folder is SAF/FTP/SFTP, so the shell tool is unavailable here; file tools still work."
  );
}

export function createDeviceBridgeTools(deps: DeviceBridgeDeps): ToolRegistration[] {
  const daemon = defineTool({
    name: "device_daemon",
    description:
      "Manage Alpine PRoot background daemons (start/stop/logs/health/list) in Terminal folders.",
    parameters: obj({
      action: oneOf(["start", "stop", "logs", "health", "list"]),
      name: opt(str({ description: "Daemon name (for start/stop/logs)" })),
      command: opt(
        str({ description: "Command to run detached (for start), e.g. node server.mjs" }),
      ),
      port: opt(num({ description: "Optional port for health check via curl" })),
    }),
    executionMode: "sequential",
    execute: async (args, _api, context) => {
      if (!deps.hasShell || !deps.shellExec) return textResult(unavailable("device_daemon"));
      const signal = context.abortSignal;
      const run = (cmd: string) => deps.shellExec!(cmd, signal);
      const name = (args.name ?? "").trim().replace(/[^a-zA-Z0-9._-]/g, "-");
      const needName = () => {
        if (!name) throw new Error("device_daemon needs a name.");
      };
      switch (args.action) {
        case "list": {
          const out = await run(
            `mkdir -p ${DAEMON_DIR}; ls -1 ${DAEMON_DIR} 2>/dev/null; ps aux 2>/dev/null | grep -E 'sovereign|mcp-bridge' | grep -v grep | head -20`,
          );
          return textResult(out?.trim() ? `Daemons:\n${out}` : "No sovereign daemons found.");
        }
        case "health": {
          const port = args.port ?? 8780;
          const out = await run(
            `curl -fsS --max-time 5 http://127.0.0.1:${port}/healthz 2>/dev/null || echo unreachable`,
          );
          return textResult(`Health 127.0.0.1:${port}: ${out?.trim() || "(no response)"}`);
        }
        case "start": {
          needName();
          const command = args.command?.trim();
          if (!command) throw new Error("start needs a command.");
          if (command.includes(ALPINE_MCP_DAEMON_PATH)) await ensureAlpineMcpDaemon(run);
          const logFile = `${DAEMON_DIR}/${name}.log`;
          const pidFile = `${DAEMON_DIR}/${name}.pid`;
          const out = await run(
            `mkdir -p ${DAEMON_DIR}; if [ -f ${pidFile} ] && kill -0 $(cat ${pidFile}) 2>/dev/null; then echo already-running; else nohup bash -lc ${shellQuote(command)} > ${logFile} 2>&1 & echo $! > ${pidFile}; echo started; fi`,
          );
          return textResult(`Daemon "${name}": ${out?.trim() || "started"} (logs: ${logFile})`);
        }
        case "stop": {
          needName();
          const pidFile = `${DAEMON_DIR}/${name}.pid`;
          const out = await run(
            `if [ -f ${pidFile} ]; then kill $(cat ${pidFile}) 2>/dev/null && echo stopped || echo not-running; rm -f ${pidFile}; else echo no-pidfile; fi`,
          );
          return textResult(`Daemon "${name}": ${out?.trim() || "stopped"}`);
        }
        case "logs": {
          needName();
          const out = await run(
            `tail -n 80 ${DAEMON_DIR}/${name}.log 2>/dev/null || echo "(no logs yet)"`,
          );
          return textResult(`Logs "${name}":\n${out ?? ""}`);
        }
        default:
          throw new Error("action must be start, stop, logs, health or list.");
      }
    },
  });

  const webhook = defineTool({
    name: "device_webhook",
    description:
      "Fire a local HTTP webhook (localhost/LAN) to trigger automations. Alpine relay fallback included.",
    parameters: obj({
      url: str({ description: "http(s) webhook URL, e.g. http://127.0.0.1:8780/trigger" }),
      method: opt(
        str({ description: "GET (default), POST, PUT, PATCH, DELETE, HEAD, or OPTIONS" }),
      ),
      body: opt(str({ description: "JSON body for POST" })),
    }),
    executionMode: "sequential",
    execute: async (args, _api, context) => {
      const method = (args.method ?? "GET").toUpperCase();
      if (!WEBHOOK_METHODS.has(method)) throw new Error("Unsupported webhook HTTP method.");
      let url: URL;
      try {
        url = new URL(args.url);
      } catch {
        throw new Error("Webhook URL must use http or https.");
      }
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new Error("Webhook URL must use http or https.");
      }
      const signal = context.abortSignal;
      try {
        const response = await nativeFetch(url.href, {
          method,
          headers: args.body ? { "content-type": "application/json" } : undefined,
          body: args.body,
          signal,
        });
        const textBody = (await response.text().catch(() => "")).slice(0, 2_000);
        return textResult(`HTTP ${response.status} from ${args.url}\n${textBody}`);
      } catch (error) {
        // Alpine relay fallback (Terminal folders): curl bypasses WebView CORS/cleartext.
        if (deps.hasShell && deps.shellExec) {
          const quotedUrl = shellQuote(url.href);
          const dataFlag = args.body ? ` -d ${shellQuote(args.body)}` : "";
          const out = await deps.shellExec(
            `curl -q -sS --max-time 15 --proto '=http,https' --proto-redir '=http,https' -X ${shellQuote(method)}${dataFlag} -w '\\nHTTP:%{http_code}' -- ${quotedUrl} 2>&1 | head -c 4000`,
            signal,
          );
          if (out?.trim()) return textResult(`Via Alpine relay:\n${out}`);
        }
        throw new Error(
          `Webhook ${args.url} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  });

  return [daemon, webhook];
}

const LOCAL_ADB = "127.0.0.1:5555";
const ADB_OFFLINE =
  "ADB shell unavailable. After reboot, turn on Wi-Fi, enable Wireless Debugging (pair if needed) " +
  "or Shizuku Start-on-boot, then retry device_adb reconnect. You can also run adb tcpip 5555 over USB.";
const ADB_MISSING = "adb is not installed in Alpine. Install with: apk add android-tools.";
const DUMPSYS_TARGETS = {
  battery: { command: "battery", parse: parseDumpsysBattery },
  meminfo: { command: "meminfo", parse: parseDumpsysMeminfo },
  top_activity: { command: "activity activities", parse: parseDumpsysTopActivity },
};
const TLS_SERIAL = /^[a-zA-Z0-9_.-]+\._adb-tls-connect\._tcp\.?$/;
const MDNS_SERVICES = "adb mdns services 2>/dev/null";
const RECONNECT_ATTEMPTS = 4;

export function computeBackoffMs(attempt: number, initialMs = 250, maxMs = 4_000): number {
  if (!Number.isFinite(initialMs) || initialMs < 0 || !Number.isFinite(maxMs) || maxMs < 0)
    throw new Error("Invalid reconnect backoff bounds.");
  const exponent = Number.isNaN(attempt) ? 0 : Math.max(0, Math.min(52, Math.floor(attempt)));
  return Math.min(maxMs, initialMs * 2 ** exponent);
}

function checkReconnectAbort(signal?: AbortSignal) {
  if (signal?.aborted) throw new DOMException("ADB reconnect aborted", "AbortError");
}

function waitForReconnect(ms: number, signal?: AbortSignal): Promise<void> {
  checkReconnectAbort(signal);
  return new Promise((resolve, reject) => {
    const finish = () => {
      signal?.removeEventListener("abort", abort);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    const abort = () => {
      clearTimeout(timer);
      reject(new DOMException("ADB reconnect aborted", "AbortError"));
    };
    signal?.addEventListener("abort", abort, { once: true });
  });
}
function isIpEndpoint(endpoint: string): boolean {
  const match = /^(\[[\da-fA-F:.]+\]|\d+\.\d+\.\d+\.\d+):(\d{1,5})$/.exec(endpoint);
  if (!match || Number(match[2]) < 1 || Number(match[2]) > 65_535) return false;
  const address = match[1]!;
  if (!address.startsWith("[")) {
    return address
      .split(".")
      .every((octet) => /^(0|[1-9]\d{0,2})$/.test(octet) && Number(octet) <= 255);
  }
  try {
    // The address grammar above excludes hostnames, IPv6 zone IDs and URL syntax.
    return Boolean(new URL(`http://${address}`).hostname);
  } catch {
    return false;
  }
}

const LOOPBACK_HOST = /^(127\.|\[::1\]$)/;
const endpointHost = (endpoint: string) => new URL(`http://${endpoint}`).hostname;

export function parseMdnsTlsEndpoints(output: string): string[] {
  const loopback = new Set<string>();
  const others = new Set<string>();
  for (const line of output.split(/\r?\n/)) {
    const match =
      /^[\t ]*[a-zA-Z0-9][a-zA-Z0-9_.-]*[\t ]+_adb-tls-connect\._tcp\.?[\t ]+(\S+)[\t ]*$/.exec(
        line,
      );
    const endpoint = match?.[1];
    if (!endpoint || !isIpEndpoint(endpoint)) continue;
    (LOOPBACK_HOST.test(endpointHost(endpoint)) ? loopback : others).add(endpoint);
  }
  return [...loopback, ...others];
}

type AdbRun = (command: string, timeoutSec?: number) => Promise<string>;
type AdbTarget = { serial: string; tls?: string };

function adbCommand(serial: string): string {
  return `adb -s ${shellQuote(serial)}`;
}

async function adbDevices(run: AdbRun) {
  const rows = (await run("adb devices", 8)).split(/\r?\n/).map((line) => line.trim().split(/\t+/));
  return {
    online: rows.filter(([, state]) => state === "device").map(([serial]) => serial!),
    unauthorized: rows.filter(([, state]) => state === "unauthorized").map(([serial]) => serial!),
  };
}

function adbOffline(unauthorized?: string): string {
  const prompt = unauthorized
    ? `${unauthorized} unauthorized. Tap "Always allow" and "Allow" on the phone screen. `
    : "";
  return prompt + ADB_OFFLINE;
}

function connectAdb(run: AdbRun, endpoint: string): Promise<string> {
  const target = endpoint === LOCAL_ADB ? LOCAL_ADB : shellQuote(endpoint);
  return run(`adb connect ${target} 2>&1`, 8);
}

async function adbHasShellUid(run: AdbRun, serial: string): Promise<boolean> {
  return SHELL_UID.test(await run(`${adbCommand(serial)} shell id 2>&1`, 8));
}

async function resolveAdbTarget(
  run: AdbRun,
  action: string,
  explicit?: string,
  signal?: AbortSignal,
): Promise<AdbTarget | { error: string }> {
  let failure = "";
  const verify = async (serial?: string, tls?: string): Promise<AdbTarget | undefined> => {
    if (!serial) return;
    if (await adbHasShellUid(run, serial)) return { serial, tls };
    failure = `${serial}: could not verify uid=2000(shell). `;
  };
  if (explicit) return (await verify(explicit)) ?? { error: failure + ADB_OFFLINE };

  const reconnect = action === "reconnect";
  if (reconnect) {
    const exec = run;
    run = async (command, seconds) => {
      try {
        return await exec(command, seconds);
      } catch {
        checkReconnectAbort(signal);
        return "";
      }
    };
  }
  const preferred = ({ online }: Awaited<ReturnType<typeof adbDevices>>) =>
    online.includes(LOCAL_ADB) ? LOCAL_ADB : reconnect ? undefined : online[0];
  let devices = await adbDevices(run);
  let device = await verify(preferred(devices));
  if (device) return device;

  await connectAdb(run, LOCAL_ADB);
  devices = await adbDevices(run);
  device = await verify(preferred(devices));
  if (device) return device;

  const localHosts = new Set<string>();
  const isLocal = (endpoint: string) => {
    if (!reconnect) return true;
    const host = isIpEndpoint(endpoint) ? endpointHost(endpoint) : "";
    return LOOPBACK_HOST.test(host) || localHosts.has(host);
  };
  const attempts = reconnect ? RECONNECT_ATTEMPTS : 1;
  for (let attempt = 0; attempt < attempts; attempt++) {
    checkReconnectAbort(signal);
    if (attempt) {
      await waitForReconnect(computeBackoffMs(attempt - 1), signal);
      devices = await adbDevices(run);
      device = await verify(preferred(devices));
      if (device) return device;
    }
    if (devices.unauthorized.includes(LOCAL_ADB) && (reconnect || action === "auto_connect")) break;
    const endpoints = parseMdnsTlsEndpoints(await run(MDNS_SERVICES, 8));
    if (reconnect) {
      const addresses = await run(
        `timeout 2 hostname -i 2>/dev/null; timeout 2 ip -o addr show 2>/dev/null | awk '$3 ~ /^inet6?$/ {split($4, a, "/"); print a[1]}' || true`,
        5,
      ).catch(() => "");
      checkReconnectAbort(signal);
      localHosts.clear();
      for (const address of addresses.trim().split(/\s+/)) {
        const endpoint = address.includes(":") ? `[${address}]:1` : `${address}:1`;
        const host = isIpEndpoint(endpoint) ? endpointHost(endpoint) : "";
        if (host && !LOOPBACK_HOST.test(host)) localHosts.add(host);
      }
    }
    for (const endpoint of endpoints.filter(isLocal).slice(0, 3)) {
      await connectAdb(run, endpoint);
      devices = await adbDevices(run);
      const local = devices.online.includes(LOCAL_ADB) ? await verify(LOCAL_ADB) : undefined;
      device =
        local ?? (devices.online.includes(endpoint) ? await verify(endpoint, endpoint) : undefined);
      if (device) return device;
    }
    // ADB may auto-connect to a local endpoint between discovery and the next poll.
    if (reconnect) {
      devices = await adbDevices(run);
      const online = devices.online.find((serial) => isLocal(serial));
      device = await verify(online, online !== LOCAL_ADB ? online : undefined);
      if (device) return device;
      if (devices.unauthorized.some(isLocal)) break;
    }
  }

  const tls = devices.online.find((s) => TLS_SERIAL.test(s) && isLocal(s));
  const other = reconnect ? devices.online.find((s) => s !== LOCAL_ADB && isLocal(s)) : undefined;
  device = await verify(tls ?? other, tls);
  if (device) return device;
  const unauthorized = devices.unauthorized.includes(LOCAL_ADB)
    ? LOCAL_ADB
    : devices.unauthorized[0];
  return { error: failure + adbOffline(unauthorized) };
}

async function promoteAdbTarget(run: AdbRun, tls: string): Promise<AdbTarget | { error: string }> {
  await run(`timeout 10 ${adbCommand(tls)} tcpip 5555 2>&1`, 15);
  await run("sleep 2", 5);
  await connectAdb(run, LOCAL_ADB);
  let devices = await adbDevices(run);
  if (devices.online.includes(LOCAL_ADB) && (await adbHasShellUid(run, LOCAL_ADB))) {
    return { serial: LOCAL_ADB };
  }
  if (devices.online.includes(tls) && (await adbHasShellUid(run, tls))) return { serial: tls };
  await connectAdb(run, tls);
  devices = await adbDevices(run);
  if (devices.online.includes(tls) && (await adbHasShellUid(run, tls))) return { serial: tls };
  return {
    error: `TCP port 5555 promotion did not stick and the TLS connection was lost. ${adbOffline(devices.unauthorized[0])}`,
  };
}

async function probeRish(run: AdbRun, signal?: AbortSignal): Promise<{ error?: string }> {
  let output: string;
  try {
    output = (await run(RISH_PROBE, 8)).trim();
  } catch (error) {
    if (signal?.aborted) throw error;
    return { error: "rish probe could not run in this PRoot" };
  }
  return parseShizukuProbe(output);
}

async function adbBattery(run: AdbRun, serial: string): Promise<string> {
  const adb = adbCommand(serial);
  const out = await run(
    `${adb} shell dumpsys battery 2>&1 | grep -E 'level|status|temperature|health' | head -8; ${adb} shell dumpsys thermalservice 2>&1 | grep -m1 -E 'mValue|Temperature' || true`,
    10,
  );
  return `Battery / thermal:\n${out.trim() || "No readings returned."}`;
}

async function runAdbChecked(run: AdbRun, command: string): Promise<string> {
  const raw = await run(`${command} 2>&1; rc=$?; printf '\\n__RC__:%s' "$rc"`, 20);
  const status = /\r?\n__RC__:(\d+)\s*$/.exec(raw);
  if (!status) throw new Error("ADB command exit status unavailable.");
  const output = raw.slice(0, status.index).trim();
  if (status[1] !== "0")
    throw new Error(`ADB command failed (exit ${status[1]}). ${output.slice(0, 500)}`.trim());
  return output;
}

/** Read status and battery from an already online device. */
export async function checkDeviceAdb(run?: AdbRun): Promise<string> {
  if (!run) return unavailable("Device Doctor ADB checks");
  if ((await run("command -v adb >/dev/null 2>&1 && echo yes || echo no", 5)).trim() !== "yes")
    return ADB_MISSING;
  const { online, unauthorized } = await adbDevices(run);
  const serial = online.includes(LOCAL_ADB) ? LOCAL_ADB : online[0];
  if (!serial)
    return unauthorized.length
      ? "ADB is awaiting authorization. Tap Allow on the device and check again."
      : "No ADB device is online. Enable Wireless Debugging and connect ADB, then check again.";
  return `ADB device online.\n${await adbBattery(run, serial)}`;
}

/** Optional Android shell access via Alpine android-tools. */
export function createWirelessAdbTools(deps: DeviceBridgeDeps): ToolRegistration[] {
  const adb = defineTool({
    name: "device_adb",
    description:
      "Non-root Android ADB: auto_connect, reconnect (may enable TCP 5555), shell, pair/connect, tap/swipe, intent, logcat, battery, logcat_analyze, dumpsys_summary.",
    parameters: obj({
      action: oneOf([
        "status",
        "auto_connect",
        "reconnect",
        "shell",
        "pair",
        "connect",
        "tap",
        "swipe",
        "intent",
        "logcat",
        "battery",
        "logcat_analyze",
        "dumpsys_summary",
      ]),
      command: opt(
        str({
          description: "Android shell command for action=shell (uid=2000), e.g. pm list packages",
        }),
      ),
      timeoutSec: opt(
        num({ description: "Timeout in seconds for action=shell (default 20, max 90)" }),
      ),
      ip: opt(str({ description: "Device IP for pair/connect, e.g. 127.0.0.1 or a LAN IP" })),
      port: opt(num({ description: "Wireless debugging port (changes after reconnect/reboot)" })),
      code: opt(str({ description: "6-digit pairing code for pair" })),
      x: opt(num()),
      y: opt(num()),
      x2: opt(num()),
      y2: opt(num()),
      durationMs: opt(num()),
      intentAction: opt(
        str({ description: "Android intent action, e.g. android.intent.action.VIEW" }),
      ),
      intentData: opt(str({ description: "Intent data URI" })),
      lines: opt(num({ description: "Lines of logcat, default 100" })),
      target: opt(oneOf(["battery", "meminfo", "top_activity", "thermal"])),
    }),
    executionMode: "sequential",
    execute: async (args, _api, context) => {
      if (!deps.hasShell || !deps.shellExec) return textResult(unavailable("device_adb"));
      const signal = context.abortSignal;
      const run: AdbRun = (cmd, seconds) => {
        checkReconnectAbort(signal);
        return deps.shellExec!(cmd, signal, seconds);
      };
      const t = args.ip && args.port ? `${args.ip}:${args.port}` : "";
      const status = args.action === "auto_connect" || args.action === "reconnect";
      const canUseRish = status || (args.action === "shell" && !t);
      if (args.action === "shell" && !args.command?.trim())
        throw new Error("shell needs a command.");
      const available =
        (await run("command -v adb >/dev/null 2>&1 && echo yes || echo no")).trim() === "yes";
      if (!available && !canUseRish) return textResult(ADB_MISSING);
      const ri = Math.round;
      switch (args.action) {
        case "status":
          return textResult(`adb devices:\n${(await run("adb devices 2>&1 | head -10")) ?? ""}`);
        case "pair": {
          if (!t || !args.code) throw new Error("pair needs ip, port, code.");
          return textResult(
            (await run(`adb pair ${shellQuote(t)} ${shellQuote(args.code)} 2>&1 | head -5`)) ?? "",
          );
        }
        case "connect": {
          if (!t) throw new Error("connect needs ip and port.");
          return textResult((await run(`adb connect ${shellQuote(t)} 2>&1 | head -5`)) ?? "");
        }
      }
      let device = available
        ? await resolveAdbTarget(run, args.action, status ? undefined : t, signal)
        : { error: `${ADB_MISSING} ${ADB_OFFLINE}` };
      let promotion = "";
      if (args.action === "reconnect" && "serial" in device && device.tls) {
        device = await promoteAdbTarget(run, device.tls);
        if ("serial" in device) {
          promotion =
            device.serial === LOCAL_ADB
              ? " Promoted to TCP port 5555."
              : " TCP port 5555 promotion did not stick.";
        }
      }
      if (status && "serial" in device) {
        const { serial } = device;
        const backend =
          serial === LOCAL_ADB
            ? "adb-local"
            : device.tls || TLS_SERIAL.test(serial) || isIpEndpoint(serial)
              ? "adb-tls"
              : "adb";
        const shizuku = await run(
          `${adbCommand(serial)} shell ps -ef | grep -i shizuku | grep -v grep`,
          8,
        );
        return textResult(
          `${backend} connected to ${serial} as uid=2000(shell). Shizuku: ${/shizuku/i.test(shizuku) ? "running" : "not detected"}.${promotion}`,
        );
      }

      const offline = "error" in device ? device.error : undefined;
      if (offline && !canUseRish) return textResult(`${offline} This action requires ADB.`);
      if (offline) {
        const rish = await probeRish(run, signal);
        if (rish.error) {
          if (status && rish.error === RISH_MISSING) return textResult(offline);
          return textResult(`${offline} ${rish.error}`);
        }
        if (status) return textResult("Shizuku rish fallback connected as uid=2000(shell).");
      }
      const adb = "serial" in device ? adbCommand(device.serial) : "";
      switch (args.action) {
        case "shell": {
          const seconds = Math.max(3, Math.min(90, ri(args.timeoutSec ?? 20)));
          const backend = adb ? `${adb} shell` : `${RISH} -c`;
          let raw: string;
          try {
            raw = await run(
              `${adb ? "" : RISH_ENV}timeout ${seconds} ${backend} ${shellQuote(args.command!)} 2>&1; rc=$?; printf '\\n__RC__:%s' "$rc"`,
              seconds + 5,
            );
          } catch (error) {
            if (!offline || signal?.aborted) throw error;
            return textResult(`${offline} rish could not run in this PRoot.`);
          }
          const match = /\r?\n__RC__:(\d+)\s*$/.exec(raw);
          const output = match ? raw.slice(0, match.index) : raw;
          if (offline && match?.[1] !== "0") {
            const reason = rishLaunchError(output);
            if (reason) return textResult(`${offline} ${reason}`);
          }
          const note = !match
            ? `\n[${adb ? "ADB" : "rish"} exit code unavailable]`
            : match[1] === "0"
              ? ""
              : `\n[exit code ${match[1]}]`;
          const warnings = lintShellCommand(args.command!, "toybox");
          const advisory = warnings.length
            ? `\n[Shell advisory: ${warnings.map(({ message }) => message).join(" ")}]`
            : "";
          const limit = 16_000 - note.length - advisory.length;
          const cut = "\n… truncated …";
          return textResult(
            (output.length > limit ? output.slice(0, limit - cut.length) + cut : output) +
              note +
              advisory,
          );
        }
        case "tap": {
          if (args.x === undefined || args.y === undefined) throw new Error("tap needs x and y.");
          await run(`${adb} shell input tap ${ri(args.x)} ${ri(args.y)}`);
          return textResult("tap sent.");
        }
        case "swipe": {
          if ([args.x, args.y, args.x2, args.y2].some((v) => v === undefined))
            throw new Error("swipe needs x, y, x2, y2.");
          await run(
            `${adb} shell input swipe ${ri(args.x!)} ${ri(args.y!)} ${ri(args.x2!)} ${ri(args.y2!)} ${ri(args.durationMs ?? 300)}`,
          );
          return textResult("swipe sent.");
        }
        case "intent": {
          if (!args.intentAction) throw new Error("intent needs intentAction.");
          const data = args.intentData ? ` -d ${shellQuote(args.intentData)}` : "";
          return textResult(
            (await run(
              `${adb} shell am start -a ${shellQuote(args.intentAction)}${data} 2>&1 | head -5`,
            )) ?? "intent sent.",
          );
        }
        case "logcat": {
          const lines = Math.min(1000, Math.max(10, ri(args.lines ?? 100)));
          return textResult(
            `logcat:\n${((await run(`timeout 8 ${adb} logcat -d -t ${lines} 2>&1 | tail -n ${lines}`)) ?? "").slice(-12_000)}`,
          );
        }
        case "battery": {
          const out = await run(
            `${adb} shell dumpsys battery 2>&1 | grep -E 'level|status|temperature|health' | head -8; ${adb} shell dumpsys thermalservice 2>&1 | grep -m1 -E 'mValue|Temperature' || true`,
          );
          return textResult(`battery/thermal:\n${out ?? ""}`);
        }
        case "logcat_analyze": {
          const raw = await runAdbChecked(run, `${adb} logcat -d -t 400`);
          return textResult(formatCrashSummary(analyzeLogcatCrashes(raw)));
        }
        case "dumpsys_summary": {
          if (!args.target) throw new Error("dumpsys_summary needs a target.");
          if (args.target === "thermal") {
            const battery = parseDumpsysBattery(
              await runAdbChecked(run, `${adb} shell dumpsys battery`),
            );
            const thermalStatus = parseDumpsysThermalStatus(
              await runAdbChecked(run, `${adb} shell dumpsys thermalservice`),
            );
            return textResult(
              JSON.stringify(
                { thermalStatus, ...evaluateThermalGuard(battery, thermalStatus) },
                null,
                2,
              ),
            );
          }
          const { command, parse } = DUMPSYS_TARGETS[args.target];
          const summary = parse(await runAdbChecked(run, `${adb} shell dumpsys ${command}`));
          return textResult(
            summary && Object.keys(summary).length
              ? JSON.stringify(summary, null, 2)
              : `No ${args.target.replace(/_/g, " ")} data found.`,
          );
        }
        default:
          throw new Error("Unknown adb action.");
      }
    },
  });

  return [adb];
}

export function createAndroidManagementTools(deps: DeviceBridgeDeps): ToolRegistration[] {
  async function withDevice(
    toolName: string,
    signal: AbortSignal | undefined,
    execute: (shell: (command: string) => Promise<string>) => Promise<string>,
  ) {
    if (!deps.hasShell || !deps.shellExec) return textResult(unavailable(toolName));
    const exec = deps.shellExec;
    const run: AdbRun = (command, seconds) => {
      if (signal?.aborted) throw signal.reason;
      return exec(command, signal, seconds);
    };
    if ((await run("command -v adb >/dev/null 2>&1 && echo yes || echo no", 5)).trim() !== "yes")
      return textResult(ADB_MISSING);
    const device = await resolveAdbTarget(run, toolName, undefined, signal);
    if ("error" in device) return textResult(device.error);
    const adb = adbCommand(device.serial);
    const shell = (command: string) => runAdbChecked(run, `${adb} shell ${shellQuote(command)}`);
    return textResult(await execute(shell));
  }

  const app = defineTool({
    name: "device_app",
    description:
      "List or inspect Android apps, clear cache, force stop, enable, disable, uninstall for user 0, or restore an existing package. Returns an Android shell rollback command when available.",
    parameters: obj({
      action: oneOf([
        "list",
        "info",
        "permissions",
        "clear_cache",
        "force_stop",
        "enable",
        "disable",
        "uninstall",
        "restore",
      ]),
      packageName: opt(str({ description: "Android package name. Optional filter for list." })),
    }),
    executionMode: "sequential",
    execute: async ({ action, packageName }, _api, context) => {
      if (packageName !== undefined && !isValidPackageName(packageName))
        throw new Error("A valid Android package name is required.");
      const command = buildDeviceAppCommand(action, packageName);
      return withDevice("device_app", context.abortSignal, async (shell) => {
        const readOnly = action === "list" || action === "info" || action === "permissions";
        let rollback: string | undefined;
        if (
          packageName &&
          (action === "enable" ||
            action === "disable" ||
            action === "uninstall" ||
            action === "restore")
        ) {
          const filter = action === "enable" ? " -d" : action === "disable" ? " -e" : "";
          const packages = await shell(`pm list packages --user 0${filter} ${packageName}`);
          const listed = packages.split(/\r?\n/).includes(`package:${packageName}`);
          rollback = rollbackCommandFor({
            packageName,
            action,
            timestamp: Date.now(),
            wasEnabled: action === "enable" ? !listed : action === "disable" ? listed : undefined,
            wasInstalled: listed,
          });
        }
        const output = await shell(command);
        if (!readOnly && /^(?:Error:|Failure\b|Failed\b)/im.test(output))
          throw new Error(output.slice(0, 500));
        const preview =
          output.length > 16_000 ? `${output.slice(0, 16_000)}\n… truncated …` : output;
        const empty = readOnly ? "No package information returned." : "App command completed.";
        return [preview || empty, rollback && `Rollback (Android shell): ${rollback}`]
          .filter(Boolean)
          .join("\n");
      });
    },
  });

  const settings = defineTool({
    name: "android_settings",
    description:
      "List, read, or update allowlisted Android settings. Updates return a restore command.",
    parameters: obj({
      action: oneOf(["list", "get", "set"]),
      preset: opt(oneOf(SAFE_SETTINGS_PRESETS.map(({ id }) => id))),
      value: opt(str({ description: "Allowlisted value for set. Use list to see valid values." })),
    }),
    executionMode: "sequential",
    execute: async ({ action, preset, value }, _api, context) => {
      if (action === "list") {
        return textResult(
          SAFE_SETTINGS_PRESETS.map(
            ({ id, allowedValues, description }) =>
              `${id} (${allowedValues.join(", ")}) · ${description}`,
          ).join("\n"),
        );
      }
      const setting = SAFE_SETTINGS_PRESETS.find(({ id }) => id === preset);
      if (!setting) throw new Error("Choose an Android setting preset.");
      if (action === "set" && value === undefined) throw new Error("set needs a value.");
      return withDevice("android_settings", context.abortSignal, async (shell) => {
        const current = await shell(`settings get ${setting.namespace} ${setting.key}`);
        if (action === "get") return `${setting.id} = ${current}`;
        const { command, restoreCommand } = buildSettingCommand(setting.id, value!, current);
        await shell(command);
        return `${setting.id} = ${value}\nRestore (Android shell): ${restoreCommand}`;
      });
    },
  });

  return [app, settings];
}

function textResult(text: string) {
  return { output: [{ type: "text" as const, text }], details: { operation: "device_bridge" } };
}
