/**
 * MCP Preset Store (#103): browser cards over the bundled `mcp.presets.json`.
 *
 * The store is sidecar-only: it is exported from `sovereignPanelsRuntime.ts` so it never
 * adds weight to `dist/main.js`.
 */
import { useMemo, useState } from "preact/hooks";
import bundledPresets from "../bundled/workspace/mcp.presets.json";
import { t } from "../i18n";
import { redactSecrets } from "../platform/secretRedaction";

export type McpPresetTransport = "http" | "stdio-via-alpine-bridge" | "sse";

export type McpPresetEntry = {
  transport?: McpPresetTransport;
  url?: string;
  command?: string;
  args?: string[];
  enabled?: boolean;
  description?: string;
  category?: string;
  useAlpineRelayOnCorsError?: boolean;
};

export type McpPresetsConfig = {
  bridge?: { alpineLocalHttpPort?: number; autoStart?: boolean };
  mcpServers?: Record<string, McpPresetEntry>;
};

export type McpPresetCard = {
  id: string;
  name: string;
  description: string;
  transport: McpPresetTransport;
  category: string;
  enabled: boolean;
  url?: string;
  command?: string;
  args: string[];
  useAlpineRelayOnCorsError: boolean;
};

export type McpPresetCardConfig = {
  transport: McpPresetTransport;
  url?: string;
  command?: string;
  args?: string[];
  enabled: boolean;
  description: string;
  category: string;
  useAlpineRelayOnCorsError: boolean;
};

export type McpHealthPingResult =
  | boolean
  | string
  | {
      ok?: boolean;
      status?: string;
      message?: string;
      version?: string;
      latencyMs?: number;
    };

export type McpHealthOutcome = {
  status: "online" | "offline" | "checking";
  message?: string;
};

export type McpInstallCallback = (
  card: McpPresetCard,
  config: McpPresetCardConfig,
) => void | Promise<void>;
export type McpConfigureCallback = McpInstallCallback;
export type McpHealthCallback = (
  card: McpPresetCard,
) => McpHealthPingResult | Promise<McpHealthPingResult>;

export type McpPresetStoreProps = {
  /** Raw preset config; defaults to the bundled `mcp.presets.json`. */
  presets?: unknown;
  initialCategory?: string;
  initialQuery?: string;
  onInstall?: McpInstallCallback;
  onConfigure?: McpConfigureCallback;
  onHealthPing?: McpHealthCallback;
  /** Aliases for embedders using more explicit callback names. */
  onInstallPreset?: McpInstallCallback;
  onConfigurePreset?: McpConfigureCallback;
  onPing?: McpHealthCallback;
  onToast?: (message: string) => void;
};

const DEFAULT_CATEGORIES = ["all", "local", "network"] as const;

function normalizeTransport(value: unknown, hasCommand: boolean): McpPresetTransport {
  if (value === "http" || value === "sse" || value === "stdio-via-alpine-bridge") return value;
  return hasCommand ? "stdio-via-alpine-bridge" : "http";
}

function categoryFor(id: string, entry: McpPresetEntry, transport: McpPresetTransport): string {
  if (typeof entry.category === "string" && entry.category.trim()) {
    return entry.category.trim().toLowerCase();
  }
  if (transport === "stdio-via-alpine-bridge" || entry.command) return "local";
  if (/worker|droidspace/i.test(id)) return "network";
  return "network";
}

/** Parse raw `mcp.presets.json` data into UI cards (defensive, deterministic order). */
export function parseMcpPresetCards(raw: unknown = bundledPresets as unknown): McpPresetCard[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const record = raw as Record<string, unknown>;
  const servers = record.mcpServers;
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) return [];
  const cards: McpPresetCard[] = [];
  for (const [id, value] of Object.entries(servers as Record<string, unknown>)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const entry = value as McpPresetEntry;
    const transport = normalizeTransport(entry.transport, typeof entry.command === "string");
    const args = Array.isArray(entry.args) ? entry.args.map((arg) => String(arg)) : [];
    const card: McpPresetCard = {
      id,
      name: id,
      description:
        typeof entry.description === "string" && entry.description.trim()
          ? entry.description.trim()
          : `${id} MCP server`,
      transport,
      category: categoryFor(id, entry, transport),
      enabled: entry.enabled === true,
      args,
      useAlpineRelayOnCorsError: entry.useAlpineRelayOnCorsError === true,
      ...(typeof entry.url === "string" && entry.url.trim() ? { url: entry.url.trim() } : {}),
      ...(typeof entry.command === "string" && entry.command.trim()
        ? { command: entry.command.trim() }
        : {}),
    };
    cards.push(card);
  }
  return cards;
}

