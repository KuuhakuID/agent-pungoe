import { FileText, RotateCcw } from "lucide-preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type { AgentController } from "../app/agentController";
import { getBootSnapshot as localBootSnapshot } from "../core/bootMetrics";
import { buildDiagnosticsReport } from "../core/diagnosticsReport";
import { classifyError, formatUtcResetCountdown } from "../core/errorClassifier";
import { scanDiffForLeaks, type LeakFinding } from "../core/leakGuard";
import type { RouteHealthEntry } from "../core/routeHealth";
import type { ShadowCheckpoint } from "../core/shadowGit";
import { sovereignSettings } from "../core/sovereignSettings";
import {
  computeUsageSummary,
  type UsageEventRecord,
  type UsageWindow,
} from "../core/usageAnalytics";
import {
  OPENCODE_BRIDGE_DIAGNOSTICS_URL,
  OPENCODE_BRIDGE_PORT,
  OPENCODE_BRIDGE_PROVIDER_ID,
  type OpenCodeBridgeHealth,
} from "../opencode/bridgeSource";
import type { BridgeReadiness } from "../opencode/bridgePreflight";
import { getAutoRecoveryLog, type AutoRecoveryLogEntry } from "../core/autoRecovery";
import { t } from "../i18n";
import { redactSecrets } from "../platform/secretRedaction";
import { AbCompareModal, type AbCompareModelOption, type AbCompareSide } from "./AbCompareModal";
import { CopyButton } from "./CopyButton";
import { FirstRunTour } from "./FirstRunTour";
import {
  McpPresetStore,
  type McpHealthPingResult,
  type McpPresetCard,
  type McpPresetCardConfig,
} from "./McpPresetStore";
import { Sheet } from "./Sheet";
import { MemoryEditor } from "./MemoryEditor";
import { PromptPackPicker } from "./PromptPackPicker";
import { ShadowGitTimeline } from "./ShadowGitTimeline";
import { SkillBrowser } from "./SkillBrowser";
import { SnippetVault } from "./SnippetVault";

export type BridgeHealthDetails = OpenCodeBridgeHealth & {
  cooldownCount?: number;
  nextResetMs?: number;
  autoRecoveries?: BridgeAutoRecoveries;
  cliVersion?: string;
  opencodeVersion?: string;
  storageOk?: boolean;
  logRotationOk?: boolean;
  logRotation?: boolean;
  logBytes?: number;
  logSizeBytes?: number;
  logRotateBytes?: number;
  storage?: {
    ok?: boolean;
    writable?: boolean;
    healthy?: boolean;
    logBytes?: number;
    sizeBytes?: number;
    rotateBytes?: number;
    maxBytes?: number;
    error?: string;
  };
};

export type SetupChecklistStatus = "ok" | "warn" | "fail" | "idle";

export type SetupChecklistItem = {
  readonly id: string;
  readonly label: string;
  readonly status: SetupChecklistStatus;
  readonly detail: string;
};

function formatCooldown(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0 ms";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(ms % 1000 === 0 ? 0 : 2)} s`;
}

type RouteHealthViewEntry = RouteHealthEntry & { free?: boolean };

/** Redact secrets and mask raw IPv4 addresses in route/readiness/error text. */
function redactRouteText(value: unknown): string {
  const text = value === undefined || value === null ? "" : String(value);
  return redactSecrets(text).replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "[REDACTED_IP]");
}

function routeErrorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return redactRouteText(message || "—");
}

/** Compact, deterministic UTC time (e.g. "12-31 09:45 UTC"); "—" when absent. */
function shortRouteTime(value: unknown): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return `${date.toISOString().slice(5, 16).replace("T", " ")} UTC`;
}

