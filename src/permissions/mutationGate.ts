import type { PermissionMode } from "../core/schema";
import { sovereignSettings } from "../core/sovereignSettings";
import type { MutationDecision, MutationRequest } from "../core/types";
import { Signal } from "../core/events";
import {
  PUNGOE_RUN_COMMAND_TOOL,
  PUNGOE_SETTINGS_TOOL,
  pungoeActionPreview,
} from "../tools/pungoeTools";
import { PUNGOE_UI_TOOL, pungoeUiApproval, clearHighlight } from "../tools/pungoeUi";
import { editPairs } from "../tools/textEdits";
import { formatSize } from "../tools/truncate";
import type { PungoeWorkspace } from "../workspace/pungoeWorkspace";

export class MutationGate {
  readonly changes = new Signal<MutationRequest | undefined>();
  #pending?: MutationRequest;
  #sessionGrants = new Set<Category>();
  #queue: Promise<void> = Promise.resolve();

  get pending(): MutationRequest | undefined {
    return this.#pending;
  }

  /**
   * Ask the user to approve a change. Requests wait their turn, so parallel subagents
   * each get their own prompt instead of being denied. `source` labels who is asking;
   * `onPrompt` runs when this request's prompt is shown, not when it is allowed without one.
   */
  request(
    toolName: string,
    args: Record<string, unknown>,
    workspace: PungoeWorkspace,
    mode: PermissionMode,
    signal?: AbortSignal,
    source?: string,
    onPrompt?: () => void,
  ): Promise<{ block?: boolean; reason?: string }> {
    const ask = () => this.#ask(toolName, args, workspace, mode, signal, source, onPrompt);
    const next = this.#queue.then(ask, ask);
    this.#queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async #ask(
    toolName: string,
    args: Record<string, unknown>,
    workspace: PungoeWorkspace,
    mode: PermissionMode,
    signal: AbortSignal | undefined,
    source: string | undefined,
    onPrompt: (() => void) | undefined,
  ): Promise<{ block?: boolean; reason?: string }> {
    const ui = toolName === PUNGOE_UI_TOOL ? pungoeUiApproval(args) : undefined;
    const category = ui ? UI_CATEGORIES[ui.risk ?? "free"] : categoryOf(toolName, args.action);
    if (!category) return {};
    // Sovereign God Mode covers even risky UI taps; off by default, so upstream behavior is unchanged.
    const godMode = sovereignSettings().value.godMode;
    if (godMode) return {};
    // Risky UI actions ask every time: no mode or earlier grant covers them.
    const once = category === "pungoe-risky";
    if (mode === "full-access" && !once) return {};
    // Checked after waiting: an earlier "Allow this session" also covers queued requests.
    if (this.#sessionGrants.has(category) || (category === "edit" && mode === "allow-edits"))
      return {};
    const noun = NOUNS[category];
    if (signal?.aborted)
      return { block: true, reason: `${capitalize(noun)} was aborted before approval.` };

    const path =
      category === "shell" || category.startsWith("acode")
        ? "."
        : String(args.path ?? args.source ?? "");
    const preview = ui ? ui.preview : await this.#buildPreview(toolName, args, workspace);
    const title = ui ? ui.title : approvalTitle(toolName, path);
    const decision = await new Promise<MutationDecision>((resolve) => {
      const id = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
      const abort = () => this.resolve("deny");
      const finish = (value: MutationDecision) => {
        signal?.removeEventListener("abort", abort);
        resolve(value);
      };
      this.#pending = {
        id,
        toolName,
        args: typeof args.action === "string" ? { action: args.action } : undefined,
        path,
        title: source ? `${source} · ${title}` : title,
        preview,
        ...(once ? { once } : {}),
        resolve: finish,
      };
      this.changes.emit(this.#pending);
      onPrompt?.();
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
    });
    if (ui && decision === "deny") clearHighlight();
    if (decision === "allow-session" && !once) this.#sessionGrants.add(category);
    return decision === "deny" ? { block: true, reason: `User denied this ${noun}.` } : {};
  }

  resolve(decision: MutationDecision): void {
    const pending = this.#pending;
    if (!pending) return;
    this.#pending = undefined;
    this.changes.emit(undefined);
    pending.resolve(decision);
  }

  resetSessionApproval(): void {
    this.#sessionGrants.clear();
  }

  dispose(): void {
    this.resolve("deny");
    this.changes.clear();
  }

  async #buildPreview(
    toolName: string,
    args: Record<string, unknown>,
    workspace: PungoeWorkspace,
  ): Promise<string> {
    if (toolName === "bash") return truncate(String(args.command ?? ""), 2_800);
    if (toolName === "device_adb") {
      if (args.action === "reconnect")
        return "ADB (auto) · reconnect may restart adbd on TCP port 5555";
      const target = args.ip && args.port ? `${args.ip}:${args.port}` : "auto";
      const details = [
        args.command,
        args.intentAction,
        args.intentData,
        args.x,
        args.y,
        args.x2,
        args.y2,
        args.durationMs,
      ].filter((value) => value !== undefined);
      return truncate(`ADB (${target}) · ${args.action} ${details.join(" ")}`.trim(), 2_800);
    }
    if (toolName === "device_app" || toolName === "android_settings") {
      const risk = classifyMutationRisk(toolName, args);
      const details = [args.action, args.packageName ?? args.preset, args.value]
        .filter((value) => typeof value === "string")
        .join(" ");
      return truncate([risk.label, details, risk.rollbackHint].filter(Boolean).join("\n"), 2_800);
    }
    if (categoryOf(toolName) === "acode")
      return truncate(pungoeActionPreview(toolName, args), 2_800);
    if (typeof args.image === "string")
      return `Save image (${args.image}) to ${String(args.path ?? "")}`;
    if (toolName === "delete_path") return this.#deletePreview(args, workspace);
    if (toolName === "move_path" || toolName === "copy_path")
      return `${String(args.source ?? "")}\n→ ${String(args.destination ?? "")}`;
    if (toolName === "rename_path")
      return `${String(args.path ?? "")}\n→ ${String(args.new_name ?? "")}`;
    if (toolName === "create_directory") return `Create folder ${String(args.path ?? "")}`;
    if (toolName === "edit") {
      const pairs = editPairs(args);
      const budget = Math.max(200, Math.floor(1400 / Math.max(1, pairs.length)));
      return pairs
        .map((pair) => `− ${truncate(pair.oldText, budget)}\n+ ${truncate(pair.newText, budget)}`)
        .join("\n\n");
    }
    const next = String(args.content ?? "");
    try {
      const current = await workspace.readText(String(args.path ?? ""));
      return `Current (${current.length} chars) → proposed (${next.length} chars)\n\n${truncate(next, 2800)}`;
    } catch {
      return `Create file (${next.length} chars)\n\n${truncate(next, 2800)}`;
    }
  }

