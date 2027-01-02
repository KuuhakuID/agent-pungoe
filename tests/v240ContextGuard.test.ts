import type { Message } from "@earendil-works/pi-ai";
import { convertMessages } from "@earendil-works/pi-ai/api/openai-completions";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { describe, expect, it } from "vitest";
import {
  calibrateEstimate,
  computeContextPlan,
  createResumeGuard,
  createTokenCalibrator,
  estimateMessageTokens,
  estimateTokens,
  fitMessagesToBudget,
  fitTextToBudget,
  isContextOverflowError,
  shouldProactivelyCompact,
  summarizeToolResults,
} from "../src/core/contextFitter";

function messageWithTokens(id: string, tokens: number) {
  const prefix = `${id}:`;
  return { role: "user", content: prefix + "x".repeat(tokens * 4 - prefix.length) };
}

function toolCall(id: string, name: string, args: Record<string, unknown> = {}) {
  return {
    id,
    type: "function",
    function: { name, arguments: JSON.stringify(args) },
  };
}

function expectNoToolOrphans(messages: any[]) {
  const useIds = new Set<string>();
  const resultIds: string[] = [];
  for (const message of messages) {
    for (const call of message.tool_calls ?? []) useIds.add(call.id);
    if (Array.isArray(message.content)) {
      for (const part of message.content) {
        if (part?.type === "tool_use" && typeof part.id === "string") useIds.add(part.id);
        if (part?.type === "tool_result" && typeof part.tool_use_id === "string") {
          resultIds.push(part.tool_use_id);
        }
      }
    }
    if (message.role === "tool" && typeof message.tool_call_id === "string") {
      resultIds.push(message.tool_call_id);
    }
  }
  for (const id of resultIds) {
    expect(useIds.has(id), `orphan tool_result without tool_use: ${id}`).toBe(true);
  }
}

function bigOutput(tail: string): string {
  return `${"x".repeat(2200)}\n${tail}`;
}

function openAiConversation(): any[] {
  return [
    { role: "system", content: "You are a careful agent." },
    { role: "user", content: "first question" },
    {
      role: "assistant",
      content: "running tests",
      tool_calls: [toolCall("call-1", "bash", { command: "npm test -- --run" })],
    },
    {
      role: "tool",
      tool_call_id: "call-1",
      content: bigOutput("last line exit code marker END"),
      exitCode: 1,
      id: "tool-log-1",
    },
    { role: "assistant", content: "the test run failed" },
    { role: "user", content: "second question" },
    {
      role: "assistant",
      content: "reading a file",
      tool_calls: [toolCall("call-2", "read_file", { path: "src/app.ts" })],
    },
    { role: "tool", tool_call_id: "call-2", content: "short output" },
    { role: "assistant", content: "looks good" },
    { role: "user", content: "third question" },
    { role: "assistant", content: "final summary" },
    { role: "user", content: "fourth question" },
  ];
}

function anthropicConversation(): any[] {
  return [
    { role: "system", content: "You are a careful agent." },
    { role: "user", content: "first question" },
    {
      role: "assistant",
      content: [
        { type: "text", text: "reading a file" },
        {
          type: "tool_use",
          id: "toolu_1",
          name: "read_file",
          input: { path: "src/core/contextFitter.ts" },
        },
      ],
    },
    {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "toolu_1",
          content: [{ type: "text", text: bigOutput("ANTHROPIC_TAIL_END") }],
        },
      ],
    },
    { role: "assistant", content: "read it" },
    { role: "user", content: "second question" },
    {
      role: "assistant",
      content: [
        { type: "tool_use", id: "toolu_2", name: "read_file", input: { path: "README.md" } },
      ],
    },
    {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "toolu_2",
          content: bigOutput("NEWEST_ANTHROPIC"),
        },
      ],
    },
    { role: "assistant", content: "done" },
    { role: "user", content: "third question" },
    { role: "assistant", content: "summary" },
    { role: "user", content: "fourth question" },
  ];
}

