import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_SLOW_MS,
  QUARANTINE_BASE_MS,
  QUARANTINE_FAIL_LIMIT,
  QUARANTINE_MAX_MS,
  getModelStats,
  rankModels,
  recordModelSample,
  type ModelScoreboard,
} from "../src/core/modelScoreboard";

const BRIDGE_PATH = "../src/bundled/bootstrap/opencode-bridge.mjs";
const bridgeToken = "fixture-token";

let handler: (req: EventEmitter, res: EventEmitter) => Promise<void>;
let logText = "";
let seedHealth: Record<string, unknown> | undefined;

vi.mock("node:http", () => ({
  createServer(fn: typeof handler) {
    handler = fn;
    return Object.assign(new EventEmitter(), { listen: () => {} });
  },
}));
vi.mock("node:fs/promises", () => ({
  access: async () => {},
  mkdir: async () => {},
  readdir: async () => [],
  readFile: async (file: string) => {
    if (file.endsWith("bridge.log")) return logText;
    if (file.endsWith("model-health.json")) {
      if (seedHealth === undefined) throw new Error("absent");
      return JSON.stringify(seedHealth);
    }
    throw new Error("absent");
  },
  realpath: async (file: string) => file,
  rename: async () => {},
  stat: async () => ({ isFile: () => false, isDirectory: () => true, size: 0 }),
  unlink: async () => {},
  writeFile: async () => {},
}));

const model = (modelId: string) => ({ providerId: "fixture", modelId });

