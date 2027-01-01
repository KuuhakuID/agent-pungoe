/**
 * MCP Omni-Client: talks to MCP servers over Streamable HTTP from the WebView.
 *
 * Transports:
 * - `http`: direct JSON-RPC POST to a PC/VPS/Droidspaces server (LAN unlock applies).
 * - `stdio-via-alpine-bridge`: JSON-RPC to the Alpine bridge daemon
 *   (`mcp-bridge-daemon.mjs` on 127.0.0.1:8780), which wraps stdio servers.
 *
 * Config comes from the bundled `mcp.presets.json` (seeded at first boot; per-project
 * override in the workspace root wins). Tools are exposed as Pi tools named
 * `mcp_<server>_<tool>` and discovered lazily via `mcp_list_tools` so the base prompt
 * stays small. Requests go through `nativeFetch` (Cordova HTTP), which already bypasses
 * WebView CORS/cleartext blocks for LAN hosts.
 */
import { obj, opt, str } from "@earendil-works/pi-schema";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import plugin from "../../plugin.json";
import { nativeFetch } from "../platform/nativeHttp";
import type { PungoeWorkspace } from "../workspace/pungoeWorkspace";

export type McpServerPreset = {
  transport: "http" | "stdio-via-alpine-bridge" | "sse";
  url?: string;
  command?: string;
  args?: string[];
  enabled?: boolean;
  description?: string;
  useAlpineRelayOnCorsError?: boolean;
};

export type McpPresets = {
  bridge?: { alpineLocalHttpPort?: number; autoStart?: boolean };
  mcpServers: Record<string, McpServerPreset>;
};

export const DEFAULT_MCP_PRESETS: McpPresets = {
  bridge: { alpineLocalHttpPort: 8780, autoStart: true },
  mcpServers: {
    "local-alpine-tools": {
      transport: "stdio-via-alpine-bridge",
      command: "node",
      args: ["/root/.sovereign/mcp-local-server.js"],
      enabled: false,
      description: "Local Alpine MCP",
    },
    "workstation-bridge": {
      transport: "http",
      url: "http://192.168.1.100:8765/mcp",
      useAlpineRelayOnCorsError: true,
      enabled: false,
      description: "PC via LAN/Tailscale",
    },
    "droidspaces-worker": {
      transport: "http",
      url: "http://192.168.1.101:8766/mcp",
      useAlpineRelayOnCorsError: true,
      enabled: false,
      description: "Second phone worker",
    },
  },
};

