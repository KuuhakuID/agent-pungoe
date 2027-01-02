import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { AgentController } from "../src/app/agentController";
import { seedGlobalAssets, SOVEREIGN_VERSION } from "../src/bundled/FirstBootBootstrapper";
import { ExtensionRegistry } from "../src/core/extensionRegistry";
import { ROUTE_HEALTH_STORAGE_KEY, routeHealthKey } from "../src/core/routeHealth";
import {
  resetRouteHealthRuntimeForTests,
  routeHealthEntries,
  sharedRouteNextTryAt,
} from "../src/core/routeHealthRuntime";
import { DEFAULT_SETTINGS, SettingsStore } from "../src/core/settings";
import { setSovereignSettingsStore, sovereignSettings } from "../src/core/sovereignSettings";
import { MutationGate } from "../src/permissions/mutationGate";
import { PortableCredentialStore } from "../src/platform/credentials";
import {
  AGENT_DB_NAME,
  idbRequest,
  idbTransaction,
  openAgentDatabase,
} from "../src/platform/idbFileSystem";
import { MemoryKvStore } from "../src/platform/kvStore";
import { ProviderRegistry } from "../src/providers/providerRegistry";
import { AgentSession } from "../src/session/agentSession";
import { ChatStore } from "../src/session/chatStore";
import { loadWorkspaceResources } from "../src/session/workspaceResources";
import { sponsorConsent, setSponsorConsent } from "../src/suggestions/preferences";
import type { PungoeWorkspace } from "../src/workspace/pungoeWorkspace";

const LEGACY_PROVIDER = ["opencode", "acode"].join("-");
const PROVIDER = "opencode-pungoe";
const SOVEREIGN_SETTINGS = "agent-pungoe.sovereign.settings.v1";
const LEGACY_SOVEREIGN_SETTINGS = "acode.sovereign.settings.v1";
const POOL_SECRET = "agent-pungoe.keyPools.v1";
const IDB_MARKER = "agent-pungoe.idb-migrated.v1";
const LEGACY_DB = "acode-ai-agent-chats";
const STORES = ["nodes", "chunks", "chats"];

function memoryLocalStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key: string) => (data.has(key) ? (data.get(key) as string) : null),
    setItem: (key: string, value: string) => {
      data.set(key, String(value));
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
    clear: () => data.clear(),
    key: (index: number) => [...data.keys()][index] ?? null,
    get length() {
      return data.size;
    },
  };
}

