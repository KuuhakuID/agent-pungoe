import { convertMessages } from "@earendil-works/pi-ai/api/openai-completions";
import {
  fauxAssistantMessage,
  fauxThinking,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { customEndpointModel, finalizeCustomEndpoint } from "../src/providers/customEndpoints";
import { describe, expect, it } from "vitest";
import {
  restoreThinkingSignatures,
  applyInterleavedThinking,
  reasoningOfContent,
  splitThinkBlocks,
} from "../src/core/interleavedThinking";
import {
  closeUnbalanced,
  coerceBySchema,
  extractXmlToolCall,
  parseLooseJson,
  repairToolArguments,
  stripTrailingCommas,
} from "../src/core/toolCallRepair";
import { SOVEREIGN_SECTION } from "../src/core/promptCache";

describe("Interleaved thinking codec", () => {
  it("splits inline <think> blocks out of text", () => {
    const { thinking, text } = splitThinkBlocks("before <think>deep\nthought</think> after");
    expect(thinking).toEqual(["deep\nthought"]);
    expect(text).toBe("before  after");
  });

  it("extracts pi-ai thinking blocks in order, including between tool calls", () => {
    const reasoning = reasoningOfContent([
      { type: "thinking", thinking: "first" },
      { type: "toolCall", id: "1", name: "read", arguments: {} },
      { type: "thinking", thinking: "second" },
      { type: "text", text: "<think>inline</think>answer" },
    ]);
    expect(reasoning).toEqual(["first", "second", "inline"]);
  });

  it("replays reasoning_content verbatim on assistant messages and strips <think>", () => {
    const payload = {
      model: "deepseek-chat",
      messages: [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "plan: read files" },
            { type: "text", text: "<think>hidden</think>Let me read." },
            { type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } },
          ],
          tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }],
        },
        { role: "tool", tool_call_id: "c1", content: "file body" },
      ],
    };
    const out = applyInterleavedThinking(payload) as typeof payload;
    const assistant = out.messages[1] as unknown as Record<string, unknown>;
    expect(assistant.reasoning_content).toBe("plan: read files\n\nhidden");
    const content = assistant.content as Array<Record<string, unknown>>;
    expect(content[1]!.text).toBe("Let me read.");
    // tool result untouched, order preserved
    expect(out.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool"]);
  });

  it("is idempotent and leaves non-assistant messages alone", () => {
    const payload = {
      messages: [
        { role: "user", content: "<think>not reasoning</think>hi" },
        {
          role: "assistant",
          content: [{ type: "thinking", thinking: "t" }],
          reasoning_content: "already set",
        },
      ],
    };
    const once = applyInterleavedThinking(payload) as typeof payload;
    const twice = applyInterleavedThinking(structuredClone(once)) as typeof payload;
    expect(twice.messages[0]!.content).toBe("<think>not reasoning</think>hi");
    expect((twice.messages[1] as Record<string, unknown>).reasoning_content).toBe("already set");
  });
});

describe("Tool-call repair", () => {
  it("strips trailing commas and closes unbalanced JSON", () => {
    expect(stripTrailingCommas('{"a":1,}')).toBe('{"a":1}');
    expect(closeUnbalanced('{"a":[1,2')).toBe('{"a":[1,2]}');
    expect(parseLooseJson('{"a":1,}')).toEqual({ a: 1 });
    expect(parseLooseJson('{"a":{"b":2}')).toEqual({ a: { b: 2 } });
  });

  it("extracts Hermes/XML tool-call envelopes", () => {
    expect(
      extractXmlToolCall('<tool_call>{"name":"read","arguments":{"path":"x.ts"}}</tool_call>'),
    ).toEqual({ path: "x.ts" });
    expect(extractXmlToolCall('<tool_call name="read">{"path":"y.ts",}</tool_call>')).toEqual({
      path: "y.ts",
    });
    expect(extractXmlToolCall("no tool call here")).toBeUndefined();
  });

  it("coerces primitive types against the schema hint", () => {
    const schema = {
      properties: { limit: "number", flag: "boolean", path: "string", count: "number" },
    };
    const coerced = coerceBySchema({ limit: "42", flag: "true", path: 7, count: "abc" }, schema);
    expect(coerced).toEqual({ limit: 42, flag: true, path: "7", count: "abc" });
  });

  it("parses stringified objects and arrays", () => {
    expect(repairToolArguments('{"path":"a.ts","offset":3,}')).toEqual({
      path: "a.ts",
      offset: 3,
    });
    expect(repairToolArguments('["a","b"]', { properties: { items: "array" } })).toBeUndefined(); // top-level array is not an arguments object
    expect(repairToolArguments({ items: '["a","b"]' }, { properties: { items: "array" } })).toEqual(
      { items: ["a", "b"] },
    );
  });

  it("returns the same object when nothing needs repair", () => {
    const args = { path: "a.ts", limit: 5 };
    const schema = { properties: { limit: "number", path: "string" } };
    expect(repairToolArguments(args, schema)).toBe(args);
  });

  it("gives up gracefully on unrepairable input", () => {
    expect(repairToolArguments(42)).toBeUndefined();
    expect(repairToolArguments(null)).toBeUndefined();
    expect(repairToolArguments("not json at all {{{")).toBeUndefined();
  });
});

