import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OPENCODE_BRIDGE_VERSION, parseOpenCodeBridgeResponse } from "../src/opencode/bridgeSource";

const preferred = "big-pickle";
const fallback = "backup-free";
const now = Date.parse("2026-05-10T10:00:00Z");
const initialRecoveries = {
  networkResets: 0,
  transientRotations: 0,
  contextTrims: 0,
  serviceRestarts: 0,
};
const messages = [{ role: "user", content: "hello" }];

type Prompt = { model: string; text: string; session: string };
let handler: (req: EventEmitter, res: EventEmitter) => Promise<void>;
let ip: string;
let probes: number;
let restarts: number;
let prompts: Prompt[];
let promptResponse: (prompt: Prompt) => Response | undefined;
let assistantMessage: Record<string, unknown>;

vi.mock("node:http", () => ({
  createServer(fn: typeof handler) {
    handler = fn;
    return Object.assign(new EventEmitter(), {
      listen(_port: number, _host: string, onListen: () => void) {
        onListen();
      },
    });
  },
}));

vi.mock("node:child_process", () => ({
  execFile(
    _bin: string,
    args: string[],
    _options: unknown,
    callback: (error: null, result: { stdout: string }) => void,
  ) {
    expect(args).toEqual(["service", "restart"]);
    restarts += 1;
    callback(null, { stdout: "" });
  },
}));

vi.mock("node:fs/promises", () => ({
  access: async () => {},
  stat: async () => ({ isFile: () => true, size: 0 }),
  realpath: async (file: string) => file,
  async readFile(file: string) {
    if (file.endsWith("service.json")) {
      return JSON.stringify({ url: "http://localhost:9999", password: "fixture" });
    }
    throw new Error("fixture file absent");
  },
  mkdir: async () => {},
  writeFile: async () => {},
  rename: async () => {},
  unlink: async () => {},
}));

vi.mock("node:timers/promises", () => ({
  setTimeout: async (_ms: number, _value: unknown, { signal }: { signal: AbortSignal }) => {
    signal.throwIfAborted();
  },
}));

