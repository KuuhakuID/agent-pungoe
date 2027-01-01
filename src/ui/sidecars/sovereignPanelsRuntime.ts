import { h, render } from "preact";
import { setSovereignSettingsStore } from "../../core/sovereignSettings";
import { AbCompareModal } from "../AbCompareModal";
import { ConflictResolver } from "../ConflictResolver";
import { SnippetVault, renderSnippetTemplate } from "../SnippetVault";
import { WhatsNewCard } from "../WhatsNewCard";
import { ArtifactDrawer, CheckpointTimeline, DeviceDoctorSheet } from "../SovereignPanels";
import { McpPresetStore } from "../McpPresetStore";
import { FirstRunTour } from "../FirstRunTour";
import type { SovereignPanelsRuntime } from "../sidecarLoader";

const runtime: SovereignPanelsRuntime = {
  mount(
    container,
    { panel, controller, onClose, onToast, onInsertPrompt, settings, getBootSnapshot },
  ) {
    setSovereignSettingsStore(settings);
    const props = { controller, onClose };
    const view =
      panel === "doctor"
        ? h(DeviceDoctorSheet, { ...props, getBootSnapshot, onInsertPrompt })
        : panel === "checkpoints"
          ? h(CheckpointTimeline, { ...props, onToast })
          : h(ArtifactDrawer, props);
    render(view, container);
    return () => render(null, container);
  },
  mountConflictResolver(container, input) {
    render(h(ConflictResolver, input), container);
    return () => render(null, container);
  },
  mountWhatsNewCard(container, input) {
    render(h(WhatsNewCard, input), container);
    return () => render(null, container);
  },
};

window.pungoeAiSovereignPanelsRuntime = runtime;
export {
  AbCompareModal,
  ConflictResolver,
  SnippetVault,
  WhatsNewCard,
  renderSnippetTemplate,
  McpPresetStore,
  FirstRunTour,
};
