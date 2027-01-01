/**
 * Shared OpenCode CLI runtime: used by the agent tools and by the GUI panel.
 * The CLI itself is a standalone Node program shipped in plugin.zip; these helpers
 * only prepare it, write its provider config, and invoke it through a shell.
 */
import { loadOpenCodeCli } from "./bundledCli";
import type { PluginAssetLoader } from "../platform/pluginAssets";
import type { PungoeWorkspace } from "../workspace/pungoeWorkspace";

export const OPENCODE_CLI_REL = ".pungoe/opencode/opencode-cli.mjs";
export const OPENCODE_EXAMPLE_REL = ".pungoe/opencode/config.example.json";
export const OPENCODE_HOME_CONFIG = "$HOME/.config/opencode/opencode.json";

export type OpenCodeShell = (
  command: string,
  signal: AbortSignal | undefined,
  timeoutSec: number,
) => Promise<string>;

export type OpenCodeEndpoint = {
  id: string;
  name: string;
  baseUrl: string;
  headers?: Record<string, string>;
};

export type OpenCodeStep = {
  tool: string;
  result: string;
  ms?: number;
};

export type OpenCodeRunResult = {
  ok: boolean;
  text: string;
  steps: OpenCodeStep[];
  session?: string;
  error?: string;
  raw?: string;
};

export type OpenCodeRunInput = {
  workspace: PungoeWorkspace;
  loadAsset?: PluginAssetLoader;
  hasShell: boolean;
  shellExec?: OpenCodeShell;
  prompt: string;
  model?: string;
  maxSteps?: number;
  maxTokens?: number;
  allowBash?: boolean;
  readOnly?: boolean;
  timeoutSec?: number;
  signal?: AbortSignal;
};

/** GUI/controller-facing options (workspace and shell are filled by the session). */
export type OpenCodeTaskOptions = Omit<
  OpenCodeRunInput,
  "workspace" | "hasShell" | "shellExec" | "loadAsset"
>;

export type OpenCodeSetupInput = {
  workspace: PungoeWorkspace;
  loadAsset?: PluginAssetLoader;
  hasShell: boolean;
  shellExec?: OpenCodeShell;
  endpoint?: OpenCodeEndpoint;
  modelId: string;
  apiKey?: string;
  installNode?: boolean;
  writeConfig?: boolean;
};

export function shellQuote(value: string): string {
  return `'${String(value).replace(/'/g, `'"'"'`)}'`;
}

export function buildOpenCodeConfig(input: {
  baseUrl: string;
  model: string;
  apiKey?: string;
  name?: string;
  headers?: Record<string, string>;
}): Record<string, unknown> {
  const config: Record<string, unknown> = {
    baseUrl: input.baseUrl.replace(/\/+$/, ""),
    model: input.model,
  };
  if (input.apiKey) config.apiKey = input.apiKey;
  if (input.name) config.name = input.name;
  if (input.headers && Object.keys(input.headers).length) config.headers = input.headers;
  return config;
}

export async function ensureOpenCodeCli(
  workspace: PungoeWorkspace,
  loadAsset?: PluginAssetLoader,
): Promise<string> {
  const source = await loadOpenCodeCli(loadAsset);
  let current: string | undefined;
  try {
    current = await workspace.readText(OPENCODE_CLI_REL);
  } catch {
    current = undefined;
  }
  if (current !== source) await workspace.writeText(OPENCODE_CLI_REL, source);
  return OPENCODE_CLI_REL;
}

function base64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** Heredocs left trailing bytes on device; base64 keeps the JSON byte-exact. */
function configWriteCommand(file: string, json: string): string {
  return [
    "umask 077",
    'mkdir -p "$HOME/.config/opencode"',
    `printf '%s' '${base64Utf8(json)}' | base64 -d > ${file}`,
    `chmod 600 ${file}`,
  ].join(" && ");
}

const VERIFY_CONFIG = `node -e 'const fs=require("fs");JSON.parse(fs.readFileSync(process.env.HOME+"/.config/opencode/opencode.json","utf8"));console.log("CONFIG_OK")'`;

