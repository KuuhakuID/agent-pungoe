import { InMemoryModelsStore } from "@earendil-works/pi-ai";
import { expect, test } from "vitest";
import { PortableCredentialStore } from "../src/platform/credentials.ts";
import {
  allocateProviderId,
  BUILTIN_PROVIDER_IDS,
  createOpenAICompatibleProvider,
  customEndpointModel,
  finalizeCustomEndpoint,
  isLoopbackUrl,
  isReservedProviderId,
  LOCAL_ENDPOINT_PRESETS,
  LOCAL_OPENAI_COMPAT,
  modelsUrl,
  normalizeOpenAIBaseUrl,
  parseOpenAIModelIds,
  probeOpenAIModels,
  sanitizeCustomEndpoints,
  slugifyProviderId,
  upsertCustomEndpoint,
} from "../src/providers/customEndpoints.ts";
import { PROVIDERS, ProviderRegistry } from "../src/providers/providerRegistry.ts";

test("reserved ids match the built-in provider list", () => {
  expect([...BUILTIN_PROVIDER_IDS].sort()).toEqual(PROVIDERS.map((provider) => provider.id).sort());
});

test("normalizes OpenAI-compatible base URLs and rejects unsafe ones", () => {
  expect(normalizeOpenAIBaseUrl("http://192.168.1.10:11434")).toBe("http://192.168.1.10:11434/v1");
  expect(normalizeOpenAIBaseUrl("http://192.168.1.10:11434/v1/")).toBe(
    "http://192.168.1.10:11434/v1",
  );
  expect(normalizeOpenAIBaseUrl("https://proxy.example.com/openai/v1")).toBe(
    "https://proxy.example.com/openai/v1",
  );
  expect(normalizeOpenAIBaseUrl("http://host:8080/v1/chat/completions")).toBe(
    "http://host:8080/v1",
  );
  expect(normalizeOpenAIBaseUrl("https://user:pass@evil.example/v1")).toBeUndefined();
  expect(normalizeOpenAIBaseUrl("http://host/v1?x=1")).toBeUndefined();
  expect(normalizeOpenAIBaseUrl("javascript:alert(1)")).toBeUndefined();
  expect(modelsUrl("http://192.168.1.10:11434/v1")).toBe("http://192.168.1.10:11434/v1/models");
});

test("distinguishes phone loopback from LAN hosts", () => {
  expect(isLoopbackUrl("http://127.0.0.1:11434/v1")).toBe(true);
  expect(isLoopbackUrl("http://192.168.1.10:11434/v1")).toBe(false);
});

test("allocates ids without colliding with built-ins", () => {
  expect(slugifyProviderId("Ollama Local")).toBe("ollama-local");
  expect(isReservedProviderId("openai")).toBe(true);
  expect(allocateProviderId("OpenAI", [])).toBe("openai-2");
  expect(allocateProviderId("Ollama", ["ollama"])).toBe("ollama-2");
  expect(allocateProviderId("Proxy", ["proxy"], "my-proxy")).toBe("my-proxy");
});

test("parses OpenAI, Ollama, and string-list model catalogs", () => {
  expect(
    parseOpenAIModelIds({ data: [{ id: "llama3.1:8b" }, { id: "qwen2.5-coder:7b" }] }),
  ).toEqual(["llama3.1:8b", "qwen2.5-coder:7b"]);
  expect(parseOpenAIModelIds({ models: [{ name: "gpt-oss:20b" }] })).toEqual(["gpt-oss:20b"]);
  expect(parseOpenAIModelIds(["ok/model", "../secret"])).toEqual(["ok/model"]);
});

test("drops invalid persisted endpoints and keeps a safe catalog", () => {
  expect(
    sanitizeCustomEndpoints([
      { id: "openai", name: "Nope", baseUrl: "http://127.0.0.1:11434/v1", models: ["x"] },
      { name: "Ollama", baseUrl: "http://192.168.1.5:11434", models: ["llama3.1:8b", "bad id"] },
      { name: "", baseUrl: "http://192.168.1.5:11434/v1" },
    ]),
  ).toEqual([
    {
      id: "ollama",
      name: "Ollama",
      baseUrl: "http://192.168.1.5:11434/v1",
      models: ["llama3.1:8b"],
      fetchModels: true,
      vision: true,
      reasoning: true,
      localCompat: true,
    },
  ]);
});

test("finalize and upsert preserve an existing id", () => {
  const first = finalizeCustomEndpoint(
    { name: "LM Studio", baseUrl: "http://10.0.0.4:1234/v1", models: "local-model" },
    [],
  );
  expect(first.id).toBe("lm-studio");
  const updated = finalizeCustomEndpoint(
    { ...first, name: "Home GPU", models: "local-model\nother" },
    [first],
  );
  expect(updated.id).toBe("lm-studio");
  expect(updated.name).toBe("Home GPU");
  expect(updated.models).toEqual(["local-model", "other"]);
  expect(upsertCustomEndpoint([first], updated).map((endpoint) => endpoint.id)).toEqual([
    "lm-studio",
  ]);
});