describe("token calibration", () => {
  it("clamps the pure factor to 0.5..2.5 and moves halfway from a previous factor", () => {
    expect(calibrateEstimate(1000, 2000)).toBe(2);
    expect(calibrateEstimate(1000, 200)).toBe(0.5);
    expect(calibrateEstimate(1000, 100_000)).toBe(2.5);
    expect(calibrateEstimate(1000, 1)).toBe(0.5);

    expect(calibrateEstimate(100, 200, 1)).toBe(1.5);
    expect(calibrateEstimate(100, 2000, 1)).toBe(2.5);
    expect(calibrateEstimate(100, 10, 0.5)).toBe(0.5);

    // Invalid observations fall back to the previous factor.
    expect(calibrateEstimate(0, 100, 1.25)).toBe(1.25);
    expect(calibrateEstimate(100, Number.NaN, 1.25)).toBe(1.25);
    expect(calibrateEstimate(100, -5, 1.25)).toBe(1.25);
    expect(calibrateEstimate(Number.POSITIVE_INFINITY, 100, 1.25)).toBe(1.25);
  });

  it("scales estimates with the learned factor, clamps drift, and falls back on bad input", () => {
    const calibrator = createTokenCalibrator();
    expect(calibrator.factor).toBe(1);
    expect(calibrator.estimate(1000)).toBe(1000);

    expect(calibrator.observe(1000, 2000)).toBe(1.5);
    expect(calibrator.factor).toBe(1.5);
    expect(calibrator.estimate(1000)).toBe(1500);
    expect(calibrator.estimate(3)).toBe(5); // ceil(4.5)

    // A provider anomaly is clamped to the upper bound.
    expect(calibrator.observe(1000, 10_000_000)).toBe(2.5);
    expect(calibrator.estimate(1000)).toBe(2500);

    // A tiny observation from the lower bound stays clamped at 0.5.
    const low = createTokenCalibrator(0.5);
    expect(low.observe(1000, 1)).toBe(0.5);
    expect(low.estimate(1000)).toBe(500);

    // Char-estimate fallback: unusable provider usage does not move the factor.
    expect(low.observe(1000, Number.NaN)).toBe(0.5);
    expect(low.observe(1000, 0)).toBe(0.5);
    expect(low.observe(Number.NaN, 100)).toBe(0.5);
    expect(low.estimate(1000)).toBe(500);

    // Initial values are clamped into the same band.
    expect(createTokenCalibrator(10).factor).toBe(2.5);
    expect(createTokenCalibrator(0.01).factor).toBe(0.5);
    expect(createTokenCalibrator(Number.NaN).factor).toBe(1);
  });
});

describe("context plan output reserve", () => {
  it("reports the reserve additively while keeping the legacy enumerable shape", () => {
    const plan = computeContextPlan(1_000);
    expect(plan.outputReserveTokens).toBe(250);
    expect(plan.safeInputTokens).toBe(750);
    expect(plan.warningTokens).toBe(637);
    expect(plan.compactTargetTokens).toBe(487);
    expect(Object.keys(plan)).toEqual(["safeInputTokens", "warningTokens", "compactTargetTokens"]);

    expect(computeContextPlan(1_000, 300).outputReserveTokens).toBe(250);
    expect(computeContextPlan(1_000, 300).safeInputTokens).toBe(750);
    expect(computeContextPlan(100_000).outputReserveTokens).toBe(4096);
    expect(computeContextPlan(0).outputReserveTokens).toBe(0);
    expect(computeContextPlan(100, -1).outputReserveTokens).toBe(0);
  });

  it.each([8192, 16384])("preserves hello with a 16K reserve in a %i window", (contextLimit) => {
    const plan = computeContextPlan(contextLimit, 16384);
    expect(plan.outputReserveTokens).toBe(contextLimit / 4);
    expect(plan.safeInputTokens).toBe(contextLimit * 0.75);
    const hello = { role: "user", content: "hello" };
    const fitted = fitMessagesToBudget([hello], { contextLimit, outputReserve: 16384 });
    expect(fitted.truncated).toBe(false);
    expect(fitted[0]).toBe(hello);
    expect(fitted[0].content).toBe("hello");
  });

  it("reserves a calibrated newest tail even with no budget left", () => {
    const options = { contextLimit: 512, outputReserve: 16384, tokenFactor: 2 };
    const newest = messageWithTokens("newest", 200);
    const fitted = fitMessagesToBudget([messageWithTokens("anchor", 400), newest], options);
    expect(fitted[1].content).toBe(newest.content.slice(-64 * 4));
    expect(fitted.estimatedTokens).toBe(800 + 128);
    const single = fitMessagesToBudget([{ role: "user", content: [fauxText("hello")] }], {
      ...options,
      compactAt: 0,
    });
    expect(single[0].content).toEqual([fauxText("hello")]);
  });

  it("leaves the capped reserve out of the fit budget", () => {
    const within = fitMessagesToBudget([messageWithTokens("a", 300), messageWithTokens("b", 450)], {
      contextLimit: 1000,
      outputReserve: 300,
      compactAt: 1,
    });
    expect(within.truncated).toBe(false);
    expect(within.estimatedTokens).toBe(750);

    const over = fitMessagesToBudget([messageWithTokens("a", 300), messageWithTokens("b", 451)], {
      contextLimit: 1000,
      outputReserve: 300,
      compactAt: 1,
    });
    expect(over.truncated).toBe(true);
    expect(over.estimatedTokens).toBe(750);
  });
});

