// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentController } from "../src/app/agentController";
import { nativeFetch } from "../src/platform/nativeHttp";
import { parseCustomHeaders, parseModelIdList } from "../src/providers/customEndpoints";
import {
  OPENCODE_ZEN_BASE_URL,
  OPENCODE_ZEN_DEFAULT_FREE_MODELS,
  OPENCODE_ZEN_PROVIDER_ID,
  fetchZenFreeModels,
  freeZenModels,
  isZenFreeModel,
  zenEndpoint,
} from "../src/opencode/zen";
import { buildOpenCodeConfig } from "../src/opencode/runtime";

vi.mock("../src/platform/nativeHttp", () => ({ nativeFetch: vi.fn() }));

const zenId = OPENCODE_ZEN_PROVIDER_ID;
const preferred = "deepseek-v4.1-flash-free";
const catalog = (...ids: string[]) => Response.json({ data: ids.map((id) => ({ id })) });

describe("OpenCode Zen free-tier catalog", () => {
  it("ships the ten free fallback models in preference order", () => {
    expect(OPENCODE_ZEN_DEFAULT_FREE_MODELS).toEqual([
      preferred,
      "big-pickle",
      "mimo-v2.6-flash-free",
      "iceman-free",
      "nemotron-3.5-super-vl-free",
      "jev-1.13-free",
      "nemotron-3.5-lightning-free",
      "hy4-flash-free",
      "muse-ember-1.1-free",
      "flint-v1.1-free",
    ]);
  });

  it("fetches only valid free IDs and puts preferred models first", async () => {
    const request = vi.fn(async () =>
      catalog(
        "iceman-free",
        "mimo-v2.6-flash-free",
        "claude-sonnet-5",
        "big-pickle",
        "big-pickle",
        preferred,
        "malformed id-free",
        "jev-1.13-free",
      ),
    );
    await expect(fetchZenFreeModels(request)).resolves.toEqual([
      preferred,
      "big-pickle",
      "mimo-v2.6-flash-free",
      "iceman-free",
      "jev-1.13-free",
    ]);
    expect(request).toHaveBeenCalledWith(`${OPENCODE_ZEN_BASE_URL}/models`, {
      signal: expect.any(AbortSignal),
    });
  });

  it.each([
    [
      "offline",
      async () => {
        throw new Error("offline");
      },
    ],
    ["invalid JSON", async () => new Response("{broken")],
    ["unexpected shape", async () => Response.json({ models: [{ id: "iceman-free" }] })],
    ["no free models", async () => catalog("paid-model")],
    ["429", async () => new Response(null, { status: 429 })],
    ["timeout", () => new Promise<Response>(() => undefined)],
  ])("uses the bundled fallback when the catalog is %s", async (_reason, request) => {
    await expect(fetchZenFreeModels(request, 10)).resolves.toBe(OPENCODE_ZEN_DEFAULT_FREE_MODELS);
  });
  it("recognizes free models by suffix and big-pickle", () => {
    expect(isZenFreeModel("deepseek-v4.1-flash-free")).toBe(true);
    expect(isZenFreeModel("big-pickle")).toBe(true);
    expect(isZenFreeModel("claude-sonnet-5")).toBe(false);
    expect(isZenFreeModel("free-not-a-suffix")).toBe(false);
  });

  it("filters and dedupes the free catalog while keeping order", () => {
    expect(
      freeZenModels([
        "big-pickle",
        "claude-opus-5",
        "deepseek-v4.1-flash-free",
        "big-pickle",
        "mimo-v2.6-flash-free",
        "gpt-5.6-luna",
      ]),
    ).toEqual(["big-pickle", "deepseek-v4.1-flash-free", "mimo-v2.6-flash-free"]);
  });

  it("builds a curated Zen endpoint with session headers and no auto-probe", () => {
    const endpoint = zenEndpoint(["big-pickle"], "session-123");
    expect(endpoint).toMatchObject({
      id: OPENCODE_ZEN_PROVIDER_ID,
      baseUrl: OPENCODE_ZEN_BASE_URL,
      models: ["big-pickle"],
      fetchModels: false,
      headers: {
        "x-opencode-session": "session-123",
        "x-opencode-client": "cli",
        "x-opencode-project": "global",
      },
    });
  });
});

