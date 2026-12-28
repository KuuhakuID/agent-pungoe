/**
 * Session FTS search (`session_search` tool).
 *
 * Upstream already ships `list_sessions`/`read_session` with text search over the 50
 * newest chats. This tool formalizes a true full-text pass: it tokenizes the query and
 * ranks *every* chat in the store by term hits across title + prompt/reply text, then
 * returns compact snippets. The heavy lifting reuses ChatStore storage reads; ranking is
 * a simple term-frequency score so results stay predictable on-device.
 *
 * Bounded deliberately: scans at most `SEARCH_LIMIT` chats' visible transcripts and
 * truncates each message, so a huge history store cannot stall a turn.
 */
import type { ChatStore } from "../session/chatStore";
import { messagePlainText } from "../session/sessionText";
import { transcriptFromEntries } from "../session/history";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import type { ConversationId } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";

export const SESSION_SEARCH_TOOL_NAME = "session_search";

const SEARCH_LIMIT = 200;
const PAGE = 500;
const SNIPPET_BEFORE = 60;
const SNIPPET_AFTER = 140;
const MESSAGE_CAP_CHARS = 2_000;

export type SessionHit = {
  chatId: string;
  title: string;
  workspace: string;
  score: number;
  snippet: string;
  updatedAt: number;
};

export function tokenizeQuery(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[^a-z0-9_]+/i)
    .filter((token) => token.length >= 2);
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

export function scoreText(text: string, terms: readonly string[]): { score: number; at: number } {
  const lower = text.toLowerCase();
  let score = 0;
  let at = -1;
  for (const term of terms) {
    const hits = countOccurrences(lower, term);
    score += hits;
    if (hits > 0 && (at < 0 || lower.indexOf(term) < at)) at = lower.indexOf(term);
  }
  return { score, at };
}

export function makeSnippet(text: string, at: number, termLength: number): string {
  if (at < 0) return text.slice(0, SNIPPET_BEFORE + SNIPPET_AFTER);
  const from = Math.max(0, at - SNIPPET_BEFORE);
  const to = Math.min(text.length, at + termLength + SNIPPET_AFTER);
  const prefix = from > 0 ? "…" : "";
  const suffix = to < text.length ? "…" : "";
  return `${prefix}${text.slice(from, to).replace(/\s+/g, " ").trim()}${suffix}`;
}

/**
 * Search all chats for `query`. Returns hits ranked by score (desc), then newest first.
 * Exported for tests; the tool wrapper lives in `hermesTools.ts`.
 */
export async function searchSessions(
  store: ChatStore,
  query: string,
  limit = 10,
): Promise<SessionHit[]> {
  const terms = tokenizeQuery(query);
  if (!terms.length) return [];
  await store.hydrate();
  const hits: SessionHit[] = [];
  let scanned = 0;
  for (const chat of store.list()) {
    if (scanned >= SEARCH_LIMIT) break;
    scanned += 1;
    const titleScore = scoreText(`${chat.title} ${chat.workspaceName}`, terms).score * 3;
    let best: { text: string; at: number; score: number; term: string } | undefined;
    try {
      const found = await store.readStorage(chat.id, async (storage) => {
        const conversationId = (chat.conversationId ?? ROOT_CONVERSATION_ID) as ConversationId;
        const entries: unknown[] = [];
        let cursor: unknown;
        do {
          const page = (await storage.scanEntries(
            { conversationId, order: "ascending" },
            PAGE,
            cursor as never,
            context,
          )) as { items: unknown[]; next?: unknown };
          entries.push(...page.items);
          cursor = page.next;
        } while (cursor);
        const messages = transcriptFromEntries(entries as never, new Set());
        for (const message of messages) {
          if (message.role !== "user" && message.role !== "assistant") continue;
          const text = messagePlainText(message).slice(0, MESSAGE_CAP_CHARS);
          const { score, at } = scoreText(text, terms);
          if (score <= 0) continue;
          if (!best || score > best.score) {
            const term = terms.find((t) => text.toLowerCase().includes(t)) ?? terms[0]!;
            best = { text, at, score, term };
          }
        }
        return best;
      });
      void found;
    } catch {
      // Unreadable chat storage: title match alone may still rank.
    }
    const total = titleScore + (best?.score ?? 0);
    if (total <= 0) continue;
    hits.push({
      chatId: chat.id,
      title: chat.title,
      workspace: chat.workspaceName,
      score: total,
      snippet: best
        ? makeSnippet(best.text, best.at, best.term.length)
        : chat.title,
      updatedAt: chat.updatedAt,
    });
  }
  hits.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt);
  return hits.slice(0, Math.max(1, limit));
}
