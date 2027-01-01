import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const BRIDGE_PATH = "../src/bundled/bootstrap/opencode-bridge.mjs";
const bridgeToken = "fixture-token";

let handler: (req: EventEmitter, res: EventEmitter) => Promise<void>;
let ip = "192.0.2.10";
let failBigPickle = false;
let polls: unknown[][] = [];
let prompts: string[] = [];
let calls: string[] = [];
let forks = 0;
let restarts = 0;
let pending = new Map<string, string>();
let writes: string[] = [];
let renamed: string[] = [];
let removed: string[] = [];
let sessionModels = new Map<string, string>();

vi.mock("node:http", () => ({
  createServer(fn: typeof handler) {
    handler = fn;
    return Object.assign(new EventEmitter(), { listen: () => {} });
  },
}));
vi.mock("node:child_process", () => ({
  execFile(
    _bin: string,
    args: string[],
    _options: { timeout: number },
    cb: (err: null, output: { stdout: string }) => void,
  ) {
    if (args.includes("restart")) restarts++;
    cb(null, { stdout: "opencode/new-free\nopencode/paid" });
  },
}));
vi.mock("node:fs/promises", () => ({
  access: async () => {},
  stat: async (file: string) => ({
    isFile: () => true,
    isDirectory: () => ["/workspace", "/workspace/one", "/workspace/two"].includes(file),
  }),
  realpath: async (file: string) => file,
  async readFile(file: string) {
    if (file.endsWith("service.json")) {
      return JSON.stringify({ url: "http://localhost:9999", password: "fixture" });
    }
    if (file.endsWith("seed-session.json")) {
      return JSON.stringify({ info: { id: "seed", permissions: [] } });
    }
    throw new Error("absent");
  },
  mkdir: async () => {},
  writeFile: async (file: string, body: string) => {
    writes.push(file);
    pending.set(file, body);
  },
  rename: async (from: string, to: string) => {
    renamed.push(to);
    pending.delete(from);
  },
  unlink: async (file: string) => {
    removed.push(file);
    pending.delete(file);
  },
}));
vi.mock("node:timers/promises", () => ({
  setTimeout: async (_ms: number, _value: unknown, { signal }: { signal: AbortSignal }) => {
    signal.throwIfAborted();
  },
}));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const sha = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 16);

describe("egressBlockKey normalization", () => {
  it("hashes IPv4 addresses as normalized /32 blocks with 16 hex chars", async () => {
    const { egressBlockKey } = await import(BRIDGE_PATH);
    const hash = egressBlockKey("192.0.2.10");
    expect(hash).toBe(sha("192.0.2.10/32"));
    expect(hash).toMatch(/^[0-9a-f]{16}$/);
    expect(hash).toHaveLength(16);
    expect(egressBlockKey("  192.0.2.10  ")).toBe(hash);
    expect(egressBlockKey("192.0.2.11")).not.toBe(hash);
    expect(hash).not.toContain("192.0.2.10");
    expect(hash).not.toMatch(/\d+\.\d+\.\d+\.\d+/);
    expect(hash).not.toContain(":");
  });

  it("hashes IPv6 addresses as normalized /64 prefixes without exposing raw IPs", async () => {
    const { egressBlockKey } = await import(BRIDGE_PATH);
    const expected = sha("2001:db8:abcd:12/64");
    const hash = egressBlockKey("2001:0DB8:ABCD:0012::1");
    expect(hash).toBe(expected);
    expect(hash).toMatch(/^[0-9a-f]{16}$/);
    expect(hash).toHaveLength(16);
    expect(egressBlockKey("2001:db8:abcd:12:ffff:ffff:ffff:ffff")).toBe(expected);
    expect(egressBlockKey("2001:db8:abcd:0012:0:0:0:2")).toBe(expected);
    expect(egressBlockKey("2001:db8:abcd:13::1")).not.toBe(expected);
    expect(hash).not.toContain("2001:db8");
    expect(hash).not.toMatch(/[.:]/);
  });

  it("rejects invalid input without exposing an address", async () => {
    const { egressBlockKey } = await import(BRIDGE_PATH);
    expect(egressBlockKey("")).toBeUndefined();
    expect(egressBlockKey("   ")).toBeUndefined();
    expect(egressBlockKey("999.1.2.3")).toBeUndefined();
    expect(egressBlockKey("192.0.2.256")).toBeUndefined();
    expect(egressBlockKey("api.example.test")).toBeUndefined();
    expect(egressBlockKey("2001:db8:::1")).toBeUndefined();
    expect(egressBlockKey("2001:db8:1:2:3:4:5:6:7")).toBeUndefined();
    expect(egressBlockKey(undefined)).toBeUndefined();
    expect(egressBlockKey(null)).toBeUndefined();
    expect(egressBlockKey(123)).toBeUndefined();
  });
});

