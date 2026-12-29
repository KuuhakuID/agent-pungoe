/**
 * Session Recall (#81): pure full-text + recency ranking over past session transcripts.
 *
 * Unlike `sessionSearch.ts` (which reads ChatStore storage), this module is completely
 * synchronous and side-effect free: feed it transcript snapshots and it returns ranked
 * matches with bounded, highlighted excerpts that can be quoted straight into chat.
 */
import { redactSecrets } from "../platform/secretRedaction";

export const DEFAULT_RECALL_LIMIT = 10;
export const DEFAULT_RECALL_HALF_LIFE_DAYS = 14;
export const DEFAULT_RECALL_SNIPPET_CHARS = 240;
export const DEFAULT_RECALL_RECENCY_WEIGHT = 1.25;

export type RecallMessageInput =
  | string
  | {
      role?: string;
      text?: string;
      content?: string | readonly unknown[];
      timestamp?: number | string;
    };

export type RecallSessionInput = {
  id?: string;
  sessionId?: string;
  chatId?: string;
  title?: string;
  workspace?: string;
  updatedAt?: number | string;
  timestamp?: number | string;
  messages?: readonly RecallMessageInput[];
  transcript?: string | readonly RecallMessageInput[];
  text?: string;
};

export type RecallHighlight = {
  start: number;
  end: number;
  term: string;
};

export type RecallMatch = {
  sessionId: string;
  title: string;
  workspace?: string;
  score: number;
  textScore: number;
  recencyScore: number;
  recencyFactor: number;
  matchedTerms: string[];
  /** Bounded plain-text excerpt (with ellipses when trimmed). */
  snippet: string;
  /** Alias of `snippet`. */
  excerpt: string;
  /** Excerpt with matched terms wrapped in `**...**` markdown. */
  highlightedSnippet: string;
  /** Alias of `highlightedSnippet`. */
  highlighted: string;
  highlights: RecallHighlight[];
  /** Ready-to-paste chat quote block. */
  quote: string;
  messageIndex: number;
  role?: string;
  updatedAt?: number;
};

export type SessionRecallOptions = {
  limit?: number;
  /** Injectable clock for deterministic tests (defaults to Date.now()). */
  now?: number;
  halfLifeDays?: number;
  recencyWeight?: number;
  snippetChars?: number;
  /** Limit which message roles are searched (defaults to user/assistant/transcript). */
  roles?: readonly string[];
  /** Optional size bound per message (defaults to 8,000 chars). */
  maxMessageChars?: number;
};

type NormalizedMessage = {
  role: string;
  text: string;
  timestamp?: number;
};

const MESSAGE_CAP_CHARS = 8_000;
const DEFAULT_ROLES = new Set(["user", "assistant", "transcript", "unknown"]);
const DAY_MS = 86_400_000;

export function tokenizeRecallQuery(query: string): string[] {
  if (typeof query !== "string") return [];
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const token of query
    .toLowerCase()
    .split(/[^a-z0-9_]+/i)
    .filter((part) => part.length >= 2)) {
    if (seen.has(token)) continue;
    seen.add(token);
    terms.push(token);
  }
  return terms;
}

function normalizeQueryPhrase(query: string): string {
  return typeof query === "string"
    ? query
        .toLowerCase()
        .replace(/[^a-z0-9_]+/g, " ")
        .replace(/\s+/g, " ")
        .trim()
    : "";
}

