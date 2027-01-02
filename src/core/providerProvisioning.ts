/**
 * Operator provisioning: apply one-shot provider definitions that the device owner drops into
 * the plugin data directory (`provision.json`), then rewrite the file without secrets.
 *
 * This keeps API keys out of the source tree, `dist/` and `plugin.zip`: the key only travels
 * through the owner's own device filesystem and ends up in the host secret store.
 */
import {
  normalizeOpenAIBaseUrl,
  parseModelIdList,
  parseModelLimits,
  type CustomEndpointDraft,
  type ModelLimit,
} from "../providers/customEndpoints";

export const PROVISION_FILE = "provision.json";
export const PROVISION_VERSION = 1;
const MAX_MODELS = 200;
const PROVIDER_ID = /^[a-z][a-z0-9-]{0,62}$/;

export type ProviderProvision = {
  id: string;
  name: string;
  baseUrl: string;
  apiKey: string;
  models: string[];
  defaultModel?: string;
  reasoning: boolean;
  vision: boolean;
  localCompat: boolean;
  modelLimits?: Record<string, ModelLimit>;
};

export type ProvisionFailure = { id: string; error: string; at: number };

export type ProvisionFileState = {
  version: number;
  /** Entries that still need to be applied. They keep their apiKey until they succeed. */
  providers: ProviderProvision[];
  /** Non-secret record of providers that were applied (id -> epoch ms). */
  applied: Record<string, number>;
  /** Non-secret record of the last failure per pending provider. */
  failed: ProvisionFailure[];
};

export type ProvisionResult = {
  applied: string[];
  failed: Array<{ id: string; error: string }>;
  pending: number;
};

export type ProvisionDeps = {
  read(): Promise<string | undefined>;
  write(text: string): Promise<void>;
  endpoints(): readonly { id: string; baseUrl: string; name?: string }[];
  saveEndpoint(
    draft: CustomEndpointDraft,
    apiKey?: string,
  ): Promise<{ endpoint: { id: string; models?: readonly string[] } }>;
  selectModel?(modelId: string): void;
  now?(): number;
  warn?(message: string): void;
};

export function provisionFileUri(root: string, dir: string): string {
  const cleanDir = dir.replace(/^\/+|\/+$/g, "");
  return `${root.replace(/\/+$/, "")}/${cleanDir}/${PROVISION_FILE}`;
}

function slugifyProvider(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return PROVIDER_ID.test(slug) ? slug : "provider";
}

function cleanApiKey(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const key = value.trim();
  if (!key || key.length > 500) return undefined;
  if (/\s/.test(key)) return undefined;
  for (let i = 0; i < key.length; i++) {
    const code = key.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return undefined;
  }
  return key;
}

export function parseProvisionEntry(value: unknown): ProviderProvision | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const name = typeof record.name === "string" ? record.name.trim().slice(0, 80) : "";
  const baseUrl =
    typeof record.baseUrl === "string" ? normalizeOpenAIBaseUrl(record.baseUrl) : undefined;
  const apiKey = cleanApiKey(record.apiKey);
  if (!name || !baseUrl || !apiKey) return undefined;
  const rawId = typeof record.id === "string" ? record.id.trim().toLowerCase() : "";
  const id = PROVIDER_ID.test(rawId) ? rawId : slugifyProvider(name);
  const models = parseModelIdList(record.models, MAX_MODELS);
  const defaultRaw =
    typeof record.defaultModel === "string" ? record.defaultModel.trim().slice(0, 200) : "";
  const defaultModel = defaultRaw && /^[\w.:/@+-]+$/.test(defaultRaw) ? defaultRaw : undefined;
  return {
    id,
    name,
    baseUrl,
    apiKey,
    models,
    defaultModel,
    reasoning: record.reasoning !== false,
    vision: record.vision === true,
    localCompat: record.localCompat !== false,
    modelLimits: parseModelLimits(record.modelLimits),
  };
}