describe("Prompt cache section", () => {
  it("uses the stable section name", () => {
    expect(SOVEREIGN_SECTION).toBe("sovereign_static");
  });
});

it("restores unsigned thinking before real pi-ai completions conversion, preserving null and tool calls", () => {
  const model = customEndpointModel(
    finalizeCustomEndpoint(
      {
        name: "Gateway",
        baseUrl: "https://gateway.test/v1",
        models: ["deepseek-chat"],
      },
      [],
    ),
    "deepseek-chat",
  );
  const assistant = {
    ...fauxAssistantMessage([fauxThinking("  exact\n"), fauxToolCall("read", {}, { id: "c1" })]),
    provider: model.provider,
    api: model.api,
    model: model.id,
  };
  const convert = (messages: (typeof assistant)[]) =>
    convertMessages(model, { messages }, {} as never);
  expect(convert([assistant])[0]).not.toHaveProperty("reasoning_content");
  const messages = convert(restoreThinkingSignatures([assistant]) as (typeof assistant)[]);
  applyInterleavedThinking({ messages });
  expect(messages[0]).toMatchObject({
    content: null,
    reasoning_content: "  exact\n",
    tool_calls: [{ id: "c1" }],
  });
  expect(assistant.content[0]).not.toHaveProperty("thinkingSignature");
  const inline = convert([
    { ...assistant, content: [{ type: "text", text: "<think> raw </think>reply" }] },
  ]);
  applyInterleavedThinking({ messages: inline });
  expect(inline[0]).toMatchObject({ content: "reply", reasoning_content: " raw " });
  const native = { ...assistant, api: "anthropic-messages" };
  expect(restoreThinkingSignatures([native])[0]).toBe(native);
});

it.each(["reasoning_content", "reasoning", "reasoning_text"])(
  "keeps existing %s and standard string content",
  (field) => {
    const message = {
      role: "assistant",
      content: "<think>plan</think>answer",
      [field]: "original",
    };
    applyInterleavedThinking({ messages: [message] });
    expect(message).toEqual({ role: "assistant", content: "answer", [field]: "original" });
  },
);

it("handles a truncated leading think block without eating literal tags in prose", () => {
  const messages = ["<think>pending", "Use <think> here", "  literal  "].map((content) => ({
    role: "assistant",
    content,
  }));
  applyInterleavedThinking({ messages });
  expect(messages[0]).toMatchObject({ content: "", reasoning_content: "pending" });
  expect(messages.slice(1).map((m) => m.content)).toEqual(["Use <think> here", "  literal  "]);
});

it("strips gateway Unicode tags before JSON and XML parsing only", () => {
  const tags = "\u{E0000}" + "\u{E0061}".repeat(24) + "\u{E007F}";
  const value = "Halo 👩‍💻 中文";
  const json = `{${tags}"text":"${value}${tags}"}`;
  expect(parseLooseJson(json)).toEqual({ text: value });
  expect(repairToolArguments(`<tool_${tags}call>{"arguments":${json}}</tool_call>`)).toEqual({
    text: value,
  });
});