beforeEach(() => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("localStorage", memoryLocalStorage());
  vi.stubGlobal("window", {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setSovereignSettingsStore(undefined);
});

test("settings stored under the pre-rename key migrate once", () => {
  const storage = memoryLocalStorage({
    "acode.ai-agent.settings.v1": JSON.stringify({
      providerId: LEGACY_PROVIDER,
      modelId: "qwen/qwen3.7-flash",
      globalSkillRoots: [
        "file:///data/user/0/com.foxdebug.acode/files/acode-sovereign/skills",
        "file:///custom/untouched",
      ],
    }),
  });
  vi.stubGlobal("localStorage", storage);
  const store = new SettingsStore();
  expect(store.value.providerId).toBe("opencode-pungoe");
  expect(store.value.globalSkillRoots).toEqual([
    "file:///data/user/0/com.foxdebug.acode/files/agent-pungoe/skills",
    "file:///custom/untouched",
  ]);
  expect(storage.data.has("agent-pungoe.settings.v1")).toBe(true);
  expect(storage.data.has("acode.ai-agent.settings.v1")).toBe(false);
  // A later boot reads the migrated key and keeps the selection.
  const again = new SettingsStore();
  expect(again.value.providerId).toBe("opencode-pungoe");
});

test("existing settings under the new key win over the legacy key", () => {
  const storage = memoryLocalStorage({
    "agent-pungoe.settings.v1": JSON.stringify({ providerId: "adaption-labs", modelId: "m2" }),
    "acode.ai-agent.settings.v1": JSON.stringify({ providerId: "openrouter", modelId: "m1" }),
  });
  vi.stubGlobal("localStorage", storage);
  const store = new SettingsStore();
  expect(store.value.providerId).toBe("adaption-labs");
  expect(storage.data.has("acode.ai-agent.settings.v1")).toBe(true);
});

test.each([false, true])(
  "rewrites provider aliases in current settings (canonical endpoint present: %s)",
  (hasCanonicalEndpoint) => {
    const key = "agent-pungoe.settings.v1";
    const endpoint = {
      id: LEGACY_PROVIDER,
      name: "Old bridge",
      baseUrl: "http://localhost:8080/v1",
    };
    const canonical = {
      ...endpoint,
      id: PROVIDER,
      name: "New bridge",
      baseUrl: "http://localhost:9090/v1",
    };
    const storage = memoryLocalStorage({
      [key]: JSON.stringify({
        providerId: LEGACY_PROVIDER,
        customEndpoints: hasCanonicalEndpoint ? [endpoint, canonical] : [endpoint],
        customModels: {
          [LEGACY_PROVIDER]: ["shared", "old"],
          [PROVIDER]: ["new", "shared"],
          openrouter: ["other"],
        },
      }),
    });
    vi.stubGlobal("localStorage", storage);
    const settings = new SettingsStore().value;
    expect(settings.providerId).toBe(PROVIDER);
    expect(settings.customEndpoints).toMatchObject([
      hasCanonicalEndpoint ? canonical : { ...endpoint, id: PROVIDER },
    ]);
    expect(settings.customModels).toEqual({
      [PROVIDER]: ["new", "shared", "old"],
      openrouter: ["other"],
    });
    expect(JSON.parse(storage.getItem(key)!)).toEqual(settings);
  },
);

test("sovereign settings stored under the pre-rename key migrate once", () => {
  const storage = memoryLocalStorage({
    "acode.sovereign.settings.v1": JSON.stringify({ godMode: true, harnessMode: "codex" }),
  });
  vi.stubGlobal("localStorage", storage);
  expect(sovereignSettings().value.godMode).toBe(true);
  expect(sovereignSettings().value.harnessMode).toBe("codex");
  expect(storage.data.has("agent-pungoe.sovereign.settings.v1")).toBe(true);
  expect(storage.data.has("acode.sovereign.settings.v1")).toBe(false);
});

test("sponsor consent from the pre-rename key is honoured and then stored under the new key", () => {
  const storage = memoryLocalStorage({ "acode.ai-agent.sponsors.v1": "allowed" });
  vi.stubGlobal("localStorage", storage);
  expect(sponsorConsent()).toBe("allowed");
  setSponsorConsent("declined");
  expect(storage.data.get("agent-pungoe.sponsors.v1")).toBe("declined");
  expect(storage.data.has("acode.ai-agent.sponsors.v1")).toBe(false);
});

function openChatDatabase(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(name, 1);
    open.onupgradeneeded = () => {
      const db = open.result;
      db.createObjectStore("nodes", { keyPath: "path" });
      db.createObjectStore("chunks");
      db.createObjectStore("chats", { keyPath: "id" });
    };
    open.onsuccess = () => resolve(open.result);
    open.onerror = () => reject(open.error);
  });
}

const legacyNode = { path: "/c1.jsonl", kind: "file", size: 5, mtimeMs: 1, chunks: 1 };
const chunkKey = [legacyNode.path, 0];
const legacyChat = { id: "c1", title: "Old chat" };

async function seedLegacyChat(): Promise<void> {
  const db = await openChatDatabase(LEGACY_DB);
  try {
    await idbTransaction(db, STORES, "readwrite", async (tx) => {
      tx.objectStore("nodes").put(legacyNode);
      tx.objectStore("chunks").put("hello", chunkKey);
      tx.objectStore("chats").put(legacyChat);
    });
  } finally {
    db.close();
  }
}