describe("calibrated tokenFactor in fitMessagesToBudget", () => {
  it("scales both the fit decision and the reported token estimate", () => {
    const pair = [messageWithTokens("a", 30), messageWithTokens("b", 30)];

    const nominal = fitMessagesToBudget(pair, {
      contextLimit: 60,
      outputReserve: 0,
      compactAt: 1,
    });
    expect(nominal.truncated).toBe(false);
    expect(nominal.estimatedTokens).toBe(60);

    // 60 estimated tokens * 1.5 = 90 real tokens > 60 budget.
    const inflated = fitMessagesToBudget(pair, {
      contextLimit: 60,
      outputReserve: 0,
      compactAt: 1,
      tokenFactor: 1.5,
    });
    expect(inflated.truncated).toBe(true);
    expect(inflated.estimatedTokens).toBeLessThanOrEqual(60);
    // Anchor 30 * 1.5 = 45, leaving 15 real tokens => 10 estimated tokens of newest tail.
    expect(inflated[1].content).toBe(pair[1].content.slice(-40));

    // 60 estimated tokens * 0.5 = 30 real tokens: comfortably inside the budget.
    const deflated = fitMessagesToBudget(pair, {
      contextLimit: 60,
      outputReserve: 0,
      compactAt: 1,
      tokenFactor: 0.5,
    });
    expect(deflated.truncated).toBe(false);
    expect(deflated.estimatedTokens).toBe(30);
  });

  it("accepts the factor produced by a calibrator", () => {
    const calibrator = createTokenCalibrator();
    calibrator.observe(100, 200); // factor 1.5
    const pair = [messageWithTokens("a", 30), messageWithTokens("b", 30)];
    const fitted = fitMessagesToBudget(pair, {
      contextLimit: 60,
      outputReserve: 0,
      compactAt: 1,
      tokenFactor: calibrator.factor,
    });
    expect(fitted.truncated).toBe(true);
    expect(fitted.estimatedTokens).toBeLessThanOrEqual(60);

    // Invalid factors are ignored and behave like the default (1).
    const invalid = fitMessagesToBudget(pair, {
      contextLimit: 60,
      outputReserve: 0,
      compactAt: 1,
      tokenFactor: Number.NaN,
    });
    expect(invalid.truncated).toBe(false);
    expect(invalid.estimatedTokens).toBe(60);
  });
});

describe("native Pi context guard", () => {
  const user = { role: "user", content: "go", timestamp: 1 } as const;
  const newest = { role: "user", content: "hello", timestamp: 5 } as const;
  const call = fauxToolCall(
    "read",
    { path: "src/app.ts", query: "x".repeat(2400) },
    { id: "read-1" },
  );
  const assistant = fauxAssistantMessage(call, { stopReason: "toolUse", timestamp: 2 });
  const result = {
    role: "toolResult" as const,
    toolCallId: call.id,
    toolName: call.name,
    content: [fauxText("found")],
    isError: false,
    timestamp: 3,
  };
  const reply = fauxAssistantMessage("done", { timestamp: 4 });
  const options = { contextLimit: 512, outputReserve: 0, compactAt: 1 };

  function convert(messages: Message[]) {
    const model = { id: "test", api: "openai-completions", provider: "openai", input: ["text"] };
    return convertMessages(
      model as Parameters<typeof convertMessages>[0],
      normalizeContext({ messages }),
      {} as Parameters<typeof convertMessages>[2],
    );
  }

  it("drops a costly call and its cheap result together before real OpenAI conversion", () => {
    expect(estimateMessageTokens(assistant)).toBe(estimateTokens(JSON.stringify(call.arguments)));
    const fitted = fitMessagesToBudget([user, assistant, result, reply, newest], options);
    expect(fitted.elidedCount).toBe(2);
    expect(fitted).toEqual([
      user,
      {
        role: "user",
        timestamp: newest.timestamp,
        content: [fauxText("[context-guard: 2 older messages elided to fit context window]")],
      },
      reply,
      newest,
    ]);
    const wire = convert(fitted);
    expect(wire.map((message) => message.role)).toEqual(["user", "user", "assistant", "user"]);
    expect(wire[1].content).toEqual(fitted[1].content);
  });

  it("retains the whole pair when the newest result must be tail-trimmed", () => {
    const large = { ...result, content: [fauxText(bigOutput("RESULT_END"))] };
    const fitted = fitMessagesToBudget([user, reply, assistant, large], options);
    expect(fitted.elidedCount).toBe(1);
    expect(fitted[2]).toBe(assistant);
    expect(fitted[3]).toMatchObject({
      ...large,
      content: [fauxText(bigOutput("RESULT_END").slice(-512))],
    });
    const wire = convert(fitted);
    expect(wire.map((message) => message.role)).toEqual(["user", "user", "assistant", "tool"]);
    expect(wire[2]).toMatchObject({ tool_calls: [{ id: call.id }] });
    expect(wire[3]).toMatchObject({
      tool_call_id: call.id,
      content: expect.stringMatching(/RESULT_END$/),
    });
  });

  it("places the notice after an anchored call and result to avoid duplicate synthetic results", () => {
    const fitted = fitMessagesToBudget([assistant, result, reply, newest], options);
    expect(fitted.slice(0, 2)).toEqual([assistant, result]);
    const wire = convert(fitted);
    expect(wire.map((message) => message.role)).toEqual(["assistant", "tool", "user", "user"]);
    expect(wire[0]).toMatchObject({ tool_calls: [{ id: call.id }] });
    expect(wire[1]).toMatchObject({ tool_call_id: call.id, content: "found" });
  });

  it("keeps pending calls and trims only text, including text after an oversized call", () => {
    const pending = fauxAssistantMessage([call, fauxText(bigOutput("END"))]);
    const fitted = fitMessagesToBudget([user, reply, pending, newest], options);
    expect(fitted[2]).toBe(pending);
    expect(fitted[3]).toBe(newest);
    const tail = fitMessagesToBudget([pending], options);
    expect(tail[0].content[0]).toBe(call);
    expect(tail[0].content[1]).toEqual(fauxText(bigOutput("END").slice(-512)));
    expect(tail.estimatedTokens).toBe(estimateMessageTokens(assistant) + 128);
  });

  it("deducts argument cost before trimming text on either side of a call", () => {
    const text = fauxText(bigOutput("END"));
    const small = fauxToolCall("read", { path: "src/app.ts" }, { id: "small" });
    for (const parts of [
      [small, text],
      [text, small],
    ]) {
      const fitted = fitMessagesToBudget([fauxAssistantMessage(parts)], options);
      expect(fitted[0].content).toContain(small);
      expect(fitted.estimatedTokens).toBe(options.contextLimit);
    }
  });

  it("allows explicit notice formats with or without timestamps", () => {
    const filler = messageWithTokens("old", 600);
    const system = fitMessagesToBudget([user, filler, newest], {
      ...options,
      noticeFormat: "system",
    });
    expect(system[1].role).toBe("system");
    const pi = fitMessagesToBudget([filler, filler, filler], {
      ...options,
      noticeFormat: "pi-user",
    });
    expect(pi[1]).toMatchObject({ role: "user", timestamp: 0, content: [{ type: "text" }] });
  });

  it("preserves native receipt metadata, inputs, errors, recent results and pending calls", () => {
    const bash = fauxToolCall("shell", { command: "npm test" }, { id: "run" });
    const run = fauxAssistantMessage(bash);
    const old = { ...result, content: [fauxText(bigOutput("READ_END"))] };
    const failed = { ...old, toolCallId: bash.id, toolName: "bash", isError: true };
    const recent = { ...old, toolCallId: "recent" };
    const orphan = { ...old, toolCallId: "missing" };
    const pending = fauxAssistantMessage(fauxToolCall("read", {}, { id: "pending" }));
    const messages: Message[] = [
      user,
      assistant,
      old,
      run,
      failed,
      orphan,
      fauxAssistantMessage(fauxToolCall("read", {}, { id: "recent" })),
      recent,
      newest,
      pending,
    ];
    const out = summarizeToolResults(messages);
    expect(out[2]).toMatchObject({
      ...old,
      content: [{ type: "text", text: expect.stringContaining("path=src/app.ts") }],
    });
    expect(out[4]).toMatchObject({
      ...failed,
      content: [{ type: "text", text: expect.stringContaining("command=npm test") }],
    });
    const wire = convert(out.slice(0, 5));
    expect(wire[2].content).toContain("tool receipt: read | status=ok");
    expect(wire[4].content).toContain("tool receipt: bash | status=error");
    expect(wire[4].content).toContain("[full output: WorkLog]");
    expect(old.content[0].text).toBe(bigOutput("READ_END"));
    for (const index of [1, 3, 5, 6, 7, 9]) expect(out[index]).toBe(messages[index]);
    expect(summarizeToolResults(out, { minTokens: 1 })[4]).toBe(out[4]);
  });
});

