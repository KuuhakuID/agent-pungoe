import { describe, expect, it } from "vitest";
import { parseCustomHeaders, parseModelIdList } from "../src/providers/customEndpoints";
import {
  OPENCODE_ZEN_BASE_URL,
  OPENCODE_ZEN_PROVIDER_ID,
  freeZenModels,
  isZenFreeModel,
  zenEndpoint,
} from "../src/opencode/zen";
import { buildOpenCodeConfig } from "../src/opencode/runtime";

describe("OpenCode Zen free-tier catalog", () => {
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