/** i18n label for a bridge readiness code plus its already-redacted detail. */
function bridgeReadinessText(readiness: BridgeReadiness | undefined): string {
  if (!readiness) return "—";
  const label = t(`routes.bridge.${readiness.code}`);
  const detail = readiness.detail ? redactRouteText(readiness.detail) : "";
  return detail ? `${label} · ${detail}` : label;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function compareSemver(version: string, minimum: string): number | undefined {
  const parse = (value: string): [number, number, number] | undefined => {
    const match = /^v?(\d+)\.(\d+)(?:\.(\d+))?/i.exec(value.trim());
    if (!match) return undefined;
    return [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
  };
  const actual = parse(version);
  const target = parse(minimum);
  if (!actual || !target) return undefined;
  for (let index = 0; index < 3; index += 1) {
    if (actual[index] !== target[index]) return actual[index]! - target[index]!;
  }
  return 0;
}

export function BridgeHealthStatus({ health }: { health?: BridgeHealthDetails }) {
  const cooldownCount =
    typeof health?.cooldownCount === "number" && Number.isFinite(health.cooldownCount)
      ? health.cooldownCount
      : undefined;
  const nextResetMs =
    typeof health?.nextResetMs === "number" && Number.isFinite(health.nextResetMs)
      ? health.nextResetMs
      : undefined;
  const cooldownParts: string[] = [];
  if (cooldownCount !== undefined) {
    cooldownParts.push(`${cooldownCount} cooldown${cooldownCount === 1 ? "" : "s"}`);
  }
  if (nextResetMs !== undefined) {
    cooldownParts.push(`next reset ${formatCooldown(nextResetMs)}`);
    if (nextResetMs > 0) cooldownParts.push(formatUtcResetCountdown(Date.now(), nextResetMs));
  }
  const modelCount = health && Array.isArray(health.models) ? health.models.length : 0;
  const rankedHealthy =
    health && Array.isArray(health.rankedModels)
      ? health.rankedModels.filter((model) =>
          /^(?:healthy|ready|ok)$/i.test(String(model.status ?? "")),
        ).length
      : undefined;
  const healthyCount = finiteNumber(health?.healthyCount) ?? rankedHealthy;
  const slowCount = finiteNumber(health?.slowCount);
  const totalModels = Math.max(modelCount, healthyCount ?? 0, slowCount ?? 0);
  const healthyPart =
    healthyCount !== undefined ? `${healthyCount}/${totalModels} healthy` : undefined;
  const egressGeneration = finiteNumber(health?.egressGeneration);
  const statusParts: string[] = [];
  if (healthyPart) statusParts.push(healthyPart);
  if (slowCount !== undefined && slowCount > 0) statusParts.push(`${slowCount} slow`);
  if (egressGeneration !== undefined && egressGeneration > 0) {
    statusParts.push(`egress gen ${egressGeneration}`);
  }
  if (cooldownParts.length) statusParts.push(cooldownParts.join(" · "));
  return (
    <span
      class="health-badge"
      data-health={health?.ok ? "ok" : "warn"}
      data-egress-generation={egressGeneration}
      role="status"
      title={health?.error}
    >
      Bridge Health ({OPENCODE_BRIDGE_PORT}) ·{" "}
      {health
        ? `${health.ok ? "Online" : "Offline"} · ${health.version ? `v${redactSecrets(health.version)} · ` : ""}${modelCount} models${statusParts.length ? ` · ${statusParts.join(" · ")}` : ""}`
        : "Checking…"}
    </span>
  );
}

function hasV13BridgeSignals(
  bridge: BridgeHealthDetails | null | undefined,
  deviceStatus: string | null | undefined,
): boolean {
  if (
    typeof deviceStatus === "string" &&
    /opencode(?:\s+cli)?\s+v?\d+\.\d+\.\d+/i.test(deviceStatus)
  )
    return true;
  if (!bridge) return false;
  const record = bridge as unknown as Record<string, unknown>;
  const keys = [
    "healthyCount",
    "slowCount",
    "egressGeneration",
    "egressHash",
    "lastWorkingModel",
    "errorCounts",
    "rankedModels",
    "lastError",
    "recentErrors",
    "cliVersion",
    "opencodeVersion",
    "opencodeCliVersion",
    "storage",
    "storageOk",
    "logRotation",
    "logRotationOk",
    "logBytes",
    "logSizeBytes",
    "logRotateBytes",
  ];
  if (keys.some((key) => record[key] !== undefined)) return true;
  return typeof bridge.version === "string" && (compareSemver(bridge.version, "1.3.0") ?? -1) >= 0;
}

function readStorageSetupCheck(health: BridgeHealthDetails | undefined): {
  status: SetupChecklistStatus;
  detail: string;
} {
  if (!health) {
    return {
      status: "idle",
      detail: "Bridge storage and log rotation have not been checked yet.",
    };
  }
  const raw = health as unknown as Record<string, unknown>;
  const objectValue =
    raw.storage && typeof raw.storage === "object" && !Array.isArray(raw.storage)
      ? (raw.storage as Record<string, unknown>)
      : undefined;
  let ok: boolean | undefined;
  for (const key of [
    "storageOk",
    "storageHealthy",
    "storageWritable",
    "logRotationOk",
    "logRotationEnabled",
  ]) {
    if (typeof raw[key] === "boolean") {
      ok = raw[key] as boolean;
      break;
    }
  }
  if (ok === undefined && typeof raw.logRotation === "boolean") ok = raw.logRotation;
  if (typeof raw.storage === "string") {
    if (/^(?:fail|failed|error|down|readonly)$/i.test(raw.storage.trim())) ok = false;
    else if (/^(?:ok|healthy|writable|ready)$/i.test(raw.storage.trim())) ok = true;
  }
  if (objectValue) {
    if (typeof objectValue.ok === "boolean") ok = objectValue.ok;
    else if (typeof objectValue.writable === "boolean") ok = objectValue.writable;
    else if (typeof objectValue.healthy === "boolean") ok = objectValue.healthy;
  }
  const logBytes = finiteNumber(
    raw.logBytes ??
      raw.logSizeBytes ??
      raw.bridgeLogBytes ??
      objectValue?.logBytes ??
      objectValue?.sizeBytes ??
      objectValue?.size,
  );
  const rotateBytes =
    finiteNumber(
      raw.logRotateBytes ??
        raw.logRotationBytes ??
        raw.maxLogBytes ??
        objectValue?.rotateBytes ??
        objectValue?.maxBytes,
    ) ?? 2 * 1024 * 1024;
  const errorText = firstString(objectValue?.error, raw.storageError);
  if (ok === false || (errorText && /fail|error|readonly|denied|full/i.test(errorText))) {
    return {
      status: "fail",
      detail: `Bridge storage or log rotation failed${errorText ? `: ${redactSecrets(errorText)}` : ""}.`,
    };
  }
  if (logBytes !== undefined && logBytes > rotateBytes) {
    return {
      status: "warn",
      detail: `Bridge log is ${Math.round(logBytes / 1024)} KB (rotation threshold ${Math.round(rotateBytes / 1024)} KB).`,
    };
  }
  if (ok === true || logBytes !== undefined || objectValue) {
    const rotateKb = Math.round(rotateBytes / 1024);
    const sizeNote = logBytes !== undefined ? ` at ${Math.round(logBytes / 1024)} KB` : "";
    return {
      status: "ok",
      detail: `Bridge storage writable; log rotation enabled for .acode/opencode/bridge.log (${rotateKb} KB limit${sizeNote}).`,
    };
  }
  if (health.ok) {
    return {
      status: "ok",
      detail:
        "Bridge storage writable; log rotation enabled for .acode/opencode/bridge.log (2 MB).",
    };
  }
  return {
    status: "warn",
    detail: "Bridge offline; storage and log rotation could not be verified.",
  };
}

function readCliSetupCheck(
  health: BridgeHealthDetails | undefined,
  device: string,
): { status: SetupChecklistStatus; detail: string } {
  const raw = (health ?? {}) as unknown as Record<string, unknown>;
  const nested =
    raw.cli && typeof raw.cli === "object" && !Array.isArray(raw.cli)
      ? (raw.cli as Record<string, unknown>)
      : undefined;
  let version = firstString(
    raw.cliVersion,
    raw.opencodeVersion,
    raw.opencodeCliVersion,
    raw.openCodeCliVersion,
    nested?.version,
    nested?.opencodeVersion,
    health?.version,
  );
  if (!version) {
    const match = /(?:opencode(?:[ -]?cli)?|cli)\s*(?:version\s*)?v?(\d+\.\d+\.\d+)/i.exec(device);
    if (match) version = match[1];
  }
  if (!version) {
    return {
      status: "idle",
      detail: `OpenCode CLI version has not been reported. Check \`opencode --version\`; >=1.18.0 is recommended.`,
    };
  }
  const comparison = compareSemver(version, "1.18.0");
  if (comparison === undefined) {
    return {
      status: "warn",
      detail: `OpenCode CLI version "${redactSecrets(version)}" could not be compared; update to >=1.18.0.`,
    };
  }
  if (comparison >= 0) {
    return {
      status: "ok",
      detail: `OpenCode CLI ${redactSecrets(version)} meets the >=1.18.0 hint.`,
    };
  }
  return {
    status: "warn",
    detail: `OpenCode CLI ${redactSecrets(version)} is older than >=1.18.0; update the CLI.`,
  };
}

function readProbeSetupCheck(health: BridgeHealthDetails | undefined): {
  status: SetupChecklistStatus;
  detail: string;
} {
  if (!health) {
    return {
      status: "idle",
      detail: "Run Diagnostic Probe to check upstream quota, region, auth and connectivity.",
    };
  }
  if (health.lastError === undefined) {
    if (health.ok) {
      return {
        status: "ok",
        detail: "Upstream diagnostic probe healthy; no recent gateway errors.",
      };
    }
    return {
      status: "fail",
      detail: `Upstream probe offline: ${redactSecrets(health.error ?? "bridge offline")}.`,
    };
  }
  if (health.lastError === null) {
    return {
      status: "ok",
      detail: "Upstream diagnostic probe healthy; no recent gateway errors.",
    };
  }
  const error = health.lastError;
  const statusCode = finiteNumber(error.status);
  const kind = String(error.kind ?? "").toLowerCase();
  const message = typeof error.message === "string" ? error.message : "";
  const combined = `${kind} ${statusCode ?? ""} ${message}`;
  const classified = classifyError({
    status: statusCode,
    message: `${kind} ${message}`.trim(),
  }).kind;
  const suffix = message ? `: ${redactSecrets(message)}` : "";
  if (
    statusCode === 429 ||
    kind.includes("quota") ||
    kind.includes("rate") ||
    classified === "rate-limit" ||
    /free usage limit|quota|429/i.test(combined)
  ) {
    return {
      status: "warn",
      detail: `Upstream quota/rate limit (429)${suffix} · ${formatUtcResetCountdown()}`,
    };
  }
  if (statusCode === 401 || kind.includes("auth") || classified === "auth-required") {
    return {
      status: "fail",
      detail: `Upstream authentication required (401)${suffix}`,
    };
  }
  if (statusCode === 426 || kind.includes("outdated") || classified === "client-outdated") {
    return {
      status: "fail",
      detail: `Upstream client outdated (426 Upgrade Required)${suffix}`,
    };
  }
  if (
    statusCode === 403 ||
    kind.includes("region") ||
    kind.includes("shape") ||
    classified === "region-blocked" ||
    classified === "shape-rejected"
  ) {
    const region =
      kind.includes("region") ||
      classified === "region-blocked" ||
      /region|country|geo/i.test(combined);
    return {
      status: "fail",
      detail: region
        ? `Upstream region blocked (403)${suffix}`
        : `Upstream request shape rejected (403)${suffix}`,
    };
  }
  if (
    kind.includes("network") ||
    classified === "network-offline" ||
    /offline|econnrefused|fetch failed|no internet/i.test(combined)
  ) {
    return { status: "fail", detail: `Upstream offline${suffix}` };
  }
  if (kind.includes("timeout") || classified === "timeout") {
    return { status: "warn", detail: `Upstream timeout${suffix}` };
  }
  if (kind.includes("context") || classified === "context-overflow") {
    return { status: "warn", detail: `Upstream context limit${suffix}` };
  }
  return {
    status: "warn",
    detail: `Upstream diagnostic issue${suffix || `: ${redactSecrets(combined.trim())}`}`,
  };
}

export function evaluateSetupChecklist(
  bridge?: BridgeHealthDetails | null,
  deviceStatus?: string | null,
): SetupChecklistItem[] {
  const health = bridge ?? undefined;
  const device = typeof deviceStatus === "string" ? deviceStatus.trim() : "";
  const rich = hasV13BridgeSignals(health, device);

  let bridgeStatus: SetupChecklistStatus = "idle";
  let bridgeDetail = "Bridge health has not been checked yet.";
  if (health) {
    if (health.ok) {
      bridgeStatus = "ok";
      const parts: string[] = ["Bridge healthy"];
      if (health.version) parts.push(`v${redactSecrets(health.version)}`);
      const modelCount = Array.isArray(health.models) ? health.models.length : 0;
      parts.push(`${modelCount} model${modelCount === 1 ? "" : "s"}`);
      const healthyCount = finiteNumber(health.healthyCount);
      if (healthyCount !== undefined) {
        const slowCount = finiteNumber(health.slowCount) ?? 0;
        const total = Math.max(modelCount, healthyCount, slowCount);
        parts.push(`${healthyCount}/${total} healthy`);
      }
      if (finiteNumber(health.slowCount) !== undefined && (health.slowCount ?? 0) > 0) {
        parts.push(`${health.slowCount} slow`);
      }
      const egressGeneration = finiteNumber(health.egressGeneration);
      if (egressGeneration !== undefined && egressGeneration > 0) {
        parts.push(`egress gen ${egressGeneration}`);
      }
      if (healthyCount !== undefined && healthyCount <= 0 && modelCount > 0) {
        bridgeStatus = "warn";
      }
      if (typeof health.cooldownCount === "number" && Number.isFinite(health.cooldownCount)) {
        parts.push(`${health.cooldownCount} cooldown${health.cooldownCount === 1 ? "" : "s"}`);
      }
      if (typeof health.nextResetMs === "number" && Number.isFinite(health.nextResetMs)) {
        parts.push(`next reset ${formatCooldown(health.nextResetMs)}`);
        if (health.nextResetMs > 0) {
          parts.push(formatUtcResetCountdown(Date.now(), health.nextResetMs));
        }
      }
      bridgeDetail = parts.join(" · ");
    } else {
      bridgeStatus = rich ? "fail" : "warn";
      bridgeDetail = health.error
        ? redactSecrets(health.error)
        : "Bridge offline. Start OpenCode Bridge and refresh.";
    }
  }

  let adbStatus: SetupChecklistStatus = "idle";
  let adbDetail = "Run Check ADB to verify non-root ADB/Shizuku access.";
  if (device) {
    if (/uid=2000/i.test(device) || /Shizuku rish fallback connected/i.test(device)) {
      adbStatus = "ok";
      adbDetail = "Connected as non-root uid=2000(shell) via ADB/Shizuku.";
    } else if (/ADB device online/i.test(device)) {
      adbStatus = "ok";
      adbDetail = "ADB device online; confirm uid=2000(shell).";
    } else {
      adbStatus = "warn";
      const firstLine =
        device
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find(Boolean) ?? device;
      adbDetail = `ADB/Shizuku is not verified as uid=2000. ${redactSecrets(firstLine.slice(0, 160))}`;
    }
  }

  const reconnectStatus: SetupChecklistStatus =
    /\breconnect\b/i.test(device) && /\b(?:ok|ready|configured|enabled)\b/i.test(device)
      ? "ok"
      : "idle";
  const reconnectDetail =
    reconnectStatus === "ok"
      ? "Post-reboot reconnect helper is ready."
      : "After reboot, run sh ~/.acode/sovereign/bootstrap/reconnect-adb.sh or enable Shizuku on boot.";

  const legacyItems: SetupChecklistItem[] = [
    {
      id: "bridge",
      label: `OpenCode Bridge 127.0.0.1:${OPENCODE_BRIDGE_PORT}`,
      status: bridgeStatus,
      detail: bridgeDetail,
    },
    {
      id: "adb",
      label: "Non-root ADB/Shizuku uid=2000",
      status: adbStatus,
      detail: adbDetail,
    },
    {
      id: "reconnect",
      label: "Post-reboot Auto-Reconnect",
      status: reconnectStatus,
      detail: reconnectDetail,
    },
  ];
  if (!rich) return legacyItems;

  const storage = readStorageSetupCheck(health);
  const cli = readCliSetupCheck(health, device);
  const probe = readProbeSetupCheck(health);
  return [
    {
      id: "storage",
      label: "Bridge Storage & Log Rotation",
      status: storage.status,
      detail: storage.detail,
    },
    {
      id: "cli",
      label: "OpenCode CLI Version",
      status: cli.status,
      detail: cli.detail,
    },
    {
      id: "bridge",
      label: `OpenCode Bridge 127.0.0.1:${OPENCODE_BRIDGE_PORT}`,
      status: bridgeStatus,
      detail: bridgeDetail,
    },
    {
      id: "probe",
      label: "Upstream Diagnostic Probe",
      status: probe.status,
      detail: probe.detail,
    },
    {
      id: "adb",
      label: "Non-root ADB/Shizuku uid=2000",
      status: adbStatus,
      detail: adbDetail,
    },
    {
      id: "reconnect",
      label: "Post-reboot Auto-Reconnect",
      status: reconnectStatus,
      detail: reconnectDetail,
    },
  ];
}

const OEM_GUIDES = [
  {
    name: "vivo / iQOO · Funtouch OS",
    hint: /\b(?:vivo|iqoo)\b/i,
    autostart:
      "Settings → Apps → Special app access → Autostart → enable Acode. Some builds label Apps as Apps & notifications.",
    battery:
      "Settings → Battery → Background power consumption management (or High background power consumption) → allow Acode to run in the background.",
    debugging:
      "Settings → About phone → Software information → tap Build number seven times. Open Settings → System (or System management) → Developer options.",
  },
  {
    name: "Xiaomi / Redmi / POCO · HyperOS",
    hint: /\b(?:xiaomi|redmi|poco)\b/i,
    autostart: "Settings → Apps → Permissions → Background autostart → enable Acode.",
    battery: "Settings → Apps → Manage apps → Acode → Battery saver → No restrictions.",
    debugging:
      "Settings → About phone → Detailed info and specs → tap OS version seven times (on some builds, tap the OS version on About phone). Open Settings → Additional settings → Developer options.",
  },
  {
    name: "OPPO / realme / OnePlus · ColorOS",
    hint: /\b(?:oppo|realme|oneplus)\b/i,
    autostart: "Settings → Apps → Auto launch → enable Acode.",
    battery:
      "Settings → Battery → Power saving settings → App battery management → Acode → Allow background activity.",
    debugging:
      "Settings → About device → Version → tap Version number seven times. Open Settings → Additional settings (or System & updates) → Developer options.",
  },
  {
    name: "Samsung · One UI",
    hint: /\b(?:samsung|SM-[A-Z0-9]+)\b/i,
    autostart:
      "Open Acode once after reboot. To keep it eligible for background work, go to Settings → Battery → Background usage limits → Never auto sleeping apps (or Never sleeping apps) → + → Acode → Add.",
    battery:
      "Settings → Apps → Acode → Battery → Unrestricted. On older builds, find Background usage limits under Battery and device care → Battery.",
    debugging:
      "Settings → About phone → Software information → tap Build number seven times. Return to Settings → Developer options.",
  },
] as const;

const DIAGNOSTICS_PATH = ".agents/diagnostics-report.md";
const MCP_BRIDGE_HEALTH_URL = "http://127.0.0.1:8780/healthz";
const SETUP_WIZARD_ITEM_COMMANDS: Record<string, readonly string[]> = {
  adb: ["adb pair <ip>:<pair-port> <code>", "adb connect <ip>:<port>"],
  reconnect: ["sh ~/.acode/sovereign/bootstrap/reconnect-adb.sh"],
  cli: ["opencode --version"],
};

type DoctorView =
  | "Skills"
  | "Prompt packs"
  | "Memory"
  | "MCP Store"
  | "Snippets"
  | "A/B Compare"
  | "Usage & Health"
  | "Setup Wizard"
  | "Tour";

const DOCTOR_VIEWS: readonly DoctorView[] = [
  "Skills",
  "Prompt packs",
  "Memory",
  "MCP Store",
  "Snippets",
  "A/B Compare",
  "Usage & Health",
  "Setup Wizard",
  "Tour",
];

function isLoopbackUrl(url: string | undefined): boolean {
  if (!url) return false;
  return /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(url);
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the selection-based fallback.
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const copied = typeof document.execCommand === "function" && document.execCommand("copy");
    area.remove();
    return Boolean(copied);
  } catch {
    return false;
  }
}

function mcpConfigPrompt(card: McpPresetCard, config: McpPresetCardConfig): string {
  return [
    `Configure the MCP preset "${card.name}" (id: ${card.id}) in mcp.presets.json.`,
    "Use this server entry:",
    "```json",
    JSON.stringify({ [card.id]: { ...config, enabled: true } }, null, 2),
    "```",
    "Then restart the Alpine MCP bridge daemon on 127.0.0.1:8780 and confirm the server starts.",
  ].join("\n");
}

async function pingLocalMcpBridge(card: McpPresetCard): Promise<McpHealthPingResult> {
  const local = card.transport === "stdio-via-alpine-bridge" || isLoopbackUrl(card.url);
  if (!local) {
    return {
      ok: false,
      status: "unreachable",
      message: "Remote MCP endpoint. Confirm the host and port are reachable on your LAN.",
    };
  }
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 2500);
  try {
    const response = await fetch(MCP_BRIDGE_HEALTH_URL, {
      signal: abort.signal,
      cache: "no-store",
    });
    if (!response.ok) {
      return {
        ok: false,
        status: "offline",
        message: `Alpine MCP bridge returned HTTP ${response.status}.`,
      };
    }
    const payload = (await response.json()) as {
      ok?: boolean;
      servers?: Array<{ name?: string; running?: boolean }>;
    };
    if (payload?.ok !== true) {
      return { ok: false, status: "offline", message: "Alpine MCP bridge reported unhealthy." };
    }
    const servers = Array.isArray(payload.servers) ? payload.servers : [];
    if (card.transport === "stdio-via-alpine-bridge") {
      const server = servers.find((entry) => entry.name === card.id);
      if (server?.running) {
        return { ok: true, status: "online", message: "Alpine MCP bridge is running this preset." };
      }
      return {
        ok: false,
        status: "offline",
        message: "Alpine MCP bridge is online; start this preset via device_daemon.",
      };
    }
    return {
      ok: true,
      status: "online",
      message: `Alpine MCP bridge reachable · ${servers.length} servers.`,
    };
  } catch {
    return {
      ok: false,
      status: "offline",
      message: "Local Alpine MCP bridge unreachable on 127.0.0.1:8780.",
    };
  } finally {
    clearTimeout(timer);
  }
}