function parseTimestamp(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const text = value.trim();
    if (/^\d+$/.test(text)) {
      const numeric = Number(text);
      return Number.isFinite(numeric) ? numeric : undefined;
    }
    const parsed = Date.parse(text);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function contentToText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          const record = part as Record<string, unknown>;
          if (typeof record.text === "string") return record.text;
          if (typeof record.content === "string") return record.content;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

function normalizeMessage(input: RecallMessageInput): NormalizedMessage | undefined {
  if (typeof input === "string") {
    const text = input.trim();
    return text ? { role: "user", text } : undefined;
  }
  if (!input || typeof input !== "object") return undefined;
  const text = (typeof input.text === "string" ? input.text : contentToText(input.content)).trim();
  if (!text) return undefined;
  const role =
    typeof input.role === "string" && input.role.trim()
      ? input.role.trim().toLowerCase()
      : "unknown";
  const timestamp = parseTimestamp(input.timestamp);
  return { role, text, timestamp };
}

function normalizeMessages(session: RecallSessionInput): NormalizedMessage[] {
  const messages: NormalizedMessage[] = [];
  if (Array.isArray(session.messages)) {
    for (const item of session.messages) {
      const message = normalizeMessage(item);
      if (message) messages.push(message);
    }
  }
  const transcriptValue: unknown = session.transcript;
  if (!messages.length && Array.isArray(transcriptValue)) {
    for (const item of transcriptValue) {
      const message = normalizeMessage(item as RecallMessageInput);
      if (message) messages.push(message);
    }
  }
  const transcript = Array.isArray(transcriptValue)
    ? ""
    : typeof transcriptValue === "string"
      ? transcriptValue
      : typeof session.text === "string"
        ? session.text
        : "";
  if (!messages.length && transcript.trim()) {
    messages.push({ role: "transcript", text: transcript.trim() });
  }
  return messages;
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let at = haystack.indexOf(needle);
  while (at >= 0) {
    count += 1;
    at = haystack.indexOf(needle, at + needle.length);
  }
  return count;
}

export function scoreRecallText(
  text: string,
  terms: readonly string[],
  phrase = "",
): { score: number; firstAt: number; matched: string[] } {
  const lower = text.toLowerCase();
  let score = 0;
  let firstAt = -1;
  const matched: string[] = [];
  for (const term of terms) {
    const hits = countOccurrences(lower, term);
    if (hits <= 0) continue;
    score += hits;
    matched.push(term);
    const at = lower.indexOf(term);
    if (at >= 0 && (firstAt < 0 || at < firstAt)) firstAt = at;
  }
  if (score > 0 && phrase.includes(" ") && lower.includes(phrase)) {
    score += terms.length * 2;
  }
  return { score, firstAt, matched };
}

function findHighlights(snippet: string, terms: readonly string[]): RecallHighlight[] {
  const lower = snippet.toLowerCase();
  const spans: RecallHighlight[] = [];
  const ordered = [...terms].sort((a, b) => b.length - a.length || a.localeCompare(b));
  for (const term of ordered) {
    if (!term) continue;
    let from = 0;
    while (from < lower.length) {
      const at = lower.indexOf(term, from);
      if (at < 0) break;
      spans.push({ start: at, end: at + term.length, term });
      from = at + Math.max(1, term.length);
    }
  }
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const highlights: RecallHighlight[] = [];
  let cursor = 0;
  for (const span of spans) {
    if (span.start < cursor) continue;
    highlights.push(span);
    cursor = span.end;
  }
  return highlights;
}

function highlightSnippet(snippet: string, highlights: readonly RecallHighlight[]): string {
  if (!highlights.length) return snippet;
  let out = "";
  let cursor = 0;
  for (const highlight of highlights) {
    out += snippet.slice(cursor, highlight.start);
    out += `**${snippet.slice(highlight.start, highlight.end)}**`;
    cursor = highlight.end;
  }
  out += snippet.slice(cursor);
  return out;
}

export type RecallSnippet = {
  snippet: string;
  highlightedSnippet: string;
  highlights: RecallHighlight[];
};

/** Build a bounded, highlighted excerpt around the best matching span. */
export function buildRecallExcerpt(
  text: string,
  terms: readonly string[],
  maxChars = DEFAULT_RECALL_SNIPPET_CHARS,
): RecallSnippet {
  const normalized = String(text ?? "")
    .replace(/[ \t\f\v]+/g, " ")
    .replace(/\s*\n+\s*/g, " ")
    .trim();
  const budget = Math.max(24, Math.floor(maxChars));
  if (!normalized) return { snippet: "", highlightedSnippet: "", highlights: [] };
  const lower = normalized.toLowerCase();
  let firstAt = -1;
  for (const term of terms) {
    const at = lower.indexOf(term);
    if (at >= 0 && (firstAt < 0 || at < firstAt)) firstAt = at;
  }
  let start = 0;
  if (normalized.length > budget) {
    start = firstAt > 0 ? Math.max(0, firstAt - Math.floor(budget / 3)) : 0;
    if (start + budget > normalized.length) start = Math.max(0, normalized.length - budget);
    if (start > 0) {
      const nextSpace = normalized.indexOf(" ", start);
      if (nextSpace >= 0 && nextSpace - start < 16) start = nextSpace + 1;
    }
  }
  const end = Math.min(normalized.length, start + budget);
  let slice = normalized.slice(start, end).trim();
  if (start > 0) slice = `…${slice}`;
  if (end < normalized.length) slice = `${slice}…`;
  const highlights = findHighlights(slice, terms);
  return { snippet: slice, highlightedSnippet: highlightSnippet(slice, highlights), highlights };
}

export function formatRecallQuote(match: RecallMatch): string {
  const label = match.title ? `[${match.title}]` : `[${match.sessionId}]`;
  const body = match.highlightedSnippet.replace(/\r?\n/g, "\n> ");
  return `${label}\n> ${body}`;
}

function recencyFactorFor(
  timestamp: number | undefined,
  now: number,
  halfLifeDays: number,
): number {
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp) || timestamp <= 0) return 0;
  const halfLifeMs = Math.max(1, halfLifeDays) * DAY_MS;
  const ageMs = Math.max(0, now - timestamp);
  const factor = 0.5 ** (ageMs / halfLifeMs);
  return Math.min(1, Math.max(0, factor));
}

