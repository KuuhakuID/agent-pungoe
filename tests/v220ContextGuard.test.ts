import { describe, expect, it } from "vitest";
import {
  createResumeGuard,
  estimateMessageTokens,
  estimateTokens,
  fitMessagesToBudget,
  isContextOverflowError,
  shouldProactivelyCompact,
} from "../src/core/contextFitter";

describe("Unicode-aware estimateTokens", () => {
  it("uses ASCII density for ASCII text and Indonesian prose", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("abcde")).toBe(2);
    expect(estimateTokens("hello world")).toBe(3);
    expect(estimateTokens("Selamat pagi, dunia!")).toBe(5);
  });

  it("counts CJK, accented Latin, and emoji as wide tokens", () => {
    expect(estimateTokens("你好世界")).toBe(4);
    expect(estimateTokens("ab你好")).toBe(3);
    expect(estimateTokens("résumé")).toBe(3);
    expect(estimateTokens("😀")).toBe(2);
    expect(estimateTokens("a😀")).toBe(3);
    expect(estimateTokens("😀😀")).toBe(4);
  });
});

describe("estimateMessageTokens", () => {
  it("measures string content, content arrays, nested content, and fallbacks", () => {
    expect(estimateMessageTokens("hello world")).toBe(3);
    expect(estimateMessageTokens({ role: "user", content: "hello world" })).toBe(3);
    expect(estimateMessageTokens({ content: [{ type: "text", text: "你好" }] })).toBe(2);
    expect(estimateMessageTokens({ content: ["abcd", { text: "abcde" }] })).toBe(3);
    expect(estimateMessageTokens({ content: { thinking: "abcd" } })).toBe(1);
    expect(estimateMessageTokens({ content: { content: [{ text: "abcdefgh" }] } })).toBe(2);
    expect(
      estimateMessageTokens({
        content: [{ type: "tool_result", content: [{ type: "text", text: "abcd" }] }],
      }),
    ).toBe(1);
    expect(estimateMessageTokens({ text: "abcdefgh" })).toBe(2);
    expect(estimateMessageTokens({ content: { foo: "bar" } })).toBe(4);
    expect(estimateMessageTokens({ role: "assistant" })).toBe(0);
    expect(estimateMessageTokens({ content: 42 })).toBe(0);
    expect(estimateMessageTokens({ content: [null, 5, { foo: "bar" }] })).toBe(0);
    expect(estimateMessageTokens(null)).toBe(0);
    expect(estimateMessageTokens(123)).toBe(0);
  });
});

function messageWithTokens(id: string, tokens: number) {
  const prefix = `${id}:`;
  return { role: "user", content: prefix + "x".repeat(tokens * 4 - prefix.length) };
}