function modelLabel(model: { name?: string; id?: string } | undefined, fallback: string): string {
  if (!model) return fallback;
  const name = typeof model.name === "string" && model.name.trim() ? model.name.trim() : model.id;
  const id = typeof model.id === "string" ? model.id.trim() : "";
  if (name && id && name !== id) return `${name} (${id})`;
  return name || id || fallback;
}

function compareSide(
  model: { name?: string; id?: string } | undefined,
  label: string,
  unavailable: string,
): AbCompareSide {
  if (!model) {
    return { model: unavailable, response: "", error: unavailable };
  }
  const name = modelLabel(model, label);
  return {
    model: name,
    response: `${label} is ready with ${name}. Run a prompt with each model in chat, then pick the preferred response or merge both here.`,
  };
}

type CompareEndpoint = {
  id?: string;
  name?: string;
  baseUrl?: string;
  models?: readonly string[];
  headers?: Record<string, string>;
};

function compareEndpoints(controller: AgentController): CompareEndpoint[] {
  const settings = controller.state.settings as
    | { customEndpoints?: readonly CompareEndpoint[] }
    | undefined;
  const fromState = (
    controller.state as unknown as { customEndpoints?: readonly CompareEndpoint[] }
  ).customEndpoints;
  const list = settings?.customEndpoints ?? fromState;
  return Array.isArray(list) ? list : [];
}

function buildCompareModels(
  models: readonly {
    id?: string;
    name?: string;
    provider?: string;
    providerId?: string;
    modelId?: string;
  }[],
  endpoints: readonly CompareEndpoint[],
  activeProviderId: string | undefined,
): AbCompareModelOption[] {
  const options: AbCompareModelOption[] = [];
  const seen = new Set<string>();
  const add = (providerId: string, modelId: string, label: string) => {
    const provider = providerId.trim();
    const model = modelId.trim();
    if (!provider || !model) return;
    const key = `${provider}::${model}`;
    if (seen.has(key)) return;
    seen.add(key);
    options.push({
      key,
      label: label.trim() || model,
      providerId: provider,
      modelId: model,
    });
  };
  for (const endpoint of endpoints) {
    const providerId = typeof endpoint.id === "string" ? endpoint.id : "";
    const endpointName =
      typeof endpoint.name === "string" && endpoint.name.trim() ? endpoint.name.trim() : providerId;
    for (const modelId of Array.isArray(endpoint.models) ? endpoint.models : []) {
      if (typeof modelId === "string" && modelId.trim()) {
        add(providerId, modelId, `${endpointName} · ${modelId}`);
      }
    }
  }
  for (const model of models) {
    const providerId =
      typeof model.provider === "string" && model.provider.trim()
        ? model.provider
        : typeof model.providerId === "string" && model.providerId.trim()
          ? model.providerId
          : (activeProviderId ?? "");
    const modelId =
      typeof model.id === "string" && model.id.trim()
        ? model.id
        : typeof model.modelId === "string" && model.modelId.trim()
          ? model.modelId
          : typeof model.name === "string"
            ? model.name
            : "";
    add(providerId, modelId, modelLabel(model, modelId));
  }
  return options;
}

function compareSideFromOption(option: AbCompareModelOption): AbCompareSide {
  return {
    model: option.label,
    response: `Ready to compare ${option.label}. Enter a prompt and choose Run A/B Compare.`,
  };
}

function credentialKeyOf(credential: unknown): string | undefined {
  if (typeof credential === "string") return credential.trim() || undefined;
  if (!credential || typeof credential !== "object") return undefined;
  const record = credential as Record<string, unknown>;
  const candidates =
    record.type === "oauth"
      ? [record.access, record.key, record.apiKey]
      : [record.key, record.apiKey, record.access];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return undefined;
}

async function readProviderCredential(
  controller: AgentController,
  providerId: string,
): Promise<unknown> {
  const store = controller.credentials as unknown as
    | {
        get?: (id: string) => unknown;
        read?: (id: string) => unknown;
      }
    | undefined;
  if (!store) return undefined;
  try {
    if (typeof store.get === "function") return await store.get(providerId);
    if (typeof store.read === "function") return await store.read(providerId);
  } catch {
    return undefined;
  }
  return undefined;
}

function compareErrorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return String(error ?? "Unknown error");
}

function completionErrorText(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const error = (payload as { error?: unknown }).error;
  if (typeof error === "string" && error.trim()) return error.trim();
  if (
    error &&
    typeof error === "object" &&
    typeof (error as { message?: unknown }).message === "string"
  ) {
    return (error as { message: string }).message.trim() || undefined;
  }
  return undefined;
}

function completionText(payload: unknown): string {
  if (!payload || typeof payload !== "object") return "";
  const record = payload as {
    choices?: Array<{ message?: { content?: unknown }; text?: unknown }>;
    output_text?: unknown;
  };
  const first = Array.isArray(record.choices) ? record.choices[0] : undefined;
  const content = first?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (
          part &&
          typeof part === "object" &&
          typeof (part as { text?: unknown }).text === "string"
        ) {
          return (part as { text: string }).text;
        }
        return "";
      })
      .join("");
  }
  if (typeof first?.text === "string") return first.text;
  if (typeof record.output_text === "string") return record.output_text;
  return "";
}

function completionUsage(payload: unknown): {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
} {
  if (!payload || typeof payload !== "object") return {};
  const usage = (payload as { usage?: unknown }).usage;
  if (!usage || typeof usage !== "object") return {};
  const record = usage as Record<string, unknown>;
  const token = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
  const promptTokens = token(record.prompt_tokens) ?? token(record.input_tokens);
  const completionTokens = token(record.completion_tokens) ?? token(record.output_tokens);
  const totalTokens = token(record.total_tokens);
  const parsed: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
  } = {};
  if (promptTokens !== undefined) parsed.promptTokens = promptTokens;
  if (completionTokens !== undefined) parsed.completionTokens = completionTokens;
  if (totalTokens !== undefined) parsed.totalTokens = totalTokens;
  return parsed;
}

async function readCompletionPayload(response: Response): Promise<{
  payload?: unknown;
  rawText: string;
}> {
  if (typeof response.json === "function") {
    try {
      return { payload: await response.json(), rawText: "" };
    } catch {
      // Fall through to text parsing when a mock or proxy only exposes text.
    }
  }
  if (typeof response.text === "function") {
    try {
      const rawText = await response.text();
      try {
        return { payload: rawText ? JSON.parse(rawText) : undefined, rawText };
      } catch {
        return { rawText };
      }
    } catch {
      return { rawText: "" };
    }
  }
  return { rawText: "" };
}

