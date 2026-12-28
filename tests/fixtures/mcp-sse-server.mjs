// Minimal MCP HTTP+SSE dummy server for transport tests (fixture only).
// GET /sse streams events; POST /messages accepts JSON-RPC and answers over the stream.
import { createServer } from "node:http";

const port = Number(process.argv[2] || 18782);
let sseResponse = null;
let requiresInitialization = false;
let initialized = false;

const server = createServer((req, res) => {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  if (req.method === "GET" && url.pathname === "/sse") {
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    res.write("event: endpoint\ndata: /messages\n\n");
    sseResponse = res;
    requiresInitialization = url.searchParams.has("strict");
    initialized = false;
    req.on("close", () => {
      if (sseResponse === res) sseResponse = null;
    });
    return;
  }
  if (req.method === "POST" && url.pathname === "/messages") {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      let message;
      try {
        message = JSON.parse(body);
      } catch {
        res.writeHead(400);
        res.end();
        return;
      }
      res.writeHead(202);
      res.end();
      let result;
      if (message.method === "notifications/initialized" && message.id === undefined) {
        initialized = true;
        return;
      }
      if (message.method === "initialize") {
        result = {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "sse-dummy", version: "1.0.0" },
        };
      } else if (requiresInitialization && !initialized && sseResponse) {
        sseResponse.write(
          `event: message\ndata: ${JSON.stringify({ id: message.id, error: { message: "Server not initialized" } })}\n\n`,
        );
        return;
      } else if (message.method === "tools/list") {
        result = { tools: [{ name: "echo", description: "Echo text in uppercase" }] };
      } else if (message.method === "tools/call") {
        const text = String(message.params?.arguments?.text ?? "");
        result = { content: [{ type: "text", text: text.toUpperCase() }] };
      } else if (message.method === "ping") {
        result = {};
      }
      // Unknown methods are intentionally left unanswered (also covers JSON-RPC notifications).
      if (result === undefined || !sseResponse) return;
      sseResponse.write(
        `event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n\n`,
      );
    });
    return;
  }
  res.writeHead(404);
  res.end();
});

server.listen(port, "127.0.0.1", () => console.log("sse-ready"));
