import { shellQuote } from "./scopedStorageBridge";

export const ENV_DOCTOR_CHECKS = [
  "path",
  "ca-certificates",
  "crlf-scripts",
  "npm-cache",
  "disk-space",
] as const;
export type EnvCheckId = (typeof ENV_DOCTOR_CHECKS)[number];

export const ENV_DOCTOR_REQUIRED_PATH = Object.freeze([
  "/usr/local/bin",
  "/usr/bin",
  "/bin",
] as const);

export const ENV_DOCTOR_DEFAULTS = Object.freeze({
  projectDir: ".",
  staleCacheDays: 30,
  staleCacheKb: 512 * 1024,
  diskWarnMb: 500,
  diskWarnPercent: 90,
});

export type EnvDoctorOptions = {
  projectDir?: string;
  staleCacheDays?: number;
  staleCacheKb?: number;
  diskWarnMb?: number;
  diskWarnPercent?: number;
};

export type EnvDoctorCommand = {
  readonly id: EnvCheckId;
  readonly title: string;
  readonly command: string;
};

export type EnvDoctorIssue = {
  readonly check: EnvCheckId;
  readonly severity: "warning" | "error";
  readonly message: string;
  readonly fix?: string;
};

export type EnvDoctorReport = {
  readonly healthy: boolean;
  readonly issues: readonly EnvDoctorIssue[];
  readonly path: {
    readonly value: string;
    readonly entries: readonly string[];
    readonly missing: readonly string[];
    readonly duplicates: readonly string[];
  };
  readonly caCertificates: {
    readonly present: boolean;
    readonly count: number;
    readonly toolPresent: boolean | undefined;
  };
  readonly crlfScripts: readonly string[];
  readonly npmCache: {
    readonly present: boolean;
    readonly sizeKb: number;
    readonly staleFiles: number;
    readonly stale: boolean;
  };
  readonly disk: {
    readonly totalKb: number | undefined;
    readonly availableKb: number | undefined;
    readonly usePercent: number | undefined;
    readonly lowSpace: boolean;
  };
};

type NormalizedOptions = {
  projectDir: string;
  staleCacheDays: number;
  staleCacheKb: number;
  diskWarnMb: number;
  diskWarnPercent: number;
};

function integerOption(
  value: number | undefined,
  fallback: number,
  label: string,
  min: number,
  max: number,
): number {
  const resolved = value ?? fallback;
  if (!Number.isInteger(resolved) || resolved < min || resolved > max)
    throw new Error(`${label} must be a whole number from ${min} to ${max}.`);
  return resolved;
}

function normalizeOptions(options: EnvDoctorOptions): NormalizedOptions {
  const projectDir = options.projectDir ?? ENV_DOCTOR_DEFAULTS.projectDir;
  if (
    typeof projectDir !== "string" ||
    !projectDir ||
    projectDir.startsWith("-") ||
    projectDir.includes("\0") ||
    /[\r\n]/.test(projectDir)
  )
    throw new Error("Project directory must be a single-line path without NUL bytes.");
  return {
    projectDir,
    staleCacheDays: integerOption(
      options.staleCacheDays,
      ENV_DOCTOR_DEFAULTS.staleCacheDays,
      "Stale cache days",
      1,
      3650,
    ),
    staleCacheKb: integerOption(
      options.staleCacheKb,
      ENV_DOCTOR_DEFAULTS.staleCacheKb,
      "Cache warning size",
      0,
      Number.MAX_SAFE_INTEGER,
    ),
    diskWarnMb: integerOption(
      options.diskWarnMb,
      ENV_DOCTOR_DEFAULTS.diskWarnMb,
      "Disk warning size",
      0,
      Number.MAX_SAFE_INTEGER,
    ),
    diskWarnPercent: integerOption(
      options.diskWarnPercent,
      ENV_DOCTOR_DEFAULTS.diskWarnPercent,
      "Disk warning percent",
      1,
      100,
    ),
  };
}

const CR_PATTERN = "$(printf '\\r')";