  /** Show what a delete takes with it: the file size, or a folder's first entries. */
  async #deletePreview(args: Record<string, unknown>, workspace: PungoeWorkspace): Promise<string> {
    const path = String(args.path ?? "");
    const recursive = args.recursive === true;
    try {
      const stat = await workspace.stat(path);
      if (stat?.isFile === true || stat?.isDirectory === false) {
        const size = Number(stat.size);
        return `Delete file ${path}${size >= 0 ? ` (${formatSize(size)})` : ""}. This cannot be undone.`;
      }
      const entries = await workspace.list(path);
      const shown = entries
        .slice(0, DELETE_PREVIEW_ENTRIES)
        .map((entry) => `  ${entry.name}${entry.isDirectory ? "/" : ""}`);
      const more = entries.length - shown.length;
      return [
        `Delete folder ${path}${recursive ? " and everything inside it" : ""} (${entries.length} entr${entries.length === 1 ? "y" : "ies"}). This cannot be undone.`,
        ...shown,
        ...(more > 0 ? [`  … ${more} more`] : []),
      ].join("\n");
    } catch {
      return `Delete ${path}${recursive ? " (recursive)" : ""}. This cannot be undone.`;
    }
  }
}

const DELETE_PREVIEW_ENTRIES = 20;

type Category = "edit" | "delete" | "shell" | "acode" | "pungoe-risky";

/** UI taps that change something share the Acode change grant; free ones need no category. */
const UI_CATEGORIES: Record<"free" | "change" | "risky", Category | undefined> = {
  free: undefined,
  change: "acode",
  risky: "pungoe-risky",
};

const EDIT_TOOLS = new Set([
  "write",
  "edit",
  "move_path",
  "rename_path",
  "copy_path",
  "create_directory",
]);

export type MutationRisk = {
  tier: "read" | "workspace" | "device" | "destructive";
  label: string;
  rollbackHint?: string;
};

const READ_TOOLS = new Set([
  "read",
  "list_dir",
  "glob",
  "grep",
  "tool_search",
  "web_search",
  "web_fetch",
  "pungoe_guide",
  "pungoe_settings",
  "pungoe_commands",
  "syntax_check",
  "symbol_outline",
  "cross_ref",
  "logcat_analyzer",
  "dumpsys",
  "leak_guard",
]);

