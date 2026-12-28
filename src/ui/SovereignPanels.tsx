import { FileText, RotateCcw } from "lucide-preact";
import { useCallback, useEffect, useState } from "preact/hooks";
import type { AgentController } from "../app/agentController";
import type { ShadowCheckpoint } from "../core/shadowGit";
import { Sheet } from "./Sheet";

export const ARTIFACT_FILES = [
  { id: "task", label: "task.md", path: ".agents/artifacts/task.md" },
  { id: "plan", label: "implementation_plan.md", path: ".agents/artifacts/implementation_plan.md" },
  { id: "walkthrough", label: "walkthrough.md", path: ".agents/artifacts/walkthrough.md" },
] as const;

type ArtifactTab = (typeof ARTIFACT_FILES)[number]["id"];

/**
 * Artifact drawer: live tabs for the Antigravity workflow artifacts.
 * Reads via the controller's workspace; refreshes on open and on a manual reload tap.
 */
export function ArtifactDrawer({
  controller,
  onClose,
}: {
  controller: AgentController;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<ArtifactTab>("task");
  const [contents, setContents] = useState<Record<string, string>>({});
  const [reloadKey, setReloadKey] = useState(0);

  const load = useCallback(async () => {
    const workspace = controller.state.workspace;
    if (!workspace) return;
    const next: Record<string, string> = {};
    for (const file of ARTIFACT_FILES) {
      try {
        next[file.path] = await controller.readWorkspaceText(file.path);
      } catch {
        next[file.path] = "";
      }
    }
    setContents(next);
  }, [controller, reloadKey]);

  useEffect(() => {
    void load();
  }, [load]);

  const active = ARTIFACT_FILES.find((f) => f.id === tab) ?? ARTIFACT_FILES[0]!;
  const body = contents[active.path] ?? "";

  return (
    <Sheet class="sovereign-artifacts" onClose={onClose}>
      {() => (
        <>
          <header class="sheet-header">
            <div>
              <h2>Artifacts</h2>
              <small>.agents/artifacts — live workflow documents</small>
            </div>
            <div class="sheet-header-actions">
              <button
                type="button"
                aria-label="Reload artifacts"
                onClick={() => setReloadKey((k) => k + 1)}
              >
                <RotateCcw size={16} strokeWidth={2} />
              </button>
            </div>
          </header>
          <div class="artifact-tabs" role="tablist" aria-label="Artifacts">
            {ARTIFACT_FILES.map((file) => (
              <button
                type="button"
                role="tab"
                aria-selected={tab === file.id}
                class={tab === file.id ? "selected" : undefined}
                key={file.id}
                onClick={() => setTab(file.id)}
              >
                <FileText size={13} strokeWidth={2} aria-hidden="true" />
                <span>{file.label}</span>
              </button>
            ))}
          </div>
          <div class="artifact-body">
            {body.trim() ? (
              <pre class="artifact-text">{body}</pre>
            ) : (
              <p class="artifact-empty">
                {active.label} is empty or missing. In Antigravity mode the agent writes it during
                plan/execute/verify; ask it to create the artifact, then reload here.
              </p>
            )}
          </div>
        </>
      )}
    </Sheet>
  );
}

/**
 * Checkpoint timeline: Shadow Git snapshots (Terminal folders) or per-turn edit
 * snapshots (SAF folders, via the upstream edits summary). 1-tap restore.
 */
export function CheckpointTimeline({
  controller,
  onClose,
  onToast,
}: {
  controller: AgentController;
  onClose: () => void;
  onToast: (message: string) => void;
}) {
  const [checkpoints, setCheckpoints] = useState<ShadowCheckpoint[] | undefined>(undefined);
  const [mode, setMode] = useState<"git" | "edits" | "none">("none");
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void (async () => {
      const loaded = await controller.shadowCheckpoints().catch(() => undefined);
      if (!live || !loaded) return;
      setCheckpoints(loaded.checkpoints);
      setMode(loaded.mode);
    })();
    return () => {
      live = false;
    };
  }, [controller]);

  const restore = async (id: string) => {
    setBusyId(id);
    try {
      const message = await controller.restoreShadowCheckpoint(id);
      onToast(message);
      onClose();
    } catch (error) {
      onToast(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyId(null);
      setConfirmId(null);
    }
  };

  return (
    <Sheet class="sovereign-checkpoints" onClose={onClose}>
      {() => (
        <>
          <header class="sheet-header">
            <div>
              <h2>Checkpoints</h2>
              <small>
                {mode === "git"
                  ? "Shadow Git snapshots (.acode-shadow-git)"
                  : mode === "edits"
                    ? "Per-turn snapshots (SAF fallback)"
                    : "No checkpoints yet"}
              </small>
            </div>
          </header>
          <div class="checkpoint-body">
            {checkpoints === undefined ? (
              <p class="checkpoint-empty">Loading checkpoints…</p>
            ) : checkpoints.length === 0 ? (
              <p class="checkpoint-empty">
                No checkpoints yet. Sovereign snapshots a hidden git commit before every mutating
                turn in Terminal folders; SAF folders keep per-turn edit snapshots instead.
              </p>
            ) : (
              <ul class="checkpoint-list">
                {checkpoints.map((cp) => (
                  <li key={cp.id} class="checkpoint-row">
                    <div class="checkpoint-copy">
                      <strong>{cp.label}</strong>
                      <small>
                        {new Date(cp.timestamp).toLocaleString()} · {cp.id}
                      </small>
                      {cp.summary ? <span class="checkpoint-summary">{cp.summary}</span> : null}
                    </div>
                    {confirmId === cp.id ? (
                      <button
                        type="button"
                        class="checkpoint-restore confirm"
                        disabled={busyId === cp.id}
                        onClick={() => void restore(cp.id)}
                      >
                        {busyId === cp.id ? "Restoring…" : "Confirm restore"}
                      </button>
                    ) : (
                      <button
                        type="button"
                        class="checkpoint-restore"
                        onClick={() => setConfirmId(cp.id)}
                        aria-label={`Restore checkpoint ${cp.label}`}
                      >
                        <RotateCcw size={14} strokeWidth={2} aria-hidden="true" />
                        <span>Restore</span>
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </>
      )}
    </Sheet>
  );
}