describe("fitMessagesToBudget", () => {
  it("returns empty and already-fitting lists untouched", () => {
    const empty = fitMessagesToBudget([], { contextLimit: 100 });
    expect(empty).toEqual([]);
    expect(empty.messages).toBe(empty);
    expect(empty.truncated).toBe(false);
    expect(empty.estimatedTokens).toBe(0);
    expect(empty.elidedCount).toBe(0);

    const anchor = messageWithTokens("anchor", 10);
    const newest = messageWithTokens("newest", 10);
    const kept = fitMessagesToBudget([anchor, newest], {
      contextLimit: 100,
      outputReserve: 0,
      compactAt: 1,
    });
    expect(kept.truncated).toBe(false);
    expect(kept.estimatedTokens).toBe(20);
    expect(kept.elidedCount).toBe(0);
    expect(kept[0]).toBe(anchor);
    expect(kept[1]).toBe(newest);
    expect(kept.messages).toBe(kept);
  });

  it("applies outputReserve and compactAt when computing the budget", () => {
    const options = { contextLimit: 1000, outputReserve: 100, compactAt: 0.5 };
    const within = fitMessagesToBudget(
      [messageWithTokens("a", 225), messageWithTokens("b", 225)],
      options,
    );
    expect(within.truncated).toBe(false);
    expect(within.estimatedTokens).toBe(450);

    const over = fitMessagesToBudget(
      [messageWithTokens("a", 225), messageWithTokens("b", 226)],
      options,
    );
    expect(over.truncated).toBe(true);
  });

  it("preserves the anchor and newest turns with an elision marker", () => {
    const anchor = messageWithTokens("anchor", 20);
    const older = messageWithTokens("old", 20);
    const recent = messageWithTokens("m3", 20);
    const newest = messageWithTokens("newest", 20);
    const messages = [anchor, older, recent, newest];
    const fitted = fitMessagesToBudget(messages, {
      contextLimit: 76,
      outputReserve: 0,
      compactAt: 1,
    });

    expect(messages).toHaveLength(4);
    expect(fitted).toHaveLength(4);
    expect(fitted.truncated).toBe(true);
    expect(fitted.elidedCount).toBe(1);
    expect(fitted.elided).toBe(1);
    expect(fitted.removedCount).toBe(1);
    expect(fitted.estimatedTokens).toBe(76);
    expect(fitted[0]).toBe(anchor);
    expect(fitted[1]).toEqual({
      role: "system",
      content: "[context-guard: 1 older messages elided to fit context window]",
    });
    expect(fitted[2]).toBe(recent);
    expect(fitted[3]).toBe(newest);
  });

  it("falls back to the anchor, notice, and tail-trimmed newest when the tail is oversized", () => {
    const anchor = messageWithTokens("anchor", 10);
    const oldest = messageWithTokens("old", 10);
    const middle = messageWithTokens("mid", 10);
    const newest = messageWithTokens("newest", 10);
    const fitted = fitMessagesToBudget([anchor, oldest, middle, newest], {
      contextLimit: 30,
      outputReserve: 0,
      compactAt: 1,
    });

    expect(fitted).toHaveLength(3);
    expect(fitted.truncated).toBe(true);
    expect(fitted.elidedCount).toBe(2);
    expect(fitted.estimatedTokens).toBe(30);
    expect(fitted[0]).toBe(anchor);
    expect(fitted[1]).toEqual({
      role: "system",
      content: "[context-guard: 2 older messages elided to fit context window]",
    });
    expect(fitted[2]).not.toBe(newest);
    expect(fitted[2].content).toBe(newest.content.slice(-16));
  });

  it("tail-keeps a single oversized message and its latest content parts", () => {
    const content = `head-${"x".repeat(400)}-tail`;
    const single = fitMessagesToBudget([{ role: "user", content }], {
      contextLimit: 20,
      outputReserve: 0,
      compactAt: 1,
    });
    expect(single).toHaveLength(1);
    expect(single.truncated).toBe(true);
    expect(single.elidedCount).toBe(0);
    expect(single.estimatedTokens).toBe(20);
    expect(single[0].content).toBe(content.slice(-80));

    const partsMessage = {
      role: "user",
      content: [
        { type: "text", text: "a".repeat(200) },
        { type: "text", text: "TAIL" },
      ],
    };
    const parts = fitMessagesToBudget([partsMessage], {
      contextLimit: 10,
      outputReserve: 0,
      compactAt: 1,
    });
    expect(parts.truncated).toBe(true);
    expect(parts.estimatedTokens).toBe(10);
    expect(parts[0].content).toHaveLength(2);
    expect(parts[0].content[0]).toMatchObject({ type: "text", text: "a".repeat(36) });
    expect(parts[0].content[1]).toMatchObject({ type: "text", text: "TAIL" });
  });
});

describe("shouldProactivelyCompact", () => {
  it("uses the available window after output reserve and the compact threshold", () => {
    expect(shouldProactivelyCompact(7200, 10_000, 0)).toBe(true);
    expect(shouldProactivelyCompact(7199, 10_000, 0)).toBe(false);
    expect(shouldProactivelyCompact(7200, 10_000, 0, 0)).toBe(true);
    expect(shouldProactivelyCompact(7199, 10_000, 0, 0)).toBe(false);
    expect(shouldProactivelyCompact(5000, 10_000, 0, 0.5)).toBe(true);
    expect(shouldProactivelyCompact(4999, 10_000, 0, 0.5)).toBe(false);
    expect(shouldProactivelyCompact(6480, 10_000, 1000)).toBe(true);
    expect(shouldProactivelyCompact(6479, 10_000, 1000)).toBe(false);
    expect(shouldProactivelyCompact(7200, 10_000, -500)).toBe(true);
  });

  it("rejects invalid inputs and handles zero available budget", () => {
    expect(shouldProactivelyCompact(Number.NaN, 10_000, 0)).toBe(false);
    expect(shouldProactivelyCompact(100, Number.NaN, 0)).toBe(false);
    expect(shouldProactivelyCompact(100, Number.POSITIVE_INFINITY, 0)).toBe(false);
    expect(shouldProactivelyCompact(100, 0, 0)).toBe(false);
    expect(shouldProactivelyCompact(-1, 10_000, 0)).toBe(false);
    expect(shouldProactivelyCompact(1, 100, 100)).toBe(true);
    expect(shouldProactivelyCompact(0, 100, 100)).toBe(false);
  });
});