/** Classify known actions without invoking a tool or consulting approval state. */
export function classifyMutationRisk(
  toolName: string,
  args?: Record<string, unknown>,
): MutationRisk {
  const action = args?.action;
  if (READ_TOOLS.has(toolName)) return { tier: "read", label: "Read or analyze information" };
  if (EDIT_TOOLS.has(toolName)) {
    return {
      tier: "workspace",
      label: "Change workspace files",
      rollbackHint: "Restore the previous workspace state.",
    };
  }
  switch (toolName) {
    case "delete_path":
      return {
        tier: "destructive",
        label: "Delete workspace files",
        rollbackHint: "Restore from a backup or version control if available.",
      };
    case "device_app":
      switch (action) {
        case "list":
        case "info":
        case "permissions":
        case "history":
          return { tier: "read", label: "Inspect Android apps" };
        case "disable":
        case "enable":
        case "restore":
          return {
            tier: "device",
            label: "Change Android app state",
            rollbackHint: "Use the recorded prior package state.",
          };
        case "force_stop":
        case "clear_cache":
          return { tier: "device", label: "Stop an Android app or clear its cache" };
        case "uninstall":
          return {
            tier: "destructive",
            label: "Uninstall an Android app for user 0",
            rollbackHint: "Reinstall the package if it remains available. App data may be lost.",
          };
      }
      break;
    case "android_settings":
    case "device_settings":
      if (action === "list" || action === "get")
        return { tier: "read", label: "Inspect Android settings" };
      if (action === undefined || action === "set" || action === "restore") {
        return {
          tier: "device",
          label: "Change an Android setting",
          rollbackHint: "Restore the previous setting value.",
        };
      }
      break;
    case "device_adb":
      if (
        action === "status" ||
        action === "battery" ||
        action === "logcat" ||
        action === "logcat_analyze" ||
        action === "dumpsys_summary"
      ) {
        return { tier: "read", label: "Inspect the Android device" };
      }
      if (
        action === "auto_connect" ||
        action === "reconnect" ||
        action === "connect" ||
        action === "pair"
      ) {
        return { tier: "device", label: "Change an Android debugging connection" };
      }
      if (action === "tap" || action === "swipe" || action === "intent") {
        return { tier: "device", label: "Interact with the Android device" };
      }
      if (action === "shell")
        return { tier: "destructive", label: "Run an unrestricted Android shell command" };
      break;
    case PUNGOE_SETTINGS_TOOL:
      return {
        tier: "workspace",
        label: "Change Acode settings",
        rollbackHint: "Restore the previous Acode settings.",
      };
    case PUNGOE_UI_TOOL:
      if (action === "snapshot") return { tier: "read", label: "Inspect the Acode interface" };
      if (action === "back") return { tier: "workspace", label: "Navigate the Acode interface" };
      return { tier: "destructive", label: "Interact with an unverified Acode control" };
    case "pungoe_plugins":
      if (action === "installed" || action === "search" || action === "info") {
        return { tier: "read", label: "Inspect Acode plugins" };
      }
      if (action === "install") return { tier: "device", label: "Install an Acode plugin" };
      break;
    case "bash":
      return { tier: "destructive", label: "Run an unrestricted terminal command" };
    case PUNGOE_RUN_COMMAND_TOOL:
      return { tier: "destructive", label: "Run an unrestricted Acode command" };
  }
  return { tier: "destructive", label: "Unclassified action with unknown effects" };
}

const NOUNS: Record<Category, string> = {
  edit: "workspace edit",
  delete: "delete",
  shell: "terminal command",
  acode: "Acode change",
  "pungoe-risky": "Acode action",
};

/** Edits pass in Allow edits mode; deletes, shell commands and Acode changes still ask. */
function categoryOf(toolName: string, action?: unknown): Category | undefined {
  if (toolName === "device_adb")
    return [
      "status",
      "auto_connect",
      "logcat",
      "battery",
      "logcat_analyze",
      "dumpsys_summary",
    ].includes(String(action))
      ? undefined
      : "shell";
  if (toolName === "device_app" || toolName === "android_settings")
    return classifyMutationRisk(toolName, { action }).tier === "read" ? undefined : "shell";
  if (toolName === "bash") return "shell";
  if (toolName === PUNGOE_SETTINGS_TOOL || toolName === PUNGOE_RUN_COMMAND_TOOL) return "acode";
  if (toolName === "delete_path") return "delete";
  return EDIT_TOOLS.has(toolName) ? "edit" : undefined;
}

function approvalTitle(toolName: string, path: string): string {
  switch (toolName) {
    case "device_adb":
      return "Run ADB device command";
    case "device_app":
      return "Change Android app state";
    case "android_settings":
      return "Change Android settings";
    case "bash":
      return "Run terminal command";
    case PUNGOE_SETTINGS_TOOL:
      return "Change Acode settings";
    case PUNGOE_RUN_COMMAND_TOOL:
      return "Run Acode command";
    case "write":
      return `Write ${path}`;
    case "move_path":
      return `Move ${path}`;
    case "rename_path":
      return `Rename ${path}`;
    case "copy_path":
      return `Copy ${path}`;
    case "delete_path":
      return `Delete ${path}`;
    case "create_directory":
      return `Create folder ${path}`;
    default:
      return `Edit ${path}`;
  }
}

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}\n… preview truncated` : value;
}
