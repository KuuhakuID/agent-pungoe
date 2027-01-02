const CHARS_PER_TOKEN = 4;
const MIDDLE_MARKER = "…";
const MIN_TOKEN_FACTOR = 0.5;
const MAX_TOKEN_FACTOR = 2.5;

export function estimateTokens(text: string): number {
  let ascii = 0;
  let wide = 0;
  for (let index = 0; index < text.length; index++) {
    if (text.charCodeAt(index) >= 128) wide += 1;
    else ascii += 1;
  }
  return Math.ceil(ascii / CHARS_PER_TOKEN + wide);
}

/** Clamp a token multiplier into a sane band; non-positive or non-finite values fall back. */
function clampTokenFactor(value: number, fallback = 1): number {
  if (!Number.isFinite(value) || value <= 0) return fallback;
  return Math.min(MAX_TOKEN_FACTOR, Math.max(MIN_TOKEN_FACTOR, value));
}

function scaleTokens(estimated: number, factor: number): number {
  const safe = Number.isFinite(estimated) && estimated > 0 ? estimated : 0;
  return Math.ceil(safe * factor);
}

/**
 * Pure calibration step: turn a provider-reported token count into the next multiplier
 * for the local char estimate. Without `previousFactor` the clamped ratio is returned
 * directly; with it, the ratio moves halfway from the previous factor (bounded EMA).
 * Non-positive or non-finite observations keep the previous factor (char-estimate fallback).
 */
export function calibrateEstimate(
  estimated: number,
  actual: number,
  previousFactor?: number,
): number {
  const previous = clampTokenFactor(previousFactor ?? 1);
  if (!Number.isFinite(estimated) || estimated <= 0 || !Number.isFinite(actual) || actual <= 0) {
    return previous;
  }
  const ratio = actual / estimated;
  if (previousFactor === undefined) return clampTokenFactor(ratio, previous);
  return clampTokenFactor(previous + (ratio - previous) * 0.5, previous);
}

export type TokenCalibrator = {
  /** Feed provider-reported usage and return the updated multiplier. */
  observe(estimated: number, actual: number): number;
  /** Scale a local estimate by the current multiplier (ceil), char estimate as fallback. */
  estimate(estimated: number): number;
  readonly factor: number;
};

/** Bounded moving token calibration, seeded with an optional initial multiplier. */
export function createTokenCalibrator(initial = 1): TokenCalibrator {
  let factor = clampTokenFactor(initial, 1);
  const calibrator = {
    observe(estimated: number, actual: number): number {
      factor = calibrateEstimate(estimated, actual, factor);
      return factor;
    },
    estimate(estimated: number): number {
      return scaleTokens(estimated, factor);
    },
  };
  Object.defineProperty(calibrator, "factor", {
    get: () => factor,
    enumerable: true,
    configurable: true,
  });
  return calibrator as TokenCalibrator;
}

function takeHead(text: string, length: number): string {
  const last = text.charCodeAt(length - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? length - 1 : length);
}

function takeTail(text: string, length: number): string {
  const start = text.length - length;
  const first = text.charCodeAt(start);
  return text.slice(first >= 0xdc00 && first <= 0xdfff ? start + 1 : start);
}

/** Keep the selected end, or keep both ends with an omission marker in the middle. */
export function fitTextToBudget(
  text: string,
  maxTokens: number,
  mode: "head" | "tail" | "middle" = "head",
): { text: string; truncated: boolean; estimatedTokens: number } {
  const budget = Math.max(0, Math.floor(maxTokens) || 0);
  const estimatedTokens = estimateTokens(text);
  if (estimatedTokens <= budget) return { text, truncated: false, estimatedTokens };

  const chars = budget * CHARS_PER_TOKEN;
  let fitted = "";
  if (chars > 0) {
    switch (mode) {
      case "head":
        fitted = takeHead(text, chars);
        break;
      case "tail":
        fitted = takeTail(text, chars);
        break;
      case "middle": {
        const available = chars - MIDDLE_MARKER.length;
        const head = Math.ceil(available / 2);
        fitted = takeHead(text, head) + MIDDLE_MARKER + takeTail(text, available - head);
        break;
      }
    }
  }
  // Keep the legacy middle-marker accounting: the omitted-content marker is bookkeeping,
  // not content from the fitted text.
  const fittedEstimate =
    mode === "middle"
      ? estimateTokens(fitted.split(MIDDLE_MARKER).join(""))
      : estimateTokens(fitted);
  return { text: fitted, truncated: true, estimatedTokens: fittedEstimate };
}

export type ContextPlan = {
  safeInputTokens: number;
  warningTokens: number;
  compactTargetTokens: number;
  readonly outputReserveTokens: number;
};

function cappedReserve(window: number, requested: number): number {
  const reserve = Math.max(0, Math.ceil(requested) || 0);
  return window > 0 ? Math.min(reserve, Math.floor(window / 4)) : reserve;
}

