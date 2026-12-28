import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Exercise the packaged HTTP handler with synthetic I/O only.
let handler: (req: EventEmitter, res: EventEmitter) => Promise<void>;
let ip: string;
let polls: unknown[][];
let prompts: string[];
let older: unknown[];
let calls: string[];
let forks: number;
let restarts: number;
let serviceGeneration: number;
let serviceReads: number;
let persisted: { version: number; sessions: Record<string, unknown> };
let promptReply: (() => Response) | undefined;
let probe: ((url: string) => Response) | undefined;
let tick: (() => void) | undefined;
const user = { role: "user", content: "first" };
const system = { role: "system", content: "instructions" };
const done = { type: "assistant", content: "ok", finish: "stop" };

vi.mock("node:http", () => ({
  createServer(fn: typeof handler) {
    handler = fn;
    return { listen: () => {} };
  },
}));
vi.mock("node:child_process", () => ({
  execFile(
    _bin: string,
    args: string[],
    options: { timeout: number },
    cb: (err: null, output: { stdout: string }) => void,
  ) {
    if (args.includes("restart")) {
      restarts++;
      expect(options.timeout).toBeLessThanOrEqual(20000);
    } else if (args.includes("models")) expect(options.timeout).toBe(8000);
    cb(null, { stdout: "opencode/new-free\nopencode/paid" });
  },
}));
vi.mock("node:fs/promises", () => ({
  async readFile(file: string) {
    if (file.endsWith("service.json")) {
      serviceReads++;
      return JSON.stringify({ url: "http://localhost:9999", password: `fixture-${serviceGeneration}` });
    }
    if (file.endsWith("seed-session.json")) return JSON.stringify({ info: { id: "seed" } });
    throw new Error("absent");
  },
  mkdir: async () => {},
  writeFile: async (_file: string, body: string) => {
    persisted = JSON.parse(body);
  },
}));
vi.mock("node:timers/promises", () => ({
  setTimeout: async (_ms: number, _value: unknown, { signal }: { signal: AbortSignal }) => {
    tick?.();
    signal.throwIfAborted();
  },
}));

beforeEach(async () => {
  vi.resetModules();
  ip = "192.0.2.1";
  forks = restarts = 0;
  serviceReads = serviceGeneration = 0;
  prompts = [];
  older = [];
  calls = [];
  polls = [];
  probe = promptReply = tick = undefined;
  vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
    expect(options.signal).toBeInstanceOf(AbortSignal);
    const path = url.replace("http://localhost:9999", "");
    calls.push(path);
    if (url.startsWith("https:")) {
      expect(options.redirect).toBe("error");
      return probe?.(url) ?? Response.json({ ip });
    }
    const expected = "Basic " + Buffer.from(`opencode:fixture-${serviceGeneration}`).toString("base64");
    if (new Headers(options.headers).get("authorization") !== expected) {
      return Response.json({ error: { message: "Unauthorized" } }, { status: 401 });
    }
    if (path.endsWith("/fork")) return Response.json({ data: { id: "fork" + ++forks } });
    if (path.includes("seed/message")) return Response.json({ data: [{ id: "start" }] });
    if (path.endsWith("/prompt")) {
      prompts.push(JSON.parse(String(options.body)).text);
      return promptReply?.() ?? Response.json({ data: { id: "p" } });
    }
    if (path.includes("/message?"))
      return Response.json({ data: [...(polls.shift() ?? [done]), { id: "p" }, ...older] });
    return Response.json({ data: { model: { id: "big-pickle" } } });
  });
  await import("../src/bundled/bootstrap/opencode-bridge.mjs");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function request(
  messages = [system, user], stream = false, abort = false, models = false,
  headers: Record<string, string> = {},
) {
  const req = Object.assign(new EventEmitter(), {
    method: models ? "GET" : "POST",
    url: models ? "/v1/models" : "/v1/chat/completions",
    headers,
    setEncoding() {},
    async *[Symbol.asyncIterator]() {
      yield JSON.stringify({ messages, stream, model: "opencode/big-pickle" });
    },
  });
  const res = Object.assign(new EventEmitter(), {
    headersSent: false,
    writableEnded: false,
    status: 0,
    headers: {} as Record<string, string>,
    chunks: [] as string[],
    setHeader() {},
    writeHead(status: number, headers: Record<string, string>) {
      this.headersSent = true;
      this.status = status;
      this.headers = headers;
    },
    write(data: string) {
      this.chunks.push(data);
    },
    end(data: string) {
      this.writableEnded = true;
      this.chunks.push(data);
    },
  });
  if (abort) tick = () => res.emit("close");
  await handler(req, res);
  return res;
}

