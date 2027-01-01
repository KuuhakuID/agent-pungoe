import type { Context } from "@earendil-works/chord/context";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import {
  AssistantEntry,
  configure,
  defineTool,
  type EntryId,
  SubmissionSettled,
  type ToolExecutionApi,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { SUBAGENT_ROLES } from "./subagentRoles";

export const SUBAGENT_TOOL_NAME = "subagent";

/** The key a subagent call sleeps on until its child's submission settles. */
const SETTLED_KEY = "answered";

/** Fallback model turns a subagent gets before it is told to stop using tools and report. */
export const SUBAGENT_STEP_BUDGET = 30;

/**
 * After the budget, each request reminds the subagent to wrap up. Counted from the
 * request's own messages, so it holds across restarts. `budget` comes from Sovereign settings
 * (default 200, 0 = unlimited); the upstream 30 is only a fallback when no budget is supplied.
 */
export function wrapUpReminder(
  messages: readonly Message[],
  budget = SUBAGENT_STEP_BUDGET,
): Message | undefined {
  if (budget <= 0) return undefined;
  const steps = messages.filter((message) => message.role === "assistant").length;
  if (steps < budget) return undefined;
  return {
    role: "user",
    content:
      `<system-reminder>You have used your ${budget}-step budget. Stop calling tools now and ` +
      "write your report from what you found, including what you could not confirm.</system-reminder>",
    timestamp: Date.now(),
  };
}

/** Answers longer than this are cut so one delegation cannot flood the parent's context. */
const MAX_ANSWER_CHARS = 16_000;

/** Tools a child never gets: no nested delegation, and no talking to the user or their task list. */
const PARENT_ONLY_TOOLS = new Set([
  SUBAGENT_TOOL_NAME,
  "todo_write",
  "ask_user_question",
  // A child's tools are a fixed list that already includes the parent's deferred tools.
  "tool_search",
]);

export type SubagentToolOptions = {
  /** Sovereign subagent turn budget; 0 = unlimited. Only used for the reminder text. */
  maxTurns?: () => number;
  /** Sovereign recursive delegation: when provided and returning true, a child keeps the `subagent` tool. */
  allowNested?: () => boolean;
  /** Current delegation depth of the calling conversation (0 = root chat). */
  depth?: () => number;
  maxDepth?: () => number;
  /**
   * Sovereign role routing: the model a child profile should run on
   * (explore -> worker role, general -> coder role). When it returns a ref, the child
   * conversation is configured onto that model; otherwise it inherits the parent's.
   */
  roleModelFor?: (profile: SubagentProfile) => { providerId: string; modelId: string } | undefined;
};

/**
 * Tools an `explore` child may use: it reads and searches, and never changes the workspace. Its
 * codemode scripts can call only these tools, so they batch its reads without widening them.
 */
const READ_ONLY_TOOLS = new Set([
  "codemode",
  "read",
  "list_dir",
  "grep",
  "glob",
  "load_skill",
  "web_search",
  "fetch_content",
  "list_sessions",
  "read_session",
  "pungoe_guide",
  "pungoe_settings",
  "pungoe_commands",
]);

type Profile = { allowsTool: (name: string) => boolean; instructions: string; stepBudget?: number };

const PROFILES = {
  explore: {
    allowsTool: (name) => READ_ONLY_TOOLS.has(name),
    instructions:
      "You are a read-only subagent exploring for another agent. Find what the task asks for with targeted searches " +
      "and reads, then reply with a compact report: exact workspace paths and line numbers, the relevant code, and " +
      "what you could not confirm. You cannot change files.",
  },
  general: {
    allowsTool: (name) => !PARENT_ONLY_TOOLS.has(name),
    instructions:
      "You are a subagent doing one self-contained task for another agent. Stay inside the task, make the smallest " +
      "correct change, and reply with a compact report: what you did, files changed, how you checked it, and anything " +
      "left open. Ask nothing; if a decision is missing, stop and say so in the report.",
  },
  ...SUBAGENT_ROLES,
} satisfies Record<string, Profile>;

export type SubagentProfile = keyof typeof PROFILES;
const PROFILE_NAMES = Object.keys(PROFILES) as SubagentProfile[];

/** What the running call reports so the UI can follow the child. */
export type SubagentDetails = {
  conversationId: number;
  agent: SubagentProfile;
  task: string;
};

/**
 * Pi's subagent pattern: the call creates a child conversation it owns, runs the task there,
 * and returns the child's answer. Because the call owns the child, stopping the parent stops
 * the child, and the parent waits for it. The call is replay-safe: after a crash the rerun
 * finds the same child and the same submission, so the child continues instead of restarting.
 * Several calls in one turn run in parallel.
 */
export function createSubagentTool(
  tools: () => readonly ToolRegistration[],
  options: SubagentToolOptions = {},
): ToolRegistration {
  const nestedAllowed = () =>
    Boolean(options.allowNested?.()) && (options.depth?.() ?? 0) < (options.maxDepth?.() ?? 1);
  return defineTool({
    name: SUBAGENT_TOOL_NAME,
    description:
      "Delegate a self-contained task to a subagent with its own context and get its report back. " +
      "Use agent=explore (default) to search and read without filling your context, for example to map a feature or " +
      "find every caller; use agent=general for a separable change. Write a complete task: the child sees none of " +
      "this conversation. Several subagent calls in one turn run in parallel. Subagents cannot ask the user or keep " +
      "the task list; their edits still need the user's approval. " +
      "Scoped roles have fixed tool allowlists and turn budgets. In Sovereign God Mode legacy profiles may delegate, depth permitting.",
    parameters: obj({
      task: str({ description: "Complete instructions; the subagent sees nothing else" }),
      agent: opt(
        oneOf(PROFILE_NAMES, {
          description:
            "Choose explore (default), general, architect, coder, reviewer, tester, or device_ops.",
        }),
      ),
    }),
    executionMode: "parallel",
    replay: "safe",
    execute: async (args, api, callContext) => {
      // Woken by the child's answer: report it.
      const settledState = await api.readSignal(SubmissionSettled, SETTLED_KEY, callContext);
      if (settledState) {
        if (settledState.kind !== "value") throw new Error("The subagent never reported back.");
        const settled = settledState.value;
        if (settled.status !== "done" || settled.type !== "input")
          throw new Error(
            `The subagent did not finish (${settled.status === "unanswered" ? settled.reason : settled.status}).`,
          );
        const text = await answerText(api, settled.answer, callContext);
        return {
          output: [{ type: "text", text: capAnswer(text) }],
          details: (api.checkpoint ?? null) as SubagentDetails | null,
        };
      }
      const agent: SubagentProfile = args.agent ?? "explore";
      const profile: Profile = PROFILES[agent];
      const child = await api.commit(async (tx) => {
        // Ownership records the child, so a rerun of this call reuses it.
        const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
        if (existing) return existing.id;
        const created = await tx.createConversation({
          ownership: { kind: "task", taskId: api.taskId },
        });
        // The child starts as a copy of this conversation's agent: model, thinking level, extensions.
        // Sovereign nested delegation: keep the subagent tool only when God Mode allows and depth remains.
        const childTools = tools().filter((tool) => {
          if (tool.name === SUBAGENT_TOOL_NAME)
            return profile.stepBudget === undefined && nestedAllowed();
          return profile.allowsTool(tool.name);
        });
        const globalBudget = options.maxTurns?.() ?? 0;
        const roleBudget = profile.stepBudget;
        await configure(tx, created.id, {
          tools: childTools,
          instructions: profile.instructions,
          maxTurns:
            roleBudget === undefined || globalBudget <= 0
              ? roleBudget
              : Math.min(roleBudget, globalBudget),
        });
        // Sovereign role routing: point the child at its role model (model config only;
        // tools/instructions above stay authoritative). Best-effort — inheritance is fine.
        const roleRef = options.roleModelFor?.(agent);
        if (roleRef) {
          try {
            await configure(tx, created.id, {
              model: { provider: roleRef.providerId, modelId: roleRef.modelId },
            });
          } catch {
            // Unknown provider/model: keep the inherited parent model.
          }
        }
        return created.id;
      }, callContext);
      const details: SubagentDetails = { conversationId: child, agent, task: args.task };
      await api.details(details, callContext);

      const handle = await api.conversation(child, callContext);
      if (!handle) throw new Error("The subagent conversation is missing.");
      // The request ID makes a rerun find the same submission; it signals this call when it settles.
      await handle.submit(
        {
          type: "input",
          content: args.task,
          requestId: `subagent:${api.taskId}`,
          notify: { taskId: api.taskId, key: SETTLED_KEY },
        },
        callContext,
      );
      // Park until the child answers: the call holds no process while the child works.
      return { kind: "sleep", checkpoint: details, signals: [SubmissionSettled.key(SETTLED_KEY)] };
    },
  });
}

async function answerText(
  api: ToolExecutionApi,
  answer: EntryId,
  context: Context,
): Promise<string> {
  const entry = await api.commit((tx) => tx.entry(AssistantEntry, answer), context);
  const message = entry?.model?.[0] as AssistantMessage | undefined;
  const text = (message?.content ?? [])
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("")
    .trim();
  return text || "The subagent finished without a written report.";
}

function capAnswer(text: string): string {
  if (text.length <= MAX_ANSWER_CHARS) return text;
  return `${text.slice(0, MAX_ANSWER_CHARS)}\n\n[Subagent report cut at ${MAX_ANSWER_CHARS} characters.]`;
}

export function isSubagentDetails(value: unknown): value is SubagentDetails {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    typeof (value as { conversationId?: unknown }).conversationId === "number"
  );
}