export function parseMcpPresets(raw: unknown): McpPresets {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return DEFAULT_MCP_PRESETS;
  const record = raw as Record<string, unknown>;
  const serversRaw = record.mcpServers;
  if (!serversRaw || typeof serversRaw !== "object" || Array.isArray(serversRaw)) {
    return DEFAULT_MCP_PRESETS;
  }
  const servers: Record<string, McpServerPreset> = {};
  for (const [name, value] of Object.entries(serversRaw as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue;
    const cfg = value as Record<string, unknown>;
    const transport =
      cfg.transport === "http" ||
      cfg.transport === "sse" ||
      cfg.transport === "stdio-via-alpine-bridge"
        ? cfg.transport
        : cfg.command
          ? "stdio-via-alpine-bridge"
          : "http";
    servers[name] = {
      transport,
      url: typeof cfg.url === "string" ? cfg.url : undefined,
      command: typeof cfg.command === "string" ? cfg.command : undefined,
      args: Array.isArray(cfg.args) ? cfg.args.map(String) : undefined,
      enabled: cfg.enabled !== false,
      description: typeof cfg.description === "string" ? cfg.description : undefined,
      useAlpineRelayOnCorsError: cfg.useAlpineRelayOnCorsError === true,
    };
  }
  const bridgeRaw = record.bridge;
  const bridge =
    bridgeRaw && typeof bridgeRaw === "object" && !Array.isArray(bridgeRaw)
      ? {
          alpineLocalHttpPort:
            typeof (bridgeRaw as Record<string, unknown>).alpineLocalHttpPort === "number"
              ? ((bridgeRaw as Record<string, unknown>).alpineLocalHttpPort as number)
              : 8780,
          autoStart: (bridgeRaw as Record<string, unknown>).autoStart !== false,
        }
      : DEFAULT_MCP_PRESETS.bridge;
  return { bridge, mcpServers: servers };
}

export async function loadMcpPresets(workspace: PungoeWorkspace): Promise<McpPresets> {
  try {
    const text = await workspace.readText("mcp.presets.json");
    return parseMcpPresets(JSON.parse(text) as unknown);
  } catch {
    return DEFAULT_MCP_PRESETS;
  }
}

export type McpToolInfo = { name: string; description?: string; inputSchema?: unknown };

let rpcId = 0;
const INITIALIZED = "notifications/initialized";
const HTTP_PROTOCOL_VERSION = "2025-06-18";
const LEGACY_SSE_PROTOCOL_VERSION = "2024-11-05";
const MCP_ACCEPT = "application/json, text/event-stream";

type RpcReply = { id?: number; result?: unknown; error?: { message?: string } };
type McpReply = { result: unknown; sessionId?: string };
type SessionHeaders = { sessionId?: string; protocolVersion?: string };
type Handshake = { ready?: Promise<SessionHeaders> };
type RelayExec = (command: string, signal?: AbortSignal) => Promise<string>;
type McpSend = (
  method: string,
  params: Record<string, unknown>,
  headers?: SessionHeaders,
  signal?: AbortSignal,
) => Promise<McpReply>;

class McpHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function rpcBody(method: string, params: Record<string, unknown>, id?: number): string {
  return JSON.stringify({
    jsonrpc: "2.0",
    id,
    method,
    params: id === undefined ? undefined : params,
  });
}

function rpcResult(reply: RpcReply, method: string): unknown {
  if (reply.error) throw new Error(reply.error.message ?? `MCP error on ${method}`);
  return reply.result ?? {};
}

function abortError(): DOMException {
  return new DOMException("Operation aborted", "AbortError");
}

function waitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const abort = () => reject(abortError());
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    void promise.finally(() => signal.removeEventListener("abort", abort)).then(resolve, reject);
  });
}

export async function mcpRequest(
  endpoint: string,
  method: string,
  params: Record<string, unknown> = {},
  signal?: AbortSignal,
  timeoutMs = 30_000,
): Promise<unknown> {
  return (await postMcp(endpoint, method, params, signal, timeoutMs)).result;
}

async function postMcp(
  endpoint: string,
  method: string,
  params: Record<string, unknown>,
  signal?: AbortSignal,
  timeoutMs = 30_000,
  session?: SessionHeaders,
  relayExec?: RelayExec,
): Promise<McpReply> {
  if (signal?.aborted) throw abortError();
  const id = method === INITIALIZED ? undefined : ++rpcId;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: MCP_ACCEPT,
    };
    if (session?.sessionId) headers["mcp-session-id"] = session.sessionId;
    if (session?.protocolVersion) headers["mcp-protocol-version"] = session.protocolVersion;
    const body = rpcBody(method, params, id);
    let response: Response;
    try {
      response = await nativeFetch(endpoint, {
        method: "POST",
        headers,
        body,
        signal: controller.signal,
      });
    } catch (error) {
      if (!relayExec || controller.signal.aborted) throw error;
      const relayed = await relayMcpPost(endpoint, headers, body, relayExec, controller.signal);
      if (!relayed) throw error;
      response = relayed;
    }
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 300);
      throw new McpHttpError(
        response.status,
        `MCP ${method} failed: HTTP ${response.status} ${detail}`.trim(),
      );
    }
    const sessionId = response.headers.get("mcp-session-id") ?? undefined;
    if (id === undefined) return { result: {}, sessionId };
    if (response.body && response.headers.get("content-type")?.includes("text/event-stream")) {
      for await (const { data } of readSseEvents(response.body)) {
        const reply = JSON.parse(data) as RpcReply;
        if (reply.id === id) return { result: rpcResult(reply, method), sessionId };
      }
      throw new Error(`MCP SSE response ended before ${method} completed`);
    }
    const textBody = await response.text();
    return {
      result: textBody.trim() ? rpcResult(JSON.parse(textBody) as RpcReply, method) : {},
      sessionId,
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

export async function* readSseEvents(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      for (;;) {
        const match = /\r?\n\r?\n/.exec(buffer);
        if (!match) break;
        const lines = buffer.slice(0, match.index).split(/\r?\n/);
        buffer = buffer.slice(match.index + match[0].length);
        const event =
          lines
            .find((line) => line.startsWith("event:"))
            ?.slice(6)
            .trim() || "message";
        const data = lines
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart());
        if (data.length) yield { event, data: data.join("\n") };
      }
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
}

