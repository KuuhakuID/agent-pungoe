export const ANDROID_STAGE_ROOT = "/data/local/tmp";

export function shellQuote(value: string): string {
  if (value.includes("\0")) throw new Error("NUL is not allowed in a shell argument.");
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

const REQUIRE_SHELL_UID =
  '[ "$(id -u)" = 2000 ] || { echo "Android shell requires uid=2000(shell)." >&2; exit 1; }';

function adbShellForSerial(serial: string): string {
  if (!serial.trim()) throw new Error("Select an ADB device serial.");
  return `adb -s ${shellQuote(serial)} shell -T`;
}

export function buildNonRootAdbShellCommand(serial: string, script: string, readStdin = false) {
  return `${adbShellForSerial(serial)}${readStdin ? "" : " -n"} ${shellQuote(REQUIRE_SHELL_UID + "\n" + script)}`;
}

/** The remote script reads stdin and passes its private, read-only staged file as the final argument. */
export function buildScopedStagingScript(argv: readonly [string, ...string[]]): string {
  if (!argv[0]) throw new Error("A staging consumer command is required.");
  return `set -eu
${REQUIRE_SHELL_UID}
umask 077
dir=$(mktemp -d ${ANDROID_STAGE_ROOT}/pungoe.XXXXXXXX)
staged="$dir/payload.apk"
cleanup() { rm -f "$staged" && rmdir "$dir"; }
trap 'rc=$?; cleanup || rc=1; exit "$rc"' 0
trap 'exit 1' HUP INT TERM
[ "$(stat -c '%u:%a' "$dir")" = 2000:700 ]
cat > "$staged"
chmod 400 "$staged"
[ -f "$staged" ] && [ -r "$staged" ] && [ "$(stat -c '%u:%a' "$staged")" = 2000:400 ] || exit 1
${argv.map(shellQuote).join(" ")} "$staged"`;
}

/** Stream one Alpine-local regular file without asking scoped storage for app-private access. */
export function buildScopedStagingCommand(
  serial: string,
  localPath: string,
  argv: readonly [string, ...string[]],
): string {
  if (!localPath.startsWith("/")) throw new Error("Use an absolute Alpine file path.");
  const path = shellQuote(localPath);
  const stage = buildScopedStagingScript(argv);
  // The staging script already verifies the UID before creating any files.
  return `test -f ${path} && test -r ${path} && ${adbShellForSerial(serial)} ${shellQuote(stage)} < ${path}`;
}
