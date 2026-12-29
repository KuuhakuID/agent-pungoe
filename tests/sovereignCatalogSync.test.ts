import { parseModelIdList, parseOpenAIModelIds } from "../src/providers/customEndpoints";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isCatalogStale,
  mergeDiscoveredModels,
  readLastCatalogSync,
  readProviderCatalogSync,
  writeLastCatalogSync,
  writeProviderCatalogSync,
  CATALOG_SYNC_KEY,
} from "../src/core/catalogSync";
import {
  DEFAULT_SOVEREIGN_SETTINGS,
  parseSovereignSettings,
  sovereignSettings,
  setSovereignSettingsStore,
} from "../src/core/sovereignSettings";

afterEach(() => {
  vi.unstubAllGlobals();
  setSovereignSettingsStore(undefined);
});

function fakeStorage() {
  const map = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => map.set(k, v),
    removeItem: (k: string) => map.delete(k),
  });
  return map;
}

describe("mergeDiscoveredModels", () => {
  it("keeps existing order and appends only genuinely new ids", () => {
    const { models, added } = mergeDiscoveredModels(
      ["gateway-01/a", "gateway-01/b"],
      ["gateway-01/b", "gateway-02/c", "gateway-01/a", "gateway-02/d"],
    );
    expect(models).toEqual(["gateway-01/a", "gateway-01/b", "gateway-02/c", "gateway-02/d"]);
    expect(added).toEqual(["gateway-02/c", "gateway-02/d"]);
  });

  it("never removes a hand-typed model that the provider no longer lists", () => {
    const { models, added } = mergeDiscoveredModels(["my/custom-id"], ["other/model"]);
    expect(models).toContain("my/custom-id");
    expect(added).toEqual(["other/model"]);
  });

  it("dedupes case/format noise via sanitizeModelId and ignores empty entries", () => {
    const { models, added } = mergeDiscoveredModels([], ["  model-A  ", "model-A", ""]);
    expect(models).toEqual(["model-A"]);
    expect(added).toEqual(["model-A"]);
  });

  it("caps at the endpoint limit without dropping existing ids first", () => {
    const existing = Array.from({ length: 49 }, (_, i) => `old-${i}`);
    const { models, added } = mergeDiscoveredModels(existing, ["new-1", "new-2"], 50);
    expect(models).toHaveLength(50);
    expect(added).toEqual(["new-1"]);
    expect(models).toContain("old-48");
  });
});

describe("isCatalogStale", () => {
  const hour = 60 * 60 * 1000;
  it("treats never-synced and invalid timestamps as stale", () => {
    expect(isCatalogStale(0, 6)).toBe(true);
    expect(isCatalogStale(undefined, 6)).toBe(true);
    expect(isCatalogStale(Number.NaN, 6)).toBe(true);
  });
  it("honors the configured window", () => {
    const now = 10 * hour;
    expect(isCatalogStale(now - 5 * hour, 6, now)).toBe(false);
    expect(isCatalogStale(now - 7 * hour, 6, now)).toBe(true);
    expect(isCatalogStale(now - 2 * hour, 1, now)).toBe(true);
  });
});

describe("catalog sync timestamp store", () => {
  it("round-trips through localStorage", () => {
    const map = fakeStorage();
    expect(readLastCatalogSync()).toBe(0);
    writeLastCatalogSync(123456);
    expect(readLastCatalogSync()).toBe(123456);
    expect(map.get(CATALOG_SYNC_KEY)).toBe("123456");
  });
  it("tracks per-provider timestamps independently of the global clock", () => {
    fakeStorage();
    writeProviderCatalogSync("gateway", 111);
    writeProviderCatalogSync("other", 222);
    expect(readProviderCatalogSync("gateway")).toBe(111);
    expect(readProviderCatalogSync("other")).toBe(222);
    expect(readProviderCatalogSync("missing")).toBe(0);
    // Global clock untouched by scoped stamps.
    expect(readLastCatalogSync()).toBe(0);
  });
  it("reads 0 when storage throws", () => {
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("denied");
      },
    });
    expect(readLastCatalogSync()).toBe(0);
    expect(() => writeLastCatalogSync(1)).not.toThrow();
  });
});

describe("sovereign catalog settings", () => {
  it("defaults to auto-refresh on, every 6 hours", () => {
    expect(DEFAULT_SOVEREIGN_SETTINGS.autoRefreshCatalogs).toBe(true);
    expect(DEFAULT_SOVEREIGN_SETTINGS.catalogRefreshHours).toBe(6);
  });
  it("parses and clamps invalid values", () => {
    const parsed = parseSovereignSettings({
      autoRefreshCatalogs: false,
      catalogRefreshHours: 999,
    });
    expect(parsed.autoRefreshCatalogs).toBe(false);
    expect(parsed.catalogRefreshHours).toBe(6);
    const off = parseSovereignSettings({ autoRefreshCatalogs: "nope" });
    expect(off.autoRefreshCatalogs).toBe(true);
  });
});

it("uses the operator cap for discovery, merging and endpoint persistence", () => {
  fakeStorage();
  const data = Array.from({ length: 250 }, (_, i) => ({ id: "model-" + i }));
  expect(parseOpenAIModelIds({ data })).toHaveLength(50);
  sovereignSettings().update({ catalogMaxModels: 200 });
  const { models } = mergeDiscoveredModels([], parseOpenAIModelIds({ data }));
  expect(parseModelIdList(models)).toHaveLength(200);
});
