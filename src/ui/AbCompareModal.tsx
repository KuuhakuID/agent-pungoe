import { useState } from "preact/hooks";

export type AbCompareSide = {
  readonly model: string;
  readonly response: string;
  readonly latencyMs?: number;
  readonly promptTokens?: number;
  readonly completionTokens?: number;
  readonly totalTokens?: number;
  readonly error?: string;
};

export type AbCompareChoice = "a" | "b" | "merge";

export interface AbCompareModalProps {
  prompt?: string;
  a: AbCompareSide;
  b: AbCompareSide;
  onPick?: (choice: "a" | "b", side: AbCompareSide) => void;
  onMerge?: (merged: string, sides: { a: AbCompareSide; b: AbCompareSide }) => void;
  onClose?: () => void;
  initialMerge?: string;
}

export function formatCompareMetadata(side: AbCompareSide): string {
  const parts: string[] = [];
  if (
    typeof side.latencyMs === "number" &&
    Number.isFinite(side.latencyMs) &&
    side.latencyMs >= 0
  ) {
    parts.push(
      side.latencyMs < 1000
        ? `${Math.round(side.latencyMs)} ms`
        : `${(side.latencyMs / 1000).toFixed(2)} s`,
    );
  }
  const promptTokens = side.promptTokens;
  const completionTokens = side.completionTokens;
  const total =
    typeof side.totalTokens === "number" && Number.isFinite(side.totalTokens)
      ? side.totalTokens
      : (promptTokens ?? 0) + (completionTokens ?? 0);
  if (total > 0) {
    const detail =
      promptTokens !== undefined || completionTokens !== undefined
        ? ` (${promptTokens ?? 0} in / ${completionTokens ?? 0} out)`
        : "";
    parts.push(`${total} tokens${detail}`);
  }
  return parts.length ? parts.join(" · ") : "No metadata";
}

export function mergeResponses(a: AbCompareSide, b: AbCompareSide): string {
  return `### ${a.model}\n\n${a.response.trim()}\n\n### ${b.model}\n\n${b.response.trim()}\n`;
}

const overlayStyle = {
  position: "fixed",
  inset: "0",
  zIndex: "60",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  padding: "16px",
  background: "rgba(0, 0, 0, 0.5)",
} as const;

const cardStyle = {
  width: "min(100%, 960px)",
  maxHeight: "92vh",
  overflow: "auto",
  padding: "16px",
  borderRadius: "16px",
  border: "1px solid var(--line, #d0d5dd)",
  background: "var(--bg, #ffffff)",
  color: "var(--fg, #101828)",
} as const;

const gridStyle = {
  display: "grid",
  gridTemplateColumns: "repeat(2, minmax(0, 1fr))",
  gap: "12px",
} as const;

const paneStyle = {
  minWidth: "0",
  padding: "12px",
  borderRadius: "12px",
  border: "1px solid var(--line, #d0d5dd)",
  background: "var(--surface, transparent)",
} as const;

const responseStyle = {
  margin: "8px 0 0",
  whiteSpace: "pre-wrap",
  wordBreak: "break-word",
  fontFamily: "inherit",
  lineHeight: "1.5",
} as const;

const actionsStyle = {
  display: "flex",
  flexWrap: "wrap",
  gap: "8px",
  marginTop: "12px",
} as const;

