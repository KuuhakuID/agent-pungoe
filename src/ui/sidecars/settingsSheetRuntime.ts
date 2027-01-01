import { h, render } from "preact";
import { setSovereignSettingsStore } from "../../core/sovereignSettings";
import { SovereignSettingsSheet } from "../SovereignSettingsSheet";
import type { SidecarRuntime } from "../sidecarLoader";

const runtime: SidecarRuntime = {
  mount(container, { onClose, settings }) {
    // The main bundle owns the live store and its subscribers.
    setSovereignSettingsStore(settings);
    render(h(SovereignSettingsSheet, { onClose }), container);
    return () => render(null, container);
  },
};

window.pungoeAiSettingsSheetRuntime = runtime;
