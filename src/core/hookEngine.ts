/**
 * HookEngine: Claude Code-style lifecycle hooks from `hooks.json`.
 *
 * Maps the blueprint's event names onto pi-durable hooks:
 * - OnSessionStart  -> session initialize (internal actions run once per session)
 * - PreToolUse      -> ToolTask.beforeTool (matcher on tool name; command = Alpine shell)
 * - PostToolUse     -> ToolTask.afterTool (matcher on tool name; command = Alpine shell)
 * - OnError         -> afterTool with error diagnostics / failed runs (internal log)
 * - OnFinish        -> GenerationTask.afterRun (Hermes skill reflection threshold)
 *
 * Config format (bundled default in `src/bundled/workspace/hooks.json`, per-project
 * override allowed): each event maps to a list of entries
 * `{name, action?|command?, matcher?, condition?, silent?, threshold_tool_calls?}`.
 * `action: "internal:..."` runs built-in plugin logic; `command` runs in the Terminal
 * shell with `{{file_path}}`/`{{tool}}` substitution. Shell hooks never block the agent:
 * failures are logged and swallowed.
 */
import type { AcodeWorkspace } from "../workspace/acodeWorkspace";

export type HookEvent = "OnSessionStart" | "PreToolUse" | "PostToolUse" | "OnError" | "OnFinish";

export type HookEntry = {
  name: string;
  action?: string;
  command?: string;
  matcher?: string;
  condition?: string;
  silent?: boolean;
  threshold_tool_calls?: number;
};

export type HooksConfig = Partial<Record<HookEvent, HookEntry[]>>;

export const DEFAULT_HOOKS: HooksConfig = {
  OnSessionStart: [{ name: "ensure-shadow-git", action: "internal:shadow_git_init", silent: true }],
  PostToolUse: [
    {
      name: "auto-format-edited-files",
      matcher: "edit|write",
      command: "./node_modules/.bin/prettier --write -- {{file_path}}",
      condition: "project_has_prettier",
    },
  ],
  OnError: [{ name: "log-failure-pattern", action: "internal:record_error_trace" }],
  OnFinish: [
    {
      name: "hermes-skill-reflection",
      action: "internal:evaluate_skill_extraction",
      threshold_tool_calls: 6,
    },
  ],
};

export function parseHooksConfig(raw: unknown): HooksConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: HooksConfig = {};
  const events: HookEvent[] = [
    "OnSessionStart",
    "PreToolUse",
    "PostToolUse",
    "OnError",
    "OnFinish",
  ];
  for (const event of events) {
    const list = (raw as Record<string, unknown>)[event];
    if (!Array.isArray(list)) continue;
    const entries = list.filter(
      (entry): entry is HookEntry =>
        Boolean(entry) &&
        typeof entry === "object" &&
        typeof (entry as HookEntry).name === "string" &&
        (typeof (entry as HookEntry).action === "string" ||
          typeof (entry as HookEntry).command === "string"),
    );
    if (entries.length) out[event] = entries;
  }
  return out;
}

/** Load hooks.json from the workspace root; falls back to the bundled defaults when absent/invalid. */
export async function loadHooksConfig(workspace: AcodeWorkspace): Promise<HooksConfig> {
  try {
    const text = await workspace.readText("hooks.json");
    const parsed = parseHooksConfig(JSON.parse(text) as unknown);
    return Object.keys(parsed).length ? parsed : DEFAULT_HOOKS;
  } catch {
    return DEFAULT_HOOKS;
  }
}

function matcherMatches(matcher: string | undefined, toolName: string): boolean {
  if (!matcher) return true;
  try {
    return new RegExp(`^(?:${matcher})$`).test(toolName);
  } catch {
    return matcher.split("|").some((name) => name.trim() === toolName);
  }
}

export type HookContext = {
  toolName?: string;
  filePath?: string;
  failed?: boolean;
  error?: string;
  /** Tool calls in the finished run (for OnFinish thresholds). */
  toolCalls?: number;
};

export type ShellRunner = (command: string) => Promise<{ exitCode: number; output: string }>;

export type InternalActionHandler = (action: string, ctx: HookContext) => Promise<void>;

const ERROR_TRACE_LIMIT = 32;
const SKILL_EXTRACTION_HINT =
  "This run may contain a reusable workflow. Use skill_create to save it.";
type ErrorTrace = { toolName?: string; filePath?: string; error?: string; timestamp: number };

