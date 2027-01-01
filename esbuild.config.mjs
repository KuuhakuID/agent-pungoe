import * as esbuild from "esbuild";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

try {
  process.loadEnvFile?.(".env.local");
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}

function serveUrls(hosts, port) {
  const names = new Set(
    (hosts?.length ? hosts : ["127.0.0.1"]).flatMap((host) => {
      if (host === "0.0.0.0" || host === "::") return ["127.0.0.1"];
      return [host.includes(":") ? `[${host}]` : host];
    }),
  );

  for (const list of Object.values(os.networkInterfaces())) {
    for (const net of list ?? []) {
      if (net.internal || net.family !== "IPv4") continue;
      names.add(net.address);
    }
  }

  return [...names].map((host) => `http://${host}:${port}`);
}

const isServe = process.argv.includes("--serve");

function packZip() {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ["./pack-zip.js"], (err, stdout) => {
      if (err) return reject(err);
      console.log(stdout.trim());
      resolve();
    });
  });
}

const zipPlugin = {
  name: "zip-plugin",
  setup(build) {
    build.onEnd(async (result) => {
      if (isServe && !result.errors.length) await packZip();
    });
  },
};

const portableNodeGuard = {
  name: "portable-node-guard",
  setup(build) {
    // pi-ai's browser-safe provider env helper retains a Bun-only node:fs
    // fallback behind a runtime guard. Replace that unreachable fallback so
    // the shipped WebView bundle has no external Node dependency at all.
    build.onResolve({ filter: /^node:fs$/ }, () => ({
      path: "node:fs",
      namespace: "portable-node-stub",
    }));
    build.onLoad({ filter: /.*/, namespace: "portable-node-stub" }, () => ({
      contents:
        'export function readFileSync() { throw new Error("Node filesystem is unavailable in the portable agent runtime"); }',
      loader: "js",
    }));
    build.onResolve({ filter: /^node:/ }, (args) => ({
      errors: [{ text: `Node runtime dependency is forbidden: ${args.path}` }],
    }));
  },
};

const sidebarCssText = {
  name: "sidebar-css-text",
  setup(build) {
    build.onLoad({ filter: /sidebar\.css$/ }, async ({ path }) => {
      const source = await fs.readFile(path, "utf8");
      const { code } = await esbuild.transform(source, { loader: "css", minify: true });
      return { contents: `export default ${JSON.stringify(code)}`, loader: "js" };
    });
  },
};

// Codemode's QuickJS engine ships next to main.js and loads on the first script run.
const quickJsWasm = {
  name: "quickjs-wasm",
  setup(build) {
    build.onEnd(async (result) => {
      if (result.errors.length) return;
      await fs.mkdir("dist", { recursive: true });
      await fs.copyFile("node_modules/quickjs-wasi/quickjs.wasm", "dist/quickjs.wasm");
    });
  },
};

// Resolve the registry's raw imports only in the build that produces the manifest.
const sovereignRawText = {
  name: "sovereign-raw-text",
  setup(build) {
    build.onResolve({ filter: /opencode-seed\.json(\?raw)?$/ }, () => ({
      errors: [{ text: "opencode-seed.json is forbidden in the sovereign asset registry" }],
    }));
    // Resolve relative to the importing file. Missing raw assets fail the build.
    build.onResolve({ filter: /\?raw$/ }, (args) => {
      const clean = args.path.replace(/\?raw$/, "");
      return {
        path: clean.startsWith(".") ? path.resolve(path.dirname(args.importer), clean) : clean,
        namespace: "sovereign-text",
      };
    });
    build.onLoad({ filter: /.*/, namespace: "sovereign-text" }, async ({ path: file }) => {
      try {
        const source = await fs.readFile(file, "utf8");
        return { contents: `export default ${JSON.stringify(source)}`, loader: "js" };
      } catch (error) {
        return { errors: [{ text: `Cannot read raw asset ${file}: ${error.message}` }] };
      }
    });
  },
};