describe("OpenCode Bridge network switching and reset", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-10T10:00:00.000Z"));
    ip = "192.0.2.10";
    failBigPickle = false;
    polls = [];
    prompts = [];
    calls = [];
    forks = 0;
    restarts = 0;
    pending = new Map();
    writes = [];
    renamed = [];
    removed = [];
    sessionModels = new Map();

    vi.stubGlobal("fetch", async (url: string, options: RequestInit = {}) => {
      expect(options.signal).toBeInstanceOf(AbortSignal);
      const path = url.replace("http://localhost:9999", "");
      calls.push(path);
      if (url.startsWith("https:")) {
        expect(options.redirect).toBe("error");
        return url.includes("ipify") ? Response.json({ ip }) : new Response(`ip=${ip}\n`);
      }
      const expected = "Basic " + Buffer.from("opencode:fixture").toString("base64");
      if (new Headers(options.headers).get("authorization") !== expected) {
        return Response.json({ error: { message: "Unauthorized" } }, { status: 401 });
      }
      if (options.method === "POST") {
        const body = JSON.parse(String(options.body || "{}"));
        const modelMatch = /^\/api\/session\/([^/]+)\/model$/.exec(path);
        if (modelMatch) {
          sessionModels.set(decodeURIComponent(modelMatch[1]!), String(body?.model?.id ?? ""));
          return Response.json({ data: {} });
        }
        if (path.endsWith("/prompt")) {
          const sessionMatch = /^\/api\/session\/([^/]+)\/prompt$/.exec(path);
          const session = decodeURIComponent(sessionMatch?.[1] ?? "");
          const model = sessionModels.get(session);
          prompts.push(`${model ?? "?"}:${String(body?.text ?? "")}`);
          if (failBigPickle && (model === "big-pickle" || model === "opencode/big-pickle")) {
            return Response.json(
              {
                error: {
                  name: "FreeUsageLimitError",
                  type: "provider.free-limit",
                  message: "Free usage limit",
                  data: { retryAfterMs: 3_600_000 },
                },
              },
              { status: 429, headers: { "retry-after-ms": "3600000" } },
            );
          }
          return Response.json({ data: { id: "p" } });
        }
        if (path.endsWith("/fork")) {
          return Response.json({ data: { id: `fork${++forks}` } });
        }
        if (path.endsWith("/interrupt") || path.endsWith("/abort")) {
          return new Response(null, { status: 404 });
        }
        return Response.json({ data: {} });
      }
      if (path.includes("/session?") || path.endsWith("/form") || path.endsWith("/permission")) {
        return Response.json({ data: [] });
      }
      if (path.includes("seed/message")) return Response.json({ data: [{ id: "start" }] });
      if (path.includes("/message?")) {
        return Response.json({
          data: [
            ...(polls.shift() ?? [{ type: "assistant", content: "ok", finish: "stop" }]),
            { id: "p" },
          ],
        });
      }
      if (path.endsWith("/api/info")) return Response.json({ data: {} });
      if (path.startsWith("/api/session/")) {
        return Response.json({
          data: { model: { id: "opencode/big-pickle" }, outcome: "succeeded" },
        });
      }
      if (path === "/api/session") return Response.json({ data: { id: "fresh" } });
      return Response.json({ data: {} });
    });

    await freshBridge();
  });

  async function freshBridge(token = bridgeToken) {
    vi.resetModules();
    vi.stubEnv("OPENCODE_BRIDGE_TOKEN", token);
    vi.stubEnv("OPENCODE_CWD", "/workspace");
    vi.stubEnv("OPENCODE_ALLOWED_CWDS", "");
    vi.stubEnv("OPENCODE_BRIDGE_CHECK_EGRESS", "1");
    vi.stubEnv("OPENCODE_BRIDGE_MODELS", "opencode/big-pickle,opencode/deepseek-v4.1-flash-free");
    await import(BRIDGE_PATH);
  }

  async function call(opts: {
    method?: string;
    url?: string;
    headers?: Record<string, string>;
    body?: unknown;
  }) {
    const req = Object.assign(new EventEmitter(), {
      method: opts.method ?? "GET",
      url: opts.url ?? "/",
      headers: opts.headers ?? {},
      setEncoding() {},
      async *[Symbol.asyncIterator]() {
        if (opts.body !== undefined) yield JSON.stringify(opts.body);
      },
    });
    const res = Object.assign(new EventEmitter(), {
      headersSent: false,
      writableEnded: false,
      status: 0,
      headers: {} as Record<string, string>,
      chunks: [] as string[],
      setHeader(key: string, value: string) {
        this.headers[key] = value;
      },
      writeHead(status: number, responseHeaders: Record<string, string>) {
        this.headersSent = true;
        this.status = status;
        Object.assign(this.headers, responseHeaders);
        return this;
      },
      write(data: string) {
        this.chunks.push(data);
      },
      end(data?: string) {
        this.writableEnded = true;
        if (data !== undefined) this.chunks.push(data);
      },
    });
    await handler(req, res);
    return res;
  }

  const bodyOf = (res: { chunks: string[] }) => JSON.parse(res.chunks[0]!);

  async function chat(model = "opencode/big-pickle") {
    return call({
      method: "POST",
      url: "/v1/chat/completions",
      body: { messages: [{ role: "user", content: "hello" }], stream: false, model },
    });
  }

  it.each([
    ["IPv4 to IPv4", "192.0.2.20"],
    ["IPv4 to IPv6", "2001:db8:abcd:12::9"],
  ])("clears cooldowns before readyModels across %s switch", async (_label, nextIp) => {
    const { egressBlockKey } = await import(BRIDGE_PATH);
    failBigPickle = true;
    const first = await chat();
    expect(first.status).toBe(200);
    expect(first.headers["x-agent-pungoe-model"]).toBe("opencode/deepseek-v4.1-flash-free");
    expect(first.headers["x-agent-pungoe-rotated-from"]).toBe("opencode/big-pickle");
    expect(first.headers["x-agent-pungoe-egress-gen"]).toBe("0");
    expect(bodyOf(await call({ url: "/health" })).cooldownCount).toBe(1);

    vi.setSystemTime(Date.now() + 11_000);
    const second = await chat();
    expect(second.status).toBe(200);
    expect(second.headers["x-agent-pungoe-model"]).toBe("opencode/deepseek-v4.1-flash-free");
    expect(second.headers["x-agent-pungoe-rotated-from"]).toBe("opencode/big-pickle");
    expect(second.headers["x-agent-pungoe-egress-gen"]).toBe("0");

    failBigPickle = false;
    ip = nextIp;
    vi.setSystemTime(Date.now() + 11_000);
    const third = await chat();
    expect(third.status).toBe(200);
    expect(third.headers["x-agent-pungoe-model"]).toBe("opencode/big-pickle");
    expect(third.headers["x-agent-pungoe-rotated-from"]).toBeUndefined();
    expect(third.headers["x-agent-pungoe-egress-gen"]).toBe("1");
    expect(restarts).toBe(1);

    const health = bodyOf(await call({ url: "/health" }));
    expect(health.egressGeneration).toBe(1);
    expect(health.egressHash).toBe(egressBlockKey(nextIp));
    expect(health.egressHash).toMatch(/^[0-9a-f]{16}$/);
    expect(health.egressHash).not.toContain(nextIp);
    expect(health.lastWorkingModel).toBe("opencode/big-pickle");
    expect(health.cooldownCount).toBe(0);

    const diagnostics = bodyOf(await call({ url: "/v1/diagnostics" }));
    expect(diagnostics.egressGeneration).toBe(1);
    expect(diagnostics.egressHash).toBe(egressBlockKey(nextIp));
  });

  it("POST /v1/health/reset enforces BRIDGE_TOKEN and clears cooldowns before readyModels", async () => {
    failBigPickle = true;
    const first = await chat();
    expect(first.status).toBe(200);
    expect(first.headers["x-agent-pungoe-model"]).toBe("opencode/deepseek-v4.1-flash-free");
    expect(bodyOf(await call({ url: "/health" })).cooldownCount).toBe(1);

    const missing = await call({ method: "POST", url: "/v1/health/reset", body: {} });
    expect(missing.status).toBe(403);
    expect(bodyOf(missing)).toEqual({ ok: false });

    const wrong = await call({
      method: "POST",
      url: "/v1/health/reset",
      headers: { "x-pungoe-bridge-token": "wrong" },
      body: {},
    });
    expect(wrong.status).toBe(403);
    expect(bodyOf(wrong)).toEqual({ ok: false });

    const reset = await call({
      method: "POST",
      url: "/v1/health/reset",
      headers: { "x-pungoe-bridge-token": bridgeToken },
      body: {},
    });
    expect(reset.status).toBe(200);
    expect(bodyOf(reset)).toEqual({
      ok: true,
      cleared: true,
      egressGeneration: 0,
      restarted: false,
    });

    const health = bodyOf(await call({ url: "/health" }));
    expect(health.cooldownCount).toBe(0);
    expect(health.nextResetMs).toBe(0);
    expect(health.lastWorkingModel).toBeNull();

    failBigPickle = false;
    vi.setSystemTime(Date.now() + 11_000);
    const next = await chat();
    expect(next.status).toBe(200);
    expect(next.headers["x-agent-pungoe-model"]).toBe("opencode/big-pickle");
    expect(next.headers["x-agent-pungoe-rotated-from"]).toBeUndefined();
    expect(next.headers["x-agent-pungoe-egress-gen"]).toBe("0");
  });

  it("allows reset without a token when BRIDGE_TOKEN is not configured", async () => {
    await freshBridge("");
    const reset = await call({ method: "POST", url: "/v1/health/reset", body: {} });
    expect(reset.status).toBe(200);
    expect(bodyOf(reset)).toMatchObject({ ok: true, cleared: true });
  });

  it("increments egress generation only when the normalized /64 block changes", async () => {
    const { checkNetworkChange } = await import(BRIDGE_PATH);
    ip = "2001:db8:abcd:12::1";
    const first = await checkNetworkChange(undefined, true);
    expect(first.changed).toBe(false);
    expect(first.hash).toMatch(/^[0-9a-f]{16}$/);
    ip = "2001:db8:abcd:12::2";
    const second = await checkNetworkChange(undefined, true);
    expect(second.changed).toBe(false);
    expect(second.hash).toBe(first.hash);
    expect(bodyOf(await call({ url: "/health" })).egressGeneration).toBe(0);
    ip = "2001:db8:abcd:13::2";
    const third = await checkNetworkChange(undefined, true);
    expect(third.changed).toBe(true);
    expect(bodyOf(await call({ url: "/health" })).egressGeneration).toBe(1);
  });
});
