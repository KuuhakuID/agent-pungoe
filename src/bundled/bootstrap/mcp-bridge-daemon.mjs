#!/usr/bin/env node
/**
 * Alpine Local MCP Bridge daemon.
 *
 * Runs inside Acode Terminal's Alpine PRoot on the phone (127.0.0.1:8780). Android
 * WebView cannot spawn stdio MCP servers, so this daemon spawns them and re-exposes
 * them over Streamable HTTP: the WebView MCP client talks JSON-RPC to this endpoint,
 * the daemon forwards each JSON-RPC request to the stdio server's stdin and relays
 * the framed response back.
 *
 * Protocol (kept deliberately tiny and dependency-free):
 * - POST /mcp/:serverId  {jsonrpc, id, method, params}  -> forwards to that server.
 *   Special methods handled locally: `initialize`, `tools/list`, `ping`.
 * - GET  /healthz -> {ok, servers:[...]}
 * - Servers are configured in mcp.presets.json (bundled asset, seeded on first boot)
 *   with entries: { "name": { "transport": "stdio-via-alpine-bridge", "command": "...", "args": [...] } }
 *
 * Start: node mcp-bridge-daemon.mjs [port] [configPath]
 * Env: MCP_BRIDGE_PORT (default 8780), MCP_PRESETS (default ~/.sovereign/mcp.presets.json)
 */
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const PORT = Number(process.env.MCP_BRIDGE_PORT || process.argv[2] || 8780);
const CONFIG_PATH =
  process.env.MCP_PRESETS || process.argv[3] || join(homedir(), ".sovereign", "mcp.presets.json");

function loadServers() {
  try {
    if (!existsSync(CONFIG_PATH)) return {};
    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
    const servers = raw.mcpServers ?? {};
    /** @type {Record<string, {command:string,args:string[],env?:Record<string,string>}>} */
    const out = {};
    for (const [name, cfg] of Object.entries(servers)) {
      if (!cfg || cfg.enabled === false) continue;
      if (cfg.transport && cfg.transport !== "stdio-via-alpine-bridge" && cfg.transport !== "stdio")
        continue;
      if (typeof cfg.command !== "string" || !cfg.command) continue;
      out[name] = {
        command: cfg.command,
        args: Array.isArray(cfg.args) ? cfg.args.map(String) : [],
        env: cfg.env && typeof cfg.env === "object" ? cfg.env : undefined,
      };
    }
    return out;
  } catch (err) {
    console.error("[mcp-bridge] config load failed:", err.message);
    return {};
  }
}

/**
 * One stdio MCP server process with a pending-request map keyed by JSON-RPC id.
 * Also collects notifications (no id) and unsolicited messages for polling.
 */
class StdioMcpServer {
  constructor(name, cfg) {
    this.name = name;
    this.cfg = cfg;
    this.proc = null;
    this.pending = new Map();
    this.notifications = [];
    this.stdoutBuffer = "";
    this.nextId = 1;
    this.startedAt = 0;
  }

  start() {
    if (this.proc && !this.proc.killed) return true;
    try {
      this.proc = spawn(this.cfg.command, this.cfg.args, {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, ...this.cfg.env },
      });
      this.startedAt = Date.now();
      this.proc.stdout.setEncoding("utf8");
      this.proc.stdout.on("data", (chunk) => this.#onData(chunk));
      this.proc.stderr.on("data", (chunk) => {
        process.stderr.write(`[mcp-bridge:${this.name}] ${chunk}`);
      });
      this.proc.on("exit", (code) => {
        const err = new Error(`MCP server "${this.name}" exited (code ${code})`);
        for (const pending of this.pending.values()) pending.reject(err);
        this.pending.clear();
        this.proc = null;
      });
      return true;
    } catch (err) {
      console.error(`[mcp-bridge] failed to start ${this.name}:`, err.message);
      this.proc = null;
      return false;
    }
  }