type SsePending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
};

type SseSession = {
  endpoint: string;
  postUrl: string;
  pending: Map<number, SsePending>;
  controller: AbortController;
  closed: boolean;
  handshake: Handshake;
};

/** One live SSE stream per MCP server URL (legacy HTTP+SSE MCP transport). */
const sseSessions = new Map<string, Promise<SseSession>>();

function resolveSseUrl(endpoint: string, target: string): string {
  try {
    return new URL(target, endpoint).toString();
  } catch {
    return target;
  }
}

function closeSseSession(session: SseSession, error?: Error): void {
  session.closed = true;
  sseSessions.delete(session.endpoint);
  for (const pending of session.pending.values()) {
    pending.reject(error ?? new Error("MCP SSE session closed"));
  }
  session.controller.abort();
}

/**
 * Open (or reuse) the SSE stream for a server. MCP's legacy transport sends an
 * `endpoint` event naming the POST URL; responses come back as `message` events.
 */
function ensureSseSession(endpoint: string, timeoutMs: number): Promise<SseSession> {
  const existing = sseSessions.get(endpoint);
  if (existing) return existing;
  const session: SseSession = {
    endpoint,
    postUrl: "",
    pending: new Map(),
    controller: new AbortController(),
    closed: false,
    handshake: {},
  };
  const ready = new Promise<SseSession>((resolve, reject) => {
    const fail = (error: Error) => {
      clearTimeout(timer);
      if (!session.closed) closeSseSession(session, error);
      reject(error);
    };
    const timer = setTimeout(() => fail(new Error("MCP SSE connection timed out")), timeoutMs);
    void (async () => {
      const response = await nativeFetch(endpoint, {
        method: "GET",
        headers: { accept: "text/event-stream" },
        signal: session.controller.signal,
      });
      if (!response.ok || !response.body) {
        throw new Error(`MCP SSE ${endpoint} failed: HTTP ${response.status}`);
      }
      for await (const { event, data } of readSseEvents(response.body)) {
        if (session.closed) return;
        if (event === "endpoint") {
          session.postUrl = resolveSseUrl(endpoint, data);
          clearTimeout(timer);
          resolve(session);
        } else if (event === "message") {
          let reply: RpcReply;
          try {
            reply = JSON.parse(data) as RpcReply;
          } catch {
            continue;
          }
          const pending = reply?.id === undefined ? undefined : session.pending.get(reply.id);
          if (reply?.error) pending?.reject(new Error(reply.error.message ?? "MCP SSE error"));
          else pending?.resolve(reply?.result ?? {});
        }
      }
      throw new Error("MCP SSE stream closed");
    })().catch((error: unknown) => fail(error instanceof Error ? error : new Error(String(error))));
  });
  sseSessions.set(endpoint, ready);
  return ready;
}

/** JSON-RPC over an MCP SSE stream. */
export async function sseRequest(
  endpoint: string,
  method: string,
  params: Record<string, unknown> = {},
  signal?: AbortSignal,
  timeoutMs = 30_000,
): Promise<unknown> {
  if (signal?.aborted) throw abortError();
  const session = await waitWithSignal(ensureSseSession(endpoint, timeoutMs), signal);
  return sendSseRequest(session, method, params, signal, timeoutMs);
}

