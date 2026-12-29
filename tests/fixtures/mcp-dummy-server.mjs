// Minimal stdio MCP dummy server for bridge verification (test fixture only).
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin });
let initializing = false;
let initialized = 0;
for await (const line of rl) {
  if (!line.trim()) continue;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    continue;
  }
  if (msg.id === undefined || msg.id === null) {
    if (initializing && msg.method === "notifications/initialized") initialized++;
    continue;
  }
  let result = {};
  if (msg.method === "initialize") {
    initializing = true;
    result = {
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "dummy", version: "1.0.0" },
    };
  } else if (msg.method.startsWith("tools/") && initialized !== 1) {
    const error = { code: -32000, message: "Expected exactly one MCP handshake before tools" };
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error }) + "\n");
    continue;
  } else if (msg.method === "tools/list") {
    result = {
      tools: [
        {
          name: "echo_upper",
          description: "Echo text in uppercase",
          inputSchema: { type: "object", properties: { text: { type: "string" } } },
        },
      ],
    };
  } else if (msg.method === "tools/call") {
    const text = String(msg.params?.arguments?.text ?? "");
    result = { content: [{ type: "text", text: text.toUpperCase() }] };
  } else if (msg.method === "ping") {
    result = {};
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\n");
}
