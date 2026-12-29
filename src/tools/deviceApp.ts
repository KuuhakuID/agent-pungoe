export type DeviceAppAction =
  | "list"
  | "info"
  | "permissions"
  | "clear_cache"
  | "disable"
  | "enable"
  | "force_stop"
  | "uninstall"
  | "restore";

export type AppSnapshot = Readonly<{
  packageName: string;
  action: Exclude<DeviceAppAction, "list" | "info" | "permissions">;
  timestamp: number;
  wasEnabled?: boolean;
  wasInstalled?: boolean;
}>;

const HISTORY_LIMIT = 100;

export function isValidPackageName(pkg: string): boolean {
  return typeof pkg === "string" && /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z0-9_]+)+$/.test(pkg);
}

export function buildDeviceAppCommand(action: DeviceAppAction, pkg?: string): string {
  if (action === "list" && pkg === undefined) return "pm list packages";
  if (!pkg || !isValidPackageName(pkg))
    throw new Error("A valid Android package name is required.");

  switch (action) {
    case "list":
      return `pm list packages ${pkg}`;
    case "info":
      return `dumpsys package ${pkg}`;
    case "permissions":
      return `dumpsys package ${pkg} | awk '/permissions:$/ { indent = match($0, /[^ ]/); print; next } indent && NF { if (match($0, /[^ ]/) > indent) print; else indent = 0 }'`;
    case "clear_cache":
      return `pm clear --cache-only ${pkg}`;
    case "disable":
      return `pm disable-user --user 0 ${pkg}`;
    case "enable":
      return `pm enable ${pkg}`;
    case "force_stop":
      return `am force-stop ${pkg}`;
    case "uninstall":
      return `pm uninstall --user 0 ${pkg}`;
    case "restore":
      return `cmd package install-existing --user 0 ${pkg}`;
    default:
      throw new Error("Unknown Android app action.");
  }
}

export function recordAppSnapshot(
  ledger: readonly AppSnapshot[],
  entry: AppSnapshot,
): AppSnapshot[] {
  return newestSnapshots([entry, ...ledger]);
}

export function rollbackCommandFor(entry: AppSnapshot): string | undefined {
  const { action, packageName, wasEnabled, wasInstalled } = entry;
  if (action === "disable" && wasEnabled === true)
    return buildDeviceAppCommand("enable", packageName);
  if (action === "enable" && wasEnabled === false)
    return buildDeviceAppCommand("disable", packageName);
  if (action === "uninstall" && wasInstalled === true)
    return buildDeviceAppCommand("restore", packageName);
  if (action === "restore" && wasInstalled === false)
    return buildDeviceAppCommand("uninstall", packageName);
  return undefined;
}

export function formatAppHistory(ledger: readonly AppSnapshot[]): string {
  if (!ledger.length) return "No Android app history.";
  return newestSnapshots([...ledger])
    .map((entry) => {
      const rollback = rollbackCommandFor(entry);
      return `${new Date(entry.timestamp).toISOString()} ${entry.action} ${entry.packageName}${rollback ? ` (rollback: ${rollback})` : ""}`;
    })
    .join("\n");
}

function newestSnapshots(entries: AppSnapshot[]): AppSnapshot[] {
  return entries.sort((a, b) => b.timestamp - a.timestamp).slice(0, HISTORY_LIMIT);
}
