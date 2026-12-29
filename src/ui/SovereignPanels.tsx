import { FileText, RotateCcw } from "lucide-preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type { AgentController } from "../app/agentController";
import { getBootSnapshot as localBootSnapshot } from "../core/bootMetrics";
import { buildDiagnosticsReport } from "../core/diagnosticsReport";
import { scanDiffForLeaks, type LeakFinding } from "../core/leakGuard";
import type { ShadowCheckpoint } from "../core/shadowGit";
import { sovereignSettings } from "../core/sovereignSettings";
import {
  OPENCODE_BRIDGE_PORT,
  OPENCODE_BRIDGE_PROVIDER_ID,
  type OpenCodeBridgeHealth,
} from "../opencode/bridgeSource";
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
};

export type SetupChecklistStatus = "ok" | "warn" | "idle";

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
  }
  const modelCount = health && Array.isArray(health.models) ? health.models.length : 0;
  return (
    <span
      class="health-badge"
      data-health={health?.ok ? "ok" : "warn"}
      role="status"
      title={health?.error}
    >
      Bridge Health ({OPENCODE_BRIDGE_PORT}) ·{" "}
      {health
        ? `${health.ok ? "Online" : "Offline"} · ${health.version ? `v${redactSecrets(health.version)} · ` : ""}${modelCount} models${cooldownParts.length ? ` · ${cooldownParts.join(" · ")}` : ""}`
        : "Checking…"}
    </span>
  );
}

export function evaluateSetupChecklist(
  bridge?: BridgeHealthDetails | null,
  deviceStatus?: string | null,
): SetupChecklistItem[] {
  const health = bridge ?? undefined;
  const device = typeof deviceStatus === "string" ? deviceStatus.trim() : "";

  let bridgeStatus: SetupChecklistStatus = "idle";
  let bridgeDetail = "Bridge health has not been checked yet.";
  if (health) {
    if (health.ok) {
      bridgeStatus = "ok";
      const parts: string[] = ["Bridge healthy"];
      if (health.version) parts.push(`v${redactSecrets(health.version)}`);
      const modelCount = Array.isArray(health.models) ? health.models.length : 0;
      parts.push(`${modelCount} model${modelCount === 1 ? "" : "s"}`);
      if (typeof health.cooldownCount === "number" && Number.isFinite(health.cooldownCount)) {
        parts.push(`${health.cooldownCount} cooldown${health.cooldownCount === 1 ? "" : "s"}`);
      }
      if (typeof health.nextResetMs === "number" && Number.isFinite(health.nextResetMs)) {
        parts.push(`next reset ${formatCooldown(health.nextResetMs)}`);
      }
      bridgeDetail = parts.join(" · ");
    } else {
      bridgeStatus = "warn";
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

  return [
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
};

type DoctorView =
  | "Skills"
  | "Prompt packs"
  | "Memory"
  | "MCP Store"
  | "Snippets"
  | "A/B Compare"
  | "Setup Wizard"
  | "Tour";

const DOCTOR_VIEWS: readonly DoctorView[] = [
  "Skills",
  "Prompt packs",
  "Memory",
  "MCP Store",
  "Snippets",
  "A/B Compare",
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
  const [bridge, setBridge] = useState<OpenCodeBridgeHealth>();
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

  useEffect(() => {
    let active = true;
    void controller.getOpenCodeBridgeHealth().then((health) => {
      if (!active) return;
      setBridge(health);
      setRefreshing(false);
    });
    return () => {
      active = false;
    };
  }, [controller]);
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
      setBridge(await controller.getOpenCodeBridgeHealth());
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
    return buildDiagnosticsReport({
      timestamp: new Date().toISOString(),
      boot: getBootSnapshot(),
      providerId,
      modelId,
      settings: sovereignSettings().value,
      bridge,
      deviceStatus,
      userAgent,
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