function sendSseRequest(
  session: SseSession,
  method: string,
  params: Record<string, unknown>,
  signal?: AbortSignal,
  timeoutMs = 30_000,
): Promise<unknown> {
  if (session.closed) return Promise.reject(new Error("MCP SSE session closed"));
  const id = method === INITIALIZED ? undefined : ++rpcId;
  const controller = new AbortController();
  return new Promise<unknown>((resolve, reject) => {
    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
      session.controller.signal.removeEventListener("abort", onAbort);
      clearTimeout(timer);
      if (id !== undefined) session.pending.delete(id);
      controller.abort();
    };
    const fail = (error: unknown) => {
      cleanup();
      reject(error);
    };
    const succeed = (value: unknown) => {
      cleanup();
      resolve(value);
    };
    const onAbort = () => fail(abortError());
    const timer = setTimeout(() => fail(new Error(`MCP SSE ${method} timed out`)), timeoutMs);
    if (id !== undefined) session.pending.set(id, { resolve: succeed, reject: fail });
    session.controller.signal.addEventListener("abort", onAbort, { once: true });
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
      return;
    }
    void nativeFetch(session.postUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: rpcBody(method, params, id),
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) {
          const body = await response.text().catch(() => "");
          throw new McpHttpError(
            response.status,
            `MCP SSE ${method} POST failed: HTTP ${response.status} ${body.slice(0, 300)}`.trim(),
          );
        }
        if (id === undefined) succeed({});
      })
      .catch(fail);
  });
}

async function requestWithHandshake(
  send: McpSend,
  handshake: Handshake,
  protocolVersion: string,
  method: string,
  params: Record<string, unknown>,
  signal?: AbortSignal,
  initializeFirst = false,
): Promise<unknown> {
  const previous = handshake.ready;
  const headers = previous && (await waitWithSignal(previous, signal));
  try {
    if (headers || !initializeFirst) return (await send(method, params, headers, signal)).result;
  } catch (error) {
    const status = error instanceof McpHttpError ? error.status : undefined;
    const needsInit =
      (!headers && status === 400) ||
      (headers?.sessionId && status === 404) ||
      (error instanceof Error &&
        /not (?:been )?initialized|uninitialized|must be initialized|initializ\w* (?:first|required)|(?:missing|required)[^.]*session[- ]?(?:id)?|session[- ]id[^.]*required/i.test(
          error.message,
        ));
    if (!needsInit || signal?.aborted) throw error;
    if (handshake.ready === previous) handshake.ready = undefined;
  }
  // The shared handshake uses transport timeouts. Each caller can stop waiting independently.
  handshake.ready ??= (async () => {
    const init = await send("initialize", {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: "Agent Pungoe", version: plugin.version },
    });
    const negotiated = (init.result as { protocolVersion?: unknown } | null)?.protocolVersion;
    if (typeof negotiated !== "string" && !init.sessionId) {
      throw new Error("MCP initialize did not return a protocol version or session ID.");
    }
    const next = {
      sessionId: init.sessionId,
      protocolVersion: typeof negotiated === "string" ? negotiated : protocolVersion,
    };
    await send(INITIALIZED, {}, next);
    return next;
  })().catch((error: unknown) => {
    handshake.ready = undefined;
    throw error;
  });
  const initialized = await waitWithSignal(handshake.ready, signal);
  return (await send(method, params, initialized, signal)).result;
}

export function bridgeEndpoint(presets: McpPresets, serverId: string): string {
  const port = presets.bridge?.alpineLocalHttpPort ?? 8780;
  return `http://127.0.0.1:${port}/mcp/${encodeURIComponent(serverId)}`;
}

export function serverEndpoint(
  presets: McpPresets,
  serverId: string,
  preset: McpServerPreset,
): string {
  if (preset.transport === "stdio-via-alpine-bridge") return bridgeEndpoint(presets, serverId);
  return preset.url ?? "";
}

function sanitizeToolName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_]/g, "_").slice(0, 64);
}