/** Reserve up to a quarter of the window, defaulting to at most 4,096 tokens. */
export function computeContextPlan(
  contextWindow: number,
  reserveOutputTokens?: number,
): ContextPlan {
  const window = Number.isFinite(contextWindow) ? Math.max(0, Math.floor(contextWindow)) : 0;
  const reserve = cappedReserve(window, reserveOutputTokens ?? Math.min(window, 4096));
  const safeInputTokens = Math.max(0, window - reserve);
  const plan = {
    safeInputTokens,
    warningTokens: Math.floor(safeInputTokens * 0.85),
    compactTargetTokens: Math.floor(safeInputTokens * 0.65),
  } as ContextPlan;
  // Older tests pin the three enumerable fields with toEqual, so expose the reserve
  // additively as a readable (non-enumerable) property.
  Object.defineProperty(plan, "outputReserveTokens", {
    value: reserve,
    enumerable: false,
    writable: false,
    configurable: true,
  });
  return plan;
}

function piArgumentTokens(part: unknown): number {
  const record = asRecord(part);
  return record?.type === "toolCall" && record.arguments !== undefined
    ? estimateTokens(JSON.stringify(record.arguments))
    : 0;
}

function estimateContentTokens(content: unknown): number {
  if (typeof content === "string") return estimateTokens(content);
  if (Array.isArray(content)) {
    let total = 0;
    for (const part of content) {
      if (typeof part === "string") {
        total += estimateTokens(part);
        continue;
      }
      if (!part || typeof part !== "object") continue;
      const record = part as Record<string, unknown>;
      if (record.type === "toolCall") {
        total += piArgumentTokens(record);
      } else if (typeof record.text === "string") {
        total += estimateTokens(record.text);
      } else if (typeof record.thinking === "string") {
        total += estimateTokens(record.thinking);
      } else if ("content" in record) {
        total += estimateContentTokens(record.content);
      }
    }
    return total;
  }
  if (content && typeof content === "object") {
    const record = content as Record<string, unknown>;
    if (typeof record.text === "string") return estimateTokens(record.text);
    if (typeof record.thinking === "string") return estimateTokens(record.thinking);
    if ("content" in record) return estimateContentTokens(record.content);
    return estimateTokens(JSON.stringify(content));
  }
  return 0;
}

/** Estimate the token footprint of a chat message (the content field and its parts). */
export function estimateMessageTokens(message: unknown): number {
  if (typeof message === "string") return estimateTokens(message);
  if (!message || typeof message !== "object") return 0;
  const record = message as Record<string, unknown>;
  if ("content" in record) return estimateContentTokens(record.content);
  if (typeof record.text === "string") return estimateTokens(record.text);
  return 0;
}

export type FitMessagesOptions = {
  contextLimit: number;
  outputReserve?: number;
  outputFloor?: number;
  compactAt?: number;
  /** Defaults to a user text part for Pi transcripts and a system notice otherwise. */
  noticeFormat?: "system" | "pi-user";
  /** Calibrated token multiplier (e.g. from createTokenCalibrator) applied to char estimates. */
  tokenFactor?: number;
};

export type FitMessagesResult<T> = T[] & {
  readonly messages: T[];
  readonly truncated: boolean;
  readonly estimatedTokens: number;
  readonly elidedCount: number;
  readonly elided: number;
  readonly removedCount: number;
};

function attachResult<T>(
  list: T[],
  meta: {
    truncated: boolean;
    estimatedTokens: number;
    elidedCount: number;
  },
): FitMessagesResult<T> {
  const result = list as FitMessagesResult<T>;
  const props: Record<string, unknown> = {
    messages: result,
    truncated: meta.truncated,
    estimatedTokens: meta.estimatedTokens,
    elidedCount: meta.elidedCount,
    elided: meta.elidedCount,
    removedCount: meta.elidedCount,
  };
  for (const [key, value] of Object.entries(props)) {
    Object.defineProperty(result, key, {
      value,
      enumerable: false,
      writable: false,
      configurable: true,
    });
  }
  return result;
}

function noticeTimestamp(messages: readonly unknown[], format: FitMessagesOptions["noticeFormat"]) {
  if (format === "system") return undefined;
  let pi = format === "pi-user";
  for (let index = messages.length - 1; index >= 0; index--) {
    const record = asRecord(messages[index]);
    if (!record) continue;
    if (typeof record.timestamp === "number") return record.timestamp;
    if (
      record.role === "toolResult" ||
      (Array.isArray(record.content) &&
        record.content.some((part) => asRecord(part)?.type === "toolCall"))
    ) {
      pi = true;
    }
  }
  return pi ? 0 : undefined;
}

function noticeFor<T>(elided: number, timestamp: number | undefined): T {
  const text = `[context-guard: ${elided} older messages elided to fit context window]`;
  return (
    timestamp === undefined
      ? { role: "system", content: text }
      : { role: "user", content: [{ type: "text", text }], timestamp }
  ) as T;
}

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as UnknownRecord)
    : undefined;
}

