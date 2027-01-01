import type { AgentController } from "../app/agentController";
import type { getBootSnapshot } from "../core/bootMetrics";
import type { SovereignSettingsStore } from "../core/sovereignSettings";
import { loadRuntimeScript } from "../platform/pluginAssets";
import type { ConflictResolverProps } from "./ConflictResolver";
import type { WhatsNewProps } from "./WhatsNewCard";

export type Panel = "doctor" | "artifacts" | "checkpoints" | "opencode" | "settings";

export type SidecarRuntime = {
  mount(
    container: HTMLElement,
    input: {
      panel: Panel;
      controller: AgentController;
      onClose: () => void;
      onInsertPrompt?: (prompt: string) => void;
      onToast: (message: string) => void;
      settings: SovereignSettingsStore;
      getBootSnapshot: typeof getBootSnapshot;
    },
  ): () => void;
};

export type SovereignPanelsRuntime = SidecarRuntime & {
  mountConflictResolver(container: HTMLElement, input: ConflictResolverProps): () => void;
  mountWhatsNewCard(container: HTMLElement, input: WhatsNewProps): () => void;
};

declare global {
  interface Window {
    pungoeAiSovereignPanelsRuntime?: SovereignPanelsRuntime;
    pungoeAiOpenCodePanelRuntime?: SidecarRuntime;
    pungoeAiSettingsSheetRuntime?: SidecarRuntime;
  }
}

export function loadSovereignPanelsRuntime(): Promise<SovereignPanelsRuntime> {
  return loadRuntimeScript(
    "sovereign-panels.js",
    "Sovereign panels",
    () => window.pungoeAiSovereignPanelsRuntime,
  );
}

export function loadSidecarRuntime(panel: Panel): Promise<SidecarRuntime> {
  switch (panel) {
    case "opencode":
      return loadRuntimeScript(
        "opencode-panel.js",
        "OpenCode panel",
        () => window.pungoeAiOpenCodePanelRuntime,
      );
    case "settings":
      return loadRuntimeScript(
        "settings-sheet.js",
        "settings sheet",
        () => window.pungoeAiSettingsSheetRuntime,
      );
    default:
      return loadSovereignPanelsRuntime();
  }
}
