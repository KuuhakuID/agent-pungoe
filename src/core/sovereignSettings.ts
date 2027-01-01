/**
 * Sovereign layer settings: separate from the upstream `AgentSettings` so the fork can extend
 * behavior without changing the upstream schema. Stored under its own localStorage key.
 *
 * Defaults are deliberately conservative: God Mode and LAN unlock are OFF until the operator
 * turns them on. The upstream plugin can be installed side by side, so nothing here changes
 * behavior for a fresh install.
 */
export type HarnessMode = "antigravity" | "codex" | "opencode" | "hermes" | "god";
export type ProfileId = "official" | "proxy" | "local";
export type ModelRole = "architect" | "coder" | "worker" | "vision";

export type RoleModelRef = { providerId: string; modelId: string };

export type SovereignSettings = {
  godMode: boolean;
  crossFolderAccess: boolean;
  lanUnlock: boolean;
  webRelay: boolean;
  /** Subagent turn budget; 0 = unlimited. Default 200 (upstream hardcoded 30). */
  subagentMaxTurns: number;
  /** Max recursive delegation depth; 1 = no nesting (upstream behavior). Default 4, only honored in godMode. */
  subagentMaxDepth: number;
  harnessMode: HarnessMode;
  profileId: ProfileId;
  roleModels: Partial<Record<ModelRole, RoleModelRef>>;
  /** Multi-key pools per provider id, used by the router for rotation/fallback. */
  keyPools: Record<string, string[]>;
  /** Ordered fallback chain per role: list of provider/model refs tried on 429/5xx/timeout. */
  fallbackChains: Partial<Record<ModelRole, RoleModelRef[]>>;
  shadowGitEnabled: boolean;
  shadowGitRetention: number;
  /** Merge newly published models from provider catalogs on start / provider select. */
  autoRefreshCatalogs: boolean;
  /** Minimum hours between automatic catalog refreshes (manual sync ignores this). */
  catalogRefreshHours: number;
  catalogMaxModels: number;
  /** Automatically fail over from free routes to paid BYOK routes when free models are unavailable. */
  autoFailoverToByok: boolean;
  /** Automatically apply safe recovery steps for transient provider errors. */
  autoHealErrors: boolean;
  /** Automatically switch OpenCode Zen shape/rate-limit failures to the local OpenCode Bridge. */
  autoSwitchZenToBridge: boolean;
};

export const DEFAULT_SOVEREIGN_SETTINGS: SovereignSettings = {
  godMode: false,
  crossFolderAccess: false,
  lanUnlock: false,
  webRelay: true,
  subagentMaxTurns: 200,
  subagentMaxDepth: 4,
  harnessMode: "antigravity",
  profileId: "official",
  roleModels: {},
  keyPools: {},
  fallbackChains: {},
  shadowGitEnabled: true,
  shadowGitRetention: 40,
  autoRefreshCatalogs: true,
  catalogRefreshHours: 6,
  catalogMaxModels: 50,
  autoFailoverToByok: false,
  autoHealErrors: true,
  autoSwitchZenToBridge: true,
};

const STORAGE_KEY = "agent-pungoe.sovereign.settings.v1";
/** Pre-rename key kept for a one-time migration of existing installs. */
const LEGACY_STORAGE_KEYS = ["acode.sovereign.settings.v1"] as const;
const HARNESS_MODES: readonly HarnessMode[] = ["antigravity", "codex", "opencode", "hermes", "god"];
const PROFILE_IDS: readonly ProfileId[] = ["official", "proxy", "local"];
const ROLES: readonly ModelRole[] = ["architect", "coder", "worker", "vision"];

function flag(fallback: boolean): (value: unknown) => boolean {
  return (value) => (typeof value === "boolean" ? value : fallback);
}

function intIn(min: number, max: number, fallback: number): (value: unknown) => number {
  return (value) =>
    Number.isInteger(value) && (value as number) >= min && (value as number) <= max
      ? (value as number)
      : fallback;
}

function oneOf<T extends string>(values: readonly T[], fallback: T): (value: unknown) => T {
  return (value) => (values.includes(value as T) ? (value as T) : fallback);
}

function isRoleModelRef(value: unknown): value is RoleModelRef {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.providerId === "string" &&
    record.providerId.length > 0 &&
    typeof record.modelId === "string" &&
    record.modelId.length > 0
  );
}

function parseRefMap(value: unknown): Partial<Record<ModelRole, RoleModelRef>> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Partial<Record<ModelRole, RoleModelRef>> = {};
  for (const role of ROLES) {
    const ref = (value as Record<string, unknown>)[role];
    if (isRoleModelRef(ref)) out[role] = { providerId: ref.providerId, modelId: ref.modelId };
  }
  return out;
}

function parseRefChains(value: unknown): Partial<Record<ModelRole, RoleModelRef[]>> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Partial<Record<ModelRole, RoleModelRef[]>> = {};
  for (const role of ROLES) {
    const chain = (value as Record<string, unknown>)[role];
    if (!Array.isArray(chain)) continue;
    const refs = chain.filter(isRoleModelRef).map((ref) => ({
      providerId: ref.providerId,
      modelId: ref.modelId,
    }));
    if (refs.length) out[role] = refs;
  }
  return out;
}

function parseKeyPools(value: unknown): Record<string, string[]> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string[]> = {};
  for (const [providerId, keys] of Object.entries(value as Record<string, unknown>)) {
    if (!Array.isArray(keys)) continue;
    const clean = keys.filter(
      (key): key is string => typeof key === "string" && key.trim().length > 0,
    );
    if (clean.length) out[providerId] = clean;
  }
  return out;
}

