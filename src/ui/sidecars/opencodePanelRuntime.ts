import { h, render } from "preact";
import { OpenCodePanel } from "../OpenCodePanel";
import type { SidecarRuntime } from "../sidecarLoader";

const runtime: SidecarRuntime = {
  mount(container, { controller, onClose }) {
    render(h(OpenCodePanel, { controller, onClose }), container);
    return () => render(null, container);
  },
};

window.pungoeAiOpenCodePanelRuntime = runtime;
