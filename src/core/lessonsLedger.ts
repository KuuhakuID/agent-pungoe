import type { PungoeWorkspace } from "../workspace/pungoeWorkspace";

const LESSONS_PATH = ".agents/lessons.json";

export interface LessonInput {
  scope: string;
  symptom: string;
  fix: string;
}

export interface LessonEntry extends LessonInput {
  id: string;
  hits: number;
  updatedAt: string;
}

export type LessonsLedger = readonly Readonly<LessonEntry>[];

export async function loadLessons(
  workspace: Pick<PungoeWorkspace, "readText">,
): Promise<LessonsLedger> {
  try {
    const value: unknown = JSON.parse(await workspace.readText(LESSONS_PATH));
    if (!Array.isArray(value) || !value.every(isLesson)) return [];
    return value;
  } catch {
    return [];
  }
}

export async function saveLessons(
  workspace: Pick<PungoeWorkspace, "writeText">,
  ledger: LessonsLedger,
): Promise<void> {
  await workspace.writeText(LESSONS_PATH, JSON.stringify(ledger, null, 2) + "\n");
}

function isLesson(value: unknown): value is LessonEntry {
  if (!value || typeof value !== "object") return false;
  const { id, scope, symptom, fix, hits, updatedAt } = value as Partial<LessonEntry>;
  return (
    [id, scope, symptom, fix, updatedAt].every((field) => typeof field === "string") &&
    typeof hits === "number" &&
    Number.isSafeInteger(hits) &&
    hits > 0
  );
}

function oneLine(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

function normalize(value: string): string {
  return oneLine(value).toLowerCase();
}

export function recordLesson(
  ledger: LessonsLedger,
  input: LessonInput,
  nowIso = new Date().toISOString(),
): LessonsLedger {
  const scope = normalize(input.scope);
  const symptom = normalize(input.symptom);
  const index = ledger.findIndex(
    (entry) => normalize(entry.scope) === scope && normalize(entry.symptom) === symptom,
  );
  const previous = ledger[index];
  const lesson: LessonEntry = {
    id: previous?.id ?? JSON.stringify([scope, symptom]),
    scope: input.scope.trim(),
    symptom: input.symptom.trim(),
    fix: input.fix.trim(),
    hits: (previous?.hits ?? 0) + 1,
    updatedAt: nowIso,
  };
  if (!previous) return [...ledger, lesson];
  const next = [...ledger];
  next[index] = lesson;
  return next;
}

/** Rank by frequency, then the most recent ISO timestamp, then ledger order. */
export function pruneLessons(ledger: LessonsLedger, maxEntries = 100): LessonsLedger {
  return [...ledger]
    .sort(
      (left, right) =>
        right.hits - left.hits ||
        Number(right.updatedAt > left.updatedAt) - Number(left.updatedAt > right.updatedAt),
    )
    .slice(0, Math.max(0, Math.floor(maxEntries) || 0));
}

export function formatLessonsForPrompt(
  ledger: LessonsLedger,
  maxChars = 2_000,
  scopeFilter?: string,
): string {
  const scope = scopeFilter === undefined ? undefined : normalize(scopeFilter);
  const budget = Math.max(0, Math.floor(maxChars) || 0);
  const lines: string[] = [];
  let remaining = budget;
  for (const lesson of pruneLessons(ledger, ledger.length)) {
    if (scope !== undefined && normalize(lesson.scope) !== scope) continue;
    const line = `- [${oneLine(lesson.scope)}] ${oneLine(lesson.symptom)} → ${oneLine(lesson.fix)} (${lesson.hits} ${lesson.hits === 1 ? "hit" : "hits"})`;
    const length = line.length + Number(lines.length > 0);
    if (length > remaining) continue;
    lines.push(line);
    remaining -= length;
  }
  return lines.join("\n");
}
