import {
  Crown,
  GitBranch,
  History,
  HeartPulse,
  RefreshCw,
  RotateCcw,
  Settings,
  Shield,
  Terminal,
  Zap,
} from "lucide-preact";
import { useEffect, useState } from "preact/hooks";
import type { AgentController } from "../app/agentController";
import { sovereignSettings, type HarnessMode, type ProfileId } from "../core/sovereignSettings";
import { Sheet } from "./Sheet";

const MODES: Array<{ id: HarnessMode; label: string }> = [
  { id: "antigravity", label: "Antigravity" },
  { id: "codex", label: "Codex" },
  { id: "opencode", label: "OC" },
  { id: "hermes", label: "Hermes" },
  { id: "god", label: "God" },
];

const PROFILES: Array<{ id: ProfileId; label: string }> = [
  { id: "official", label: "Official" },
  { id: "proxy", label: "Proxy" },
  { id: "local", label: "Local" },
];

/**
 * Sovereign composer bar: compact mobile strip above the composer with 1-tap harness
 * mode switching, active profile, God Mode toggle, and Shadow Git rollback shortcuts.
 * Rendered only when the sovereign layer is enabled (always available; settings persist).
 */
export function SovereignBar({
  controller,
  onOpenCheckpoints,
  onOpenArtifacts,
  onOpenSettings,
  onOpenOpenCode,
  onOpenDeviceDoctor,
  phaseEnabled,
  onTogglePhase,
  onToast,
}: {
  controller: AgentController;
  onOpenCheckpoints: () => void;
  onOpenArtifacts: () => void;
  onOpenSettings: () => void;
  onOpenOpenCode: () => void;
  onOpenDeviceDoctor: () => void;
  phaseEnabled: boolean;
  onTogglePhase: () => void;
  onToast: (message: string) => void;
}) {
  const [settings, setSettings] = useState(sovereignSettings().value);
  const [syncingCatalog, setSyncingCatalog] = useState(false);
  useEffect(() => sovereignSettings().subscribe(setSettings), []);

  const syncCatalogs = async () => {
    if (syncingCatalog) return;
    setSyncingCatalog(true);
    try {
      const report = await controller.syncModelCatalogs({ force: true });
      const added = report.providers.reduce((sum, p) => sum + p.added.length, 0);
      const failed = report.providers.filter((p) => p.error).length;
      onToast(
        added || failed
          ? `Models synced: ${added} new${failed ? `, ${failed} provider error` : ""}`
          : "Models up to date",
      );
    } catch (error) {
      onToast(error instanceof Error ? error.message : String(error));
    } finally {
      setSyncingCatalog(false);
    }
  };

  const setMode = (mode: HarnessMode) => {
    sovereignSettings().update({
      harnessMode: mode,
      godMode: mode === "god" ? true : settings.godMode,
    });
    onToast(`Mode: ${MODES.find((m) => m.id === mode)?.label ?? mode}`);
  };
  const toggleGod = () => {
    const next = !settings.godMode;
    sovereignSettings().update({ godMode: next, harnessMode: next ? "god" : settings.harnessMode });
    onToast(
      next ? "Sovereign God Mode ON — no approval prompts" : "God Mode OFF — approvals restored",
    );
  };
  const cycleProfile = () => {
    const index = PROFILES.findIndex((p) => p.id === settings.profileId);
    const next = PROFILES[(index + 1) % PROFILES.length]!;
    sovereignSettings().update({ profileId: next.id });
    onToast(`Profile: ${next.label}`);
  };

  return (
    <div class="sovereign-bar" role="toolbar" aria-label="Sovereign controls">
      <button
        type="button"
        class="sovereign-chip"
        onClick={onOpenSettings}
        aria-label="Sovereign settings"
      >
        <Settings size={16} aria-hidden="true" />
      </button>
      <div class="sovereign-modes">
        {MODES.map((mode) => (
          <button
            type="button"
            key={mode.id}
            class={settings.harnessMode === mode.id ? "selected" : undefined}
            onClick={() => setMode(mode.id)}
            aria-pressed={settings.harnessMode === mode.id}
          >
            {mode.label}
          </button>
        ))}
      </div>
      <button
        type="button"
        class="sovereign-chip"
        aria-pressed={phaseEnabled}
        onClick={onTogglePhase}
      >
        Phases
      </button>
      <button
        type="button"
        class={`sovereign-god${settings.godMode ? " on" : ""}`}
        onClick={toggleGod}
        aria-pressed={settings.godMode}
        aria-label="Toggle Sovereign God Mode"
        title="Sovereign God Mode"
      >
        <Crown size={15} strokeWidth={2} aria-hidden="true" />
        <span>God</span>
      </button>
      <button
        type="button"
        class="sovereign-chip"
        onClick={cycleProfile}
        aria-label="Switch profile"
        title="Active profile (tap to switch)"
      >
        <Shield size={13} strokeWidth={2} aria-hidden="true" />
        <span>
          {PROFILES.find((p) => p.id === settings.profileId)?.label ?? settings.profileId}
        </span>
      </button>
      <button
        type="button"
        class="sovereign-chip"
        onClick={onOpenArtifacts}
        aria-label="Open artifacts"
        title="task.md / implementation_plan.md / walkthrough.md"
      >
        <GitBranch size={13} strokeWidth={2} aria-hidden="true" />
        <span>Artifacts</span>
      </button>
      <button
        type="button"
        class="sovereign-chip"
        onClick={onOpenCheckpoints}
        aria-label="Open checkpoint timeline"
        title="Shadow Git checkpoints"
      >
        <History size={13} strokeWidth={2} aria-hidden="true" />
        <span>Rollback</span>
      </button>
      <button
        type="button"
        class="sovereign-chip sovereign-lan"
        onClick={() => {
          const next = !settings.lanUnlock;
          sovereignSettings().update({ lanUnlock: next });
          onToast(next ? "LAN unlock ON — private hosts reachable" : "LAN unlock OFF");
        }}
        aria-pressed={settings.lanUnlock}
        title="LAN unlock (localhost/private hosts)"
      >
        <Zap size={13} strokeWidth={2} aria-hidden="true" />
        <span>LAN{settings.lanUnlock ? " on" : ""}</span>
      </button>
      <button
        type="button"
        class="sovereign-chip sovereign-sync"
        onClick={() => void syncCatalogs()}
        disabled={syncingCatalog}
        aria-label="Sync model catalogs from all providers"
        title="Pull the newest model list from every active provider"
      >
        <RefreshCw
          size={13}
          strokeWidth={2}
          aria-hidden="true"
          class={syncingCatalog ? "spinning" : undefined}
        />
        <span>{syncingCatalog ? "Syncing" : "Sync"}</span>
      </button>
      <button
        type="button"
        class="sovereign-chip sovereign-opencode"
        onClick={onOpenOpenCode}
        aria-label="Open OpenCode panel"
        title="OpenCode GUI — run the CLI without the terminal"
      >
        <Terminal size={13} strokeWidth={2} aria-hidden="true" />
        <span>OpenCode</span>
      </button>
      <button
        type="button"
        class="sovereign-chip"
        onClick={onOpenDeviceDoctor}
        aria-label="Device Doctor"
        title="Device Doctor"
      >
        <HeartPulse size={13} strokeWidth={2} aria-hidden="true" />
      </button>
      <span class="sovereign-model" title={controller.state.model?.id ?? ""}>
        {controller.state.model?.name ?? "—"}
      </span>
    </div>
  );
}

export function modeOf(settings: ReturnType<typeof sovereignSettings>["value"]): HarnessMode {
  return settings.harnessMode;
}

export function SovereignHint({ onOpenCheckpoints }: { onOpenCheckpoints: () => void }) {
  return (
    <button type="button" class="sovereign-rollback-hint" onClick={onOpenCheckpoints}>
      <RotateCcw size={13} strokeWidth={2} aria-hidden="true" />
      <span>Shadow checkpoints available</span>
    </button>
  );
}

export function SovereignSheet({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: () => preact.ComponentChildren;
}) {
  return (
    <Sheet class="sovereign-sheet" onClose={onClose}>
      {() => (
        <>
          <header class="sheet-header">
            <h2>{title}</h2>
          </header>
          {children()}
        </>
      )}
    </Sheet>
  );
}
