import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createMcpTools, parseMcpPresets, DEFAULT_MCP_PRESETS } from "../src/tools/mcpClient";

const PORT = 18780;
let daemon: ReturnType<typeof spawn> | undefined;
let configDir = "";

async function waitForHealth(): Promise<void> {
  for (let i = 0; i < 40; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/healthz`);
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("bridge daemon did not become healthy");
}

beforeAll(async () => {
  configDir = mkdtempSync(join(tmpdir(), "sovereign-mcp-"));
  writeFileSync(
    join(configDir, "mcp.presets.json"),
    JSON.stringify({
      bridge: { alpineLocalHttpPort: PORT, autoStart: true },
      mcpServers: {
        dummy: {
          transport: "stdio-via-alpine-bridge",
          command: process.execPath,
          args: [join(process.cwd(), "tests/fixtures/mcp-dummy-server.mjs")],
          enabled: true,
        },
      },
    }),
  );
  daemon = spawn(
    process.execPath,
    [
      "src/bundled/bootstrap/mcp-bridge-daemon.mjs",
      String(PORT),
      join(configDir, "mcp.presets.json"),
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  await waitForHealth();
}, 30_000);

afterAll(() => {
  daemon?.kill("SIGTERM");
});
afterEach(() => vi.unstubAllGlobals());

describe("MCP presets parsing", () => {
  it("falls back to bundled defaults on garbage", () => {
    expect(parseMcpPresets(undefined)).toEqual(DEFAULT_MCP_PRESETS);
    expect(parseMcpPresets({ nope: 1 })).toEqual(DEFAULT_MCP_PRESETS);
    expect(DEFAULT_MCP_PRESETS.mcpServers["local-alpine-tools"]?.enabled).toBe(false);
  });
  it("normalizes server entries", () => {
    const parsed = parseMcpPresets({
      bridge: { alpineLocalHttpPort: 9999 },
      mcpServers: {
        a: { transport: "http", url: "http://192.168.1.5:8765/mcp" },
        b: { command: "node", args: ["x.js"] },
      },
    });
    expect(parsed.bridge?.alpineLocalHttpPort).toBe(9999);
    expect(parsed.mcpServers.a?.transport).toBe("http");
    expect(parsed.mcpServers.b?.transport).toBe("stdio-via-alpine-bridge");
    expect(parsed.mcpServers.b?.enabled).toBe(true);
  });
});

function httpTools(relayExec?: (command: string, signal?: AbortSignal) => Promise<string>) {
  const tools = createMcpTools({
    workspace: {
      readText: async () =>
        JSON.stringify({
          mcpServers: {
            remote: {
              transport: "http",
              url: "http://localhost:8123/mcp",
              useAlpineRelayOnCorsError: Boolean(relayExec),
            },
          },
        }),
    } as never,
    hasShell: Boolean(relayExec),
    relayExec,
  });
  return {
    list: (abortSignal?: AbortSignal) =>
      tools[0]!.execute({ server: "remote" }, {} as never, { abortSignal } as never),
    call: () => tools[1]!.execute({ server: "remote", tool: "echo" }, {} as never, {} as never),
  };
}

describe("MCP client readiness", () => {
  it("uses a compatible server immediately and does not relay RPC errors", async () => {
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const { method } = JSON.parse(String(init.body));
      return method === "tools/list"
        ? Response.json({ result: { tools: [{ name: "echo" }] } })
        : Response.json({ error: { message: "tool rejected" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    const relay = vi.fn(async () => "");
    const { list, call } = httpTools(relay);
    expect((await list()).output).toMatchObject([
      { text: expect.stringContaining("mcp_remote_echo") },
    ]);
    await expect(call()).rejects.toThrow("tool rejected");
    expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init.body)).method)).toEqual([
      "tools/list",
      "tools/call",
    ]);
    expect(relay).not.toHaveBeenCalled();
  });

  it("shares an HTTP handshake, carries headers, and renews an expired session", async () => {
    let session = 0;
    let ready = "";
    const initialized: unknown[] = [];
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      const headers = new Headers(init.headers);
      if (body.method === "initialize") {
        expect(body.params).toMatchObject({
          protocolVersion: "2025-06-18",
          clientInfo: { name: "Acode Sovereign" },
        });
        expect(headers.get("mcp-session-id")).toBeNull();
        session++;
        const reply = JSON.stringify({ id: body.id, result: { protocolVersion: "2025-03-26" } });
        return new Response(`event: message\ndata: ${reply}\n\n`, {
          headers: { "mcp-session-id": `session-${session}`, "content-type": "text/event-stream" },
        });
      }
      const id = headers.get("mcp-session-id");
      if (!id) return new Response("Missing Mcp-Session-Id", { status: 400 });
      if (id !== `session-${session}`) return new Response("expired", { status: 404 });
      expect(headers.get("mcp-protocol-version")).toBe("2025-03-26");
      if (body.method === "notifications/initialized") {
        initialized.push(body);
        ready = id;
        return new Response(null, { status: 202 });
      }
      expect(ready).toBe(id);
      return Response.json({ result: { tools: [{ name: "echo" }], content: [{ text: "ok" }] } });
    });
    vi.stubGlobal("fetch", fetchMock);
    const { list, call } = httpTools();
    await Promise.all([list(), list()]);
    expect(session).toBe(1);
    expect(initialized).toEqual([{ jsonrpc: "2.0", method: "notifications/initialized" }]);
    expect((await call()).output).toEqual([{ type: "text", text: "ok" }]);
    ++session; // Simulate expiry on the server. The client's next session is session-3.
    await list();
    expect(session).toBe(3);
    expect(initialized).toHaveLength(2);
  });

  it("uses the Alpine relay for listing on a CORS failure, including the handshake", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("blocked by CORS");
      }),
    );
    const relay = vi.fn(async (command: string, signal?: AbortSignal) => {
      expect(command).toContain("curl ");
      expect(signal?.aborted).toBe(false);
      if (command.includes('"method":"initialize"')) {
        return 'HTTP/1.1 200 OK\r\nMcp-Session-Id: relay-id\r\n\r\n{"result":{"protocolVersion":"2025-06-18"}}';
      }
      if (!command.includes("mcp-session-id: relay-id"))
        return "HTTP/1.1 400 Bad Request\r\n\r\nMissing session ID";
      if (command.includes('"method":"notifications/initialized"'))
        return "HTTP/1.1 202 Accepted\r\n\r\n";
      return 'HTTP/1.1 200 OK\r\n\r\n{"result":{"tools":[{"name":"echo"}]}}';
    });
    const { list } = httpTools(relay);
    expect((await list()).output).toMatchObject([
      { text: expect.stringContaining("mcp_remote_echo") },
    ]);
    expect(relay).toHaveBeenCalledTimes(4);
  });

  it("keeps the shared handshake alive when its initiating caller aborts", async () => {
    const methods: string[] = [];
    const reply = Promise.withResolvers<Response>();
    let ready = false;
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const { method } = JSON.parse(String(init.body));
      methods.push(method);
      if (method === "initialize") {
        init.signal!.addEventListener("abort", () => reply.reject(init.signal!.reason), {
          once: true,
        });
        return reply.promise;
      }
      if (method === "notifications/initialized") {
        ready = true;
        return new Response(null, { status: 202 });
      }
      if (!ready) return new Response("Missing session ID", { status: 400 });
      return Response.json({ result: { tools: [{ name: "echo" }] } });
    });
    vi.stubGlobal("fetch", fetchMock);
    const { list } = httpTools();
    const controller = new AbortController();
    const cancelled = expect(list(controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(methods).toEqual(["tools/list", "initialize"]));
    const surviving = list();
    controller.abort();
    await cancelled;
    reply.resolve(Response.json({ result: { protocolVersion: "2025-06-18" } }));
    expect((await surviving).output).toMatchObject([
      { text: expect.stringContaining("mcp_remote_echo") },
    ]);
    expect(methods).toEqual([
      "tools/list",
      "initialize",
      "notifications/initialized",
      "tools/list",
    ]);
  });

  it("propagates cancellation to a live list request and skips the relay", async () => {
    const fetchMock = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_, reject) => {
          init.signal!.addEventListener(
            "abort",
            () => reject(new DOMException("aborted", "AbortError")),
            { once: true },
          );
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const relay = vi.fn(async () => "");
    const { list } = httpTools(relay);
    const controller = new AbortController();
    const rejecting = expect(list(controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    controller.abort();
    await rejecting;
    expect(relay).not.toHaveBeenCalled();
  });
});

describe("Alpine MCP bridge daemon (live)", () => {
  it("reports health with the dummy server configured", async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/healthz`);
    const body = (await res.json()) as { ok: boolean; servers: Array<{ name: string }> };
    expect(body.ok).toBe(true);
    expect(body.servers.map((s) => s.name)).toContain("dummy");
  });

  it("initializes strict stdio once before listing and calling tools", async () => {
    const [list, call] = createMcpTools({
      workspace: {
        readText: async () =>
          JSON.stringify({
            bridge: { alpineLocalHttpPort: PORT },
            mcpServers: { dummy: { transport: "stdio-via-alpine-bridge", command: "fixture" } },
          }),
      } as never,
      hasShell: true,
    });
    const listed = await list!.execute({ server: "dummy" }, {} as never, {} as never);
    expect(listed.output).toMatchObject([
      { text: expect.stringContaining("mcp_dummy_echo_upper") },
    ]);
    const called = await call!.execute(
      {
        server: "dummy",
        tool: "echo_upper",
        arguments: JSON.stringify({ text: "hello sovereign" }),
      },
      {} as never,
      {} as never,
    );
    expect(called.output).toEqual([{ type: "text", text: "HELLO SOVEREIGN" }]);
  });

  it("404s unknown servers instead of crashing", async () => {
    const res = await fetch(`http://127.0.0.1:${PORT}/mcp/nope`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(404);
  });
});