/** Parse the on-disk provisioning file. Invalid entries are ignored, never thrown. */
export function parseProvisionState(text: string | undefined): ProvisionFileState {
  const empty: ProvisionFileState = {
    version: PROVISION_VERSION,
    providers: [],
    applied: {},
    failed: [],
  };
  if (!text || !text.trim()) return empty;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return empty;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return empty;
  const record = parsed as Record<string, unknown>;
  const providers = Array.isArray(record.providers)
    ? record.providers
        .map(parseProvisionEntry)
        .filter((entry): entry is ProviderProvision => Boolean(entry))
    : [];
  const applied: Record<string, number> = {};
  if (record.applied && typeof record.applied === "object" && !Array.isArray(record.applied)) {
    for (const [id, at] of Object.entries(record.applied as Record<string, unknown>)) {
      if (PROVIDER_ID.test(id) && typeof at === "number" && Number.isFinite(at)) applied[id] = at;
    }
  }
  const failed: ProvisionFailure[] = [];
  if (Array.isArray(record.failed)) {
    for (const item of record.failed) {
      if (!item || typeof item !== "object") continue;
      const row = item as Record<string, unknown>;
      if (typeof row.id !== "string" || !PROVIDER_ID.test(row.id)) continue;
      failed.push({
        id: row.id,
        error: typeof row.error === "string" ? row.error.slice(0, 300) : "",
        at: typeof row.at === "number" && Number.isFinite(row.at) ? row.at : 0,
      });
    }
  }
  return { version: PROVISION_VERSION, providers, applied, failed };
}

/** Remove the supplied secrets and any bearer-looking token from an error string. */
export function redactProvisionError(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const secret of secrets) {
    if (secret) out = out.split(secret).join("***");
  }
  out = out.replace(/\b(pt_live|pt_test|sk|pk)_[A-Za-z0-9_-]{8,}\b/g, "$1_***");
  out = out.replace(/\bBearer\s+\S+/gi, "Bearer ***");
  return out.slice(0, 300);
}

function sameBaseUrl(a: string, b: string): boolean {
  return a.replace(/\/+$/, "").toLowerCase() === b.replace(/\/+$/, "").toLowerCase();
}

/**
 * Apply every pending provider entry once. Succeeded entries are removed from the file;
 * failed entries stay pending (with their key) so the next boot retries them. The file is
 * rewritten without applied secrets. Read and rewrite failures reject.
 */
export async function applyProviderProvisioning(deps: ProvisionDeps): Promise<ProvisionResult> {
  const state = parseProvisionState(await deps.read());
  const result: ProvisionResult = { applied: [], failed: [], pending: state.providers.length };
  if (!state.providers.length) return result;
  const now = deps.now ?? Date.now;
  const appliedMap = { ...state.applied };
  const failures = new Map(state.failed.map((entry) => [entry.id, entry]));
  const remaining: ProviderProvision[] = [];

  for (const entry of state.providers) {
    const secrets = [entry.apiKey];
    try {
      const endpoints = deps.endpoints();
      const existing =
        endpoints.find((endpoint) => endpoint.id === entry.id) ??
        endpoints.find((endpoint) => sameBaseUrl(endpoint.baseUrl, entry.baseUrl));
      const draft: CustomEndpointDraft = {
        ...(existing ? { id: existing.id } : {}),
        name: existing?.name ?? entry.name,
        baseUrl: entry.baseUrl,
        models: entry.models,
        fetchModels: true,
        vision: entry.vision,
        reasoning: entry.reasoning,
        localCompat: entry.localCompat,
        ...(entry.modelLimits ? { modelLimits: entry.modelLimits } : {}),
      };
      const { endpoint } = await deps.saveEndpoint(draft, entry.apiKey);
      const wanted = entry.defaultModel;
      const available = endpoint.models;
      if (wanted && (!available || available.includes(wanted))) deps.selectModel?.(wanted);
      appliedMap[endpoint.id] = now();
      failures.delete(entry.id);
      result.applied.push(endpoint.id);
    } catch (error) {
      const message = redactProvisionError(
        error instanceof Error ? error.message : String(error),
        secrets,
      );
      failures.set(entry.id, { id: entry.id, error: message, at: now() });
      result.failed.push({ id: entry.id, error: message });
      remaining.push(entry);
    }
  }

  result.pending = remaining.length;
  const next: ProvisionFileState = {
    version: PROVISION_VERSION,
    providers: remaining,
    applied: appliedMap,
    failed: [...failures.values()],
  };
  try {
    await deps.write(`${JSON.stringify(next, null, 2)}\n`);
  } catch (error) {
    const secrets = state.providers.map((entry) => entry.apiKey);
    const message = redactProvisionError(
      error instanceof Error ? error.message : String(error),
      secrets,
    );
    const writeError = `Provision file could not be rewritten: ${message}`;
    deps.warn?.(writeError);
    throw new Error(writeError);
  }
  return result;
}