describe("isContextOverflowError", () => {
  it.each([
    new Error("maximum context length exceeded"),
    new Error("context_length_exceeded"),
    "prompt is too long for this model",
    "too many tokens in the request",
    "Please reduce the length of the messages",
    { message: "reduce the context size" },
    { error: { code: "context_length_exceeded" } },
    { error: new Error("context window exceeded") },
    { code: "CONTEXT_LENGTH_EXCEEDED" },
    "Input is too long",
    "Request too large",
    "token limit reached",
  ])("detects overflow: %j", (error) => {
    expect(isContextOverflowError(error)).toBe(true);
  });

  it.each([
    new Error("rate limit exceeded"),
    "network offline",
    "syntax error",
    { message: "invalid api key" },
    null,
    undefined,
    {},
    "",
    "timeout",
  ])("ignores unrelated errors: %j", (error) => {
    expect(isContextOverflowError(error)).toBe(false);
  });
});

describe("createResumeGuard", () => {
  it("uses default maxResumes and cooldownMs with alias methods and reset", () => {
    const guard = createResumeGuard();
    expect(guard.canResume(0)).toBe(true);
    expect(guard.remaining(0)).toBe(3);
    expect(guard.recordResume(100)).toBe(true);
    expect(guard.recordResume(200)).toBe(true);
    expect(guard.recordResume(300)).toBe(true);
    expect(guard.resumes).toBe(3);
    expect(guard.count).toBe(3);
    expect(guard.remaining(300)).toBe(0);
    expect(guard.canResume(300)).toBe(false);
    expect(guard.recordResume(400)).toBe(false);
    expect(guard.resumes).toBe(3);

    expect(guard.remaining(15_099)).toBe(0);
    expect(guard.canResume(15_099)).toBe(false);
    expect(guard.remaining(15_100)).toBe(1);
    expect(guard.recordResume(15_100)).toBe(true);
    expect(guard.remaining(15_100)).toBe(0);

    guard.reset();
    expect(guard.resumes).toBe(0);
    expect(guard.remaining(50_000)).toBe(3);
    expect(guard(50_000)).toBe(true);
    expect(guard.resumes).toBe(1);
    expect(guard.tryResume(50_001)).toBe(true);
    expect(guard.attempt(50_002)).toBe(true);
    expect(guard.shouldResume(50_003)).toBe(false);
    expect(guard.canResume(50_003)).toBe(false);
  });

  it("honors custom maxResumes and cooldownMs boundaries", () => {
    const one = createResumeGuard({ maxResumes: 1, cooldownMs: 1000 });
    expect(one.recordResume(100)).toBe(true);
    expect(one.canResume(1099)).toBe(false);
    expect(one.remaining(1099)).toBe(0);
    expect(one.canResume(1100)).toBe(true);
    expect(one.remaining(1100)).toBe(1);
    expect(one.recordResume(1100)).toBe(true);
    expect(one.resumes).toBe(1);

    const two = createResumeGuard({ maxResumes: 2, cooldownMs: 500 });
    expect(two.recordResume(0)).toBe(true);
    expect(two.recordResume(100)).toBe(true);
    expect(two.recordResume(200)).toBe(false);
    expect(two.remaining(500)).toBe(1);
    expect(two.recordResume(500)).toBe(true);
    expect(two.resumes).toBe(2);
    expect(two.canResume(500)).toBe(false);
    expect(two.remaining(600)).toBe(1);
  });

  it("blocks everything when maxResumes is zero and falls back on invalid options", () => {
    const zero = createResumeGuard({ maxResumes: 0, cooldownMs: 1000 });
    expect(zero.canResume(0)).toBe(false);
    expect(zero.recordResume(0)).toBe(false);
    expect(zero.remaining(0)).toBe(0);

    const fallback = createResumeGuard({
      maxResumes: Number.NaN,
      cooldownMs: Number.NaN,
    });
    expect(fallback.remaining(0)).toBe(3);
    expect(fallback.recordResume(0)).toBe(true);
  });
});
