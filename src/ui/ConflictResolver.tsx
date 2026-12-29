import { diffLines } from "diff";
import { useMemo, useState } from "preact/hooks";

export interface ConflictResolverProps {
  base: string;
  manual: string;
  proposed: string;
  onResolve: (merged: string) => void;
}

type MergeInput = Omit<ConflictResolverProps, "onResolve">;
type Edit = { start: number; end: number; text: string; side: "manual" | "proposed" };
export type MergeHunk = { text: string } | ({ line: number } & MergeInput);

function lineEdits(base: string, next: string, side: Edit["side"]): Edit[] {
  const edits: Edit[] = [];
  let cursor = 0;
  let edit: Edit | undefined;
  for (const part of diffLines(base, next)) {
    if (!part.added && !part.removed) {
      cursor += part.count;
      edit = undefined;
      continue;
    }
    if (!edit) {
      edit = { start: cursor, end: cursor, text: "", side };
      edits.push(edit);
    }
    if (part.removed) {
      cursor += part.count;
      edit.end = cursor;
    } else {
      edit.text += part.value;
    }
  }
  return edits;
}

function replay(
  lines: readonly string[],
  start: number,
  end: number,
  edits: readonly Edit[],
): string {
  const parts: string[] = [];
  let cursor = start;
  for (const edit of edits) {
    parts.push(lines.slice(cursor, edit.start).join(""), edit.text);
    cursor = edit.end;
  }
  parts.push(lines.slice(cursor, end).join(""));
  return parts.join("");
}

/** Automatically combine disjoint and identical changes. Group overlapping edits into conflicts. */
export function buildMergeHunks({ base, manual, proposed }: MergeInput): MergeHunk[] {
  if (manual === proposed) return [{ text: manual }];
  if (manual === base) return [{ text: proposed }];
  if (proposed === base) return [{ text: manual }];
  const lines = base.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const edits = [
    ...lineEdits(base, manual, "manual"),
    ...lineEdits(base, proposed, "proposed"),
  ].sort((a, b) => a.start - b.start || a.end - b.end);
  const hunks: MergeHunk[] = [];
  let cursor = 0;
  let index = 0;
  while (index < edits.length) {
    const first = edits[index++];
    const start = first.start;
    let end = first.end;
    const group = [first];
    while (index < edits.length) {
      const edit = edits[index];
      if (edit.start >= end && !(start === end && edit.start === start && edit.end === end)) break;
      group.push(edit);
      end = Math.max(end, edit.end);
      index++;
    }
    const unchanged = lines.slice(cursor, start).join("");
    if (unchanged) hunks.push({ text: unchanged });
    const original = lines.slice(start, end).join("");
    const left = replay(
      lines,
      start,
      end,
      group.filter(({ side }) => side === "manual"),
    );
    const right = replay(
      lines,
      start,
      end,
      group.filter(({ side }) => side === "proposed"),
    );
    if (left === right || right === original) hunks.push({ text: left });
    else if (left === original) hunks.push({ text: right });
    else hunks.push({ line: start + 1, base: original, manual: left, proposed: right });
    cursor = end;
  }
  const remaining = lines.slice(cursor).join("");
  if (remaining) hunks.push({ text: remaining });
  return hunks;
}

export function ConflictResolver({ base, manual, proposed, onResolve }: ConflictResolverProps) {
  const hunks = useMemo(
    () => buildMergeHunks({ base, manual, proposed }),
    [base, manual, proposed],
  );
  const [draft, setDraft] = useState<{ hunks: MergeHunk[]; choices: Record<number, string> }>();
  const choices = draft?.hunks === hunks ? draft.choices : {};
  const select = (index: number, text: string) =>
    setDraft((current) => ({
      hunks,
      choices: { ...(current?.hunks === hunks ? current.choices : {}), [index]: text },
    }));
  const unresolved = hunks.filter(
    (hunk, index) => !("text" in hunk) && choices[index] === undefined,
  ).length;

  return (
    <section class="oc-body" aria-label="Conflict resolver">
      {hunks.map((hunk, index) => {
        if ("text" in hunk) return null;
        return (
          <fieldset key={index}>
            <legend>Conflict at base line {hunk.line}</legend>
            {(["base", "manual", "proposed"] as const).map((side) => (
              <div key={side}>
                <strong>{side[0].toUpperCase() + side.slice(1)}</strong>
                <pre class="oc-output">{hunk[side] || "(empty)"}</pre>
              </div>
            ))}
            <div class="diagnostics-row">
              <button
                type="button"
                class="sovereign-chip"
                onClick={() => select(index, hunk.manual)}
              >
                Accept manual
              </button>
              <button
                type="button"
                class="sovereign-chip"
                onClick={() => select(index, hunk.proposed)}
              >
                Accept proposed
              </button>
            </div>
            <label class="oc-field">
              <span>Edit merged hunk</span>
              <textarea
                class="oc-input"
                spellcheck={false}
                value={choices[index] ?? ""}
                onInput={(event) => select(index, event.currentTarget.value)}
              />
            </label>
          </fieldset>
        );
      })}
      <p role="status">
        {unresolved
          ? `${unresolved} unresolved ${unresolved === 1 ? "conflict" : "conflicts"}`
          : "Merge ready"}
      </p>
      <button
        type="button"
        class="sovereign-chip"
        disabled={unresolved > 0}
        onClick={() =>
          onResolve(
            hunks.map((hunk, index) => ("text" in hunk ? hunk.text : choices[index])).join(""),
          )
        }
      >
        Apply merged result
      </button>
    </section>
  );
}
