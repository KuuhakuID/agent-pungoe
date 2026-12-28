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

const minifiedCssText = {
  name: "minified-css-text",
  setup(build) {
    build.onLoad({ filter: /\.css$/ }, async ({ path }) => {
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

// Sovereign bundled text imports use `?raw` (vite convention); strip the query and
// load the file as text. Covers .md/.sh assets and the extensionless ignore file.
const sovereignRawText = {
  name: "sovereign-raw-text",
  setup(build) {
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

// Ship the Alpine bootstrap assets next to main.js for on-demand loading.
const sovereignBridge = {
  name: "sovereign-mcp-bridge",
  setup(build) {
    build.onEnd(async (result) => {
      if (result.errors.length) return;
      await fs.mkdir("dist", { recursive: true });
      await Promise.all(
        [
          "mcp-bridge-daemon.mjs",
          "opencode-cli.mjs",
          "opencode-bridge.mjs",
          "opencode-seed.json",
        ].map((file) => fs.copyFile(`src/bundled/bootstrap/${file}`, `dist/${file}`)),
      );
    });
  },
};

const buildConfig = {
  entryPoints: {
    main: "src/main.ts",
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
    ".css": "text",
    ".svg": "text",
    ".md": "text",
    ".sh": "text",
  },
  plugins: [portableNodeGuard, minifiedCssText, quickJsWasm, sovereignBridge, sovereignRawText, zipPlugin],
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
    const externalImports = Object.values(result.metafile.outputs).flatMap((entry) =>
      entry.imports.filter((item) => item.external),
    );
    if (externalImports.length) {
      throw new Error(
        `Portable bundle has external runtime imports: ${externalImports.map((entry) => entry.path).join(", ")}`,
      );
    }
    // Keep the agent and provider SDKs within the mobile bundle budget.
    if ((output?.bytes ?? 0) > 3_100_000) {
      throw new Error(`AI bundle exceeds the 3.10 MB sovereign budget: ${output.bytes} bytes`);
    }
    await packZip();
    console.log("Production build complete.");
  }
})();
