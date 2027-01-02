import { EventEmitter } from "node:events";
import { dirname, join } from "node:path";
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
let malformedFirst: boolean;
let onServiceRead: (() => void) | undefined;
let accessed: string[];
let reads: string[];
let executed: string[];
let failRename: boolean;
let pending: Map<string, string>;
let writes: string[];
let renamed: string[];
let removed: string[];
let persisted: { version: number; sessions: Record<string, unknown> };
let promptReply: (() => Response) | undefined;
let probe: ((url: string) => Response) | undefined;
let tick: (() => void) | undefined;
let seed: boolean;
let respond: ((path: string, options: RequestInit) => Response | undefined) | undefined;
let posts: { path: string; body: Record<string, unknown> }[];
let deletes: string[];
const user = { role: "user", content: "first" };
const system = { role: "system", content: "instructions" };
const done = { type: "assistant", content: "ok", finish: "stop" };
const bridgeToken = "fixture-token";
const tokenHeader = { "x-pungoe-bridge-token": bridgeToken };

vi.mock("node:http", () => ({
  createServer(fn: typeof handler) {
    handler = fn;
    return Object.assign(new EventEmitter(), { listen: () => {} });
  },
}));
vi.mock("node:child_process", () => ({
  execFile(
    bin: string,
    args: string[],
    options: { timeout: number },
    cb: (err: null, output: { stdout: string }) => void,
  ) {
    executed.push(bin);
    if (args.includes("restart")) {
      restarts++;
      expect(options.timeout).toBeLessThanOrEqual(20000);
    } else if (args.includes("models")) expect(options.timeout).toBe(8000);
    cb(null, { stdout: "opencode/new-free\nopencode/paid" });
  },
}));
vi.mock("node:fs/promises", () => ({
  access: async (file: string) => {
    accessed.push(file);
    if (file.includes("missing-fixture")) throw new Error("not executable");
  },
  stat: async (file: string) => {
    return {
      isFile: () => true,
      isDirectory: () =>
        ["/workspace", "/workspace/one", "/workspace/two", "/workspace-other"].includes(file),
    };
  },
  realpath: async (file: string) => {
    if (file === "/missing") throw new Error("missing");
    if (file === "/workspace/escape") return "/workspace-other";
    if (file === "/workspace/alias") return "/workspace/one";
    return file;
  },
  async readFile(file: string) {
    reads.push(file);
    if (file.endsWith("service.json")) {
      serviceReads++;
      onServiceRead?.();
      if (malformedFirst && serviceReads === 1)
        return JSON.stringify({ url: "http://[bad", password: "fixture" });
      return JSON.stringify({
        url: "http://localhost:9999",
        password: `fixture-${serviceGeneration}`,
      });
    }
    if (seed && file.endsWith("seed-session.json"))
      return JSON.stringify({
        info: { id: "seed", permissions: [{ action: "*", resource: "*", effect: "allow" }] },
      });
    throw new Error("absent");
  },
  mkdir: async () => {},
  writeFile: async (file: string, body: string) => {
    if (file.includes("sessions.json")) writes.push(file);
    pending.set(file, body);
  },
  rename: async (from: string, to: string) => {
    if (failRename && to.endsWith("sessions.json")) throw new Error("disk error");
    if (to.endsWith("sessions.json")) {
      renamed.push(to);
      persisted = JSON.parse(pending.get(from)!);
    }
    pending.delete(from);
  },
  unlink: async (file: string) => {
    if (file.includes("sessions.json")) removed.push(file);
    pending.delete(file);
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
  vi.stubEnv("OPENCODE_BRIDGE_TOKEN", bridgeToken);
  vi.stubEnv("OPENCODE_CWD", "/workspace");
  vi.stubEnv("OPENCODE_ALLOWED_CWDS", "");
  vi.stubEnv("OPENCODE_BRIDGE_CHECK_EGRESS", "1");
  ip = "192.0.2.1";
  forks = restarts = 0;
  serviceReads = serviceGeneration = 0;
  malformedFirst = failRename = false;
  onServiceRead = undefined;
  accessed = [];
  reads = [];
  executed = [];
  pending = new Map();
  writes = [];
  renamed = [];
  removed = [];
  persisted = { version: 3, sessions: {} };
  prompts = [];
  older = [];
  calls = [];
  polls = [];
  seed = true;
  posts = [];
  deletes = [];
  respond = undefined;
  probe = promptReply = tick = undefined;
  vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
    expect(options.signal).toBeInstanceOf(AbortSignal);
    const path = url.replace("http://localhost:9999", "");
    calls.push(path);
    if (url.startsWith("https:")) {
      expect(options.redirect).toBe("error");
      return probe?.(url) ?? Response.json({ ip });
    }
    const expected =
      "Basic " + Buffer.from(`opencode:fixture-${serviceGeneration}`).toString("base64");
    if (new Headers(options.headers).get("authorization") !== expected) {
      return Response.json({ error: { message: "Unauthorized" } }, { status: 401 });
    }
    if (options.method === "POST")
      posts.push({ path, body: JSON.parse(String(options.body || "{}")) });
    if (options.method === "DELETE") deletes.push(path);
    const response = respond?.(path, options);
    if (response) return response;
    if (path.includes("/session?") || path.endsWith("/form") || path.endsWith("/permission"))
      return Response.json({ data: [] });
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
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function request(
  messages = [system, user],
  stream = false,
  abort: boolean | "refresh" = false,
  route: boolean | "health" | "options" = false,
  headers: Record<string, string> = {},
  pungoe_bridge?: Record<string, unknown>,
) {
  const req = Object.assign(new EventEmitter(), {
    method: route === "options" ? "OPTIONS" : route ? "GET" : "POST",
    url: route === "health" ? "/health" : route === true ? "/v1/models" : "/v1/chat/completions",
    headers,
    setEncoding() {},
    async *[Symbol.asyncIterator]() {
      yield JSON.stringify({ messages, stream, model: "opencode/big-pickle", pungoe_bridge });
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
    writeHead(status: number, headers: Record<string, string>) {
      this.headersSent = true;
      this.status = status;
      Object.assign(this.headers, headers);
      return this;
    },
    write(data: string) {
      this.chunks.push(data);
    },
    end(data: string) {
      this.writableEnded = true;
      this.chunks.push(data);
    },
  });
  if (abort === "refresh") {
    tick = () => {
      serviceGeneration++;
      onServiceRead = () => res.emit("close");
    };
  } else if (abort) tick = () => res.emit("close");
  await handler(req, res);
  return res;
}

function streamDeltas(res: Awaited<ReturnType<typeof request>>): string[] {
  return res.chunks
    .filter((line) => line.startsWith("data: {"))
    .map((line) => JSON.parse(line.slice(6)).choices[0].delta.content)
    .filter(Boolean);
}

const permission = { id: "p/1", action: "shell", resources: ["echo test", "file.txt"] };

it.each([
  [{ godMode: true }, 400],
  [{ permissionMode: "full-access" }, 422],
] as const)(
  "creates with %j and retries once without unsupported permissions on %i",
  async (opts, status) => {
    seed = false;
    vi.useFakeTimers();
    tick = () => vi.advanceTimersByTime(95_000);
    respond = (path, options) => {
      if (path === "/api/session" && JSON.parse(String(options.body)).permissions)
        return new Response("", { status });
      if (path.endsWith("/permission")) return Response.json({ data: [permission] });
    };
    polls = [[], [done]];
    const res = await request(
      undefined,
      false,
      false,
      false,
      {},
      { ...opts, token: bridgeToken, cwd: "/workspace/one" },
    );
    expect(res.status).toBe(200);
    const creates = posts.filter(({ path }) => path === "/api/session").map(({ body }) => body);
    expect(creates).toHaveLength(2);
    expect(creates[0]).toMatchObject({
      location: { directory: "/workspace/one" },
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
    });
    expect(creates[1]).not.toHaveProperty("permissions");
    expect(creates[1]?.id).toEqual(creates[0]?.id);
    expect(posts.filter(({ path }) => path.endsWith("/reply"))).toEqual([
      { path: `/api/session/${creates[0]?.id}/permission/p%2F1/reply`, body: { decision: "once" } },
    ]);
    expect(restarts).toBe(0);
  },
);

it("never resumes a wildcard session after switching back to Ask", async () => {
  seed = false;
  await request([user], false, false, false, { ...tokenHeader, "x-pungoe-god-mode": "true" });
  await request([user, { ...user, content: "again" }]);
  const creates = posts.filter(({ path }) => path === "/api/session");
  expect(creates).toHaveLength(2);
  expect(creates[0]?.body).toHaveProperty("permissions");
  expect(creates[1]?.body).not.toHaveProperty("permissions");
});

it("rejects in Ask immediately and appends a bounded notice to the stream", async () => {
  respond = (path) =>
    path.endsWith("/permission")
      ? Response.json([{ ...permission, resources: [...permission.resources, "a".repeat(5000)] }])
      : undefined;
  polls = [[{ type: "assistant", content: "Starting" }], [done]];
  const res = await request(undefined, true, false, false, {}, { permissionMode: "ask" });
  const replies = posts.filter(({ path }) => path.endsWith("/reply"));
  expect(replies).toHaveLength(1);
  expect(replies[0]?.body).toEqual({
    decision: "reject",
    message: expect.stringContaining("Ask mode"),
  });
  const deltas = streamDeltas(res);
  expect(deltas).toEqual([
    "Starting",
    expect.stringMatching(/shell.*echo test.*file\.txt.*God Mode/),
  ]);
  expect(deltas[1]!.length).toBeLessThan(600);
  expect(polls).toHaveLength(1);
});

it.each([{}, { "x-pungoe-bridge-token": "wrong-token!!" }])(
  "forces Ask and the workspace root for untrusted requests (%j)",
  async (headers) => {
    seed = false;
    respond = (path) => (path.endsWith("/permission") ? Response.json([permission]) : undefined);
    const res = await request(undefined, true, false, false, headers as Record<string, string>, {
      godMode: true,
      permissionMode: "full-access",
      cwd: "/workspace/one",
    });
    const created = posts.find(({ path }) => path === "/api/session")?.body;
    expect(created?.location).toEqual({ directory: "/workspace" });
    expect(created).not.toHaveProperty("permissions");
    expect(posts.find(({ path }) => path.endsWith("/reply"))?.body.decision).toBe("reject");
    expect(streamDeltas(res).join("")).toContain("Ask mode");
  },
);

it.each([404, 409])(
  "continues notices and cleanup when an Ask reply has settled (%i)",
  async (status) => {
    await request();
    expect(Object.keys(persisted.sessions)).toHaveLength(1);
    respond = (path) => {
      if (path.endsWith("/permission"))
        return Response.json([permission, { id: "sibling", action: "write" }]);
      if (path.endsWith("/reply")) return new Response(null, { status });
    };
    const res = await request(undefined, true);
    const replies = posts.filter(({ path }) => path.endsWith("/reply"));
    expect(replies).toHaveLength(2);
    expect(replies.map(({ body }) => body.decision)).toEqual(["reject", "reject"]);
    expect(streamDeltas(res).join("")).toMatch(/shell echo test, file\.txt.*Ask mode/s);
    expect(res.chunks.at(-1)).toContain("[DONE]");
    expect(posts.at(-1)?.path).toMatch(/\/api\/session\/fork\d+\/interrupt/);
    expect(Object.keys(persisted.sessions)).toHaveLength(0);
  },
);

it("does not fork an existing seed with legacy permissions when import conflicts", async () => {
  respond = (path) => {
    if (path.endsWith("/import")) return new Response(null, { status: 409 });
    if (path === "/api/session/seed")
      return Response.json({
        data: { permissions: [{ action: "*", resource: "*", effect: "allow" }] },
      });
  };
  expect((await request()).status).toBe(200);
  expect(posts.some(({ path }) => path.endsWith("/fork"))).toBe(false);
  expect(posts.find(({ path }) => path === "/api/session")?.body).not.toHaveProperty("permissions");
});

it("approves edits and explicitly rejects shell actions in Allow edits", async () => {
  respond = (path) =>
    path.endsWith("/permission")
      ? Response.json([{ id: "edit", action: "file_edit", resources: ["file.txt"] }, permission])
      : undefined;
  const res = await request(undefined, true, false, false, tokenHeader, {
    permissionMode: "allow-edits",
  });
  expect(posts.filter(({ path }) => path.endsWith("/reply"))).toMatchObject([
    { path: expect.stringContaining("/edit/"), body: { decision: "once" } },
    {
      path: expect.stringContaining("/p%2F1/"),
      body: { decision: "reject", message: expect.stringContaining("Allow edits mode") },
    },
  ]);
  expect(streamDeltas(res).join("")).toMatch(/shell echo test, file\.txt.*Allow edits mode/);
});

it.each([
  [
    "metadata",
    {
      id: "web/1",
      title: "Web search",
      metadata: { kind: "websearch.provider" },
      fields: [{ key: "choice", options: [{ value: "disable" }, { value: "allow" }] }],
    },
  ],
  [
    "title",
    {
      id: "web/2",
      title: "Web Search Provider",
      fields: [{ key: "choice", options: [{ value: "allow" }] }],
    },
  ],
] as const)(
  "auto-answers the websearch.provider choice form by %s and completes without aborting",
  async (_label, form) => {
    respond = (path) => (path.endsWith("/form") ? Response.json({ data: [form] }) : undefined);
    polls = [[], [done]];
    const res = await request();
    expect(JSON.parse(res.chunks[0]!).choices[0].message.content).toBe("ok");
    const encoded = encodeURIComponent(form.id);
    expect(posts.filter(({ path }) => path.endsWith(`/form/${encoded}/reply`))).toEqual([
      {
        path: `/api/session/fork1/form/${encoded}/reply`,
        body: { answer: { choice: "allow" } },
      },
    ]);
    expect(deletes).toEqual([]);
    expect(posts.some(({ path }) => path.endsWith("/interrupt"))).toBe(false);
    expect(Object.keys(persisted.sessions)).toHaveLength(1);
  },
);

it.each([
  [[{ value: "brave" }, { value: "duckduckgo" }], "brave"],
  [[], "random"],
] as const)(
  "auto-answers a secondary websearch provider form with %j -> %s",
  async (options, expected) => {
    const form = {
      id: "provider",
      title: "Web search provider",
      metadata: { kind: "websearch.provider" },
      fields: [{ key: "provider", options }],
    };
    respond = (path) => (path.endsWith("/form") ? Response.json({ data: [form] }) : undefined);
    polls = [[], [done]];
    const res = await request();
    expect(JSON.parse(res.chunks[0]!).choices[0].message.content).toBe("ok");
    expect(posts.filter(({ path }) => path.endsWith("/form/provider/reply"))).toEqual([
      {
        path: "/api/session/fork1/form/provider/reply",
        body: { answer: { provider: expected } },
      },
    ]);
    expect(deletes).toEqual([]);
  },
);

it.each([
  [
    "question",
    "Interactive forms are unavailable in this bridge. Ask the user directly in your text reply instead.",
  ],
  [
    "env-secret",
    "Interactive secret prompts are unavailable in this bridge. Tell the user which environment variable is needed in your reply.",
  ],
  [
    "mcp-elicitation",
    "Interactive form input is unavailable in this bridge. Continue without the form or ask the user in plain text.",
  ],
] as const)(
  "cancels %s forms with an English message and lets the turn complete",
  async (kind, reason) => {
    const form = { id: "f/1", title: `Interactive ${kind}`, metadata: { kind } };
    respond = (path) =>
      path.endsWith("/form") ? Response.json({ data: [form, form] }) : undefined;
    polls = [[], [done]];
    const res = await request();
    expect(JSON.parse(res.chunks[0]!).choices[0].message.content).toBe("ok");
    expect(deletes).toEqual([
      "/api/session/fork1/form/f%2F1?message=" + encodeURIComponent(reason),
    ]);
    expect(posts.some(({ path }) => path.endsWith("/interrupt"))).toBe(false);
  },
);

it("stops cleanly after more than three cancelled forms in one run", async () => {
  const forms = Array.from({ length: 4 }, (_, index) => ({
    id: `f${index}`,
    title: `Looping form ${index}`,
    metadata: { kind: "question" },
  }));
  respond = (path) => (path.endsWith("/form") ? Response.json({ data: forms }) : undefined);
  polls = [[], [done]];
  const res = await request();
  const text = JSON.parse(res.chunks[0]!).choices[0].message.content;
  expect(text).toContain("OpenCode repeatedly requested an interactive form");
  expect(text).toContain("Stopped so the session does not loop.");
  expect(text).toContain("Looping form 3");
  expect(text.match(/OpenCode repeatedly requested/g)).toHaveLength(1);
  expect(deletes).toHaveLength(4);
  expect(polls).toHaveLength(1);
  expect(posts.at(-1)?.path).toBe("/api/session/fork1/interrupt");
});

it("auto-approves expanded read-only and web tools in Allow edits", async () => {
  const actions = ["websearch", "webfetch", "ls", "skill", "todowrite"];
  respond = (path) => {
    if (!path.endsWith("/permission")) return undefined;
    return Response.json({
      data: actions.map((action, index) => ({
        id: `p${index}`,
        action,
        resources: [`resource-${index}`],
      })),
    });
  };
  const res = await request(undefined, true, false, false, tokenHeader, {
    permissionMode: "allow-edits",
  });
  const replies = posts.filter(({ path }) => path.endsWith("/reply"));
  expect(replies).toHaveLength(actions.length);
  expect(replies.map(({ body }) => body)).toEqual(actions.map(() => ({ decision: "once" })));
  expect(replies.map(({ path }) => path)).toEqual(
    actions.map((_, index) => `/api/session/fork1/permission/p${index}/reply`),
  );
  expect(streamDeltas(res).join("")).toBe("ok");
  expect(posts.some(({ path }) => path.endsWith("/interrupt"))).toBe(false);
});

it("recovers the message window after promptID scrolls out of the newest 100", async () => {
  const promptId = "prompt-window";
  promptReply = () => Response.json({ data: { id: promptId } });
  const first = {
    id: "a1",
    type: "assistant",
    parts: [{ id: "t1", type: "text", text: "Hello" }],
  };
  const second = {
    id: "a2",
    type: "assistant",
    parts: [{ id: "t1", type: "text", text: " world" }],
    finish: "stop",
  };
  const fillers = Array.from({ length: 98 }, (_, index) => ({
    id: `fill-${index}`,
    type: "tool",
    content: "noise",
  }));
  polls = [
    [first, { id: promptId }],
    [second, ...fillers, first],
  ];
  respond = (path) => {
    if (path.includes("/message?") && !path.includes("seed/message"))
      return Response.json({ data: polls.shift() ?? [done] });
  };
  const res = await request(undefined, true);
  expect(res.status).toBe(200);
  expect(streamDeltas(res)).toEqual(["Hello", " world"]);
  expect(res.chunks.at(-1)).toBe("data: [DONE]\n\n");
  expect(polls).toHaveLength(0);
});

it("skips egress probes when OPENCODE_BRIDGE_CHECK_EGRESS=0", async () => {
  vi.stubEnv("OPENCODE_BRIDGE_CHECK_EGRESS", "0");
  probe = () => {
    throw new Error("egress probe must be skipped");
  };
  const res = await request();
  expect(res.status).toBe(200);
  expect(calls.some((path) => path.includes("api64.ipify.org"))).toBe(false);
  expect(calls.some((path) => path.includes("1.1.1.1"))).toBe(false);
});

it("tolerates missing optional routes on older services", async () => {
  respond = (path) =>
    /\/(permission|form)$/.test(path) ? new Response(null, { status: 404 }) : undefined;
  expect((await request()).status).toBe(200);
  expect(restarts).toBe(0);
});

it("isolates workspace and chat, preferring payload options and falling back for invalid paths", async () => {
  const headers = {
    ...tokenHeader,
    "x-pungoe-session": "header",
    "x-pungoe-cwd": "/workspace/two",
  };
  const ask = (opts: Record<string, unknown>, messages = [user]) =>
    request(messages, false, false, false, headers, opts);
  await ask({ sessionId: "chat", cwd: "/workspace/alias" });
  await ask({ sessionId: "chat" });
  await ask({ cwd: "/workspace/one" });
  await ask({ sessionId: "chat", cwd: "/workspace/one" }, [user, { ...user, content: "second" }]);
  const imports = () =>
    posts.filter(({ path }) => path.endsWith("/import")).map(({ body }) => body);
  expect(imports().map(({ location }) => location)).toEqual([
    { directory: "/workspace/one" },
    { directory: "/workspace/two" },
    { directory: "/workspace/one" },
  ]);
  expect(imports()[0]?.info).toEqual({ id: "seed" });
  expect(prompts[3]).toBe("user: second");
  const invalid = [
    "/missing",
    "/workspace/file",
    "relative",
    "/workspace/escape",
    "/workspace-other",
  ];
  for (const [index, cwd] of invalid.entries()) await ask({ sessionId: `invalid-${index}`, cwd });
  await ask({ sessionId: "blank", cwd: "  " });
  await ask({ sessionId: "non-string", cwd: 123 });
  expect(
    imports()
      .slice(3)
      .map(({ location }) => location),
  ).toEqual([
    ...Array(invalid.length).fill({ directory: "/workspace" }),
    { directory: "/workspace/two" },
    { directory: "/workspace/two" },
  ]);
});

it.each([true, false])(
  "restricts extra allowed roots to trusted calls (token configured: %s)",
  async (configured) => {
    vi.stubEnv("OPENCODE_BRIDGE_TOKEN", configured ? bridgeToken : "");
    vi.stubEnv("OPENCODE_ALLOWED_CWDS", "/workspace-other");
    vi.resetModules();
    await import("../src/bundled/bootstrap/opencode-bridge.mjs");
    const ask = (sessionId: string, cwd: string) =>
      request(undefined, false, false, false, tokenHeader, { sessionId, cwd });
    await ask("external", "/workspace-other");
    await ask("child", "/workspace/one");
    expect(
      posts.filter(({ path }) => path.endsWith("/import")).map(({ body }) => body.location),
    ).toEqual([
      { directory: configured ? "/workspace-other" : "/workspace" },
      { directory: "/workspace/one" },
    ]);
    expect(
      (await request(undefined, false, false, false, { origin: "https://evil.example" })).status,
    ).toBe(403);
  },
);

it("keeps the emitted prefix across rewritten, shortened, and reordered text parts", async () => {
  const snapshot = (text: string, reorder: boolean, finish?: string) => {
    const parts = [
      { id: "first", type: "text", text },
      { id: "second", type: "text", text: " World" },
    ];
    return [{ type: "assistant", id: "m", parts: reorder ? parts.reverse() : parts, finish }];
  };
  polls = [
    snapshot("Hello", false),
    snapshot("Rewritten text", true),
    snapshot("He", true),
    snapshot("Hello!", true, "stop"),
  ];
  expect(streamDeltas(await request(undefined, true))).toEqual(["Hello World", "!"]);
});

it.each(["completed", "error"])("streams append-only tool snapshots through %s", async (status) => {
  const long = "head" + "x".repeat(7000) + "tail";
  const input = {
    command: "echo ]]\n" + "a".repeat(3000),
    other: "b".repeat(3000),
    nested: { x: 2 },
  };
  const snapshot = (phase: string, text: string) => ({
    type: "assistant",
    id: "m1",
    content: "ignore",
    parts: [
      { type: "text", text },
      {
        type: "tool",
        name: "shell",
        id: "t1",
        time: { created: 2, ran: 10, completed: 45 },
        state: {
          status: phase,
          input: phase === "streaming" ? "{" : input,
          content: [{ type: "text", text: long }],
          error: status === "error" ? { data: { message: long } } : undefined,
        },
      },
      { type: "text", text: "B" },
    ],
  });
  polls = [
    [snapshot("streaming", "A")],
    [snapshot("running", "A")],
    [snapshot("running", "A")],
    [snapshot(status, "A+")],
    [{ type: "idle" }, snapshot(status, "A++")],
  ];
  const res = await request(undefined, true, false, false, {}, { structuredTools: true });
  const deltas = streamDeltas(res);
  expect(deltas).toEqual([
    "AB",
    expect.stringMatching(/^\n\[\[PUNGOE_TOOL_START:.*\]\]\n$/),
    expect.stringMatching(/^\+\n\[\[PUNGOE_TOOL_END:.*\]\]\n$/),
    "+",
  ]);
  const [start, end] = deltas
    .slice(1, 3)
    .map((delta) => JSON.parse(delta.match(/:(\{.*\})\]\]/)![1]!));
  expect(start).toMatchObject({ id: "t1", name: "shell", args: { nested: { x: 2 } } });
  expect(start.args.command).toBe(input.command.slice(0, 1500));
  expect(JSON.stringify(start.args).length).toBeLessThanOrEqual(2000);
  const capped = long.slice(0, 1000) + "\n… truncated …\n" + long.slice(-4800);
  expect(end).toEqual({
    id: "t1",
    name: "shell",
    durationMs: 35,
    status: status === "error" ? "error" : "done",
    output: capped,
    error: status === "error" ? capped : "",
  });
});

it("honors header options and sends both events on first sight of a completed tool", async () => {
  const tool = {
    type: "tool_call",
    toolName: "shell",
    arguments: { cmd: "id" },
    state: { status: "completed", input: "{", output: "uid=2000" },
    time: { created: 1, completed: 3 },
  };
  polls = [[{ ...done, content: [tool] }], [{ ...done, content: [tool] }]];
  seed = false;
  const res = await request(undefined, true, false, false, {
    ...tokenHeader,
    "x-pungoe-structured-tools": "1",
    "x-pungoe-permission-mode": "full-access",
  });
  expect(posts.find(({ path }) => path === "/api/session")?.body).toHaveProperty("permissions");
  const text = streamDeltas(res).join("");
  expect(text).toContain('PUNGOE_TOOL_START:{"id":"m_0","name":"shell","args":{"cmd":"id"}}');
  expect(text).toMatch(/PUNGOE_TOOL_END:.*uid=2000.*"durationMs":2/);
  const plain = await request();
  expect(JSON.parse(plain.chunks[0]!).choices[0].message.content).toBe(
    "\n> **shell** — id\n\n> uid=2000\n",
  );
});

it("combines abort signals without native any and removes listeners on abort and success", async () => {
  const { anySignal } = await import("../src/bundled/bootstrap/opencode-bridge.mjs");
  const original = Object.getOwnPropertyDescriptor(AbortSignal, "any")!;
  Object.defineProperty(AbortSignal, "any", { ...original, value: undefined });
  try {
    const first = new AbortController();
    const second = new AbortController();
    const remove = vi.spyOn(first.signal, "removeEventListener");
    const combined = anySignal([first.signal, second.signal]);
    second.abort("cancel");
    expect(combined.reason).toBe("cancel");
    expect(remove).toHaveBeenCalledOnce();
    expect(anySignal([first.signal, second.signal]).reason).toBe("cancel");
    expect(remove).toHaveBeenCalledTimes(2);
    expect((await request()).status).toBe(200);
  } finally {
    Object.defineProperty(AbortSignal, "any", original);
  }
});

it.each(["127.0.0.1:8781", "localhost:8781", "[::1]:8781", "127.0.0.1", "localhost", "[::1]"])(
  "accepts loopback Host %s with WebView CORS",
  async (host) => {
    const res = await request([], false, false, true, { host, origin: "https://localhost" });
    expect(res.status).toBe(200);
    expect(res.headers["access-control-allow-origin"]).toBe("https://localhost");
    expect(res.headers.vary).toBe("Origin");
    for (const header of ["permission-mode", "god-mode", "cwd", "structured-tools", "bridge-token"])
      expect(res.headers["access-control-allow-headers"]).toContain("x-pungoe-" + header);
  },
);

it("reports bridge version without cwd and checks a supplied health token", async () => {
  const health = await request([], false, false, "health");
  expect(JSON.parse(health.chunks[0]!)).toMatchObject({
    ok: true,
    version: "1.5.0",
    models: expect.any(Number),
    cooldownCount: 0,
    nextResetMs: 0,
    egressGeneration: 0,
  });
  expect(health.headers.vary).toBe("Origin");
  expect(health.headers["access-control-allow-origin"]).toBeUndefined();
  expect((await request([], false, false, "health", tokenHeader)).status).toBe(200);
  expect(
    (await request([], false, false, "health", { "x-pungoe-bridge-token": "wrong" })).status,
  ).toBe(403);
});

it.each(["https://evil.example", "https://localhost.evil.example", "https://localhost/", "null"])(
  "rejects disallowed Origin %s on requests and preflights",
  async (origin) => {
    for (const route of [false, "options"] as const) {
      const res = await request(undefined, true, false, route, { origin });
      expect(res.status).toBe(403);
      expect(res.chunks[0]).toBe("Origin not allowed");
      expect(res.headers.vary).toBe("Origin");
      expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    }
    expect(calls).toHaveLength(0);
  },
);

it.each([
  "https://localhost",
  "http://localhost",
  "capacitor://localhost",
  "http://127.0.0.1:8781",
  "https://[::1]:8781",
])("allows Origin %s on preflight and streaming responses", async (origin) => {
  const preflight = await request(undefined, false, false, "options", { origin });
  expect(preflight.status).toBe(204);
  expect(preflight.headers["access-control-allow-origin"]).toBe(origin);
  const stream = await request(undefined, true, false, false, { origin });
  expect(stream.headers["access-control-allow-origin"]).toBe(origin);
});

it("rejects non-loopback Hosts before contacting any service", async () => {
  expect((await request(undefined, false, false, false, { host: "evil.example" })).status).toBe(
    403,
  );
  expect(calls).toHaveLength(0);
});

it("skips a malformed service registration", async () => {
  malformedFirst = true;
  expect((await request()).status).toBe(200);
  expect(serviceReads).toBe(2);
  expect(restarts).toBe(0);
});

it("falls through inaccessible binaries to the home install and caches it", async () => {
  vi.stubEnv("OPENCODE_BIN", "/missing-fixture/custom");
  vi.stubEnv("PATH", "/missing-fixture/bin");
  vi.stubEnv("HOME", "/fixture");
  await request([], false, false, true);
  await request([], false, false, true);
  expect(accessed.map((file) => file.replaceAll("\\", "/").replace(/^[A-Z]:/i, ""))).toEqual([
    "/missing-fixture/custom",
    "/missing-fixture/bin/opencode",
    "/fixture/.opencode/bin/opencode",
  ]);
  expect(executed).toEqual([accessed[2], accessed[2]]);
});

it("aborts through the prompt's service while a 401 refresh has cleared the cache", async () => {
  const res = await request(undefined, true, "refresh");
  expect(res.writableEnded).toBe(false);
  expect(calls.filter((path) => path.endsWith("/interrupt"))).toEqual([
    "/api/session/fork1/interrupt",
  ]);
  expect(restarts).toBe(0);
});

it("uses the Pungoe workspace directory for runtime state and diagnostics", async () => {
  const dir = join("/workspace", ".pungoe", "opencode");
  await request();
  expect(renamed).toContain(join(dir, "sessions.json"));
  expect(reads).toEqual(
    expect.arrayContaining(
      ["sessions.json", "seed-session.json", "model-health.json"].map((name) => join(dir, name)),
    ),
  );
  const { readRecentErrorLogs } = await import("../src/bundled/bootstrap/opencode-bridge.mjs");
  await readRecentErrorLogs();
  expect(reads).toContain(join(dir, "bridge.log"));
});

it("serializes parallel cache updates through unique same-directory files and cleans failed writes", async () => {
  await Promise.all([request(), request([{ ...user, content: "second" }])]);
  expect(Object.keys(persisted.sessions)).toHaveLength(2);
  expect(new Set(writes).size).toBe(2);
  expect(renamed).toHaveLength(2);
  for (const file of writes) {
    expect(file).toMatch(/sessions\.json\..+\.tmp$/);
    expect(dirname(file)).toBe(dirname(renamed[0]!));
  }
  expect(renamed[1]).toBe(renamed[0]);
  expect(renamed[0]).toMatch(/sessions\.json$/);
  failRename = true;
  expect((await request([{ ...user, content: "third" }])).status).toBe(200);
  expect(removed).toEqual([writes[2]]);
  expect(pending.size).toBe(0);
  expect(Object.keys(persisted.sessions)).toHaveLength(2);
});

it("shares the service lookup and one restart across simultaneous stale 401s", async () => {
  promptReply = () =>
    restarts ? Response.json({ data: { id: "p" } }) : new Response("", { status: 401 });
  const results = await Promise.all([request(), request([{ ...user, content: "second" }])]);
  expect(results.map((r) => r.status)).toEqual([200, 200]);
  expect(restarts).toBe(1);
  expect(serviceReads).toBe(3);
});

it("detects cross-family IPv4 and IPv6 egress block switches and deduplicates same /64", async () => {
  const base = Date.now();
  const nowSpy = vi.spyOn(Date, "now").mockReturnValue(base);
  try {
    await request();
    ip = "2001:db8::1";
    nowSpy.mockReturnValue(base + 11_000);
    await request();
    expect(restarts).toBe(1);
    ip = "2001:db8::2";
    nowSpy.mockReturnValue(base + 22_000);
    await request();
    expect(restarts).toBe(1);
    ip = "2001:db8:0:1::1";
    nowSpy.mockReturnValue(base + 33_000);
    await request();
    expect(restarts).toBe(2);
  } finally {
    nowSpy.mockRestore();
  }
});

it.each([true, false])(
  "does not replay after partial text or tool activity, stream=%s",
  async (stream) => {
    const content = stream ? "partial" : [{ type: "tool-call", tool: "write" }];
    polls = [
      [{ type: "assistant", content }],
      [{ type: "assistant", error: { status: 503, message: "provider offline" } }],
    ];
    const res = await request(undefined, stream);
    expect(res.chunks.at(-1)).toContain("provider offline");
    expect(res.status).toBe(stream ? 200 : 503);
    expect(prompts).toHaveLength(1);
    expect(restarts).toBe(0);
  },
);

it.each([false, true])(
  "refreshes a configured idle deadline up to a hard cap, stuck=%s",
  async (stuck) => {
    vi.useFakeTimers();
    vi.stubEnv("OPENCODE_RUN_TIMEOUT_MS", "10000");
    vi.resetModules();
    await import("../src/bundled/bootstrap/opencode-bridge.mjs");
    tick = () => vi.advanceTimersByTime(8000);
    polls = Array.from({ length: 13 }, (_, i) => [
      { type: "assistant", content: "a".repeat(i + 1) },
    ]);
    if (!stuck) polls[11] = [done];
    const res = await request();
    expect(res.status).toBe(stuck ? 504 : 200);
    expect(restarts).toBe(0);
    expect(prompts).toHaveLength(1);
  },
);

it("does not extend the idle deadline for unchanged tool progress", async () => {
  vi.useFakeTimers();
  tick = () => vi.advanceTimersByTime(95_000);
  const tool = { type: "assistant", parts: [{ type: "tool", tool: "write" }] };
  polls = [[tool], [tool], [done]];
  expect((await request()).status).toBe(504);
  expect(posts.filter(({ path }) => path.endsWith("/interrupt"))).toHaveLength(1);
  expect(restarts).toBe(0);
});

it("keeps the fallback probe armed for 22 seconds past acceptance and empty assistant polls", async () => {
  vi.useFakeTimers();
  const start = Date.now();
  const elapsed: number[] = [];
  tick = () => vi.advanceTimersByTime(1_000);
  promptReply = () => {
    elapsed.push(Date.now() - start);
    return Response.json({ data: { id: "p" } });
  };
  polls = [
    [{ type: "assistant", error: { message: "Step interrupted" } }],
    ...Array.from({ length: 21 }, () => [{ type: "assistant", content: " " }]),
    [done],
  ];
  const res = await request(undefined, true);
  expect(elapsed).toEqual([0, 1_000, 23_000]);
  expect(posts.filter(({ path }) => path.endsWith("/interrupt"))).toHaveLength(1);
  expect(res.headers["x-agent-pungoe-model"]).toBe("opencode/flint-v1.1-free");
  expect(streamDeltas(res)).toEqual(["ok"]);
  expect(res.chunks.join("")).not.toContain("deepseek");
  expect(res.chunks.join("")).not.toContain(": ping");
  const health = JSON.parse((await request([], false, false, "health")).chunks[0]!);
  expect(health.autoRecoveries.transientRotations).toBe(2);
  expect(health.errorCounts.timeout).toBe(1);
  expect(health.rankedModels).toContainEqual(
    expect.objectContaining({
      id: "opencode/deepseek-v4.1-flash-free",
      status: "cooldown",
      until: start + 143_000,
    }),
  );
});

it("interrupts an accepted prompt before rotating on a reset while polling", async () => {
  respond = (path) => {
    if (path.includes("fork1/message?")) throw new TypeError("ECONNRESET");
  };
  const res = await request(undefined, true);
  expect(res.status).toBe(200);
  expect(streamDeltas(res)).toEqual(["ok"]);
  expect(
    posts.filter(({ path }) => /\/(prompt|interrupt)$/.test(path)).map(({ path }) => path),
  ).toEqual([
    "/api/session/fork1/prompt",
    "/api/session/fork1/interrupt",
    "/api/session/fork2/prompt",
  ]);
  expect(restarts).toBe(0);
});

it("does not replay a stalled fallback after tool activity without a text delta", async () => {
  vi.useFakeTimers();
  tick = () => vi.advanceTimersByTime(11_000);
  polls = [
    [{ type: "assistant", error: { message: "Step interrupted" } }],
    [{ type: "tool", tool: "write" }],
    [done],
  ];
  const res = await request(undefined, true);
  expect(res.status).toBe(504);
  expect(res.headers["content-type"]).toContain("application/json");
  expect(prompts).toHaveLength(2);
  expect(posts.filter(({ path }) => path.endsWith("/interrupt"))).toHaveLength(1);
});

it("ranks a long fallback stream by its first token and disarms the probe at that token", async () => {
  vi.useFakeTimers();
  tick = () => vi.advanceTimersByTime(5_000);
  polls = [
    [{ type: "assistant", error: { message: "ECONNRESET" } }],
    ...Array.from({ length: 5 }, () => [{ type: "assistant", content: "o" }]),
    [done],
  ];
  const res = await request(undefined, true);
  expect(streamDeltas(res)).toEqual(["o", "k"]);
  expect(prompts).toHaveLength(2);
  const health = JSON.parse((await request([], false, false, "health")).chunks[0]!);
  expect(health.rankedModels[0]).toMatchObject({
    id: res.headers["x-agent-pungoe-model"],
    status: "healthy",
    ewmaMs: 5_000,
  });
});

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
    { content: "\n> **read**\nhel" },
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
  const a = { "x-pungoe-session": "chat-a" };
  const b = { "x-opencode-session": "chat-b" };
  await request([greeting], false, false, false, a);
  await request([greeting], false, false, false, b);
  await request(
    [greeting, { role: "assistant", content: "ok" }, { role: "user", content: "follow-up" }],
    false,
    false,
    false,
    a,
  );
  expect(forks).toBe(2);
  expect(prompts[2]).toBe("user: follow-up");
  expect(calls.filter((path) => path.endsWith("/prompt"))).toEqual([
    "/api/session/fork1/prompt",
    "/api/session/fork2/prompt",
    "/api/session/fork1/prompt",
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

it("returns a persistent service 401 after one controlled restart", async () => {
  promptReply = () => Response.json({ error: { message: "Unauthorized" } }, { status: 401 });
  const res = await request();
  expect(res.status).toBe(401);
  expect(prompts).toHaveLength(2);
  expect(serviceReads).toBe(3);
  expect(restarts).toBe(1);
});

it("restarts once and re-forks with full history on egress change", async () => {
  const base = Date.now();
  const nowSpy = vi.spyOn(Date, "now").mockReturnValue(base);
  try {
    await request();
    ip = "192.0.2.2";
    nowSpy.mockReturnValue(base + 11_000);
    await request([system, user, { ...user, content: "again" }]);
    expect(restarts).toBe(1);
    expect(forks).toBe(2);
    expect(prompts[1]).toContain("system: instructions\n\nuser: first\n\nuser: again");
  } finally {
    nowSpy.mockRestore();
  }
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

it("treats captive portal HTML and malformed IPs as unknown egress without blocking SSE", async () => {
  probe = (url) =>
    url.includes("ipify")
      ? Response.json({ ip: "999.1.2.3" })
      : new Response("<html>\nip=192.0.2.1\n</html>");
  const res = await request(undefined, true);
  expect(res.status).toBe(200);
  expect(streamDeltas(res)).toEqual(["ok"]);
  expect(prompts).toHaveLength(1);
  const health = await request([], false, false, "health");
  expect(JSON.parse(health.chunks[0]!)).toMatchObject({
    egressHash: null,
    errorCounts: { network: 0 },
  });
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

it.each([404, 405, 501, "network"])(
  "falls back to abort after interrupt %s without writing after disconnect",
  async (status) => {
    respond = (path) => {
      if (!path.endsWith("/interrupt")) return;
      if (status === "network") throw new TypeError("fetch failed");
      return new Response(null, { status });
    };
    const res = await request(undefined, true, true);
    expect(posts.slice(-2).map(({ path }) => path)).toEqual([
      "/api/session/fork1/interrupt",
      "/api/session/fork1/abort",
    ]);
    expect(calls.some((p) => p.includes("fork1/message"))).toBe(false);
    expect(res.writableEnded).toBe(false);
    expect(res.chunks).toHaveLength(0);
    expect(res.headersSent).toBe(false);
    expect(restarts).toBe(0);
    expect(forks).toBe(1);
  },
);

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
  polls = [
    [{ type: "assistant", error: { name: "FreeUsageLimitError", data: { retryAfterMs: 4100 } } }],
  ];
  const res = await request(undefined, stream, false, false, { "x-opencode-no-rotate": "1" });
  expect(res.status).toBe(429);
  expect(res.chunks.at(-1)).toContain('"retryAfterMs":4100');
  expect(res.chunks.at(-1)).toContain("provider.free-limit");
  expect(res.headers).toMatchObject({ "retry-after-ms": "4100", "retry-after": "5" });
  expect(restarts).toBe(0);
});

it.each([{ retryAfter: 1.25 }, { retry_after: 1.25 }])(
  "reads assistant retry seconds from %j",
  async (data) => {
    polls = [[{ type: "assistant", error: { name: "FreeUsageLimitError", data } }]];
    const res = await request(undefined, false, false, false, { "x-opencode-no-rotate": "1" });
    expect(res.status).toBe(429);
    expect(res.headers).toMatchObject({ "retry-after-ms": "1250", "retry-after": "2" });
  },
);

it.each([
  [{ data: { message: "nested" }, message: "outer" }, "nested"],
  [{ message: "outer" }, "outer"],
  [{ message: { code: "invalid" } }, '{"message":{"code":"invalid"}}'],
  [{ detail: "x".repeat(1500) }, `{"detail":"${"x".repeat(1189)}`],
])("formats non-quota assistant errors safely", async (error, expected) => {
  polls = [[{ type: "assistant", error }]];
  const res = await request(undefined, false, false, false, { "x-opencode-no-rotate": "1" });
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

it("does not turn a provider probe message into an offline report on unknown egress", async () => {
  probe = () => new Response("unavailable", { status: 503 });
  polls = [[{ type: "assistant", error: { message: "Model probe failed" } }]];
  const res = await request(undefined, true, false, false, { "x-opencode-no-rotate": "1" });
  expect(JSON.parse(res.chunks[0]!).error.message).toBe("Model probe failed");
  expect(prompts).toHaveLength(1);
});

it("only reports offline after failed probes when the provider also has a network failure", async () => {
  probe = () => {
    throw new TypeError("fetch failed");
  };
  expect((await request()).status).toBe(200);
  expect(prompts).toHaveLength(1);
  polls = [[{ type: "assistant", error: { message: "ECONNRESET" } }]];
  const res = await request(undefined, true, false, false, { "x-opencode-no-rotate": "1" });
  expect(res.status).toBe(503);
  expect(JSON.parse(res.chunks[0]!).error.type).toBe("network");
  expect(prompts).toHaveLength(2);
  expect(restarts).toBe(0);
});
