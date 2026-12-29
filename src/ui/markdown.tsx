import { useLayoutEffect, useMemo, useRef } from "preact/hooks";
import type { WorkspaceInfo } from "../core/types";
import { openCustomTab } from "../platform/authTab";
import { highlightCodeBlocks } from "../platform/codeHighlight";
import { PathSandbox } from "../workspace/pathSandbox";
import { copyText, playCopiedFeedback, swapCopyGlyphs } from "./CopyButton";
import { renderMarkdown } from "./markdownRender";
import { mountMermaidBlocks } from "./mermaidBlocks";
import { mountTableScroll } from "./tableScroll";

type CodeAction = (code: string, language: string) => void | Promise<void>;
export type CodeBlockActions = {
  insertAtCursor?: CodeAction;
  createFile?: CodeAction;
  runInAlpine?: CodeAction;
};

// Attach handlers only to buttons we create, never to attributes in model output.
function mountCodeActions(block: HTMLElement, actions: CodeBlockActions) {
  const code = block.querySelector("pre code")?.textContent;
  if (!code || block.hasAttribute("data-pending")) return;
  const bar = document.createElement("div");
  bar.className = "code-tools";
  const status = document.createElement("small");
  status.setAttribute("role", "status");
  const add = (label: string, action?: CodeAction, run = false) => {
    if (!action) return;
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.onclick = async () => {
      button.disabled = true;
      status.textContent = "";
      try {
        if (
          run &&
          !window.confirm?.(
            "Review this code first. Running it in Alpine can change files or access the network. Continue?\n\n" +
              code,
          )
        )
          return;
        await action(code, block.dataset.lang ?? "");
      } catch {
        status.textContent = label + " failed.";
      } finally {
        button.disabled = false;
      }
    };
    bar.append(button);
  };
  add("Insert at cursor", actions.insertAtCursor);
  add("Create file", actions.createFile);
  add("Run in Alpine", actions.runInAlpine, true);
  if (!bar.childElementCount) return;
  bar.append(status);
  block.append(bar);
  return () => bar.remove();
}

export function Markdown({
  text,
  workspace,
  codeActions,
}: {
  text: string;
  workspace?: WorkspaceInfo;
  codeActions?: CodeBlockActions;
}) {
  const root = useRef<HTMLDivElement>(null);
  const wrapByIndex = useRef<boolean[]>([]);
  const html = useMemo(() => renderMarkdown(text), [text]);
  useLayoutEffect(() => {
    if (!root.current || !codeActions) return;
    const cleanup = Array.from(root.current.querySelectorAll<HTMLElement>(".md-code"), (block) =>
      mountCodeActions(block, codeActions),
    );
    return () => cleanup.forEach((remove) => remove?.());
  }, [html, codeActions]);
  useLayoutEffect(() => {
    const host = root.current;
    if (!host) return;
    host.querySelectorAll(".md-code").forEach((block, index) => {
      setCodeWrap(block as HTMLElement, wrapByIndex.current[index] ?? true);
    });
    let cancelled = false;
    void highlightCodeBlocks(host, { cancelled: () => cancelled });
    const unmountDiagrams = mountMermaidBlocks(host);
    const unmountTables = mountTableScroll(host);
    return () => {
      cancelled = true;
      unmountDiagrams();
      unmountTables();
    };
  }, [html]);
  return (
    <div
      ref={root}
      class="md"
      dangerouslySetInnerHTML={{ __html: html }}
      onClick={(event) => onMarkdownClick(event, workspace, wrapByIndex.current)}
    />
  );
}