const packagedAssets = {
  name: "packaged-assets",
  setup(build) {
    const stylesSource = "src/ui/styles.css";
    const assetNames = ["sovereign-assets.json", "styles.css"];
    const outputDir = build.initialOptions.outdir;
    build.onLoad(
      { filter: /[\\/]src[\\/]bundled[\\/]runtimeAssets\.ts$/ },
      async ({ path: file }) => {
        const [registry, styles, metadata, contents] = await Promise.all([
          esbuild.build({
            entryPoints: ["src/bundled/assets.ts"],
            bundle: true,
            format: "esm",
            write: false,
            metafile: true,
            plugins: [sovereignRawText],
          }),
          fs.readFile(stylesSource, "utf8"),
          fs.readFile("plugin.json", "utf8"),
          fs.readFile(file, "utf8"),
        ]);
        // This in-memory build reads the same files and applies the same formatting
        // as assets.ts without pulling any of its text into the WebView entry points.
        const registryUrl = `data:text/javascript;base64,${Buffer.from(registry.outputFiles[0].contents).toString("base64")}`;
        const { BUNDLED_WORKSPACE_FILES, BUNDLED_GLOBAL_FILES } = await import(registryUrl);
        const manifest = {
          version: JSON.parse(metadata).version,
          workspace: BUNDLED_WORKSPACE_FILES,
          global: BUNDLED_GLOBAL_FILES,
        };
        const { code } = await esbuild.transform(styles, { loader: "css", minify: true });
        await fs.mkdir(outputDir, { recursive: true });
        await Promise.all([
          fs.writeFile(path.join(outputDir, assetNames[0]), JSON.stringify(manifest) + "\n"),
          fs.writeFile(path.join(outputDir, assetNames[1]), code),
        ]);
        return {
          contents,
          loader: "ts",
          watchFiles: [
            file,
            stylesSource,
            "plugin.json",
            ...Object.keys(registry.metafile.inputs).map((input) =>
              input.replace(/^sovereign-text:/, ""),
            ),
          ].map((input) => path.resolve(input)),
        };
      },
    );
    build.onEnd(async (result) => {
      if (result.errors.length) return;
      for (const name of assetNames) {
        const file = path.join(outputDir, name);
        const contents = await fs.readFile(file, "utf8");
        if (!contents.trim() || /opencode-seed\.json/i.test(contents)) {
          throw new Error(
            `Invalid packaged asset: ${file} is empty or references opencode-seed.json`,
          );
        }
      }
    });
  },
};

// Ship the Alpine bootstrap assets next to main.js for on-demand loading.
const sovereignBridge = {
  name: "sovereign-mcp-bridge",
  setup(build) {
    build.onEnd(async (result) => {
      if (result.errors.length) return;
      await fs.mkdir("dist", { recursive: true });
      await Promise.all(
        ["mcp-bridge-daemon.mjs", "opencode-cli.mjs", "opencode-bridge.mjs"].map((file) =>
          fs.copyFile(`src/bundled/bootstrap/${file}`, `dist/${file}`),
        ),
      );
      // Emit tiny sidecar i18n packs next to main.js for on-demand community locales.
      await fs.mkdir("dist/locales", { recursive: true });
      await Promise.all(
        ["en.json", "id.json"].map((file) =>
          fs.copyFile(`src/i18n/locales/${file}`, `dist/locales/${file}`),
        ),
      );
    });
  },
};

// Externalize the heavy @google/genai SDK (~450 KB) into dist/google-genai-api.js so main.js
// boots faster and keeps generous headroom while Google Gemini stays 100% available on demand.
const lazyGoogleGenAi = {
  name: "lazy-google-genai",
  setup(build) {
    const pluginAssetsPath = path.resolve("src/platform/pluginAssets.ts").replace(/\\/g, "/");
    build.onLoad(
      {
        filter:
          /[\\/]@earendil-works[\\/]pi-ai[\\/]dist[\\/]api[\\/]google-generative-ai\.lazy\.js$/,
      },
      async () => ({
        contents: [
          'import { lazyApi } from "./lazy.js";',
          `import { loadRuntimeScript } from ${JSON.stringify(pluginAssetsPath)};`,
          "export const googleGenerativeAIApi = () =>",
          "  lazyApi(() =>",
          '    loadRuntimeScript("google-genai-api.js", "Google Gemini SDK", () => window.pungoeAiGoogleGenAiApi),',
          "  );",
        ].join("\n"),
        loader: "js",
      }),
    );
  },
};

const panelEntries = {
  "sovereign-panels": "src/ui/sidecars/sovereignPanelsRuntime.ts",
  "opencode-panel": "src/ui/sidecars/opencodePanelRuntime.ts",
  "settings-sheet": "src/ui/sidecars/settingsSheetRuntime.ts",
};

const lazySdkEntries = {
  "google-genai-api": "src/providers/googleGenAiRuntime.ts",
};