describe("modelScoreboard EWMA, quarantine, and ranking", () => {
  it("smooths successful latency samples with EWMA and ignores failures or missing latency", () => {
    const ref = model("smooth");
    let board: ModelScoreboard = [];
    board = recordModelSample(board, ref, {
      success: true,
      latencyMs: 900,
      latency: 100,
      ttftMs: 10,
    });
    expect(getModelStats(board, ref).ewmaMs).toBe(900);
    board = recordModelSample(board, ref, { success: true, latency: 300, ttftMs: 50 });
    expect(getModelStats(board, ref).ewmaMs).toBe(700);
    board = recordModelSample(board, ref, { success: true, ttftMs: 60 });
    expect(getModelStats(board, ref).ewmaMs).toBe(487);

    board = recordModelSample(board, ref, { success: false, ttftMs: 5 });
    expect(getModelStats(board, ref).ewmaMs).toBe(487);
    expect(getModelStats(board, ref).failures).toBe(1);

    board = recordModelSample(board, ref, { success: true });
    expect(getModelStats(board, ref).ewmaMs).toBe(487);
    expect(getModelStats(board, ref).failures).toBe(0);

    const legacy = JSON.parse(JSON.stringify(board)) as ModelScoreboard;
    expect(getModelStats(legacy, ref).ewmaMs).toBe(487);
  });

  it("penalizes models only after the slow threshold", () => {
    const fast = model("fast");
    const edge = model("edge");
    const slow = model("slow");
    const untested = model("untested");
    let board: ModelScoreboard = [];
    board = recordModelSample(board, fast, { success: true, latencyMs: 500 });
    board = recordModelSample(board, slow, { success: true, latencyMs: DEFAULT_SLOW_MS + 1 });
    board = recordModelSample(board, edge, { success: true, latencyMs: DEFAULT_SLOW_MS });

    expect(getModelStats(board, slow).ewmaMs).toBe(DEFAULT_SLOW_MS + 1);
    expect(getModelStats(board, edge).ewmaMs).toBe(DEFAULT_SLOW_MS);
    expect(rankModels([slow, fast, untested, edge], board)).toEqual([fast, edge, untested, slow]);
  });

  it("applies exponential quarantine backoff, caps it, and clears on success", () => {
    const ref = model("quarantine");
    let board: ModelScoreboard = [];
    board = recordModelSample(board, ref, { success: false }, 1_000);
    expect(getModelStats(board, ref).failures).toBe(1);
    expect(getModelStats(board, ref).quarantinedUntilMs).toBeUndefined();

    board = recordModelSample(board, ref, { success: false }, 1_000);
    expect(getModelStats(board, ref).failures).toBe(QUARANTINE_FAIL_LIMIT);
    expect(getModelStats(board, ref).quarantinedUntilMs).toBe(1_000 + QUARANTINE_BASE_MS);

    board = recordModelSample(board, ref, { success: false }, 2_000);
    expect(getModelStats(board, ref).failures).toBe(3);
    expect(getModelStats(board, ref).quarantinedUntilMs).toBe(2_000 + QUARANTINE_BASE_MS * 2);

    board = recordModelSample(board, ref, { success: false }, 3_000);
    expect(getModelStats(board, ref).quarantinedUntilMs).toBe(3_000 + QUARANTINE_BASE_MS * 4);

    let capBoard: ModelScoreboard = [];
    for (let index = 0; index < 10; index++) {
      capBoard = recordModelSample(capBoard, ref, { success: false }, index * 1_000);
    }
    expect(getModelStats(capBoard, ref).quarantinedUntilMs).toBe(9_000 + QUARANTINE_MAX_MS);

    board = recordModelSample(board, ref, { success: true, latencyMs: 250 }, 4_000);
    const stats = getModelStats(board, ref);
    expect(stats.failures).toBe(0);
    expect(stats.quarantinedUntilMs).toBeUndefined();
    expect(stats.ewmaMs).toBe(250);
    const entry = board.find((item) => item.modelId === "quarantine")!;
    expect("quarantinedUntilMs" in entry).toBe(false);
    expect(rankModels([ref], board, 4_001)).toEqual([ref]);
  });

  it("orders fast healthy, untested, slow, non-quarantined failures, then quarantined", () => {
    const fastA = model("fastA");
    const fastB = model("fastB");
    const untested = model("untested");
    const slow = model("slow");
    const failed = model("failed");
    const expired = model("expired");
    const quarantined = model("quarantined");
    const now = 500_000;
    let board: ModelScoreboard = [];
    board = recordModelSample(board, fastA, { success: true, latencyMs: 200 }, now);
    board = recordModelSample(board, fastB, { success: true, latencyMs: 300 }, now);
    board = recordModelSample(board, slow, { success: true, latencyMs: 4_000 }, now);
    board = recordModelSample(board, failed, { success: false }, now);
    board = recordModelSample(board, expired, { success: false }, 0);
    board = recordModelSample(board, expired, { success: false }, 1);
    board = recordModelSample(board, quarantined, { success: false }, 450_000);
    board = recordModelSample(board, quarantined, { success: false }, 450_001);

    expect(getModelStats(board, expired).quarantinedUntilMs).toBe(1 + QUARANTINE_BASE_MS);
    expect(getModelStats(board, quarantined).quarantinedUntilMs).toBe(450_001 + QUARANTINE_BASE_MS);
    expect(
      rankModels([quarantined, slow, failed, untested, expired, fastA, fastB], board, now),
    ).toEqual([fastA, fastB, untested, slow, failed, expired, quarantined]);
  });
});

