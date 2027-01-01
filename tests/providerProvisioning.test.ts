import { expect, test } from "vitest";
import {
  PROVISION_FILE,
  applyProviderProvisioning,
  parseProvisionEntry,
  parseProvisionState,
  provisionFileUri,
  redactProvisionError,
  type ProvisionDeps,
} from "../src/core/providerProvisioning.ts";

const KEY = "provider_test_key_0000000000000000000000000000";
const BASE = "https://api.prod.adaptionlabs.ai/api/v1";

function entry(overrides: Record<string, unknown> = {}) {
  return {
    id: "adaption-labs",
    name: "Adaption Labs",
    baseUrl: BASE,
    apiKey: KEY,
    models: ["deepseek-v4.1-flash-1017", "glm-5.2"],
    defaultModel: "deepseek-v4.1-flash-1017",
    reasoning: true,
    vision: false,
    localCompat: true,
    ...overrides,
  };
}

function harness(
  initial: unknown,
  saved: { id: string; models?: string[] } = { id: "adaption-labs" },
) {
  let file: string | undefined = initial === undefined ? undefined : JSON.stringify(initial);
  const calls: {
    saves: Array<{ draft: Record<string, unknown>; apiKey?: string }>;
    models: string[];
  } = { saves: [], models: [] };
  const deps: ProvisionDeps = {
    read: async () => file,
    write: async (text) => {
      file = text;
    },
    endpoints: () => [],
    saveEndpoint: async (draft, apiKey) => {
      calls.saves.push({ draft: draft as Record<string, unknown>, apiKey });
      return {
        endpoint: { id: saved.id, models: saved.models ?? ["deepseek-v4.1-flash-1017", "glm-5.2"] },
      };
    },
    selectModel: (modelId) => {
      calls.models.push(modelId);
    },
    now: () => 1_700_000_000_000,
  };
  return { deps, calls, file: () => file };
}

test("provisionFileUri joins root, dir and file without duplicate slashes", () => {
  expect(provisionFileUri("/storage/files/", "/agent-pungoe/")).toBe(
    `/storage/files/agent-pungoe/${PROVISION_FILE}`,
  );
});

test("parseProvisionEntry normalizes the base URL and derives missing ids", () => {
  const parsed = parseProvisionEntry(entry({ id: undefined, baseUrl: `${BASE}/` }));
  expect(parsed).toMatchObject({
    id: "adaption-labs",
    name: "Adaption Labs",
    baseUrl: BASE,
    apiKey: KEY,
    defaultModel: "deepseek-v4.1-flash-1017",
    reasoning: true,
    vision: false,
    localCompat: true,
  });
});

test("parseProvisionEntry rejects entries without a usable key, URL or name", () => {
  expect(parseProvisionEntry(entry({ apiKey: undefined }))).toBeUndefined();
  expect(parseProvisionEntry(entry({ apiKey: "bad key with spaces" }))).toBeUndefined();
  expect(parseProvisionEntry(entry({ baseUrl: "ftp://example.test/v1" }))).toBeUndefined();
  expect(
    parseProvisionEntry(entry({ baseUrl: "https://user:pass@example.test/v1" })),
  ).toBeUndefined();
  expect(parseProvisionEntry(entry({ name: "" }))).toBeUndefined();
  expect(parseProvisionEntry(null)).toBeUndefined();
});

test("parseProvisionState tolerates broken JSON and invalid rows", () => {
  expect(parseProvisionState("{not json")).toEqual({
    version: 1,
    providers: [],
    applied: {},
    failed: [],
  });
  const state = parseProvisionState(
    JSON.stringify({ providers: [entry(), { name: "x" }, 42], applied: { ok: 5, bad: "x" } }),
  );
  expect(state.providers).toHaveLength(1);
  expect(state.applied).toEqual({ ok: 5 });
});