function messageRole(message: unknown): string | undefined {
  const record = asRecord(message);
  return record && typeof record.role === "string" ? record.role : undefined;
}

type MessageToolRefs = {
  uses: string[];
  results: string[];
};

function toolResultId(record: UnknownRecord): string | undefined {
  if (record.role === "toolResult" && typeof record.toolCallId === "string")
    return record.toolCallId;
  if (
    (record.role === "tool" || record.role === "function") &&
    typeof record.tool_call_id === "string"
  ) {
    return record.tool_call_id;
  }
  return undefined;
}

function isToolCallPart(part: UnknownRecord): boolean {
  return part.type === "tool_use" || part.type === "toolCall";
}

/** Collect OpenAI, Anthropic and native Pi tool references. */
function collectMessageToolRefs(message: unknown): MessageToolRefs {
  const record = asRecord(message);
  const refs: MessageToolRefs = { uses: [], results: [] };
  if (!record) return refs;
  if (Array.isArray(record.tool_calls)) {
    for (const call of record.tool_calls) {
      const callRecord = asRecord(call);
      if (callRecord && typeof callRecord.id === "string") refs.uses.push(callRecord.id);
    }
  }
  const resultId = toolResultId(record);
  if (resultId !== undefined) refs.results.push(resultId);
  if (Array.isArray(record.content)) {
    for (const part of record.content) {
      const partRecord = asRecord(part);
      if (!partRecord) continue;
      if (isToolCallPart(partRecord) && typeof partRecord.id === "string") {
        refs.uses.push(partRecord.id);
      }
      if (partRecord.type === "tool_result" && typeof partRecord.tool_use_id === "string") {
        refs.results.push(partRecord.tool_use_id);
      }
    }
  }
  return refs;
}

type ToolPairIndex = {
  messageUses: string[][];
  messageResults: string[][];
  useIndices: Map<string, number[]>;
  resultIndices: Map<string, number[]>;
};

function addMessageIndex(map: Map<string, number[]>, id: string, index: number): void {
  const existing = map.get(id);
  if (existing) existing.push(index);
  else map.set(id, [index]);
}

function buildToolPairIndex(messages: readonly unknown[]): ToolPairIndex {
  const messageUses: string[][] = [];
  const messageResults: string[][] = [];
  const useIndices = new Map<string, number[]>();
  const resultIndices = new Map<string, number[]>();
  messages.forEach((message, index) => {
    const refs = collectMessageToolRefs(message);
    messageUses.push(refs.uses);
    messageResults.push(refs.results);
    for (const id of new Set(refs.uses)) addMessageIndex(useIndices, id, index);
    for (const id of new Set(refs.results)) addMessageIndex(resultIndices, id, index);
  });
  return { messageUses, messageResults, useIndices, resultIndices };
}

/**
 * Close a kept-message set under tool pairing: a kept tool_use pulls its later results,
 * and a kept tool_result pulls its earlier use. A pair is therefore never split.
 */
function expandToolPairs(seed: Iterable<number>, index: ToolPairIndex): Set<number> {
  const kept = new Set<number>(seed);
  const queue = [...kept];
  while (queue.length > 0) {
    const current = queue.pop() as number;
    for (const id of index.messageResults[current] ?? []) {
      for (const useIndex of index.useIndices.get(id) ?? []) {
        if (useIndex < current && !kept.has(useIndex)) {
          kept.add(useIndex);
          queue.push(useIndex);
        }
      }
    }
    for (const id of index.messageUses[current] ?? []) {
      for (const resultIndex of index.resultIndices.get(id) ?? []) {
        if (resultIndex > current && !kept.has(resultIndex)) {
          kept.add(resultIndex);
          queue.push(resultIndex);
        }
      }
    }
  }
  return kept;
}

/** Messages holding a tool_use that has no later matching tool_result (an unfinished pair). */
function pendingToolUseMessages(index: ToolPairIndex): Set<number> {
  const pending = new Set<number>();
  index.messageUses.forEach((ids, messageIndex) => {
    for (const id of ids) {
      const results = index.resultIndices.get(id) ?? [];
      if (!results.some((resultIndex) => resultIndex > messageIndex)) {
        pending.add(messageIndex);
        break;
      }
    }
  });
  return pending;
}

