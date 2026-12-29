const CHARS_PER_TOKEN = 4;
const MIDDLE_MARKER = "…";

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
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
  return { text: fitted, truncated: true, estimatedTokens: estimateTokens(fitted) };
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