async function runCompareModel(
  controller: AgentController,
  option: AbCompareModelOption,
  prompt: string,
  signal: AbortSignal,
): Promise<AbCompareSide> {
  const base = { model: option.label };
  const headers: Record<string, string> = { "content-type": "application/json" };
  let url: string;
  if (option.providerId === OPENCODE_BRIDGE_PROVIDER_ID) {
    url = `http://127.0.0.1:${OPENCODE_BRIDGE_PORT}/v1/chat/completions`;
    headers["x-opencode-no-rotate"] = "1";
  } else {
    const endpoint = compareEndpoints(controller).find((item) => item.id === option.providerId);
    if (!endpoint) {
      return {
        ...base,
        response: "",
        error: `Unsupported provider "${option.providerId}" for live A/B Compare. Use OpenCode Bridge (opencode-acode) or a configured custom endpoint.`,
      };
    }
    const rawBaseUrl = typeof endpoint.baseUrl === "string" ? endpoint.baseUrl.trim() : "";
    if (!rawBaseUrl) {
      return {
        ...base,
        response: "",
        error: `Custom endpoint "${option.providerId}" has no base URL.`,
      };
    }
    url = `${rawBaseUrl.replace(/\/+$/, "")}/chat/completions`;
    if (endpoint.headers && typeof endpoint.headers === "object") {
      for (const [name, value] of Object.entries(endpoint.headers)) {
        if (typeof value === "string" && value.trim()) headers[name] = value;
      }
    }
    const key = credentialKeyOf(await readProviderCredential(controller, option.providerId));
    if (key) headers.Authorization = `Bearer ${key}`;
  }
  const started = performance.now();
  try {
    const response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: option.modelId,
        messages: [{ role: "user", content: prompt }],
        stream: false,
      }),
      signal,
    });
    const { payload, rawText } = await readCompletionPayload(response);
    const latencyMs = performance.now() - started;
    if (!response.ok) {
      const message =
        completionErrorText(payload) || rawText.trim().slice(0, 200) || `HTTP ${response.status}`;
      return {
        ...base,
        response: "",
        latencyMs,
        error: `HTTP ${response.status}: ${redactSecrets(message)}`,
      };
    }
    const payloadError = completionErrorText(payload);
    if (payloadError) {
      return { ...base, response: "", latencyMs, error: redactSecrets(payloadError) };
    }
    if (payload === undefined) {
      return { ...base, response: "", latencyMs, error: "Response was not valid JSON." };
    }
    return {
      ...base,
      response: completionText(payload),
      latencyMs,
      ...completionUsage(payload),
    };
  } catch (error) {
    const latencyMs = performance.now() - started;
    if (signal.aborted || (error instanceof Error && error.name === "AbortError")) {
      return { ...base, response: "", latencyMs, error: "Cancelled." };
    }
    return {
      ...base,
      response: "",
      latencyMs,
      error: redactSecrets(compareErrorText(error)),
    };
  }
}

type BridgeDiagnosticsModel = {
  id: string;
  status?: string;
  ewmaMs?: number;
  ok?: number;
  fail?: number;
  until?: number;
};

type BridgeAutoRecoveries = {
  networkResets?: number;
  transientRotations?: number;
  contextTrims?: number;
  serviceRestarts?: number;
};

type BridgeDiagnostics = {
  ok?: boolean;
  version?: string;
  egressGeneration?: number;
  egressHash?: string | null;
  lastWorkingModel?: string | null;
  errorCounts?: Record<string, number>;
  lastError?: OpenCodeBridgeHealth["lastError"];
  rankedModels?: BridgeDiagnosticsModel[];
  recentErrors?: unknown[];
  utcResetCountdownMs?: number;
  autoRecoveries?: BridgeAutoRecoveries;
};

function isUsageTimestamp(value: unknown): boolean {
  if (value instanceof Date) return Number.isFinite(value.getTime());
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "string" && value.trim()) return !Number.isNaN(Date.parse(value));
  return false;
}

function looksLikeUsageEvent(value: unknown): value is UsageEventRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.role === "user" || record.role === "system") return false;
  const hasTimestamp = [
    "atMs",
    "tsMs",
    "epochMs",
    "timestamp",
    "at",
    "time",
    "createdAt",
    "ts",
    "recordedAt",
    "date",
    "startedAt",
    "endedAt",
  ].some((key) => isUsageTimestamp(record[key]));
  if (!hasTimestamp) return false;
  const usage = record.usage;
  if (usage && typeof usage === "object" && !Array.isArray(usage)) {
    const bucket = usage as Record<string, unknown>;
    const keys = [
      "input",
      "output",
      "cacheRead",
      "cacheWrite",
      "totalTokens",
      "inputTokens",
      "outputTokens",
      "promptTokens",
      "completionTokens",
      "prompt_tokens",
      "completion_tokens",
      "total",
    ];
    if (keys.some((key) => typeof bucket[key] === "number")) return true;
  }
  return [
    "inputTokens",
    "outputTokens",
    "totalTokens",
    "input",
    "output",
    "promptTokens",
    "completionTokens",
    "prompt_tokens",
    "completion_tokens",
    "tokens",
  ].some((key) => typeof record[key] === "number");
}

function collectUsageEvents(
  value: unknown,
  out: UsageEventRecord[],
  seen: Set<object>,
  depth = 0,
): void {
  if (depth > 5 || !value || typeof value !== "object") return;
  if (seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) collectUsageEvents(item, out, seen, depth + 1);
    return;
  }
  if (looksLikeUsageEvent(value)) {
    out.push(value);
    return;
  }
  const record = value as Record<string, unknown>;
  for (const [key, item] of Object.entries(record)) {
    if (key === "settings" || key === "models" || key === "chats" || key === "commands") continue;
    collectUsageEvents(item, out, seen, depth + 1);
  }
}

function readLocalUsageEvents(controller: AgentController): UsageEventRecord[] {
  const events: UsageEventRecord[] = [];
  const seen = new Set<object>();
  const state = controller?.state as unknown;
  if (state && typeof state === "object") {
    collectUsageEvents(state, events, seen);
    const usage = (state as { usage?: { tokens?: unknown; cost?: unknown } }).usage;
    if (
      events.length === 0 &&
      usage &&
      typeof usage.tokens === "number" &&
      Number.isFinite(usage.tokens) &&
      usage.tokens > 0
    ) {
      events.push({
        timestamp: Date.now(),
        totalTokens: usage.tokens,
        cost: typeof usage.cost === "number" ? usage.cost : undefined,
        model: "session",
        provider: "local",
      });
    }
  }
  const readStorage = (storage: Storage | undefined) => {
    if (!storage) return;
    try {
      for (let index = 0; index < storage.length; index += 1) {
        const key = storage.key(index);
        if (!key || !/(?:usage|budget|message|session|transcript)/i.test(key)) continue;
        const raw = storage.getItem(key);
        if (!raw || raw.length > 2_000_000) continue;
        try {
          collectUsageEvents(JSON.parse(raw) as unknown, events, seen);
        } catch {
          // Ignore non-JSON local records.
        }
      }
    } catch {
      // Storage can be unavailable in restricted hosts.
    }
  };
  try {
    readStorage(globalThis.localStorage);
  } catch {
    // Ignore storage access failures.
  }
  try {
    readStorage(globalThis.sessionStorage);
  } catch {
    // Ignore storage access failures.
  }
  return events;
}

function healthPill(status?: string): {
  key: "ready" | "slow" | "cooldown" | "stalled";
  label: string;
} {
  const value = String(status ?? "")
    .trim()
    .toLowerCase();
  if (value === "slow") return { key: "slow", label: "Slow" };
  if (value === "cooldown" || value === "cooling" || value.includes("quota"))
    return { key: "cooldown", label: "Cooldown" };
  if (
    value === "" ||
    value === "healthy" ||
    value === "ready" ||
    value === "ok" ||
    value === "untested"
  )
    return { key: "ready", label: "Ready" };
  return { key: "stalled", label: "Stalled" };
}

function bridgeModelResetText(until: number | undefined): string {
  if (typeof until !== "number" || !Number.isFinite(until) || until <= 0) return "—";
  const now = Date.now();
  const remaining = until > 1_000_000_000_000 ? Math.max(0, until - now) : until;
  return formatUtcResetCountdown(now, remaining);
}

function recentBridgeErrorText(item: unknown): string {
  if (typeof item === "string") return redactSecrets(item);
  if (item && typeof item === "object") {
    const record = item as Record<string, unknown>;
    const message =
      firstString(record.message, record.error, record.detail) ?? JSON.stringify(record);
    const prefix = [record.at, record.kind, record.status, record.model]
      .filter((value) => (typeof value === "string" && value.trim()) || typeof value === "number")
      .join(" ");
    return redactSecrets(prefix ? `${prefix} ${message}` : message);
  }
  return redactSecrets(String(item ?? ""));
}

function parseBridgeDiagnostics(payload: unknown): BridgeDiagnostics | undefined {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  return payload as BridgeDiagnostics;
}

function mergeBridgeDiagnostics(
  bridge: BridgeHealthDetails | undefined,
  diagnostics: BridgeDiagnostics,
): BridgeHealthDetails {
  const models = Array.isArray(diagnostics.rankedModels) ? diagnostics.rankedModels : [];
  const next: BridgeHealthDetails = bridge
    ? { ...bridge }
    : { ok: diagnostics.ok !== false, models: models.map((model) => model.id) };
  if (diagnostics.version && !next.version) next.version = diagnostics.version;
  if (diagnostics.rankedModels !== undefined) next.rankedModels = diagnostics.rankedModels;
  if (diagnostics.errorCounts !== undefined) next.errorCounts = diagnostics.errorCounts;
  if (diagnostics.lastError !== undefined) next.lastError = diagnostics.lastError;
  if (finiteNumber(diagnostics.egressGeneration) !== undefined)
    next.egressGeneration = diagnostics.egressGeneration;
  if (diagnostics.egressHash !== undefined) next.egressHash = diagnostics.egressHash;
  if (diagnostics.lastWorkingModel !== undefined)
    next.lastWorkingModel = diagnostics.lastWorkingModel;
  if (diagnostics.autoRecoveries !== undefined) next.autoRecoveries = diagnostics.autoRecoveries;
  if (models.length) {
    const statusOf = (model: BridgeDiagnosticsModel) => String(model.status ?? "").toLowerCase();
    next.healthyCount = models.filter((model) =>
      /^(?:healthy|ready|ok)$/.test(statusOf(model)),
    ).length;
    next.slowCount = models.filter((model) => statusOf(model) === "slow").length;
    next.cooldownCount = models.filter((model) => statusOf(model) === "cooldown").length;
    const upcoming = models
      .map((model) => finiteNumber(model.until))
      .filter((until): until is number => until !== undefined && until > Date.now());
    if (upcoming.length) next.nextResetMs = Math.min(...upcoming) - Date.now();
    if (!Array.isArray(next.models) || next.models.length === 0) {
      next.models = models.map((model) => model.id);
    }
  }
  return next;
}