function fitMessageTail<T>(message: T, maxTokens: number, textFloor = 0): T {
  const budget = Math.max(textFloor, Math.floor(maxTokens) || 0);
  if (!message || typeof message !== "object") return message;
  const record = message as Record<string, unknown>;
  if (typeof record.content === "string") {
    const text = fitTextToBudget(record.content, budget, "tail").text;
    return { ...(record as object), content: text } as unknown as T;
  }
  if (Array.isArray(record.content)) {
    const parts = record.content;
    const kept: unknown[] = [];
    // Charge immutable Pi arguments before allocating space to text, regardless of part order.
    const argumentCost = parts.reduce((sum, part) => sum + piArgumentTokens(part), 0);
    let remaining = Math.max(textFloor, budget - argumentCost);
    let overflowed = false;
    for (let index = parts.length - 1; index >= 0; index--) {
      const part = parts[index];
      const partRecord = asRecord(part);
      // Tool-call structures are never dropped or rewritten; only text is trimmed.
      const structural =
        partRecord !== undefined &&
        (isToolCallPart(partRecord) || partRecord.type === "tool_result");
      if (overflowed && !structural) continue;
      if (typeof part === "string") {
        const tokens = estimateTokens(part);
        if (tokens <= remaining) {
          kept.unshift(part);
          remaining -= tokens;
        } else {
          const fitted = fitTextToBudget(part, remaining, "tail").text;
          kept.unshift(fitted);
          remaining = 0;
          overflowed = true;
        }
        continue;
      }
      if (!partRecord) continue;
      if (isToolCallPart(partRecord)) {
        kept.unshift(part);
        continue;
      }
      if (partRecord.type === "tool_result") {
        // Keep the wrapper (type, tool_use_id, is_error); trim only its nested content.
        const nested = fitMessageTail({ content: partRecord.content }, remaining) as {
          content?: unknown;
        };
        const rebuilt = { ...partRecord, content: nested.content };
        kept.unshift(rebuilt);
        remaining = Math.max(0, remaining - estimateMessageTokens(rebuilt));
        continue;
      }
      if (typeof partRecord.text === "string") {
        const tokens = estimateTokens(partRecord.text);
        if (tokens <= remaining) {
          kept.unshift(part);
          remaining -= tokens;
        } else {
          const fitted = fitTextToBudget(partRecord.text, remaining, "tail").text;
          kept.unshift({ ...partRecord, text: fitted });
          remaining = 0;
          overflowed = true;
        }
      } else {
        const tokens = estimateMessageTokens(part);
        if (tokens <= remaining) {
          kept.unshift(part);
          remaining -= tokens;
        }
      }
    }
    return { ...(record as object), content: kept } as unknown as T;
  }
  if (typeof record.text === "string") {
    const text = fitTextToBudget(record.text, budget, "tail").text;
    return { ...(record as object), text } as unknown as T;
  }
  return message;
}

/**
 * Keep the anchor/first message plus newest turns within the context budget. When older
 * messages are dropped, inserts a context-guard notice; an oversized newest turn is tail-trimmed.
 * Tool pairs are trimmed as a unit: a kept tool_use keeps its results and a kept tool_result
 * keeps its use. System messages and unfinished (pending) tool_use messages are never elided,
 * and newest-message trimming only rewrites text, never tool-call structures.
 */