it("streams growing text, tool summaries, idle tail, heartbeat and stop exactly once", async () => {
  vi.useFakeTimers();
  tick = () => vi.advanceTimersByTime(5000);
  const tool = { type: "tool", tool: "read" };
  const part = (text: string) => ({ type: "assistant", parts: [tool, { type: "text", text }] });
  polls = [[part("hel")], [part("hel")], [{ type: "idle" }, part("hello")]];
  const res = await request(undefined, true);
  expect(res.status).toBe(200);
  expect(res.chunks).toContain(": ping\n\n");
  const frames = res.chunks
    .filter((line) => line.startsWith("data: {"))
    .map((line) => JSON.parse(line.slice(6)).choices[0]);
  expect(frames.map((frame) => frame.delta)).toEqual([
    { role: "assistant" },
    { content: "\n[Tool: read]\nhel" },
    { content: "lo" },
    {},
  ]);
  expect(frames.at(-1).finish_reason).toBe("stop");
  expect(res.chunks.at(-1)).toBe("data: [DONE]\n\n");
});

it("persists v3 turns, sends only new inputs, and repeats changed system context", async () => {
  const history = [
    system,
    { role: "developer", content: "dev" },
    user,
    { role: "assistant", content: "ok" },
  ];
  await request(history);
  await request([...history, { role: "tool", content: "file" }]);
  await request([
    { ...system, content: "new" },
    ...history.slice(1),
    { role: "tool", content: "file" },
    { role: "user", content: "next" },
  ]);
  expect(prompts).toEqual([
    "system: instructions\n\ndeveloper: dev\n\nuser: first\n\nassistant: ok",
    "tool: file",
    "system: new\n\ndeveloper: dev\n\nuser: next",
  ]);
  expect(forks).toBe(1);
  expect(persisted.version).toBe(3);
  expect(Object.values(persisted.sessions)[0]).toMatchObject({
    id: "fork1",
    turns: 3,
    systemHash: expect.any(String),
    prefixHash: expect.stringMatching(/^[a-f0-9]{24}$/),
    completedPrefixHash: expect.stringMatching(/^[a-f0-9]{24}$/),
  });
});

it("separates identical greetings by client session header and resumes the matching history", async () => {
  const greeting = { role: "user", content: "hi" };
  const a = { "x-acode-session": "chat-a" };
  const b = { "x-opencode-session": "chat-b" };
  await request([greeting], false, false, false, a);
  await request([greeting], false, false, false, b);
  await request([
    greeting, { role: "assistant", content: "ok" }, { role: "user", content: "follow-up" },
  ], false, false, false, a);
  expect(forks).toBe(2);
  expect(prompts[2]).toBe("user: follow-up");
  expect(calls.filter((path) => path.endsWith("/prompt"))).toEqual([
    "/api/session/fork1/prompt", "/api/session/fork2/prompt", "/api/session/fork1/prompt",
  ]);
  expect(Object.keys(persisted.sessions)).toHaveLength(2);
});

it("forks when headerless chats with the same greeting have divergent histories", async () => {
  const greeting = { role: "user", content: "hi" };
  await request([greeting]);
  await request([greeting, { role: "assistant", content: "different answer" }, user]);
  expect(forks).toBe(2);
  expect(prompts[1]).toBe("user: hi\n\nassistant: different answer\n\nuser: first");
});

it("rereads service metadata and retries once after an external password rotation", async () => {
  await request();
  serviceGeneration++;
  const res = await request([user, { role: "user", content: "next" }]);
  expect(res.status).toBe(200);
  expect(calls.filter((path) => path === "/api/session/fork1")).toHaveLength(2);
  expect(serviceReads).toBe(2);
  expect(restarts).toBe(0);
  expect(forks).toBe(1);
});

it("returns a persistent service 401 after one retry", async () => {
  promptReply = () => Response.json({ error: { message: "Unauthorized" } }, { status: 401 });
  const res = await request();
  expect(res.status).toBe(401);
  expect(prompts).toHaveLength(2);
  expect(serviceReads).toBe(2);
  expect(restarts).toBe(0);
});

it("restarts once and re-forks with full history on egress change", async () => {
  await request();
  ip = "2001:db8::1";
  await request([system, user, { ...user, content: "again" }]);
  expect(restarts).toBe(1);
  expect(forks).toBe(2);
  expect(prompts[1]).toContain("system: instructions\n\nuser: first\n\nuser: again");
});

it("accepts the fast trace probe when ipify is invalid", async () => {
  probe = (url) =>
    url.includes("ipify")
      ? Response.json({ ip: "not-an-ip" })
      : new Response("fl=ok\nip=192.0.2.1\n");
  expect((await request()).status).toBe(200);
  expect(calls.slice(0, 2)).toEqual([
    "https://api64.ipify.org?format=json",
    "https://1.1.1.1/cdn-cgi/trace",
  ]);
});

it("rejects captive portal HTML and malformed IPs before SSE or restart", async () => {
  probe = (url) =>
    url.includes("ipify")
      ? Response.json({ ip: "999.1.2.3" })
      : new Response("<html>\nip=192.0.2.1\n</html>");
  const res = await request(undefined, true);
  expect(res.status).toBe(503);
  expect(JSON.parse(res.chunks[0]!).error.type).toBe("network");
  expect(calls).toHaveLength(2);
  expect(restarts).toBe(0);
});

