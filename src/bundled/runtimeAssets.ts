import {
  readPluginAsset,
  readPluginTextAsset,
  type PluginAssetLoader,
} from "../platform/pluginAssets";
import type { BundledFile } from "./assets";

/** Directory (relative to DATA_STORAGE) the global seed lives under. */
export const SOVEREIGN_SEED_DIR = "agent-pungoe";
/** Pre-rename seed directories that may still exist on upgraded installs. */
export const LEGACY_SEED_DIRS = ["acode-sovereign"] as const;
const ASSET_NAME = "sovereign-assets.json";

export type BundledAssets = {
  version: string;
  workspace: readonly BundledFile[];
  global: readonly BundledFile[];
};

let assetCache = new WeakMap<PluginAssetLoader, Promise<BundledAssets>>();

export function loadBundledAssets(
  loadAsset: PluginAssetLoader = readPluginAsset,
): Promise<BundledAssets> {
  const cache = assetCache;
  let pending = cache.get(loadAsset);
  if (!pending) {
    pending = readPluginTextAsset(ASSET_NAME, loadAsset)
      .then(parseBundledAssets)
      .catch((error: unknown) => {
        cache.delete(loadAsset);
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(`Could not load ${ASSET_NAME}: ${reason}`);
      });
    cache.set(loadAsset, pending);
  }
  return pending;
}

export function resetBundledAssetsCache(): void {
  assetCache = new WeakMap();
}

function parseBundledAssets(text: string): BundledAssets {
  let assets: Partial<BundledAssets> | null;
  try {
    assets = JSON.parse(text);
  } catch {
    throw new Error("Invalid JSON manifest.");
  }
  if (
    typeof assets?.version !== "string" ||
    !assets.version.trim() ||
    !isFileList(assets.workspace, ["workspace"]) ||
    !isFileList(assets.global, ["skill", "prompt", "bootstrap"])
  ) {
    throw new Error("Invalid bundled asset manifest.");
  }
  return { version: assets.version, workspace: assets.workspace, global: assets.global };
}

function isFileList(files: unknown, kinds: readonly string[]): files is BundledFile[] {
  return (
    Array.isArray(files) &&
    files.length > 0 &&
    files.every(
      (file) =>
        typeof file?.path === "string" &&
        file.path
          .split("/")
          .every((part: string) => /^[\w.-]+$/.test(part) && part !== "." && part !== "..") &&
        typeof file.content === "string" &&
        file.content.trim().length > 0 &&
        kinds.includes(file.kind),
    )
  );
}
