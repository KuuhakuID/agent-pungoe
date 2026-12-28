import { readFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { loadOpenCodeBridgeAssets } from "../src/opencode/bridgeSource";
import { ensureOpenCodeCli, runOpenCodeCli } from "../src/opencode/runtime";
import { buildOpenCodeConfig, createOpenCodeTools, shellQuote } from "../src/tools/opencodeCli";

const model = { providerId: "devora", modelId: "deepseek/test", thinkingLevel: "off" };
const settings = {
  customEndpoints: [
    { id: "devora", name: "Devora", baseUrl: "https://api.devora.my.id/v1", models: [] },
  ],
};
const loadAsset = async (file: string) =>
  Uint8Array.from(await readFile(new URL(`../src/bundled/bootstrap/${file}`, import.meta.url))).buffer;

function fakeWorkspace() {
  const files = new Map<string, string>();
  return {
    files,
    async readText(path: string) {
      const value = files.get(path);
      if (value === undefined) throw new Error("missing");
      return value;
    },
    async writeText(path: string, content: string) {
      files.set(path, content);
      return "disk" as const;
    },
  };
}

async function runTool(tool: unknown, args: Record<string, unknown>) {
  const execute = (tool as { execute: (...values: unknown[]) => Promise<{ output: Array<{ text: string }> }> })
    .execute;
  return await execute(args, {}, { abortSignal: undefined });
}

describe("OpenCode plugin bridge helpers", () => {
  it("builds a config without dropping the key and trims trailing slashes", () => {
    expect(
      buildOpenCodeConfig({
        baseUrl: "https://api.devora.my.id/v1///",
        model: "devora-02/deepseek/deepseek-v4.1-flash-1017",
        apiKey: "sk-test",
        name: "Devora",
      }),
    ).toEqual({
      baseUrl: "https://api.devora.my.id/v1",
      model: "devora-02/deepseek/deepseek-v4.1-flash-1017",
      apiKey: "sk-test",
      name: "Devora",
    });
  });

  it("omits the key when none is stored", () => {
    const config = buildOpenCodeConfig({ baseUrl: "http://127.0.0.1:1234/v1", model: "local" });
    expect(config).not.toHaveProperty("apiKey");
  });

  it("quotes shell arguments safely", () => {
    expect(shellQuote("hello world")).toBe("'hello world'");
    expect(shellQuote("it's")).toBe(`'it'"'"'s'`);
    expect(shellQuote("$(rm -rf /)")).toBe(`'$(rm -rf /)'`);
  });
});

describe("OpenCode GUI runtime", () => {
  it("loads bridge and seed from separate plugin assets", async () => {
    const load = vi.fn(loadAsset);
    const [bridge, seed] = await loadOpenCodeBridgeAssets(load);
    expect(load.mock.calls).toEqual([["opencode-bridge.mjs"], ["opencode-seed.json"]]);
    expect(bridge).toContain("node:");
    expect(JSON.parse(seed)).toBeTypeOf("object");
  });

  it.each(["OpenCode CLI for Acode", "x".repeat(10_001)])(
    "rejects a CLI asset that fails the size or signature guard",
    async (source) => {
      const workspace = fakeWorkspace();
      const load = vi.fn(async () => Uint8Array.from(new TextEncoder().encode(source)).buffer);
      await expect(ensureOpenCodeCli(workspace as never, load)).rejects.toThrow("CLI asset is invalid");
      expect(load).toHaveBeenCalledWith("opencode-cli.mjs");
      expect(workspace.files.size).toBe(0);
    },
  );

  it("parses the CLI JSON into text, steps, and session", async () => {
    const workspace = fakeWorkspace();
    const result = await runOpenCodeCli({
      workspace: workspace as never,
      loadAsset,
      hasShell: true,
      shellExec: async () =>
        JSON.stringify({
          ok: true,
          text: "fixed the bug",
          steps: [{ tool: "edit", result: "Edited src/a.ts", ms: 3 }],
          session: "/tmp/session.json",
        }),
      prompt: "fix the bug",
      model: "devora-02/deepseek/deepseek-v4.1-flash-1017",
    });
    expect(result).toMatchObject({
      ok: true,
      text: "fixed the bug",
      steps: [{ tool: "edit", result: "Edited src/a.ts", ms: 3 }],
      session: "/tmp/session.json",
    });
  });

  it("surfaces CLI/provider errors instead of pretending success", async () => {
    const workspace = fakeWorkspace();
    const result = await runOpenCodeCli({
      workspace: workspace as never,
      loadAsset,
      hasShell: true,
      shellExec: async () => "opencode: Provider HTTP 401: bad key",
      prompt: "fix",
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("HTTP 401");
  });

  it("rejects an empty prompt and a folder without a shell", async () => {
    const workspace = fakeWorkspace();
    const empty = await runOpenCodeCli({
      workspace: workspace as never,
      hasShell: true,
      shellExec: async () => "",
      prompt: "  ",
    });
    expect(empty.ok).toBe(false);
    const noShell = await runOpenCodeCli({
      workspace: workspace as never,
      hasShell: false,
      prompt: "fix",
    });
    expect(noShell.ok).toBe(false);
    expect(noShell.error).toMatch(/Terminal-backed/);
  });
});

describe("OpenCode setup tool", () => {
  function toolsFor(
    workspace: ReturnType<typeof fakeWorkspace>,
    shell: ((command: string) => Promise<string>) | undefined,
  ) {
    return createOpenCodeTools({
      workspace: workspace as never,
      loadAsset,
      hasShell: Boolean(shell),
      shellExec: shell ? (command) => shell(command) : undefined,
      providers: {
        credentialFor: async () => ({ type: "api_key", key: "sk-test" }),
      } as never,
      settings: () => settings as never,
      model: () => model as never,
    });
  }

  it("writes the CLI even without a shell and explains the limitation", async () => {
    const workspace = fakeWorkspace();
    const tools = toolsFor(workspace, undefined);
    const setup = tools.find((tool) => tool.name === "opencode_setup")!;
    const result = await runTool(setup, {});
    expect(result.output[0]!.text).toContain("OpenCode CLI written");
    expect(result.output[0]!.text).toContain("no Terminal shell");
    expect(workspace.files.get(".acode/opencode/opencode-cli.mjs")).toContain("OpenCode CLI for Acode");
    expect(workspace.files.has(".acode/opencode/config.json")).toBe(false);
  });

  it("stores the active endpoint config in $HOME, never in the tool output", async () => {
    const workspace = fakeWorkspace();
    const commands: string[] = [];
    const tools = toolsFor(workspace, async (command) => {
      commands.push(command);
      if (command.includes("node --version")) return "v22.4.0\n";
      if (command.includes("JSON.parse")) return "CONFIG_OK\n";
      return "";
    });
    const setup = tools.find((tool) => tool.name === "opencode_setup")!;
    const result = await runTool(setup, {});
    const text = result.output[0]!.text;
    expect(text).toContain("Config written to $HOME/.config/opencode/opencode.json (mode 600, verified)");
    expect(text).not.toContain("sk-test");
    const configCommand = commands.find((command) => command.includes("opencode.json"))!;
    expect(configCommand).toContain("base64 -d");
    expect(configCommand).not.toContain("sk-test");
    const encoded = configCommand.match(/'([A-Za-z0-9+/=]+)'/)?.[1] ?? "";
    const decoded = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
    expect(decoded).toMatchObject({
      apiKey: "sk-test",
      baseUrl: "https://api.devora.my.id/v1",
      model: "deepseek/test",
    });
    expect(workspace.files.get(".acode/opencode/config.example.json")).not.toContain("sk-test");
  });

  it("installs Node only when asked", async () => {
    const workspace = fakeWorkspace();
    const commands: string[] = [];
    const tools = toolsFor(workspace, async (command) => {
      commands.push(command);
      if (command.startsWith("command -v node")) return "NO_NODE\n";
      if (command.includes("apk add")) return "v20.11.0\n";
      return "";
    });
    const setup = tools.find((tool) => tool.name === "opencode_setup")!;
    const refused = await runTool(setup, {});
    expect(refused.output[0]!.text).toContain("Node is not installed");
    expect(commands.some((command) => command.includes("apk add"))).toBe(false);

    commands.length = 0;
    const installed = await runTool(setup, { installNode: true });
    expect(installed.output[0]!.text).toContain("OpenCode CLI ready");
    expect(commands.some((command) => command.includes("apk add --no-cache nodejs"))).toBe(true);
  });

  it("reports status without a shell", async () => {
    const workspace = fakeWorkspace();
    const status = toolsFor(workspace, undefined).find((tool) => tool.name === "opencode_status")!;
    const result = await runTool(status, {});
    expect(result.output[0]!.text).toContain("shell: unavailable");
  });
});
