import plugin from "../../plugin.json";
import type { getBootSnapshot } from "./bootMetrics";
import type { AutoRecoveryLogEntry } from "./autoRecovery";
import type { RouteHealthEntry } from "./routeHealth";
import type { BridgeReadiness } from "../opencode/bridgePreflight";
import { parseSovereignSettings } from "./sovereignSettings";
import { OPENCODE_BRIDGE_PORT } from "../opencode/bridgeSource";
import { redactSecrets } from "../platform/secretRedaction";

type DiagnosticsInput = {
  timestamp: string;
  boot: ReturnType<typeof getBootSnapshot>;
  providerId?: string;
  modelId?: string;
  settings: unknown;
  bridge?: { ok: boolean; version?: string; models: readonly string[] };
  deviceStatus?: string;
  userAgent?: string;
  /**
   * Optional recent auto-recovery decisions (either chronological order is accepted; the
   * five newest entries are reported, newest first).
   */
  recoveryLog?: readonly AutoRecoveryLogEntry[];
  /** Optional shared route-health snapshot from `controller.getRouteHealthView()`. */
  routeHealth?: readonly (RouteHealthEntry & { free?: boolean })[];
  /** Optional structured bridge readiness from `controller.getBridgeReadiness()`. */
  bridgeReadiness?: BridgeReadiness;
};