describe("summarizeToolResults receipts", () => {
  it("replaces a big old OpenAI tool output with a compact receipt", () => {
    const input = openAiConversation();
    const snapshot = input.map((message) => JSON.stringify(message));
    const out = summarizeToolResults(input);

    expect(out).toHaveLength(input.length);
    // Input array and messages are never mutated.
    expect(input.map((message) => JSON.stringify(message))).toEqual(snapshot);

    const receipt = out[3].content as string;
    expect(out[3]).not.toBe(input[3]);
    expect(receipt).toContain("tool receipt: bash");
    expect(receipt).toContain("status=error");
    expect(receipt).toContain("command=npm test -- --run");
    expect(receipt).toContain("exit=1");
    expect(receipt).toContain("last line exit code marker END");
    expect(receipt).toContain("[full output: tool-log-1]");
    expect(estimateTokens(receipt)).toBeLessThan(estimateTokens(input[3].content));

    // System, assistant tool_use, recent, and small tool messages stay untouched.
    expect(out[0]).toBe(input[0]);
    expect(out[1]).toBe(input[1]);
    expect(out[2]).toBe(input[2]);
    expect(out[4]).toBe(input[4]);
    expect(out[7]).toBe(input[7]);
    expect(out[11]).toBe(input[11]);
    expect(out[7].content).toBe("short output");
  });

  it("summarizes a big old Anthropic content-part tool result, preserving its wrapper", () => {
    const input = anthropicConversation();
    const out = summarizeToolResults(input);

    expect(out[3]).not.toBe(input[3]);
    const part = out[3].content[0];
    expect(part.type).toBe("tool_result");
    expect(part.tool_use_id).toBe("toolu_1");
    expect(part.content).toEqual(expect.any(String));
    expect(part.content).toContain("tool receipt: read_file");
    expect(part.content).toContain("status=ok");
    expect(part.content).toContain("path=src/core/contextFitter.ts");
    expect(part.content).toContain("ANTHROPIC_TAIL_END");
    expect(part.content).toContain("[full output: WorkLog]");
    expect(part.tool_use_id).toBe(input[3].content[0].tool_use_id);

    // Assistant tool_use and other parts stay intact.
    expect(out[2]).toBe(input[2]);
    expect(out[2].content[1].id).toBe("toolu_1");

    // The newest tool result is untouched even with two user turns after it.
    expect(out[7]).toBe(input[7]);
    expect(out[7].content[0].content).toBe(input[7].content[0].content);

    // System and recent messages stay untouched.
    expect(out[0]).toBe(input[0]);
    expect(out[9]).toBe(input[9]);
    expect(out[11]).toBe(input[11]);

    // Receipts are idempotent: a second pass leaves already-summarized messages alone.
    const again = summarizeToolResults(out);
    expect(again[3]).toBe(out[3]);
  });

  it("only summarizes results older than two turns and above the token threshold", () => {
    // Same shape, but the eligible old tool result is small: below the default minTokens.
    const smallConversation = openAiConversation();
    smallConversation[3] = { ...smallConversation[3], content: "just a short line" };
    const small = summarizeToolResults(smallConversation);
    expect(small[3]).toBe(smallConversation[3]);
    expect(small[3].content).toBe("just a short line");

    // A huge tool result with only one user/tool turn after it is still within the newest 2 turns.
    const fresh: any[] = [
      { role: "user", content: "go" },
      { role: "assistant", content: "calling", tool_calls: [toolCall("c1", "bash")] },
      { role: "tool", tool_call_id: "c1", content: bigOutput("FRESH_TAIL"), id: "fresh-log" },
      { role: "user", content: "next" },
    ];
    const freshOut = summarizeToolResults(fresh);
    expect(freshOut[2]).toBe(fresh[2]);
    expect(freshOut[2].content).toBe(fresh[2].content);

    // The newest tool result is never rewritten even when two user turns follow it.
    const trailed: any[] = [
      { role: "user", content: "go" },
      { role: "assistant", content: "calling", tool_calls: [toolCall("c2", "bash")] },
      { role: "tool", tool_call_id: "c2", content: bigOutput("NEWEST_TAIL"), id: "newest-log" },
      { role: "user", content: "thanks" },
      { role: "user", content: "one more" },
    ];
    const trailedOut = summarizeToolResults(trailed);
    expect(trailedOut[2]).toBe(trailed[2]);
    expect(trailedOut[2].content).toBe(trailed[2].content);

    // Explicit options can relax the window; preserveRecentMessages still protects the tail.
    // Here the target has exactly one turn after it but is NOT the newest tool result.
    const relaxable: any[] = [
      { role: "user", content: "go" },
      { role: "assistant", content: "calling", tool_calls: [toolCall("r1", "bash")] },
      { role: "tool", tool_call_id: "r1", content: bigOutput("TARGET_TAIL"), id: "target-log" },
      { role: "assistant", content: "calling", tool_calls: [toolCall("r2", "bash")] },
      { role: "tool", tool_call_id: "r2", content: bigOutput("NEWER_TAIL"), id: "newer-log" },
    ];
    const stillRecent = summarizeToolResults(relaxable);
    expect(stillRecent[2]).toBe(relaxable[2]);

    const relaxed = summarizeToolResults(relaxable, { olderThanTurns: 1, minTokens: 10 });
    expect(relaxed[2]).not.toBe(relaxable[2]);
    expect(relaxed[2].content).toContain("tool receipt: bash");
    expect(relaxed[2].content).toContain("[full output: target-log]");
    const preserved = summarizeToolResults(relaxable, {
      olderThanTurns: 1,
      minTokens: 10,
      preserveRecentMessages: 3,
    });
    expect(preserved[2]).toBe(relaxable[2]);

    // A custom label is used when the message has no id.
    const labelled = summarizeToolResults(anthropicConversation(), {
      fullOutputLabel: "WorkLog#42",
    });
    expect(labelled[3].content[0].content).toContain("[full output: WorkLog#42]");
  });

  it("never touches system messages, the newest tool result, or unfinished tool pairs", () => {
    const huge = "q".repeat(3000);
    const messages: any[] = [
      { role: "system", content: huge },
      { role: "user", content: "u1" },
      { role: "assistant", content: "calling", tool_calls: [toolCall("done-1", "bash")] },
      { role: "tool", tool_call_id: "done-1", content: huge }, // old matched pair -> receipt
      { role: "tool", tool_call_id: "orphan-1", content: huge }, // no preceding tool_use
      {
        role: "assistant",
        content: "pending",
        tool_calls: [toolCall("pending-1", "bash")], // no tool_result at all
      },
      { role: "user", content: "u2" },
      { role: "assistant", content: "calling", tool_calls: [toolCall("done-2", "bash")] },
      { role: "tool", tool_call_id: "done-2", content: huge }, // newest tool result
      { role: "user", content: "u3" },
      { role: "user", content: "u4" },
    ];
    const out = summarizeToolResults(messages);

    expect(out[0]).toBe(messages[0]); // system, even though huge and old
    expect(out[2]).toBe(messages[2]); // assistant tool_use untouched
    expect(out[3]).not.toBe(messages[3]); // completed old pair summarized
    expect(out[3].content).toContain("tool receipt: bash");
    expect(out[4]).toBe(messages[4]); // orphan tool_result untouched
    expect(out[4].content).toBe(huge);
    expect(out[5]).toBe(messages[5]); // pending tool_use untouched
    expect(out[5].tool_calls[0].id).toBe("pending-1");
    expect(out[8]).toBe(messages[8]); // newest tool result untouched
    expect(out[8].content).toBe(huge);
    expect(out[9]).toBe(messages[9]);
    expect(out[10]).toBe(messages[10]);

    // Anthropic-style orphan tool_result (no preceding tool_use) stays untouched too.
    const anthropicOrphan: any = {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "missing-use", content: huge }],
    };
    const withOrphan: any[] = [
      { role: "user", content: "u1" },
      { role: "assistant", content: "calling", tool_calls: [toolCall("a1", "bash")] },
      { role: "tool", tool_call_id: "a1", content: "small" },
      { role: "user", content: "u2" },
      anthropicOrphan,
      { role: "user", content: "u3" },
      { role: "user", content: "u4" },
    ];
    const orphanOut = summarizeToolResults(withOrphan);
    expect(orphanOut[4]).toBe(anthropicOrphan);
  });
});