const buildConfig = {
  entryPoints: {
    main: "src/main.ts",
    ...panelEntries,
    ...lazySdkEntries,
    "diff-view": "src/ui/diffViewRuntime.ts",
    "mermaid-view": "src/ui/mermaidViewRuntime.ts",
    "codemode-worker": "src/codemode/worker.ts",
  },
  bundle: true,
  minify: true,
  // WebView loads this as UTF-8; avoid expanding Unicode provider data into escapes.
  charset: "utf8",
  platform: "browser",
  target: ["chrome90"],
  format: "iife",
  jsx: "automatic",
  jsxImportSource: "preact",
  define: {
    ELO_PUBLISHER_ID: JSON.stringify(process.env.ELO_PUBLISHER_ID ?? ""),
    ELO_AD_UNIT_ID: JSON.stringify(process.env.ELO_AD_UNIT_ID ?? ""),
    ELO_IOS_AD_UNIT_ID: JSON.stringify(process.env.ELO_IOS_AD_UNIT_ID ?? ""),
  },
  logLevel: "info",
  color: true,
  metafile: true,
  outdir: "dist",
  loader: {
    ".svg": "text",
  },
  plugins: [
    portableNodeGuard,
    sidebarCssText,
    lazyGoogleGenAi,
    quickJsWasm,
    sovereignBridge,
    packagedAssets,
    zipPlugin,
  ],
};

(async function () {
  if (isServe) {
    console.log("Starting development server...");

    const ctx = await esbuild.context(buildConfig);
    await ctx.watch();
    const { hosts, port } = await ctx.serve({
      servedir: ".",
      port: 3000,
    });
    for (const url of serveUrls(hosts, port)) {
      console.log(`Development server: ${url}`);
    }
  } else {
    console.log("Building for production...");
    const result = await esbuild.build(buildConfig);
    const output = result.metafile.outputs["dist/main.js"];
    const mainLimit = 3_100_000;
    const sidecars = Object.fromEntries(
      Object.entries(result.metafile.outputs)
        .filter(([file]) => file.endsWith(".js") && file !== "dist/main.js")
        .map(([file, entry]) => [path.basename(file), entry.bytes]),
    );
    for (const name of [...Object.keys(panelEntries), ...Object.keys(lazySdkEntries)]) {
      const file = `${name}.js`;
      if (!sidecars[file] || !(await fs.stat(path.join("dist", file))).size) {
        throw new Error(`Missing or empty panel sidecar: ${file}`);
      }
    }
    for (const file of Object.keys(output.inputs)) {
      if (file.startsWith("node_modules/@google/genai/")) {
        throw new Error(`Heavy SDK leaked into main.js: ${file}`);
      }
      if (
        /^src\/ui\/(SovereignPanels|OpenCodePanel|SovereignSettingsSheet|ShadowGitTimeline|SkillBrowser|PromptPackPicker|MemoryEditor|ConflictResolver)\.tsx$/.test(
          file,
        )
      ) {
        throw new Error(`Lazy panel included in main.js: ${file}`);
      }
    }
    if (
      !result.metafile.outputs["dist/sovereign-panels.js"]?.inputs["src/ui/ConflictResolver.tsx"]
        ?.bytesInOutput
    )
      throw new Error("ConflictResolver is missing from sovereign-panels.js");
    const topInputs = Object.entries(output.inputs)
      .sort(([, a], [, b]) => b.bytesInOutput - a.bytesInOutput)
      .slice(0, 20)
      .map(([file, { bytesInOutput }]) => ({ file, bytesInOutput }));
    const report = {
      version: JSON.parse(await fs.readFile("plugin.json", "utf8")).version,
      mainBytes: output.bytes,
      mainLimit,
      headroomBytes: mainLimit - output.bytes,
      sidecars,
      topInputs,
    };
    // pack-zip includes the entire dist directory.
    await fs.mkdir("reports", { recursive: true });
    await fs.writeFile("reports/bundle-report.json", JSON.stringify(report, null, 2) + "\n");
    console.log("Top 20 inputs in dist/main.js (bytesInOutput)");
    for (const { file, bytesInOutput } of topInputs) console.log(`  ${bytesInOutput}  ${file}`);
    console.log(`dist/main.js: ${output.bytes} bytes, ${report.headroomBytes} bytes headroom`);
    const externalImports = Object.values(result.metafile.outputs).flatMap((entry) =>
      entry.imports.filter((item) => item.external),
    );
    if (externalImports.length) {
      throw new Error(
        `Portable bundle has external runtime imports: ${externalImports.map((entry) => entry.path).join(", ")}`,
      );
    }
    // Keep the agent and provider SDKs within the mobile bundle budget.
    if (output.bytes >= mainLimit) {
      throw new Error(`AI bundle must be under 3,100,000 bytes: ${output.bytes} bytes`);
    }
    await packZip();
    console.log("Production build complete.");
  }
})();
