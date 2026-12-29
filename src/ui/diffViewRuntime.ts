import { unifiedMergeView } from "@codemirror/merge";
import { EditorState } from "@codemirror/state";
import { EditorView, lineNumbers } from "@codemirror/view";
import { structuredPatch } from "diff";
import type { AcodeDiffViewRuntime, DiffViewInput } from "../platform/pluginAssets";

const runtime: AcodeDiffViewRuntime = {
  mount(container, input) {
    container.replaceChildren();
    container.setAttribute("aria-label", `Changes in ${input.path}`);
    if (input.onApplySelection) addHunkControls(container, input, input.onApplySelection);
    const view = new EditorView({
      parent: container,
      doc: input.newContents,
      extensions: [
        lineNumbers(),
        EditorView.lineWrapping,
        EditorView.editable.of(false),
        EditorState.readOnly.of(true),
        unifiedMergeView({
          original: input.oldContents,
          highlightChanges: true,
          gutter: true,
          syntaxHighlightDeletions: false,
          allowInlineDiffs: true,
          mergeControls: false,
          collapseUnchanged: { margin: 2, minSize: 6 },
          diffConfig: { scanLimit: 500, timeout: 750 },
        }),
        codeDiffTheme(isDarkSurface(container), container.childElementCount > 0),
      ],
    });
    return () => {
      view.destroy();
      container.removeAttribute("aria-label");
      container.replaceChildren();
    };
  },
};

window.acodeAiDiffViewRuntime = runtime;

function addHunkControls(
  container: HTMLElement,
  input: DiffViewInput,
  apply: (text: string) => void,
) {
  const { path, oldContents, newContents } = input;
  const patch = structuredPatch(path, path, oldContents, newContents, "", "", {
    context: 0,
    timeout: 750,
  });
  if (!patch) {
    const notice = document.createElement("div");
    notice.textContent = "Hunk selection unavailable for this diff.";
    container.append(notice);
    return;
  }
  if (!patch.hunks.length) return;
  const bar = document.createElement("div");
  bar.setAttribute("role", "group");
  bar.setAttribute("aria-label", "Check to accept a hunk, uncheck to reject");
  bar.style.cssText = "display:flex;align-items:center;gap:8px;height:48px;white-space:nowrap";
  const choices = document.createElement("div");
  choices.style.cssText = "display:flex;gap:12px;overflow-x:auto;flex:1";
  const boxes = patch.hunks.map((hunk, index) => {
    const label = document.createElement("label");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = true;
    label.append(
      box,
      ` Accept #${index + 1} (−${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines})`,
    );
    choices.append(label);
    return box;
  });
  const button = document.createElement("button");
  button.type = "button";
  button.className = "sovereign-chip";
  button.textContent = "Apply selected";
  button.onclick = () => {
    // Slice the original lines with their terminators intact. Each range uses its own
    // version's coordinates, regardless of changes skipped earlier in the file.
    const before = oldContents.split(/(?<=\n)/);
    const after = newContents.split(/(?<=\n)/);
    const parts: string[] = [];
    let cursor = 0;
    patch.hunks.forEach(({ oldStart, oldLines, newStart, newLines }, index) => {
      if (!boxes[index]!.checked) return;
      parts.push(before.slice(cursor, oldStart - 1).join(""));
      parts.push(after.slice(newStart - 1, newStart - 1 + newLines).join(""));
      cursor = oldStart - 1 + oldLines;
    });
    apply(parts.join("") + before.slice(cursor).join(""));
  };
  bar.append(choices, button);
  container.append(bar);
}

function codeDiffTheme(dark: boolean, controls: boolean) {
  return EditorView.theme(
    {
      "&": {
        maxWidth: "100%",
        backgroundColor: "transparent",
        color: "var(--fg)",
        fontSize: "11px",
      },
      "&.cm-focused": { outline: "none" },
      ".cm-scroller": {
        maxHeight: controls ? "312px" : "360px",
        overflow: "auto",
        fontFamily: 'ui-monospace, "SFMono-Regular", Menlo, monospace',
        lineHeight: "18px",
        WebkitOverflowScrolling: "touch",
      },
      ".cm-content": { minWidth: "0", padding: "7px 0" },
      ".cm-line": { padding: "0 8px" },
      ".cm-gutters": {
        border: "none",
        backgroundColor: "color-mix(in srgb, var(--surface) 78%, transparent)",
        color: "var(--muted)",
      },
      ".cm-lineNumbers .cm-gutterElement": {
        minWidth: "26px",
        padding: "0 6px 0 4px",
      },
      ".cm-activeLine, .cm-activeLineGutter": { backgroundColor: "transparent" },
      ".cm-selectionBackground, &.cm-focused .cm-selectionBackground": {
        backgroundColor: "color-mix(in srgb, var(--accent) 25%, transparent)",
      },
      ".cm-collapsedLines": {
        borderTop: "1px solid var(--line)",
        borderBottom: "1px solid var(--line)",
        background: "color-mix(in srgb, var(--surface) 72%, transparent)",
        color: "var(--muted)",
      },
    },
    { dark },
  );
}

function isDarkSurface(container: HTMLElement): boolean {
  const root = container.closest<HTMLElement>(".acode-agent-root") ?? container;
  const match = getComputedStyle(root).backgroundColor.match(/[\d.]+/g);
  if (!match || match.length < 3) return true;
  const [red = 0, green = 0, blue = 0] = match.map(Number);
  return (red * 299 + green * 587 + blue * 114) / 1_000 < 128;
}
