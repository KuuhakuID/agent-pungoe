/**
 * Prompt Cache Assembler (Command Code-style KV-cache lock).
 *
 * Upstream `systemPromptSections` already orders sections most-stable-first so Pi re-sends
 * only changed sections. The Sovereign layer adds one locked static prefix section
 * (`sovereign_static`) placed right after the preamble: the harness constitution excerpt,
 * TASTE.md, and a *frozen* per-session snapshot of MEMORY.md/USER.md. Memory edits during a
 * session write to disk immediately but only enter the prompt next session (or after
 * compaction), so the KV prefix never breaks mid-session.
 *
 * Deterministic ordering is the whole point: same inputs -> byte-identical section text.
 */
import type { PungoeWorkspace } from "../workspace/pungoeWorkspace";
import { sovereignSettings } from "./sovereignSettings";
import { formatLessonsForPrompt, loadLessons, pruneLessons } from "./lessonsLedger";

export const SOVEREIGN_SECTION = "sovereign_static";

/** Hard caps so a bloated memory file can never blow the prefix budget. */
export const MEMORY_PREFIX_BUDGET_CHARS = 8_000;
export const TASTE_PREFIX_BUDGET_CHARS = 4_000;

/** Pi's input, cache-write and cache-read counts describe disjoint prompt tokens. */
export function computeCacheStats(usage: {
  input?: number;
  cacheRead?: number;
  cacheWrite?: number;
}) {
  const tokens = (value?: number) =>
    value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : 0;
  const cacheReadTokens = tokens(usage.cacheRead);
  const uncachedTokens = tokens(usage.input) + tokens(usage.cacheWrite);
  const total = cacheReadTokens + uncachedTokens;
  return {
    cacheReadTokens,
    uncachedTokens,
    hitRatioPercent: total ? (100 * cacheReadTokens) / total : 0,
    estimatedSavedTokens: cacheReadTokens,
  };
}

function clip(text: string, budget: number): string {
  const trimmed = text.trim();
  return trimmed.length > budget ? `${trimmed.slice(0, budget)}\n… [truncated]` : trimmed;
}

const READ_CACHE_MS = 30_000;

type CachedRead = { text: string; at: number };

/**
 * Reads TASTE.md / MEMORY.md / USER.md from the workspace with a short TTL cache.
 * Missing files yield "" — the section simply omits them.
 */
export class SovereignPrefixReader {
  #workspace: PungoeWorkspace;
  #cache = new Map<string, CachedRead>();
  /** Frozen session snapshot: taken once, reused until `resetFrozen()` (new session / compaction). */
  #frozen: string | undefined;

  constructor(workspace: PungoeWorkspace) {
    this.#workspace = workspace;
  }

  async #read(name: string): Promise<string> {
    const now = Date.now();
    const hit = this.#cache.get(name);
    if (hit && now - hit.at < READ_CACHE_MS) return hit.text;
    let text = "";
    try {
      text = await this.#workspace.readText(name);
    } catch {
      text = "";
    }
    this.#cache.set(name, { text, at: now });
    return text;
  }

  /** Drop caches so the next section() re-reads disk (after a memory/TASTE write). */
  invalidate(): void {
    this.#cache.clear();
    this.#frozen = undefined;
  }

  /** Drop the frozen snapshot; the next `section()` re-reads memory files. */
  resetFrozen(): void {
    this.#frozen = undefined;
  }

  /**
   * The locked static prefix for this session. The memory part is frozen on first call;
   * TASTE may refresh between calls only when its content actually changed on disk, and Pi
   * section diffing keeps the previously sent bytes stable unless it really changed.
   */
  async section(): Promise<string | undefined> {
    // Fully frozen after first read: section renders happen per request, so re-reading
    // TASTE each time would add latency to every generation. invalidate() unfreezes all.
    if (this.#frozen !== undefined) return this.#frozen || undefined;
    const settings = sovereignSettings().value;
    const mode = settings.harnessMode;
    const [taste, memory, user, ledger] = await Promise.all([
      this.#read("TASTE.md"),
      this.#read("MEMORY.md"),
      this.#read("USER.md"),
      loadLessons(this.#workspace),
    ]);
    const parts: string[] = [
      `Sovereign harness mode: ${mode}. ` +
        (mode === "codex"
          ? "Be terse: act, then verify with tests/build, minimal prose."
          : mode === "opencode"
            ? "OpenCode mode: terminal-first agent. Read before writing, make minimal diffs, run commands/tests to verify, and keep prose short."
            : mode === "god"
              ? "Sovereign God Mode is on: act autonomously, verify every change."
              : mode === "hermes"
                ? "Evolution mode: after complex repeatable work, capture it as a skill and record memory."
                : "Antigravity mode: plan visibly (.agents/artifacts), execute modularly, verify, then walkthrough."),
    ];
    if (taste.trim())
      parts.push(
        `## TASTE.md (coding style & architecture preferences)\n${clip(taste, TASTE_PREFIX_BUDGET_CHARS)}`,
      );
    if (memory.trim())
      parts.push(
        `## MEMORY.md (frozen for this session)\n${clip(memory, MEMORY_PREFIX_BUDGET_CHARS)}`,
      );
    if (user.trim())
      parts.push(`## USER.md (frozen for this session)\n${clip(user, MEMORY_PREFIX_BUDGET_CHARS)}`);
    const lessons = formatLessonsForPrompt(pruneLessons(ledger), 1200);
    if (lessons) parts.push(`## Workspace lessons\n${lessons}`);
    this.#frozen = parts.join("\n\n");
    return this.#frozen || undefined;
  }
}

/** Section provider compatible with pi-durable `section()` factory signature. */
export function sovereignSection(reader: SovereignPrefixReader): () => Promise<string | undefined> {
  return () => reader.section();
}