function readChatRecords(db: IDBDatabase) {
  return idbTransaction(db, STORES, "readonly", (tx) =>
    Promise.all([
      idbRequest(tx.objectStore("nodes").get(legacyNode.path)),
      idbRequest(tx.objectStore("chunks").get(chunkKey)),
      idbRequest(tx.objectStore("chats").get(legacyChat.id)),
    ]),
  );
}

test.each([true, false])(
  "copies legacy chats alongside concurrent opens (databases API: %s)",
  async (hasDatabases) => {
    await seedLegacyChat();
    if (!hasDatabases) Object.defineProperty(indexedDB, "databases", { value: undefined });
    const write = vi.spyOn(IDBObjectStore.prototype, "put");
    const dbs = await Promise.all([openAgentDatabase(), openAgentDatabase()]);
    try {
      for (const db of dbs)
        expect(await readChatRecords(db)).toEqual([legacyNode, "hello", legacyChat]);
      expect(write).toHaveBeenCalledTimes(3);
      expect(localStorage.getItem(IDB_MARKER)).toBe("1");
    } finally {
      dbs.forEach((db) => db.close());
    }
  },
);

test("probing a missing legacy database leaves it absent and logs no error", async () => {
  const listDatabases = indexedDB.databases.bind(indexedDB);
  Object.defineProperty(indexedDB, "databases", { value: undefined });
  const warn = vi.spyOn(console, "warn");
  const db = await openAgentDatabase();
  db.close();
  expect((await listDatabases()).map(({ name }) => name)).not.toContain(LEGACY_DB);
  expect(localStorage.getItem(IDB_MARKER)).toBeNull();
  expect(warn).not.toHaveBeenCalled();
});

test("rolls back a late copy failure and retries all three stores on the next open", async () => {
  await seedLegacyChat();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const put = IDBObjectStore.prototype.put;
  const write = vi
    .spyOn(IDBObjectStore.prototype, "put")
    .mockImplementation(function (this: IDBObjectStore, value, key) {
      if (this.transaction.db.name === AGENT_DB_NAME && this.name === "chats")
        throw new Error("Injected chat write failure");
      return put.call(this, value, key);
    });
  const failed = await openAgentDatabase();
  try {
    expect(write).toHaveBeenCalledTimes(3);
    expect(await readChatRecords(failed)).toEqual([undefined, undefined, undefined]);
    expect(localStorage.getItem(IDB_MARKER)).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  } finally {
    failed.close();
    write.mockRestore();
  }
  const retried = await openAgentDatabase();
  try {
    expect(await readChatRecords(retried)).toEqual([legacyNode, "hello", legacyChat]);
    expect(localStorage.getItem(IDB_MARKER)).toBe("1");
  } finally {
    retried.close();
  }
});

test("the durable marker prevents re-import after the target chats are deleted and the plugin reloads", async () => {
  await seedLegacyChat();
  const db = await openAgentDatabase();
  try {
    await idbTransaction(db, STORES, "readwrite", async (tx) => {
      await Promise.all(STORES.map((store) => idbRequest(tx.objectStore(store).clear())));
    });
    expect(localStorage.getItem(IDB_MARKER)).toBe("1");
  } finally {
    db.close();
  }
  vi.resetModules();
  const fresh = await (await import("../src/platform/idbFileSystem")).openAgentDatabase();
  try {
    expect(await readChatRecords(fresh)).toEqual([undefined, undefined, undefined]);
  } finally {
    fresh.close();
  }
});

