import { isValidPackageName } from "./deviceApp";

export const SHIZUKU_PERMISSION = "moe.shizuku.manager.permission.API_V23";
export const SHIZUKU_GRANT_GUIDANCE =
  "Start Shizuku via Wireless Debugging, then tap “Allow” in its authorization prompt for the terminal app.";
export const SHIZUKU_ADB_FALLBACK = {
  transport: "adb-tcpip",
  setupCommand: "adb tcpip 5555",
  connectCommand: "adb connect 127.0.0.1:5555",
  guidance: "Run setup over authorized USB ADB, connect from Alpine, and verify uid=2000(shell).",
} as const;

export const RISH = '"$HOME/.sovereign/shizuku/rish"';
const RISH_DEX = '"$HOME/.sovereign/shizuku/rish_shizuku.dex"';
export const RISH_ENV =
  'RISH_APPLICATION_ID="${RISH_APPLICATION_ID:-com.foxdebug.acode}"\nexport RISH_APPLICATION_ID\n';
export const RISH_MISSING = "rish is missing";
const RISH_PROBE_FAILED = "rish probe failed";

export function buildShizukuPermissionProbe(packageName: string): string {
  if (!isValidPackageName(packageName))
    throw new Error("Use the terminal app's Android package id.");
  return `dumpsys package ${packageName}`;
}

export const SHELL_UID = /(?:^|\n)uid=2000\(shell\)(?=\s|$)/;
export const RISH_PROBE = `rish=${RISH}
dex=${RISH_DEX}
${RISH_ENV}sdk=$(getprop ro.build.version.sdk 2>/dev/null) || sdk=
printf 'sdk=%s\\n' "$sdk"
if [ ! -L "$rish" ] && [ -f "$rish" ] && [ -x "$rish" ]; then
  echo rish.executable=yes
else
  echo rish.executable=no
fi
mode=missing
if [ ! -L "$dex" ] && [ -f "$dex" ]; then
  mode=$(stat -c %a "$dex" 2>/dev/null) || mode=unknown
fi
printf 'dex.mode=%s\\n' "$mode"
if [ ! -e "$rish" ] && [ ! -L "$rish" ]; then
  echo '${RISH_MISSING}'
elif [ -L "$rish" ] || [ ! -f "$rish" ] || [ ! -x "$rish" ]; then
  echo 'rish must be an executable regular file, without a symlink'
elif [ "$mode" = missing ]; then
  echo 'rish_shizuku.dex is missing or a symlink'
elif [ ! -x /system/bin/app_process ]; then
  echo 'rish needs /system/bin/app_process, unavailable in this PRoot'
else
  case "$mode" in
    *[2367]??|*?[2367]?|*??[2367]|unknown)
      if chmod 400 "$dex" 2>/dev/null && [ "$(stat -c %a "$dex" 2>/dev/null)" = 400 ]; then
        echo dex.mode=400
      else
        echo 'rish needs read-only dex on Android 14+ (chmod 400 failed)'
        exit 0
      fi ;;
  esac
  if output=$(timeout 5 "$rish" -c id 2>&1); then
    printf '%s\\n' "$output"
  else
    printf '%s\\n' '${RISH_PROBE_FAILED}' "$output"
  fi
fi`;

/** Only an explicit package permission record establishes legacy API_V23 support. */
export function detectShizukuApiV23(packageDump: string) {
  let declared = false;
  let granted = false;
  let denied = false;
  for (const line of packageDump.split(/\r?\n/)) {
    const record = line.trim();
    if (record === SHIZUKU_PERMISSION) declared = true;
    const prefix = SHIZUKU_PERMISSION + ": granted=";
    if (record.startsWith(prefix)) {
      declared = true;
      const value = record.slice(prefix.length).split(/[\s,]/, 1)[0];
      granted ||= value === "true";
      denied ||= value === "false";
    }
  }
  return {
    declared,
    grant: granted === denied ? "unknown" : granted ? "granted" : "denied",
  } as const;
}

export function rishLaunchError(output: string): string | undefined {
  if (
    /API_V23|SecurityException|permission (?:denied|not granted)|not authorized|shizuku.*(?:permission|denied)|permission.*shizuku/i.test(
      output,
    )
  ) {
    return "Shizuku denied rish access. " + SHIZUKU_GRANT_GUIDANCE + " Check API_V23 support.";
  }
  if (/\/system\/bin\/(?:app_process|sh)\b/.test(output)) {
    return "rish needs Android app_process and its shell, unavailable in this PRoot.";
  }
  if (
    /\brish['"]?:\s*(?:not found|no such file)|(?:not found|no such file).*\/rish\b/i.test(output)
  ) {
    return "rish is unavailable or cannot be executed in this PRoot.";
  }
}

export function parseShizukuProbe(output: string, packageDump = "") {
  output = output.replace(/\r\n/g, "\n");
  const sdk = Number(/^sdk=(\d+)$/m.exec(output)?.[1]) || undefined;
  const executable = /^rish\.executable=(yes|no)$/m.exec(output)?.[1];
  const modes = [...output.matchAll(/^dex\.mode=([0-7]{3,4}|missing|unknown)$/gm)];
  const dexMode = modes[modes.length - 1]?.[1];
  const dexReadOnly = /^[0-7]*[0145]{3}$/.test(dexMode ?? "") && /[4567]..$/.test(dexMode ?? "");
  const failed = output.split(/\r?\n/).includes(RISH_PROBE_FAILED);
  const ready =
    !failed &&
    SHELL_UID.test(output) &&
    executable !== "no" &&
    ((sdk ?? 34) < 34 || !dexMode || dexReadOnly);
  const diagnostic = output
    .split(/\r?\n/)
    .find((line) =>
      /^(?:rish is missing$|rish must be an executable|rish_shizuku\.dex is missing|rish needs )/.test(
        line,
      ),
    );
  return {
    androidSdk: sdk,
    apiV23: detectShizukuApiV23(packageDump),
    rishExecutable: executable === undefined ? undefined : executable === "yes",
    dexMode,
    dexReadOnly,
    ready,
    uid: ready ? 2000 : undefined,
    error: ready
      ? undefined
      : (diagnostic ??
        rishLaunchError(output) ??
        "rish did not verify uid=2000(shell) within the probe"),
    grantGuidance: SHIZUKU_GRANT_GUIDANCE,
    fallback: ready ? undefined : SHIZUKU_ADB_FALLBACK,
  };
}
