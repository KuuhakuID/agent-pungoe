import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

type Cli = typeof import("../src/bundled/bootstrap/opencode-cli.mjs");
let cli: Cli;
let dirs: string[] = [];

beforeAll(async () => {
  cli = await import("../src/bundled/bootstrap/opencode-cli.mjs");
});

afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function workspace() {
  const dir = await mkdtemp(join(tmpdir(), "opencode-cli-"));
  dirs.push(dir);
  return dir;
}

describe("OpenCode CLI argument and config parsing", () => {
  it("looks for the workspace config in the Pungoe runtime directory first", async () => {
    const cwd = await workspace();
    expect(cli.configCandidates(cwd)[0]).toBe(join(cwd, ".pungoe", "opencode", "config.json"));
  });

  it("parses flags, equals values, and positional prompts", () => {
    const flags = cli.parseCliArgs([
      "run",
      "fix",
      "the",
      "bug",
      "--model=gateway/model",
      "--allow-bash",
      "--max-steps",
      "7",
    ]);
    expect(flags._).toEqual(["run", "fix", "the", "bug"]);
    expect(flags.model).toBe("gateway/model");
    expect(flags["allow-bash"]).toBe(true);
    expect(flags["max-steps"]).toBe("7");
  });

  it("normalizes a flat config, including custom headers", () => {
    const config = cli.normalizeConfig({
      baseUrl: "https://opencode.ai/zen/v1",
      apiKey: "public",
      model: "big-pickle",
      headers: { "x-opencode-session": "abc" },
    });
    expect(config).toMatchObject({
      baseUrl: "https://opencode.ai/zen/v1",
      apiKey: "public",
      model: "big-pickle",
      headers: { "x-opencode-session": "abc" },
    });
  });

  it("normalizes an OpenCode-style provider config and strips the provider prefix", () => {
    const config = cli.normalizeConfig(
      {
        model: "gateway/model-a",
        provider: {
          gateway: {
            options: { baseURL: "https://api.example.com/v1", apiKey: "sk-test" },
            models: { "model-a": { name: "Model A" } },
          },
        },
      },
      { model: "gateway/model-a" },
    );
    expect(config.baseUrl).toBe("https://api.example.com/v1");
    expect(config.apiKey).toBe("sk-test");
    expect(config.model).toBe("model-a");
    expect(config.models).toEqual(["model-a"]);
  });

  it("masks keys in diagnostics", () => {
    expect(cli.maskKey("sk-1234567890abcdef")).toBe("sk-1…cdef");
    expect(cli.maskKey("short")).toBe("sh***");
    expect(cli.maskKey("")).toBe("(none)");
  });
});

describe("OpenCode CLI workspace tools", () => {
  it("jails file paths inside the workspace", async () => {
    const cwd = await workspace();
    expect(cli.isInside(cwd, join(cwd, "a", "b"))).toBe(true);
    expect(cli.isInside(cwd, join(cwd, "..", "escape"))).toBe(false);
    const tools = cli.createToolset({ cwd });
    await expect(tools.read({ path: "../secret.txt" })).rejects.toThrow(/escapes/);
  });

  it("writes, edits, lists, and greps", async () => {
    const cwd = await workspace();
    const tools = cli.createToolset({ cwd });
    await tools.write({ path: "src/a.txt", content: "hello world\nsecond line\n" });
    await tools.edit({ path: "src/a.txt", oldString: "second line", newString: "edited line" });
    expect(await readFile(join(cwd, "src", "a.txt"), "utf8")).toContain("edited line");
    expect(await tools.read({ path: "src/a.txt", start: 2, end: 2 })).toContain("edited line");
    expect(await tools.list({ path: ".", depth: 2 })).toContain("src/a.txt");
    expect(await tools.grep({ pattern: "edited", path: "src" })).toContain("src/a.txt:2");
  });

  it("blocks writes in read-only mode and bash unless enabled", async () => {
    const cwd = await workspace();
    const readOnly = cli.createToolset({ cwd, readOnly: true });
    await expect(readOnly.write({ path: "x.txt", content: "no" })).rejects.toThrow(/Read-only/);
    const normal = cli.createToolset({ cwd });
    await expect(normal.bash({ command: "echo hi" })).rejects.toThrow(/--allow-bash/);
  });

  it("does not expose the bash tool by default", () => {
    expect(
      cli.toolDefinitions().map((tool: { function: { name: string } }) => tool.function.name),
    ).not.toContain("bash");
    expect(
      cli
        .toolDefinitions({ allowBash: true })
        .map((tool: { function: { name: string } }) => tool.function.name),
    ).toContain("bash");
  });
});

describe("OpenCode CLI agent loop", () => {
  it("executes a tool call, feeds the result back, and returns the final answer", async () => {
    const cwd = await workspace();
    await writeFile(join(cwd, "README.md"), "# demo\n", "utf8");
    const bodies: Array<Record<string, unknown>> = [];
    const fetchImpl = async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      bodies.push(body);
      if (bodies.length === 1) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "call_1",
                      type: "function",
                      function: {
                        name: "write",
                        arguments: JSON.stringify({ path: "out.txt", content: "from tool" }),
                      },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: "finished" } }],
          usage: { prompt_tokens: 20, completion_tokens: 3 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const result = await cli.runAgent({
      config: { baseUrl: "https://mock.local/v1", apiKey: "sk", model: "test-model" },
      prompt: "write out.txt",
      cwd,
      fetchImpl,
    });
    expect(dirname(result.sessionFile!)).toBe(join(cwd, ".pungoe", "opencode", "sessions"));
    expect(JSON.parse(await readFile(result.sessionFile!, "utf8")).messages).toEqual(
      result.messages,
    );
    expect(result.text).toBe("finished");
    expect(result.steps).toHaveLength(1);
    expect(result.steps[0].tool).toBe("write");
    expect(await readFile(join(cwd, "out.txt"), "utf8")).toBe("from tool");
    expect(bodies[1].messages as Array<{ role: string }>).toEqual(
      expect.arrayContaining([expect.objectContaining({ role: "tool" })]),
    );
  });

  it("returns tool failures to the model instead of crashing", async () => {
    const cwd = await workspace();
    let calls = 0;
    const fetchImpl = async () => {
      calls++;
      if (calls === 1) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "call_1",
                      type: "function",
                      function: {
                        name: "read",
                        arguments: JSON.stringify({ path: "missing.txt" }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: "file is missing" } }],
        }),
        { status: 200 },
      );
    };
    const result = await cli.runAgent({
      config: { baseUrl: "https://mock.local/v1", apiKey: "sk", model: "test" },
      prompt: "read missing",
      cwd,
      fetchImpl,
      saveSession: false,
    });
    expect(result.steps[0].result).toMatch(/Error:/);
    expect(result.text).toBe("file is missing");
  });
});
