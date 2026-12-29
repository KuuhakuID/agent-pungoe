/**
 * Android Device Agent Bridge: unified device tools on top of the upstream `acode_ui`.
 *
 * - `acode_ui_sovereign`: same snapshot/click/type/back surface as upstream `acode_ui`,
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
import { nativeFetch } from "../platform/nativeHttp";

export type DeviceBridgeDeps = {
  hasShell: boolean;
  /** Run a command in the Terminal shell, return stdout. "" when unavailable. */
  shellExec?: (command: string, signal?: AbortSignal, timeoutSec?: number) => Promise<string>;
  /** Workspace shell root (guest path) for daemon working dirs. */
  shellRoot?: string;
};

const DAEMON_DIR = "/root/.sovereign/daemons";
const WEBHOOK_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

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
      command: opt(str({ description: "Command to run detached (for start), e.g. node server.mjs" })),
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
          const out = await run(`tail -n 80 ${DAEMON_DIR}/${name}.log 2>/dev/null || echo "(no logs yet)"`);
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
      method: opt(str({ description: "GET (default), POST, PUT, PATCH, DELETE, HEAD, or OPTIONS" })),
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
  "No online ADB device. Port 5555 may be closed after reboot. Run adb tcpip 5555 over USB " +
  "or use Wireless Debugging with pair and connect on the current ports.";
const ADB_UNAUTHORIZED =
  `${LOCAL_ADB} unauthorized. Tap "Selalu izinkan" and "Allow" on the phone screen, then retry.`;

function adbTarget(serial: string) {
  return { target: `-s ${shellQuote(serial)}`, serial };
}

function onlineTarget(devices: string) {
  const rows = devices.split(/\r?\n/).map((line) => line.trim().split("\t"));
  const online = rows.filter(([, state]) => state === "device").map(([serial]) => serial);
  if (online.includes(LOCAL_ADB)) return adbTarget(LOCAL_ADB);
  if (online[0]) return adbTarget(online[0]);
  if (rows.some(([serial, state]) => serial === LOCAL_ADB && state === "unauthorized"))
    return { unauthorized: true };
}

async function resolveAdbTarget(run: (cmd: string) => Promise<string>, ip?: string, port?: number) {
  if (ip && port) return adbTarget(`${ip}:${port}`);
  const current = onlineTarget(await run("adb devices"));
  if (current) return current;
  await run(`adb connect ${LOCAL_ADB} 2>&1`);
  return onlineTarget(await run("adb devices")) ?? { error: ADB_OFFLINE };
}

