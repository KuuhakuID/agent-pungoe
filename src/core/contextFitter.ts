const CHARS_PER_TOKEN = 4;
const MIDDLE_MARKER = "…";

export function estimateTokens(text: string): number {
  let ascii = 0;
  let wide = 0;
  for (let index = 0; index < text.length; index++) {
    if (text.charCodeAt(index) >= 128) wide += 1;
    else ascii += 1;
  }
  return Math.ceil(ascii / CHARS_PER_TOKEN + wide);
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

/** Reserve up to a quarter of the window (at most 4,096 tokens) for output by default. */
export function computeContextPlan(
  contextWindow: number,
  reserveOutputTokens?: number,
): { safeInputTokens: number; warningTokens: number; compactTargetTokens: number } {
  const window = Number.isFinite(contextWindow) ? Math.max(0, Math.floor(contextWindow)) : 0;
  const reserve = Math.max(
    0,
    Math.ceil(reserveOutputTokens ?? Math.min(Math.floor(window / 4), 4096)) || 0,
  );
  const safeInputTokens = Math.max(0, window - reserve);
  return {
    safeInputTokens,
    warningTokens: Math.floor(safeInputTokens * 0.85),
    compactTargetTokens: Math.floor(safeInputTokens * 0.65),
  };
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
      if (typeof record.text === "string") {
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

function noticeFor<T>(elided: number): T {
  return {
    role: "system",
    content: `[context-guard: ${elided} older messages elided to fit context window]`,
  } as unknown as T;
}

function fitMessageTail<T>(message: T, maxTokens: number): T {
  const budget = Math.max(0, Math.floor(maxTokens) || 0);
  if (!message || typeof message !== "object") return message;
  const record = message as Record<string, unknown>;
  if (typeof record.content === "string") {
    const text = fitTextToBudget(record.content, budget, "tail").text;
    return { ...(record as object), content: text } as unknown as T;
  }
  if (Array.isArray(record.content)) {
    const parts = record.content;
    const kept: unknown[] = [];
    let remaining = budget;
    for (let index = parts.length - 1; index >= 0; index--) {
      const part = parts[index];
      if (typeof part === "string") {
        if (estimateTokens(part) <= remaining) {
          kept.unshift(part);
          remaining -= estimateTokens(part);
        } else {
          const fitted = fitTextToBudget(part, remaining, "tail").text;
          kept.unshift(fitted);
          remaining = 0;
          break;
        }
        continue;
      }
      if (!part || typeof part !== "object") continue;
      const partRecord = part as Record<string, unknown>;
      if (typeof partRecord.text === "string") {
        if (estimateTokens(partRecord.text) <= remaining) {
          kept.unshift(part);
          remaining -= estimateTokens(partRecord.text);
        } else {
          const fitted = fitTextToBudget(partRecord.text, remaining, "tail").text;
          kept.unshift({ ...partRecord, text: fitted });
          remaining = 0;
          break;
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
  const reserve =
    options.outputReserve !== undefined && Number.isFinite(options.outputReserve)
      ? Math.max(0, Math.ceil(options.outputReserve))
      : Math.min(Math.floor(window / 4), outputFloor);
  const compactAt =
    options.compactAt !== undefined && Number.isFinite(options.compactAt)
      ? Math.max(0, Math.min(1, options.compactAt))
      : 0.92;
  const budget = Math.max(0, Math.floor(Math.max(0, window - reserve) * compactAt));

  const total = original.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
  if (original.length === 0) {
    return attachResult([], { truncated: false, estimatedTokens: 0, elidedCount: 0 });
  }
  if (total <= budget) {
    return attachResult(original, {
      truncated: false,
      estimatedTokens: total,
      elidedCount: 0,
    });
  }
  if (original.length === 1) {
    const trimmed = fitMessageTail(original[0], budget);
    const list = [trimmed];
    return attachResult(list, {
      truncated: true,
      estimatedTokens: estimateMessageTokens(trimmed),
      elidedCount: 0,
    });
  }

  const anchor = original[0];
  const rest = original.slice(1);
  const anchorTokens = estimateMessageTokens(anchor);
  const tailTokens = rest.map((message) => estimateMessageTokens(message));
  const suffix: number[] = Array.from({ length: rest.length + 1 }, () => 0);
  for (let index = rest.length - 1; index >= 0; index--) {
    suffix[index] = suffix[index + 1] + tailTokens[index];
  }

  let chosenK = 0;
  let chosenElided = 0;
  for (let k = rest.length - 1; k >= 1; k--) {
    const elided = rest.length - k;
    const notice = noticeFor<T>(elided);
    const cost = anchorTokens + estimateMessageTokens(notice) + suffix[rest.length - k];
    if (cost <= budget) {
      chosenK = k;
      chosenElided = elided;
      break;
    }
  }

  if (chosenK >= 1) {
    const notice = noticeFor<T>(chosenElided);
    const keptTail = rest.slice(rest.length - chosenK);
    const list = [anchor, notice, ...keptTail];
    return attachResult(list, {
      truncated: true,
      estimatedTokens: list.reduce((sum, message) => sum + estimateMessageTokens(message), 0),
      elidedCount: chosenElided,
    });
  }

  const newest = rest[rest.length - 1];
  const elided = rest.length - 1;
  const notice = elided > 0 ? noticeFor<T>(elided) : undefined;
  const overhead = anchorTokens + (notice ? estimateMessageTokens(notice) : 0);
  const remaining = Math.max(0, budget - overhead);
  const keptNewest =
    estimateMessageTokens(newest) > remaining ? fitMessageTail(newest, remaining) : newest;
  const list = [...(notice ? [anchor, notice] : [anchor]), keptNewest];
  return attachResult(list, {
    truncated: true,
    estimatedTokens: list.reduce((sum, message) => sum + estimateMessageTokens(message), 0),
    elidedCount: elided,
  });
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
