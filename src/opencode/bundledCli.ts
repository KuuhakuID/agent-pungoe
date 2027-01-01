import { readPluginTextAsset, type PluginAssetLoader } from "../platform/pluginAssets";

export async function loadOpenCodeCli(loadAsset?: PluginAssetLoader): Promise<string> {
  const source = await readPluginTextAsset("opencode-cli.mjs", loadAsset);
  if (source.length < 10_000 || !source.includes("OpenCode CLI for Agent Pungoe")) {
    throw new Error(
      `Bundled OpenCode CLI asset is invalid (${source.length} characters). Rebuild the plugin.`,
    );
  }
  return source;
}