describe("OpenCode Bridge v1.5.0 /v1/diagnostics", () => {
  beforeEach(async () => {
    vi.resetModules();
    logText = "";
    seedHealth = undefined;
    vi.stubEnv("OPENCODE_BRIDGE_TOKEN", bridgeToken);
    vi.stubEnv("OPENCODE_CWD", "/workspace");
    vi.stubEnv("OPENCODE_ALLOWED_CWDS", "");
    vi.stubEnv("OPENCODE_BRIDGE_CHECK_EGRESS", "0");
    await import(BRIDGE_PATH);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  async function get(url: string, headers: Record<string, string> = {}) {
    const req = Object.assign(new EventEmitter(), { method: "GET", url, headers });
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

  it.each([
    [5_000, "healthy"],
    [12_000, "healthy"],
    [12_001, "slow"],
  ] as const)("ranks a %i ms response as %s", async (ewmaMs, status) => {
    seedHealth = { default: { "opencode/big-pickle": { ok: 1, ewmaMs, lastAt: Date.now() } } };
    const health = JSON.parse((await get("/health")).chunks[0]!);
    expect(health.rankedModels).toContainEqual(
      expect.objectContaining({ id: "opencode/big-pickle", status, ewmaMs }),
    );
  });

  it("exposes version, health ranking, error counts, recent errors, and UTC reset countdown", async () => {
    const now = Date.now();
    seedHealth = {
      default: {
        "opencode/big-pickle": {
          ok: 3,
          fail: 0,
          failures: 0,
          ewmaMs: 500,
          lastAt: now,
          until: 0,
          reason: "",
        },
        "opencode/deepseek-v4.1-flash-free": {
          ok: 2,
          fail: 0,
          failures: 0,
          ewmaMs: 15_000,
          lastAt: now,
          until: 0,
          reason: "",
        },
        "opencode/iceman-free": {
          ok: 0,
          fail: 2,
          failures: 2,
          ewmaMs: 0,
          lastAt: now,
          until: now + 600_000,
          reason: "timeout",
        },
        "opencode/hy4-flash-free": {
          ok: 1,
          fail: 1,
          failures: 1,
          ewmaMs: 400,
          lastAt: now,
          until: 0,
          reason: "shape",
        },
      },
    };
    logText = [
      `2026-05-10T00:00:00.000Z level=INFO kind=shape status=400 message="ignored"`,
      `2026-05-10T00:00:01.000Z level=ERROR kind=quota status=429 message="ip 203.0.113.7 token=supersecret"`,
      `2026-05-10T00:00:02.000Z level="ERROR" kind=timeout status=504 message="upstream sk-leak123456"`,
      `2026-05-10T00:00:03.000Z level=error kind=shape message="lowercase"`,
      `2026-05-10T00:00:04.000Z level=ERRORS kind=shape message="plural"`,
    ].join("\n");

    const denied = await get("/v1/diagnostics", { "x-pungoe-bridge-token": "wrong" });
    expect(denied.status).toBe(403);
    expect(JSON.parse(denied.chunks[0]!)).toEqual({ ok: false });

    const res = await get("/v1/diagnostics");
    expect(res.status).toBe(200);
    const body = JSON.parse(res.chunks[0]!);
    expect(body.ok).toBe(true);
    expect(body.version).toBe("1.5.0");
    expect(body.egressGeneration).toBe(0);
    expect(body.egressHash).toBeNull();
    expect(body.lastWorkingModel).toBeNull();
    expect(body.lastError).toBeNull();
    expect(body.errorCounts).toEqual({
      quota: 0,
      timeout: 0,
      region: 0,
      outdated: 0,
      auth: 0,
      shape: 0,
      network: 0,
      context: 0,
    });
    expect(typeof body.utcResetCountdownMs).toBe("number");
    expect(body.utcResetCountdownMs).toBeGreaterThan(0);
    expect(body.utcResetCountdownMs).toBeLessThanOrEqual(86_400_000);

    expect(body.recentErrors).toHaveLength(2);
    expect(body.recentErrors[0]).toContain("level=ERROR");
    expect(body.recentErrors[0]).toContain("kind=quota");
    expect(body.recentErrors[0]).toContain("[redacted-ip]");
    expect(body.recentErrors[0]).toContain("token=[redacted]");
    expect(body.recentErrors[0]).not.toContain("203.0.113.7");
    expect(body.recentErrors[0]).not.toContain("supersecret");
    expect(body.recentErrors[1]).toContain('level="ERROR"');
    expect(body.recentErrors[1]).toContain("[redacted]");
    expect(body.recentErrors[1]).not.toContain("sk-leak123456");

    const ids = body.rankedModels.map((item: { id: string }) => item.id);
    expect(ids[0]).toBe("opencode/big-pickle");
    expect(
      body.rankedModels.find((item: { id: string }) => item.id === "opencode/big-pickle"),
    ).toEqual({
      id: "opencode/big-pickle",
      status: "healthy",
      ewmaMs: 500,
      ok: 3,
      fail: 0,
      until: 0,
    });
    expect(
      body.rankedModels.find(
        (item: { id: string }) => item.id === "opencode/deepseek-v4.1-flash-free",
      ),
    ).toMatchObject({ status: "slow", ewmaMs: 15_000, ok: 2, fail: 0, until: 0 });
    expect(
      body.rankedModels.find((item: { id: string }) => item.id === "opencode/hy4-flash-free"),
    ).toMatchObject({ status: "failed", ok: 1, fail: 1, until: 0 });
    const quarantined = body.rankedModels.find(
      (item: { id: string }) => item.id === "opencode/iceman-free",
    );
    expect(quarantined).toMatchObject({ status: "quarantined", ok: 0, fail: 2 });
    expect(quarantined.until).toBeGreaterThan(now);
    expect(
      body.rankedModels.find((item: { id: string }) => item.id === "opencode/flint-v1.1-free"),
    ).toMatchObject({ status: "untested", ewmaMs: 0, ok: 0, fail: 0, until: 0 });

    expect(ids.indexOf("opencode/flint-v1.1-free")).toBeGreaterThan(
      ids.indexOf("opencode/big-pickle"),
    );
    expect(ids.indexOf("opencode/flint-v1.1-free")).toBeLessThan(
      ids.indexOf("opencode/deepseek-v4.1-flash-free"),
    );
    expect(ids.indexOf("opencode/hy4-flash-free")).toBeGreaterThan(
      ids.indexOf("opencode/deepseek-v4.1-flash-free"),
    );
    expect(ids.indexOf("opencode/iceman-free")).toBeGreaterThan(
      ids.indexOf("opencode/hy4-flash-free"),
    );

    const allowed = await get("/v1/diagnostics", { "x-pungoe-bridge-token": bridgeToken });
    expect(allowed.status).toBe(200);
  });

  it("filters only level=ERROR log lines, redacts secrets and IPs, and caps at 20", async () => {
    const { readRecentErrorLogs } = await import(BRIDGE_PATH);
    logText = [
      `2026-05-10T00:00:00.000Z level=INFO kind=shape status=400 message="ignored info"`,
      `2026-05-10T00:00:01.000Z level=ERROR kind=quota status=429 message="ip 203.0.113.7 token=supersecret"`,
      `2026-05-10T00:00:02.000Z level="ERROR" kind=timeout status=504 message="upstream sk-leak123456"`,
      `2026-05-10T00:00:03.000Z level=error kind=shape message="lowercase ignored"`,
      `2026-05-10T00:00:04.000Z level=ERRORS kind=shape message="plural ignored"`,
      `2026-05-10T00:00:05.000Z level=DEBUG kind=network message="debug ignored"`,
    ].join("\n");
    const lines = await readRecentErrorLogs();
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("kind=quota");
    expect(lines[0]).toContain("[redacted-ip]");
    expect(lines[0]).toContain("token=[redacted]");
    expect(lines[0]).not.toContain("203.0.113.7");
    expect(lines[0]).not.toContain("supersecret");
    expect(lines[1]).toContain('level="ERROR"');
    expect(lines[1]).toContain("[redacted]");
    expect(lines[1]).not.toContain("sk-leak123456");

    logText = Array.from(
      { length: 22 },
      (_, index) =>
        `2026-05-10T00:00:${String(index).padStart(2, "0")}.000Z level=ERROR kind=shape message="error-${index}"`,
    ).join("\n");
    const capped = await readRecentErrorLogs();
    expect(capped).toHaveLength(20);
    expect(capped[0]).toContain("error-2");
    expect(capped[19]).toContain("error-21");
  });
});
