import "fake-indexeddb/auto";
import { afterEach, expect, test, vi } from "vitest";
import { AgentController } from "../src/app/agentController";
import { LEGACY_SEED_DIRS, SOVEREIGN_SEED_DIR } from "../src/bundled/runtimeAssets";
import { finalizeCustomEndpoint } from "../src/providers/customEndpoints";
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

test("a missing provision file is an empty result and is left untouched", async () => {
  const h = harness(undefined);
  await expect(applyProviderProvisioning(h.deps)).resolves.toEqual({
    applied: [],
    failed: [],
    pending: 0,
  });
  expect(h.calls.saves).toHaveLength(0);
  expect(h.file()).toBeUndefined();
});

test("a provision file read error rejects before saving an endpoint", async () => {
  const h = harness({ providers: [entry()] });
  h.deps.read = async () => {
    throw new Error("storage unavailable");
  };
  await expect(applyProviderProvisioning(h.deps)).rejects.toThrow("storage unavailable");
  expect(h.calls.saves).toHaveLength(0);
});

test("a provision file write error warns and rejects with the key redacted", async () => {
  const warnings: string[] = [];
  const h = harness({ providers: [entry()] });
  h.deps.write = async () => {
    throw new Error(`disk full while writing ${KEY}`);
  };
  h.deps.warn = (message) => warnings.push(message);
  const message = "Provision file could not be rewritten: disk full while writing ***";
  await expect(applyProviderProvisioning(h.deps)).rejects.toThrow(new Error(message));
  expect(warnings).toEqual([message]);
  expect(h.calls.saves).toHaveLength(1);
  expect(parseProvisionState(h.file()).providers).toHaveLength(1);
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

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function bootFixture(seed: string = SOVEREIGN_SEED_DIR) {
  const dir = `/data/${seed}`;
  const path = `${dir}/${PROVISION_FILE}`;
  const source = JSON.stringify({ providers: [entry()] });
  const files = new Map([[path, source]]);
  const events: string[] = [];
  const read = vi.fn(async () => files.get(path));
  const write = vi.fn(async (text: string) => {
    events.push("write");
    files.set(path, text);
  });
  const create = vi.fn(async (text: string) => {
    events.push("create");
    files.set(path, text);
  });
  vi.stubGlobal("DATA_STORAGE", "/data");
  vi.stubGlobal("window", {});
  const setItem = vi.fn();
  vi.stubGlobal("localStorage", { getItem: () => null, setItem });
  vi.stubGlobal("acode", {
    require: () => undefined,
    joinUrl: (base: string, name: string) => `${base}/${name}`,
    fsOperation: (uri: string) => ({
      exists: async () => files.has(uri),
      readFile: uri === path ? read : async () => files.get(uri),
      writeFile: write,
      delete: async () => {
        events.push("delete");
        files.delete(uri);
      },
      createFile: async (name: string, text: string) => {
        if (name === PROVISION_FILE) await create(text);
        else files.set(`${uri}/${name}`, text);
      },
    }),
  });
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const controller = new AgentController(null);
  vi.spyOn(controller, "syncModelCatalogs").mockResolvedValue({ ran: false, providers: [] });
  vi.spyOn(controller.providers, "restoreCatalogs").mockResolvedValue(undefined);
  vi.spyOn(controller.providers, "refreshModelAvailability").mockResolvedValue([]);
  vi.spyOn(controller.providers, "refreshModel").mockImplementation(async (id, model) =>
    controller.providers.resolveModel(id, model),
  );
  const save = vi.spyOn(controller, "saveCustomEndpoint").mockImplementation(async (draft) => {
    const endpoint = finalizeCustomEndpoint(draft, []);
    controller.settings.update({ customEndpoints: [endpoint] });
    return { endpoint, removedApiKey: false };
  });
  const boot = async () => {
    try {
      await controller.initialize();
    } finally {
      await controller.dispose();
    }
  };
  const status = () => JSON.parse(files.get(`${dir}/provision.status.json`) ?? "{}");
  return { boot, files, path, source, events, read, write, create, save, warn, status, setItem };
}

test("controller rewrites provisioning in place and verifies the sanitized result", async () => {
  const fixture = bootFixture();
  await fixture.boot();
  expect(fixture.events).toEqual(["write"]);
  expect(fixture.read).toHaveBeenCalledTimes(2);
  expect(fixture.files.get(fixture.path)).not.toContain(KEY);
  expect(fixture.status()).toMatchObject({ stage: "done", pending: 0 });
});

test("a read-only pending legacy file is replaced only after overwrite fails", async () => {
  const fixture = bootFixture(LEGACY_SEED_DIRS[0]);
  fixture.write.mockImplementationOnce(async () => {
    fixture.events.push("EACCES");
    throw new Error("EACCES");
  });
  await fixture.boot();
  expect(fixture.events).toEqual(["EACCES", "delete", "create"]);
  expect(fixture.files.get(fixture.path)).not.toContain(KEY);
  expect(fixture.status()).toMatchObject({ stage: "done", uri: fixture.path });
});

test.each(["empty legacy", "current exists"])(
  "controller skips legacy provisioning when %s",
  async (kind) => {
    const fixture = bootFixture(LEGACY_SEED_DIRS[0]);
    const empty = JSON.stringify({ providers: [] });
    fixture.files.set(
      kind === "empty legacy" ? fixture.path : `/data/${SOVEREIGN_SEED_DIR}/${PROVISION_FILE}`,
      empty,
    );
    await fixture.boot();
    expect(fixture.save).not.toHaveBeenCalled();
    expect(fixture.events).toEqual([]);
  },
);

test.each(["read", "create", "verify", "settings"])(
  "controller records a redacted %s failure and retains pending input",
  async (kind) => {
    const fixture = bootFixture();
    if (kind === "read") fixture.read.mockRejectedValueOnce(new Error(`Bearer ${KEY}`));
    if (kind === "create") {
      fixture.write.mockRejectedValueOnce(new Error("EACCES"));
      fixture.create.mockRejectedValueOnce(new Error(`disk full ${KEY}`));
    }
    if (kind === "verify") fixture.write.mockResolvedValueOnce(undefined);
    if (kind === "settings")
      fixture.setItem.mockImplementation(() => {
        throw new Error("quota");
      });
    await expect(fixture.boot()).resolves.toBeUndefined();
    expect(fixture.status()).toMatchObject({ stage: "error", error: expect.any(String) });
    expect(JSON.stringify([fixture.status(), fixture.warn.mock.calls])).not.toContain(KEY);
    expect(fixture.files.get(fixture.path)).toBe(fixture.source);
  },
);