function UsageHealthTab({
  controller,
  bridge,
  diagnostics,
  diagnosticsLoading,
  diagnosticsError,
  onResetCooldowns,
}: {
  controller: AgentController;
  bridge?: BridgeHealthDetails;
  diagnostics?: BridgeDiagnostics;
  diagnosticsLoading: boolean;
  diagnosticsError: string;
  onResetCooldowns: () => Promise<void>;
}) {
  const [usageWindow, setUsageWindow] = useState<UsageWindow>("24h");
  const [resetting, setResetting] = useState(false);
  const [routes, setRoutes] = useState<RouteHealthViewEntry[]>([]);
  const [bridgeReadiness, setBridgeReadiness] = useState<BridgeReadiness>();
  const [routesLoading, setRoutesLoading] = useState(false);
  const [routesError, setRoutesError] = useState("");
  const [routesResetting, setRoutesResetting] = useState(false);
  const routesRequest = useRef(0);
  const loadRoutes = useCallback(
    async (refreshReadiness = false): Promise<void> => {
      const request = ++routesRequest.current;
      setRoutesLoading(true);
      setRoutesError("");
      try {
        const [routeResult, readinessResult] = await Promise.allSettled([
          controller.getRouteHealthView(),
          controller.getBridgeReadiness(refreshReadiness),
        ]);
        if (routesRequest.current !== request) return;
        const errors: string[] = [];
        if (routeResult.status === "fulfilled") {
          setRoutes(Array.isArray(routeResult.value) ? routeResult.value : []);
        } else {
          errors.push(routeErrorText(routeResult.reason));
        }
        if (readinessResult.status === "fulfilled") {
          setBridgeReadiness(readinessResult.value);
        } else {
          setBridgeReadiness(undefined);
          errors.push(routeErrorText(readinessResult.reason));
        }
        setRoutesError(errors.filter(Boolean).join(" · "));
      } catch (error) {
        if (routesRequest.current === request) setRoutesError(routeErrorText(error));
      } finally {
        if (routesRequest.current === request) setRoutesLoading(false);
      }
    },
    [controller],
  );
  useEffect(() => {
    void loadRoutes(false);
    return () => {
      routesRequest.current += 1;
    };
  }, [loadRoutes]);
  const runRouteReset = async () => {
    if (routesResetting || routesLoading) return;
    setRoutesResetting(true);
    let resetError = "";
    try {
      await controller.resetRouteHealth();
    } catch (error) {
      resetError = routeErrorText(error);
    } finally {
      setRoutesResetting(false);
    }
    await loadRoutes(false);
    if (resetError) setRoutesError(resetError);
  };
  const events = readLocalUsageEvents(controller);
  const summary = computeUsageSummary(events, usageWindow, Date.now());
  const errorCounts = diagnostics?.errorCounts ?? bridge?.errorCounts ?? {};
  const errorEntries = Object.entries(errorCounts).filter(
    ([, count]) => typeof count === "number" && count > 0,
  );
  const rankedModels = diagnostics?.rankedModels ?? bridge?.rankedModels ?? [];
  const recentErrors = Array.isArray(diagnostics?.recentErrors) ? diagnostics.recentErrors : [];
  const autoRecoveries = diagnostics?.autoRecoveries ?? bridge?.autoRecoveries;
  const recoveryCounters: Array<[string, number | undefined]> = [
    ["Network resets", autoRecoveries?.networkResets],
    ["Transient rotations", autoRecoveries?.transientRotations],
    ["Context trims", autoRecoveries?.contextTrims],
    ["Service restarts", autoRecoveries?.serviceRestarts],
  ];
  let recoveryLog: AutoRecoveryLogEntry[] = [];
  try {
    const capable = controller as unknown as {
      getAutoRecoveryLog?: () => AutoRecoveryLogEntry[];
    };
    const entries =
      typeof capable.getAutoRecoveryLog === "function"
        ? capable.getAutoRecoveryLog()
        : getAutoRecoveryLog();
    if (Array.isArray(entries)) recoveryLog = entries.slice(-5).reverse();
  } catch {
    recoveryLog = [];
  }
  const globalResetMs =
    finiteNumber(diagnostics?.utcResetCountdownMs) ?? finiteNumber(bridge?.nextResetMs);
  const runReset = async () => {
    if (resetting) return;
    setResetting(true);
    try {
      await onResetCooldowns();
    } finally {
      setResetting(false);
    }
  };
  return (
    <section class="usage-health-tab usage-health-panel">
      <div class="usage-health-head">
        <div>
          <h3>Usage & Health</h3>
          <p class="usage-health-subtitle">
            Local token analytics and live OpenCode Bridge model health.
          </p>
        </div>
        <div class="usage-window-pills" role="group" aria-label="Usage window">
          {(["24h", "7d", "30d", "all"] as const).map((item) => (
            <button
              type="button"
              key={item}
              class="usage-window-pill"
              aria-pressed={usageWindow === item}
              onClick={() => setUsageWindow(item)}
            >
              {item === "all" ? "All" : item}
            </button>
          ))}
        </div>
      </div>
      {events.length === 0 ? (
        <p class="usage-health-empty">No local usage records yet.</p>
      ) : (
        <>
          <div class="usage-kpi-grid" role="list">
            <div class="usage-kpi-card" role="listitem">
              <span class="usage-kpi-label">Total tokens</span>
              <strong>{summary.totalTokens.toLocaleString()}</strong>
            </div>
            <div class="usage-kpi-card" role="listitem">
              <span class="usage-kpi-label">Input / Output</span>
              <strong>
                {summary.inputTokens.toLocaleString()} / {summary.outputTokens.toLocaleString()}
              </strong>
            </div>
            <div class="usage-kpi-card" role="listitem">
              <span class="usage-kpi-label">Cache hit rate</span>
              <strong>{(summary.cacheHitRate * 100).toFixed(1)}%</strong>
            </div>
            <div class="usage-kpi-card" role="listitem">
              <span class="usage-kpi-label">Avg speed</span>
              <strong>
                {summary.avgTokensPerSecond !== undefined
                  ? `${summary.avgTokensPerSecond.toFixed(1)} tok/s`
                  : "—"}
              </strong>
            </div>
            <div class="usage-kpi-card" role="listitem">
              <span class="usage-kpi-label">Streak</span>
              <strong>
                {summary.streakDays} day{summary.streakDays === 1 ? "" : "s"}
              </strong>
            </div>
            <div class="usage-kpi-card" role="listitem">
              <span class="usage-kpi-label">Peak hour</span>
              <strong>
                {summary.peakHour !== undefined
                  ? `${String(summary.peakHour).padStart(2, "0")}:00`
                  : "—"}
              </strong>
            </div>
          </div>
          {summary.byModel.length > 0 && (
            <div class="usage-health-models">
              <h4>Models</h4>
              <ul>
                {summary.byModel.slice(0, 8).map((model) => (
                  <li key={`${model.providerId ?? ""}::${model.modelId}`}>
                    <code>{model.modelId}</code>
                    <span>{model.totalTokens.toLocaleString()} tokens</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
      <div class="route-health-panel" role="region" aria-label={t("routes.title")}>
        <div class="route-health-head">
          <div>
            <h4>{t("routes.title")}</h4>
            <p class="route-health-hint">{t("routes.hint")}</p>
          </div>
          <div class="route-health-actions">
            <button
              type="button"
              class="sovereign-chip route-health-refresh"
              disabled={routesLoading || routesResetting}
              onClick={() => void loadRoutes(true)}
            >
              {t("routes.refresh")}
            </button>
            <button
              type="button"
              class="sovereign-chip route-health-reset"
              disabled={routesLoading || routesResetting}
              onClick={() => void runRouteReset()}
            >
              {t("routes.resetHealth")}
            </button>
          </div>
        </div>
        {routesLoading && (
          <p class="route-health-status" role="status">
            {t("routes.loading")}
          </p>
        )}
        {routesError && (
          <p class="route-health-status route-health-error" role="status">
            {routesError}
          </p>
        )}
        {bridgeReadiness && !bridgeReadiness.ok && (
          <p
            class="route-health-bridge"
            role="status"
            data-bridge-code={bridgeReadiness.code}
          >
            {t("routes.bridgeReason", { reason: bridgeReadinessText(bridgeReadiness) })}
          </p>
        )}
        {!routesLoading && routes.length === 0 ? (
          <p class="route-health-empty">{t("routes.empty")}</p>
        ) : routes.length > 0 ? (
          <ul class="route-health-list" aria-label={t("routes.title")}>
            {routes.map((entry, index) => {
              const providerId = redactRouteText(entry.providerId || "unknown");
              const modelId = redactRouteText(entry.modelId || "unknown");
              const freeLabel =
                entry.free === true
                  ? t("routes.free")
                  : entry.free === false
                    ? t("routes.paid")
                    : "—";
              const until = finiteNumber(entry.quarantinedUntilMs);
              const coolingDown = until !== undefined && until > Date.now();
              const failures = finiteNumber(entry.failures);
              const isBridgeRoute = entry.providerId === OPENCODE_BRIDGE_PROVIDER_ID;
              const showBridgeReason =
                bridgeReadiness !== undefined && (isBridgeRoute || !bridgeReadiness.ok);
              return (
                <li
                  class="route-health-row"
                  key={entry.key || `${providerId}::${modelId}::${index}`}
                  data-status={coolingDown ? "quarantined" : "ready"}
                >
                  <div class="route-health-row-head">
                    <code class="route-health-id">
                      {providerId} / {modelId}
                    </code>
                    <span class="route-health-pills">
                      <span class="route-health-pill" data-kind="cost">
                        {freeLabel}
                      </span>
                      <span
                        class="health-pill"
                        data-status={coolingDown ? "cooldown" : "ready"}
                      >
                        {coolingDown ? t("routes.quarantined") : t("routes.ready")}
                      </span>
                    </span>
                  </div>
                  <div class="route-health-meta">
                    <span>{t("routes.failures", { count: failures ?? 0 })}</span>
                    <span>
                      {t("routes.lastFailure", {
                        kind: entry.lastFailureKind
                          ? redactRouteText(entry.lastFailureKind)
                          : "—",
                      })}
                    </span>
                    <span>
                      {t("routes.lastSuccess", {
                        time: shortRouteTime(entry.lastSuccessAt),
                      })}
                    </span>
                    <span>
                      {t("routes.nextTry", {
                        time: shortRouteTime(coolingDown ? until : undefined),
                      })}
                    </span>
                  </div>
                  {showBridgeReason && bridgeReadiness && (
                    <p class="route-health-bridge-reason">
                      {t("routes.bridgeReason", {
                        reason: bridgeReadinessText(bridgeReadiness),
                      })}
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
        ) : null}
      </div>
      <div class="usage-health-matrix">
        <div class="usage-health-matrix-head">
          <div>
            <h4>Model Health Matrix</h4>
            {finiteNumber(diagnostics?.egressGeneration) !== undefined && (
              <small class="usage-health-egress">
                egress gen {diagnostics!.egressGeneration}
                {diagnostics?.lastWorkingModel
                  ? ` · last working ${redactSecrets(diagnostics.lastWorkingModel)}`
                  : ""}
              </small>
            )}
            {globalResetMs !== undefined && globalResetMs > 0 && (
              <small class="usage-health-reset-countdown">
                {formatUtcResetCountdown(Date.now(), globalResetMs)}
              </small>
            )}
          </div>
          <button
            type="button"
            class="sovereign-chip usage-health-reset"
            disabled={resetting}
            onClick={() => void runReset()}
          >
            Reset Cooldowns & Re-check Network
          </button>
        </div>
        {diagnosticsLoading && <p class="usage-health-status">Loading diagnostics…</p>}
        {diagnosticsError && (
          <p class="usage-health-status" role="status">
            {redactSecrets(diagnosticsError)}
          </p>
        )}
        <div class="model-health-table" role="table" aria-label="Model health matrix">
          <div class="model-health-header" role="row">
            <span role="columnheader">Model</span>
            <span role="columnheader">Status</span>
            <span role="columnheader">EWMA</span>
            <span role="columnheader">OK / Fail</span>
            <span role="columnheader">UTC reset</span>
          </div>
          {rankedModels.length === 0 ? (
            <div class="model-health-empty" role="row">
              <span>No bridge model health reported yet.</span>
            </div>
          ) : (
            rankedModels.map((model) => {
              const pill = healthPill(model.status);
              const resetText =
                bridgeModelResetText(model.until) !== "—"
                  ? bridgeModelResetText(model.until)
                  : pill.key === "cooldown" && globalResetMs !== undefined && globalResetMs > 0
                    ? formatUtcResetCountdown(Date.now(), globalResetMs)
                    : "—";
              return (
                <div class="model-health-row" role="row" key={model.id} data-status={pill.key}>
                  <code class="model-health-id" role="cell">
                    {redactSecrets(String(model.id ?? "unknown"))}
                  </code>
                  <span role="cell">
                    <span class="health-pill" data-status={pill.key}>
                      {pill.label}
                    </span>
                  </span>
                  <span role="cell">
                    {finiteNumber(model.ewmaMs) !== undefined
                      ? `${Math.round(model.ewmaMs!)} ms`
                      : "—"}
                  </span>
                  <span role="cell">
                    {finiteNumber(model.ok) ?? 0} ok / {finiteNumber(model.fail) ?? 0} fail
                  </span>
                  <span role="cell">{resetText}</span>
                </div>
              );
            })
          )}
        </div>
        {errorEntries.length > 0 && (
          <div class="usage-health-chips" aria-label="Bridge error counts">
            {errorEntries.map(([kind, count]) => (
              <span class="usage-health-chip" key={kind}>
                <b>{kind}</b> {count}
              </span>
            ))}
          </div>
        )}
        <div class="usage-health-errors">
          <h4>Recent errors</h4>
          {recentErrors.length === 0 ? (
            <p class="usage-health-status">No recent bridge errors.</p>
          ) : (
            <ul>
              {recentErrors.map((item, index) => (
                <li key={index}>{recentBridgeErrorText(item)}</li>
              ))}
            </ul>
          )}
        </div>
        <div class="usage-health-auto-recovery">
          <h4>Auto-Recovery Activity</h4>
          <div class="usage-health-chips" aria-label="Auto-recovery counters">
            {recoveryCounters.map(([label, count]) => (
              <span class="usage-health-chip" key={label}>
                <b>{label}</b> {finiteNumber(count) ?? 0}
              </span>
            ))}
          </div>
          {recoveryLog.length === 0 ? (
            <p class="usage-health-status">No recent auto-recovery entries.</p>
          ) : (
            <ul>
              {recoveryLog.map((entry, index) => {
                const when = finiteNumber(entry.timestamp)
                  ? new Date(entry.timestamp).toISOString()
                  : "";
                const action = redactSecrets(String(entry.action ?? "stop"));
                const detail = redactSecrets(String(entry.detail ?? entry.reason ?? ""));
                return (
                  <li key={index}>
                    {when ? `${when} · ` : ""}
                    <b>{action}</b>
                    {detail ? ` · ${detail}` : ""}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </section>
  );
}

export function DeviceDoctorSheet({
  controller,
  onClose,
  getBootSnapshot = localBootSnapshot,
  onInsertPrompt,
}: {
  controller: AgentController;
  onClose: () => void;
  getBootSnapshot?: typeof localBootSnapshot;
  onInsertPrompt?: (prompt: string) => void;
}) {
  const userAgent = navigator.userAgent;
  const [oem, setOem] = useState(OEM_GUIDES.findIndex((guide) => guide.hint.test(userAgent)));
  const [bridge, setBridge] = useState<BridgeHealthDetails>();
  const [bridgeReadiness, setBridgeReadiness] = useState<BridgeReadiness>();
  const [readinessLoading, setReadinessLoading] = useState(false);
  const [readinessError, setReadinessError] = useState("");
  const [routeHealth, setRouteHealth] = useState<RouteHealthViewEntry[]>([]);
  const readinessRequest = useRef(0);
  const [diagnostics, setDiagnostics] = useState<BridgeDiagnostics>();
  const [diagnosticsLoading, setDiagnosticsLoading] = useState(false);
  const [diagnosticsError, setDiagnosticsError] = useState("");
  const [refreshing, setRefreshing] = useState(true);
  const [deviceStatus, setDeviceStatus] = useState("");
  const [checking, setChecking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveStatus, setSaveStatus] = useState("");
  const [view, setView] = useState<DoctorView>();
  const [feedback, setFeedback] = useState("");
  const [comparePrompt, setComparePrompt] = useState("");
  const [selectedA, setSelectedA] = useState("");
  const [selectedB, setSelectedB] = useState("");
  const [compareRunning, setCompareRunning] = useState(false);
  const [compareA, setCompareA] = useState<AbCompareSide>();
  const [compareB, setCompareB] = useState<AbCompareSide>();
  const feedbackNote = useRef("");
  const compareAbort = useRef<AbortController | null>(null);
  const readMemory = useCallback(
    (path: string) => controller.readWorkspaceText(path, true),
    [controller],
  );
  const boot = getBootSnapshot();
  const guide = OEM_GUIDES[oem];
  const models = Array.isArray(controller.state.models) ? controller.state.models : [];
  const activeProviderId =
    typeof controller.state.settings?.providerId === "string"
      ? controller.state.settings.providerId
      : undefined;
  const compareModels = buildCompareModels(models, compareEndpoints(controller), activeProviderId);
  const selectedKeyA = compareModels.some((item) => item.key === selectedA)
    ? selectedA
    : (compareModels[0]?.key ?? "");
  const selectedKeyB = compareModels.some((item) => item.key === selectedB)
    ? selectedB
    : (compareModels[1]?.key ?? compareModels[0]?.key ?? "");
  const selectedModelA = compareModels.find((item) => item.key === selectedKeyA);
  const selectedModelB = compareModels.find((item) => item.key === selectedKeyB);
  const notify = useCallback((message: string) => {
    const text = redactSecrets(message);
    const note = feedbackNote.current;
    feedbackNote.current = "";
    setFeedback(note ? `${text} ${note}` : text);
  }, []);
  const cancelCompare = useCallback(() => {
    const active = compareAbort.current;
    compareAbort.current = null;
    active?.abort();
    setCompareRunning(false);
  }, []);

  const installMcpPreset = async (card: McpPresetCard, config: McpPresetCardConfig) => {
    const json = JSON.stringify({ [card.id]: { ...config, enabled: true } }, null, 2);
    const copied = await copyText(json);
    if (onInsertPrompt) {
      onInsertPrompt(mcpConfigPrompt(card, config));
      feedbackNote.current = copied
        ? `Copied ${card.name} config JSON and inserted a setup prompt into chat.`
        : `Inserted a setup prompt for ${card.name} into chat.`;
      return;
    }
    feedbackNote.current = copied
      ? `Copied ${card.name} config JSON to the clipboard.`
      : `Clipboard unavailable. Paste this config into mcp.presets.json: ${json}`;
  };

  const configureMcpPreset = async (card: McpPresetCard, config: McpPresetCardConfig) => {
    if (onInsertPrompt) {
      onInsertPrompt(mcpConfigPrompt(card, config));
      feedbackNote.current = `Configuration prompt for ${card.name} inserted into chat.`;
      return;
    }
    const json = JSON.stringify({ [card.id]: { ...config, enabled: true } }, null, 2);
    const copied = await copyText(json);
    feedbackNote.current = copied
      ? `Copied ${card.name} config JSON to the clipboard.`
      : `Clipboard unavailable. Paste this config into mcp.presets.json: ${json}`;
  };

  const loadDiagnostics = useCallback(async (): Promise<BridgeDiagnostics | undefined> => {
    setDiagnosticsLoading(true);
    setDiagnosticsError("");
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 3500);
    try {
      const response = await fetch(OPENCODE_BRIDGE_DIAGNOSTICS_URL, {
        method: "GET",
        cache: "no-store",
        signal: abort.signal,
      });
      if (response.ok === false) {
        throw new Error(`Diagnostics returned HTTP ${response.status}.`);
      }
      const payload = parseBridgeDiagnostics(await response.json());
      if (!payload) throw new Error("Diagnostics response was not valid JSON.");
      setDiagnostics(payload);
      return payload;
    } catch (error) {
      setDiagnosticsError(
        error instanceof Error && error.name === "AbortError"
          ? "Diagnostics request timed out."
          : redactSecrets(error instanceof Error ? error.message : String(error)),
      );
      return undefined;
    } finally {
      clearTimeout(timer);
      setDiagnosticsLoading(false);
    }
  }, []);

  const loadReadiness = useCallback(
    async (refreshCheck = true): Promise<void> => {
      const request = ++readinessRequest.current;
      setReadinessLoading(true);
      setReadinessError("");
      try {
        const result = await controller.getBridgeReadiness(refreshCheck);
        if (readinessRequest.current !== request) return;
        setBridgeReadiness(result);
      } catch (error) {
        if (readinessRequest.current !== request) return;
        setReadinessError(routeErrorText(error));
      } finally {
        if (readinessRequest.current === request) setReadinessLoading(false);
      }
    },
    [controller],
  );
  const loadRouteHealthView = useCallback(async (): Promise<void> => {
    try {
      const entries = await controller.getRouteHealthView();
      if (Array.isArray(entries)) setRouteHealth(entries);
    } catch {
      // Keep the previous route-health snapshot when the shared store is unavailable.
    }
  }, [controller]);

  useEffect(() => {
    let active = true;
    void controller.getOpenCodeBridgeHealth().then((health) => {
      if (!active) return;
      setBridge(health);
      setRefreshing(false);
    });
    void loadReadiness(true);
    void loadRouteHealthView();
    return () => {
      active = false;
      readinessRequest.current += 1;
    };
  }, [controller, loadReadiness, loadRouteHealthView]);
  useEffect(() => {
    if (view === "Usage & Health") void loadDiagnostics();
  }, [view, loadDiagnostics]);
  useEffect(
    () => () => {
      compareAbort.current?.abort();
      compareAbort.current = null;
    },
    [],
  );
  useEffect(() => {
    if (view === "A/B Compare") return;
    const active = compareAbort.current;
    compareAbort.current = null;
    active?.abort();
    setCompareRunning(false);
  }, [view]);

  const refresh = async () => {
    setRefreshing(true);
    setBridge(undefined);
    try {
      const [health] = await Promise.all([
        Promise.resolve()
          .then(() => controller.getOpenCodeBridgeHealth())
          .catch(() => undefined),
        loadReadiness(true),
        loadRouteHealthView(),
      ]);
      if (health) setBridge(health);
    } finally {
      setRefreshing(false);
    }
  };
  const checkAdb = async () => {
    setChecking(true);
    try {
      setDeviceStatus(redactSecrets(await controller.checkDeviceDoctor()));
    } catch (error) {
      setDeviceStatus(redactSecrets(error instanceof Error ? error.message : String(error)));
    } finally {
      setChecking(false);
    }
  };
  const runFullCheck = async () => {
    await Promise.allSettled([refresh(), checkAdb()]);
  };
  const runDiagnosticProbe = async () => {
    const result = await loadDiagnostics();
    if (result) {
      setBridge((previous) => mergeBridgeDiagnostics(previous, result));
      notify("Diagnostic probe completed.");
    } else {
      notify("Diagnostic probe unavailable on port 8781.");
    }
  };
  const resetCooldowns = async () => {
    let ok = false;
    const capable = controller as unknown as {
      resetOpenCodeBridgeHealth?: (options?: { restart?: boolean }) => Promise<boolean>;
    };
    if (typeof capable.resetOpenCodeBridgeHealth === "function") {
      try {
        ok = await capable.resetOpenCodeBridgeHealth({ restart: true });
      } catch {
        ok = false;
      }
    }
    await Promise.allSettled([refresh(), loadDiagnostics()]);
    notify(
      ok
        ? "Cooldowns reset. Bridge health and network re-checked."
        : "Open a Terminal-backed folder to reset bridge health.",
    );
  };
  const copySetupCommand = async (command: string) => {
    const copied = await copyText(command);
    notify(
      copied
        ? "Setup command copied to the clipboard."
        : `Clipboard unavailable. Copy this command manually: ${command}`,
    );
  };
  const runCompare = async () => {
    const text = comparePrompt.trim();
    if (!text) {
      notify("Enter a prompt to compare both models.");
      return;
    }
    if (!selectedModelA || !selectedModelB) {
      notify("Select Model A and Model B before running the comparison.");
      return;
    }
    compareAbort.current?.abort();
    const abort = new AbortController();
    compareAbort.current = abort;
    setCompareRunning(true);
    const [resultA, resultB] = await Promise.allSettled([
      runCompareModel(controller, selectedModelA, text, abort.signal),
      runCompareModel(controller, selectedModelB, text, abort.signal),
    ]);
    if (abort.signal.aborted || compareAbort.current !== abort) return;
    compareAbort.current = null;
    setCompareRunning(false);
    const settle = (
      result: PromiseSettledResult<AbCompareSide>,
      option: AbCompareModelOption,
    ): AbCompareSide =>
      result.status === "fulfilled"
        ? result.value
        : {
            model: option.label,
            response: "",
            error: redactSecrets(compareErrorText(result.reason)),
          };
    setCompareA(settle(resultA, selectedModelA));
    setCompareB(settle(resultB, selectedModelB));
  };
  const report = () => {
    const { providerId, modelId } = controller.state.settings;
    let recoveryLog: AutoRecoveryLogEntry[] = [];
    try {
      const capable = controller as unknown as {
        getAutoRecoveryLog?: () => AutoRecoveryLogEntry[];
      };
      const entries =
        typeof capable.getAutoRecoveryLog === "function"
          ? capable.getAutoRecoveryLog()
          : getAutoRecoveryLog();
      if (Array.isArray(entries)) recoveryLog = entries;
    } catch {
      recoveryLog = [];
    }
    return buildDiagnosticsReport({
      timestamp: new Date().toISOString(),
      boot: getBootSnapshot(),
      providerId,
      modelId,
      settings: sovereignSettings().value,
      bridge,
      deviceStatus,
      userAgent,
      recoveryLog,
      routeHealth,
      ...(bridgeReadiness ? { bridgeReadiness } : {}),
    });
  };
  const save = async () => {
    setSaving(true);
    setSaveStatus("");
    try {
      const target = await controller.writeWorkspaceText(DIAGNOSTICS_PATH, report());
      setSaveStatus(
        target === "buffer"
          ? "Report updated in the editor. Save the open tab to write it to disk."
          : "Diagnostics report saved.",
      );
    } catch (error) {
      setSaveStatus(redactSecrets(error instanceof Error ? error.message : String(error)));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Sheet class="sovereign-opencode" onClose={onClose}>
      {() => (
        <>
          <header class="sheet-header">
            <h2>Device Doctor</h2>
          </header>
          <div class="oc-body device-doctor">
            <nav
              class="prompt-pack device-doctor-tabs"
              aria-label="Workspace panels"
              style={{ flexWrap: "wrap" }}
            >
              {DOCTOR_VIEWS.map((item) => (
                <button
                  type="button"
                  key={item}
                  class="sovereign-chip"
                  aria-pressed={view === item}
                  disabled={(item === "Skills" || item === "Memory") && !controller.state.workspace}
                  onClick={() => {
                    if (view === "A/B Compare" && item !== view) cancelCompare();
                    setView(view === item ? undefined : item);
                  }}
                >
                  {item}
                </button>
              ))}
            </nav>
            {feedback && (
              <p class="device-doctor-feedback" role="status">
                {feedback}
              </p>
            )}
            {view === "Skills" && (
              <SkillBrowser
                skills={controller.skillCards()}
                onToggle={(name, enabled) => controller.setSkillEnabled(name, enabled)}
              />
            )}
            {view === "Prompt packs" &&
              (onInsertPrompt ? (
                <PromptPackPicker
                  custom={controller.state.commands
                    .filter(({ source }) => source === "prompt")
                    .map(({ name }) => name)}
                  onPick={(prompt) => {
                    onClose();
                    onInsertPrompt(prompt);
                  }}
                />
              ) : (
                <p class="sheet-empty">Open the chat composer to insert a prompt pack.</p>
              ))}
            {view === "Memory" && (
              <MemoryEditor
                read={readMemory}
                save={(path, text) => controller.writeWorkspaceText(path, text)}
              />
            )}
            {view === "MCP Store" && (
              <McpPresetStore
                onInstall={installMcpPreset}
                onConfigure={configureMcpPreset}
                onHealthPing={pingLocalMcpBridge}
                onToast={notify}
              />
            )}
            {view === "Snippets" && (
              <SnippetVault
                onUse={
                  onInsertPrompt
                    ? (command, snippet) => {
                        onInsertPrompt(command);
                        notify(`Inserted "${snippet.title}" into chat.`);
                        onClose();
                      }
                    : undefined
                }
                onToast={notify}
              />
            )}
            {view === "A/B Compare" && (
              <AbCompareModal
                prompt={comparePrompt}
                a={
                  compareA ??
                  (selectedModelA
                    ? compareSideFromOption(selectedModelA)
                    : compareSide(models[0], "Model A", "No model configured"))
                }
                b={
                  compareB ??
                  (selectedModelB
                    ? compareSideFromOption(selectedModelB)
                    : compareSide(
                        models[1],
                        "Model B",
                        models.length > 0 ? "Only one model configured" : "No model configured",
                      ))
                }
                availableModels={compareModels}
                selectedA={selectedKeyA}
                selectedB={selectedKeyB}
                onSelectA={(key) => {
                  setSelectedA(key);
                  setCompareA(undefined);
                }}
                onSelectB={(key) => {
                  setSelectedB(key);
                  setCompareB(undefined);
                }}
                onPromptChange={setComparePrompt}
                onRunCompare={compareModels.length > 0 ? () => void runCompare() : undefined}
                onCancelCompare={cancelCompare}
                running={compareRunning}
                onPick={(choice, side) => {
                  setView(undefined);
                  const text = side.response.trim();
                  if (!text) {
                    notify(`Picked ${choice.toUpperCase()} has no response to insert.`);
                    return;
                  }
                  if (onInsertPrompt) {
                    onInsertPrompt(text);
                    notify(`Inserted ${choice.toUpperCase()} response into chat.`);
                    onClose();
                    return;
                  }
                  void copyText(text).then((copied) => {
                    notify(
                      copied
                        ? `Copied ${choice.toUpperCase()} response to the clipboard.`
                        : `Clipboard unavailable. ${choice.toUpperCase()} response: ${text}`,
                    );
                  });
                }}
                onMerge={(merged) => {
                  const text = merged.trim();
                  if (!text) {
                    notify("Merged response is empty.");
                    return;
                  }
                  setView(undefined);
                  if (onInsertPrompt) {
                    onInsertPrompt(text);
                    notify("Inserted merged response into chat.");
                    onClose();
                    return;
                  }
                  void copyText(text).then((copied) => {
                    notify(
                      copied
                        ? "Merged response copied."
                        : "Clipboard unavailable; copy the merged response manually.",
                    );
                  });
                }}
                onClose={() => {
                  cancelCompare();
                  setView(undefined);
                }}
              />
            )}
            {view === "Usage & Health" && (
              <UsageHealthTab
                controller={controller}
                bridge={bridge}
                diagnostics={diagnostics}
                diagnosticsLoading={diagnosticsLoading}
                diagnosticsError={diagnosticsError}
                onResetCooldowns={resetCooldowns}
              />
            )}
            {view === "Setup Wizard" && (
              <section class="setup-wizard">
                <div class="diagnostics-row">
                  <h3>Setup Wizard</h3>
                  <button
                    type="button"
                    class="sovereign-chip setup-wizard-run"
                    onClick={() => void runFullCheck()}
                  >
                    Run Full Check
                  </button>
                  <button
                    type="button"
                    class="sovereign-chip setup-wizard-probe"
                    disabled={diagnosticsLoading}
                    onClick={() => void runDiagnosticProbe()}
                  >
                    Run Diagnostic Probe
                  </button>
                </div>
                <ul class="setup-wizard-list">
                  {evaluateSetupChecklist(bridge, deviceStatus).map((item) => {
                    const commands = SETUP_WIZARD_ITEM_COMMANDS[item.id] ?? [];
                    return (
                      <li
                        class="setup-wizard-item"
                        key={item.id}
                        data-setup-id={item.id}
                        data-status={item.status}
                      >
                        <div class="setup-wizard-head">
                          <strong>{item.label}</strong>
                          <span class="setup-wizard-badge" data-status={item.status}>
                            {item.status === "ok"
                              ? "OK"
                              : item.status === "warn"
                                ? "Needs attention"
                                : item.status === "fail"
                                  ? "Failed"
                                  : "Not checked"}
                          </span>
                        </div>
                        <p>{item.detail}</p>
                        {commands.map((command) => (
                          <div class="setup-wizard-command" key={command}>
                            <code
                              class="setup-wizard-cmd"
                              title="Copy command"
                              onClick={() => void copySetupCommand(command)}
                            >
                              {command}
                            </code>
                            <button
                              type="button"
                              class="sovereign-chip setup-wizard-copy"
                              aria-label={`Copy command ${command}`}
                              onClick={() => void copySetupCommand(command)}
                            >
                              Copy
                            </button>
                          </div>
                        ))}
                      </li>
                    );
                  })}
                </ul>
              </section>
            )}
            {view === "Tour" && (
              <FirstRunTour
                force
                onDone={() => {
                  setView(undefined);
                  notify("First-run tour completed.");
                }}
                onComplete={() => setView(undefined)}
                onSkip={() => {
                  setView(undefined);
                  notify("First-run tour dismissed.");
                }}
                onDismiss={() => setView(undefined)}
              />
            )}
            <section>
              <h3>Cold start · {boot.totalMs.toFixed(1)} ms</h3>
              {boot.marks.length > 0 ? (
                <ul>
                  {boot.marks.map(({ stage, atMs }, index) => (
                    <li key={`${stage}-${index}`}>
                      {stage} · {atMs.toFixed(1)} ms
                    </li>
                  ))}
                </ul>
              ) : (
                <p>Boot marks are unavailable.</p>
              )}
            </section>
            <section class="diagnostics-row">
              <BridgeHealthStatus health={bridge} />
              <button
                type="button"
                class="sovereign-chip"
                onClick={() => void refresh()}
                disabled={refreshing}
              >
                Refresh
              </button>
            </section>
            <section
              class="bridge-readiness"
              aria-label={t("routes.readinessTitle")}
              data-readiness-code={bridgeReadiness?.code ?? "pending"}
            >
              <div class="bridge-readiness-head">
                <h3>{t("routes.readinessTitle")}</h3>
                {bridgeReadiness && (
                  <span
                    class="health-pill bridge-readiness-pill"
                    data-status={bridgeReadiness.ok ? "ready" : "stalled"}
                  >
                    {t(`routes.bridge.${bridgeReadiness.code}`)}
                  </span>
                )}
              </div>
              {!bridgeReadiness && readinessLoading && (
                <p class="bridge-readiness-detail" role="status">
                  {t("routes.loading")}
                </p>
              )}
              {readinessError && (
                <p class="bridge-readiness-detail bridge-readiness-error" role="status">
                  {readinessError}
                </p>
              )}
              {bridgeReadiness && (
                <>
                  {bridgeReadiness.detail && (
                    <p class="bridge-readiness-detail">
                      {redactRouteText(bridgeReadiness.detail)}
                    </p>
                  )}
                  {bridgeReadiness.code === "version_mismatch" && (
                    <p class="bridge-readiness-meta">
                      {t("routes.bridgeVersion", {
                        version: redactRouteText(bridgeReadiness.version ?? "—"),
                        expected: redactRouteText(bridgeReadiness.expectedVersion ?? "—"),
                      })}
                    </p>
                  )}
                  {bridgeReadiness.ok && Array.isArray(bridgeReadiness.models) && (
                    <p class="bridge-readiness-meta">
                      {t("routes.bridgeModels", { count: bridgeReadiness.models.length })}
                    </p>
                  )}
                </>
              )}
            </section>
            <section>
              <div class="diagnostics-row">
                <h3>ADB status and battery</h3>
                <button
                  type="button"
                  class="sovereign-chip"
                  onClick={() => void checkAdb()}
                  disabled={checking}
                >
                  {checking ? "Checking…" : "Check ADB"}
                </button>
              </div>
              {deviceStatus && (
                <pre class="oc-output" role="status">
                  {deviceStatus}
                </pre>
              )}
            </section>
            <section>
              <label class="oc-field">
                <span>OEM survival guide</span>
                <select
                  class="oc-input"
                  value={oem}
                  onChange={(event) => setOem(Number(event.currentTarget.value))}
                >
                  <option value={-1}>Select your device family</option>
                  {OEM_GUIDES.map((item, index) => (
                    <option key={item.name} value={index}>
                      {item.name}
                    </option>
                  ))}
                </select>
              </label>
              {guide && (
                <ol>
                  <li>
                    <strong>Autostart.</strong> {guide.autostart}
                  </li>
                  <li>
                    <strong>Battery.</strong> {guide.battery}
                  </li>
                  <li>
                    <strong>Wireless Debugging.</strong> {guide.debugging} On Android 11 or later,
                    connect to Wi-Fi, enable Wireless debugging, and choose Pair device with pairing
                    code. In ADB, pair with the address and port in the pairing dialog. Then connect
                    using the IP address and port on the main Wireless debugging screen.
                  </li>
                </ol>
              )}
            </section>
            <section>
              <div class="diagnostics-row">
                <h3>Diagnostics report</h3>
                <CopyButton getText={report} label="Copy diagnostics report" />
                <button
                  type="button"
                  class="sovereign-chip"
                  disabled={saving || !controller.state.workspace}
                  onClick={() => void save()}
                >
                  {saving ? "Saving…" : `Save ${DIAGNOSTICS_PATH}`}
                </button>
              </div>
              {!controller.state.workspace && <p>Open a project folder to save the report.</p>}
              {saveStatus && <p role="status">{saveStatus}</p>}
            </section>
            <DiffLeakScanner />
          </div>
        </>
      )}
    </Sheet>
  );
}

export function DiffLeakScanner() {
  const input = useRef<HTMLTextAreaElement>(null);
  const [findings, setFindings] = useState<LeakFinding[]>();
  return (
    <section class="diff-leak-scanner">
      <textarea
        ref={input}
        aria-label="Paste diff or text"
        placeholder="Paste diff or text"
        spellcheck={false}
      />
      <button
        type="button"
        class="sovereign-chip"
        onClick={() => {
          const field = input.current;
          if (!field) return;
          const text = field.value;
          field.value = "";
          const diff = /^(?:diff --git |@@ |--- [^\r\n]+\r?\n\+\+\+ )/m.test(text)
            ? text
            : text.replace(/^/gm, "+ ");
          setFindings(scanDiffForLeaks(diff));
        }}
      >
        Scan Diff for Leaks
      </button>
      {findings && (
        <>
          <p role="status">
            {findings.length} {findings.length === 1 ? "finding" : "findings"}
          </p>
          {findings.length > 0 && (
            <ul>
              {findings.map(({ line, kind, message }) => (
                <li key={`${line}-${kind}`}>
                  Line {line} · {kind} · {message}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}

export const ARTIFACT_FILES = [
  { id: "task", label: "task.md", path: ".agents/artifacts/task.md" },
  { id: "plan", label: "implementation_plan.md", path: ".agents/artifacts/implementation_plan.md" },
  { id: "walkthrough", label: "walkthrough.md", path: ".agents/artifacts/walkthrough.md" },
] as const;

type ArtifactTab = (typeof ARTIFACT_FILES)[number]["id"];

/**
 * Artifact drawer: live tabs for the Antigravity workflow artifacts.
 * Reads via the controller's workspace; refreshes on open and on a manual reload tap.
 */
export function ArtifactDrawer({
  controller,
  onClose,
}: {
  controller: AgentController;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<ArtifactTab>("task");
  const [contents, setContents] = useState<Record<string, string>>({});
  const [reloadKey, setReloadKey] = useState(0);

  const load = useCallback(async () => {
    const workspace = controller.state.workspace;
    if (!workspace) return;
    const next: Record<string, string> = {};
    for (const file of ARTIFACT_FILES) {
      try {
        next[file.path] = await controller.readWorkspaceText(file.path);
      } catch {
        next[file.path] = "";
      }
    }
    setContents(next);
  }, [controller, reloadKey]);

  useEffect(() => {
    void load();
  }, [load]);

  const active = ARTIFACT_FILES.find((f) => f.id === tab) ?? ARTIFACT_FILES[0]!;
  const body = contents[active.path] ?? "";

  return (
    <Sheet class="sovereign-artifacts" onClose={onClose}>
      {() => (
        <>
          <header class="sheet-header">
            <div>
              <h2>Artifacts</h2>
              <small>.agents/artifacts — live workflow documents</small>
            </div>
            <div class="sheet-header-actions">
              <button
                type="button"
                aria-label="Reload artifacts"
                onClick={() => setReloadKey((k) => k + 1)}
              >
                <RotateCcw size={16} strokeWidth={2} />
              </button>
            </div>
          </header>
          <div class="artifact-tabs" role="tablist" aria-label="Artifacts">
            {ARTIFACT_FILES.map((file) => (
              <button
                type="button"
                role="tab"
                aria-selected={tab === file.id}
                class={tab === file.id ? "selected" : undefined}
                key={file.id}
                onClick={() => setTab(file.id)}
              >
                <FileText size={13} strokeWidth={2} aria-hidden="true" />
                <span>{file.label}</span>
              </button>
            ))}
          </div>
          <div class="artifact-body">
            {body.trim() ? (
              <pre class="artifact-text">{body}</pre>
            ) : (
              <p class="artifact-empty">
                {active.label} is empty or missing. In Antigravity mode the agent writes it during
                plan/execute/verify; ask it to create the artifact, then reload here.
              </p>
            )}
          </div>
        </>
      )}
    </Sheet>
  );
}

/**
 * Checkpoint timeline: Shadow Git snapshots (Terminal folders) or per-turn edit
 * snapshots (SAF folders, via the upstream edits summary). 1-tap restore.
 */
export function CheckpointTimeline({
  controller,
  onClose,
  onToast,
}: {
  controller: AgentController;
  onClose: () => void;
  onToast: (message: string) => void;
}) {
  const [checkpoints, setCheckpoints] = useState<ShadowCheckpoint[] | undefined>(undefined);
  const [mode, setMode] = useState<"git" | "edits" | "none">("none");
  const inspect = useCallback(
    async (id: string) => redactSecrets(await controller.inspectShadowCheckpoint(id)),
    [controller],
  );

  useEffect(() => {
    let live = true;
    void (async () => {
      const loaded = await controller.shadowCheckpoints().catch(() => undefined);
      if (!live) return;
      setCheckpoints(loaded?.checkpoints ?? []);
      setMode(loaded?.mode ?? "none");
    })();
    return () => {
      live = false;
    };
  }, [controller]);

  const restore = async (id: string) => {
    try {
      const message = await controller.restoreShadowCheckpoint(id);
      onToast(message);
      onClose();
    } catch (error) {
      onToast(redactSecrets(error instanceof Error ? error.message : String(error)));
    }
  };

  return (
    <Sheet class="sovereign-checkpoints" onClose={onClose}>
      {() => (
        <>
          <header class="sheet-header">
            <div>
              <h2>Checkpoints</h2>
              <small>
                {mode === "git"
                  ? "Shadow Git snapshots (.acode-shadow-git)"
                  : mode === "edits"
                    ? "Per-turn snapshots (SAF fallback)"
                    : "No checkpoints yet"}
              </small>
            </div>
          </header>
          <div class="checkpoint-body">
            {checkpoints === undefined ? (
              <p class="checkpoint-empty">Loading checkpoints…</p>
            ) : checkpoints.length === 0 ? (
              <p class="checkpoint-empty">
                No checkpoints yet. Sovereign snapshots a hidden git commit before every mutating
                turn in Terminal folders; SAF folders keep per-turn edit snapshots instead.
              </p>
            ) : (
              <ShadowGitTimeline
                checkpoints={checkpoints}
                onInspect={mode === "git" ? inspect : undefined}
                onRollback={restore}
              />
            )}
          </div>
        </>
      )}
    </Sheet>
  );
}