  #onData(chunk) {
    this.stdoutBuffer += chunk;
    let newline;
    while ((newline = this.stdoutBuffer.indexOf("\n")) >= 0) {
      const line = this.stdoutBuffer.slice(0, newline).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue; // tolerate non-JSON noise on stdout
      }
      if (message && (typeof message.id === "string" || typeof message.id === "number")) {
        const waiter = this.pending.get(String(message.id));
        if (waiter) {
          this.pending.delete(String(message.id));
          if (message.error) waiter.reject(new Error(JSON.stringify(message.error)));
          else waiter.resolve(message.result);
        }
      } else if (message) {
        this.notifications.push(message);
        if (this.notifications.length > 200) this.notifications.shift();
      }
    }
  }

  request(method, params, timeoutMs = 30000) {
    if (!this.start()) {
      return Promise.reject(new Error(`MCP server "${this.name}" is not running`));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(String(id));
        reject(new Error(`MCP "${this.name}" request ${method} timed out`));
      }, timeoutMs);
      this.pending.set(String(id), {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      try {
        this.proc.stdin.write(
          JSON.stringify({ jsonrpc: "2.0", id, method, params: params ?? {} }) + "\n",
        );
      } catch (err) {
        this.pending.delete(String(id));
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  notify(method, params) {
    if (!this.start()) return;
    try {
      this.proc.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", method, params: params ?? {} }) + "\n",
      );
    } catch {
      /* server died between start and write; next request restarts it */
    }
  }

  stop() {
    if (this.proc && !this.proc.killed) {
      try {
        this.proc.kill("SIGTERM");
      } catch {
        /* already gone */
      }
    }
    this.proc = null;
  }

  get running() {
    return Boolean(this.proc && !this.proc.killed);
  }
}

const servers = new Map();
function refreshServers() {
  const wanted = loadServers();
  for (const name of servers.keys()) {
    if (!wanted[name]) {
      servers.get(name)?.stop();
      servers.delete(name);
    }
  }
  for (const [name, cfg] of Object.entries(wanted)) {
    if (!servers.has(name)) servers.set(name, new StdioMcpServer(name, cfg));
  }
  return servers;
}
refreshServers();

function readBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > 4_000_000) req.destroy();
    });
    req.on("end", () => resolve(data));
    req.on("error", () => resolve(data));
  });
}

function jsonResponse(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "content-type": "application/json",
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type, mcp-session-id, mcp-protocol-version",
  });
  res.end(body);
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, POST, OPTIONS",
      "access-control-allow-headers": "content-type, mcp-session-id, mcp-protocol-version",
    });
    res.end();
    return;
  }
  if (url.pathname === "/healthz") {
    refreshServers();
    jsonResponse(res, 200, {
      ok: true,
      servers: [...servers.entries()].map(([name, s]) => ({
        name,
        running: s.running,
        uptimeMs: s.startedAt ? Date.now() - s.startedAt : 0,
      })),
    });
    return;
  }
  const match = /^\/mcp\/(.+)$/.exec(url.pathname);
  if (!match || req.method !== "POST") {
    jsonResponse(res, 404, { error: `No route for ${req.method} ${url.pathname}` });
    return;
  }
  const serverId = decodeURIComponent(match[1]);
  const mcpServer = servers.get(serverId);
  if (!mcpServer) {
    jsonResponse(res, 404, {
      error: `Unknown MCP server "${serverId}". Configured: ${[...servers.keys()].join(", ") || "(none)"}`,
    });
    return;
  }
  const raw = await readBody(req);
  let rpc;
  try {
    rpc = JSON.parse(raw || "{}");
  } catch {
    jsonResponse(res, 400, { error: "Invalid JSON body" });
    return;
  }
  const { id, method, params } = rpc;
  const reply = (result) => jsonResponse(res, 200, { jsonrpc: "2.0", id: id ?? null, result });
  const replyError = (message, code = -32000) =>
    jsonResponse(res, 200, { jsonrpc: "2.0", id: id ?? null, error: { code, message } });

  try {
    if (method === "initialize") {
      // Let the stdio server initialize too (best-effort), then answer with its capabilities
      // when it responds, else a minimal valid result so the WebView client can proceed.
      try {
        const upstream = await mcpServer.request("initialize", params ?? {}, 8000);
        mcpServer.notify("notifications/initialized", {});
        reply(upstream ?? {});
        return;
      } catch {
        reply({
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: serverId, version: "bridge" },
        });
        return;
      }
    }
    if (
      method === "notifications/initialized" ||
      (typeof method === "string" && method.startsWith("notifications/"))
    ) {
      mcpServer.notify(method, params);
      res.writeHead(202);
      res.end();
      return;
    }
    if (method === "ping") {
      reply({});
      return;
    }
    const result = await mcpServer.request(method, params ?? {});
    reply(result ?? {});
  } catch (err) {
    replyError(err instanceof Error ? err.message : String(err));
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(
    `[mcp-bridge] listening on http://127.0.0.1:${PORT}/mcp/<server> (${servers.size} server(s))`,
  );
});

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    for (const s of servers.values()) s.stop();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  });
}