test("a populated target wins over the legacy database", async () => {
  await seedLegacyChat();
  const target = await openChatDatabase(AGENT_DB_NAME);
  await idbTransaction(target, ["chats"], "readwrite", async (tx) => {
    await idbRequest(tx.objectStore("chats").put({ id: "current", title: "Current chat" }));
  });
  target.close();
  const db = await openAgentDatabase();
  try {
    expect(await readChatRecords(db)).toEqual([undefined, undefined, undefined]);
    expect(localStorage.getItem(IDB_MARKER)).toBe("1");
  } finally {
    db.close();
  }
});

test("a blocked localStorage marker still prevents re-import within the current WebView", async () => {
  vi.stubGlobal("localStorage", {
    getItem: () => {
      throw new Error("Storage denied");
    },
    setItem: () => {
      throw new Error("Storage denied");
    },
  });
  await seedLegacyChat();
  const db = await openAgentDatabase();
  try {
    expect(await readChatRecords(db)).toEqual([legacyNode, "hello", legacyChat]);
    await idbTransaction(db, STORES, "readwrite", async (tx) => {
      await Promise.all(STORES.map((store) => idbRequest(tx.objectStore(store).clear())));
    });
  } finally {
    db.close();
  }
  const reopened = await openAgentDatabase();
  try {
    expect(await readChatRecords(reopened)).toEqual([undefined, undefined, undefined]);
  } finally {
    reopened.close();
  }
});

test("route health restores canonical provider and route keys with quarantine intact", async () => {
  const kv = new MemoryKvStore();
  const now = Date.now();
  const oldKey = JSON.stringify(["default", LEGACY_PROVIDER, "local", "default"]);
  const ref = { providerId: PROVIDER, modelId: "local" };
  await kv.set(ROUTE_HEALTH_STORAGE_KEY, {
    version: 1,
    entries: {
      [oldKey]: {
        key: oldKey,
        profileId: "default",
        providerId: LEGACY_PROVIDER,
        modelId: "local",
        credentialRef: "default",
        failures: 2,
        updatedAt: now,
        quarantinedUntilMs: now + 5000,
      },
    },
  });
  resetRouteHealthRuntimeForTests(kv);
  expect(await routeHealthEntries(now)).toMatchObject([
    { key: routeHealthKey(ref), providerId: PROVIDER, failures: 2 },
  ]);
  expect(await sharedRouteNextTryAt(ref, now)).toBe(now + 5000);
  expect(await sharedRouteNextTryAt({ ...ref, providerId: LEGACY_PROVIDER }, now)).toBe(now + 5000);
});

function emptyWorkspace() {
  return {
    info: { id: "demo", name: "Demo", rootUri: "file:///workspace", scheme: "file", remote: false },
    walk: async () => ({}),
    list: async () => [],
    readText: async () => {
      throw new Error("File missing");
    },
  } as unknown as PungoeWorkspace;
}

test("restoring chat metadata keeps the old chat on its renamed model and persists the change", async () => {
  vi.stubGlobal("acode", { require: () => undefined });
  const db = await openAgentDatabase();
  const store = new ChatStore(Promise.resolve(db));
  const models = [
    {
      id: PROVIDER,
      name: "Bridge",
      baseUrl: "http://localhost:8080/v1",
      models: ["local"],
      fetchModels: false,
      vision: false,
      reasoning: false,
      localCompat: true,
    },
  ];
  const providers = new ProviderRegistry(
    new PortableCredentialStore(null),
    () => ({}),
    undefined,
    () => models,
  );
  const meta = {
    ...legacyChat,
    workspaceId: "demo",
    workspaceName: "Demo",
    createdAt: 1,
    updatedAt: 2,
    model: { providerId: LEGACY_PROVIDER, modelId: "local", thinkingLevel: "off" as const },
  };
  await store.save(meta);
  const session = new AgentSession({
    meta: store.get(meta.id)!,
    workspace: emptyWorkspace(),
    providers,
    extensions: new ExtensionRegistry(),
    settings: () => DEFAULT_SETTINGS,
    store,
    mutationGate: new MutationGate(),
  });
  try {
    await session.initialize();
    expect(session.model).toEqual({ ...meta.model, providerId: PROVIDER });
    const reopened = new ChatStore(Promise.resolve(db));
    await reopened.hydrate();
    expect(reopened.get(meta.id)).toMatchObject({ updatedAt: 2, model: session.model });
  } finally {
    await session.dispose();
    db.close();
  }
});