/** Optional Android shell access via Alpine android-tools. */
export function createWirelessAdbTools(deps: DeviceBridgeDeps): ToolRegistration[] {
  const adb = defineTool({
    name: "device_adb",
    description:
      "Android ADB (Alpine android-tools): auto_connect, shell, pair/connect, tap/swipe, intent, logcat, battery.",
    parameters: obj({
      action: oneOf(["status", "auto_connect", "shell", "pair", "connect", "tap", "swipe", "intent", "logcat", "battery"]),
      command: opt(str({ description: "Android shell command for action=shell (uid=2000), e.g. pm list packages" })),
      timeoutSec: opt(num({ description: "Timeout in seconds for action=shell (default 20, max 90)" })),
      ip: opt(str({ description: "Device IP for pair/connect, e.g. 127.0.0.1 or a LAN IP" })),
      port: opt(num({ description: "Wireless debugging port (changes after reconnect/reboot)" })),
      code: opt(str({ description: "6-digit pairing code for pair" })),
      x: opt(num()),
      y: opt(num()),
      x2: opt(num()),
      y2: opt(num()),
      durationMs: opt(num()),
      intentAction: opt(str({ description: "Android intent action, e.g. android.intent.action.VIEW" })),
      intentData: opt(str({ description: "Intent data URI" })),
      lines: opt(num({ description: "Lines of logcat, default 100" })),
    }),
    executionMode: "sequential",
    execute: async (args, _api, context) => {
      if (!deps.hasShell || !deps.shellExec) return textResult(unavailable("device_adb"));
      const signal = context.abortSignal;
      const available = await deps.shellExec("command -v adb >/dev/null 2>&1 && echo yes || echo no", signal);
      if (available?.trim() !== "yes") {
        return textResult(
          "adb is not installed in Alpine. Install with: apk add android-tools (see setup-sovereign-env.sh). " +
            "This module is optional; everything else works without it.",
        );
      }
      const run = (cmd: string) => deps.shellExec!(cmd, signal);
      const t = args.ip && args.port ? `${args.ip}:${args.port}` : "";
      const ri = Math.round;
      switch (args.action) {
        case "status":
          return textResult(`adb devices:\n${(await run("adb devices 2>&1 | head -10")) ?? ""}`);
        case "pair": {
          if (!t || !args.code) throw new Error("pair needs ip, port, code.");
          return textResult((await run(`adb pair ${shellQuote(t)} ${shellQuote(args.code)} 2>&1 | head -5`)) ?? "");
        }
        case "connect": {
          if (!t) throw new Error("connect needs ip and port.");
          return textResult((await run(`adb connect ${shellQuote(t)} 2>&1 | head -5`)) ?? "");
        }
        case "auto_connect": {
          await run(`adb connect ${LOCAL_ADB} 2>&1`);
          const device = onlineTarget(await run("adb devices"));
          if (!device) return textResult(ADB_OFFLINE);
          if ("unauthorized" in device) return textResult(ADB_UNAUTHORIZED);
          const adb = `adb ${device.target} shell`;
          const identity = await run(`${adb} id 2>&1`);
          if (!/\buid=2000\(shell\)/.test(identity))
            return textResult(`${device.serial}: could not verify uid=2000(shell). ${identity.trim()}`);
          const shizuku = await run(`${adb} ps -ef | grep -i shizuku | grep -v grep`);
          return textResult(
            `ADB connected to ${device.serial} as uid=2000(shell). Shizuku: ${/shizuku/i.test(shizuku) ? "running" : "not detected"}.`,
          );
        }
      }
      if (args.action === "shell" && !args.command?.trim()) throw new Error("shell needs a command.");
      const device = await resolveAdbTarget(run, args.ip, args.port);
      if ("unauthorized" in device) return textResult(ADB_UNAUTHORIZED);
      if ("error" in device) return textResult(device.error);
      const { target } = device;
      switch (args.action) {
        case "shell": {
          const seconds = Math.max(3, Math.min(90, ri(args.timeoutSec ?? 20)));
          const raw = await deps.shellExec(
            `timeout ${seconds} adb ${target} shell ${shellQuote(args.command!)} 2>&1; rc=$?; printf '\\n__RC__:%s' "$rc"`,
            signal,
            seconds + 5,
          );
          const match = /\r?\n__RC__:(\d+)\s*$/.exec(raw);
          const output = match ? raw.slice(0, match.index) : raw;
          const note = !match ? "\n[ADB exit code unavailable]" :
            match[1] === "0" ? "" : `\n[exit code ${match[1]}]`;
          const limit = 16_000 - note.length;
          const cut = "\n… truncated …";
          return textResult((output.length > limit ? output.slice(0, limit - cut.length) + cut : output) + note);
        }
        case "tap": {
          if (args.x === undefined || args.y === undefined) throw new Error("tap needs x and y.");
          await run(`adb ${target} shell input tap ${ri(args.x)} ${ri(args.y)}`);
          return textResult("tap sent.");
        }
        case "swipe": {
          if ([args.x, args.y, args.x2, args.y2].some((v) => v === undefined)) throw new Error("swipe needs x, y, x2, y2.");
          await run(`adb ${target} shell input swipe ${ri(args.x!)} ${ri(args.y!)} ${ri(args.x2!)} ${ri(args.y2!)} ${ri(args.durationMs ?? 300)}`);
          return textResult("swipe sent.");
        }
        case "intent": {
          if (!args.intentAction) throw new Error("intent needs intentAction.");
          const data = args.intentData ? ` -d ${shellQuote(args.intentData)}` : "";
          return textResult((await run(`adb ${target} shell am start -a ${shellQuote(args.intentAction)}${data} 2>&1 | head -5`)) ?? "intent sent.");
        }
        case "logcat": {
          const lines = Math.min(1000, Math.max(10, ri(args.lines ?? 100)));
          return textResult(`logcat:\n${((await run(`timeout 8 adb ${target} logcat -d -t ${lines} 2>&1 | tail -n ${lines}`)) ?? "").slice(-12_000)}`);
        }
        case "battery": {
          const out = await run(
            `adb ${target} shell dumpsys battery 2>&1 | grep -E 'level|status|temperature|health' | head -8; adb ${target} shell dumpsys thermalservice 2>&1 | grep -m1 -E 'mValue|Temperature' || true`,
          );
          return textResult(`battery/thermal:\n${out ?? ""}`);
        }
        default:
          throw new Error("Unknown adb action.");
      }
    },
  });

  return [adb];
}

function textResult(text: string) {
  return { output: [{ type: "text" as const, text }], details: { operation: "device_bridge" } };
}