function SidePane({
  label,
  side,
  onPick,
}: {
  label: "A" | "B";
  side: AbCompareSide;
  onPick?: (choice: "a" | "b", side: AbCompareSide) => void;
}) {
  const choice = label === "A" ? "a" : "b";
  return (
    <article
      class={`ab-compare-pane ab-compare-pane-${choice}`}
      data-side={choice}
      aria-label={`Model ${label} response`}
      style={paneStyle}
    >
      <header style={{ display: "flex", justifyContent: "space-between", gap: "8px" }}>
        <strong>{label === "A" ? "Model A" : "Model B"}</strong>
        <span style={{ color: "var(--muted, #667085)", fontSize: "12px" }}>{side.model}</span>
      </header>
      <div
        class="ab-compare-meta"
        data-testid={`ab-meta-${choice}`}
        style={{ marginTop: "4px", color: "var(--muted, #667085)", fontSize: "12px" }}
      >
        {formatCompareMetadata(side)}
      </div>
      {side.error ? (
        <p class="ab-compare-error" role="alert" style={{ color: "var(--danger, #b42318)" }}>
          {side.error}
        </p>
      ) : (
        <pre class="ab-compare-response" style={responseStyle}>
          {side.response}
        </pre>
      )}
      <div style={{ marginTop: "12px" }}>
        <button
          type="button"
          class="ab-compare-pick"
          data-pick={choice}
          disabled={Boolean(side.error)}
          onClick={() => onPick?.(choice, side)}
        >
          Pick {label}
        </button>
      </div>
    </article>
  );
}

export function AbCompareModal({
  prompt,
  a,
  b,
  onPick,
  onMerge,
  onClose,
  initialMerge,
}: AbCompareModalProps) {
  const [merging, setMerging] = useState(false);
  const [draft, setDraft] = useState(initialMerge ?? "");
  const canMerge = !a.error && !b.error;

  const beginMerge = () => {
    setDraft(initialMerge ?? mergeResponses(a, b));
    setMerging(true);
  };

  return (
    <div class="ab-compare-overlay" style={overlayStyle}>
      <section
        class="ab-compare-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Compare model responses"
        style={cardStyle}
      >
        <header
          class="ab-compare-header"
          style={{
            display: "flex",
            alignItems: "flex-start",
            justifyContent: "space-between",
            gap: "12px",
            marginBottom: "12px",
          }}
        >
          <div style={{ minWidth: "0" }}>
            <h2 style={{ margin: "0 0 4px", fontSize: "18px" }}>Compare responses</h2>
            {prompt ? (
              <p
                class="ab-compare-prompt"
                style={{
                  margin: "0",
                  color: "var(--muted, #667085)",
                  fontSize: "13px",
                  whiteSpace: "pre-wrap",
                }}
              >
                {prompt}
              </p>
            ) : null}
          </div>
          {onClose ? (
            <button
              type="button"
              class="ab-compare-close"
              aria-label="Close comparison"
              onClick={onClose}
            >
              Close
            </button>
          ) : null}
        </header>

        <div class="ab-compare-grid" style={gridStyle}>
          <SidePane label="A" side={a} onPick={onPick} />
          <SidePane label="B" side={b} onPick={onPick} />
        </div>

        <div class="ab-compare-actions" style={actionsStyle}>
          <button type="button" class="ab-compare-merge" disabled={!canMerge} onClick={beginMerge}>
            Merge
          </button>
          {merging ? (
            <>
              <button
                type="button"
                class="ab-compare-merge-confirm"
                onClick={() => onMerge?.(draft, { a, b })}
              >
                Use merged
              </button>
              <button
                type="button"
                class="ab-compare-merge-cancel"
                onClick={() => setMerging(false)}
              >
                Cancel merge
              </button>
            </>
          ) : null}
        </div>

        {merging ? (
          <label class="ab-compare-merge-editor" style={{ display: "block", marginTop: "12px" }}>
            <span style={{ display: "block", fontSize: "12px", marginBottom: "4px" }}>
              Merged response
            </span>
            <textarea
              class="ab-compare-merge-text"
              aria-label="Merged response"
              rows={8}
              value={draft}
              onInput={(event) => setDraft((event.currentTarget as HTMLTextAreaElement).value)}
              style={{
                width: "100%",
                boxSizing: "border-box",
                padding: "8px",
                borderRadius: "8px",
                border: "1px solid var(--line, #d0d5dd)",
                background: "var(--bg, #ffffff)",
                color: "inherit",
                fontFamily: "inherit",
              }}
            />
          </label>
        ) : null}
      </section>
    </div>
  );
}

export default AbCompareModal;