export function fitMessagesToBudget<T>(
  messages: readonly T[],
  options: FitMessagesOptions = { contextLimit: 128_000 },
): FitMessagesResult<T> {
  const original = [...messages];
  const window = Number.isFinite(options.contextLimit)
    ? Math.max(0, Math.floor(options.contextLimit))
    : 0;
  const outputFloor =
    options.outputFloor !== undefined && Number.isFinite(options.outputFloor)
      ? Math.max(0, Math.ceil(options.outputFloor))
      : 4096;
  const reserve = cappedReserve(
    window,
    options.outputReserve !== undefined && Number.isFinite(options.outputReserve)
      ? options.outputReserve
      : outputFloor,
  );
  const compactAt =
    options.compactAt !== undefined && Number.isFinite(options.compactAt)
      ? Math.max(0, Math.min(1, options.compactAt))
      : 0.92;
  const tokenFactor =
    options.tokenFactor !== undefined &&
    Number.isFinite(options.tokenFactor) &&
    options.tokenFactor > 0
      ? options.tokenFactor
      : 1;
  const budget = Math.max(0, Math.floor(Math.max(0, window - reserve) * compactAt));
  // Protected history may exhaust the budget. Keep a readable newest tail even then.
  const newestFloor = window >= 512 ? Math.min(128, Math.floor(window / 4)) : 0;
  const textFloor = Math.ceil(newestFloor / tokenFactor);

  const listTokens = original.map((message) =>
    scaleTokens(estimateMessageTokens(message), tokenFactor),
  );
  const tokenCost = (message: T): number =>
    scaleTokens(estimateMessageTokens(message), tokenFactor);
  const total = listTokens.reduce((sum, value) => sum + value, 0);
  if (original.length === 0) {
    return attachResult([], { truncated: false, estimatedTokens: 0, elidedCount: 0 });
  }
  if (total <= budget || (original.length === 1 && total <= newestFloor)) {
    return attachResult(original, {
      truncated: false,
      estimatedTokens: total,
      elidedCount: 0,
    });
  }
  if (original.length === 1) {
    const trimmed = fitMessageTail(original[0], budget / tokenFactor, textFloor);
    const list = [trimmed];
    return attachResult(list, {
      truncated: true,
      estimatedTokens: tokenCost(trimmed),
      elidedCount: 0,
    });
  }

  const anchor = original[0];
  const len = original.length;
  const newestIndex = len - 1;
  const pairIndex = buildToolPairIndex(original);
  const timestamp = noticeTimestamp(original, options.noticeFormat);

  // Never elide the anchor, system messages, or unfinished (pending) tool_use messages.
  const protectedIndices = new Set<number>([0]);
  for (let index = 0; index < len; index++) {
    if (messageRole(original[index]) === "system") protectedIndices.add(index);
  }
  for (const index of pendingToolUseMessages(pairIndex)) protectedIndices.add(index);
  const baseKept = expandToolPairs(protectedIndices, pairIndex);

  let chosenKept: Set<number> | undefined;
  let chosenNotice: T | undefined;
  let chosenCost = 0;
  let chosenElided = 0;
  for (let k = len - 2; k >= 1; k--) {
    const seed = new Set<number>(baseKept);
    for (let index = len - k; index < len; index++) seed.add(index);
    const kept = expandToolPairs(seed, pairIndex);
    const elided = len - kept.size;
    if (elided <= 0) continue;
    const notice = noticeFor<T>(elided, timestamp);
    let cost = tokenCost(notice);
    for (const index of kept) cost += listTokens[index];
    if (cost <= budget) {
      chosenKept = kept;
      chosenNotice = notice;
      chosenCost = cost;
      chosenElided = elided;
      break;
    }
  }

  // A user notice between an anchored Pi call and its results triggers synthetic results.
  function insertNotice(list: T[], notice: T) {
    let index = 1;
    while (index < list.length && messageRole(list[index]) === "toolResult") index++;
    list.splice(index, 0, notice);
  }

  if (chosenKept && chosenNotice && chosenElided > 0) {
    const list: T[] = [anchor];
    for (let index = 1; index < len; index++) {
      if (chosenKept.has(index)) list.push(original[index]);
    }
    insertNotice(list, chosenNotice);
    return attachResult(list, {
      truncated: true,
      estimatedTokens: chosenCost,
      elidedCount: chosenElided,
    });
  }

  // Fallback: keep the protected core and the newest message, and tail-trim only the newest.
  const seed = new Set<number>(baseKept);
  seed.add(newestIndex);
  const kept = expandToolPairs(seed, pairIndex);
  const elided = len - kept.size;
  const notice = elided > 0 ? noticeFor<T>(elided, timestamp) : undefined;
  let remaining = budget - listTokens[0] - (notice ? tokenCost(notice) : 0);
  const keptBeforeNewest: number[] = [];
  for (let index = 1; index < newestIndex; index++) {
    if (!kept.has(index)) continue;
    keptBeforeNewest.push(index);
    remaining -= listTokens[index];
  }
  remaining = Math.max(newestFloor, remaining);
  const newest = original[newestIndex];
  const keptNewest =
    listTokens[newestIndex] > remaining
      ? fitMessageTail(newest, remaining / tokenFactor, textFloor)
      : newest;
  const list: T[] = [anchor];
  for (const index of keptBeforeNewest) list.push(original[index]);
  list.push(keptNewest);
  if (notice) insertNotice(list, notice);
  return attachResult(list, {
    truncated: true,
    estimatedTokens: list.reduce((sum, message) => sum + tokenCost(message), 0),
    elidedCount: elided,
  });
}

export type SummarizeToolResultsOptions = {
  /** A tool result is only eligible when at least this many user/tool turns follow it. */
  olderThanTurns?: number;
  /** Replace only tool results whose text estimate is strictly above this many tokens. */
  minTokens?: number;
  /** Never rewrite the newest N messages, in addition to the turn and newest-result guards. */
  preserveRecentMessages?: number;
  /** Pointer label used when the tool message carries no id (default "WorkLog"). */
  fullOutputLabel?: string;
};

type ToolUseRef = {
  id: string;
  name?: string;
  input?: UnknownRecord;
};

const RECEIPT_PREFIX = "[tool receipt:";
const PATH_KEYS = ["path", "file_path", "filePath", "target_file", "file", "filename"] as const;
const COMMAND_KEYS = ["command", "cmd", "script"] as const;

