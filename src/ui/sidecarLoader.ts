import type { AgentController } from "../app/agentController";
import type { getBootSnapshot } from "../core/bootMetrics";
import type { SovereignSettingsStore } from "../core/sovereignSettings";
import { loadRuntimeScript } from "../platform/pluginAssets";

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

declare global {
  interface Window {
    acodeAiSovereignPanelsRuntime?: SidecarRuntime;
    acodeAiOpenCodePanelRuntime?: SidecarRuntime;
    acodeAiSettingsSheetRuntime?: SidecarRuntime;
  }
}

export function loadSidecarRuntime(panel: Panel): Promise<SidecarRuntime> {
  switch (panel) {
    case "opencode":
      return loadRuntimeScript(
        "opencode-panel.js",
        "OpenCode panel",
        () => window.acodeAiOpenCodePanelRuntime,
      );
    case "settings":
      return loadRuntimeScript(
        "settings-sheet.js",
        "settings sheet",
        () => window.acodeAiSettingsSheetRuntime,
      );
    default:
      return loadRuntimeScript(
        "sovereign-panels.js",
        "Sovereign panels",
        () => window.acodeAiSovereignPanelsRuntime,
      );
  }
}