export function buildDiagnosticsReport(input: DiagnosticsInput): string {
  const { boot, bridge } = input;
  const {
    harnessMode,
    profileId,
    godMode,
    crossFolderAccess,
    lanUnlock,
    webRelay,
    subagentMaxTurns,
    subagentMaxDepth,
    shadowGitEnabled,
    shadowGitRetention,
    autoRefreshCatalogs,
    catalogRefreshHours,
    catalogMaxModels,
    roleModels,
    fallbackChains,
  } = parseSovereignSettings(input.settings);
  const settings = {
    harnessMode,
    profileId,
    godMode,
    crossFolderAccess,
    lanUnlock,
    webRelay,
    subagentMaxTurns,
    subagentMaxDepth,
    shadowGitEnabled,
    shadowGitRetention,
    autoRefreshCatalogs,
    catalogRefreshHours,
    catalogMaxModels,
    roleModels,
    fallbackChains,
  };
  const oneLine = (value: string) =>
    redactSecrets(value)
      .replace(/[\r\n]+/g, " ")
      .trim();
  const codeBlock = (text: string) =>
    redactSecrets(text)
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map((line) => `    ${line}`)
      .join("\n");
  // Recovery/route/readiness values are metadata, but they are still free text. Scrub secrets
  // first, then mask raw IPv4 addresses so neither form can reach the report.
  const scrub = (value: unknown): string =>
    oneLine(value === undefined || value === null ? "" : String(value)).replace(
      /\b(?:\d{1,3}\.){3}\d{1,3}\b/g,
      "[REDACTED_IP]",
    );
  const textOr = (value: unknown, fallback: string): string => {
    const text = scrub(value);
    return text ? text : fallback;
  };
  const reportTime = (value: unknown, fallback = "Unavailable"): string => {
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return fallback;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? fallback : date.toISOString();
  };
  const reportNowMs = (() => {
    const parsed = Date.parse(input.timestamp);
    return Number.isFinite(parsed) ? parsed : Date.now();
  })();

  const recoveryLines: string[] = [];
  if (!Array.isArray(input.recoveryLog)) {
    recoveryLines.push("- Not collected in this report.");
  } else {
    const recent = input.recoveryLog.slice(-5).reverse();
    if (recent.length === 0) recoveryLines.push("- None recorded.");
    for (const entry of recent) {
      recoveryLines.push(
        `- ${reportTime(entry?.timestamp)} · ${textOr(entry?.action, "unknown")} · ${textOr(
          entry?.reason,
          "—",
        )} · provider ${textOr(entry?.providerId, "—")}`,
      );
    }
  }

  const routeLines: string[] = [];
  const routeEntries = Array.isArray(input.routeHealth) ? input.routeHealth : [];
  const isCoolingDown = (until: unknown): until is number =>
    typeof until === "number" && Number.isFinite(until) && until > reportNowMs;
  if (!Array.isArray(input.routeHealth)) {
    routeLines.push("- Not collected in this report.");
  } else if (routeEntries.length === 0) {
    routeLines.push("- No route health recorded yet.");
  } else {
    const coolingDown = routeEntries.filter((entry) => isCoolingDown(entry?.quarantinedUntilMs));
    const failureKinds = new Map<string, number>();
    for (const entry of routeEntries) {
      const kind = typeof entry?.lastFailureKind === "string" ? entry.lastFailureKind.trim() : "";
      if (kind) failureKinds.set(kind, (failureKinds.get(kind) ?? 0) + 1);
    }
    routeLines.push(`- Recorded routes: ${routeEntries.length}`);
    routeLines.push(`- Cooling down: ${coolingDown.length}`);
    routeLines.push(
      `- Last failure kinds: ${
        failureKinds.size > 0
          ? [...failureKinds.entries()]
              .map(([kind, count]) => `${scrub(kind)} x${count}`)
              .join(", ")
          : "none"
      }`,
    );
    routeLines.push("- Routes:");
    for (const entry of routeEntries) {
      const id = `${textOr(entry?.providerId, "unknown")} / ${textOr(entry?.modelId, "unknown")}`;
      const costClass =
        entry?.free === true ? "free" : entry?.free === false ? "paid" : "cost unknown";
      const failures =
        typeof entry?.failures === "number" && Number.isFinite(entry.failures)
          ? entry.failures
          : 0;
      const nextTry = isCoolingDown(entry?.quarantinedUntilMs)
        ? reportTime(entry.quarantinedUntilMs, "—")
        : "—";
      routeLines.push(
        `  - ${id} · ${costClass} · ${
          isCoolingDown(entry?.quarantinedUntilMs) ? "cooling down" : "ready"
        } · failures: ${failures} · last failure: ${textOr(
          entry?.lastFailureKind,
          "—",
        )} · last success: ${reportTime(entry?.lastSuccessAt, "—")} · next try: ${nextTry}`,
      );
    }
  }

  const readinessLines: string[] = [];
  const readiness = input.bridgeReadiness;
  if (!readiness || typeof readiness !== "object") {
    readinessLines.push("- Not checked in this report.");
  } else {
    readinessLines.push(`- Code: ${textOr(readiness.code, "unknown")}`);
    readinessLines.push(`- Ready: ${readiness.ok === true ? "yes" : "no"}`);
    if (readiness.detail) readinessLines.push(`- Detail: ${textOr(readiness.detail, "—")}`);
    if (
      readiness.code === "version_mismatch" ||
      readiness.version !== undefined ||
      readiness.expectedVersion !== undefined
    ) {
      readinessLines.push(
        `- Version: ${textOr(readiness.version, "Unavailable")} (expected ${textOr(
          readiness.expectedVersion,
          "Unavailable",
        )})`,
      );
    }
    if (Array.isArray(readiness.models)) {
      readinessLines.push(`- Model count: ${readiness.models.length}`);
    }
    if (typeof readiness.checkedAt === "number") {
      readinessLines.push(`- Checked: ${reportTime(readiness.checkedAt)}`);
    }
  }
  return [
    `# ${plugin.name} diagnostics`,
    "",
    `- Plugin version: ${plugin.version}`,
    `- Generated: ${oneLine(input.timestamp)}`,
    `- Provider: ${oneLine(input.providerId ?? "Unavailable")}`,
    `- Model: ${oneLine(input.modelId ?? "Unavailable")}`,
    "",
    "## Cold start",
    "",
    `- Total: ${boot.totalMs.toFixed(1)} ms`,
    ...boot.marks.map(({ stage, atMs }) => `- ${oneLine(stage)}: ${atMs.toFixed(1)} ms`),
    "",
    "## Sovereign settings",
    "",
    codeBlock(JSON.stringify(settings, null, 2)),
    "",
    `## OpenCode Bridge (port ${OPENCODE_BRIDGE_PORT})`,
    "",
    `- Healthy: ${bridge ? (bridge.ok ? "yes" : "no") : "not checked"}`,
    `- Version: ${oneLine(bridge?.version ?? "Unavailable")}`,
    `- Model count: ${bridge?.models.length ?? "Unavailable"}`,
    "",
    "## Recovery decisions",
    "",
    "### Recent auto-recovery (up to 5, newest first)",
    "",
    ...recoveryLines,
    "",
    "### Route health",
    "",
    ...routeLines,
    "",
    "### Bridge readiness",
    "",
    ...readinessLines,
    ...(input.deviceStatus
      ? ["", "## Device Doctor / ADB", "", codeBlock(input.deviceStatus)]
      : []),
    ...(input.userAgent ? ["", "## User agent / WebView", "", codeBlock(input.userAgent)] : []),
    "",
    "Credential settings are omitted. Recognized secrets and tokens in diagnostic text are redacted.",
    "",
  ].join("\n");
}