function collectToolUses(message: unknown): ToolUseRef[] {
  const record = asRecord(message);
  if (!record) return [];
  const uses: ToolUseRef[] = [];
  if (Array.isArray(record.tool_calls)) {
    for (const call of record.tool_calls) {
      const callRecord = asRecord(call);
      if (!callRecord || typeof callRecord.id !== "string") continue;
      const fn = asRecord(callRecord.function);
      let input = asRecord(callRecord.input);
      if (!input && fn && typeof fn.arguments === "string") {
        try {
          input = asRecord(JSON.parse(fn.arguments));
        } catch {
          input = undefined;
        }
      }
      const name =
        fn && typeof fn.name === "string"
          ? fn.name
          : typeof callRecord.name === "string"
            ? callRecord.name
            : undefined;
      uses.push({ id: callRecord.id, name, input });
    }
  }
  if (Array.isArray(record.content)) {
    for (const part of record.content) {
      const partRecord = asRecord(part);
      if (!partRecord || !isToolCallPart(partRecord) || typeof partRecord.id !== "string") {
        continue;
      }
      uses.push({
        id: partRecord.id,
        name: typeof partRecord.name === "string" ? partRecord.name : undefined,
        input: asRecord(partRecord.type === "toolCall" ? partRecord.arguments : partRecord.input),
      });
    }
  }
  return uses;
}

/** Flatten text from strings, content parts, and nested tool_result content payloads. */
function flattenContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    let text = "";
    for (const part of content) {
      if (typeof part === "string") {
        text += part;
        continue;
      }
      const partRecord = asRecord(part);
      if (!partRecord) continue;
      if (typeof partRecord.text === "string") text += partRecord.text;
      else if ("content" in partRecord) text += flattenContentText(partRecord.content);
    }
    return text;
  }
  const record = asRecord(content);
  if (!record) return "";
  if (typeof record.text === "string") return record.text;
  if (typeof record.thinking === "string") return record.thinking;
  if ("content" in record) return flattenContentText(record.content);
  return "";
}

function firstStringField(
  record: UnknownRecord | undefined,
  keys: readonly string[],
): string | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function compactField(value: string, maxLength = 120): string {
  const normalized = value.replace(/\s+/g, " ").trim().replace(/"/g, "'");
  return normalized.length <= maxLength ? normalized : `${normalized.slice(0, maxLength - 1)}…`;
}

function tailPreview(text: string, maxChars = 200): string {
  const normalized = text.replace(/\s+/g, " ").trim().replace(/"/g, "'");
  if (normalized.length <= maxChars) return normalized;
  return `…${normalized.slice(-maxChars)}`;
}

function numericField(
  record: UnknownRecord | undefined,
  keys: readonly string[],
): number | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
    if (typeof value === "string" && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  }
  return undefined;
}

function detectExitCode(
  text: string,
  ...records: Array<UnknownRecord | undefined>
): number | undefined {
  for (const record of records) {
    const value = numericField(record, ["exitCode", "exit_code", "exitcode"]);
    if (value !== undefined) return value;
  }
  const pattern =
    /(?:\bexit(?:\s+code|\s+status)?\s*[:=]?\s*|["']?exitCode["']?\s*:\s*)(-?\d+)\b/gi;
  let last: number | undefined;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text)) !== null) last = Number(match[1]);
  return last;
}

function isToolResultMessage(message: unknown): boolean {
  const record = asRecord(message);
  if (!record) return false;
  if (record.role === "tool" || record.role === "function" || record.role === "toolResult")
    return true;
  if (!Array.isArray(record.content)) return false;
  return record.content.some((part) => asRecord(part)?.type === "tool_result");
}

function toolNameFor(
  toolUse: ToolUseRef,
  messageRecord: UnknownRecord,
  partRecord?: UnknownRecord,
): string {
  if (messageRecord.role === "toolResult") {
    return firstStringField(messageRecord, ["toolName"]) ?? toolUse.name ?? "unknown";
  }
  return (
    toolUse.name ??
    firstStringField(messageRecord, ["toolName"]) ??
    firstStringField(messageRecord, ["name"]) ??
    firstStringField(partRecord, ["toolName", "name"]) ??
    "unknown"
  );
}

function pointerFor(messageRecord: UnknownRecord, fallback: string): string {
  const id = messageRecord.id;
  return typeof id === "string" && id.trim() ? id.trim() : fallback;
}

function shouldSummarize(content: unknown, minTokens: number): boolean {
  const text = flattenContentText(content);
  if (!text) return false;
  if (text.trimStart().startsWith(RECEIPT_PREFIX)) return false;
  return estimateTokens(text) > minTokens;
}