export type McpClientDeps = {
  workspace: PungoeWorkspace;
  /** Whether the workspace has a Terminal shell (stdio bridge can run). */
  hasShell: boolean;
  /** Relay exec for LAN servers blocked by WebView CORS (Terminal shell curl). */
  relayExec?: RelayExec;
};

/**
 * Build MCP tools for one session: a lazy `mcp_list_tools` + `mcp_call` pair, plus
 * per-tool registrations are created dynamically by the agent when a server's tools
 * are discovered. Keeping a generic call tool avoids registering dozens of tools into
 * the base prompt; `mcp_call` still enforces the tool exists on the server first.
 */
export function createMcpTools(deps: McpClientDeps): ToolRegistration[] {
  const presets = () => loadMcpPresets(deps.workspace);
  const httpHandshakes = new Map<string, Handshake>();
  const request = async (
    cfg: McpPresets,
    server: string,
    preset: McpServerPreset,
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ) => {
    if (signal?.aborted) throw abortError();
    const endpoint = serverEndpoint(cfg, server, preset);
    if (preset.transport === "sse") {
      const session = await waitWithSignal(ensureSseSession(endpoint, 30_000), signal);
      return requestWithHandshake(
        async (rpc, args, _headers, abort) => ({
          result: await sendSseRequest(session, rpc, args, abort),
        }),
        session.handshake,
        LEGACY_SSE_PROTOCOL_VERSION,
        method,
        params,
        signal,
      );
    }
    let handshake = httpHandshakes.get(endpoint);
    if (!handshake) {
      handshake = {};
      httpHandshakes.set(endpoint, handshake);
    }
    const relay = preset.useAlpineRelayOnCorsError && deps.hasShell ? deps.relayExec : undefined;
    const alpineBridge = preset.transport === "stdio-via-alpine-bridge";
    return requestWithHandshake(
      (rpc, args, headers, abort) => {
        // The Alpine daemon sends this notification to stdio as part of initialize.
        if (alpineBridge && rpc === INITIALIZED) return Promise.resolve({ result: {} });
        return postMcp(endpoint, rpc, args, abort, undefined, headers, relay);
      },
      handshake,
      HTTP_PROTOCOL_VERSION,
      method,
      params,
      signal,
      alpineBridge,
    );
  };

  const listTools = defineTool({
    name: "mcp_list_tools",
    description: "List MCP servers from mcp.presets.json and, for one server, its tools.",
    parameters: obj({
      server: opt(str({ description: "Server name; omit to list configured servers" })),
    }),
    executionMode: "parallel",
    replay: "safe",
    execute: async (args, _api, context) => {
      const cfg = await presets();
      const names = Object.keys(cfg.mcpServers);
      if (!args.server) {
        const lines = names.map((name) => {
          const s = cfg.mcpServers[name]!;
          return `${name} [${s.transport}${s.enabled === false ? ", disabled" : ""}] ${s.description ?? s.url ?? s.command ?? ""}`;
        });
        return textResult(`MCP servers:\n${lines.join("\n") || "(none configured)"}`);
      }
      const preset = cfg.mcpServers[args.server];
      if (!preset)
        throw new Error(`Unknown MCP server "${args.server}". Configured: ${names.join(", ")}`);
      if (preset.enabled === false)
        throw new Error(`MCP server "${args.server}" is disabled in mcp.presets.json.`);
      if (preset.transport === "stdio-via-alpine-bridge" && !deps.hasShell) {
        return textResult(
          `"${args.server}" is a stdio server needing the Alpine bridge; no Terminal shell in this folder. HTTP servers still work.`,
        );
      }
      const result = await request(cfg, args.server, preset, "tools/list", {}, context.abortSignal);
      const tools = (result as { tools?: McpToolInfo[] })?.tools ?? [];
      const lines = tools.map(
        (t) =>
          `- mcp_${sanitizeToolName(args.server!)}_${sanitizeToolName(t.name)}: ${t.description ?? ""}`,
      );
      return textResult(
        tools.length
          ? `Tools on "${args.server}":\n${lines.join("\n")}\nCall one with mcp_call {server, tool, arguments}.`
          : `Server "${args.server}" reported no tools.`,
      );
    },
  });

  const callTool = defineTool({
    name: "mcp_call",
    description:
      "Call an MCP tool: mcp_call {server, tool, arguments?}. List names with mcp_list_tools first.",
    parameters: obj({
      server: str({ description: "Server name from mcp.presets.json" }),
      tool: str({ description: "Tool name on that server" }),
      arguments: opt(str({ description: "JSON object string of arguments, default {}" })),
    }),
    executionMode: "sequential",
    execute: async (args, _api, context) => {
      const cfg = await presets();
      const preset = cfg.mcpServers[args.server];
      if (!preset) throw new Error(`Unknown MCP server "${args.server}".`);
      if (preset.enabled === false) throw new Error(`MCP server "${args.server}" is disabled.`);
      if (preset.transport === "stdio-via-alpine-bridge" && !deps.hasShell) {
        throw new Error(`MCP "${args.server}" needs a Terminal-backed folder (Alpine bridge).`);
      }
      let parsedArgs: Record<string, unknown> = {};
      if (args.arguments?.trim()) {
        try {
          const parsed = JSON.parse(args.arguments) as unknown;
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error("arguments must be a JSON object");
          }
          parsedArgs = parsed as Record<string, unknown>;
        } catch (error) {
          throw new Error(
            `Invalid JSON arguments: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      const result = await request(
        cfg,
        args.server,
        preset,
        "tools/call",
        { name: args.tool, arguments: parsedArgs },
        context.abortSignal,
      );
      return textResult(formatMcpResult(result));
    },
  });

  return [listTools, callTool];
}

export function formatMcpResult(result: unknown): string {
  if (result === undefined || result === null) return "(empty MCP result)";
  if (typeof result === "string") return result;
  const record = result as Record<string, unknown>;
  const content = record.content;
  if (Array.isArray(content)) {
    const parts = content.map((part) => {
      if (part && typeof part === "object") {
        const p = part as Record<string, unknown>;
        if (typeof p.text === "string") return p.text;
        if (p.type === "image") return `[image: ${String(p.mimeType ?? "unknown")}]`;
        return JSON.stringify(p);
      }
      return String(part);
    });
    return parts.join("\n") || "(empty MCP result)";
  }
  return JSON.stringify(result, null, 2).slice(0, 20_000);
}

async function relayMcpPost(
  endpoint: string,
  headers: Record<string, string>,
  body: string,
  relayExec: RelayExec,
  signal: AbortSignal,
): Promise<Response | undefined> {
  const quote = (value: string) => `'${value.replace(/'/g, `'"'"'`)}'`;
  const headerArgs = Object.entries(headers).map(
    ([key, value]) => `-H ${quote(`${key}: ${value}`)}`,
  );
  const command = `curl -isS --max-time 25 --proto '=http,https' ${headerArgs.join(" ")} -d ${quote(body)} -- ${quote(endpoint)}`;
  const output = await relayExec(command, signal).catch(() => "");
  // curl -i includes status and headers so the relay can negotiate an HTTP session too.
  const separator = /\r?\n\r?\n/.exec(output);
  if (!separator) return undefined;
  const [statusLine, ...lines] = output.slice(0, separator.index).split(/\r?\n/);
  const status = Number(/^HTTP\/\S+ (\d{3})/.exec(statusLine ?? "")?.[1]);
  if (!(status >= 200 && status <= 599)) return undefined;
  const responseHeaders = new Headers();
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon > 0) responseHeaders.append(line.slice(0, colon), line.slice(colon + 1).trim());
  }
  const content = output.slice(separator.index + separator[0].length);
  return new Response([204, 205, 304].includes(status) ? null : content, {
    status,
    headers: responseHeaders,
  });
}

function textResult(text: string) {
  return { output: [{ type: "text" as const, text }], details: { operation: "mcp" } };
}
