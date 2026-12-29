import { FileText, RotateCcw } from "lucide-preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type { AgentController } from "../app/agentController";
import { getBootSnapshot as localBootSnapshot } from "../core/bootMetrics";
import { buildDiagnosticsReport } from "../core/diagnosticsReport";
import { scanDiffForLeaks, type LeakFinding } from "../core/leakGuard";
import type { ShadowCheckpoint } from "../core/shadowGit";
import { sovereignSettings } from "../core/sovereignSettings";
import { OPENCODE_BRIDGE_PORT, type OpenCodeBridgeHealth } from "../opencode/bridgeSource";
import { redactSecrets } from "../platform/secretRedaction";
import { CopyButton } from "./CopyButton";
import { Sheet } from "./Sheet";
import { MemoryEditor } from "./MemoryEditor";
import { PromptPackPicker } from "./PromptPackPicker";
import { ShadowGitTimeline } from "./ShadowGitTimeline";
import { SkillBrowser } from "./SkillBrowser";

export function BridgeHealthStatus({ health }: { health?: OpenCodeBridgeHealth }) {
  return (
    <span
      class="health-badge"
      data-health={health?.ok ? "ok" : "warn"}
      role="status"
      title={health?.error}
    >
      Bridge Health ({OPENCODE_BRIDGE_PORT}) ·{" "}
      {health
        ? `${health.ok ? "Online" : "Offline"} · ${health.version ? `v${redactSecrets(health.version)} · ` : ""}${health.models.length} models`
        : "Checking…"}
    </span>
  );
}

const OEM_GUIDES = [
  {
    name: "vivo / iQOO · Funtouch OS",
    hint: /\b(?:vivo|iqoo)\b/i,
    autostart:
      "Settings → Apps → Special app access → Autostart → enable Acode. Some builds label Apps as Apps & notifications.",
    battery:
      "Settings → Battery → Background power consumption management (or High background power consumption) → allow Acode to run in the background.",
    debugging:
      "Settings → About phone → Software information → tap Build number seven times. Open Settings → System (or System management) → Developer options.",
  },
  {
    name: "Xiaomi / Redmi / POCO · HyperOS",
    hint: /\b(?:xiaomi|redmi|poco)\b/i,
    autostart: "Settings → Apps → Permissions → Background autostart → enable Acode.",
    battery: "Settings → Apps → Manage apps → Acode → Battery saver → No restrictions.",
    debugging:
      "Settings → About phone → Detailed info and specs → tap OS version seven times (on some builds, tap the OS version on About phone). Open Settings → Additional settings → Developer options.",
  },
  {
    name: "OPPO / realme / OnePlus · ColorOS",
    hint: /\b(?:oppo|realme|oneplus)\b/i,
    autostart: "Settings → Apps → Auto launch → enable Acode.",
    battery:
      "Settings → Battery → Power saving settings → App battery management → Acode → Allow background activity.",
    debugging:
      "Settings → About device → Version → tap Version number seven times. Open Settings → Additional settings (or System & updates) → Developer options.",
  },
  {
    name: "Samsung · One UI",
    hint: /\b(?:samsung|SM-[A-Z0-9]+)\b/i,
    autostart:
      "Open Acode once after reboot. To keep it eligible for background work, go to Settings → Battery → Background usage limits → Never auto sleeping apps (or Never sleeping apps) → + → Acode → Add.",
    battery:
      "Settings → Apps → Acode → Battery → Unrestricted. On older builds, find Background usage limits under Battery and device care → Battery.",
    debugging:
      "Settings → About phone → Software information → tap Build number seven times. Return to Settings → Developer options.",
  },
] as const;

const DIAGNOSTICS_PATH = ".agents/diagnostics-report.md";