function buildToolReceipt(params: {
  name: string;
  content: unknown;
  partRecord?: UnknownRecord;
  messageRecord: UnknownRecord;
  toolUse: ToolUseRef;
  pointer: string;
}): string {
  const { name, content, partRecord, messageRecord, toolUse, pointer } = params;
  const text = flattenContentText(content);
  const input =
    toolUse.input ??
    asRecord(messageRecord.toolInput) ??
    asRecord(messageRecord.input) ??
    asRecord(partRecord?.input);
  const path =
    firstStringField(input, PATH_KEYS) ??
    firstStringField(partRecord, PATH_KEYS) ??
    firstStringField(messageRecord, PATH_KEYS);
  const command =
    firstStringField(input, COMMAND_KEYS) ??
    firstStringField(partRecord, COMMAND_KEYS) ??
    firstStringField(messageRecord, COMMAND_KEYS);
  const exitCode = detectExitCode(text, partRecord, messageRecord, input);
  const flagged = [partRecord, messageRecord].some((record) => {
    if (!record) return false;
    if (record.is_error === true || record.isError === true) return true;
    return record.status === "error" || record.status === "failed" || record.status === "failure";
  });
  const looksLikeError =
    !flagged && exitCode === undefined && /^(?:error|fatal|failed)\b[\s:!]/i.test(text.trim());
  const failed = flagged || looksLikeError || (exitCode !== undefined && exitCode !== 0);
  const segments = [`tool receipt: ${name}`, `status=${failed ? "error" : "ok"}`];
  if (path) segments.push(`path=${compactField(path)}`);
  if (command) segments.push(`command=${compactField(command)}`);
  if (exitCode !== undefined) segments.push(`exit=${exitCode}`);
  segments.push(`tail="${tailPreview(text)}"`);
  return `[${segments.join(" | ")}] [full output: ${pointer}]`;
}

/**
 * Replace old, large tool results with compact receipts. System messages, the newest
 * user/tool turns, the newest tool result, preserved tail messages, and unfinished
 * tool-call pairs (tool_use without result, or tool_result without a preceding tool_use)
 * are never touched. Returns a new array; input messages are not mutated.
 */
export function summarizeToolResults<T>(
  messages: readonly T[],
  options: SummarizeToolResultsOptions = {},
): T[] {
  const list = [...messages];
  if (list.length === 0) return list;
  const olderThanTurns =
    options.olderThanTurns !== undefined && Number.isFinite(options.olderThanTurns)
      ? Math.max(0, Math.floor(options.olderThanTurns))
      : 2;
  const minTokens =
    options.minTokens !== undefined && Number.isFinite(options.minTokens)
      ? Math.max(0, options.minTokens)
      : 400;
  const preserveRecentMessages =
    options.preserveRecentMessages !== undefined && Number.isFinite(options.preserveRecentMessages)
      ? Math.max(0, Math.floor(options.preserveRecentMessages))
      : 0;
  const fullOutputLabel =
    typeof options.fullOutputLabel === "string" && options.fullOutputLabel.trim()
      ? options.fullOutputLabel.trim()
      : "WorkLog";

  // Suffix count of user/tool turns: a tool result is eligible only when at least
  // `olderThanTurns` user/tool turns follow it (the newest N turns stay untouched).
  const suffix: number[] = Array.from({ length: list.length + 1 }, () => 0);
  for (let index = list.length - 1; index >= 0; index--) {
    const isTurn = messageRole(list[index]) === "user" || isToolResultMessage(list[index]);
    suffix[index] = suffix[index + 1] + (isTurn ? 1 : 0);
  }
  let newestToolResultIndex = -1;
  for (let index = list.length - 1; index >= 0; index--) {
    if (isToolResultMessage(list[index])) {
      newestToolResultIndex = index;
      break;
    }
  }

  const precedingUses = new Map<string, ToolUseRef>();
  const result: T[] = [];
  for (let index = 0; index < list.length; index++) {
    const message = list[index];
    const record = asRecord(message);
    const role = messageRole(message);
    const uses = collectToolUses(message);
    const eligible =
      record !== undefined &&
      role !== "system" &&
      index !== newestToolResultIndex &&
      index < list.length - preserveRecentMessages &&
      suffix[index + 1] >= olderThanTurns;

    let output = message;
    if (eligible && record) {
      const parts = Array.isArray(record.content) ? record.content : undefined;
      const hasResultPart =
        parts !== undefined && parts.some((part) => asRecord(part)?.type === "tool_result");
      if (hasResultPart && parts) {
        let changed = false;
        const nextParts = parts.map((part) => {
          const partRecord = asRecord(part);
          if (
            !partRecord ||
            partRecord.type !== "tool_result" ||
            typeof partRecord.tool_use_id !== "string"
          ) {
            return part;
          }
          const toolUse = precedingUses.get(partRecord.tool_use_id);
          if (!toolUse) return part; // orphan tool_result: unfinished pair stays untouched
          if (!shouldSummarize(partRecord.content, minTokens)) return part;
          const replacement = buildToolReceipt({
            name: toolNameFor(toolUse, record, partRecord),
            content: partRecord.content,
            partRecord,
            messageRecord: record,
            toolUse,
            pointer: pointerFor(record, fullOutputLabel),
          });
          changed = true;
          return { ...partRecord, content: replacement };
        });
        if (changed) output = { ...record, content: nextParts } as T;
      } else {
        const toolCallId = toolResultId(record);
        const toolUse = toolCallId ? precedingUses.get(toolCallId) : undefined;
        if (toolUse && shouldSummarize(record.content, minTokens)) {
          const receipt = buildToolReceipt({
            name: toolNameFor(toolUse, record),
            content: record.content,
            messageRecord: record,
            toolUse,
            pointer: pointerFor(record, fullOutputLabel),
          });
          output = {
            ...record,
            content: role === "toolResult" ? [{ type: "text", text: receipt }] : receipt,
          } as T;
        }
      }
    }
    result.push(output);
    // Results only pair with a tool_use from an earlier message; the closest preceding wins.
    for (const use of uses) precedingUses.set(use.id, use);
  }
  return result;
}