function onMarkdownClick(
  event: MouseEvent,
  workspace: WorkspaceInfo | undefined,
  wrapByIndex: boolean[],
): void {
  const target = event.target;
  if (!(target instanceof Element)) return;

  const wrapButton = target.closest<HTMLButtonElement>("[data-wrap]");
  if (wrapButton) {
    event.preventDefault();
    const block = wrapButton.closest(".md-code");
    if (!(block instanceof HTMLElement)) return;
    const next = !block.classList.contains("is-wrap");
    setCodeWrap(block, next);
    const index = [...(block.closest(".md")?.querySelectorAll(".md-code") ?? [])].indexOf(block);
    if (index >= 0) wrapByIndex[index] = next;
    playCopiedFeedback(wrapButton);
    return;
  }

  const copyButton = target.closest<HTMLButtonElement>("[data-copy]");
  if (copyButton) {
    event.preventDefault();
    const code = copyButton.closest(".md-code")?.querySelector("pre")?.textContent ?? "";
    if (!code) return;
    void copyText(code).then(() => markCopied(copyButton));
    return;
  }

  const link = target.closest<HTMLAnchorElement>("a[href]");
  if (!link || !link.closest(".md")) return;

  const kind = link.dataset.kind ?? classifyClickedHref(link.getAttribute("href") ?? "");
  if (kind === "web") {
    event.preventDefault();
    event.stopPropagation();
    void openCustomTab(link.href).catch((error) => {
      console.warn("Could not open link in a custom tab", error);
    });
    return;
  }

  if (kind === "file" || link.dataset.path) {
    event.preventDefault();
    event.stopPropagation();
    openWorkspacePath(link.dataset.path || link.getAttribute("href") || "", workspace);
  }
}

function classifyClickedHref(href: string): "web" | "file" | "plain" {
  if (/^https?:\/\//i.test(href)) return "web";
  if (/^(mailto|tel|sms|javascript):/i.test(href) || href.startsWith("#")) return "plain";
  return "file";
}

function setCodeWrap(block: HTMLElement, wrap: boolean): void {
  block.classList.toggle("is-wrap", wrap);
  const button = block.querySelector<HTMLButtonElement>("[data-wrap]");
  if (!button) return;
  button.classList.toggle("is-on", wrap);
  button.setAttribute("aria-pressed", wrap ? "true" : "false");
  button.setAttribute("aria-label", wrap ? "Unwrap code" : "Wrap code");
  button.title = wrap ? "Unwrap" : "Wrap";
}

function markCopied(button: HTMLButtonElement): void {
  const copy = button.querySelector<HTMLElement>(".md-code-icon-copy");
  const check = button.querySelector<HTMLElement>(".md-code-icon-check");
  button.classList.add("copied");
  button.setAttribute("aria-label", "Copied");
  button.title = "Copied";
  if (copy && check) swapCopyGlyphs(copy, check, true);
  playCopiedFeedback(button);
  window.setTimeout(() => {
    button.classList.remove("copied");
    button.setAttribute("aria-label", "Copy code");
    button.title = "Copy";
    if (copy && check) swapCopyGlyphs(copy, check, false);
  }, 1200);
}

function openWorkspacePath(path: string, workspace?: WorkspaceInfo): void {
  if (typeof acode === "undefined") return;
  const uri = resolveWorkspaceUri(path, workspace);
  if (!uri) return;
  try {
    const existing = window.editorManager?.getFile(uri, "uri");
    if (existing) {
      existing.makeActive();
      return;
    }
    const EditorFile = acode.require("EditorFile");
    const name = uri.split(/[/\\]/).filter(Boolean).pop() || uri;
    new EditorFile(name, { uri, render: true });
  } catch {
    // Opening is best-effort for host-specific paths.
  }
}

function resolveWorkspaceUri(path: string, workspace?: WorkspaceInfo): string | undefined {
  const cleaned = path.trim();
  if (!cleaned || /^(https?:|mailto:|tel:|sms:|javascript:|#)/i.test(cleaned)) return undefined;
  if (/^[a-z][a-z\d+.-]*:/i.test(cleaned)) return cleaned;
  if (!workspace?.rootUri || typeof acode?.joinUrl !== "function") return undefined;
  try {
    return new PathSandbox(workspace.rootUri, (root, relative) =>
      acode.joinUrl(root, relative),
    ).resolve(cleaned).uri;
  } catch {
    return undefined;
  }
}