describe("tool-pair safe pruning in fitMessagesToBudget", () => {
  it("keeps the newest OpenAI tool result paired with its assistant tool_calls", () => {
    const anchor = messageWithTokens("anchor", 10);
    const old1 = messageWithTokens("old1", 10);
    const old2 = messageWithTokens("old2", 10);
    const assistantCall = {
      role: "assistant",
      content: "call",
      tool_calls: [toolCall("call-1", "bash", { command: "npm test" })],
    };
    const toolResult = {
      role: "tool",
      tool_call_id: "call-1",
      content: messageWithTokens("result", 60).content,
    };
    const messages: any[] = [anchor, old1, old2, assistantCall, toolResult];
    const fitted = fitMessagesToBudget(messages, {
      contextLimit: 40,
      outputReserve: 0,
      compactAt: 1,
    });

    expect(fitted.truncated).toBe(true);
    expect(fitted.estimatedTokens).toBeLessThanOrEqual(40);
    expectNoToolOrphans(fitted);

    const keptAssistant = fitted.find((message: any) => message.role === "assistant");
    const keptTool = fitted.find((message: any) => message.role === "tool");
    expect(keptAssistant?.tool_calls?.[0]?.id).toBe("call-1");
    expect(keptTool?.tool_call_id).toBe("call-1");

    // Newest message is kept; only its text was trimmed, the tool-call structure survives.
    const newest = fitted[fitted.length - 1] as any;
    expect(newest.role).toBe("tool");
    expect(newest.tool_call_id).toBe("call-1");
    expect(newest.content.length).toBeLessThan(toolResult.content.length);

    // The elision took the old filler, not the call/result pair.
    expect(fitted.some((message: any) => message.content === old1.content)).toBe(false);
    expect(fitted.some((message: any) => message.content === old2.content)).toBe(false);
    expect(fitted.elidedCount).toBe(2);
    expect(fitted[0]).toBe(anchor);
  });

  it("removes an old assistant tool_calls together with its matching tool result", () => {
    const anchor = messageWithTokens("anchor", 10);
    const assistantCall = {
      role: "assistant",
      content: "call",
      tool_calls: [toolCall("old-call", "bash")],
    };
    const toolResult = {
      role: "tool",
      tool_call_id: "old-call",
      content: messageWithTokens("result", 10).content,
    };
    const filler = messageWithTokens("filler", 10);
    const newest = messageWithTokens("newest", 10);
    const messages: any[] = [anchor, assistantCall, toolResult, filler, newest];
    const fitted = fitMessagesToBudget(messages, {
      contextLimit: 40,
      outputReserve: 0,
      compactAt: 1,
    });

    expect(fitted.some((message: any) => message.tool_call_id === "old-call")).toBe(false);
    expect(
      fitted.some((message: any) =>
        (message.tool_calls ?? []).some((call: any) => call.id === "old-call"),
      ),
    ).toBe(false);
    expectNoToolOrphans(fitted);
    expect(fitted[fitted.length - 1]).toBe(newest);
    expect(fitted.elidedCount).toBe(3);
    expect(fitted.estimatedTokens).toBeLessThanOrEqual(40);
  });

  it("keeps the newest Anthropic tool_result paired with its tool_use", () => {
    const anchor = messageWithTokens("anchor", 10);
    const old = messageWithTokens("old", 10);
    const assistantCall = {
      role: "assistant",
      content: [
        { type: "tool_use", id: "toolu_1", name: "read_file", input: { path: "src/a.ts" } },
      ],
    };
    const resultPart = {
      type: "tool_result",
      tool_use_id: "toolu_1",
      content: messageWithTokens("result", 60).content,
    };
    const toolResultMessage = { role: "user", content: [resultPart] };
    const messages: any[] = [anchor, old, assistantCall, toolResultMessage];
    const fitted = fitMessagesToBudget(messages, {
      contextLimit: 40,
      outputReserve: 0,
      compactAt: 1,
    });

    expect(fitted.estimatedTokens).toBeLessThanOrEqual(40);
    expectNoToolOrphans(fitted);

    const keptAssistant = fitted.find(
      (message: any) =>
        Array.isArray(message.content) &&
        message.content.some((part: any) => part.type === "tool_use"),
    ) as any;
    const keptResult = fitted.find(
      (message: any) =>
        Array.isArray(message.content) &&
        message.content.some((part: any) => part.type === "tool_result"),
    ) as any;
    expect(keptAssistant?.content[0].id).toBe("toolu_1");
    expect(keptResult?.content[0].tool_use_id).toBe("toolu_1");

    // Newest message trimmed only its text; the tool_result wrapper and its id survive.
    const newestPart = (fitted[fitted.length - 1] as any).content[0];
    expect(newestPart.type).toBe("tool_result");
    expect(newestPart.tool_use_id).toBe("toolu_1");
    expect(newestPart.content.length).toBeLessThan(resultPart.content.length);
    expect(fitted.elidedCount).toBe(1);
  });

  it("keeps every tool_use and tool_result together when one message holds several results", () => {
    const assistant = {
      role: "assistant",
      content: [
        { type: "tool_use", id: "toolu_a", name: "read_file", input: {} },
        { type: "tool_use", id: "toolu_b", name: "read_file", input: {} },
      ],
    };
    const resultMessage = {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "toolu_a",
          content: messageWithTokens("a", 40).content,
        },
        {
          type: "tool_result",
          tool_use_id: "toolu_b",
          content: messageWithTokens("b", 40).content,
        },
      ],
    };
    const messages: any[] = [messageWithTokens("anchor", 10), assistant, resultMessage];
    const fitted = fitMessagesToBudget(messages, {
      contextLimit: 60,
      outputReserve: 0,
      compactAt: 1,
    });

    expectNoToolOrphans(fitted);
    const useMessage = fitted.find(
      (message: any) =>
        Array.isArray(message.content) &&
        message.content.some((part: any) => part.type === "tool_use"),
    ) as any;
    const result = fitted.find(
      (message: any) =>
        Array.isArray(message.content) &&
        message.content.some((part: any) => part.type === "tool_result"),
    ) as any;
    expect(useMessage?.content.map((part: any) => part.id)).toEqual(["toolu_a", "toolu_b"]);
    expect(result?.content.map((part: any) => part.tool_use_id)).toEqual(["toolu_a", "toolu_b"]);
    expect(fitted.estimatedTokens).toBeLessThanOrEqual(60);
  });

  it("never elides system messages in the middle of the conversation", () => {
    const anchor = messageWithTokens("anchor", 10);
    const middleSystem = { role: "system", content: "keep me" };
    const old = messageWithTokens("old", 20);
    const newest = messageWithTokens("newest", 10);
    const fitted = fitMessagesToBudget([anchor, middleSystem, old, newest], {
      contextLimit: 38,
      outputReserve: 0,
      compactAt: 1,
    });

    expect(fitted).toHaveLength(4);
    expect(fitted[0]).toBe(anchor);
    expect(fitted[1].role).toBe("system");
    expect(fitted[2]).toBe(middleSystem);
    expect(fitted[3]).toBe(newest);
    expect(fitted.elidedCount).toBe(1);
  });

  it("never elides an unfinished (pending) tool_use message", () => {
    const anchor = messageWithTokens("anchor", 10);
    const old = messageWithTokens("old", 10);
    const pendingCall = {
      role: "assistant",
      content: "call",
      tool_calls: [toolCall("pending-call", "bash")],
    };
    const filler = messageWithTokens("filler", 10);
    const newest = messageWithTokens("newest", 10);
    const messages: any[] = [anchor, old, pendingCall, filler, newest];
    const fitted = fitMessagesToBudget(messages, {
      contextLimit: 30,
      outputReserve: 0,
      compactAt: 1,
    });

    const keptPending = fitted.find(
      (message: any) =>
        Array.isArray(message.tool_calls) &&
        message.tool_calls.some((call: any) => call.id === "pending-call"),
    ) as any;
    expect(keptPending).toBe(pendingCall);
    expect(fitted[0]).toBe(anchor);
    expect(fitted[fitted.length - 1]).not.toBe(newest);
    expect(fitted.estimatedTokens).toBeLessThanOrEqual(30);
    expect(fitted.elidedCount).toBe(2);
    expect(fitted.some((message: any) => message.content === old.content)).toBe(false);
    expect(fitted.some((message: any) => message.content === filler.content)).toBe(false);
  });

  it("elides an old orphan tool_result instead of carrying it into the fitted list", () => {
    const anchor = messageWithTokens("anchor", 10);
    const orphan = {
      role: "tool",
      tool_call_id: "no-such-call",
      content: messageWithTokens("orphan", 20).content,
    };
    const filler = messageWithTokens("filler", 10);
    const newest = messageWithTokens("newest", 10);
    const messages: any[] = [anchor, orphan, filler, newest];
    const fitted = fitMessagesToBudget(messages, {
      contextLimit: 36,
      outputReserve: 0,
      compactAt: 1,
    });

    expect(fitted.some((message: any) => message.tool_call_id === "no-such-call")).toBe(false);
    expectNoToolOrphans(fitted);
    expect(fitted[fitted.length - 1]).toBe(newest);
    expect(fitted.estimatedTokens).toBeLessThanOrEqual(36);
  });

  it("tail-trims the newest message only in text and never drops tool-call structures", () => {
    const assistant = {
      role: "assistant",
      content: "a".repeat(400),
      tool_calls: [toolCall("call-x", "bash", { command: "ls" })],
    };
    const fittedAssistant = fitMessagesToBudget([assistant], {
      contextLimit: 5,
      outputReserve: 0,
      compactAt: 1,
    });
    expect(fittedAssistant).toHaveLength(1);
    expect(fittedAssistant.truncated).toBe(true);
    expect(fittedAssistant[0].tool_calls).toEqual(assistant.tool_calls);
    expect(fittedAssistant[0].content).toHaveLength(20);
    expect(fittedAssistant.estimatedTokens).toBeLessThanOrEqual(5);

    const partsMessage = {
      role: "assistant",
      content: [
        { type: "tool_use", id: "toolu_9", name: "read_file", input: { path: "a.ts" } },
        { type: "text", text: "b".repeat(400) },
      ],
    };
    const parts = fitMessagesToBudget([partsMessage], {
      contextLimit: 6,
      outputReserve: 0,
      compactAt: 1,
    });
    const fittedParts = (parts[0] as any).content;
    expect(fittedParts[0]).toBe(partsMessage.content[0]);
    expect(fittedParts[1].type).toBe("text");
    expect(fittedParts[1].text.length).toBeLessThan(400);
    expect(parts.estimatedTokens).toBeLessThanOrEqual(6);

    const resultMessage = {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "toolu_9",
          content: [{ type: "text", text: "c".repeat(400) }],
        },
      ],
    };
    const result = fitMessagesToBudget([resultMessage], {
      contextLimit: 5,
      outputReserve: 0,
      compactAt: 1,
    });
    const fittedPart = (result[0] as any).content[0];
    expect(fittedPart.type).toBe("tool_result");
    expect(fittedPart.tool_use_id).toBe("toolu_9");
    expect(fittedPart.content[0].text.length).toBeLessThan(400);
    expect(estimateMessageTokens(result[0])).toBeLessThanOrEqual(5);
  });
});