export function buildEnvDoctorCommands(options: EnvDoctorOptions = {}): EnvDoctorCommand[] {
  const { projectDir, staleCacheDays } = normalizeOptions(options);
  const root = shellQuote(projectDir);
  return [
    {
      id: "path",
      title: "PATH essentials",
      command: `printf 'path=%s\\n' "$PATH"`,
    },
    {
      id: "ca-certificates",
      title: "CA certificates",
      command: `if [ -s /etc/ssl/certs/ca-certificates.crt ]; then
  printf 'ca_certificates=present\\n'
  count=$(grep -c 'BEGIN CERTIFICATE' /etc/ssl/certs/ca-certificates.crt 2>/dev/null) || count=0
  printf 'ca_cert_count=%s\\n' "$count"
else
  printf 'ca_certificates=missing\\n'
  printf 'ca_cert_count=0\\n'
fi
if command -v update-ca-certificates >/dev/null 2>&1; then
  printf 'ca_tool=present\\n'
else
  printf 'ca_tool=missing\\n'
fi`,
    },
    {
      id: "crlf-scripts",
      title: "CRLF .sh scripts",
      command: `if [ -d ${root} ]; then
  find ${root} -type f -name '*.sh' -print 2>/dev/null | while IFS= read -r script; do
    if grep -q "${CR_PATTERN}" "$script" 2>/dev/null; then
      printf 'crlf_script=%s\\n' "$script"
    fi
  done
fi`,
    },
    {
      id: "npm-cache",
      title: "Stale npm cache",
      command: `if [ -n "$HOME" ]; then
  npm_cache="$HOME/.npm"
else
  npm_cache=/root/.npm
fi
if [ -d "$npm_cache" ]; then
  printf 'npm_cache=present\\n'
  measured=$(du -sk "$npm_cache" 2>/dev/null | awk 'NR == 1 { print $1 }')
  case "$measured" in
    ''|*[!0-9]*) size_kb=0 ;;
    *) size_kb="$measured" ;;
  esac
  printf 'npm_cache_kb=%s\\n' "$size_kb"
  counted=$(find "$npm_cache" -type f -mtime +${staleCacheDays} -print 2>/dev/null | wc -l | tr -d '[:space:]')
  case "$counted" in
    ''|*[!0-9]*) stale_files=0 ;;
    *) stale_files="$counted" ;;
  esac
  printf 'npm_cache_stale_files=%s\\n' "$stale_files"
else
  printf 'npm_cache=absent\\n'
  printf 'npm_cache_kb=0\\n'
  printf 'npm_cache_stale_files=0\\n'
fi`,
    },
    {
      id: "disk-space",
      title: "Disk space",
      command: `df -P -k ${root} 2>/dev/null | awk 'NR > 1 && NF >= 5 { print "disk_total_kb=" $2; print "disk_avail_kb=" $4; print "disk_use_pct=" $5; exit }'`,
    },
  ];
}

export function buildEnvDoctorScript(options: EnvDoctorOptions = {}): string {
  const commands = buildEnvDoctorCommands(options);
  return [
    "#!/bin/sh",
    "# Agent Pungoe Alpine PRoot environment doctor (POSIX sh)",
    "printf 'env_doctor=1\\n'",
    ...commands.map(({ id, command }) => `# --- ${id} ---\n${command}`),
    "",
  ].join("\n");
}

function parseInteger(values: Map<string, string>, key: string): number | undefined {
  const raw = values.get(key);
  if (raw === undefined || !/^-?\d+$/.test(raw)) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : undefined;
}

function parsePercent(values: Map<string, string>, key: string): number | undefined {
  const raw = values.get(key);
  if (raw === undefined) return undefined;
  const match = /^(\d+(?:\.\d+)?)%?$/.exec(raw);
  if (!match) return undefined;
  const value = Number(match[1]);
  return Number.isFinite(value) ? value : undefined;
}

