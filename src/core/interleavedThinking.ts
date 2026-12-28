/**
 * Interleaved Thinking Codec (DeepSeek-style).
 *
 * Pi normalizes provider reasoning into `ThinkingContent` blocks inside the assistant
 * message, preserving their order relative to text and tool calls. For OpenAI-compatible
 * APIs the replay contract is stricter: the `reasoning_content` that accompanied a tool call
 * must be sent back verbatim, in the same position, or some models degrade / error.
 *
 * Restore unsigned fields before conversion, then inspect the provider payload:
 * - For `openai-completions` payloads it walks the messages array and, for every assistant
 *   message, reconstructs `reasoning_content` from the interleaved thinking blocks pi-ai
 *   would otherwise fold away, keeping text/tool_calls order untouched.
 * - It also splits `<think>...</think>` blocks that local models inline into text content:
 *   the thinking text goes to `reasoning_content`, the remainder stays as content.
 *
 * Non-OpenAI APIs keep pi-ai's native handling (Anthropic thinking blocks, Gemini thought
 * signatures, etc.) and are passed through unchanged.
 */

import type { Message } from "@earendil-works/pi-ai";

const reasoningFields = ["reasoning_content", "reasoning", "reasoning_text"];

// Pi drops unsigned reasoning during conversion. Keep the stored transcript immutable
// and let Pi enforce its same-model replay and opaque signature rules.
export function restoreThinkingSignatures(messages: readonly Message[]): Message[] {
  return messages.map((message) => {
    if (message.role !== "assistant" || !isOpenAICompletionsModel(message)) return message;
    const signed = message.content.find(
      (part) => part.type === "thinking" && reasoningFields.includes(part.thinkingSignature ?? ""),
    );
    const field = signed?.type === "thinking" ? signed.thinkingSignature : "reasoning_content";
    return {
      ...message,
      content: message.content.map((part) =>
        part.type === "thinking" &&
        !part.redacted &&
        !part.thinkingSignature &&
        part.thinking.trim()
          ? { ...part, thinkingSignature: field }
          : part,
      ),
    };
  });
}

export type PayloadMessage = Record<string, unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function toTextPart(part: unknown): string | undefined {
  if (typeof part === "string") return part;
  if (isRecord(part) && part.type === "text" && typeof part.text === "string") return part.text;
  return undefined;
}

/** Split leading/inline `<think>...</think>` blocks out of a text string. */
export function splitThinkBlocks(text: string): { thinking: string[]; text: string } {
  const thinking: string[] = [];
  const rest = text.replace(
    /<think>([\s\S]*?)(<\/think>|$)/gi,
    (match, inner: string, end: string, offset: number) => {
      // Only a leading reasoning block may be truncated. Preserve literal tags in prose/code.
      if (!end && text.slice(0, offset).trim()) return match;
      if (inner.trim()) thinking.push(inner);
      return "";
    },
  );
  return { thinking, text: rest.trim() };
}

/**
 * Extract the reasoning text carried by one assistant message content array.
 * Handles pi-ai blocks (`type:"thinking"`) and inline `<think>` in text blocks.
 */
export function reasoningOfContent(content: unknown[]): string[] {
  const out: string[] = [];
  for (const part of content) {
    if (
      isRecord(part) &&
      part.type === "thinking" &&
      typeof part.thinking === "string" &&
      part.thinking.trim()
    ) {
      out.push(part.thinking);
      continue;
    }
    const text = toTextPart(part);
    if (text) {
      const { thinking } = splitThinkBlocks(text);
      out.push(...thinking);
    }
  }
  return out;
}

/**
 * Apply the codec to an OpenAI-completions request payload in place (returns the payload).
 * Only touches `messages` with `role:"assistant"`. Idempotent: running twice yields the same
 * payload because `reasoning_content` is only set when reasoning blocks were found, and
 * `<think>` splitting removes the tags it consumed.
 */
export function applyInterleavedThinking(payload: unknown): unknown {
  if (!isRecord(payload)) return payload;
  const messages = payload.messages;
  if (!Array.isArray(messages)) return payload;
  for (const message of messages) {
    if (!isRecord(message) || message.role !== "assistant") continue;
    const hasReasoning = reasoningFields.some((field) => field in message);
    if (typeof message.content === "string") {
      if (!/<think>/i.test(message.content)) continue;
      const split = splitThinkBlocks(message.content);
      if (split.thinking.length) {
        if (!hasReasoning) message.reasoning_content = split.thinking.join("\n\n");
        message.content = split.text;
      }
      continue;
    }
    const content = Array.isArray(message.content) ? message.content : [];
    const reasoning = reasoningOfContent(content);
    if (reasoning.length && !hasReasoning) {
      message.reasoning_content = reasoning.join("\n\n");
    }
    // Strip inline <think> from text content so it is not duplicated to the model.
    if (content.length) {
      message.content = content.map((part) => {
        const text = toTextPart(part);
        if (text === undefined) return part;
        const { text: rest } = splitThinkBlocks(text);
        if (rest === text.trim()) return part;
        return isRecord(part) ? { ...part, text: rest } : rest;
      });
    }
  }
  return payload;
}

/** True when the payload belongs to the OpenAI-completions API family targeted by this codec. */
export function isOpenAICompletionsModel(model: { api?: string } | undefined): boolean {
  return model?.api === "openai-completions";
}
