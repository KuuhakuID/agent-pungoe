import "fake-indexeddb/auto";
import { afterEach, expect, test, vi } from "vitest";
import { SettingsStore } from "../src/core/settings";
import { setSovereignSettingsStore, sovereignSettings } from "../src/core/sovereignSettings";
import { sponsorConsent, setSponsorConsent } from "../src/suggestions/preferences";
import { openAgentDatabase } from "../src/platform/idbFileSystem";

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

afterEach(() => {
  vi.unstubAllGlobals();
  setSovereignSettingsStore(undefined);
});

test("settings stored under the pre-rename key migrate once", () => {
  const storage = memoryLocalStorage({
    "acode.ai-agent.settings.v1": JSON.stringify({
      providerId: "opencode-acode",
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

test("chats stored in the pre-rename IndexedDB are copied into the new database", async () => {
  await new Promise<void>((resolve, reject) => {
    const open = indexedDB.open("acode-ai-agent-chats", 1);
    open.onupgradeneeded = () => {
      const db = open.result;
      db.createObjectStore("nodes", { keyPath: "path" });
      db.createObjectStore("chunks");
      db.createObjectStore("chats", { keyPath: "id" });
    };
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction(["nodes", "chunks", "chats"], "readwrite");
      tx.objectStore("nodes").put({
        path: "/c1.jsonl",
        kind: "file",
        size: 5,
        mtimeMs: 1,
        chunks: 1,
      });
      tx.objectStore("chunks").put("hello", ["/c1.jsonl", 0]);
      tx.objectStore("chats").put({ id: "c1", title: "Old chat" });
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => reject(tx.error);
    };
    open.onerror = () => reject(open.error);
  });

  const db = await openAgentDatabase();
  try {
    const chunk = await new Promise((resolve, reject) => {
      const request = db
        .transaction("chunks", "readonly")
        .objectStore("chunks")
        .get(["/c1.jsonl", 0]);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const chat = await new Promise((resolve, reject) => {
      const request = db.transaction("chats", "readonly").objectStore("chats").get("c1");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    expect(chunk).toBe("hello");
    expect(chat).toEqual({ id: "c1", title: "Old chat" });
  } finally {
    db.close();
  }
});
