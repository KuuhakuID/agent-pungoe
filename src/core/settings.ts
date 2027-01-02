import { DEFAULT_COMPACTION_POLICY } from "@earendil-works/pi-durable";
import { sanitizeCustomEndpoints } from "../providers/customEndpoints";
import { LEGACY_SEED_DIRS, SOVEREIGN_SEED_DIR } from "../bundled/runtimeAssets";
import { OPENCODE_ZEN_PROVIDER_ID } from "../opencode/zen";
import { parseSettings } from "./schema";
import type { AgentSettings } from "./types";

const STORAGE_KEY = "agent-pungoe.settings.v1";
/** Pre-rename keys kept for a one-time migration of existing installs. */
const LEGACY_STORAGE_KEYS = ["acode.ai-agent.settings.v1"] as const;
/** Provider ids renamed with the namespace; stored settings keep working. */
const LEGACY_PROVIDER_ALIASES: Record<string, string> = {
  "opencode-acode": "opencode-pungoe",
};

export function normalizeProviderId(id: string): string {
  return Object.prototype.hasOwnProperty.call(LEGACY_PROVIDER_ALIASES, id)
    ? LEGACY_PROVIDER_ALIASES[id]!
    : id;
}

function migrateProviderAliases(parsed: Record<string, unknown>): boolean {
  let migrated = false;
  if (typeof parsed.providerId === "string") {
    const id = normalizeProviderId(parsed.providerId);
    migrated = id !== parsed.providerId;
    parsed.providerId = id;
  }
  if (Array.isArray(parsed.customEndpoints)) {
    const ids = new Set(parsed.customEndpoints.map((endpoint) => endpoint?.id));
    parsed.customEndpoints = parsed.customEndpoints.flatMap((endpoint) => {
      if (typeof endpoint?.id !== "string") return [endpoint];
      const id = normalizeProviderId(endpoint.id);
      if (id === endpoint.id) return [endpoint];
      migrated = true;
      if (ids.has(id)) return [];
      ids.add(id);
      return [{ ...endpoint, id }];
    });
  }
  if (
    parsed.customModels &&
    typeof parsed.customModels === "object" &&
    !Array.isArray(parsed.customModels)
  ) {
    const models = parsed.customModels as Record<string, unknown>;
    for (const [key, legacy] of Object.entries(models)) {
      const id = normalizeProviderId(key);
      if (id === key) continue;
      const current = models[id];
      models[id] = [
        ...new Set([
          ...(Array.isArray(current) ? current : []),
          ...(Array.isArray(legacy) ? legacy : []),
        ]),
      ];
      delete models[key];
      migrated = true;
    }
  }
  return migrated;
}

export const DEFAULT_SETTINGS: AgentSettings = {
  providerId: "openrouter",
  modelId: "qwen/qwen3.7-flash",
  thinkingLevel: "medium",
  permissionMode: "ask",
  includeSelection: true,
  hideThinkingBlock: false,
  autoCompaction: DEFAULT_COMPACTION_POLICY.enabled,
  compactionReserveTokens: DEFAULT_COMPACTION_POLICY.reserveTokens,
  compactionKeepRecentTokens: DEFAULT_COMPACTION_POLICY.keepRecentTokens,
  retryEnabled: true,
  retryMaxRetries: 3,
  retryBaseDelayMs: 2_000,
  providerTimeoutMs: 300_000,
  providerMaxRetries: 0,
  providerMaxRetryDelayMs: 60_000,
  transport: "auto",
  steeringMode: "one-at-a-time",
  followUpMode: "one-at-a-time",
  enableSkillCommands: true,
  autocompleteMaxVisible: 10,
  imageAutoResize: true,
  codemode: true,
  blockImages: false,
  globalSkillRoots: [],
  maxHistoryMessages: 80,
  maxTurns: 0,
  maxWalkFiles: 200,
  showTaskTray: true,
  activeWorkspaceId: "",
  activeChatId: "",
  customModels: {},
  customEndpoints: [],
};

export class SettingsStore {
  #value: AgentSettings;
  #persisted = true;
  #listeners = new Set<(settings: AgentSettings) => void>();

  constructor() {
    this.#value = this.#read();
  }

  get value(): AgentSettings {
    return {
      ...this.#value,
      customModels: { ...this.#value.customModels },
      customEndpoints: this.#value.customEndpoints.map((endpoint) => ({
        ...endpoint,
        models: [...endpoint.models],
      })),
      globalSkillRoots: [...this.#value.globalSkillRoots],
    };
  }

  /** Provisioning must retain its retry file if settings only changed in memory. */
  get persisted(): boolean {
    return this.#persisted;
  }

  update(patch: Partial<AgentSettings>): AgentSettings {
    const next = this.#sanitize({ ...this.#value, ...patch });
    this.#value = next;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      this.#persisted = true;
    } catch {
      this.#persisted = false;
      console.warn(
        "AI settings could not be persisted to localStorage. Changes are in memory only.",
      );
    }
    for (const listener of this.#listeners) listener(this.value);
    return this.value;
  }

  subscribe(listener: (settings: AgentSettings) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #read(): AgentSettings {
    try {
      let raw = localStorage.getItem(STORAGE_KEY);
      let migratedFrom: string | undefined;
      if (!raw) {
        for (const legacy of LEGACY_STORAGE_KEYS) {
          raw = localStorage.getItem(legacy);
          if (raw) {
            migratedFrom = legacy;
            break;
          }
        }
      }
      if (!raw) return { ...DEFAULT_SETTINGS };
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed.autoApproveEdits === true && parsed.permissionMode === undefined)
        parsed.permissionMode = "allow-edits";
      let migrated = migrateProviderAliases(parsed);
      if (Array.isArray(parsed.globalSkillRoots)) {
        parsed.globalSkillRoots = [
          ...new Set(
            parsed.globalSkillRoots.map((root) => {
              if (typeof root !== "string") return root;
              for (const legacyDir of LEGACY_SEED_DIRS) {
                const needle = `/${legacyDir}/`;
                if (root.includes(needle)) {
                  migrated = true;
                  return root.replace(needle, `/${SOVEREIGN_SEED_DIR}/`);
                }
              }
              return root;
            }),
          ),
        ];
      }
      const value = this.#sanitize({ ...DEFAULT_SETTINGS, ...parsed });
      if (migrated || migratedFrom) {
        try {
          localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
          if (migratedFrom) localStorage.removeItem(migratedFrom);
        } catch {
          // Read-only storage: the legacy value stays usable until the next successful write.
        }
      }
      return value;
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  #sanitize(value: AgentSettings): AgentSettings {
    const parsed = parseSettings(value);
    const customEndpoints = sanitizeCustomEndpoints(parsed.customEndpoints);
    if (!customEndpoints.some((endpoint) => endpoint.id === OPENCODE_ZEN_PROVIDER_ID))
      delete parsed.keepZenEndpoint;
    else if (parsed.providerId === OPENCODE_ZEN_PROVIDER_ID) parsed.keepZenEndpoint = true;
    return {
      ...DEFAULT_SETTINGS,
      ...parsed,
      customEndpoints,
    };
  }
}
