/**
 * Hermes Memory Store: budgeted MEMORY.md / USER.md with atomic add/replace/remove.
 *
 * Files live in the workspace root (seeded by FirstBoot). Writes go through
 * `writeText` immediately, but the prompt prefix is frozen per session
 * (see `promptCache.ts`), so a mid-session memory write never breaks the KV prefix.
 *
 * Budgets mirror Hermes defaults: MEMORY ≤ 2_200 chars, USER ≤ 1_375 chars.
 * Entries are separated by `§` (section sign) like Hermes; plain text files without
 * separators are treated as one entry so seeding a template still works.
 */
import type { PungoeWorkspace } from "../workspace/pungoeWorkspace";

export const MEMORY_FILE = "MEMORY.md";
export const USER_FILE = "USER.md";
export const MEMORY_BUDGET_CHARS = 2_200;
export const USER_BUDGET_CHARS = 1_375;
export const ENTRY_SEPARATOR = "\n§\n";

export type MemoryKind = "memory" | "user";

const FILE_FOR: Record<MemoryKind, string> = { memory: MEMORY_FILE, user: USER_FILE };
const BUDGET_FOR: Record<MemoryKind, number> = {
  memory: MEMORY_BUDGET_CHARS,
  user: USER_BUDGET_CHARS,
};

export function parseEntries(content: string): string[] {
  const trimmed = content.trim();
  if (!trimmed) return [];
  if (!trimmed.includes("§")) return [trimmed];
  return trimmed
    .split("§")
    .map((part) => part.trim())
    .filter(Boolean);
}

export function serializeEntries(entries: readonly string[]): string {
  return entries.join(ENTRY_SEPARATOR);
}

export type MemoryOpResult = {
  ok: boolean;
  message: string;
  entries: string[];
  chars: number;
  budget: number;
};

export class HermesMemoryStore {
  #workspace: PungoeWorkspace;
  /** Called after a successful write so the prompt reader can refresh its TTL cache. */
  #onWrite?: (kind: MemoryKind) => void;

  constructor(workspace: PungoeWorkspace, onWrite?: (kind: MemoryKind) => void) {
    this.#workspace = workspace;
    this.#onWrite = onWrite;
  }

  async read(kind: MemoryKind): Promise<string[]> {
    try {
      const text = await this.#workspace.readText(FILE_FOR[kind]);
      return parseEntries(text);
    } catch {
      return [];
    }
  }

  async #write(kind: MemoryKind, entries: string[]): Promise<MemoryOpResult> {
    const budget = BUDGET_FOR[kind];
    const body = serializeEntries(entries);
    if (body.length > budget) {
      return {
        ok: false,
        message:
          `Refused: ${FILE_FOR[kind]} would be ${body.length} chars (budget ${budget}). ` +
          "Remove or shorten entries first.",
        entries,
        chars: body.length,
        budget,
      };
    }
    await this.#workspace.writeText(FILE_FOR[kind], body ? `${body}\n` : "");
    this.#onWrite?.(kind);
    return {
      ok: true,
      message: `Wrote ${entries.length} entr${entries.length === 1 ? "y" : "ies"} to ${FILE_FOR[kind]} (${body.length}/${budget} chars). Takes effect next session.`,
      entries,
      chars: body.length,
      budget,
    };
  }

  async add(kind: MemoryKind, text: string): Promise<MemoryOpResult> {
    const clean = text.trim();
    if (!clean) return this.#reject(kind, "Entry text is empty.");
    const entries = await this.read(kind);
    if (entries.some((entry) => entry.toLowerCase() === clean.toLowerCase())) {
      return {
        ok: true,
        message: "That entry already exists; nothing changed.",
        entries,
        chars: serializeEntries(entries).length,
        budget: BUDGET_FOR[kind],
      };
    }
    entries.push(clean);
    return this.#write(kind, entries);
  }

  async replace(kind: MemoryKind, oldText: string, newText: string): Promise<MemoryOpResult> {
    const cleanNew = newText.trim();
    if (!cleanNew) return this.#reject(kind, "Replacement text is empty.");
    const entries = await this.read(kind);
    const needle = oldText.trim().toLowerCase();
    const index = entries.findIndex(
      (entry) => entry.toLowerCase() === needle || entry.toLowerCase().includes(needle),
    );
    if (index < 0) return this.#reject(kind, `No entry matching "${oldText.slice(0, 60)}".`);
    entries[index] = cleanNew;
    return this.#write(kind, entries);
  }

  async remove(kind: MemoryKind, text: string): Promise<MemoryOpResult> {
    const entries = await this.read(kind);
    const needle = text.trim().toLowerCase();
    const index = entries.findIndex(
      (entry) => entry.toLowerCase() === needle || entry.toLowerCase().includes(needle),
    );
    if (index < 0) return this.#reject(kind, `No entry matching "${text.slice(0, 60)}".`);
    entries.splice(index, 1);
    return this.#write(kind, entries);
  }

  #reject(kind: MemoryKind, message: string): Promise<MemoryOpResult> {
    return Promise.resolve({
      ok: false,
      message,
      entries: [],
      chars: 0,
      budget: BUDGET_FOR[kind],
    });
  }
}