export async function prepareOpenCode(input: OpenCodeSetupInput): Promise<string> {
  const cli = await ensureOpenCodeCli(input.workspace, input.loadAsset);
  if (!input.hasShell || !input.shellExec) {
    return (
      `OpenCode CLI written to ${cli}.\n` +
      "This folder has no Terminal shell, so Node cannot run here. Open the project in a Terminal-backed folder and prepare again."
    );
  }
  const run = (command: string, timeoutSec = 120) =>
    input.shellExec!(command, undefined, timeoutSec);

  let nodeInfo = (
    await run("command -v node >/dev/null 2>&1 && node --version || echo NO_NODE", 30)
  ).trim();
  if (nodeInfo.includes("NO_NODE")) {
    if (!input.installNode) {
      return (
        `OpenCode CLI written to ${cli}, but Node is not installed in this shell.\n` +
        "Tap Prepare with “Install Node” enabled, or run in the terminal: apk add --no-cache nodejs"
      );
    }
    const installed = await run("apk add --no-cache nodejs 2>&1 && node --version", 600);
    nodeInfo = installed.trim();
    if (nodeInfo.includes("NO_NODE") || !/^v\d+/m.test(nodeInfo)) {
      return `Node installation failed:\n${nodeInfo.slice(0, 1500)}`;
    }
  }

  let configNote = "No custom endpoint is active; set baseUrl/apiKey/model manually.";
  if (input.writeConfig !== false && input.endpoint && input.apiKey) {
    const config = buildOpenCodeConfig({
      baseUrl: input.endpoint.baseUrl,
      model: input.modelId,
      apiKey: input.apiKey,
      name: input.endpoint.name,
      headers: input.endpoint.headers,
    });
    const written = await run(configWriteCommand(OPENCODE_HOME_CONFIG, JSON.stringify(config)), 60);
    const verified = await run(VERIFY_CONFIG, 30);
    configNote = verified.includes("CONFIG_OK")
      ? `Config written to ${OPENCODE_HOME_CONFIG} (mode 600, verified).`
      : `Config verification failed: ${`${written}\n${verified}`.trim().slice(0, 400)}`;
  } else if (input.writeConfig !== false && input.endpoint && !input.apiKey) {
    configNote = "Active custom endpoint has no API key stored; add one in Acode settings first.";
  }

  try {
    await input.workspace.writeText(
      OPENCODE_EXAMPLE_REL,
      JSON.stringify(
        buildOpenCodeConfig({
          baseUrl: input.endpoint?.baseUrl ?? "https://api.example.com/v1",
          model: input.modelId || "provider/model-id",
          name: "Fill apiKey here only for personal, non-shared use",
        }),
        null,
        2,
      ),
    );
  } catch {
    // Example file is optional.
  }

  return [
    "OpenCode CLI ready.",
    `node: ${nodeInfo.split(/\r?\n/).pop() ?? nodeInfo}`,
    `cli: ${cli}`,
    configNote,
  ].join("\n");
}

export async function runOpenCodeCli(input: OpenCodeRunInput): Promise<OpenCodeRunResult> {
  if (!input.hasShell || !input.shellExec) {
    return {
      ok: false,
      text: "",
      steps: [],
      error: "OpenCode needs a Terminal-backed folder (Acode Terminal / Alpine).",
    };
  }
  const prompt = String(input.prompt ?? "").trim();
  if (!prompt) return { ok: false, text: "", steps: [], error: "Prompt is empty." };
  const cli = await ensureOpenCodeCli(input.workspace, input.loadAsset);
  const timeoutSec = Math.min(Math.max(Number(input.timeoutSec) || 300, 10), 900);
  const parts = [cli, "run", shellQuote(prompt)];
  if (input.model) parts.push("--model", shellQuote(input.model));
  parts.push("--max-steps", String(Math.max(1, Number(input.maxSteps) || 10)));
  parts.push("--max-tokens", String(Math.max(64, Number(input.maxTokens) || 2048)));
  if (input.allowBash) parts.push("--allow-bash");
  if (input.readOnly) parts.push("--read-only");
  parts.push("--json", "--timeout", String(timeoutSec * 1000));
  const command = `node ${parts.join(" ")} 2>&1`;
  const raw = await input.shellExec(command, input.signal, timeoutSec + 30);
  const parsed = parseOpenCodeJson(raw);
  if (parsed) {
    return {
      ok: true,
      text: String(parsed.text ?? ""),
      steps: Array.isArray(parsed.steps) ? parsed.steps : [],
      session: typeof parsed.session === "string" ? parsed.session : undefined,
      raw,
    };
  }
  return {
    ok: false,
    text: "",
    steps: [],
    error: raw.trim() ? raw.trim().slice(0, 1200) : "OpenCode produced no output.",
    raw,
  };
}

function parseOpenCodeJson(raw: string): Record<string, unknown> | undefined {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    const value = JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>;
    if (value && typeof value === "object" && ("text" in value || "steps" in value)) return value;
  } catch {
    // Fall through to the error path.
  }
  return undefined;
}