function secretHost() {
  const secrets = new Map<string, string>();
  const setSecret = vi.fn(async (key: string, value: string) => {
    secrets.set(key, value);
  });
  const context = {
    getSecret: async (key: string, fallback = "") => secrets.get(key) ?? fallback,
    setSecret,
  } as unknown as Acode.PluginContext;
  return { context, secrets, setSecret };
}

function controllerForSecrets(context: Acode.PluginContext) {
  const controller = new AgentController(context);
  vi.spyOn(controller.providers, "restoreCatalogs").mockResolvedValue(undefined);
  vi.spyOn(controller.providers, "refreshModelAvailability").mockResolvedValue([]);
  vi.spyOn(controller, "syncModelCatalogs").mockResolvedValue({ ran: false, providers: [] });
  return controller;
}

test.each([SOVEREIGN_SETTINGS, LEGACY_SOVEREIGN_SETTINGS])(
  "moves aliased sovereign key pools from %s into host secrets and syncs updates",
  async (settingsKey) => {
    const ref = { providerId: LEGACY_PROVIDER, modelId: "local" };
    const storage = memoryLocalStorage({
      [settingsKey]: JSON.stringify({
        roleModels: { coder: ref },
        fallbackChains: { coder: [ref, { providerId: "openrouter", modelId: "remote" }] },
        keyPools: { [LEGACY_PROVIDER]: ["fixture-a", "fixture-b"], [PROVIDER]: ["fixture-b"] },
      }),
    });
    const host = secretHost();
    host.secrets.set(
      POOL_SECRET,
      JSON.stringify({ [LEGACY_PROVIDER]: ["fixture-secret"], openrouter: ["fixture-c"] }),
    );
    const localWrites = vi.spyOn(storage, "setItem");
    vi.stubGlobal("localStorage", storage);
    const controller = controllerForSecrets(host.context);
    try {
      await controller.initialize();
      const current = { ...ref, providerId: PROVIDER };
      const pools = {
        [PROVIDER]: ["fixture-secret", "fixture-b", "fixture-a"],
        openrouter: ["fixture-c"],
      };
      expect(sovereignSettings().value).toMatchObject({
        roleModels: { coder: current },
        fallbackChains: { coder: [current, { providerId: "openrouter", modelId: "remote" }] },
        keyPools: pools,
      });
      expect(JSON.parse(host.secrets.get(POOL_SECRET)!)).toEqual(pools);
      expect(storage.getItem(LEGACY_SOVEREIGN_SETTINGS)).toBeNull();
      const local = JSON.parse(storage.getItem(SOVEREIGN_SETTINGS)!);
      expect(local).toMatchObject({
        roleModels: { coder: current },
        fallbackChains: { coder: [current, { providerId: "openrouter", modelId: "remote" }] },
      });
      expect(local).not.toHaveProperty("keyPools");
      await controller.credentials.setApiKey("openrouter", "fixture-individual");
      expect(await controller.credentials.list()).toEqual([
        { providerId: "openrouter", type: "api_key" },
      ]);
      await controller.credentials.delete("openrouter");
      expect(await controller.credentials.list()).toEqual([]);
      expect(JSON.parse(host.secrets.get(POOL_SECRET)!)).toEqual(pools);
      sovereignSettings().update({ keyPools: { [PROVIDER]: ["fixture-d"] } });
      expect(sovereignSettings().value.keyPools).toEqual({ [PROVIDER]: ["fixture-d"] });
    } finally {
      await controller.dispose();
    }
    expect(JSON.parse(host.secrets.get(POOL_SECRET)!)).toEqual({ [PROVIDER]: ["fixture-d"] });
    expect(JSON.parse(storage.getItem(SOVEREIGN_SETTINGS)!)).not.toHaveProperty("keyPools");

    setSovereignSettingsStore(undefined);
    const reloaded = controllerForSecrets(host.context);
    try {
      await reloaded.initialize();
      expect(sovereignSettings().value.keyPools).toEqual({ [PROVIDER]: ["fixture-d"] });
      sovereignSettings().update({ keyPools: {} });
      expect(sovereignSettings().value.keyPools).toEqual({});
    } finally {
      await reloaded.dispose();
    }
    expect(JSON.parse(host.secrets.get(POOL_SECRET)!)).toEqual({});
    for (const [key, value] of localWrites.mock.calls) {
      if (key === SOVEREIGN_SETTINGS) expect(JSON.parse(value)).not.toHaveProperty("keyPools");
    }
  },
);