describe("OpenCode Zen onboarding", () => {
  let controller: AgentController;
  const request = vi.mocked(nativeFetch);

  beforeEach(() => {
    localStorage.clear();
    request.mockReset().mockRejectedValue(new Error("offline"));
    controller = new AgentController(null);
  });

  afterEach(async () => {
    await controller.dispose();
    vi.unstubAllGlobals();
  });

  it("installs and selects Zen with an existing key and session", async () => {
    controller.settings.update({ customEndpoints: [zenEndpoint(["big-pickle"], "saved-session")] });
    await controller.credentials.setApiKey(zenId, "fixture-key");
    request.mockResolvedValueOnce(catalog("paid", "big-pickle", preferred));
    await expect(controller.installOpenCodeZen()).resolves.toMatchObject({
      providerId: zenId,
      models: [preferred, "big-pickle"],
      refreshed: true,
    });
    expect(controller.state.settings).toMatchObject({ providerId: zenId, modelId: preferred });
    expect(controller.providers.customEndpoint(zenId)?.headers?.["x-opencode-session"]).toBe(
      "saved-session",
    );
    expect((await controller.providers.models.getAuth(zenId))?.auth.apiKey).toBe("fixture-key");
  });

  it("installs offline without a workspace or Terminal and replaces an invalid session header", async () => {
    controller.settings.update({ customEndpoints: [zenEndpoint(["big-pickle"], "\r\n")] });
    await expect(controller.installOpenCodeZen()).resolves.toMatchObject({
      providerId: zenId,
      models: OPENCODE_ZEN_DEFAULT_FREE_MODELS,
      refreshed: false,
    });
    expect(controller.providers.customEndpoint(zenId)?.headers?.["x-opencode-session"]).toMatch(
      /^[!-~]+$/,
    );
    expect((await controller.providers.models.getAuth(zenId))?.auth.apiKey).toBe("public");
  });

  it("leaves an unrelated endpoint using the Zen ID untouched", async () => {
    const endpoint = { ...zenEndpoint(["custom-model"]), baseUrl: "https://example.test/v1" };
    controller.settings.update({
      customEndpoints: [endpoint],
      providerId: zenId,
      modelId: "custom-model",
    });
    await controller.initialize();
    await expect(controller.installOpenCodeZen()).rejects.toThrow(
      "already used by another endpoint",
    );
    expect(controller.providers.customEndpoint(zenId)).toEqual(endpoint);
    expect(await controller.credentials.read(zenId)).toBeUndefined();
  });

  it("registers and selects Zen on fresh startup before the catalog responds", async () => {
    let reply!: (value: Response) => void;
    request.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          reply = resolve;
        }),
    );
    await controller.initialize();
    expect(controller.state.settings).toMatchObject({ providerId: zenId, modelId: preferred });
    expect(controller.providers.customEndpoint(zenId)?.models).toEqual(
      OPENCODE_ZEN_DEFAULT_FREE_MODELS,
    );
    expect(await controller.providers.models.checkAuth(zenId)).toMatchObject({
      source: "stored credential",
    });
    reply(catalog("big-pickle", preferred));
    await vi.waitFor(() =>
      expect(controller.providers.customEndpoint(zenId)?.models).toEqual([preferred, "big-pickle"]),
    );
    expect(controller.state.settings.modelId).toBe(preferred);
  });

  it("registers Zen without switching a configured default provider", async () => {
    const { providerId, modelId } = controller.settings.value;
    await controller.credentials.setApiKey(providerId, "fixture-key");
    await controller.initialize();
    expect(controller.state.settings).toMatchObject({ providerId, modelId });
    expect(controller.providers.customEndpoint(zenId)?.models).toEqual(
      OPENCODE_ZEN_DEFAULT_FREE_MODELS,
    );
    expect((await controller.providers.models.getAuth(zenId))?.auth.apiKey).toBe("public");
  });

  it("keeps every existing endpoint and the active keyless model at full capacity", async () => {
    const customEndpoints = Array.from({ length: 20 }, (_, index) => ({
      ...zenEndpoint(["custom-model"]),
      id: `local-${index}`,
      baseUrl: "http://localhost:8080/v1",
    }));
    controller.settings.update({
      customEndpoints,
      providerId: "local-19",
      modelId: "custom-model",
    });
    await controller.initialize();
    expect(controller.state.settings).toMatchObject({
      providerId: "local-19",
      modelId: "custom-model",
    });
    expect(controller.settings.value.customEndpoints.map(({ id }) => id)).toEqual([
      zenId,
      ...customEndpoints.map(({ id }) => id),
    ]);
  });

  it("streams through chat without Terminal and surfaces the network limit on the next turn", async () => {
    vi.stubGlobal("addedFolder", [{ url: "file:///zen-fixture", title: "Zen fixture" }]);
    vi.stubGlobal("acode", {
      require: () => undefined,
      joinUrl: (base: string, path: string) => `${base}/${path}`,
      fsOperation: () => ({
        lsDir: async () => [],
        stat: async () => {
          throw new Error("not found");
        },
      }),
    });
    controller.settings.update({ retryEnabled: false });
    let chatRequests = 0;
    request.mockImplementation(async (_input, init) => {
      if (init?.method !== "POST") return catalog(preferred);
      if (++chatRequests === 1) {
        const chunk = {
          id: "fixture-chat",
          choices: [{ index: 0, delta: { content: "OK" }, finish_reason: "stop" }],
        };
        return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
          headers: { "content-type": "text/event-stream" },
        });
      }
      return Response.json(
        { error: { type: "FreeUsageLimitError", message: "fixture detail" } },
        { status: 429 },
      );
    });
    await controller.initialize();
    expect(controller.state.settings).toMatchObject({ providerId: zenId, modelId: preferred });
    await controller.send("Hello");
    await vi.waitFor(
      () =>
        expect(controller.state.messages).toContainEqual(
          expect.objectContaining({
            role: "assistant",
            content: [{ type: "text", text: "OK" }],
            stopReason: "stop",
          }),
        ),
      { timeout: 2000 },
    );
    await controller.send("Another turn");
    await vi.waitFor(
      () => expect(controller.state.error ?? "").toContain("daily limit per network"),
      { timeout: 2000 },
    );
    expect(controller.state.error).toContain("Provider access");
    expect(controller.state.error).not.toContain("fixture detail");
    expect(chatRequests).toBe(2);
    const completion = request.mock.calls.find(([, init]) => init?.method === "POST");
    expect(String(completion?.[0])).toBe(`${OPENCODE_ZEN_BASE_URL}/chat/completions`);
    const headers = new Headers(completion?.[1]?.headers);
    expect(headers.get("Authorization")).toBe("Bearer public");
    expect(headers.get("x-opencode-session")).toBeTruthy();
  });
});

