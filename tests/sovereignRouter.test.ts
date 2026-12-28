import { afterEach, describe, expect, it, vi } from "vitest";
import type { CustomEndpoint } from "../src/providers/customEndpoints";
import {
  SovereignSettingsStore,
  setSovereignSettingsStore,
  sovereignSettings,
} from "../src/core/sovereignSettings";
import {
  assertProfileAllows,
  filterRefsForProfile,
  isLocalEndpoint,
  profileOfRef,
} from "../src/core/profileManager";
import {
  isFallbackWorthyStatus,
  looksTransient,
  nextInChain,
  nextKeyFor,
  resetKeyCursor,
  resolveRole,
} from "../src/core/omniModelRouter";

function fakeStorage() {
  const map = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => map.set(k, v),
    removeItem: (k: string) => map.delete(k),
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  setSovereignSettingsStore(undefined);
  resetKeyCursor();
});

const proxyEndpoint: CustomEndpoint = {
  id: "my-gateway",
  name: "My Gateway",
  baseUrl: "https://gw.example.com/v1",
  models: ["gpt-4o"],
  fetchModels: true,
  vision: true,
  reasoning: true,
  localCompat: false,
};

const localEndpoint: CustomEndpoint = {
  id: "ollama-lan",
  name: "Ollama LAN",
  baseUrl: "http://192.168.1.50:11434/v1",
  models: ["llama3.1"],
  fetchModels: true,
  vision: false,
  reasoning: false,
  localCompat: true,
};

describe("ProfileManager", () => {
  it("classifies official, proxy, and local refs", () => {
    expect(profileOfRef({ providerId: "anthropic", modelId: "claude-sonnet-4-5" }, [])).toBe(
      "official",
    );
    expect(
      profileOfRef({ providerId: "my-gateway", modelId: "gpt-4o" }, [proxyEndpoint]),
    ).toBe("proxy");
    expect(
      profileOfRef({ providerId: "ollama-lan", modelId: "llama3.1" }, [localEndpoint]),
    ).toBe("local");
    // Unknown ids are never official.
    expect(profileOfRef({ providerId: "something-else", modelId: "m" }, [])).toBe("proxy");
  });

  it("detects local endpoints by host", () => {
    expect(isLocalEndpoint(localEndpoint)).toBe(true);
    expect(isLocalEndpoint({ baseUrl: "http://127.0.0.1:8080/v1" })).toBe(true);
    expect(isLocalEndpoint({ baseUrl: "http://10.0.0.5:8000/v1" })).toBe(true);
    expect(isLocalEndpoint(proxyEndpoint)).toBe(false);
  });

  it("rejects cross-profile routing and filters chains", () => {
    expect(() =>
      assertProfileAllows(
        "official",
        { providerId: "my-gateway", modelId: "gpt-4o" },
        [proxyEndpoint],
      ),
    ).toThrow(/Refusing to route across profiles/);
    expect(() =>
      assertProfileAllows(
        "official",
        { providerId: "anthropic", modelId: "claude-sonnet-4-5" },
        [proxyEndpoint],
      ),
    ).not.toThrow();

    const filtered = filterRefsForProfile(
      "local",
      [
        { providerId: "anthropic", modelId: "c" },
        { providerId: "ollama-lan", modelId: "llama3.1" },
        { providerId: "my-gateway", modelId: "gpt-4o" },
      ],
      [proxyEndpoint, localEndpoint],
    );
    expect(filtered.map((r) => r.providerId)).toEqual(["ollama-lan"]);
  });
});

describe("OmniModelRouter", () => {
  it("resolves a role inside the pinned profile and falls back to current model otherwise", () => {
    fakeStorage();
    const store = new SovereignSettingsStore();
    setSovereignSettingsStore(store);
    store.update({
      profileId: "official",
      roleModels: {
        coder: { providerId: "my-gateway", modelId: "gpt-4o" }, // wrong profile
        worker: { providerId: "openai", modelId: "gpt-4o-mini" },
      },
      fallbackChains: {
        worker: [
          { providerId: "my-gateway", modelId: "gpt-4o" }, // filtered out
          { providerId: "groq", modelId: "llama-3.3-70b-versatile" },
        ],
      },
    });
    const ctx = {
      customEndpoints: [proxyEndpoint, localEndpoint],
      current: { providerId: "anthropic", modelId: "claude-sonnet-4-5" },
    };
    // coder's configured model is proxy-profile -> falls back to current (official)
    expect(resolveRole("coder", ctx).ref.providerId).toBe("anthropic");
    const worker = resolveRole("worker", ctx);
    expect(worker.ref).toEqual({ providerId: "openai", modelId: "gpt-4o-mini" });
    expect(worker.chain.map((r) => r.providerId)).toEqual(["openai", "groq"]);
  });

  it("walks the fallback chain and stops at the end", () => {
    const chain = [
      { providerId: "a", modelId: "1" },
      { providerId: "b", modelId: "2" },
      { providerId: "c", modelId: "3" },
    ];
    expect(nextInChain(chain, chain[0]!)).toEqual(chain[1]);
    expect(nextInChain(chain, chain[2]!)).toBeUndefined();
    expect(nextInChain(chain, { providerId: "z", modelId: "9" })).toEqual(chain[0]);
  });

  it("classifies transient failures", () => {
    expect(isFallbackWorthyStatus(429)).toBe(true);
    expect(isFallbackWorthyStatus(503)).toBe(true);
    expect(isFallbackWorthyStatus(404)).toBe(false);
    expect(looksTransient(new Error("HTTP 429 rate limited"))).toBe(true);
    expect(looksTransient(new Error("Request timed out after 30s"))).toBe(true);
    expect(looksTransient(new Error("invalid api key"))).toBe(false);
  });

  it("rotates multi-key pools round-robin and yields undefined without a pool", () => {
    fakeStorage();
    const store = new SovereignSettingsStore();
    setSovereignSettingsStore(store);
    store.update({ keyPools: { openrouter: [" k1 ", "k2", "k3"] } });
    expect(nextKeyFor("openrouter")).toBe("k1");
    expect(nextKeyFor("openrouter")).toBe("k2");
    expect(nextKeyFor("openrouter")).toBe("k3");
    expect(nextKeyFor("openrouter")).toBe("k1");
    expect(nextKeyFor("anthropic")).toBeUndefined();
    expect(sovereignSettings().value.keyPools.openrouter).toEqual([" k1 ", "k2", "k3"]);
  });
});