/**
 * Rank past sessions for `query`. Newer sessions decay by a half-life (default 14 days)
 * and receive a bounded recency boost, but text relevance always remains the primary term.
 */
export function recallSessions(
  sessions: readonly RecallSessionInput[],
  query: string,
  options: SessionRecallOptions = {},
): RecallMatch[] {
  const terms = tokenizeRecallQuery(query);
  if (!terms.length || !Array.isArray(sessions) || !sessions.length) return [];
  const phrase = normalizeQueryPhrase(query);
  const limit = Math.max(1, Math.floor(options.limit ?? DEFAULT_RECALL_LIMIT));
  const now =
    typeof options.now === "number" && Number.isFinite(options.now) ? options.now : Date.now();
  const halfLifeDays = options.halfLifeDays ?? DEFAULT_RECALL_HALF_LIFE_DAYS;
  const recencyWeight = options.recencyWeight ?? DEFAULT_RECALL_RECENCY_WEIGHT;
  const snippetChars = options.snippetChars ?? DEFAULT_RECALL_SNIPPET_CHARS;
  const messageCap = options.maxMessageChars ?? MESSAGE_CAP_CHARS;
  const roleFilter = options.roles?.length
    ? new Set(options.roles.map((r) => r.toLowerCase()))
    : undefined;

  const matches: RecallMatch[] = [];
  for (const [index, session] of sessions.entries()) {
    if (!session || typeof session !== "object") continue;
    const sessionId =
      String(session.sessionId ?? session.id ?? session.chatId ?? "").trim() ||
      `session-${index + 1}`;
    const title = String(session.title ?? "").trim();
    const workspace =
      typeof session.workspace === "string" && session.workspace.trim()
        ? session.workspace.trim()
        : undefined;
    const headerText = `${title} ${workspace ?? ""}`.trim();
    const headerScore = headerText ? scoreRecallText(headerText, terms, phrase) : undefined;
    let best:
      | {
          text: string;
          score: number;
          matched: string[];
          index: number;
          role: string;
          timestamp?: number;
        }
      | undefined;
    const messages = normalizeMessages(session);
    for (const [messageIndex, message] of messages.entries()) {
      if (!DEFAULT_ROLES.has(message.role) && !roleFilter?.has(message.role)) continue;
      if (roleFilter && !roleFilter.has(message.role)) continue;
      const text = message.text.slice(0, Math.max(1, messageCap));
      const scored = scoreRecallText(text, terms, phrase);
      if (scored.score <= 0) continue;
      if (!best || scored.score > best.score) {
        best = {
          text,
          score: scored.score,
          matched: scored.matched,
          index: messageIndex,
          role: message.role,
          timestamp: message.timestamp,
        };
      }
    }
    const titleScore = (headerScore?.score ?? 0) * 3;
    const textScore = titleScore + (best?.score ?? 0);
    if (textScore <= 0) continue;

    const updatedAt =
      parseTimestamp(session.updatedAt) ?? parseTimestamp(session.timestamp) ?? best?.timestamp;
    const recencyFactor = recencyFactorFor(updatedAt, now, halfLifeDays);
    const recencyScore = recencyWeight * recencyFactor;
    const excerptSource = best?.text ?? title;
    const excerptTerms = best ? best.matched : (headerScore?.matched ?? terms);
    const excerpt = buildRecallExcerpt(excerptSource, excerptTerms, snippetChars);
    const match: RecallMatch = {
      sessionId,
      title: title || sessionId,
      ...(workspace ? { workspace } : {}),
      score: textScore + recencyScore,
      textScore,
      recencyScore,
      recencyFactor,
      matchedTerms: best?.matched ?? headerScore?.matched ?? [],
      snippet: excerpt.snippet,
      excerpt: excerpt.snippet,
      highlightedSnippet: excerpt.highlightedSnippet,
      highlighted: excerpt.highlightedSnippet,
      highlights: excerpt.highlights,
      quote: "",
      messageIndex: best?.index ?? -1,
      ...(best ? { role: best.role } : {}),
      ...(updatedAt === undefined ? {} : { updatedAt }),
    };
    match.quote = formatRecallQuote(match);
    matches.push(match);
  }
  matches.sort((a, b) => {
    const byScore = b.score - a.score;
    if (byScore !== 0) return byScore;
    const byUpdated = (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
    if (byUpdated !== 0) return byUpdated;
    return a.sessionId.localeCompare(b.sessionId);
  });
  return matches.slice(0, limit);
}

/** Aliases for callers coming from search or ranking names. */
export const searchSessionRecall = recallSessions;
export const rankRecallSessions = recallSessions;
export const recall = recallSessions;
export const recallTranscripts = recallSessions;
export const buildRecallSnippet = buildRecallExcerpt;

/** Format ranked matches into a compact chat-ready recall block. */
export function formatRecallMatches(matches: readonly RecallMatch[]): string {
  if (!matches.length) return "No matching past sessions.";
  return matches
    .map(
      (match, index) =>
        `${index + 1}. ${match.quote} (${match.sessionId}, score ${match.score.toFixed(2)})`,
    )
    .join("\n\n");
}

/** Redact secrets before quoting a recall match into a shared context. */
export function redactRecallMatch(match: RecallMatch): RecallMatch {
  const safeSnippet = redactSecrets(match.snippet);
  const safeHighlighted = redactSecrets(match.highlightedSnippet);
  const safeTitle = redactSecrets(match.title);
  const next: RecallMatch = {
    ...match,
    title: safeTitle,
    snippet: safeSnippet,
    excerpt: safeSnippet,
    highlightedSnippet: safeHighlighted,
    highlighted: safeHighlighted,
    quote: "",
  };
  next.quote = formatRecallQuote(next);
  return next;
}