test("builds a streamable openai-completions provider from the endpoint", () => {
  const endpoint = finalizeCustomEndpoint(
    {
      name: "Ollama",
      baseUrl: "http://192.168.1.10:11434/v1",
      models: "gpt-oss:20b",
      localCompat: true,
      vision: false,
      reasoning: true,
    },
    [],
  );
  const model = customEndpointModel(endpoint, "gpt-oss:20b");
  expect(model.api).toBe("openai-completions");
  expect(model.provider).toBe("ollama");
  expect(model.baseUrl).toBe("http://192.168.1.10:11434/v1");
  expect(model.compat).toEqual(LOCAL_OPENAI_COMPAT);
  expect(model.input).toEqual(["text"]);
  const provider = createOpenAICompatibleProvider(endpoint);
  expect(provider.id).toBe("ollama");
  expect(provider.getModels().map((item) => item.id)).toEqual(["gpt-oss:20b"]);
});

test("local presets use LAN IPs and llama.cpp / vLLM ports", () => {
  expect(LOCAL_ENDPOINT_PRESETS.map((preset) => preset.name)).toEqual([
    "llama.cpp",
    "vLLM",
    "LM Studio",
    "Ollama",
  ]);
  expect(LOCAL_ENDPOINT_PRESETS[0]?.baseUrl).toBe("http://192.168.1.10:8080/v1");
  expect(LOCAL_ENDPOINT_PRESETS[1]?.baseUrl).toBe("http://192.168.1.10:8000/v1");
  for (const preset of LOCAL_ENDPOINT_PRESETS) {
    expect(isLoopbackUrl(preset.baseUrl)).toBe(false);
  }
});

test("registry lists and resolves a custom llama.cpp endpoint", () => {
  const endpoint = finalizeCustomEndpoint(
    {
      name: "llama.cpp",
      baseUrl: "http://192.168.1.10:8080/v1",
      models: "qwen2.5-coder",
      vision: false,
      reasoning: false,
    },
    [],
  );
  const registry = new ProviderRegistry(
    new PortableCredentialStore(null),
    () => ({}),
    new InMemoryModelsStore(),
    () => [endpoint],
  );
  expect(registry.descriptors().find((item) => item.id === "llama-cpp")).toMatchObject({
    id: "llama-cpp",
    name: "llama.cpp",
    hint: "http://192.168.1.10:8080/v1",
  });
  const model = registry.resolveModel("llama-cpp", "qwen2.5-coder");
  expect(model.api).toBe("openai-completions");
  expect(model.baseUrl).toBe("http://192.168.1.10:8080/v1");
  expect(model.compat).toEqual(LOCAL_OPENAI_COMPAT);
  expect(registry.getModels("llama-cpp").map((item) => item.id)).toEqual(["qwen2.5-coder"]);
});

test("probeOpenAIModels reads /models with an optional bearer token", async () => {
  const requests: Array<{ url: string; auth?: string | null }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    requests.push({ url: request.url, auth: request.headers.get("Authorization") });
    return Response.json({ data: [{ id: "llama3.1:8b" }, { id: "bad id" }] });
  }) as typeof fetch;
  try {
    await expect(probeOpenAIModels("http://192.168.1.10:11434", "sk-test")).resolves.toEqual([
      "llama3.1:8b",
    ]);
    expect(requests).toEqual([
      { url: "http://192.168.1.10:11434/v1/models", auth: "Bearer sk-test" },
    ]);
  } finally {
    globalThis.fetch = original;
  }
});

test("custom endpoint model limits drive the context window and clamp output", () => {
  const endpoint = finalizeCustomEndpoint(
    {
      name: "Adaption Labs",
      baseUrl: "https://api.prod.adaptionlabs.ai/api/v1",
      models: ["deepseek-v4.1-flash-1017", "qwen3.5-397b"],
      modelLimits: {
        "deepseek-v4.1-flash-1017": { contextWindow: 1_048_576, maxTokens: 1_048_576 },
        "qwen3.5-397b": { contextWindow: 131_072, maxTokens: 8_192 },
        "bad id": { contextWindow: 5 },
      } as never,
    },
    [],
  );
  expect(Object.keys(endpoint.modelLimits ?? {}).sort()).toEqual([
    "deepseek-v4.1-flash-1017",
    "qwen3.5-397b",
  ]);
  const deepseek = customEndpointModel(endpoint, "deepseek-v4.1-flash-1017");
  expect(deepseek.contextWindow).toBe(1_048_576);
  expect(deepseek.maxTokens).toBe(16_384);
  const qwen = customEndpointModel(endpoint, "qwen3.5-397b");
  expect(qwen.contextWindow).toBe(131_072);
  expect(qwen.maxTokens).toBe(8_192);
  const unknown = customEndpointModel(endpoint, "mystery-model");
  expect(unknown.contextWindow).toBe(128_000);
  expect(unknown.maxTokens).toBe(16_384);
});

test("model limits survive sanitizeCustomEndpoints and reject out-of-range windows", () => {
  const [safe] = sanitizeCustomEndpoints([
    {
      id: "lab",
      name: "Lab",
      baseUrl: "https://lab.example.test/v1",
      models: ["m1"],
      modelLimits: {
        m1: { contextWindow: 262_144, maxTokens: 32_768 },
        m2: { contextWindow: 10 },
        m3: { contextWindow: 40_000_000 },
      },
    },
  ]);
  expect(safe?.modelLimits).toEqual({ m1: { contextWindow: 262_144, maxTokens: 32_768 } });
});
