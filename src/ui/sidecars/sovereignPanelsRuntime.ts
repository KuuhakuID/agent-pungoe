import { h, render } from "preact";
import { setSovereignSettingsStore } from "../../core/sovereignSettings";
import { ArtifactDrawer, CheckpointTimeline, DeviceDoctorSheet } from "../SovereignPanels";
import type { SidecarRuntime } from "../sidecarLoader";

const runtime: SidecarRuntime = {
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
};

window.acodeAiSovereignPanelsRuntime = runtime;