export function shouldProactivelyCompact(
  usedTokens: number,
  contextWindow: number,
  reserveOutput: number,
  compactAt = 0.72,
): boolean {
  if (
    !Number.isFinite(usedTokens) ||
    !Number.isFinite(contextWindow) ||
    contextWindow <= 0 ||
    usedTokens < 0
  )
    return false;
  const reserve =
    Number.isFinite(reserveOutput) && reserveOutput > 0 ? Math.ceil(reserveOutput) : 0;
  const ratio = Number.isFinite(compactAt) && compactAt > 0 ? compactAt : 0.72;
  const available = Math.max(0, Math.floor(contextWindow) - reserve);
  if (available <= 0) return usedTokens > 0;
  return usedTokens >= available * ratio;
}

export function isContextOverflowError(error: unknown): boolean {
  let text = "";
  if (error instanceof Error) {
    text = `${error.name} ${error.message}`;
  } else if (typeof error === "string") {
    text = error;
  } else if (error && typeof error === "object") {
    const record = error as Record<string, unknown>;
    const parts: string[] = [];
    for (const key of ["name", "message", "code", "type", "error"]) {
      const value = record[key];
      if (value instanceof Error) parts.push(value.message);
      else if (typeof value === "string") parts.push(value);
      else if (value !== undefined && value !== null) {
        try {
          parts.push(JSON.stringify(value));
        } catch {
          // Ignore non-serializable error fields.
        }
      }
    }
    text = parts.join(" ");
  } else {
    text = String(error ?? "");
  }
  return /maximum context length|context length exceeded|context_length_exceeded|too many tokens|prompt is too long|reduce the length|reduce.*context|context window.*(?:exceed|limit|full|too)|(?:exceed|exceeded|over).*context|input.*too long|request.*too large|token limit/i.test(
    text,
  );
}

export type ResumeGuardOptions = {
  maxResumes?: number;
  cooldownMs?: number;
};

export type ResumeGuard = {
  (nowMs?: number): boolean;
  canResume(nowMs?: number): boolean;
  shouldResume(nowMs?: number): boolean;
  recordResume(nowMs?: number): boolean;
  tryResume(nowMs?: number): boolean;
  attempt(nowMs?: number): boolean;
  reset(): void;
  remaining(nowMs?: number): number;
  readonly resumes: number;
  readonly count: number;
};

/**
 * Bounded auto-resume guard: allows at most `maxResumes` resumes per `cooldownMs` window.
 */
export function createResumeGuard(options: ResumeGuardOptions = {}): ResumeGuard {
  const maxResumes =
    options.maxResumes !== undefined && Number.isFinite(options.maxResumes)
      ? Math.max(0, Math.floor(options.maxResumes))
      : 3;
  const cooldownMs =
    options.cooldownMs !== undefined && Number.isFinite(options.cooldownMs)
      ? Math.max(0, options.cooldownMs)
      : 15_000;
  let timestamps: number[] = [];

  const prune = (now: number) => {
    if (cooldownMs <= 0) return;
    const cutoff = now - cooldownMs;
    timestamps = timestamps.filter((timestamp) => timestamp > cutoff);
  };
  const canResume = (nowMs = Date.now()) => {
    const now = Number.isFinite(nowMs) ? nowMs : Date.now();
    prune(now);
    return maxResumes > 0 && timestamps.length < maxResumes;
  };
  const recordResume = (nowMs = Date.now()) => {
    const now = Number.isFinite(nowMs) ? nowMs : Date.now();
    if (!canResume(now)) return false;
    timestamps.push(now);
    return true;
  };
  const reset = () => {
    timestamps = [];
  };
  const remaining = (nowMs = Date.now()) => {
    const now = Number.isFinite(nowMs) ? nowMs : Date.now();
    prune(now);
    return Math.max(0, maxResumes - timestamps.length);
  };

  const guard = ((nowMs = Date.now()) => recordResume(nowMs)) as ResumeGuard;
  const methods = {
    canResume,
    shouldResume: canResume,
    recordResume,
    tryResume: recordResume,
    attempt: recordResume,
    reset,
    remaining,
  };
  for (const [key, value] of Object.entries(methods)) {
    Object.defineProperty(guard, key, {
      value,
      enumerable: true,
      writable: false,
      configurable: true,
    });
  }
  const getters = {
    resumes: () => timestamps.length,
    count: () => timestamps.length,
  };
  for (const [key, getter] of Object.entries(getters)) {
    Object.defineProperty(guard, key, {
      get: getter,
      enumerable: true,
      configurable: true,
    });
  }
  return guard;
}