export function mcpPresetConfig(card: McpPresetCard): McpPresetCardConfig {
  return {
    transport: card.transport,
    ...(card.url ? { url: card.url } : {}),
    ...(card.command ? { command: card.command } : {}),
    ...(card.args.length ? { args: [...card.args] } : {}),
    enabled: card.enabled,
    description: card.description,
    category: card.category,
    useAlpineRelayOnCorsError: card.useAlpineRelayOnCorsError,
  };
}

/** Filter cards by category and whitespace-separated search tokens. */
export function filterMcpPresets(
  cards: readonly McpPresetCard[],
  query: string,
  category = "all",
): McpPresetCard[] {
  const wantedCategory = category.trim().toLowerCase();
  const tokens = String(query ?? "")
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  return cards.filter((card) => {
    if (wantedCategory && wantedCategory !== "all" && card.category !== wantedCategory)
      return false;
    if (!tokens.length) return true;
    const haystack = [
      card.id,
      card.name,
      card.description,
      card.transport,
      card.category,
      card.url ?? "",
      card.command ?? "",
      card.args.join(" "),
    ]
      .join(" ")
      .toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}

export const MCP_PRESET_CARDS = parseMcpPresetCards(bundledPresets as unknown);
export const MCP_PRESET_CATEGORIES = DEFAULT_CATEGORIES;
export const filterPresets = filterMcpPresets;

export function mcpCategoryLabel(category: string): string {
  switch (category) {
    case "all":
      return t("mcp.categoryAll");
    case "local":
      return t("mcp.categoryLocal");
    case "network":
      return t("mcp.categoryNetwork");
    default:
      return category;
  }
}

export function normalizeHealthResult(result: McpHealthPingResult): McpHealthOutcome {
  if (typeof result === "boolean") return { status: result ? "online" : "offline" };
  if (typeof result === "string") {
    const text = result.trim();
    const offline = /\b(offline|failed|error|down|unreachable|timeout|unhealthy)\b/i.test(text);
    return { status: offline ? "offline" : "online", ...(text ? { message: text } : {}) };
  }
  if (result && typeof result === "object") {
    const statusText = typeof result.status === "string" ? result.status : "";
    const explicit = typeof result.ok === "boolean" ? result.ok : undefined;
    const offline = /\b(offline|failed|error|down|unreachable|timeout|unhealthy)\b/i.test(
      `${statusText} ${result.message ?? ""}`,
    );
    const ok = explicit === undefined ? !offline : explicit;
    const message = result.message ?? statusText;
    const extra = result.version ? ` v${result.version}` : "";
    const combined = `${message ?? ""}${extra}`.trim();
    return {
      status: ok ? "online" : "offline",
      ...(combined ? { message: combined } : {}),
    };
  }
  return { status: "offline" };
}

function errorText(error: unknown): string {
  return redactSecrets(error instanceof Error ? error.message : String(error));
}

export function McpPresetStore({
  presets,
  initialCategory = "all",
  initialQuery = "",
  onInstall,
  onConfigure,
  onHealthPing,
  onInstallPreset,
  onConfigurePreset,
  onPing,
  onToast,
}: McpPresetStoreProps) {
  const installCallback = onInstall ?? onInstallPreset ?? onConfigure ?? onConfigurePreset;
  const configureCallback = onConfigure ?? onConfigurePreset;
  const healthCallback = onHealthPing ?? onPing;
  const cards = useMemo(
    () => parseMcpPresetCards(presets ?? (bundledPresets as unknown)),
    [presets],
  );
  const categories = useMemo(() => {
    const seen = new Set<string>(DEFAULT_CATEGORIES);
    for (const card of cards) seen.add(card.category);
    return [...seen];
  }, [cards]);
  const [query, setQuery] = useState(initialQuery);
  const [category, setCategory] = useState(initialCategory);
  const [feedback, setFeedback] = useState<{ kind: "info" | "error"; text: string }>();
  const [busyId, setBusyId] = useState<string>();
  const [health, setHealth] = useState<Record<string, McpHealthOutcome>>({});

  const visible = useMemo(() => filterMcpPresets(cards, query, category), [cards, query, category]);

  const runInstall = async (card: McpPresetCard) => {
    const callback = installCallback;
    if (!callback) return;
    setBusyId(card.id);
    try {
      await callback(card, mcpPresetConfig(card));
      const message = t("mcp.configured", { name: card.name });
      setFeedback({ kind: "info", text: message });
      onToast?.(message);
    } catch (error) {
      const text = errorText(error);
      setFeedback({ kind: "error", text });
      onToast?.(text);
    } finally {
      setBusyId(undefined);
    }
  };

  const runConfigure = async (card: McpPresetCard) => {
    if (!configureCallback) return;
    setBusyId(card.id);
    try {
      await configureCallback(card, mcpPresetConfig(card));
      const message = t("mcp.configured", { name: card.name });
      setFeedback({ kind: "info", text: message });
      onToast?.(message);
    } catch (error) {
      const text = errorText(error);
      setFeedback({ kind: "error", text });
      onToast?.(text);
    } finally {
      setBusyId(undefined);
    }
  };

  const runHealth = async (card: McpPresetCard) => {
    if (!healthCallback) return;
    setHealth((current) => ({ ...current, [card.id]: { status: "checking" } }));
    try {
      const result = await healthCallback(card);
      const outcome = normalizeHealthResult(result);
      setHealth((current) => ({ ...current, [card.id]: outcome }));
    } catch (error) {
      const text = t("mcp.healthFailed", { error: errorText(error) });
      setHealth((current) => ({
        ...current,
        [card.id]: { status: "offline", message: text },
      }));
    }
  };

  const enabledCount = cards.filter((card) => card.enabled).length;

  return (
    <section class="mcp-preset-store oc-body" aria-label={t("mcp.title")}>
      <header class="sheet-header mcp-preset-header">
        <h2>{t("mcp.title")}</h2>
        <span class="mcp-preset-count">
          {visible.length}/{cards.length}
          {enabledCount ? ` · ${enabledCount} enabled` : ""}
        </span>
      </header>
      <div class="mcp-preset-filters">
        <input
          type="search"
          class="mcp-preset-search"
          aria-label={t("mcp.searchPlaceholder")}
          placeholder={t("mcp.searchPlaceholder")}
          value={query}
          autoComplete="off"
          spellcheck={false}
          onInput={(event) => setQuery(event.currentTarget.value)}
        />
        <div class="mcp-preset-categories" role="group" aria-label="MCP preset categories">
          {categories.map((item) => (
            <button
              key={item}
              type="button"
              class="sovereign-chip"
              aria-pressed={category === item}
              data-category={item}
              onClick={() => setCategory(item)}
            >
              {mcpCategoryLabel(item)}
            </button>
          ))}
        </div>
      </div>
      {feedback && (
        <div role={feedback.kind === "error" ? "alert" : "status"} class="mcp-preset-feedback">
          {feedback.text}
        </div>
      )}
      <div class="mcp-preset-list" role="list">
        {visible.map((card) => {
          const state = health[card.id];
          const isBusy = busyId === card.id;
          return (
            <article
              key={card.id}
              class="mcp-preset-card"
              role="listitem"
              data-preset={card.id}
              data-category={card.category}
            >
              <div class="mcp-preset-card-head">
                <h3>{card.name}</h3>
                <span class="mcp-preset-transport">{card.transport}</span>
              </div>
              <p class="mcp-preset-description">{card.description}</p>
              {card.url && <code class="mcp-preset-endpoint">{redactSecrets(card.url)}</code>}
              {card.command && (
                <code class="mcp-preset-endpoint">
                  {[card.command, ...card.args].map((part) => redactSecrets(part)).join(" ")}
                </code>
              )}
              <div class="mcp-preset-actions">
                <button
                  type="button"
                  class="sovereign-chip"
                  disabled={isBusy || !installCallback}
                  onClick={() => void runInstall(card)}
                >
                  {t("mcp.install")}
                </button>
                {configureCallback && (
                  <button
                    type="button"
                    class="sovereign-chip"
                    disabled={isBusy}
                    onClick={() => void runConfigure(card)}
                  >
                    {t("mcp.configure")}
                  </button>
                )}
                {healthCallback && (
                  <button
                    type="button"
                    class="sovereign-chip"
                    disabled={state?.status === "checking"}
                    onClick={() => void runHealth(card)}
                  >
                    {t("mcp.checkHealth")}
                  </button>
                )}
                {state && (
                  <span class="mcp-health-badge" data-health={state.status} role="status">
                    {state.status === "checking"
                      ? t("common.status.checking")
                      : state.status === "online"
                        ? t("mcp.online")
                        : t("mcp.offline")}
                    {state.message ? ` · ${redactSecrets(state.message)}` : ""}
                  </span>
                )}
              </div>
            </article>
          );
        })}
      </div>
      {!visible.length && (
        <p class="sheet-empty mcp-preset-empty" role="status">
          {t("mcp.empty")}
        </p>
      )}
    </section>
  );
}