describe("catalog parsing limits", () => {
  it("can parse beyond the default 50-model cap when a larger limit is requested", () => {
    const ids = Array.from({ length: 80 }, (_, index) => `model-${index}`);
    expect(parseModelIdList(ids)).toHaveLength(50);
    expect(parseModelIdList(ids, 500)).toHaveLength(80);
  });
});

describe("custom endpoint headers", () => {
  it("keeps only x-* string headers and drops auth/host overrides", () => {
    expect(
      parseCustomHeaders({
        "x-opencode-session": "abc",
        "X-Custom": "yes",
        authorization: "Bearer stolen",
        host: "evil",
        "x-bad": 5,
      }),
    ).toEqual({ "x-opencode-session": "abc", "x-custom": "yes" });
    expect(parseCustomHeaders(undefined)).toBeUndefined();
  });

  it("carries headers into the CLI config", () => {
    expect(
      buildOpenCodeConfig({
        baseUrl: OPENCODE_ZEN_BASE_URL,
        model: "big-pickle",
        apiKey: "public",
        headers: { "x-opencode-session": "abc" },
      }),
    ).toMatchObject({
      baseUrl: OPENCODE_ZEN_BASE_URL,
      apiKey: "public",
      headers: { "x-opencode-session": "abc" },
    });
  });
});
