import { expect, test } from "vitest";
import { PortableCredentialStore } from "../src/platform/credentials.ts";
import {
  finalizeCustomEndpoint,
  parseOpenAIModelLimits,
} from "../src/providers/customEndpoints.ts";
import {
  createCustomModel,
  mergeCustomModels,
  sanitizeCustomModels,
  sanitizeModelId,
} from "../src/providers/customModels.ts";
import { ProviderRegistry } from "../src/providers/providerRegistry.ts";

test("accepts OpenRouter-style slugs and rejects junk", () => {
  expect(sanitizeModelId(" anthropic/claude-sonnet-4.6 ")).toBe("anthropic/claude-sonnet-4.6");
  expect(sanitizeModelId("openai/gpt-5.4:free")).toBe("openai/gpt-5.4:free");
  expect(sanitizeModelId("")).toBeUndefined();
  expect(sanitizeModelId("../secret")).toBeUndefined();
  expect(sanitizeModelId("https://evil")).toBeUndefined();
});

test("creates a streamable OpenRouter model from an id", () => {
  const model = createCustomModel("openrouter", "vendor/new-model-9");
  expect(model.id).toBe("vendor/new-model-9");
  expect(model.provider).toBe("openrouter");
  expect(model.api).toBe("openai-completions");
  expect(model.baseUrl).toBe("https://openrouter.ai/api/v1");
  expect(model.compat?.thinkingFormat).toBe("openrouter");
  expect(model.input.includes("text")).toBe(true);
});

test("puts custom ids ahead of the catalog without duplicating bundled ones", () => {
  const catalog = [
    {
      id: "openrouter/auto",
      name: "Auto",
      api: "openai-completions",
      provider: "openrouter",
      baseUrl: "https://openrouter.ai/api/v1",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1,
      maxTokens: 1,
    },
  ];
  const merged = mergeCustomModels(catalog as any, "openrouter", [
    "vendor/new",
    "openrouter/auto",
    "bad id",
  ]);
  expect(merged.map((model) => model.id)).toEqual(["vendor/new", "openrouter/auto"]);
});

test("drops invalid persisted custom models", () => {
  expect(sanitizeCustomModels({ openrouter: ["ok/model", "", 12] })).toEqual({
    openrouter: ["ok/model"],
  });
});

test("resolves custom endpoint models with their own limits or endpoint defaults", () => {
  const endpoint = finalizeCustomEndpoint(
    {
      name: "Test Endpoint",
      baseUrl: "https://models.example.test/v1",
      models: ["catalog-model"],
      modelLimits: {
        "catalog-model": { contextWindow: 8_192, maxTokens: 1_024 },
        "custom-model": { contextWindow: 32_768, maxTokens: 4_096 },
        "saved-custom-model": { contextWindow: 65_536, maxTokens: 8_192 },
      },
    },
    [],
  );
  const registry = new ProviderRegistry(
    new PortableCredentialStore(null),
    () => ({ [endpoint.id]: ["saved-custom-model"] }),
    undefined,
    () => [endpoint],
  );
  expect(registry.resolveModel(endpoint.id, "custom-model")).toMatchObject({
    contextWindow: 32_768,
    maxTokens: 4_096,
  });
  expect(registry.resolveModel(endpoint.id, "saved-custom-model")).toMatchObject({
    contextWindow: 65_536,
    maxTokens: 8_192,
  });
  expect(registry.resolveModel(endpoint.id, "default-model")).toMatchObject({
    contextWindow: 128_000,
    maxTokens: 16_384,
  });
});

test("parses validated context and output limits from OpenAI-compatible model rows", () => {
  const data = [
    { id: "invalid-window", context_window: -1 },
    { id: "malformed-window", context_window: { toString: "invalid" } },
    { id: "bad id", context_length: 4_096 },
    { id: "context-length", context_length: 32_768, max_output_tokens: 4_096 },
    { name: "max-context-length", max_context_length: "65536", max_tokens: 8_192 },
    { model: "context-window", context_window: 128_000, max_tokens: 10 },
    { id: "output-only", max_output_tokens: 4_096 },
  ];
  expect(parseOpenAIModelLimits({ data })).toEqual({
    "context-length": { contextWindow: 32_768, maxTokens: 4_096 },
    "max-context-length": { contextWindow: 65_536, maxTokens: 8_192 },
    "context-window": { contextWindow: 128_000 },
  });
  expect(parseOpenAIModelLimits({ models: data }, 1)).toEqual({
    "context-length": { contextWindow: 32_768, maxTokens: 4_096 },
  });
  expect(parseOpenAIModelLimits([{ id: "no-limit" }])).toBeUndefined();
});