test("retains legacy pools on a failed host write and retries on startup", async () => {
  const raw = JSON.stringify({ keyPools: { [LEGACY_PROVIDER]: ["fixture-a"] } });
  const storage = memoryLocalStorage({ [SOVEREIGN_SETTINGS]: raw });
  vi.stubGlobal("localStorage", storage);
  const host = secretHost();
  host.setSecret.mockRejectedValueOnce(new Error("Secret store denied the write"));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const first = controllerForSecrets(host.context);
  try {
    await first.initialize();
    expect(warn).toHaveBeenCalledWith("Sovereign key pools could not be synced with host secrets");
    expect(sovereignSettings().value.keyPools).toEqual({ [PROVIDER]: ["fixture-a"] });
    expect(storage.getItem(SOVEREIGN_SETTINGS)).toBe(raw);
  } finally {
    await first.dispose();
  }
  setSovereignSettingsStore(undefined);
  const retried = controllerForSecrets(host.context);
  try {
    await retried.initialize();
    expect(JSON.parse(host.secrets.get(POOL_SECRET)!)).toEqual({ [PROVIDER]: ["fixture-a"] });
    expect(JSON.parse(storage.getItem(SOVEREIGN_SETTINGS)!)).not.toHaveProperty("keyPools");
  } finally {
    await retried.dispose();
  }
});

const LEGACY_SEED = "/data/acode-sovereign";
const SEED = "/data/agent-pungoe";

function seedFileSystem(
  initial: Record<string, string | Uint8Array>,
  fail?: (path: string) => boolean,
) {
  const files = new Map(Object.entries(initial));
  const directories = new Set(["/data"]);
  for (const file of files.keys()) {
    let dir = file.slice(0, file.lastIndexOf("/"));
    while (dir) {
      directories.add(dir);
      dir = dir.slice(0, dir.lastIndexOf("/"));
    }
  }
  const joinUrl = (base: string, name: string) => `${base}/${name}`;
  vi.stubGlobal("DATA_STORAGE", "/data");
  vi.stubGlobal("acode", {
    joinUrl,
    fsOperation: (path: string) => ({
      exists: async () => files.has(path) || directories.has(path),
      lsDir: async () =>
        [...new Set([...files.keys(), ...directories])].flatMap((url) =>
          url.slice(0, url.lastIndexOf("/")) === path
            ? [
                {
                  url,
                  name: url.slice(url.lastIndexOf("/") + 1),
                  isDirectory: directories.has(url),
                  isFile: files.has(url),
                },
              ]
            : [],
        ),
      readFile: async () => files.get(path),
      writeFile: async (content: string) => files.set(path, content),
      createDirectory: async (name: string) => directories.add(joinUrl(path, name)),
      createFile: async (name: string, content: string) => files.set(joinUrl(path, name), content),
      copyTo: async (destination: string) => {
        const output = joinUrl(destination, path.slice(path.lastIndexOf("/") + 1));
        if (fail?.(path) || files.has(output)) throw new Error("Copy failed");
        files.set(output, files.get(path)!);
      },
    }),
  });
  return files;
}