describe("existing context guard exports stay unchanged", () => {
  it("keeps estimate, fit, compact, overflow, and resume guard behavior", () => {
    expect(estimateTokens("hello world")).toBe(3);
    expect(estimateMessageTokens({ role: "user", content: "hello world" })).toBe(3);
    expect(fitTextToBudget("abcdefgh", 1, "tail")).toEqual({
      text: "efgh",
      truncated: true,
      estimatedTokens: 1,
    });
    expect(shouldProactivelyCompact(7200, 10_000, 0)).toBe(true);
    expect(shouldProactivelyCompact(7199, 10_000, 0)).toBe(false);
    expect(isContextOverflowError("maximum context length exceeded")).toBe(true);
    expect(isContextOverflowError("rate limit exceeded")).toBe(false);

    // createResumeGuard still defaults to maxResumes = 3.
    const guard = createResumeGuard();
    expect(guard.remaining(0)).toBe(3);
    expect(guard.recordResume(0)).toBe(true);
    expect(guard.recordResume(1)).toBe(true);
    expect(guard.recordResume(2)).toBe(true);
    expect(guard.recordResume(3)).toBe(false);
    expect(guard.resumes).toBe(3);
  });

  it("keeps canonical fit and plan outputs intact when no new options are used", () => {
    expect(fitTextToBudget("hello", 2)).toEqual({
      text: "hello",
      truncated: false,
      estimatedTokens: 2,
    });
    expect(computeContextPlan(1_000)).toMatchObject({
      safeInputTokens: 750,
      warningTokens: 637,
      compactTargetTokens: 487,
    });

    const messages = [messageWithTokens("a", 10), messageWithTokens("b", 10)];
    const fitted = fitMessagesToBudget(messages, {
      contextLimit: 100,
      outputReserve: 0,
      compactAt: 1,
    });
    expect(fitted.truncated).toBe(false);
    expect(fitted.estimatedTokens).toBe(20);
    expect(fitted.elidedCount).toBe(0);
    expect(fitted.messages).toBe(fitted);
    expect(fitted[0]).toBe(messages[0]);
    expect(fitted[1]).toBe(messages[1]);

    const empty = fitMessagesToBudget([], { contextLimit: 100 });
    expect(empty).toEqual([]);
    expect(empty.messages).toBe(empty);
    expect(empty.truncated).toBe(false);
  });
});