/** Keep the outer shell alive even when a hook calls exit or enables errexit. */
export async function runHookCommand(
  exec: (script: string) => Promise<string>,
  command: string,
): ReturnType<ShellRunner> {
  const output = await exec(`(\n${command}\n) 2>&1\nprintf '\\n__EXIT:%s\\n' "$?"`);
  const marker = /(?:^|\r?\n)__EXIT:(\d+)\s*$/.exec(output);
  if (!marker) throw new Error("Shell hook did not report an exit status.");
  return { exitCode: Number(marker[1]), output: output.slice(0, marker.index) };
}

function quoteArgument(value: string): string {
  return /^[\w./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'"'"'`)}'`;
}

/**
 * Runs hook entries for one event. Internal actions are dispatched to the handler;
 * shell commands run through the supplied runner with template substitution.
 * Never throws: hook failures must not break the agent turn.
 */
export class HookEngine {
  #config: HooksConfig;
  #runShell?: ShellRunner;
  #internal?: InternalActionHandler;
  #onHint?: (message: string) => void;
  #errorTraces: ErrorTrace[] = [];
  #nextTrace = 0;
  /** Tool-call counter per run for OnFinish thresholds. */
  #toolCallsThisRun = 0;

  constructor(
    config: HooksConfig,
    deps: {
      runShell?: ShellRunner;
      internal?: InternalActionHandler;
      onHint?: (message: string) => void;
    } = {},
  ) {
    this.#config = config;
    this.#runShell = deps.runShell;
    this.#internal = deps.internal;
    this.#onHint = deps.onHint;
  }

  noteToolCall(): void {
    this.#toolCallsThisRun += 1;
  }

  toolCallsThisRun(): number {
    return this.#toolCallsThisRun;
  }

  resetRunCounter(): void {
    this.#toolCallsThisRun = 0;
  }

  errorTraces(): ErrorTrace[] {
    return [
      ...this.#errorTraces.slice(this.#nextTrace),
      ...this.#errorTraces.slice(0, this.#nextTrace),
    ].map((trace) => ({ ...trace }));
  }

  async fire(event: HookEvent, ctx: HookContext = {}): Promise<void> {
    const entries = this.#config[event] ?? [];
    // Fast path: no matching entries -> no async work at all. This runs on hot turn paths
    // (beforeTool/afterTool), so an idle hook must cost nothing.
    const runnable = entries.filter((entry) => {
      if (entry.matcher && !matcherMatches(entry.matcher, ctx.toolName ?? "")) return false;
      if (
        event === "OnFinish" &&
        entry.threshold_tool_calls !== undefined &&
        (ctx.toolCalls ?? this.#toolCallsThisRun) < entry.threshold_tool_calls
      ) {
        return false;
      }
      return true;
    });
    for (const entry of runnable) {
      try {
        await this.#runEntry(entry, ctx);
      } catch (error) {
        if (!entry.silent) {
          console.warn(`Hook ${entry.name} (${event}) failed`, error);
        }
      }
    }
  }

  async #runEntry(entry: HookEntry, ctx: HookContext): Promise<void> {
    if (
      entry.condition === "project_has_prettier" &&
      (ctx.failed ||
        !ctx.filePath ||
        (await this.#runShell?.("test -x ./node_modules/.bin/prettier"))?.exitCode !== 0)
    )
      return;
    if (entry.action) {
      if (entry.action === "internal:record_error_trace") {
        this.#errorTraces[this.#nextTrace] = {
          toolName: ctx.toolName?.slice(0, 120),
          filePath: ctx.filePath?.slice(0, 500),
          error: ctx.error?.slice(0, 1000),
          timestamp: Date.now(),
        };
        this.#nextTrace = (this.#nextTrace + 1) % ERROR_TRACE_LIMIT;
      } else if (entry.action === "internal:evaluate_skill_extraction") {
        if ((ctx.toolCalls ?? this.#toolCallsThisRun) < (entry.threshold_tool_calls ?? 6)) return;
        await Promise.resolve();
        this.#onHint?.(SKILL_EXTRACTION_HINT);
      }
      await this.#internal?.(entry.action, ctx);
      return;
    }
    if (entry.command && this.#runShell) {
      const command = entry.command
        .replaceAll("{{file_path}}", () => quoteArgument(ctx.filePath ?? ""))
        .replaceAll("{{tool}}", () => quoteArgument(ctx.toolName ?? ""));
      const result = await this.#runShell(command);
      if (result.exitCode !== 0 && !entry.silent) {
        console.warn(
          `Hook ${entry.name} exited ${result.exitCode}: ${result.output.slice(0, 300)}`,
        );
      }
    }
  }
}
