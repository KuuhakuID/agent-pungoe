import { spawn } from "node:child_process";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createMcpTools,
  sseRequest,
  formatMcpResult,
  parseMcpPresets,
} from "../src/tools/mcpClient";

const PORT = 18782;
let daemon: ReturnType<typeof spawn> | undefined;

beforeAll(async () => {
  daemon = spawn(
    process.execPath,
    [join(process.cwd(), "tests/fixtures/mcp-sse-server.mjs"), String(PORT)],
    {
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("sse fixture did not start")), 15_000);
    daemon!.stdout!.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("sse-ready")) {
        clearTimeout(timer);
        resolve();
      }
    });
    daemon!.on("error", reject);
  });
}, 20_000);

afterAll(() => {
  daemon?.kill("SIGTERM");
});

describe("MCP over HTTP+SSE transport", () => {
  const endpoint = `http://127.0.0.1:${PORT}/sse`;

  it("initializes over the SSE stream", async () => {
    const result = (await sseRequest(endpoint, "initialize", {})) as {
      serverInfo?: { name?: string };
    };
    expect(result.serverInfo?.name).toBe("sse-dummy");
  });

  it("lists tools and calls one over the same session", async () => {
    const listed = (await sseRequest(endpoint, "tools/list")) as {
      tools?: Array<{ name: string }>;
    };
    expect(listed.tools?.map((t) => t.name)).toContain("echo");

    const called = await sseRequest(endpoint, "tools/call", {
      name: "echo",
      arguments: { text: "hello sse" },
    });
    expect(formatMcpResult(called)).toBe("HELLO SSE");
  });

  it("times out cleanly instead of hanging forever", async () => {
    await expect(sseRequest(endpoint, "never/answers", {}, undefined, 300)).rejects.toThrow(
      /timed out|closed/,
    );
  });

  it("preset parsing keeps sse transport", () => {
    const presets = parseMcpPresets({
      mcpServers: { remote: { transport: "sse", url: "http://192.168.1.5:9000/sse" } },
    });
    expect(presets.mcpServers.remote?.transport).toBe("sse");
    expect(presets.mcpServers.remote?.url).toBe("http://192.168.1.5:9000/sse");
  });

  it("initializes a strict legacy SSE server and reuses its stream for calls", async () => {
    const [list, call] = createMcpTools({
      workspace: {
        readText: async () =>
          JSON.stringify({
            mcpServers: { remote: { transport: "sse", url: `${endpoint}?strict=1` } },
          }),
      } as never,
      hasShell: false,
    });
    const listed = await list!.execute({ server: "remote" }, {} as never, {} as never);
    expect(listed.output).toMatchObject([{ text: expect.stringContaining("mcp_remote_echo") }]);
    const called = await call!.execute(
      {
        server: "remote",
        tool: "echo",
        arguments: '{"text":"strict sse"}',
      },
      {} as never,
      {} as never,
    );
    expect(called.output).toEqual([{ type: "text", text: "STRICT SSE" }]);
  });
});
