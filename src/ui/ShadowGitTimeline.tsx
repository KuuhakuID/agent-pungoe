import { useEffect, useState } from "preact/hooks";
import type { ShadowCheckpoint } from "../core/shadowGit";

export function ShadowGitTimeline({
  checkpoints,
  onInspect,
  onRollback,
}: {
  checkpoints: ShadowCheckpoint[];
  onInspect?: (id: string) => Promise<string>;
  onRollback: (id: string) => Promise<void>;
}) {
  const [selected, setSelected] = useState(checkpoints[0]?.id);
  const [inspection, setInspection] = useState<{ id: string; text: string }>();
  const [confirmId, setConfirmId] = useState<string>();
  const [busy, setBusy] = useState(false);
  const checkpoint = checkpoints.find(({ id }) => id === selected) ?? checkpoints[0];
  const id = checkpoint?.id;
  const detail = inspection?.id === id ? inspection?.text : undefined;
  const confirm = id !== undefined && confirmId === id;

  useEffect(() => {
    if (!id || !onInspect) return;
    let active = true;
    void onInspect(id).then(
      (text) => {
        if (active) setInspection({ id, text });
      },
      () => {
        if (active) setInspection({ id, text: "Could not inspect this checkpoint." });
      },
    );
    return () => {
      active = false;
    };
  }, [id, onInspect]);

  if (!checkpoint) return <p class="checkpoint-empty">No checkpoints yet.</p>;
  return (
    <>
      <div class="checkpoint-dots" aria-label="Shadow Git timeline">
        {checkpoints.map((item) => (
          <button
            type="button"
            key={item.id}
            aria-label={`Inspect checkpoint ${item.label}`}
            title={item.label}
            aria-pressed={checkpoint.id === item.id}
            disabled={busy}
            onClick={() => {
              setConfirmId(undefined);
              setSelected(item.id);
            }}
          >
            <i aria-hidden="true" />
          </button>
        ))}
      </div>
      <div class="checkpoint-copy">
        <strong>{checkpoint.label}</strong>
        <small>
          {new Date(checkpoint.timestamp).toLocaleString()} · {checkpoint.id}
        </small>
        {(detail || checkpoint.summary) && (
          <pre class="checkpoint-summary">{detail || checkpoint.summary}</pre>
        )}
      </div>
      <div class="prompt-pack">
        <button
          type="button"
          class={`checkpoint-restore${confirm ? " confirm" : ""}`}
          disabled={busy}
          onClick={async () => {
            if (!confirm) {
              setConfirmId(checkpoint.id);
              return;
            }
            setBusy(true);
            try {
              await onRollback(checkpoint.id);
            } finally {
              setBusy(false);
              setConfirmId(undefined);
            }
          }}
        >
          {busy ? "Restoring…" : confirm ? "Confirm rollback" : "Rollback"}
        </button>
        {confirm && !busy && (
          <button type="button" class="sovereign-chip" onClick={() => setConfirmId(undefined)}>
            Cancel
          </button>
        )}
      </div>
    </>
  );
}
