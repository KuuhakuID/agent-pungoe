import { existsSync, readFileSync } from "node:fs";
import { afterEach, expect, test, vi } from "vitest";
import plugin from "../plugin.json";
import { BUNDLED_GLOBAL_FILES, BUNDLED_WORKSPACE_FILES } from "../src/bundled/assets";
import { loadBundledAssets, resetBundledAssetsCache } from "../src/bundled/runtimeAssets";
import { getBootSnapshot, markBoot, resetBootMetrics } from "../src/core/bootMetrics";

const manifest = {
  version: plugin.version,
  workspace: BUNDLED_WORKSPACE_FILES,
  global: BUNDLED_GLOBAL_FILES,
};
const encode = (text: string) => new TextEncoder().encode(text).buffer;
const distManifest = new URL("../dist/sovereign-assets.json", import.meta.url);

afterEach(() => {
  resetBootMetrics();
  resetBundledAssetsCache();
  vi.restoreAllMocks();
});

test("records ordered boot marks and returns an independent snapshot", () => {
  vi.spyOn(Date, "now").mockReturnValue(1_000);
  vi.spyOn(performance, "now").mockReturnValueOnce(20).mockReturnValueOnce(35);
  markBoot("init_start");
  markBoot("styles_ready");
  const snapshot = getBootSnapshot();
  expect(snapshot).toEqual({
    startedAt: 1_000,
    marks: [
      { stage: "init_start", atMs: 0 },
      { stage: "styles_ready", atMs: 15 },
    ],
    totalMs: 15,
  });
  snapshot.marks[0]!.stage = "changed";
  expect(getBootSnapshot().marks[0]?.stage).toBe("init_start");
  resetBootMetrics();
  expect(getBootSnapshot()).toEqual({ startedAt: 0, marks: [], totalMs: 0 });
});

test("loads and caches the packaged manifest for concurrent and later callers", async () => {
  const load = vi.fn(async () => encode(JSON.stringify(manifest)));
  const pending = loadBundledAssets(load);
  expect(loadBundledAssets(load)).toBe(pending);
  expect(await pending).toEqual(manifest);
  expect(loadBundledAssets(load)).toBe(pending);
  expect(load).toHaveBeenCalledExactlyOnceWith("sovereign-assets.json");
  resetBundledAssetsCache();
  expect(loadBundledAssets(load)).not.toBe(pending);
  expect(load).toHaveBeenCalledTimes(2);
});

test("retries after a missing asset", async () => {
  const load = vi.fn(async () => encode(JSON.stringify(manifest)));
  load.mockRejectedValueOnce(new Error("HTTP 404"));
  await expect(loadBundledAssets(load)).rejects.toThrow("sovereign-assets.json: HTTP 404");
  await expect(loadBundledAssets(load)).resolves.toEqual(manifest);
  expect(load).toHaveBeenCalledTimes(2);
});

test.each([
  ["{", "Invalid JSON manifest"],
  ['{"version":"1","workspace":[],"global":[]}', "Invalid bundled asset manifest"],
])("rejects corrupt manifest %s and retries", async (text, message) => {
  const load = vi.fn(async () => encode(JSON.stringify(manifest)));
  load.mockResolvedValueOnce(encode(text));
  await expect(loadBundledAssets(load)).rejects.toThrow(`sovereign-assets.json: ${message}`);
  await expect(loadBundledAssets(load)).resolves.toEqual(manifest);
  expect(load).toHaveBeenCalledTimes(2);
});

test.skipIf(!existsSync(distManifest))("the built manifest matches the full registry", () => {
  const text = readFileSync(distManifest, "utf8");
  expect(JSON.parse(text)).toEqual(manifest);
  expect(text).not.toMatch(/opencode-seed\.json/i);
});
