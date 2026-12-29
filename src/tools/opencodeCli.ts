/**
 * OpenCode CLI tools for Acode Sovereign.
 *
 * The CLI itself (`opencode-cli.mjs`) is a zero-dependency Node program shipped in
 * plugin.zip. These tools prepare it, write the active endpoint config outside the
 * project, and run it through the Terminal shell. The GUI panel uses the same runtime.
 */
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import { bool, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { AgentSettings, ModelSelection } from "../core/types";
import { loadOpenCodeCli } from "../opencode/bundledCli";
import {
  OPENCODE_CLI_REL,
  buildOpenCodeConfig,
  ensureOpenCodeCli,
  prepareOpenCode,
  runOpenCodeCli,
  shellQuote,
} from "../opencode/runtime";
import type { ProviderRegistry } from "../providers/providerRegistry";
import type { PluginAssetLoader } from "../platform/pluginAssets";
import type { AcodeWorkspace } from "../workspace/acodeWorkspace";

export { buildOpenCodeConfig, shellQuote };
export { OPENCODE_CLI_REL, OPENCODE_EXAMPLE_REL } from "../opencode/runtime";

export type OpenCodeToolDeps = {
  workspace: AcodeWorkspace;
  loadAsset?: PluginAssetLoader;
  hasShell: boolean;
  shellExec?: (
    command: string,
    signal: AbortSignal | undefined,
    timeoutSec: number,
  ) => Promise<string>;
  providers: ProviderRegistry;
  settings: () => AgentSettings;
  model: () => ModelSelection;
};

function textResult(text: string) {
  return { output: [{ type: "text" as const, text }], details: { operation: "opencode" } };
}

export function createOpenCodeTools(deps: OpenCodeToolDeps): ToolRegistration[] {
  const setup = defineTool({
    name: "opencode_setup",
    description:
      "Prepare the bundled OpenCode CLI in this workspace: writes the CLI, optionally installs Node, and stores the active custom endpoint credentials in ~/.config/opencode (never in the project).",
    parameters: obj({
      installNode: opt(
        bool({ description: "Install Node in Alpine when missing (apk add nodejs)" }),
      ),
      writeConfig: opt(
        bool({ description: "Write the active custom endpoint config (default true)" }),
      ),
    }),
    executionMode: "sequential",
    execute: async (args, _api, context) => {
      const model = deps.model();
      const settings = deps.settings();
      const endpoint = settings.customEndpoints?.find((item) => item.id === model.providerId);
      let credential;
      try {
        credential = await deps.providers.credentialFor(model.providerId);
      } catch {
        credential = undefined;
      }
      const apiKey = credential?.type === "api_key" ? credential.key : undefined;
      const text = await prepareOpenCode({
        workspace: deps.workspace,
        loadAsset: deps.loadAsset,
        hasShell: deps.hasShell,
        shellExec: deps.shellExec
          ? (command, signal, timeoutSec) =>
              deps.shellExec!(command, signal ?? context.abortSignal, timeoutSec)
          : undefined,
        endpoint,
        modelId: model.modelId,
        apiKey,
        installNode: Boolean(args.installNode),
        writeConfig: args.writeConfig !== false,
      });
      return textResult(text);
    },
  });

  const cli = defineTool({
    name: "opencode_cli",
    description:
      "Run the bundled OpenCode CLI in this workspace: `run` a coding task, list `models`, or `doctor` the config. Requires a Terminal-backed folder and Node.",
    parameters: obj({
      command: oneOf(["run", "models", "doctor"]),
      prompt: opt(str({ description: "Task prompt (required for run)" })),
      model: opt(str({ description: "Override model id" })),
      maxSteps: opt(num({ description: "Tool iterations (default 10)" })),
      maxTokens: opt(num({ description: "Completion tokens (default 2048)" })),
      allowBash: opt(bool({ description: "Enable the bash tool inside the CLI" })),
      readOnly: opt(bool({ description: "Disable write/edit/bash inside the CLI" })),
      json: opt(bool({ description: "Machine-readable output" })),
      timeoutSec: opt(num({ description: "Whole-run timeout in seconds (default 300)" })),
    }),
    executionMode: "sequential",
    execute: async (args, _api, context) => {
      if (!deps.hasShell || !deps.shellExec) {
        return textResult(
          "opencode_cli needs a Terminal-backed folder (Acode Terminal / Alpine). " +
            "The CLI file can still be written here, but Node cannot run without a shell.",
        );
      }
      if (args.command === "run") {
        const result = await runOpenCodeCli({
          workspace: deps.workspace,
          loadAsset: deps.loadAsset,
          hasShell: deps.hasShell,
          shellExec: deps.shellExec,
          prompt: String(args.prompt ?? ""),
          model: args.model,
          maxSteps: args.maxSteps,
          maxTokens: args.maxTokens,
          allowBash: Boolean(args.allowBash),
          readOnly: Boolean(args.readOnly),
          timeoutSec: args.timeoutSec,
          signal: context.abortSignal,
        });
        if (!result.ok) return textResult(`OpenCode error:\n${result.error ?? "unknown error"}`);
        return textResult(args.json ? JSON.stringify(result, null, 2) : result.text);
      }
      const cliPath = await ensureOpenCodeCli(deps.workspace, deps.loadAsset);
      const parts = [cliPath, args.command];
      if (args.model) parts.push("--model", shellQuote(args.model));
      if (args.json) parts.push("--json");
      const timeoutSec = Math.min(Math.max(Number(args.timeoutSec) || 300, 10), 900);
      const command = `node ${parts.join(" ")} --timeout ${timeoutSec * 1000} 2>&1`;
      const output = await deps.shellExec(command, context.abortSignal, timeoutSec + 30);
      return textResult(
        output.trim() ? output.slice(0, 24_000) : "(opencode_cli produced no output)",
      );
    },
  });

  const status = defineTool({
    name: "opencode_status",
    description:
      "Report whether the bundled OpenCode CLI, Node, and its provider config are available in this Terminal folder.",
    parameters: obj({}),
    executionMode: "parallel",
    execute: async () => {
      const parts: string[] = [];
      let cliPresent = false;
      try {
        const source = await deps.workspace.readText(OPENCODE_CLI_REL);
        cliPresent = source === (await loadOpenCodeCli(deps.loadAsset));
      } catch {
        cliPresent = false;
      }
      parts.push(`cli: ${cliPresent ? `OK (${OPENCODE_CLI_REL})` : "missing"}`);
      if (!deps.hasShell || !deps.shellExec) {
        parts.push("shell: unavailable (SAF/FTP/SFTP folder)");
        return textResult(parts.join("\n"));
      }
      const node = (
        await deps.shellExec(
          "command -v node >/dev/null 2>&1 && node --version || echo NO_NODE",
          undefined,
          20,
        )
      ).trim();
      parts.push(`node: ${node || "unknown"}`);
      const config = (
        await deps.shellExec(
          'test -f "$HOME/.config/opencode/opencode.json" && echo CONFIG_OK || echo CONFIG_MISSING',
          undefined,
          20,
        )
      ).trim();
      parts.push(`config: ${config}`);
      if (!node.includes("NO_NODE") && cliPresent) {
        const doctor = await deps.shellExec(`node ${OPENCODE_CLI_REL} doctor 2>&1`, undefined, 60);
        parts.push(`doctor:\n${doctor.trim().slice(0, 3000)}`);
      }
      return textResult(parts.join("\n"));
    },
  });

  return [setup, cli, status];
}