beforeEach(async () => {
  vi.resetModules();
  vi.spyOn(Date, "now").mockReturnValue(now);
  vi.stubEnv("OPENCODE_CWD", "/fixture");
  vi.stubEnv("OPENCODE_BIN", "/fixture/opencode");
  vi.stubEnv("OPENCODE_BRIDGE_TOKEN", "fixture-token");
  vi.stubEnv("OPENCODE_BRIDGE_CHECK_EGRESS", "1");
  vi.stubEnv("OPENCODE_BRIDGE_MODELS", `opencode/${preferred},opencode/${fallback}`);
  vi.stubEnv("OPENCODE_CONTEXT_LIMIT", "120000");
  ip = "192.0.2.10";
  probes = restarts = 0;
  prompts = [];
  promptResponse = () => undefined;
  assistantMessage = { type: "assistant", content: "ok", finish: "stop" };
  const sessionModels = new Map<string, string>();
  vi.stubGlobal("fetch", async (url: string, options: RequestInit = {}) => {
    const { pathname, hostname } = new URL(url);
    if (hostname === "api64.ipify.org") {
      probes += 1;
      return Response.json({ ip });
    }
    if (hostname === "1.1.1.1") return new Response(`ip=${ip}\n`);
    expect(hostname).toBe("localhost");
    if (pathname === "/api/info") return Response.json({});
    if (options.method === "POST") {
      const body = JSON.parse(String(options.body));
      if (pathname === "/api/session") {
        sessionModels.set(body.id, body.model.id);
        return Response.json({ data: { id: body.id } });
      }
      if (pathname.endsWith("/prompt")) {
        const session = pathname.split("/")[3]!;
        const prompt = { model: sessionModels.get(session)!, text: body.text, session };
        prompts.push(prompt);
        return promptResponse(prompt) ?? Response.json({ data: { id: "prompt" } });
      }
      if (pathname.endsWith("/interrupt")) return Response.json({});
    }
    if (pathname.endsWith("/message")) {
      return Response.json({ data: [assistantMessage, { id: "prompt" }] });
    }
    if (pathname === "/api/session" || /\/(permission|form)$/.test(pathname)) {
      return Response.json({ data: [] });
    }
    throw new Error(`Unexpected service request ${pathname}`);
  });
  await import("../src/bundled/bootstrap/opencode-bridge.mjs");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function request(url: string, payload?: object, headers: Record<string, string> = {}) {
  const req = Object.assign(new EventEmitter(), {
    method: payload ? "POST" : "GET",
    url,
    headers,
    setEncoding() {},
    async *[Symbol.asyncIterator]() {
      if (payload) yield JSON.stringify(payload);
    },
  });
  const res = Object.assign(new EventEmitter(), {
    headersSent: false,
    writableEnded: false,
    status: 0,
    headers: {} as Record<string, string>,
    chunks: [] as string[],
    setHeader(name: string, value: string) {
      this.headers[name] = value;
    },
    removeHeader(name: string) {
      delete this.headers[name];
    },
    writeHead(status: number, headers: Record<string, string>) {
      this.headersSent = true;
      this.status = status;
      Object.assign(this.headers, headers);
    },
    write(data: string) {
      this.chunks.push(data);
    },
    end(data?: string) {
      if (data !== undefined) this.chunks.push(data);
      this.writableEnded = true;
    },
  });
  await handler(req, res);
  return { ...res, body: res.chunks.join("") };
}

function chat(options: { messages?: typeof messages; stream?: boolean; noRotate?: boolean } = {}) {
  return request(
    "/v1/chat/completions",
    { model: `opencode/${preferred}`, messages, ...options },
    options.noRotate ? { "x-opencode-no-rotate": "1" } : {},
  );
}

function quotaResponse() {
  return Response.json(
    { error: { type: "provider.free-limit", message: "Free usage limit reached" } },
    { status: 429, headers: { "retry-after": "3600" } },
  );
}

async function expectRecoveries(expected: Partial<typeof initialRecoveries> = {}) {
  for (const url of ["/health", "/v1/diagnostics"]) {
    const response = await request(url);
    expect(response.status).toBe(200);
    expect(parseOpenCodeBridgeResponse(response.body)).toMatchObject({
      version: "1.5.0",
      autoRecoveries: { ...initialRecoveries, ...expected },
    });
  }
}

describe("OpenCode Bridge v1.5.0 self-healing", () => {
  it("exposes zeroed recovery counters through both health endpoints", async () => {
    expect(OPENCODE_BRIDGE_VERSION).toBe("1.5.0");
    await expectRecoveries();
  });

  it("re-probes egress on the first 429 and retries the preferred model after a detected switch", async () => {
    promptResponse = () => {
      if (prompts.length !== 1) return;
      ip = "192.0.2.20";
      return quotaResponse();
    };

    const response = await chat({ stream: true });

    expect(response.status).toBe(200);
    expect(response.headers["x-agent-pungoe-egress-gen"]).toBe("1");
    expect(response.body).toContain("[DONE]");
    expect(probes).toBe(2);
    expect(restarts).toBe(1);
    expect(prompts.map(({ model }) => model)).toEqual([preferred, preferred]);
    expect(prompts[0]!.session).not.toBe(prompts[1]!.session);
    await expectRecoveries({ networkResets: 1, serviceRestarts: 1 });
  });

  it("preserves quota cooldowns on unchanged egress and re-probes when ready is empty", async () => {
    promptResponse = () => quotaResponse();
    const limited = await chat();
    expect(limited.status).toBe(429);
    expect(limited.headers["retry-after"]).toBe("3600");
    expect(probes).toBe(2);
    expect(prompts.map(({ model }) => model)).toEqual([preferred, fallback]);
    expect(parseOpenCodeBridgeResponse((await request("/health")).body)?.cooldownCount).toBe(2);
    await expectRecoveries();

    expect((await chat()).status).toBe(429);
    expect(probes).toBe(3);
    expect(prompts).toHaveLength(2);

    ip = "192.0.2.20";
    promptResponse = () => undefined;
    const recovered = await chat();
    expect(recovered.status).toBe(200);
    expect(recovered.headers["x-agent-pungoe-egress-gen"]).toBe("1");
    expect(probes).toBe(4);
    expect(restarts).toBe(1);
    expect(prompts.map(({ model }) => model)).toEqual([preferred, fallback, preferred]);
    await expectRecoveries({ networkResets: 1, serviceRestarts: 1 });
  });

  it("keeps forced egress probes disabled through quota and an empty candidate list", async () => {
    vi.stubEnv("OPENCODE_BRIDGE_CHECK_EGRESS", "0");
    promptResponse = () => quotaResponse();

    expect((await chat()).status).toBe(429);
    expect((await chat()).status).toBe(429);
    expect(prompts.map(({ model }) => model)).toEqual([preferred, fallback]);
    expect(probes).toBe(0);
    await expectRecoveries();
  });

  it("updates the response model headers when an egress switch makes the preferred model ready again", async () => {
    promptResponse = ({ model }) => (model === preferred ? quotaResponse() : undefined);
    expect((await chat()).headers["x-agent-pungoe-model"]).toBe(`opencode/${fallback}`);

    promptResponse = ({ model }) => {
      if (model !== fallback) return;
      ip = "192.0.2.20";
      return quotaResponse();
    };
    const response = await chat();

    expect(response.status).toBe(200);
    expect(response.headers["x-agent-pungoe-model"]).toBe(`opencode/${preferred}`);
    expect(response.headers["x-agent-pungoe-rotated-from"]).toBeUndefined();
    expect(prompts.map(({ model }) => model)).toEqual([preferred, fallback, fallback, preferred]);
    await expectRecoveries({ networkResets: 1, serviceRestarts: 1 });
  });

  it.each([408, 500, 502, 503, 504])(
    "rotates on HTTP %i before sending a chunk",
    async (status) => {
      promptResponse = ({ model }) =>
        model === preferred
          ? Response.json({ error: { message: "Unavailable" } }, { status })
          : undefined;

      const response = await chat({ stream: true });

      expect(response.status).toBe(200);
      expect(response.headers["x-agent-pungoe-model"]).toBe(`opencode/${fallback}`);
      expect(response.headers["x-agent-pungoe-rotated-from"]).toBe(`opencode/${preferred}`);
      expect(prompts.map(({ model }) => model)).toEqual([preferred, preferred, fallback]);
      const health = parseOpenCodeBridgeResponse((await request("/health")).body);
      expect(health?.rankedModels).toContainEqual(
        expect.objectContaining({
          id: `opencode/${preferred}`,
          status: "cooldown",
          fail: 1,
          until: now + 120_000,
        }),
      );
      await expectRecoveries({ transientRotations: 1, serviceRestarts: 1 });
    },
  );

  it.each([new DOMException("Timed out", "TimeoutError"), new TypeError("fetch failed")])(
    "rotates on a transport error before headers (%s)",
    async (error) => {
      promptResponse = ({ model }) => {
        if (model === preferred) throw error;
      };

      const response = await chat();

      expect(response.status).toBe(200);
      expect(prompts.map(({ model }) => model)).toEqual([preferred, preferred, fallback]);
      await expectRecoveries({ transientRotations: 1, serviceRestarts: 1 });
    },
  );

  it.each([false, true])(
    "does not add a cooldown to the last attempt, no-rotate=%s",
    async (noRotate) => {
      promptResponse = () => Response.json({ error: { message: "Unavailable" } }, { status: 503 });

      const response = await chat({ noRotate });

      expect(response.status).toBe(503);
      expect(prompts.map(({ model }) => model)).toEqual(
        noRotate ? [preferred, preferred] : [preferred, preferred, fallback, fallback],
      );
      const health = parseOpenCodeBridgeResponse((await request("/health")).body);
      expect(health?.cooldownCount).toBe(noRotate ? 0 : 1);
      await expectRecoveries({
        transientRotations: noRotate ? 0 : 1,
        serviceRestarts: noRotate ? 1 : 2,
      });
    },
  );

  it.each([
    "Step interrupted",
    "interrupted",
    "aborted",
    "ECONNRESET",
    "socket hang up",
    "stream closed",
    "connection lost",
    "unexpected runtime failure",
    "region lookup failed",
    "deprecated model",
    "country field unavailable",
    "territory metadata missing",
  ])("classifies %s as transient", async (message) => {
    const { classifyBridgeError } = await import("../src/bundled/bootstrap/opencode-bridge.mjs");
    expect(classifyBridgeError(new Error(message))).toBe("network");
  });

  it.each([
    [{ message: "probe validation failed" }, "shape"],
    [{ status: 404, message: "probe" }, "shape"],
    [{ status: 500, message: "unknown" }, "network"],
    [{ message: "Not available in this territory" }, "region"],
    [{ message: "Client deprecated" }, "outdated"],
  ] as const)("classifies explicit failures %j as %s", async (error, kind) => {
    const { classifyBridgeError } = await import("../src/bundled/bootstrap/opencode-bridge.mjs");
    expect(classifyBridgeError(error)).toBe(kind);
  });

  it.each([{ message: "Step interrupted" }, { code: "ECONNRESET" }, { status: 504 }])(
    "rotates after prompt acceptance and before the first delta on %j",
    async (error) => {
      promptResponse = ({ model }) => {
        assistantMessage =
          model === preferred
            ? { type: "assistant", content: "", error }
            : { type: "assistant", content: "ok", finish: "stop" };
      };
      const response = await chat({ stream: true });
      expect(response.status).toBe(200);
      expect(prompts.map(({ model }) => model)).toEqual([preferred, fallback]);
      expect(response.headers["x-agent-pungoe-model"]).toBe(`opencode/${fallback}`);
      expect(response.body).not.toContain(preferred);
      expect(response.body).toContain('"content":"ok"');
      expect(response.body.match(/\[DONE\]/g)).toHaveLength(1);
      await expectRecoveries({ transientRotations: 1 });
    },
  );

  it.each([
    [{ type: "text", text: "partial" }, '"content":"partial"'],
    [{ type: "reasoning", text: "partial" }, '"reasoning_content":"partial"'],
    [{ type: "tool-call", tool: "write" }, "**write**"],
  ] as const)("never replays after emitting %j", async (part, expected) => {
    assistantMessage = { type: "assistant", parts: [part], error: { message: "Step interrupted" } };
    const response = await chat({ stream: true });
    expect(response.status).toBe(200);
    expect(response.body).toContain(expected);
    expect(response.body).toContain("Step interrupted");
    expect(prompts.map(({ model }) => model)).toEqual([preferred]);
    await expectRecoveries();
  });

  it("keeps a streamed context error on the original response after output", async () => {
    assistantMessage = {
      type: "assistant",
      content: "partial",
      error: { status: 400, message: "Context window exceeded" },
    };

    const response = await chat({
      messages: [{ role: "system", content: "instructions" }, ...messages],
      stream: true,
    });

    expect(response.status).toBe(200);
    expect(response.body).toContain("Context window exceeded");
    expect(prompts.map(({ model }) => model)).toEqual([preferred]);
    await expectRecoveries();
  });

  it("does not rotate after tool activity even when the response has no chunks", async () => {
    assistantMessage = {
      type: "assistant",
      content: [{ type: "tool-call", tool: "list" }],
      error: { status: 503, message: "Unavailable" },
    };

    expect((await chat()).status).toBe(503);
    expect(prompts.map(({ model }) => model)).toEqual([preferred]);
    await expectRecoveries();
  });

  it.each(["Authentication failed", "Unavailable in your region", "OpenCode upgrade required"])(
    "excludes %s from transient rotation even with a gateway timeout status",
    async (message) => {
      promptResponse = () => Response.json({ error: { message } }, { status: 504 });

      expect((await chat()).status).toBe(504);
      expect(prompts.map(({ model }) => model)).toEqual([preferred, preferred]);
      await expectRecoveries({ serviceRestarts: 1 });
    },
  );

  it.each([false, true])(
    "trims and retries context once, overflow persists=%s",
    async (persists) => {
      promptResponse = () => {
        if (prompts.length > 1 && !persists) return;
        return Response.json({ error: { message: "Context window exceeded" } }, { status: 502 });
      };
      const history = [
        { role: "system", content: "system instructions" },
        { role: "system", content: "additional instructions" },
        { role: "user", content: "old user message" },
        { role: "assistant", content: "discarded answer" },
        { role: "user", content: "latest user message" },
        ...Array.from({ length: 7 }, (_, index) => ({
          role: "assistant",
          content: `reply ${index}`,
        })),
      ];

      const response = await chat({ messages: history });

      expect(response.status).toBe(persists ? 502 : 200);
      expect(prompts.map(({ model }) => model)).toEqual([preferred, preferred]);
      expect(prompts[0]!.text).toContain("old user message");
      expect(prompts[1]!.text).toContain("system instructions");
      expect(prompts[1]!.text).toContain("additional instructions");
      expect(prompts[1]!.text).toContain("latest user message");
      expect(prompts[1]!.text).toContain("reply 6");
      expect(prompts[1]!.text).not.toContain("old user message");
      expect(prompts[1]!.text).not.toContain("discarded answer");
      await expectRecoveries({ contextTrims: 1 });
    },
  );
});