it("bounds fetch failures to one restart and one new fork", async () => {
  promptReply = () => {
    throw new DOMException("timed out", "TimeoutError");
  };
  expect((await request()).status).toBe(504);
  expect(restarts).toBe(1);
  expect(forks).toBe(2);
});

it("aborts the active session once and never writes after disconnect", async () => {
  const res = await request(undefined, true, true);
  expect(calls.filter((p) => p.endsWith("/abort"))).toEqual(["/api/session/fork1/abort"]);
  expect(calls.some((p) => p.includes("fork1/message"))).toBe(false);
  expect(res.writableEnded).toBe(false);
  expect(res.chunks).toHaveLength(1);
  expect(restarts).toBe(0);
  expect(forks).toBe(1);
});

it.each([
  [{ "retry-after-ms": "1201" }, {}, 1201],
  [{ "retry-after": "2" }, {}, 2000],
  [{ "retry-after": "Thu, 01 Jan 1970 00:00:03 GMT" }, {}, 3000],
  [{}, { retryAfterMs: 1450 }, 1450],
  [{}, { error: { retryAfterMs: 70 } }, 70],
  [{}, { retryAfter: 4 }, 4000],
  [{}, { retry_after: 3 }, 3000],
  [{}, { error: { name: "FreeUsageLimitError", data: { retryAfterMs: 1501 } } }, 1501],
] as const)("returns 429 retry hints from %j %j", async (headers, body, ms) => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  promptReply = () => Response.json(body, { status: 429, headers });
  const res = await request(undefined, true);
  expect(res.status).toBe(429);
  expect(res.headers["retry-after-ms"]).toBe(String(ms));
  expect(res.headers["retry-after"]).toBe(String(Math.ceil(ms / 1000)));
  expect(JSON.parse(res.chunks[0]!).error.retryAfterMs).toBe(ms);
  expect(restarts).toBe(0);
});

it.each([true, false])("surfaces assistant free quota without retry, stream=%s", async (stream) => {
  polls = [[{ type: "assistant", error: { name: "FreeUsageLimitError", data: { retryAfterMs: 4100 } } }]];
  const res = await request(undefined, stream);
  expect(res.status).toBe(stream ? 200 : 429);
  expect(res.chunks.at(-1)).toContain('"retryAfterMs":4100');
  expect(res.chunks.at(-1)).toContain("provider.free-limit");
  if (stream) expect(res.chunks.at(-1)).toContain("[DONE]");
  else expect(res.headers).toMatchObject({ "retry-after-ms": "4100", "retry-after": "5" });
  expect(restarts).toBe(0);
});

it.each([{ retryAfter: 1.25 }, { retry_after: 1.25 }])("reads assistant retry seconds from %j", async (data) => {
  polls = [[{ type: "assistant", error: { name: "FreeUsageLimitError", data } }]];
  const res = await request();
  expect(res.status).toBe(429);
  expect(res.headers).toMatchObject({ "retry-after-ms": "1250", "retry-after": "2" });
});

it.each([
  [{ data: { message: "nested" }, message: "outer" }, "nested"],
  [{ message: "outer" }, "outer"],
  [{ message: { code: "invalid" } }, '{"message":{"code":"invalid"}}'],
  [{ detail: "x".repeat(1500) }, `{"detail":"${"x".repeat(1189)}`],
])("formats non-quota assistant errors safely", async (error, expected) => {
  polls = [[{ type: "assistant", error }]];
  const res = await request();
  expect(JSON.parse(res.chunks[0]!).error.message).toBe(expected);
});

it("waits for fresh free models on picker refresh", async () => {
  const res = await request([], false, false, true);
  expect(JSON.parse(res.chunks[0]!).data.map((m: { id: string }) => m.id)).toEqual([
    "opencode/new-free",
  ]);
});

it("ignores older completed turns while waiting for a new assistant", async () => {
  await request();
  older = [
    { ...done, content: "old answer" },
    { type: "user", content: "first" },
  ];
  polls = [[], [{ ...done, content: "fresh answer" }]];
  const res = await request([user, { ...user, content: "second" }]);
  expect(JSON.parse(res.chunks[0]!).choices[0].message.content).toBe("fresh answer");
});

it("recovers a transient first request without a known previous egress", async () => {
  promptReply = () => {
    promptReply = undefined;
    throw new TypeError("fetch failed");
  };
  const res = await request();
  expect(res.status).toBe(200);
  expect(restarts).toBe(1);
  expect(forks).toBe(2);
  expect(prompts[1]).toBe(prompts[0]);
});

it("returns offline immediately when both probes fail", async () => {
  probe = () => {
    throw new TypeError("fetch failed");
  };
  const res = await request();
  expect(res.status).toBe(503);
  expect(calls.length).toBe(2);
  expect(restarts).toBe(0);
});