test("seeding repairs bundled skills and preserves legacy skills and prompts recursively", async () => {
  const bundled = "---\nname: bundled\ndescription: Bundled skill\n---\nBundled contents";
  const notes = new Uint8Array([0, 255, 1]);
  const files = seedFileSystem({
    [`${SEED}/skills/bundled/SKILL.md`]: "Broken",
    [`${SEED}/prompts/existing.md`]: "Current prompt",
    [`${LEGACY_SEED}/skills/bundled/SKILL.md`]: "Old bundled content",
    [`${LEGACY_SEED}/skills/custom/SKILL.md`]: "User skill",
    [`${LEGACY_SEED}/skills/custom/assets/data.bin`]: notes,
    [`${LEGACY_SEED}/prompts/existing.md`]: "Old prompt",
    [`${LEGACY_SEED}/prompts/nested/custom.md`]: "User prompt",
  });
  const manifest = {
    version: SOVEREIGN_VERSION,
    workspace: [{ path: "AGENTS.md", content: "Workspace", kind: "workspace" }],
    global: [{ path: "skills/bundled/SKILL.md", content: bundled, kind: "skill" }],
  };
  const report = await seedGlobalAssets(
    async () => new TextEncoder().encode(JSON.stringify(manifest)).buffer,
  );
  expect(report.globalRoots).toEqual([`${SEED}/skills`, `${SEED}/prompts`]);
  expect(files.get(`${SEED}/skills/bundled/SKILL.md`)).toBe(bundled);
  expect(files.get(`${SEED}/skills/custom/SKILL.md`)).toBe("User skill");
  expect(files.get(`${SEED}/skills/custom/assets/data.bin`)).toEqual(notes);
  expect(files.get(`${SEED}/prompts/existing.md`)).toBe("Current prompt");
  expect(files.get(`${SEED}/prompts/nested/custom.md`)).toBe("User prompt");
});

test("failed legacy copies leave both kinds of resources discoverable and retry on the next boot", async () => {
  let fail = true;
  const files = seedFileSystem(
    {
      [`${SEED}/.sovereign-version`]: SOVEREIGN_VERSION,
      [`${LEGACY_SEED}/skills/custom/SKILL.md`]:
        "---\nname: custom\ndescription: User skill\n---\nCustom",
      [`${LEGACY_SEED}/prompts/custom.md`]: "User prompt",
    },
    () => fail,
  );
  const report = await seedGlobalAssets();
  expect(report.globalRoots).toEqual([
    `${SEED}/skills`,
    `${SEED}/prompts`,
    `${LEGACY_SEED}/skills`,
    `${LEGACY_SEED}/prompts`,
  ]);
  const resources = await loadWorkspaceResources(emptyWorkspace(), report.globalRoots);
  expect(resources.skills).toMatchObject([{ name: "custom" }]);
  expect(resources.promptTemplates).toMatchObject([{ name: "custom" }]);
  fail = false;
  expect((await seedGlobalAssets()).globalRoots).toEqual([`${SEED}/skills`, `${SEED}/prompts`]);
  expect(files.get(`${SEED}/prompts/custom.md`)).toBe("User prompt");
});

test("a host without lsDir keeps an existing legacy root available", async () => {
  const oldSkills = `${LEGACY_SEED}/skills`;
  vi.stubGlobal("DATA_STORAGE", "/data");
  vi.stubGlobal("acode", {
    joinUrl: (base: string, name: string) => `${base}/${name}`,
    fsOperation: (path: string) => ({
      exists: async () => path === oldSkills || path === `${SEED}/.sovereign-version`,
      readFile: async () => SOVEREIGN_VERSION,
    }),
  });
  expect((await seedGlobalAssets()).globalRoots).toContain(oldSkills);
});