export function DeviceDoctorSheet({
  controller,
  onClose,
  getBootSnapshot = localBootSnapshot,
  onInsertPrompt,
}: {
  controller: AgentController;
  onClose: () => void;
  getBootSnapshot?: typeof localBootSnapshot;
  onInsertPrompt?: (prompt: string) => void;
}) {
  const userAgent = navigator.userAgent;
  const [oem, setOem] = useState(OEM_GUIDES.findIndex((guide) => guide.hint.test(userAgent)));
  const [bridge, setBridge] = useState<OpenCodeBridgeHealth>();
  const [refreshing, setRefreshing] = useState(true);
  const [deviceStatus, setDeviceStatus] = useState("");
  const [checking, setChecking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveStatus, setSaveStatus] = useState("");
  const [view, setView] = useState<"Skills" | "Prompt packs" | "Memory">();
  const readMemory = useCallback(
    (path: string) => controller.readWorkspaceText(path, true),
    [controller],
  );
  const boot = getBootSnapshot();
  const guide = OEM_GUIDES[oem];

  useEffect(() => {
    let active = true;
    void controller.getOpenCodeBridgeHealth().then((health) => {
      if (!active) return;
      setBridge(health);
      setRefreshing(false);
    });
    return () => {
      active = false;
    };
  }, [controller]);

  const refresh = async () => {
    setRefreshing(true);
    setBridge(undefined);
    try {
      setBridge(await controller.getOpenCodeBridgeHealth());
    } finally {
      setRefreshing(false);
    }
  };
  const checkAdb = async () => {
    setChecking(true);
    try {
      setDeviceStatus(redactSecrets(await controller.checkDeviceDoctor()));
    } catch (error) {
      setDeviceStatus(redactSecrets(error instanceof Error ? error.message : String(error)));
    } finally {
      setChecking(false);
    }
  };
  const report = () => {
    const { providerId, modelId } = controller.state.settings;
    return buildDiagnosticsReport({
      timestamp: new Date().toISOString(),
      boot: getBootSnapshot(),
      providerId,
      modelId,
      settings: sovereignSettings().value,
      bridge,
      deviceStatus,
      userAgent,
    });
  };
  const save = async () => {
    setSaving(true);
    setSaveStatus("");
    try {
      const target = await controller.writeWorkspaceText(DIAGNOSTICS_PATH, report());
      setSaveStatus(
        target === "buffer"
          ? "Report updated in the editor. Save the open tab to write it to disk."
          : "Diagnostics report saved.",
      );
    } catch (error) {
      setSaveStatus(redactSecrets(error instanceof Error ? error.message : String(error)));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Sheet class="sovereign-opencode" onClose={onClose}>
      {() => (
        <>
          <header class="sheet-header">
            <h2>Device Doctor</h2>
          </header>
          <div class="oc-body device-doctor">
            <nav class="prompt-pack" aria-label="Workspace panels">
              {(["Skills", "Prompt packs", "Memory"] as const).map((item) => (
                <button
                  type="button"
                  key={item}
                  class="sovereign-chip"
                  aria-pressed={view === item}
                  disabled={item !== "Prompt packs" && !controller.state.workspace}
                  onClick={() => setView(view === item ? undefined : item)}
                >
                  {item}
                </button>
              ))}
            </nav>
            {view === "Skills" && (
              <SkillBrowser
                skills={controller.skillCards()}
                onToggle={(name, enabled) => controller.setSkillEnabled(name, enabled)}
              />
            )}
            {view === "Prompt packs" && onInsertPrompt && (
              <PromptPackPicker
                custom={controller.state.commands
                  .filter(({ source }) => source === "prompt")
                  .map(({ name }) => name)}
                onPick={(prompt) => {
                  onClose();
                  onInsertPrompt(prompt);
                }}
              />
            )}
            {view === "Memory" && (
              <MemoryEditor
                read={readMemory}
                save={(path, text) => controller.writeWorkspaceText(path, text)}
              />
            )}
            <section>
              <h3>Cold start · {boot.totalMs.toFixed(1)} ms</h3>
              {boot.marks.length > 0 ? (
                <ul>
                  {boot.marks.map(({ stage, atMs }, index) => (
                    <li key={`${stage}-${index}`}>
                      {stage} · {atMs.toFixed(1)} ms
                    </li>
                  ))}
                </ul>
              ) : (
                <p>Boot marks are unavailable.</p>
              )}
            </section>
            <section class="diagnostics-row">
              <BridgeHealthStatus health={bridge} />
              <button
                type="button"
                class="sovereign-chip"
                onClick={() => void refresh()}
                disabled={refreshing}
              >
                Refresh
              </button>
            </section>
            <section>
              <div class="diagnostics-row">
                <h3>ADB status and battery</h3>
                <button
                  type="button"
                  class="sovereign-chip"
                  onClick={() => void checkAdb()}
                  disabled={checking}
                >
                  {checking ? "Checking…" : "Check ADB"}
                </button>
              </div>
              {deviceStatus && (
                <pre class="oc-output" role="status">
                  {deviceStatus}
                </pre>
              )}
            </section>
            <section>
              <label class="oc-field">
                <span>OEM survival guide</span>
                <select
                  class="oc-input"
                  value={oem}
                  onChange={(event) => setOem(Number(event.currentTarget.value))}
                >
                  <option value={-1}>Select your device family</option>
                  {OEM_GUIDES.map((item, index) => (
                    <option key={item.name} value={index}>
                      {item.name}
                    </option>
                  ))}
                </select>
              </label>
              {guide && (
                <ol>
                  <li>
                    <strong>Autostart.</strong> {guide.autostart}
                  </li>
                  <li>
                    <strong>Battery.</strong> {guide.battery}
                  </li>
                  <li>
                    <strong>Wireless Debugging.</strong> {guide.debugging} On Android 11 or later,
                    connect to Wi-Fi, enable Wireless debugging, and choose Pair device with pairing
                    code. In ADB, pair with the address and port in the pairing dialog. Then connect
                    using the IP address and port on the main Wireless debugging screen.
                  </li>
                </ol>
              )}
            </section>
            <section>
              <div class="diagnostics-row">
                <h3>Diagnostics report</h3>
                <CopyButton getText={report} label="Copy diagnostics report" />
                <button
                  type="button"
                  class="sovereign-chip"
                  disabled={saving || !controller.state.workspace}
                  onClick={() => void save()}
                >
                  {saving ? "Saving…" : `Save ${DIAGNOSTICS_PATH}`}
                </button>
              </div>
              {!controller.state.workspace && <p>Open a project folder to save the report.</p>}
              {saveStatus && <p role="status">{saveStatus}</p>}
            </section>
            <DiffLeakScanner />
          </div>
        </>
      )}
    </Sheet>
  );
}

export function DiffLeakScanner() {
  const input = useRef<HTMLTextAreaElement>(null);
  const [findings, setFindings] = useState<LeakFinding[]>();
  return (
    <section class="diff-leak-scanner">
      <textarea
        ref={input}
        aria-label="Paste diff or text"
        placeholder="Paste diff or text"
        spellcheck={false}
      />
      <button
        type="button"
        class="sovereign-chip"
        onClick={() => {
          const field = input.current;
          if (!field) return;
          const text = field.value;
          field.value = "";
          const diff = /^(?:diff --git |@@ |--- [^\r\n]+\r?\n\+\+\+ )/m.test(text)
            ? text
            : text.replace(/^/gm, "+ ");
          setFindings(scanDiffForLeaks(diff));
        }}
      >
        Scan Diff for Leaks
      </button>
      {findings && (
        <>
          <p role="status">
            {findings.length} {findings.length === 1 ? "finding" : "findings"}
          </p>
          {findings.length > 0 && (
            <ul>
              {findings.map(({ line, kind, message }) => (
                <li key={`${line}-${kind}`}>
                  Line {line} · {kind} · {message}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}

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
  const inspect = useCallback(
    async (id: string) => redactSecrets(await controller.inspectShadowCheckpoint(id)),
    [controller],
  );

  useEffect(() => {
    let live = true;
    void (async () => {
      const loaded = await controller.shadowCheckpoints().catch(() => undefined);
      if (!live) return;
      setCheckpoints(loaded?.checkpoints ?? []);
      setMode(loaded?.mode ?? "none");
    })();
    return () => {
      live = false;
    };
  }, [controller]);

  const restore = async (id: string) => {
    try {
      const message = await controller.restoreShadowCheckpoint(id);
      onToast(message);
      onClose();
    } catch (error) {
      onToast(redactSecrets(error instanceof Error ? error.message : String(error)));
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
              <ShadowGitTimeline
                checkpoints={checkpoints}
                onInspect={mode === "git" ? inspect : undefined}
                onRollback={restore}
              />
            )}
          </div>
        </>
      )}
    </Sheet>
  );
}