test("redactProvisionError removes the supplied key and bearer tokens", () => {
  const text = redactProvisionError(`401 from ${BASE}/models with Authorization: Bearer ${KEY}`, [
    KEY,
  ]);
  expect(text).not.toContain(KEY);
  expect(text).toContain("Bearer ***");
  expect(text).toContain("401");
});

test("provisioning applies once, selects the default model, then rewrites the file without secrets", async () => {
  const h = harness({ version: 1, providers: [entry()] });
  const result = await applyProviderProvisioning(h.deps);
  expect(result).toEqual({ applied: ["adaption-labs"], failed: [], pending: 0 });
  expect(h.calls.saves).toHaveLength(1);
  expect(h.calls.saves[0]?.apiKey).toBe(KEY);
  expect(h.calls.saves[0]?.draft).toMatchObject({
    name: "Adaption Labs",
    baseUrl: BASE,
    fetchModels: true,
    vision: false,
    reasoning: true,
    localCompat: true,
  });
  expect(h.calls.models).toEqual(["deepseek-v4.1-flash-1017"]);
  const written = h.file() ?? "";
  expect(written).not.toContain(KEY);
  const state = JSON.parse(written);
  expect(state.providers).toEqual([]);
  expect(state.applied).toEqual({ "adaption-labs": 1_700_000_000_000 });

  // Second boot: nothing pending, nothing re-applied.
  const again = await applyProviderProvisioning(h.deps);
  expect(again).toEqual({ applied: [], failed: [], pending: 0 });
  expect(h.calls.saves).toHaveLength(1);
});

test("failed provisioning keeps the entry pending and records a redacted error", async () => {
  const h = harness({ version: 1, providers: [entry()] });
  h.deps.saveEndpoint = async () => {
    throw new Error(`401 Unauthorized for key ${KEY}`);
  };
  const result = await applyProviderProvisioning(h.deps);
  expect(result.applied).toEqual([]);
  expect(result.pending).toBe(1);
  expect(result.failed[0]?.error).not.toContain(KEY);
  const state = JSON.parse(h.file() ?? "{}");
  expect(state.providers).toHaveLength(1);
  expect(state.failed[0].error).not.toContain(KEY);
  expect(JSON.stringify(state.failed)).not.toContain(KEY);
});

test("an existing endpoint with the same base URL is reused by id", async () => {
  const h = harness({ providers: [entry({ id: undefined })] }, { id: "custom-existing" });
  h.deps.endpoints = () => [{ id: "custom-existing", baseUrl: `${BASE}/`, name: "Existing" }];
  const result = await applyProviderProvisioning(h.deps);
  expect(result.applied).toEqual(["custom-existing"]);
  expect(h.calls.saves[0]?.draft.id).toBe("custom-existing");
});

test("defaultModel that is not in the discovered catalog is not selected", async () => {
  const h = harness({ providers: [entry({ defaultModel: "missing-model" })] });
  await applyProviderProvisioning(h.deps);
  expect(h.calls.models).toEqual([]);
});

test("a write failure never leaks the API key through the warning", async () => {
  const warnings: string[] = [];
  const h = harness({ providers: [entry()] });
  h.deps.write = async () => {
    throw new Error(`disk full while writing ${KEY}`);
  };
  h.deps.warn = (message) => warnings.push(message);
  await applyProviderProvisioning(h.deps);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).not.toContain(KEY);
});

test("provisioning forwards per-model context limits into the endpoint draft", async () => {
  const limits = { "deepseek-v4.1-flash-1017": { contextWindow: 1_048_576, maxTokens: 1_048_576 } };
  const h = harness({ providers: [entry({ modelLimits: limits })] });
  await applyProviderProvisioning(h.deps);
  expect(h.calls.saves[0]?.draft.modelLimits).toEqual(limits);
});

test("an entry without model limits omits the field so existing limits are preserved", async () => {
  const h = harness({ providers: [entry()] });
  await applyProviderProvisioning(h.deps);
  expect(h.calls.saves[0]?.draft.modelLimits).toBeUndefined();
});
