import { shellQuote } from "./scopedStorageBridge";

export const PREVIEW_SERVERS = ["vite", "http-server", "flask", "next"] as const;
export type PreviewServerKind = (typeof PREVIEW_SERVERS)[number];

export const PREVIEW_PORT_MIN = 1024;
export const PREVIEW_PORT_MAX = 65535;

export type PreviewServerInput = {
  kind: PreviewServerKind;
  port: number;
  host?: string;
  cwd?: string;
  root?: string;
  entry?: string;
  path?: string;
  pidFile?: string;
  logFile?: string;
};

export type PreviewServerPlan = {
  readonly kind: PreviewServerKind;
  readonly host: string;
  readonly port: number;
  readonly previewUrl: string;
  readonly command: string;
  readonly serverCommand: string;
  readonly checkCommand: string;
  readonly pidFile: string;
  readonly logFile: string;
  readonly startCommand: string;
  readonly stopCommand: string;
};

const HOSTNAME =
  /^(?=.{1,253}$)(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
const IPV4 = /^(?:\d{1,3}\.){3}\d{1,3}$/;
const IPV6 = /^[0-9A-Fa-f]{0,4}(?::[0-9A-Fa-f]{0,4}){2,7}$/;
const FLASK_ENTRY =
  /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*(?::[A-Za-z_][A-Za-z0-9_]*)?$/;
const PREVIEW_PATH = /^\/[A-Za-z0-9._~/?=&%+-]*$/;

export function validatePreviewPort(port: number): number {
  if (!Number.isInteger(port) || port < PREVIEW_PORT_MIN || port > PREVIEW_PORT_MAX)
    throw new Error("Preview port must be a whole number from 1024 to 65535.");
  return port;
}

export function validatePreviewHost(host: string): string {
  if (typeof host !== "string")
    throw new Error("Use a valid IPv4, IPv6 or hostname for the preview host.");
  const value = host.trim();
  if (!value) throw new Error("Use a valid IPv4, IPv6 or hostname for the preview host.");
  if (value.includes(":")) {
    if (!IPV6.test(value) || value.includes(":::") || (value.match(/::/g) ?? []).length > 1)
      throw new Error("Use a valid IPv4, IPv6 or hostname for the preview host.");
    return value;
  }
  if (!HOSTNAME.test(value))
    throw new Error("Use a valid IPv4, IPv6 or hostname for the preview host.");
  if (IPV4.test(value) && value.split(".").some((octet) => Number(octet) > 255))
    throw new Error("Use a valid IPv4, IPv6 or hostname for the preview host.");
  return value;
}

function assertLocalPath(value: string | undefined, label: string): string {
  if (typeof value !== "string" || !value || value.startsWith("-") || value.includes("\0"))
    throw new Error(`${label} must be a non-empty path without NUL bytes.`);
  return value;
}

function validatePreviewPath(path: string): string {
  if (typeof path !== "string" || !PREVIEW_PATH.test(path) || path.includes(".."))
    throw new Error("Preview path must start with / and contain only URL-safe characters.");
  return path;
}

function urlHost(host: string): string {
  if (host === "0.0.0.0") return "127.0.0.1";
  if (host === "::") return "[::1]";
  return host.includes(":") ? `[${host}]` : host;
}

export function buildPreviewUrl(host: string, port: number, path = "/"): string {
  const safeHost = validatePreviewHost(host);
  const safePort = validatePreviewPort(port);
  const safePath = validatePreviewPath(path);
  return `http://${urlHost(safeHost)}:${safePort}${safePath}`;
}

function assertKind(kind: PreviewServerKind): PreviewServerKind {
  if (!PREVIEW_SERVERS.includes(kind)) throw new Error("Unsupported preview server kind.");
  return kind;
}

function buildServerCommand(
  kind: PreviewServerKind,
  host: string,
  port: number,
  input: PreviewServerInput,
): string {
  switch (kind) {
    case "vite":
      return `npx vite --host ${host} --port ${port} --strictPort`;
    case "http-server": {
      const root = assertLocalPath(input.root ?? ".", "Serve root");
      return `npx http-server ${shellQuote(root)} -a ${host} -p ${port} -c-1`;
    }
    case "flask": {
      const entry = input.entry ?? "app:app";
      if (!FLASK_ENTRY.test(entry)) throw new Error("Invalid Flask application entry point.");
      return `python3 -m flask --app ${entry} run --host ${host} --port ${port}`;
    }
    case "next":
      return `npx next dev -H ${host} -p ${port}`;
  }
}

function parentDirectory(path: string): string {
  const index = path.lastIndexOf("/");
  if (index < 0) return ".";
  return index === 0 ? "/" : path.slice(0, index);
}

export function buildPortConflictCheckCommand(port: number): string {
  const safePort = validatePreviewPort(port);
  return `port=${safePort}
in_use=0
checked=0
if command -v ss >/dev/null 2>&1; then
  checked=1
  ss -ltn 2>/dev/null | grep -Eq "[:.]$port[[:space:]]" && in_use=1
fi
if command -v netstat >/dev/null 2>&1; then
  checked=1
  netstat -ltn 2>/dev/null | grep -Eq "[:.]$port[[:space:]]" && in_use=1
fi
if command -v lsof >/dev/null 2>&1; then
  checked=1
  lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1 && in_use=1
fi
if [ "$in_use" = 1 ]; then
  printf '%s\\n' 'in-use'
  exit 0
fi
if [ "$checked" = 0 ]; then
  printf '%s\\n' 'Port check unavailable: install ss, netstat or lsof.' >&2
  exit 2
fi
printf '%s\\n' 'free'
exit 1`;
}

export function buildPreviewStopCommand(pidFile: string): string {
  const safeFile = assertLocalPath(pidFile, "Preview PID file");
  const file = shellQuote(safeFile);
  return `set -eu
pid_file=${file}
if [ ! -f "$pid_file" ]; then
  printf '%s\\n' 'No preview server PID file found.'
  exit 0
fi
pid=$(cat "$pid_file")
case "$pid" in
  ''|*[!0-9]*)
    printf '%s\\n' 'Invalid preview server PID file.' >&2
    exit 1
    ;;
esac
if [ "$pid" -gt 1 ] 2>/dev/null && kill -0 "$pid" 2>/dev/null; then
  kill "$pid" 2>/dev/null || true
  i=0
  while [ "$i" -lt 5 ] && kill -0 "$pid" 2>/dev/null; do
    sleep 1
    i=$((i + 1))
  done
  if kill -0 "$pid" 2>/dev/null; then
    kill -9 "$pid" 2>/dev/null || true
  fi
  rm -f "$pid_file"
  printf 'Stopped preview server pid=%s\\n' "$pid"
else
  rm -f "$pid_file"
  printf '%s\\n' 'Preview server was not running; removed stale PID file.'
fi`;
}

export function buildPreviewStatusCommand(pidFile: string): string {
  const safeFile = assertLocalPath(pidFile, "Preview PID file");
  const file = shellQuote(safeFile);
  return `if [ -f ${file} ]; then
  pid=$(cat ${file})
  case "$pid" in
    ''|*[!0-9]*)
      printf '%s\\n' 'invalid-pid'
      exit 2
      ;;
  esac
  if [ "$pid" -gt 1 ] 2>/dev/null && kill -0 "$pid" 2>/dev/null; then
    printf 'running pid=%s\\n' "$pid"
  else
    printf 'stale pid=%s\\n' "$pid"
  fi
else
  printf '%s\\n' 'stopped'
fi`;
}

export function parsePreviewPid(text: string): number | undefined {
  if (typeof text !== "string") return undefined;
  const value = text.trim();
  if (!/^[1-9]\d{0,9}$/.test(value)) return undefined;
  const pid = Number(value);
  return Number.isSafeInteger(pid) && pid > 1 ? pid : undefined;
}

export function buildPreviewPlan(input: PreviewServerInput): PreviewServerPlan {
  const kind = assertKind(input.kind);
  const port = validatePreviewPort(input.port);
  const host = validatePreviewHost(input.host ?? "127.0.0.1");
  const path = validatePreviewPath(input.path ?? "/");
  const cwd =
    input.cwd === undefined ? undefined : assertLocalPath(input.cwd, "Preview working dir");
  const previewUrl = buildPreviewUrl(host, port, path);
  const serverCommand = buildServerCommand(kind, host, port, input);
  const command =
    cwd === undefined ? serverCommand : `cd -- ${shellQuote(cwd)} && ${serverCommand}`;
  const defaultBase = `/tmp/pungoe-preview-${kind}-${port}`;
  const pidFile = assertLocalPath(input.pidFile ?? `${defaultBase}.pid`, "Preview PID file");
  const logFile = assertLocalPath(input.logFile ?? `${defaultBase}.log`, "Preview log file");
  const pidDir = shellQuote(parentDirectory(pidFile));
  const logDir = shellQuote(parentDirectory(logFile));
  const cdLine = cwd === undefined ? "" : `cd -- ${shellQuote(cwd)}\n`;
  const startCommand = `set -eu
mkdir -p ${pidDir} ${logDir}
${cdLine}nohup sh -c ${shellQuote(`exec ${serverCommand}`)} > ${shellQuote(logFile)} 2>&1 < /dev/null &
pid=$!
printf '%s\\n' "$pid" > ${shellQuote(pidFile)}
printf 'preview started pid=%s url=%s\\n' "$pid" ${shellQuote(previewUrl)}`;
  return {
    kind,
    host,
    port,
    previewUrl,
    command,
    serverCommand,
    checkCommand: buildPortConflictCheckCommand(port),
    pidFile,
    logFile,
    startCommand,
    stopCommand: buildPreviewStopCommand(pidFile),
  };
}

export function buildPreviewCommand(input: PreviewServerInput): string {
  return buildPreviewPlan(input).command;
}

export function buildPreviewStartCommand(input: PreviewServerInput): string {
  return buildPreviewPlan(input).startCommand;
}
