import plugin from "../../plugin.json";
import type { getBootSnapshot } from "./bootMetrics";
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
    ...(input.deviceStatus
      ? ["", "## Device Doctor / ADB", "", codeBlock(input.deviceStatus)]
      : []),
    ...(input.userAgent ? ["", "## User agent / WebView", "", codeBlock(input.userAgent)] : []),
    "",
    "Credential settings are omitted. Recognized secrets and tokens in diagnostic text are redacted.",
    "",
  ].join("\n");
}