export function parseEnvDoctorOutput(
  output: string,
  options: EnvDoctorOptions = {},
): EnvDoctorReport {
  const normalized = normalizeOptions(options);
  const values = new Map<string, string>();
  const crlfScripts: string[] = [];
  const text = String(output ?? "").replace(/\r\n?/g, "\n");
  for (const rawLine of text.split("\n")) {
    if (!rawLine.trim()) continue;
    if (rawLine.startsWith("crlf_script=")) {
      const path = rawLine.slice("crlf_script=".length).trim();
      if (path && !crlfScripts.includes(path)) crlfScripts.push(path);
      continue;
    }
    const separator = rawLine.indexOf("=");
    if (separator <= 0) continue;
    const key = rawLine.slice(0, separator).trim();
    const value = rawLine.slice(separator + 1).trim();
    if (key) values.set(key, value);
  }

  const issues: EnvDoctorIssue[] = [];
  const pathValue = values.get("path") ?? "";
  const pathEntries = pathValue.split(":").filter(Boolean);
  const seen = new Set<string>();
  const duplicates: string[] = [];
  for (const entry of pathEntries) {
    if (seen.has(entry)) {
      if (!duplicates.includes(entry)) duplicates.push(entry);
    } else seen.add(entry);
  }
  const missing = ENV_DOCTOR_REQUIRED_PATH.filter((entry) => !seen.has(entry));
  if (!pathValue || missing.length) {
    issues.push({
      check: "path",
      severity: "warning",
      message: missing.length
        ? `PATH is missing essential entries: ${missing.join(", ")}.`
        : "PATH is empty.",
      fix: `export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:$PATH"`,
    });
  }
  if (duplicates.length) {
    issues.push({
      check: "path",
      severity: "warning",
      message: `PATH contains duplicate entries: ${duplicates.join(", ")}.`,
      fix: "Remove duplicate PATH entries to keep command lookup predictable.",
    });
  }

  const caPresent = values.get("ca_certificates") === "present";
  const caCount = Math.max(0, parseInteger(values, "ca_cert_count") ?? 0);
  const caToolRaw = values.get("ca_tool");
  const caToolPresent =
    caToolRaw === "present" ? true : caToolRaw === "missing" ? false : undefined;
  if (!caPresent || caCount <= 0) {
    issues.push({
      check: "ca-certificates",
      severity: "warning",
      message: caPresent
        ? "CA certificate bundle contains no certificates."
        : "CA certificate bundle is missing.",
      fix: "apk add --no-cache ca-certificates && update-ca-certificates",
    });
  }
  if (caToolPresent === false) {
    issues.push({
      check: "ca-certificates",
      severity: "warning",
      message: "update-ca-certificates is not available on PATH.",
      fix: "apk add --no-cache ca-certificates",
    });
  }

  if (crlfScripts.length) {
    const preview = crlfScripts.slice(0, 5).join(", ");
    const more = crlfScripts.length > 5 ? ` (+${crlfScripts.length - 5} more)` : "";
    issues.push({
      check: "crlf-scripts",
      severity: "warning",
      message: `Shell scripts contain CRLF line endings: ${preview}${more}.`,
      fix: "Convert .sh scripts to LF line endings before running them.",
    });
  }

  const npmPresent = values.get("npm_cache") === "present";
  const npmSizeKb = Math.max(0, parseInteger(values, "npm_cache_kb") ?? 0);
  const npmStaleFiles = Math.max(0, parseInteger(values, "npm_cache_stale_files") ?? 0);
  const npmStale = npmPresent && (npmStaleFiles > 0 || npmSizeKb > normalized.staleCacheKb);
  if (npmStale) {
    const sizeMb = Math.round(npmSizeKb / 1024);
    issues.push({
      check: "npm-cache",
      severity: "warning",
      message: `npm cache looks stale (${sizeMb} MB; ${npmStaleFiles} file(s) older than ${normalized.staleCacheDays} days).`,
      fix: "npm cache clean --force",
    });
  }

  const diskTotalKb = parseInteger(values, "disk_total_kb");
  const diskAvailableKb = parseInteger(values, "disk_avail_kb");
  const diskUsePercent = parsePercent(values, "disk_use_pct");
  const lowSpace =
    (diskAvailableKb !== undefined && diskAvailableKb < normalized.diskWarnMb * 1024) ||
    (diskUsePercent !== undefined && diskUsePercent >= normalized.diskWarnPercent);
  if (lowSpace) {
    const availableMb =
      diskAvailableKb === undefined ? "unknown" : String(Math.round(diskAvailableKb / 1024));
    const percent = diskUsePercent === undefined ? "unknown" : `${diskUsePercent}%`;
    issues.push({
      check: "disk-space",
      severity: "warning",
      message: `Low disk space (${availableMb} MB free, ${percent} used).`,
      fix: "Free space or move caches and build output; inspect with df -h.",
    });
  }

  const report: EnvDoctorReport = {
    healthy: issues.length === 0,
    issues,
    path: { value: pathValue, entries: pathEntries, missing, duplicates },
    caCertificates: { present: caPresent, count: caCount, toolPresent: caToolPresent },
    crlfScripts,
    npmCache: {
      present: npmPresent,
      sizeKb: npmSizeKb,
      staleFiles: npmStaleFiles,
      stale: npmStale,
    },
    disk: {
      totalKb: diskTotalKb,
      availableKb: diskAvailableKb,
      usePercent: diskUsePercent,
      lowSpace,
    },
  };
  return report;
}