/** Parse an untrusted stored value into Sovereign settings, falling back per field. */
export function parseSovereignSettings(value: unknown): SovereignSettings {
  const input =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  return {
    godMode: flag(DEFAULT_SOVEREIGN_SETTINGS.godMode)(input.godMode),
    crossFolderAccess: flag(DEFAULT_SOVEREIGN_SETTINGS.crossFolderAccess)(input.crossFolderAccess),
    lanUnlock: flag(DEFAULT_SOVEREIGN_SETTINGS.lanUnlock)(input.lanUnlock),
    webRelay: flag(DEFAULT_SOVEREIGN_SETTINGS.webRelay)(input.webRelay),
    subagentMaxTurns: intIn(
      0,
      10_000,
      DEFAULT_SOVEREIGN_SETTINGS.subagentMaxTurns,
    )(input.subagentMaxTurns),
    subagentMaxDepth: intIn(
      1,
      8,
      DEFAULT_SOVEREIGN_SETTINGS.subagentMaxDepth,
    )(input.subagentMaxDepth),
    harnessMode: oneOf(HARNESS_MODES, DEFAULT_SOVEREIGN_SETTINGS.harnessMode)(input.harnessMode),
    profileId: oneOf(PROFILE_IDS, DEFAULT_SOVEREIGN_SETTINGS.profileId)(input.profileId),
    roleModels: parseRefMap(input.roleModels),
    keyPools: parseKeyPools(input.keyPools),
    fallbackChains: parseRefChains(input.fallbackChains),
    shadowGitEnabled: flag(DEFAULT_SOVEREIGN_SETTINGS.shadowGitEnabled)(input.shadowGitEnabled),
    shadowGitRetention: intIn(
      1,
      500,
      DEFAULT_SOVEREIGN_SETTINGS.shadowGitRetention,
    )(input.shadowGitRetention),
    autoRefreshCatalogs: flag(DEFAULT_SOVEREIGN_SETTINGS.autoRefreshCatalogs)(
      input.autoRefreshCatalogs,
    ),
    catalogMaxModels: intIn(
      1,
      1000,
      DEFAULT_SOVEREIGN_SETTINGS.catalogMaxModels,
    )(input.catalogMaxModels),
    catalogRefreshHours: intIn(
      1,
      168,
      DEFAULT_SOVEREIGN_SETTINGS.catalogRefreshHours,
    )(input.catalogRefreshHours),
    autoFailoverToByok: flag(DEFAULT_SOVEREIGN_SETTINGS.autoFailoverToByok)(
      input.autoFailoverToByok,
    ),
    autoHealErrors: flag(DEFAULT_SOVEREIGN_SETTINGS.autoHealErrors)(input.autoHealErrors),
    autoSwitchZenToBridge: flag(DEFAULT_SOVEREIGN_SETTINGS.autoSwitchZenToBridge)(
      input.autoSwitchZenToBridge,
    ),
  };
}

export class SovereignSettingsStore {
  #value: SovereignSettings;
  #listeners = new Set<(settings: SovereignSettings) => void>();

  constructor() {
    this.#value = this.#read();
  }

  get value(): SovereignSettings {
    return {
      ...this.#value,
      roleModels: { ...this.#value.roleModels },
      keyPools: Object.fromEntries(
        Object.entries(this.#value.keyPools).map(([id, keys]) => [id, [...keys]]),
      ),
      fallbackChains: Object.fromEntries(
        Object.entries(this.#value.fallbackChains).map(([role, chain]) => [
          role,
          chain.map((ref) => ({ ...ref })),
        ]),
      ),
    };
  }

  update(patch: Partial<SovereignSettings>): SovereignSettings {
    const next = parseSovereignSettings({ ...this.#value, ...patch });
    this.#value = next;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      console.warn("Sovereign settings could not be persisted");
    }
    for (const listener of this.#listeners) listener(this.value);
    return this.value;
  }

  subscribe(listener: (settings: SovereignSettings) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #read(): SovereignSettings {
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
      if (!raw) return { ...DEFAULT_SOVEREIGN_SETTINGS };
      const value = parseSovereignSettings(JSON.parse(raw) as Record<string, unknown>);
      if (migratedFrom) {
        try {
          localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
          localStorage.removeItem(migratedFrom);
        } catch {
          // Read-only storage: the legacy value stays usable until the next successful write.
        }
      }
      return value;
    } catch {
      return { ...DEFAULT_SOVEREIGN_SETTINGS };
    }
  }
}

/** Process-wide store singleton, created lazily so module load never touches localStorage in tests. */
let singleton: SovereignSettingsStore | undefined;

export function sovereignSettings(): SovereignSettingsStore {
  singleton ??= new SovereignSettingsStore();
  return singleton;
}

/** Test seam: replace the singleton (or clear it to re-read storage). */
export function setSovereignSettingsStore(store: SovereignSettingsStore | undefined): void {
  singleton = store;
}

export function isGodMode(): boolean {
  return sovereignSettings().value.godMode;
}

export function isLanUnlock(): boolean {
  return sovereignSettings().value.lanUnlock;
}

/** Effective subagent step budget: settings value, 0 = unlimited (no reminder injected). */
export function subagentStepBudget(): number {
  return sovereignSettings().value.subagentMaxTurns;
}
