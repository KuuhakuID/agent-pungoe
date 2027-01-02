import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { AssistantMessage, ImageContent, Message } from "@earendil-works/pi-ai";
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { diffLines } from "diff";
import {
  createRegistry,
  defineDoc,
  defineExtension,
  defineTool,
  GenerationTask,
  Harness,
  hook,
  section,
  ToolTask,
  UserEntry,
  type Conversation,
  type ConversationId,
  type EntryDraft,
  type EntryId,
  type HarnessSettings,
  type InboxState,
  type LiveState,
  type Registry,
  type Storage,
  type Submission,
  type ToolExecutionApi,
  type ToolRegistration,
  type UsageState,
} from "@earendil-works/pi-durable";
import { createFitImagesExtension } from "@earendil-works/pi-durable/images/fit";
import { createAskTool } from "../ask/createAskTool";
import {
  CODEMODE_TOOL_NAME,
  createCodemodeTool,
  withScriptCall,
} from "../codemode/createCodemodeTool";
import { ANSWER_KEY, encodeAnswer, QuestionGate, QuestionnaireAnswer } from "../ask/questionGate";
import { ASK_TOOL_NAME } from "../ask/types";
import { parseQuestions, validateQuestionnaire } from "../ask/validate";
import { systemPromptSections } from "../context/contextBuilder";
import {
  createRecoveryBudget,
  formatRecoverySummary,
  getAutoRecoveryLog,
  planAutoRecovery,
  recordAutoRecovery,
} from "../core/autoRecovery";
import { Signal } from "../core/events";
import {
  computeContextPlan,
  createResumeGuard,
  createTokenCalibrator,
  fitMessagesToBudget,
  summarizeToolResults,
} from "../core/contextFitter";
import {
  classifyError,
  classifyRecoveryFailure,
  formatUtcResetCountdown,
  type RecoveryFailureKind,
} from "../core/errorClassifier";
import {
  createFailoverState,
  isCoolingDown,
  recordFailure,
  recordSuccess,
  type FailoverState,
} from "../core/failoverChain";
import {
  hashCredentialRef,
  isRouteQuarantined,
  type RouteFailureKind,
  type RouteRef,
} from "../core/routeHealth";
import {
  getRouteHealthStore,
  noteRouteFailure,
  noteRouteSuccess,
  resetSharedRouteHealth,
} from "../core/routeHealthRuntime";
import type { ExtensionRegistry } from "../core/extensionRegistry";
import { browserImageProcessor } from "../platform/readImageProcessor";
import { nativeFetch } from "../platform/nativeHttp";
import { redactOutboundMessages, redactProviderExtras } from "../platform/secretRedaction";
import { resourceSlashCommands, type SlashCommand } from "../core/slashCommands";
import { normalizeProviderId } from "../core/settings";
import type {
  AgentSettings,
  ModelSelection,
  QueuedPrompt,
  RestoredPrompt,
  RunFailureNotice,
  RunRecovery,
  RunRetry,
  RunEditFile,
  RunEditSummary,
  SessionTreeItem,
  ToolActivity,
  TranscriptMessage,
} from "../core/types";
import type { MutationGate } from "../permissions/mutationGate";
import { toPiImages } from "../platform/promptImages";
import type { ProviderRegistry } from "../providers/providerRegistry";
import {
  applyInterleavedThinking,
  restoreThinkingSignatures,
  isOpenAICompletionsModel,
} from "../core/interleavedThinking";
import { SovereignPrefixReader, SOVEREIGN_SECTION } from "../core/promptCache";
import {
  isMutatingTool,
  parseShadowLog,
  shadowInspectScript,
  shadowListScript,
  shadowRestoreScript,
  shadowSnapshotScript,
} from "../core/shadowGit";
import { repairToolArguments, type ToolSchemaHint } from "../core/toolCallRepair";
import { assertProfileAllows, isLocalEndpoint } from "../core/profileManager";
import { fallbackChain, resolveRole, sameRef } from "../core/omniModelRouter";
import { sovereignSettings, type RoleModelRef } from "../core/sovereignSettings";
import { createTaskTools } from "../tasks/createTaskTools";
import { BackgroundQueue, type BackgroundJob } from "../tasks/backgroundQueue";
import {
  buildTaskReminder,
  createCadenceState,
  drainReminder,
  evaluateReminder,
  markStaleInProgress,
  noteResolvedBoundary,
  onTurnStart,
  resetCadenceState,
  shouldAutoClear,
} from "../tasks/reminder";
import { parseTaskStore, TaskList } from "../tasks/taskList";
import type { Task, TaskStatus } from "../tasks/types";
import { createPungoeTools } from "../tools/pungoeTools";
import { createAndroidTools, createWorkspaceTools, withReadableErrors } from "../tools/createTools";
import { formatSize } from "../tools/truncate";
import { editPairs } from "../tools/textEdits";
import { createWebSearchContext } from "../tools/web/context";
import { createWebTools } from "../tools/web/createWebTools";
import {
  createToolSearchTool,
  DEFERRED_BUILTIN_TOOLS,
  syncDeferredTools,
  toolsInUse,
} from "../tools/toolSearch";
import type { TerminalDaemon, TerminalShell } from "../tools/terminalShell";
import { WorkspaceExecutionEnv } from "../tools/workspaceEnv";
import type { PungoeWorkspace } from "../workspace/pungoeWorkspace";
import { ConversationFeed, type FeedValue } from "./conversationFeed";
import { describeUnanswered, failureNotice } from "./runFailure";
import type { ChatMeta, ChatStore } from "./chatStore";
import {
  appendHistory,
  buildTreeItems,
  historyEntries,
  latestAssistantText,
  REVERT_ENTRY_KIND,
  stoppedPrompts,
  toPiSessionJsonl,
  transcriptFromEntries,
} from "./history";
import {
  expandPromptTemplate,
  parseCommandArgs,
  skillInvocation,
  type WorkspaceResources,
} from "./promptTemplates";
import { messageImages, messagePlainText, titleFromMessages } from "./sessionText";
import { createEditRecorder, EditsDoc, type EditRecorder, type RunEdits } from "./editLog";
import {
  createSubagentTool,
  isSubagentDetails,
  SUBAGENT_TOOL_NAME,
  wrapUpReminder,
} from "./subagents";
import { HookEngine, loadHooksConfig, runHookCommand, type HooksConfig } from "../core/hookEngine";
import { createHermesTools } from "../memory/hermesTools";
import { createMcpTools } from "../tools/mcpClient";
import { createOpenCodeTools } from "../tools/opencodeCli";
import {
  prepareOpenCode,
  runOpenCodeCli,
  shellQuote,
  type OpenCodeRunResult,
  type OpenCodeTaskOptions,
} from "../opencode/runtime";
import {
  OPENCODE_BRIDGE_BASE_URL,
  OPENCODE_BRIDGE_DIAGNOSTICS_URL,
  OPENCODE_BRIDGE_HEALTH_URL,
  OPENCODE_BRIDGE_LOG_REL,
  OPENCODE_BRIDGE_REL,
  OPENCODE_BRIDGE_RESET_URL,
  OPENCODE_BRIDGE_START,
  OPENCODE_BRIDGE_START_REL,
  OPENCODE_BRIDGE_PROVIDER_ID,
  OPENCODE_BRIDGE_VERSION,
  loadOpenCodeBridge,
  parseOpenCodeBridgeModels,
  parseOpenCodeBridgeResponse,
  type OpenCodeBridgeHealth,
} from "../opencode/bridgeSource";
import { preflightBridge, type BridgeReadiness } from "../opencode/bridgePreflight";
import { isZenFreeModel, OPENCODE_ZEN_PROVIDER_ID, zenRateLimitGuidance } from "../opencode/zen";
import { showToast } from "../platform/toast";
import { checkDeviceAdb, createDeviceBridgeTools } from "../tools/deviceAgentBridge";
import { createSessionTools } from "./sessionTools";
import { loadWorkspaceResources } from "./workspaceResources";

export type AgentSessionSnapshot = {
  messages: TranscriptMessage[];
  streamingMessage?: AssistantMessage;
  activities: ToolActivity[];
  queued: QueuedPrompt[];
  isRunning: boolean;
  compacting: boolean;
  usage: { tokens: number; cost: number };
  contextTokens: number;
  contextPlan?: ReturnType<typeof computeContextPlan>;
  contextOverBudget?: boolean;
  backgroundJob?: BackgroundJob;
  commands: SlashCommand[];
  tasks: Task[];
  edits: Record<string, RunEditSummary>;
  recovery?: RunRecovery;
  retry?: RunRetry;
  failure?: RunFailureNotice;
  chatAutoCompaction?: boolean;
  /** Older turns exist that are not loaded yet. */
  hasEarlier: boolean;
  error?: string;
};

export type RevertResult = {
  reverted: string[];
  /** Files changed since the agent wrote them; nothing was reverted when this is not empty. */
  conflicts: string[];
  skipped: string[];
};

// Chats share a workspace's foreground Executor. Only plugin unload owns teardown.
type BridgeState = {
  token?: string;
  daemon?: Promise<TerminalDaemon>;
  pending?: Promise<{ models: string[] }>;
  exitCode?: number;
};
type ZenToBridgeHandler = (
  session: AgentSession,
  modelId: string,
  canSwitch: () => boolean,
) => Promise<string>;
const openCodeBridges = new Map<string, BridgeState>();

function schemaHintFromTool(tool: ToolRegistration): ToolSchemaHint | undefined {
  const { properties } = tool.parameters as { properties?: Record<string, { type?: unknown }> };
  if (!properties) return undefined;
  const hints: Record<string, string> = {};
  for (const [key, schema] of Object.entries(properties)) {
    if (typeof schema?.type === "string")
      hints[key] = schema.type === "integer" ? "number" : schema.type;
  }
  return { properties: hints };
}

function withArgumentRepair(tool: ToolRegistration): ToolRegistration {
  const hint = schemaHintFromTool(tool);
  return {
    ...tool,
    prepareArguments(args) {
      // Pi validates the prepared arguments before invoking the beforeTool hook.
      const repaired = repairToolArguments(args, hint) ?? args;
      return tool.prepareArguments ? tool.prepareArguments(repaired) : repaired;
    },
  };
}

/** Tools known to inspect state without changing anything they read. */
const READ_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set([
  "read",
  "read_file",
  "list_dir",
  "grep",
  "glob",
  "symbol_outline",
  "cross_ref",
  "pungoe_guide",
  "pungoe_settings",
  "pungoe_commands",
  "pungoe_plugins",
  "web_search",
  "web_fetch",
  "load_skill",
  "tool_search",
  "ask",
  "ask_user",
]);

/**
 * Conservative side-effect check: a known read-only tool is safe to replay; anything else,
 * including MCP tools with unknown behavior, counts as a possible side effect.
 */
function toolMayHaveSideEffects(toolName: string): boolean {
  return !READ_ONLY_TOOL_NAMES.has(toolName);
}

/**
 * Derive possible side effects from the persisted transcript of the newest turn, so a
 * reopened session still requires an explicit Resume instead of transparently retrying.
 */
function transcriptTurnHasSideEffects(messages: readonly TranscriptMessage[]): boolean {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role === "user") break;
    if (message.role === "toolResult") {
      const toolName = (message as { toolName?: unknown }).toolName;
      if (typeof toolName === "string" && toolMayHaveSideEffects(toolName)) return true;
      continue;
    }
    if (message.role !== "assistant") continue;
    const content = (message as { content?: unknown }).content;
    if (Array.isArray(content)) {
      for (const part of content) {
        if (!part || typeof part !== "object") continue;
        const record = part as { type?: unknown; name?: unknown };
        if (
          (record.type === "toolCall" || record.type === "tool_use") &&
          typeof record.name === "string" &&
          toolMayHaveSideEffects(record.name)
        )
          return true;
      }
    }
    const calls = (message as { toolCalls?: unknown }).toolCalls;
    if (Array.isArray(calls)) {
      for (const call of calls as Array<{ name?: unknown; function?: { name?: unknown } }>) {
        const name = typeof call?.function?.name === "string" ? call.function.name : call?.name;
        if (typeof name === "string" && toolMayHaveSideEffects(name)) return true;
      }
    }
  }
  return false;
}

function toRouteFailureKind(kind: RecoveryFailureKind): RouteFailureKind {
  return kind === "bridge-not-ready" ? "unknown" : kind;
}

function clearBridgeFailoverState(state: FailoverState): FailoverState {
  let changed = false;
  const next: Record<string, FailoverState[string]> = {};
  for (const [key, entry] of Object.entries(state)) {
    let belongsToBridge = false;
    try {
      const parsed = JSON.parse(key) as unknown;
      belongsToBridge = Array.isArray(parsed) && parsed[0] === OPENCODE_BRIDGE_PROVIDER_ID;
    } catch {
      belongsToBridge = false;
    }
    if (belongsToBridge) {
      changed = true;
      continue;
    }
    next[key] = entry;
  }
  return changed ? (next as FailoverState) : state;
}

function isFreeBridgeFallback(
  ref: RoleModelRef,
  customEndpoints: readonly { id?: string; baseUrl?: string }[],
): boolean {
  if (ref.providerId === OPENCODE_BRIDGE_PROVIDER_ID) return true;
  if (isZenFreeModel(ref.modelId)) return true;
  if (ref.providerId === OPENCODE_ZEN_PROVIDER_ID) return isZenFreeModel(ref.modelId);
  const endpoint = customEndpoints.find((item) => item.id === ref.providerId);
  if (
    endpoint &&
    typeof endpoint.baseUrl === "string" &&
    isLocalEndpoint({ baseUrl: endpoint.baseUrl })
  )
    return true;
  return false;
}

export async function disposeOpenCodeBridges(): Promise<void> {
  const states = [...openCodeBridges.values()];
  openCodeBridges.clear();
  await Promise.allSettled(states.map(async (state) => (await state.daemon)?.stop()));
}

const SHADOW_WAIT_MIN_MS = 750;
const SHADOW_WAIT_MAX_MS = 5_000;
const SHADOW_QUEUE_WAIT_MS = 5_000;

/** The session task list, stored with the conversation so it follows forks and restarts. */
const TasksDoc = defineDoc<{ store: JsonValue }>({
  kind: "pungoe.tasks",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({ store: null }),
  checkpointWhen: () => false,
});

/**
 * One chat: a Pi durable Harness over the chat's own storage. Pi owns the transcript,
 * runs, tool calls, queues, retries, and compaction, and commits each step before it is
 * shown. This class wires Acode's tools, prompts, and approvals into it and projects the
 * active conversation's view for the UI.
 */
export class AgentSession {
  readonly id: string;
  readonly changes = new Signal<AgentSessionSnapshot>();
  readonly mutationGate: MutationGate;
  readonly questionGate = new QuestionGate();
  readonly workspace: PungoeWorkspace;
  #meta: ChatMeta;
  #providers: ProviderRegistry;
  #extensions: ExtensionRegistry;
  #settings: () => AgentSettings;
  /** App-wide settings; their model is the one a chat without its own starts on. */
  #defaults: () => AgentSettings;
  #store: ChatStore;
  #env: WorkspaceExecutionEnv;
  #registry: Registry = createRegistry();
  #harness?: Harness;
  #conversation?: Conversation;
  #view?: ConversationFeed;
  /** Token estimate of the active context the model sees, refreshed as entries land. */
  #contextTokens = 0;
  #contextTokensFor?: { newest?: EntryId };
  #contextWindow?: number;
  #failoverState: FailoverState = createFailoverState();
  #lastBridgeEgressGen = 0;
  #background = new BackgroundQueue();
  #backgroundJob?: BackgroundJob;
  static #disabledSkillsByWorkspace = new Map<string, Set<string>>();
  #disabledSkills: Set<string>;
  #resources: WorkspaceResources = { skills: [], promptTemplates: [], skillRoots: [] };
  #tasks = new TaskList();
  #cadence = createCadenceState();
  #unsubscribers: Array<() => void> = [];
  #toolStarts = new Map<string, number>();
  /** Whether the installed tools include `codemode`, to reinstall when the setting changes. */
  #codemodeInstalled = false;
  /** Installed tools the model loads with `tool_search` instead of seeing on every request. */
  #deferredTools: string[] = [];
  #recovery?: RunRecovery;
  #runError?: string;
  #abortEpoch = 0;
  #recoveryBudget = createRecoveryBudget();
  #bridgeRecoveryTried = false;
  #egressRechecked = false;
  #contextResumes = createResumeGuard({ maxResumes: 3, cooldownMs: 0 });
  /** Calibrates char-based context estimates against provider-reported usage when observed. */
  #tokenCalibrator = createTokenCalibrator();
  /** Last bridge preflight result, used for the failure notice's bridge reason. */
  #bridgeReadiness?: BridgeReadiness;
  /** Whether a tool that can change state ran in the current turn (blocks transparent retry). */
  #sideEffectsThisTurn = false;
  /** Same-route transient retries within the current turn, keyed by provider/model. */
  #transientRetries = new Map<string, number>();
  #cancelRecoveryBackoff?: () => void;
  #switchZenToBridge?: ZenToBridgeHandler;
  #storage?: Storage;
  /** User entries whose prompt Pi settled as aborted; their turns show as stopped. */
  #stopped = new Set<EntryId>();
  #wasRunning = false;
  #editRecorder: EditRecorder;
  /** File snapshots per run of the active conversation, from Pi's `pungoe.edits` document. */
  #edits: Record<string, RunEdits> = {};
  /** Line counts per run, computed when the snapshots change rather than on every publish. */
  #editSummary: Record<string, RunEditSummary> = {};
  /** Usage of every conversation in the chat, subagents included. */
  #chatUsage?: { tokens: number; cost: number };
  /** Live views of running subagents, for their progress line under the call. */
  #children = new Map<number, ConversationFeed | undefined>();
  #persistTasks: Promise<void> = Promise.resolve();
  #snapshot: Omit<AgentSessionSnapshot, "commands"> = {
    messages: [],
    activities: [],
    queued: [],
    isRunning: false,
    compacting: false,
    hasEarlier: false,
    usage: { tokens: 0, cost: 0 },
    contextTokens: 0,
    tasks: [],
    edits: {},
  };

  constructor(options: {
    meta: ChatMeta;
    workspace: PungoeWorkspace;
    shell?: TerminalShell;
    providers: ProviderRegistry;
    extensions: ExtensionRegistry;
    settings: () => AgentSettings;
    store: ChatStore;
    mutationGate: MutationGate;
    switchZenToBridge?: ZenToBridgeHandler;
  }) {
    this.id = options.meta.id;
    this.#meta = { ...options.meta };
    this.workspace = options.workspace;
    this.#providers = options.providers;
    this.#extensions = options.extensions;
    this.#defaults = options.settings;
    this.#switchZenToBridge = options.switchZenToBridge;
    // Tools and prompt sections read the chat's own model through the settings.
    this.#settings = () => ({ ...this.#defaults(), ...this.model });
    this.#store = options.store;
    this.mutationGate = options.mutationGate;
    this.#env = new WorkspaceExecutionEnv(options.workspace, options.shell);
    this.#editRecorder = createEditRecorder((path) => this.#currentContent(path));
    const key = this.#skillStorageKey;
    this.#disabledSkills = AgentSession.#disabledSkillsByWorkspace.get(key) ?? new Set<string>();
    if (!AgentSession.#disabledSkillsByWorkspace.has(key)) {
      try {
        const disabled: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
        if (Array.isArray(disabled)) {
          for (const name of disabled) if (typeof name === "string") this.#disabledSkills.add(name);
        }
      } catch {
        // Skills default to enabled when storage is unavailable.
      }
      AgentSession.#disabledSkillsByWorkspace.set(key, this.#disabledSkills);
    }
    this.#unsubscribers.push(
      this.#background.changes.subscribe((job) => {
        if (this.#backgroundJob && job.id < this.#backgroundJob.id) return;
        this.#backgroundJob = job;
        this.#publish();
      }),
    );
  }

  get title(): string {
    return this.#meta.title;
  }

  get meta(): ChatMeta {
    return { ...this.#meta };
  }

  /** The model this chat runs on. */
  get model(): ModelSelection {
    const { providerId, modelId, thinkingLevel } = this.#meta.model ?? this.#defaults();
    return { providerId: normalizeProviderId(providerId), modelId, thinkingLevel };
  }

  get snapshot(): AgentSessionSnapshot {
    return {
      ...this.#snapshot,
      messages: [...this.#snapshot.messages],
      activities: [...this.#snapshot.activities],
      queued: [...this.#snapshot.queued],
      commands: resourceSlashCommands(
        { ...this.#resources, skills: this.#enabledSkills },
        this.#settings(),
      ),
      tasks: [...this.#snapshot.tasks],
    };
  }

  async initialize(): Promise<void> {
    const settings = this.#settings();
    this.#resources = await loadWorkspaceResources(this.workspace, settings.globalSkillRoots);
    this.#installExtensions();
    // Sovereign lifecycle hooks: load hooks.json (or bundled defaults) and fire OnSessionStart.
    await this.#loadHooks().catch((error) => console.warn("Sovereign hook loading failed", error));
    const storage = await this.#store.openStorage(this.id);
    this.#storage = storage;
    this.#harness = await Harness.open(
      storage,
      {
        models: this.#harnessModels(),
        registry: this.#registry,
        settings: harnessSettings(this.#settings),
        env: () => this.#env,
        onReport: (error) => console.warn("Pi harness report", error),
      },
      context,
    );
    const stored =
      this.#meta.conversationId === undefined
        ? undefined
        : await this.#harness.conversation(this.#meta.conversationId as ConversationId, context);
    const conversation = stored ?? (await this.#harness.root(context));
    const harness = this.#harness;
    // A reply wakes the parked `ask_user_question` call it answers.
    this.questionGate.connect(async (taskId, result) => {
      await harness.signal(taskId, QuestionnaireAnswer, ANSWER_KEY, encodeAnswer(result), context);
    });
    // Work the previous app session left running waits for the user to resume it. Calls parked on
    // the user (a question) and the work waiting on them were not cut off, so they just continue.
    const inspection = await this.#harness.inspect(context);
    const interrupted = inspection.tasks.find(
      (task) => !["blocked", "sleeping", "waiting"].includes(task.state.kind),
    );
    if (interrupted) {
      this.#recovery = {
        kind: "interrupted",
        operation: interrupted.record.kind === "pi.compaction" ? "compaction" : "run",
        message:
          "This chat was interrupted when the app closed. Resume to continue from Pi's last durable checkpoint.",
      };
    } else this.#harness.resume();
    this.#unsubscribers.push(
      this.#tasks.subscribe(() => {
        this.#saveTasks();
        this.#publish();
      }),
    );
    const savedModel = this.#meta.model;
    if (!savedModel) {
      // Chats saved before they kept their own model stay on the one Pi recorded for them.
      const agent = await conversation.agent(context);
      await this.#saveMeta(
        {
          model: agent.model
            ? {
                providerId: normalizeProviderId(agent.model.provider),
                modelId: agent.model.modelId,
                thinkingLevel: agent.thinkingLevel,
              }
            : this.model,
        },
        false,
      );
    } else if (savedModel.providerId !== this.model.providerId) {
      await this.#saveMeta({ model: this.model }, false);
    }
    await this.#refreshStopped();
    await this.#activate(conversation);
  }

  /** Switch the chat to another model. It takes effect at once; storage follows. */
  async applyModel(selection: ModelSelection): Promise<void> {
    const { providerId, modelId, thinkingLevel } = selection;
    const current = this.#meta.model;
    if (
      current?.providerId !== providerId ||
      current.modelId !== modelId ||
      current.thinkingLevel !== thinkingLevel
    )
      await this.#saveMeta({ model: { providerId, modelId, thinkingLevel } }, false);
    this.#contextTokensFor = undefined;
    this.#refreshContextWindow();
    if (this.#conversation) await this.#configure(this.#conversation);
    this.#publish();
  }

  #refreshContextWindow(): void {
    const { providerId, modelId } = this.model;
    const window = this.#providers.harnessModels?.getModel(providerId, modelId)?.contextWindow;
    this.#contextWindow = window && window > 0 && Number.isFinite(window) ? window : undefined;
  }

  /** Point a conversation at the chat's model; Pi stores the choice on it. */
  async #configure(conversation: Conversation): Promise<void> {
    const { providerId, modelId, thinkingLevel } = this.model;
    const maxTurns = this.#settings().maxTurns || undefined;
    const autoCompaction = this.#meta.autoCompaction;
    const agent = await conversation.agent(context);
    if (
      agent.model?.provider === providerId &&
      agent.model.modelId === modelId &&
      agent.thinkingLevel === thinkingLevel &&
      agent.maxTurns === maxTurns &&
      agent.compaction?.enabled === autoCompaction
    )
      return;
    await conversation.configure(
      {
        model: { provider: providerId, modelId },
        thinkingLevel,
        maxTurns: maxTurns ?? null,
        compaction: autoCompaction === undefined ? null : { enabled: autoCompaction },
      },
      context,
    );
  }

  /** Turn auto-compaction on or off for this chat; undefined follows Pi settings again. */
  async setAutoCompaction(enabled: boolean | undefined): Promise<void> {
    await this.#saveMeta({ autoCompaction: enabled }, false);
    if (this.#conversation) await this.#configure(this.#conversation);
    this.#publish();
  }

  refreshTools(): void {
    this.#installExtensions();
  }

  get #skillStorageKey(): string {
    return `pungoe.disabled-skills:${this.workspace.info.id}`;
  }

  get #enabledSkills() {
    return this.#resources.skills.filter(({ name }) => !this.#disabledSkills.has(name));
  }

  skillCards() {
    const encoder = new TextEncoder();
    return this.#resources.skills.map(({ name, description, content }) => ({
      name,
      description,
      bytes: encoder.encode(content).byteLength,
      enabled: !this.#disabledSkills.has(name),
    }));
  }

  setSkillEnabled(name: string, enabled: boolean): void {
    if (enabled) this.#disabledSkills.delete(name);
    else this.#disabledSkills.add(name);
    try {
      localStorage.setItem(this.#skillStorageKey, JSON.stringify([...this.#disabledSkills]));
    } catch {
      // Keep the preference for this session when storage is unavailable.
    }
    this.#publish();
  }

  async reloadResources(): Promise<{ skills: string[]; prompts: string[]; roots: string[] }> {
    const settings = this.#settings();
    this.#resources = await loadWorkspaceResources(this.workspace, settings.globalSkillRoots);
    this.#installExtensions();
    this.#publish();
    return {
      skills: this.#resources.skills.map((skill) => skill.name),
      prompts: this.#resources.promptTemplates.map((prompt) => prompt.name),
      roots: this.#resources.skillRoots,
    };
  }

  applySettings(): void {
    this.#refreshContextWindow();
    // Harness settings are read live through getters; only the tool set and UI state change here.
    if (this.#harness && this.#settings().codemode !== this.#codemodeInstalled)
      this.#installExtensions();
    // The tool round limit lives on the conversation, not in the harness settings.
    if (this.#conversation)
      void this.#configure(this.#conversation).catch((error) =>
        console.warn("Pi configure", error),
      );
    this.#publish();
  }

  /** `/skill:name` and prompt templates become an ordinary user message. */
  async invokeResource(commandName: string, args: string): Promise<void> {
    if (commandName.startsWith("skill:")) {
      const name = commandName.slice("skill:".length).toLowerCase();
      const skill = this.#enabledSkills.find((item) => item.name.toLowerCase() === name);
      if (!skill) throw new Error(`Unknown skill command: /${commandName}`);
      await this.prompt(skillInvocation(skill, args), "followUp");
      return;
    }
    const template = this.#resources.promptTemplates.find(
      (item) => item.name.toLowerCase() === commandName.toLowerCase(),
    );
    if (!template) throw new Error(`Unknown command: /${commandName}`);
    await this.prompt(expandPromptTemplate(template.content, parseCommandArgs(args)), "followUp");
  }

  async compact(instructions?: string): Promise<void> {
    const harness = this.#requireHarness();
    const task = await this.#requireConversation().compact(
      instructions?.trim() || undefined,
      context,
    );
    const settled = await harness.waitForTask(task, context);
    const outcome = settled.state.outcome;
    if (outcome.status === "failed" || outcome.status === "faulted")
      throw new Error(outcome.error.message || "Compaction failed.");
    if (outcome.status !== "completed") throw new Error("Compaction was interrupted.");
    if (!outcome.result.entryId && !outcome.result.submissionId)
      throw new Error("Nothing to compact yet.");
  }

  async rename(name: string): Promise<void> {
    const next = name.replace(/[\r\n]+/g, " ").trim();
    if (!next) throw new Error("Add a name after /name.");
    await this.#saveMeta({ title: next });
    this.#publish();
  }

  latestAssistantText(): string {
    return latestAssistantText(this.#snapshot.messages);
  }

  sessionInfo(): { id: string; title: string; tokens: number; cost: number } {
    return {
      id: this.id,
      title: this.title,
      tokens: this.#snapshot.usage.tokens,
      cost: this.#snapshot.usage.cost,
    };
  }

  async treeItems(): Promise<SessionTreeItem[]> {
    if (!this.#harness || !this.#conversation) return [];
    return buildTreeItems(this.#harness, this.#conversation.id, context);
  }

  /**
   * Switch to another point of the chat's tree. Picking a user message branches just
   * before it and returns its text for the composer; picking any other entry continues
   * from there, reusing the branch that already ends at it.
   */
  async navigateTree(target: string): Promise<string | undefined> {
    const harness = this.#requireHarness();
    this.#assertIdle("navigating the tree");
    const entryId = Number(target) as EntryId;
    const owner = await this.#ownerOf(entryId);
    if (!owner) throw new Error("That message is no longer in this chat.");
    const history = await historyEntries(owner, context, entryId);
    const entry = history[history.length - 1];
    if (!entry || entry.id !== entryId) throw new Error("That message is no longer in this chat.");
    if (UserEntry.is(entry)) {
      const before = history[history.length - 2];
      const next = before
        ? await this.#branchAt(owner, before.id)
        : await harness.createConversation({ ownership: { kind: "ownerless" } }, context);
      await this.#activate(next);
      return messagePlainText(entry.model![0]!);
    }
    await this.#activate(await this.#branchAt(owner, entryId));
    return undefined;
  }

  /**
   * What the model would see from a point in the tree, without branching there: the context
   * Pi derives as of that entry (after compaction), as a message count and token estimate.
   */
  async contextAt(target: string): Promise<{ messages: number; tokens: number }> {
    const entryId = Number(target) as EntryId;
    const owner = await this.#ownerOf(entryId);
    if (!owner) throw new Error("That message is no longer in this chat.");
    const view = await owner.context(context, { at: entryId });
    const messages = view.messages.filter((message) => message.role !== "system");
    return {
      messages: messages.length,
      tokens: estimateContextTokens(view.messages as Message[]).tokens,
    };
  }

  /** A prompt as it was sent (text, with attached files, and images), for editing it again. */
  async promptAt(target: string): Promise<RestoredPrompt> {
    const entryId = Number(target) as EntryId;
    const owner = await this.#ownerOf(entryId);
    if (!owner) throw new Error("That message is no longer in this chat.");
    const history = await historyEntries(owner, context, entryId);
    const entry = history[history.length - 1];
    if (!entry || entry.id !== entryId || !UserEntry.is(entry))
      throw new Error("Only your own prompts can be edited.");
    return restorePrompt((entry.model![0] as { content: unknown }).content);
  }

  /** Visible history up to an entry (or all of it), for copying into another chat. */
  async historyUntil(target?: string): Promise<{ entries: EntryDraft[]; restoredText?: string }> {
    const conversation = this.#requireConversation();
    if (target === undefined) return { entries: await historyEntries(conversation, context) };
    const entryId = Number(target) as EntryId;
    const owner = await this.#ownerOf(entryId);
    if (!owner) throw new Error("That message is no longer in this chat.");
    const history = await historyEntries(owner, context, entryId);
    const entry = history[history.length - 1];
    if (!entry || entry.id !== entryId || !UserEntry.is(entry))
      throw new Error("Forks must start from a user message.");
    return { entries: history.slice(0, -1), restoredText: messagePlainText(entry.model![0]!) };
  }

  /** Seed a new, empty chat with copied history. */
  async importHistory(entries: readonly EntryDraft[]): Promise<void> {
    await appendHistory(this.#requireHarness(), this.#requireConversation().id, entries, context);
    if (this.#meta.title === "New chat")
      await this.#saveMeta({ title: titleFromMessages(transcriptFromEntries(entries as never)) });
    this.#publish();
  }

  taskSnapshot(): ReturnType<TaskList["snapshot"]> {
    return this.#tasks.snapshot();
  }

  restoreTasks(store: ReturnType<TaskList["snapshot"]>): void {
    this.#tasks.restore(store);
    this.#saveTasks();
    this.#publish();
  }

  async exportJsonl(): Promise<string> {
    const entries = await historyEntries(this.#requireConversation(), context);
    return toPiSessionJsonl(entries, { id: this.id, createdAt: this.#meta.createdAt });
  }

  async prompt(
    text: string,
    mode: "steer" | "followUp" = "steer",
    images?: ImageContent[],
  ): Promise<void> {
    const conversation = this.#requireConversation();
    const epoch = this.#invalidateRecovery();
    this.#recoveryBudget = createRecoveryBudget();
    this.#bridgeRecoveryTried = false;
    this.#egressRechecked = false;
    this.#contextResumes.reset();
    this.#sideEffectsThisTurn = false;
    this.#transientRetries.clear();
    const attachments = toPiImages(images ?? []);
    const content = attachments.length
      ? [...(text ? [{ type: "text" as const, text }] : []), ...attachments]
      : text;
    this.#runError = undefined;
    // Sending resumes any interrupted work first, then queues behind it.
    this.#recovery = undefined;
    // Unloads deferred tools a compaction left unused; reads the cached context, so it is cheap.
    const inUse = this.#deferredTools.length
      ? toolsInUse((await conversation.context(context)).messages)
      : undefined;
    await conversation.commit(
      (tx) => syncDeferredTools(tx, conversation.id, this.#deferredTools, inUse),
      context,
    );
    const submission = await conversation.submit(
      { type: "input", content, whenBusy: mode },
      context,
    );
    // Name the chat now, so a run that fails, stalls, or is killed still has a title.
    if (this.#meta.title === "New chat") {
      const title = titleFromMessages([{ role: "user", content }]);
      if (title !== "New chat") await this.#saveMeta({ title });
    }
    this.#publish();
    void this.#followSubmission(submission, epoch);
  }

  /** Stop the run and withdraw queued prompts, returning them so the composer can restore them. */
  async abort(): Promise<RestoredPrompt[]> {
    this.#invalidateRecovery();
    const conversation = this.#conversation;
    // Stopping ends the parked call, whose cancel takes its questions away; nothing is answered.
    const withdrawn = this.questionGate.withdraw();
    if (!conversation) return [];
    const inbox = this.#view?.value.docs["pi.inbox"] as unknown as InboxState | undefined;
    const restored = (inbox?.items ?? []).flatMap((item) =>
      item.mode === "write" ? [] : [restorePrompt(item.content)],
    );
    this.#recovery = undefined;
    this.#publish();
    try {
      await conversation.abort(context);
      await this.#refreshStopped();
    } catch (error) {
      // The call may still be parked: let its questions come back instead of hiding them for good.
      if (withdrawn) this.questionGate.dismiss(withdrawn);
      this.#runError = error instanceof Error ? error.message : String(error);
    }
    this.#publish();
    return restored.filter((item) => item.text || item.images.length);
  }

  /** Show the turns before the oldest one loaded. */
  async loadEarlier(): Promise<void> {
    const view = this.#view;
    if (!view) return;
    await view.loadEarlier(context);
    if (this.#view === view) this.#publish();
  }

  /** Run again from the context as it is, after a run that ended without an answer. */
  async continueRun(chain?: RoleModelRef[]): Promise<void> {
    await this.#continueRun(this.#invalidateRecovery(), chain);
  }

  async #continueRun(epoch: number, chain?: RoleModelRef[]): Promise<void> {
    const conversation = this.#requireConversation();
    this.#runError = undefined;
    this.#recovery = undefined;
    const submission = await conversation.submit({ type: "continue" }, context);
    this.#publish();
    void this.#followSubmission(submission, epoch, chain);
  }

  async resume(): Promise<void> {
    if (!this.#recovery) throw new Error("There is no interrupted run to resume.");
    this.#recovery = undefined;
    this.#runError = undefined;
    this.#requireHarness().resume();
    this.#publish();
  }

  /**
   * Put back the files a run's `write` and `edit` calls changed. Files changed since the
   * agent's last write are conflicts: nothing is reverted unless `force` is set. Moves,
   * deletes, and terminal commands are not recorded and are not undone.
   */
  async revertRun(entryId: string, force = false): Promise<RevertResult> {
    const conversation = this.#requireConversation();
    this.#assertIdle("reverting changes");
    await this.#refreshEdits();
    const run = this.#edits[entryId];
    if (!run || !Object.keys(run.files).length) throw new Error("That turn changed no files.");
    if (run.revertedAt) throw new Error("Those changes were already reverted.");
    const files = Object.entries(run.files);
    const skipped = files.filter(([, file]) => file.skipped).map(([path]) => path);
    const targets = files.filter(([, file]) => !file.skipped);
    const conflicts: string[] = [];
    for (const [path, file] of targets) {
      const current = await this.#currentContent(path);
      if (current !== file.after) conflicts.push(path);
    }
    if (conflicts.length && !force) return { reverted: [], conflicts, skipped };
    const reverted: string[] = [];
    for (const [path, file] of targets) {
      const current = await this.#currentContent(path);
      if (file.before === null) {
        if (current !== null) await this.workspace.remove(path);
      } else if (current !== file.before) await this.workspace.writeText(path, file.before);
      reverted.push(path);
    }
    await conversation.commit(async (tx) => {
      const doc = await tx.doc(EditsDoc, conversation.id);
      const stored = doc.runs[entryId];
      if (stored) stored.revertedAt = Date.now();
    }, context);
    // Tell the model, so it does not build on edits that are gone.
    await conversation.submit(
      {
        type: "write",
        entry: {
          kind: REVERT_ENTRY_KIND,
          model: [
            {
              role: "user",
              content:
                "<system-reminder>The user reverted the file changes the agent made for an earlier request. " +
                `These files are back to their earlier content (or removed if they were new): ${reverted.join(", ")}.</system-reminder>`,
              timestamp: Date.now(),
            },
          ],
        },
      },
      context,
    );
    await this.#refreshEdits();
    this.#publish();
    return { reverted, conflicts: [], skipped };
  }

  /** Stop one running tool call, such as a subagent; the run continues with an aborted result. */
  async stopTool(callId: string): Promise<void> {
    const live = this.#view?.value.docs["pi.live"] as unknown as LiveState | undefined;
    const slot = live?.tools?.find((item) => item.callId === callId);
    if (!slot?.taskId || slot.status === "done") return;
    await this.#requireHarness().abortTask(slot.taskId, context);
  }

  updateTaskStatus(id: string, status: TaskStatus | "deleted"): void {
    this.#tasks.updateStatus(id, status);
  }

  addTask(subject: string): Task {
    return this.#tasks.add(subject);
  }

  clearCompletedTasks(): number {
    return this.#tasks.clearCompleted();
  }

  clearAllTasks(): number {
    resetCadenceState(this.#cadence);
    return this.#tasks.clearAll();
  }

  async dispose(): Promise<void> {
    this.#invalidateRecovery();
    // An open question stays parked in the chat and is shown again when it reopens.
    this.questionGate.clear();
    this.#view?.dispose();
    this.#view = undefined;
    for (const child of this.#children.values()) child?.dispose();
    this.#children.clear();
    for (const unsubscribe of this.#unsubscribers.splice(0)) unsubscribe();
    this.#background.cancelAll();
    this.mutationGate.dispose();
    this.questionGate.dispose();
    this.changes.clear();
    await this.#persistTasks.catch(() => undefined);
    // Closing keeps unfinished work durable; it resumes when the chat is opened again.
    await this.#harness?.close(context).catch((error) => console.warn("Pi harness close", error));
    this.#store.releaseStorage(this.id);
    this.#harness = undefined;
    this.#conversation = undefined;
  }

  async #activate(conversation: Conversation): Promise<void> {
    this.#view?.dispose();
    this.#view = undefined;
    this.#contextTokensFor = undefined;
    this.#contextTokens = 0;
    this.#refreshContextWindow();
    this.#conversation = conversation;
    if (this.#meta.conversationId !== conversation.id)
      await this.#saveMeta({ conversationId: conversation.id }, false);
    // A branch made from /tree runs on the chat's model, not the one it was forked with.
    await this.#configure(conversation);
    await Promise.all([this.#loadTasks(), this.#refreshEdits(), this.#refreshUsage()]);
    const view = await ConversationFeed.open(conversation, context, {
      history: "recent",
      onChange: () => {
        if (this.#view === view) this.#publish();
      },
    });
    if (this.#conversation !== conversation) return view.dispose();
    this.#view = view;
    this.#publish();
  }

  /** Re-estimate the active context once a new entry lands; compaction can shrink it. */
  #refreshContextTokens(): void {
    const conversation = this.#conversation;
    const entries = this.#view?.value.entries;
    const newest = entries?.[entries.length - 1]?.id;
    if (
      !conversation ||
      !entries ||
      (this.#contextTokensFor && this.#contextTokensFor.newest === newest)
    )
      return;
    const marker = { newest };
    this.#contextTokensFor = marker;
    void conversation.context(context).then(
      (view) => {
        if (this.#conversation !== conversation || this.#contextTokensFor !== marker) return;
        this.#contextTokens = estimateContextTokens(view.messages as Message[]).tokens;
        this.#publish();
      },
      () => undefined,
    );
  }

  async #branchAt(owner: Conversation, entryId: EntryId): Promise<Conversation> {
    const harness = this.#requireHarness();
    // Reuse a branch that already ends at this entry instead of forking it again.
    const existing = await harness.commit(async (tx) => {
      const page = await tx.scanConversations({}, 1000);
      for (const record of page.items) {
        if (record.owner) continue;
        const latest = await tx.scanEntries({ conversationId: record.id }, 1);
        if (latest.items[0]?.id === entryId) return record.id;
      }
      return undefined;
    }, context);
    if (existing !== undefined) {
      const conversation = await harness.conversation(existing, context);
      if (conversation) return conversation;
    }
    return owner.fork(entryId, { ownership: { kind: "ownerless" } }, context);
  }

  /** A conversation that owns the entry, so a fork from it can see it. */
  async #ownerOf(entryId: EntryId): Promise<Conversation | undefined> {
    const harness = this.#requireHarness();
    const conversationId = await harness.commit(
      async (tx) => (await tx.entry(entryId))?.conversationId,
      context,
    );
    return conversationId === undefined ? undefined : harness.conversation(conversationId, context);
  }

  #invalidateRecovery(): number {
    this.#cancelRecoveryBackoff?.();
    return ++this.#abortEpoch;
  }

  async #followSubmission(
    submission: Submission,
    epoch: number,
    chain?: RoleModelRef[],
  ): Promise<void> {
    const conversation = this.#conversation;
    const isCurrent = () => epoch === this.#abortEpoch && conversation === this.#conversation;
    const current = this.model;
    try {
      const settled = await submission.wait(context);
      if (!isCurrent()) return;
      if (settled.status === "done") {
        this.#failoverState = recordSuccess(this.#failoverState, current);
        this.#sideEffectsThisTurn = false;
        this.#transientRetries.delete(`${current.providerId}/${current.modelId}`);
        void this.#routeRefFor(current)
          .then((ref) => noteRouteSuccess(ref))
          .catch(() => undefined);
      }
      // The view feed may still be publishing the terminal assistant entry.
      const turnError = lastTurnError(this.#snapshot.messages);
      const detail = settled.status === "unanswered" ? (settled.detail ?? turnError) : undefined;
      const kind = classifyError(detail).kind;
      const recoveryInfo = classifyRecoveryFailure(detail);
      const bridgeFreeLimit =
        current.providerId === OPENCODE_BRIDGE_PROVIDER_ID &&
        kind === "unknown" &&
        /free usage limit|provider\.free-limit/i.test(describeUnanswered("model_error", detail));
      const rateLimited =
        kind === "rate-limit" || recoveryInfo.kind === "free-quota" || bridgeFreeLimit;
      if (
        settled.status === "unanswered" &&
        settled.reason === "model_error" &&
        sameRef(current, this.model)
      ) {
        const error = bridgeFreeLimit
          ? { status: 429, message: describeUnanswered(settled.reason, detail) }
          : detail;
        if (await this.#tryAutoRecovery(error, current, isCurrent, chain)) return;
        if (!isCurrent()) return;
      }
      // A provider error already shows under its turn; the failure notice carries the retry.
      if (
        settled.status === "unanswered" &&
        settled.reason !== "aborted" &&
        !(settled.reason === "model_error" && turnError && !rateLimited)
      ) {
        const message = describeUnanswered(settled.reason, detail ?? settled.detail);
        const resetDelayMs =
          recoveryInfo.resetAtMs !== undefined
            ? Math.max(0, recoveryInfo.resetAtMs - Date.now())
            : recoveryInfo.retryAfterMs;
        this.#runError =
          rateLimited && !message.includes("Resets in") && resetDelayMs !== undefined
            ? `${message}\n${formatUtcResetCountdown(Date.now(), resetDelayMs)}`
            : message;
      }
      if (this.#meta.title === "New chat") {
        const title = titleFromMessages(this.#snapshot.messages);
        if (title !== "New chat") await this.#saveMeta({ title });
      }
      await this.#saveMeta({});
    } catch (error) {
      if (!isCurrent()) return;
      this.#runError = error instanceof Error ? error.message : String(error);
    }
    this.#publish();
  }

  async #tryAutoRecovery(
    error: unknown,
    current: ModelSelection,
    isCurrent: () => boolean,
    chain?: RoleModelRef[],
  ): Promise<boolean> {
    const settings = sovereignSettings().value;
    if (!settings.autoHealErrors) return false;
    if (this.#sideEffectsThisTurn || transcriptTurnHasSideEffects(this.#snapshot.messages)) {
      // A tool that can change state already ran in this turn. Transparent recovery would
      // risk running it twice, so the UI offers an explicit Resume instead.
      recordAutoRecovery({
        action: "stop",
        reason:
          "A tool with possible side effects already ran in this turn; transparent retry is blocked.",
        providerId: current.providerId,
      });
      return false;
    }

    const canRecover = () => isCurrent() && sameRef(current, this.model);
    const customEndpoints = this.#settings().customEndpoints ?? [];
    const recovery = classifyRecoveryFailure(error);
    const freeQuota = recovery.kind === "free-quota";
    const rateLimited = classifyError(error).kind === "rate-limit" || freeQuota;
    const bridgeLimited = rateLimited && current.providerId === OPENCODE_BRIDGE_PROVIDER_ID;
    const now = Date.now();
    const routeRef = await this.#routeRefFor(current);
    const shared = await getRouteHealthStore();
    const configured = chain ?? fallbackChain({ current, customEndpoints });
    const currentIndex = configured.findIndex((candidate) => sameRef(candidate, current));
    const remaining: RoleModelRef[] = [];
    const routes = new Map([[current.providerId, routeRef]]);
    for (const candidate of currentIndex < 0 ? [] : configured.slice(currentIndex + 1)) {
      if (
        ((bridgeLimited || (rateLimited && current.providerId === OPENCODE_ZEN_PROVIDER_ID)) &&
          candidate.providerId === current.providerId) ||
        isCoolingDown(this.#failoverState, candidate, now)
      )
        continue;
      const route = routes.get(candidate.providerId) ?? (await this.#routeRefFor(candidate));
      routes.set(candidate.providerId, route);
      if (!isRouteQuarantined(shared, { ...route, modelId: candidate.modelId }, now))
        remaining.push(candidate);
    }
    // A model change within the current provider keeps the existing credential route. A
    // free daily quota is shared by the provider's free models, so siblings are never alternates.
    const alternate = remaining.find((candidate) => {
      if (freeQuota && candidate.providerId === current.providerId) return false;
      return (
        candidate.providerId === current.providerId ||
        isFreeBridgeFallback(candidate, customEndpoints)
      );
    });
    let byok: RoleModelRef | undefined;
    if ((rateLimited || freeQuota) && !alternate && settings.autoFailoverToByok) {
      for (const candidate of remaining) {
        if (
          candidate.providerId !== current.providerId &&
          (settings.keyPools[candidate.providerId]?.length ||
            (await this.#providers.models.checkAuth(candidate.providerId).catch(() => false)))
        ) {
          byok = candidate;
          break;
        }
        if (!canRecover()) return false;
      }
    }
    if (!canRecover()) return false;

    let bridgeReady: boolean | undefined;
    if (
      current.providerId === OPENCODE_ZEN_PROVIDER_ID &&
      settings.autoSwitchZenToBridge &&
      this.#env.shell &&
      this.#switchZenToBridge
    ) {
      const readiness = await this.getBridgeReadiness(true);
      bridgeReady = readiness.ok;
    }

    let plan = planAutoRecovery({
      error,
      providerId: current.providerId,
      hasShell:
        Boolean(this.#env.shell) &&
        (current.providerId !== OPENCODE_ZEN_PROVIDER_ID || Boolean(this.#switchZenToBridge)),
      hasHealthyAlternate: Boolean(alternate),
      hasByok: Boolean(byok),
      autoHealErrors: settings.autoHealErrors,
      autoSwitchZenToBridge: settings.autoSwitchZenToBridge,
      autoFailoverToByok: settings.autoFailoverToByok,
      budget: this.#recoveryBudget,
      bridgeAlreadyTried: this.#bridgeRecoveryTried,
      egressAlreadyRechecked: this.#egressRechecked,
      bridgeReady,
      failureKind: recovery.kind,
      resetAtMs: recovery.resetAtMs,
    });
    const stop = (reason: string): false => {
      recordAutoRecovery({ action: "stop", reason, providerId: current.providerId });
      return false;
    };
    if (recovery.kind !== "unknown" || plan.action !== "stop") {
      this.#failoverState = recordFailure(this.#failoverState, current, "model_error", now);
      void noteRouteFailure(
        routeRef,
        {
          kind: toRouteFailureKind(recovery.kind),
          resetAtMs: recovery.resetAtMs,
          retryAfterMs: recovery.retryAfterMs,
        },
        now,
      ).catch(() => undefined);
    }
    const routeKey = `${current.providerId}/${current.modelId}`;
    if (plan.action === "backoff-retry") {
      // Preserve the configured fallback order for transient errors. Both actions
      // consume one recovery step, and a consumed chain cannot restart at its head.
      const alreadyRetried = (this.#transientRetries.get(routeKey) ?? 0) >= 1;
      if (alternate) {
        plan = {
          action: "rotate-model",
          reason: "Transient provider error; using a configured alternate model.",
          failureKind: plan.failureKind,
          resetAtMs: plan.resetAtMs,
        };
      } else if (chain || alreadyRetried || isRouteQuarantined(shared, routeRef, now)) {
        return stop(
          alreadyRetried
            ? "Transient error was already retried once on this route; no alternate is available."
            : "The configured fallback chain is exhausted.",
        );
      }
      if (plan.action === "backoff-retry") {
        if (recovery.retryAfterMs !== undefined && recovery.retryAfterMs > 60_000) {
          return stop("Provider asked to wait longer than a minute before retrying this route.");
        }
        plan = {
          ...plan,
          delayMs: Math.max(plan.delayMs ?? 0, recovery.retryAfterMs ?? 0),
        };
        this.#transientRetries.set(routeKey, (this.#transientRetries.get(routeKey) ?? 0) + 1);
      }
    }
    let retryChain = chain;
    let detail: string | undefined;
    try {
      switch (plan.action) {
        case "switch-to-bridge":
          this.#bridgeRecoveryTried = true;
          detail = await this.#switchZenToBridge?.(this, current.modelId, canRecover);
          if (
            !detail ||
            !sameRef({ providerId: OPENCODE_BRIDGE_PROVIDER_ID, modelId: detail }, this.model)
          )
            return stop("OpenCode Bridge switch did not complete.");
          retryChain = undefined;
          break;
        case "repair-bridge":
          this.#bridgeRecoveryTried = true;
          await this.openCodeBridgeSetup(true);
          if (!canRecover()) return false;
          break;
        case "force-recheck-network":
          this.#egressRechecked = true;
          // Chat completions already probe egress on quota errors. A retry after
          // one authenticated restart gives the bridge another chance to probe.
          if (!(await this.resetOpenCodeBridgeHealth({ restart: true }))) {
            return (
              canRecover() && stop("OpenCode Bridge could not be restarted for an egress re-check.")
            );
          }
          if (!canRecover()) return false;
          break;
        case "compact-and-retry":
          if (!this.#contextResumes.tryResume()) return stop("Context recovery limit reached.");
          await this.compact();
          if (!canRecover()) return false;
          break;
        case "backoff-retry":
          await new Promise<void>((resolve) => {
            const finish = () => {
              clearTimeout(timer);
              this.#cancelRecoveryBackoff = undefined;
              resolve();
            };
            const timer = setTimeout(finish, plan.delayMs);
            this.#cancelRecoveryBackoff = finish;
          });
          if (!canRecover()) return false;
          break;
        case "rotate-model": {
          const next = plan.allowByok && settings.autoFailoverToByok ? byok : alternate;
          if (!next) return stop("No healthy alternate model is available.");
          assertProfileAllows(settings.profileId, next, customEndpoints);
          await this.applyModel({ ...next, thinkingLevel: current.thinkingLevel });
          if (!sameRef(next, this.model)) return false;
          retryChain = remaining.slice(remaining.indexOf(next));
          detail = `${next.providerId}/${next.modelId}`;
          break;
        }
        case "stop":
          return stop(plan.reason);
      }
      if (!isCurrent()) return false;
      recordAutoRecovery({ ...plan, providerId: current.providerId, detail });
      try {
        showToast(formatRecoverySummary(plan.action, detail ?? plan.reason));
      } catch {
        // Recovery also runs in hosts without an Acode toast service.
      }
      await this.#continueRun(this.#abortEpoch, retryChain);
      return true;
    } catch (error) {
      if (!isCurrent()) return false;
      const message = error instanceof Error ? error.message : String(error);
      const readiness = await this.getBridgeReadiness(true).catch(() => undefined);
      const bridgeReason =
        readiness && !readiness.ok
          ? ` (${readiness.code}${readiness.detail ? `: ${readiness.detail}` : ""})`
          : "";
      return stop(`Could not complete ${plan.action}: ${message}${bridgeReason}`);
    }
  }

  getAutoRecoveryLog() {
    return getAutoRecoveryLog();
  }

  #installExtensions(): void {
    this.#schemaHintCache.clear();
    const pluginTools = this.#extensions.tools.map(withReadableErrors);
    const tools: ToolRegistration[] = [
      ...createWorkspaceTools(this.workspace, {
        maxWalkFiles: () => this.#settings().maxWalkFiles,
        autoResizeImages: () => this.#settings().imageAutoResize,
        fileOperations: !this.#env.shell,
        bash: Boolean(this.#env.shell),
        editRecorder: this.#editRecorder,
      }),
      ...[
        ...createTaskTools(this.#tasks),
        ...createSessionTools(this.#store, this.id),
        // Sovereign Hermes self-evolution: memory write, session FTS, skill synthesis.
        ...createHermesTools({
          workspace: this.workspace,
          store: this.#store,
          onMemoryWrite: () => this.#prefixReader.invalidate(),
          reloadResources: async () => {
            await this.reloadResources();
          },
        }),
        // Sovereign MCP omni-client (HTTP/SSE + Alpine stdio bridge) and device bridge.
        ...createMcpTools({
          workspace: this.workspace,
          hasShell: Boolean(this.#env.shell),
          relayExec: (command, signal) => this.#relayExec(command, signal),
        }),
        ...createDeviceBridgeTools({
          hasShell: Boolean(this.#env.shell),
          shellExec: (command, signal) => this.#relayExec(command, signal),
          shellRoot: (this.#env.shell as { root?: string } | undefined)?.root,
        }),
        // Wireless ADB: optional/experimental, isolated (checks for adb at runtime).
        ...createAndroidTools({
          hasShell: Boolean(this.#env.shell),
          shellExec: (command, signal, timeoutSec = 30) =>
            this.#openCodeShell(command, signal, timeoutSec),
        }),
        // Sovereign OpenCode CLI: zero-dependency agent shipped in plugin.zip, run via
        // the Terminal shell. Setup keeps provider keys in $HOME, never in the project.
        ...createOpenCodeTools({
          workspace: this.workspace,
          hasShell: Boolean(this.#env.shell),
          shellExec: (command, signal, timeoutSec) =>
            this.#openCodeShell(command, signal, timeoutSec),
          providers: this.#providers,
          settings: () => this.#settings(),
          model: () => this.model,
        }),
        createAskTool(this.questionGate),
        this.#skillTool(),
        ...createWebTools(
          createWebSearchContext({
            models: this.#providers.models,
            settings: this.#settings,
            relayExec: (command, signal) => this.#relayExec(command, signal),
          }),
        ),
        ...createPungoeTools(),
      ].map(withReadableErrors),
    ];
    // With codemode, every tool scripts can call says how, here and in subagents.
    const declared = (list: ToolRegistration[]) =>
      list.map((tool) => withArgumentRepair(this.#codemodeInstalled ? withScriptCall(tool) : tool));
    // A subagent picks from every tool its parent has, filtered by its profile.
    // Sovereign: nested delegation only in God Mode, depth-limited (see subagents.ts).
    tools.push(
      withReadableErrors(
        createSubagentTool(() => declared([...tools, ...pluginTools]), {
          maxTurns: () => sovereignSettings().value.subagentMaxTurns,
          allowNested: () => sovereignSettings().value.godMode,
          maxDepth: () => sovereignSettings().value.subagentMaxDepth,
          // Resolve the scoped role's model inside the pinned profile (see omniModelRouter).
          roleModelFor: (profile) => {
            const role =
              profile === "architect"
                ? "architect"
                : profile === "general" || profile === "coder" || profile === "tester"
                  ? "coder"
                  : "worker";
            const settings = sovereignSettings().value;
            if (!settings.roleModels[role]) return undefined;
            const resolved = resolveRole(role, {
              customEndpoints: this.#settings().customEndpoints ?? [],
              current: this.model,
            });
            if (sameRef(resolved.ref, this.model)) return undefined;
            assertProfileAllows(
              settings.profileId,
              resolved.ref,
              this.#settings().customEndpoints ?? [],
            );
            return resolved.ref;
          },
        }),
      ),
    );
    // Seldom-used tools stay out of requests until `tool_search` loads them.
    const deferred = [...tools, ...pluginTools].filter(
      (tool) =>
        DEFERRED_BUILTIN_TOOLS.has(tool.name) || this.#extensions.deferredTools.has(tool.name),
    );
    this.#deferredTools = deferred.map((tool) => tool.name);
    this.#codemodeInstalled = this.#settings().codemode;
    if (this.#codemodeInstalled)
      tools.push(
        withReadableErrors(
          createCodemodeTool({
            tools: [...tools, ...pluginTools].map(withArgumentRepair),
            deferred: new Set(this.#deferredTools),
            saveImage: (path, image, api, signal) => this.#saveImage(path, image, api, signal),
            approve: (name, args, api, signal, onPrompt) =>
              this.#approve(name, args, api.conversationId, signal, "Codemode", onPrompt),
          }),
        ),
      );
    if (deferred.length) tools.push(withReadableErrors(createToolSearchTool(deferred)));
    this.#registry.install(
      defineExtension({
        name: "acode",
        tools: declared(tools),
        sections: [
          ...systemPromptSections({
            workspace: this.workspace,
            settings: this.#settings,
            extensions: this.#extensions,
            skills: () => this.#enabledSkills,
            deferredTools: () => this.#deferredTools,
            shell: Boolean(this.#env.shell),
          }),
          // Sovereign locked static prefix (TASTE + frozen MEMORY/USER); Pi diffs sections,
          // so an unchanged prefix costs no cache invalidation.
          section(SOVEREIGN_SECTION, () => this.#prefixReader.section()),
        ],
        hooks: [
          hook(ToolTask, {
            beforeTool: async (call, api, toolContext) => {
              // Sovereign lifecycle hooks (PreToolUse) + run tool counter for OnFinish.
              // Fire-and-forget but synchronous counter only; the async fire is queued after
              // approval below so hook latency can never hold the tool task's settle timing.
              this.#hookEngine.noteToolCall();
              // Sovereign Tool-Call Repair: fix broken argument shapes before approval/execution.
              const repaired = repairToolArguments(call.arguments, this.#schemaHint(call.name));
              const args = repaired ?? call.arguments;
              const block = await this.#approve(
                call.name,
                args,
                api.conversationId,
                toolContext.abortSignal,
              );
              if (block) return { block };
              if (isMutatingTool(call.name)) {
                this.#sideEffectsThisTurn = true;
                await this.#maybeShadowSnapshot(call.name, toolContext.abortSignal);
              } else if (toolMayHaveSideEffects(call.name)) {
                // Unknown tools may have side effects; keep transparent retry closed on ambiguity.
                this.#sideEffectsThisTurn = true;
              }
              void this.#hookEngine.fire("PreToolUse", {
                toolName: call.name,
                filePath:
                  typeof call.arguments?.path === "string" ? call.arguments.path : undefined,
              });
              return repaired && repaired !== call.arguments
                ? ({ arguments: repaired } as unknown as {
                    arguments: import("@earendil-works/pi-durable").JsonObject;
                  })
                : undefined;
            },
            afterTool: (call, result, api) => {
              // The task list belongs to the user's conversation, not to subagents.
              if (api.conversationId === this.#conversation?.id)
                evaluateReminder(this.#cadence, call.name, this.#tasks.list());
              // Run the formatter after applied edits and record failed tool diagnostics.
              const filePath =
                typeof call.arguments?.path === "string" ? call.arguments.path : undefined;
              const failed = result.diagnostics?.some((d) => d.severity === "error");
              void this.#hookEngine.fire("PostToolUse", {
                toolName: call.name,
                filePath,
                failed,
              });
              if (failed) {
                void this.#hookEngine.fire("OnError", {
                  toolName: call.name,
                  filePath,
                  error: result.diagnostics?.find((d) => d.severity === "error")?.message,
                });
              }
              return undefined;
            },
          }),
          hook(GenerationTask, {
            beforeRequest: (request, api) => {
              const messages = restoreThinkingSignatures(request.messages);
              // Old, large tool outputs become receipts before any budget trimming; IDs and
              // tool-call pairs are preserved so the provider never sees orphan results.
              const guarded = summarizeToolResults(messages, {
                olderThanTurns: 2,
                minTokens: 400,
              });
              const window = this.#contextWindow;
              const fitted =
                window && window > 0
                  ? fitMessagesToBudget(guarded, {
                      contextLimit: window,
                      outputReserve: this.#settings().compactionReserveTokens,
                      tokenFactor: this.#tokenCalibrator.factor,
                    })
                  : guarded;
              if (api.conversationId === this.#conversation?.id) {
                return {
                  messages: redactOutboundMessages(this.#beforeRequest(fitted)?.messages ?? fitted),
                };
              }
              // Any other running conversation is a subagent: keep it within its (Sovereign) budget.
              const reminder = wrapUpReminder(fitted, sovereignSettings().value.subagentMaxTurns);
              return {
                messages: redactOutboundMessages(reminder ? [...fitted, reminder] : fitted),
              };
            },
            // Sovereign Interleaved Thinking: replay reasoning verbatim for OpenAI-compatible APIs.
            beforeProviderRequest: (request) => {
              const bridge =
                request.model.provider === OPENCODE_BRIDGE_PROVIDER_ID &&
                request.model.baseUrl === OPENCODE_BRIDGE_BASE_URL;
              const safe = redactProviderExtras(request.payload);
              const payload =
                bridge || isOpenAICompletionsModel(request.model)
                  ? applyInterleavedThinking(safe)
                  : safe;
              if (bridge && payload && typeof payload === "object" && !Array.isArray(payload)) {
                return {
                  payload: {
                    ...payload,
                    pungoe_bridge: {
                      sessionId: this.id,
                      permissionMode: this.#settings().permissionMode,
                      godMode: sovereignSettings().value.godMode,
                      cwd: this.#env.shell?.root,
                      structuredTools: true,
                    },
                  },
                };
              }
              return payload === request.payload ? undefined : { payload };
            },
            // Sovereign lifecycle hooks: OnFinish (Hermes skill reflection threshold).
            afterRun: () => {
              const calls = this.#hookEngine.toolCallsThisRun();
              this.#hookEngine.resetRunCounter();
              void this.#hookEngine.fire("OnFinish", { toolCalls: calls });
              return undefined;
            },
          }),
        ],
      }),
    );
    this.#registry.install(defineExtension({ name: "plugins", tools: declared(pluginTools) }));
    // Fit every image a tool returns (plugin tools, a script's image(), web pages) to the current
    // model's limits before it is stored, so one oversized image cannot fail every later request.
    this.#registry.install(createFitImagesExtension(browserImageProcessor));
  }

  #harnessModels(): ProviderRegistry["harnessModels"] {
    return new Proxy(this.#providers.harnessModels, {
      get: (target, property) => {
        if (property === "streamSimple") {
          const stream: typeof target.streamSimple = (model, context, options) => {
            if (
              model.provider !== OPENCODE_BRIDGE_PROVIDER_ID ||
              model.baseUrl !== OPENCODE_BRIDGE_BASE_URL
            )
              return target.streamSimple(model, context, options);
            const transport = options?.fetch ?? nativeFetch;
            const fetch: typeof globalThis.fetch = async (input, init) => {
              const request = input instanceof Request ? input : undefined;
              const url = request?.url ?? String(input);
              const token = openCodeBridges.get(
                this.#env.shell?.root ?? this.workspace.info.rootUri,
              )?.token;
              const isBridgeRequest = url === `${OPENCODE_BRIDGE_BASE_URL}/chat/completions`;
              const noteEgress = async (response: Response) => {
                try {
                  const raw = response?.headers?.get?.("x-agent-pungoe-egress-gen");
                  if (raw !== null && raw !== undefined && raw !== "") {
                    await this.#noteBridgeEgressGeneration(Number(raw));
                  }
                } catch {
                  // Some transports expose a minimal response.
                }
                return response;
              };
              if (!token || !isBridgeRequest) {
                const response = await transport(input, init);
                return isBridgeRequest ? noteEgress(response) : response;
              }
              const headers = new Headers(init?.headers ?? request?.headers);
              headers.set("x-pungoe-bridge-token", token);
              const response = await transport(input, { ...init, headers, redirect: "error" });
              return noteEgress(response);
            };
            return target.streamSimple(model, context, { ...options, fetch });
          };
          return stream;
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  /** Cached schema hints (registry snapshot is expensive; tools change only on reinstall). */
  #schemaHintCache = new Map<string, ToolSchemaHint | undefined>();

  #schemaHint(toolName: string): ToolSchemaHint | undefined {
    if (this.#schemaHintCache.has(toolName)) return this.#schemaHintCache.get(toolName);
    const tool = this.#registry
      .snapshot()
      .tools()
      .find((entry) => entry.tool.name === toolName)?.tool;
    const hint = tool && schemaHintFromTool(tool);
    this.#schemaHintCache.set(toolName, hint);
    return hint;
  }

  /**
   * Ask the user to approve a change when the permission mode requires it. Returns the reason
   * when it is blocked. `via` names the tool making the call for the user, such as a script.
   */
  async #approve(
    name: string,
    args: Record<string, unknown>,
    conversationId: number,
    signal: AbortSignal | undefined,
    via?: string,
    onPrompt?: () => void,
  ): Promise<string | undefined> {
    const subagent = conversationId !== this.#conversation?.id;
    const source = [subagent ? "Subagent" : undefined, via].filter(Boolean).join(" · ");
    const decision = await this.mutationGate.request(
      name,
      args,
      this.workspace,
      this.#settings().permissionMode,
      signal,
      source || undefined,
      onPrompt,
    );
    return decision.block ? decision.reason || "User denied this action." : undefined;
  }

  /** Write an image a codemode script made into the workspace, after the `write` approval. */
  async #saveImage(
    path: string,
    image: { data: string; mimeType: string },
    api: ToolExecutionApi,
    signal: AbortSignal,
  ): Promise<string> {
    const target = this.workspace.sandbox.normalize(path);
    const bytes = base64Bytes(image.data);
    if (bytes.byteLength > MAX_SAVED_IMAGE_BYTES)
      throw new Error(
        `The image is ${formatSize(bytes.byteLength)}; images up to 20 MB can be saved.`,
      );
    const kind = image.mimeType.replace(/^image\//, "").toUpperCase();
    const blocked = await this.#approve(
      "write",
      { path: target, image: `${kind}, ${formatSize(bytes.byteLength)}` },
      api.conversationId,
      signal,
      "Codemode",
    );
    if (blocked) throw new Error(blocked);
    if (signal.aborted) throw new Error("The script ended before the image was saved.");
    await this.workspace.writeBinary(target, bytes);
    return target;
  }

  #shadowFallbackReason?: string;
  /** Observed Shadow Git snapshot runtime in ms, used to size the adaptive pre-tool wait. */
  #shadowSnapshotMs?: number;
  /** In-flight Shadow Git snapshot jobs for queue-aware pre-tool waiting. */
  #shadowJobs = new Set<{ startedAt?: number }>();
  /** Sovereign lifecycle hook engine, created lazily with the session's shell runner. */
  #hookEngineInstance: HookEngine | undefined;
  get #hookEngine(): HookEngine {
    this.#hookEngineInstance ??= this.#createHookEngine({});
    return this.#hookEngineInstance;
  }

  /** Load hooks.json (or bundled defaults) and fire OnSessionStart once per session. */
  async #loadHooks(): Promise<void> {
    const config = await loadHooksConfig(this.workspace);
    this.#hookEngineInstance = this.#createHookEngine(config);
    await this.#hookEngineInstance.fire("OnSessionStart");
  }

  #createHookEngine(config: HooksConfig): HookEngine {
    return new HookEngine(config, {
      runShell: this.#env.shell
        ? (command) => runHookCommand((script) => this.#shadowExec(script), command)
        : undefined,
      internal: async (action) => {
        if (action === "internal:shadow_git_init") void this.#maybeShadowSnapshot("write");
      },
      onHint: showToast,
    });
  }

  /** Sovereign prompt-prefix reader (frozen memory snapshot per session), created lazily. */
  #prefixReaderInstance: SovereignPrefixReader | undefined;
  get #prefixReader(): SovereignPrefixReader {
    this.#prefixReaderInstance ??= new SovereignPrefixReader(this.workspace);
    return this.#prefixReaderInstance;
  }

  /**
   * Sovereign Shadow Git: before a mutating tool call, snapshot the worktree into the hidden
   * `.pungoe-shadow-git` repo. Terminal folders only (shell); SAF folders fall back to the
   * upstream EditsDoc per-turn snapshots. The wait adapts to recent snapshot timing and queue
   * depth, but stays bounded so slow Git never stalls a turn.
   */
  async #maybeShadowSnapshot(toolName: string, signal?: AbortSignal): Promise<void> {
    const settings = sovereignSettings().value;
    if (!settings.shadowGitEnabled || signal?.aborted) return;
    const root = (this.#env.shell as { root?: string } | undefined)?.root;
    if (!root) {
      this.#logShadowFallback("Terminal workspace unavailable");
      return;
    }
    const label = `${toolName} @ ${new Date().toISOString()}`;
    const script = shadowSnapshotScript(root, label, settings.shadowGitRetention);
    const meta: { startedAt?: number } = {};
    this.#shadowJobs.add(meta);
    let started = false;
    let onStarted: (() => void) | undefined;
    const { id, done } = this.#background.enqueue("Shadow Git snapshot", async (jobSignal) => {
      started = true;
      meta.startedAt = Date.now();
      onStarted?.();
      const output = await this.#shadowExec(script, jobSignal);
      if (!output.trim()) throw new Error("Shadow snapshot failed");
      this.#shadowFallbackReason = undefined;
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let resolveWait: (() => void) | undefined;
    const wait = new Promise<void>((resolve) => {
      resolveWait = resolve;
    });
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolveWait?.();
    };
    const cancel = () => {
      this.#background.cancel(id);
      this.#shadowJobs.delete(meta);
      finish();
    };
    signal?.addEventListener("abort", cancel, { once: true });
    const enqueuedAt = Date.now();
    const schedule = (delay: number) => {
      clearTimeout(timer);
      timer = setTimeout(
        () => {
          if (finished) return;
          if (!started) {
            const queuedFor = Date.now() - enqueuedAt;
            if (queuedFor < SHADOW_QUEUE_WAIT_MS) {
              schedule(Math.min(250, SHADOW_QUEUE_WAIT_MS - queuedFor));
              return;
            }
            this.#background.cancel(id);
            this.#shadowJobs.delete(meta);
          }
          this.#logShadowFallback("snapshot exceeded the pre-tool wait");
          finish();
        },
        Math.max(0, delay),
      );
    };
    onStarted = () => {
      if (!finished) schedule(this.#shadowWaitBudget());
    };
    const settled = done.then((result) => {
      signal?.removeEventListener("abort", cancel);
      this.#shadowJobs.delete(meta);
      if (meta.startedAt !== undefined && !result.cancelled) {
        const elapsed = Math.max(0, Date.now() - meta.startedAt);
        this.#shadowSnapshotMs =
          this.#shadowSnapshotMs === undefined
            ? elapsed
            : Math.round(this.#shadowSnapshotMs * 0.6 + elapsed * 0.4);
      }
      if (result.status === "failed" && !result.cancelled)
        this.#logShadowFallback("snapshot failed");
    });
    settled.then(finish, finish);
    schedule(started ? this.#shadowWaitBudget() : SHADOW_QUEUE_WAIT_MS);
    try {
      await wait;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
    }
  }

  #shadowWaitBudget(): number {
    const observed = this.#shadowSnapshotMs;
    if (observed === undefined) return SHADOW_WAIT_MIN_MS;
    return Math.min(SHADOW_WAIT_MAX_MS, Math.max(SHADOW_WAIT_MIN_MS, Math.ceil(observed * 2)));
  }

  #logShadowFallback(reason: string): void {
    if (this.#shadowFallbackReason === reason) return;
    this.#shadowFallbackReason = reason;
    console.debug(`[shadow-git] edits-doc fallback: ${reason}`);
  }

  /** Snapshots and listings are best effort. Explicit restores must report failures. */
  async #shadowExec(command: string, signal?: AbortSignal, restoring = false): Promise<string> {
    const shell = this.#env.shell;
    if (!shell) return "";
    const chunks: string[] = [];
    const errors: string[] = [];
    const result = await shell.exec(
      command,
      {
        timeout: 60,
        onOutput: (text: string, _ctx: unknown, meta: { stream: string }) => {
          if (meta.stream === "stdout") chunks.push(text);
          else if (restoring && meta.stream === "stderr") errors.push(text);
        },
      },
      { abortSignal: signal } as Parameters<typeof shell.exec>[2],
    );
    if (!result.ok || result.value.exitCode !== 0) {
      if (restoring) throw new Error(errors.join("").trim() || "Shadow restore failed.");
      return "";
    }
    return chunks.join("");
  }

  /** Read a workspace text file for the sovereign UI (artifacts drawer). */
  async readWorkspaceText(path: string, allowMissing = false): Promise<string> {
    if (allowMissing) {
      const text = await this.#currentContent(path);
      if (text !== undefined) return text ?? "";
      throw new Error(`Could not read ${path}.`);
    }
    return this.workspace.readText(path);
  }

  async writeWorkspaceText(path: string, text: string): Promise<"buffer" | "disk"> {
    const target = await this.workspace.writeText(path, text);
    if (["MEMORY.md", "USER.md", "TASTE.md"].includes(path)) this.#prefixReader.invalidate();
    return target;
  }

  /**
   * Sovereign checkpoint timeline data: Shadow Git log (Terminal) or per-turn edit
   * summaries (SAF). Never throws; empty list means "no checkpoints yet".
   */
  async shadowCheckpoints(): Promise<{
    mode: "git" | "edits" | "none";
    checkpoints: import("../core/shadowGit").ShadowCheckpoint[];
  }> {
    const shell = this.#env.shell;
    if (shell) {
      const root = (shell as { root?: string }).root ?? "/";
      const out = await this.#shadowExec(shadowListScript(root)).catch(() => "");
      const parsed = parseShadowLog(out);
      if (parsed.length) return { mode: "git", checkpoints: parsed };
    }
    if (!this.#shadowFallbackReason) {
      this.#logShadowFallback(shell ? "no Git checkpoints" : "Terminal workspace unavailable");
    }
    await this.#refreshEdits().catch(() => undefined);
    const edits = Object.entries(this.#editSummary)
      .filter(([, summary]) => !summary.reverted)
      .map(([entryId, summary]) => ({
        id: `run-${entryId}`,
        label: `Turn edits (${summary.files.length} file${summary.files.length === 1 ? "" : "s"})`,
        timestamp: Date.now(),
        summary: summary.files
          .map((f) => `${f.path} +${f.added}/-${f.removed}`)
          .join(", ")
          .slice(0, 160),
      }));
    return edits.length ? { mode: "edits", checkpoints: edits } : { mode: "none", checkpoints: [] };
  }

  async inspectShadowCheckpoint(id: string): Promise<string> {
    const root = this.#env.shell?.root;
    if (!root) throw new Error("Terminal workspace unavailable.");
    return (await this.#shadowExec(shadowInspectScript(root, id))).trim();
  }

  /** Restore a checkpoint: git hard-reset (Terminal) or per-turn revert (SAF). */
  async restoreShadowCheckpoint(id: string): Promise<string> {
    const shell = this.#env.shell;
    if (shell && !id.startsWith("run-")) {
      const root = (shell as { root?: string }).root ?? "/";
      const out = await this.#shadowExec(
        shadowRestoreScript(root, id.toLowerCase()),
        undefined,
        true,
      );
      if (out.trim() === "restored") return `Workspace restored to checkpoint ${id}.`;
      throw new Error(`Shadow restore failed (${out.trim() || "no output"}).`);
    }
    const entryId = id.replace(/^run-/, "");
    const result = await this.revertRun(entryId, true);
    return `Reverted ${result.reverted.length} file(s) to before that turn.`;
  }

  /** GUI/controller entry point: prepare the bundled OpenCode CLI for this workspace. */
  async openCodeSetup(installNode = false): Promise<string> {
    const model = this.model;
    const endpoint = this.#settings().customEndpoints?.find((item) => item.id === model.providerId);
    let credential;
    try {
      credential = await this.#providers.credentialFor(model.providerId);
    } catch {
      credential = undefined;
    }
    return prepareOpenCode({
      workspace: this.workspace,
      hasShell: Boolean(this.#env.shell),
      shellExec: (command, signal, timeoutSec) => this.#openCodeShell(command, signal, timeoutSec),
      endpoint,
      modelId: model.modelId,
      apiKey: credential?.type === "api_key" ? credential.key : undefined,
      installNode,
    });
  }

  /**
   * Register OpenCode's free models as a real Acode provider (model picker).
   * Writes/runs a local OpenAI-compatible bridge that delegates to official OpenCode.
   */
  async openCodeBridgeSetup(cached = false): Promise<{ models: string[] }> {
    const shell = this.#env.shell;
    if (!shell) throw new Error("OpenCode Bridge requires a Terminal-backed folder.");
    const root = shell.root ?? this.workspace.info.rootUri;
    const state: BridgeState = openCodeBridges.get(root) ?? {};
    openCodeBridges.set(root, state);
    // Serialize startup through readiness. Each caller still gets its own cached/fresh probe.
    const pending = (state.pending ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => this.#setupBridge(shell, root, state, cached));
    state.pending = pending;
    let ready = false;
    try {
      const result = await pending;
      ready = true;
      this.#bridgeReadiness = undefined;
      return result;
    } catch (error) {
      // Keep the original error and append the structured preflight cause when it helps.
      const failed = await this.getBridgeReadiness(true).catch(() => undefined);
      const message = error instanceof Error ? error.message : String(error);
      if (failed && !failed.ok && !message.includes(failed.code)) {
        throw new Error(`${message} (${failed.code}${failed.detail ? `: ${failed.detail}` : ""})`);
      }
      throw error;
    } finally {
      if (state.pending === pending) {
        state.pending = undefined;
        if (!ready && !state.daemon && openCodeBridges.get(root) === state)
          openCodeBridges.delete(root);
      }
    }
  }

  async #noteBridgeEgressGeneration(egressGeneration?: number, reset = false): Promise<void> {
    if (
      typeof egressGeneration === "number" &&
      Number.isFinite(egressGeneration) &&
      (reset || egressGeneration > this.#lastBridgeEgressGen)
    )
      this.#lastBridgeEgressGen = egressGeneration;
    else if (!reset) return;
    this.#failoverState = clearBridgeFailoverState(this.#failoverState);
    await resetSharedRouteHealth({ allModelsForProvider: OPENCODE_BRIDGE_PROVIDER_ID });
  }

  /** Shared route identity: profile + provider + model + an opaque credential reference. */
  async #routeRefFor(current: RoleModelRef): Promise<RouteRef> {
    const profileId = sovereignSettings().value.profileId;
    let credentialRef: string | undefined;
    try {
      const credential = await this.#providers.credentialFor(current.providerId);
      const secret = credential?.type === "api_key" ? credential.key : undefined;
      credentialRef = secret ? hashCredentialRef(secret) : credential?.type;
    } catch {
      credentialRef = undefined;
    }
    return { profileId, providerId: current.providerId, modelId: current.modelId, credentialRef };
  }

  /** Shared bridge preflight used by auto-recovery, the setup action, and Device Doctor. */
  async getBridgeReadiness(refresh = false): Promise<BridgeReadiness> {
    if (!refresh && this.#bridgeReadiness) return this.#bridgeReadiness;
    const shell = this.#env.shell;
    const readiness = await preflightBridge({
      hasShell: Boolean(shell),
      probeHealth: () => this.getOpenCodeBridgeHealth(),
      runShell: shell
        ? (command, timeoutSec = 10) => openCodeShell(shell, command, undefined, timeoutSec)
        : undefined,
    });
    this.#bridgeReadiness = readiness;
    return readiness;
  }

  async getOpenCodeBridgeHealth(): Promise<OpenCodeBridgeHealth> {
    const health = await probeOpenCodeBridgeHealth(this.#env.shell, this.workspace.info.rootUri);
    await this.#noteBridgeEgressGeneration(health.egressGeneration);
    return health;
  }

  /** Whether this workspace can run the bundled OpenCode CLI bridge in its Terminal shell. */
  hasTerminalShell(): boolean {
    return Boolean(this.#env.shell);
  }

  async resetOpenCodeBridgeHealth(options?: { restart?: boolean }): Promise<boolean> {
    const shell = this.#env.shell;
    if (!shell) return false;
    const root = shell.root ?? this.workspace.info.rootUri;
    try {
      if (!openCodeBridges.get(root)?.token) await this.openCodeBridgeSetup(true);
      const token = openCodeBridges.get(root)?.token;
      if (!token) return false;
      const response = await fetch(OPENCODE_BRIDGE_RESET_URL, {
        method: "POST",
        redirect: "error",
        headers: {
          "content-type": "application/json",
          "x-pungoe-bridge-token": token,
        },
        body: JSON.stringify({ restart: Boolean(options?.restart) }),
      });
      if (!response.ok) return false;
      const payload = (await response.json()) as {
        ok?: boolean;
        egressGeneration?: number;
        restarted?: boolean;
      } | null;
      if (payload?.ok !== true || (options?.restart && payload.restarted !== true)) return false;
      await this.#noteBridgeEgressGeneration(payload.egressGeneration, true);
      this.#bridgeReadiness = undefined;
      return true;
    } catch {
      return false;
    }
  }

  checkDeviceDoctor(): Promise<string> {
    const shell = this.#env.shell;
    return checkDeviceAdb(
      shell ? (command, timeout) => openCodeShell(shell, command, undefined, timeout) : undefined,
    );
  }

  async #setupBridge(shell: TerminalShell, root: string, state: BridgeState, cached: boolean) {
    const checkActive = () => {
      if (openCodeBridges.get(root) !== state) throw new Error("OpenCode bridge disposed.");
    };
    checkActive();
    state.exitCode = undefined;
    const healthy = async () => {
      if (!state.token) return false;
      const health = parseOpenCodeBridgeResponse(
        await bridgeProbe(shell, OPENCODE_BRIDGE_HEALTH_URL, 2, state.token),
      );
      return health?.ok === true && health.version === OPENCODE_BRIDGE_VERSION;
    };
    let prepared = false;
    const start = async () => {
      checkActive();
      if (!prepared) {
        const bridge = await loadOpenCodeBridge();
        await this.workspace.writeText(OPENCODE_BRIDGE_REL, bridge);
        if (!shell.startDaemon)
          await this.workspace.writeText(OPENCODE_BRIDGE_START_REL, OPENCODE_BRIDGE_START);
        const installed = await this.#openCodeShell(
          'for bin in "$OPENCODE_BIN" opencode "$HOME/.opencode/bin/opencode" /usr/local/bin/opencode /usr/bin/opencode; do ' +
            'file=$(command -v "$bin" 2>/dev/null) && [ -f "$file" ] && [ -x "$file" ] && { echo OPENCODE_OK; break; }; done',
          undefined,
          20,
        );
        if (!installed.includes("OPENCODE_OK")) {
          throw new Error(
            "The OpenCode CLI is missing. Install it from your Acode Terminal before using Bridge.",
          );
        }
        prepared = true;
      }
      checkActive();
      const old = state.daemon;
      state.daemon = undefined;
      if (old) await (await old).stop();
      else await this.#openCodeShell(`node ${OPENCODE_BRIDGE_REL} --stop`, undefined, 10);
      checkActive();
      state.token ??=
        globalThis.crypto?.randomUUID?.() ??
        Array.from(globalThis.crypto.getRandomValues(new Uint8Array(24)), (byte) =>
          byte.toString(16).padStart(2, "0"),
        ).join("");
      if (shell.startDaemon) {
        await launchBridgeDaemon(shell, root, state, state.token);
        return;
      }
      const launcher = `node ${OPENCODE_BRIDGE_START_REL}`;
      await openCodeShell(
        shell,
        `if command -v setsid >/dev/null 2>&1; then setsid ${launcher}; else nohup ${launcher}; fi ` +
          `</dev/null >> ${OPENCODE_BRIDGE_LOG_REL} 2>&1`,
        undefined,
        15,
        { OPENCODE_BRIDGE_TOKEN: state.token },
      );
    };
    let ready = await healthy();
    if (!ready) await start();
    const modelsUrl = `${OPENCODE_BRIDGE_BASE_URL}/models${cached ? "?cached=1" : ""}`;
    let lastProbe = "";
    for (let attempt = 0; attempt < 30; attempt++) {
      checkActive();
      if (attempt > 2 && state.exitCode !== undefined) break;
      lastProbe = await bridgeProbe(shell, modelsUrl, 10);
      checkActive();
      const models = parseOpenCodeBridgeModels(lastProbe);
      if (models.length && state.exitCode === undefined) {
        ready ||= await healthy();
        checkActive();
        if (ready && state.exitCode === undefined) return { models };
      }
      if (attempt === 2 && !(ready ||= await healthy())) await start();
      if (attempt < 29) await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    checkActive();
    const detail = await bridgeLogDetail(shell, lastProbe);
    const exit = state.exitCode === undefined ? "" : ` (exit ${state.exitCode})`;
    throw new Error(
      `OpenCode Bridge returned no free models${exit}. Check ${OPENCODE_BRIDGE_LOG_REL}${detail}`,
    );
  }

  /** GUI/controller entry point: run one OpenCode task and return its parsed output. */
  async openCodeRun(options: OpenCodeTaskOptions): Promise<OpenCodeRunResult> {
    return runOpenCodeCli({
      ...options,
      workspace: this.workspace,
      hasShell: Boolean(this.#env.shell),
      shellExec: (command, signal, timeoutSec) => this.#openCodeShell(command, signal, timeoutSec),
    });
  }

  #openCodeShell(command: string, signal?: AbortSignal, timeoutSec?: number): Promise<string> {
    return openCodeShell(this.#env.shell, command, signal, timeoutSec);
  }

  /**
   * Sovereign Alpine relay exec: runs a command in the Terminal shell and returns stdout.
   * Returns "" when the workspace has no shell (SAF/FTP/SFTP) or the relay is disabled.
   */
  async #relayExec(command: string, signal?: AbortSignal): Promise<string> {
    if (!sovereignSettings().value.webRelay) return "";
    const shell = this.#env.shell;
    if (!shell) return "";
    const chunks: string[] = [];
    const result = await shell.exec(
      command,
      {
        timeout: 30,
        onOutput: (text: string, _ctx: unknown, meta: { stream: string }) => {
          if (meta.stream === "stdout") chunks.push(text);
        },
      },
      // The env's own context type is Pi's; reuse the session's background context via env method shape.
      { abortSignal: signal } as Parameters<typeof shell.exec>[2],
    );
    if (!result.ok) return "";
    return chunks.join("");
  }

  /** Each request starts a task-list turn and may carry a reminder the model sees only once. */
  #beforeRequest(messages: readonly Message[]): { messages: readonly Message[] } | undefined {
    try {
      const tasks = this.#tasks.list();
      if (this.#cadence.currentTurn > 0) markStaleInProgress(this.#cadence, tasks);
      onTurnStart(this.#cadence);
      noteResolvedBoundary(this.#cadence, tasks);
      if (shouldAutoClear(this.#cadence, tasks)) this.#tasks.clearAll();
      if (!drainReminder(this.#cadence)) return undefined;
      const reminder = buildTaskReminder(this.#tasks.list());
      if (!reminder) return undefined;
      const last = messages[messages.length - 1];
      if (last?.role === "user" && messagePlainText(last).includes("<system-reminder>"))
        return undefined;
      return {
        messages: [...messages, { role: "user", content: reminder, timestamp: Date.now() }],
      };
    } catch (error) {
      console.warn("AI task reminder could not be injected", error);
      return undefined;
    }
  }

  #skillTool(): ToolRegistration {
    return defineTool({
      name: "load_skill",
      description:
        "Load an already-discovered project or global skill, or one of its relative reference files. Do not search the workspace for SKILL.md first; global skills are outside the workspace sandbox.",
      parameters: obj({
        name: str({ description: "Skill name from available_skills" }),
        path: opt(
          str({
            description:
              "Optional file path relative to the skill folder, such as references/api.md",
          }),
        ),
      }),
      executionMode: "parallel",
      replay: "safe",
      execute: async (args) => {
        const skill = this.#enabledSkills.find(
          (item) => item.name.toLowerCase() === args.name.toLowerCase(),
        );
        if (!skill) throw new Error(`Unknown skill: ${args.name}`);
        const relativePath = normalizeSkillPath(args.path);
        const text = relativePath
          ? await readSkillRelativeFile(this.workspace, skill.filePath, relativePath)
          : skill.content;
        return {
          output: [
            {
              type: "text",
              text: `<skill name="${skill.name}" location="${skill.filePath}"${relativePath ? ` file="${relativePath}"` : ""}>\n${text}\n</skill>`,
            },
          ],
          details: { name: skill.name, path: relativePath || skill.filePath },
        };
      },
    });
  }

  #publish(): void {
    const view = this.#view?.value;
    const live = view?.docs["pi.live"] as unknown as LiveState | undefined;
    const inbox = view?.docs["pi.inbox"] as unknown as InboxState | undefined;
    const usage = view?.docs["pi.usage"] as unknown as UsageState | undefined;
    const entries = view?.entries ?? [];
    const messages = transcriptFromEntries(entries, this.#stopped).map((message) => {
      if (
        message.role === "assistant" &&
        message.provider === OPENCODE_ZEN_PROVIDER_ID &&
        message.stopReason === "error"
      ) {
        const guidance = zenRateLimitGuidance(message.errorMessage);
        if (guidance) return { ...message, errorMessage: guidance };
      }
      return message;
    });
    const runError =
      this.model.providerId === OPENCODE_ZEN_PROVIDER_ID
        ? (zenRateLimitGuidance(this.#runError) ?? this.#runError)
        : this.#runError;
    const error = runError ?? lastTurnError(messages);
    this.#refreshContextTokens();
    // Interrupted work stays in pi.live, but nothing runs until the user resumes it.
    const paused = Boolean(this.#recovery);
    const running = Boolean(live?.run) && !paused;
    if (this.#wasRunning && !running)
      void this.#refreshAfterRun().then(
        () => this.#publish(),
        () => undefined,
      );
    this.#wasRunning = running;
    const compacting = Boolean(live?.compactions?.length);
    const streaming = live?.generation?.message as AssistantMessage | undefined;
    const retry = live?.generation?.retry;
    const settings = this.#settings();
    const contextPlan =
      this.#contextWindow === undefined
        ? undefined
        : computeContextPlan(this.#contextWindow, settings.compactionReserveTokens);
    this.#snapshot = {
      messages,
      streamingMessage: running ? streaming : undefined,
      activities: paused ? [] : this.#activities(live, messages, streaming),
      queued: (inbox?.items ?? []).flatMap((item) =>
        item.mode === "write" ? [] : [queuedPrompt(item.content, item.mode)],
      ),
      isRunning: running || (!paused && Boolean(live?.compactions?.some((item) => item.blocking))),
      compacting,
      usage: this.#chatUsage ?? totalUsage(usage),
      contextTokens: this.#contextTokens,
      contextPlan,
      contextOverBudget: contextPlan && this.#contextTokens > contextPlan.safeInputTokens,
      backgroundJob: this.#backgroundJob,
      tasks: this.#tasks.list(),
      edits: this.#editSummary,
      recovery: this.#recovery,
      retry:
        retry && live?.generation
          ? {
              attempt: live.generation.attempt,
              maxAttempts: settings.retryMaxRetries + 1,
              errorMessage: retry.error,
            }
          : undefined,
      chatAutoCompaction: this.#meta.autoCompaction,
      hasEarlier: view?.hasEarlier ?? false,
      failure:
        running || paused
          ? undefined
          : failureNotice(live?.runFailure, error, {
              providerId: this.model.providerId,
              modelId: this.model.modelId,
              bridgeReason:
                this.#bridgeReadiness && !this.#bridgeReadiness.ok
                  ? `${this.#bridgeReadiness.code}${this.#bridgeReadiness.detail ? `: ${this.#bridgeReadiness.detail}` : ""}`
                  : undefined,
              hasSideEffects:
                this.#sideEffectsThisTurn || transcriptTurnHasSideEffects(this.#snapshot.messages),
            }),
      error,
    };
    this.changes.emit(this.snapshot);
  }

  #activities(
    live: LiveState | undefined,
    messages: TranscriptMessage[],
    streaming: AssistantMessage | undefined,
  ): ToolActivity[] {
    const slots = live?.tools ?? [];
    this.#followChildren(slots);
    if (!slots.length) {
      this.#toolStarts.clear();
      return [];
    }
    // A batch of parallel calls is followed by one result message per call, so the assistant
    // message holding their args can sit many messages back; walk back until every slot is found.
    const pending = new Set(slots.map((slot) => slot.callId));
    const calls = new Map<string, Record<string, unknown>>();
    const recent = streaming ? [...messages, streaming] : messages;
    for (let index = recent.length - 1; index >= 0 && pending.size; index -= 1) {
      const message = recent[index]!;
      if (message.role !== "assistant") continue;
      for (const part of message.content) {
        if (part.type !== "toolCall" || !pending.has(part.id)) continue;
        calls.set(part.id, part.arguments as Record<string, unknown>);
        pending.delete(part.id);
      }
    }
    this.#showParkedQuestions(slots, calls);
    return slots.map((slot) => {
      const startedAt = this.#toolStarts.get(slot.callId) ?? Date.now();
      this.#toolStarts.set(slot.callId, startedAt);
      const child =
        slot.name === SUBAGENT_TOOL_NAME && isSubagentDetails(slot.details)
          ? this.#children.get(slot.details.conversationId)
          : undefined;
      const summary = child ? childProgress(child.value) : slot.output?.slice(-300);
      const failed = slot.diagnostics?.some((item) => item.severity === "error");
      return {
        id: slot.callId,
        name: slot.name,
        args: sanitizeArgs(calls.get(slot.callId)),
        status: slot.status === "done" ? (failed ? "error" : "done") : "running",
        summary,
        error: failed
          ? slot.diagnostics?.find((item) => item.severity === "error")?.message
          : undefined,
        details: slot.name === CODEMODE_TOOL_NAME ? slot.details : undefined,
        startedAt,
      };
    });
  }

  /** A question still parked from before the chat was reopened goes back on screen. */
  #showParkedQuestions(
    slots: NonNullable<LiveState["tools"]>,
    calls: Map<string, Record<string, unknown>>,
  ): void {
    if (this.questionGate.pending) return;
    for (const slot of slots) {
      if (slot.name !== ASK_TOOL_NAME || slot.status !== "sleeping" || !slot.taskId) continue;
      const validation = validateQuestionnaire(parseQuestions(calls.get(slot.callId)?.questions));
      if (validation.ok && this.questionGate.show(slot.taskId, validation.questions)) return;
    }
  }

  /** Watch running subagents' conversations so their progress shows under the call. */
  #followChildren(slots: NonNullable<LiveState["tools"]>): void {
    const running = new Set<number>();
    for (const slot of slots) {
      if (slot.name !== SUBAGENT_TOOL_NAME || slot.status === "done") continue;
      if (!isSubagentDetails(slot.details)) continue;
      const id = slot.details.conversationId;
      running.add(id);
      if (this.#children.has(id)) continue;
      // Reserve the slot while the watch opens; it starts with the child, so its window holds every step.
      this.#children.set(id, undefined);
      void (async () => {
        const conversation = await this.#harness?.conversation(id as ConversationId, context);
        if (!conversation) return;
        const feed = await ConversationFeed.open(conversation, context, {
          history: "none",
          onChange: () => this.#publish(),
        });
        if (!this.#children.has(id) || this.#children.get(id)) return feed.dispose();
        this.#children.set(id, feed);
        this.#publish();
      })().catch(() => this.#children.delete(id));
    }
    for (const [id, child] of this.#children) {
      if (running.has(id)) continue;
      child?.dispose();
      this.#children.delete(id);
    }
  }

  /** What a finished run changed: stopped prompts, file snapshots, and chat usage. */
  async #refreshAfterRun(): Promise<void> {
    await Promise.all([this.#refreshStopped(), this.#refreshEdits(), this.#refreshUsage()]);
  }

  async #refreshEdits(): Promise<void> {
    const harness = this.#harness;
    const conversation = this.#conversation;
    if (!harness || !conversation) return;
    const doc = await harness.snapshot(EditsDoc, conversation.id, context);
    this.#edits = JSON.parse(JSON.stringify(doc?.runs ?? {})) as Record<string, RunEdits>;
    this.#editSummary = summarizeEdits(this.#edits);
  }

  async #refreshUsage(): Promise<void> {
    const usage = await this.#harness?.usage(context);
    if (usage) this.#chatUsage = totalUsage(usage);
  }

  /** A file's current content: `null` when it does not exist, `undefined` when unreadable. */
  async #currentContent(path: string): Promise<string | null | undefined> {
    const text = await this.#env.readTextFile(path, context);
    if (text.ok) return text.value;
    const exists = await this.#env.exists(path, context);
    return exists.ok && !exists.value ? null : undefined;
  }

  /** Read Pi's submission records for prompts that ended aborted (Stop or Discard). */
  async #refreshStopped(): Promise<void> {
    if (this.#storage) this.#stopped = await stoppedPrompts(this.#storage, context);
  }

  async #loadTasks(): Promise<void> {
    const harness = this.#harness;
    const conversation = this.#conversation;
    if (!harness || !conversation) return;
    try {
      const stored = await harness.snapshot(TasksDoc, conversation.id, context);
      this.#tasks.restore(parseTaskStore(stored?.store ?? undefined));
    } catch (error) {
      console.warn("AI task list could not be restored", error);
    }
  }

  #saveTasks(): void {
    const harness = this.#harness;
    const conversation = this.#conversation;
    if (!harness || !conversation) return;
    const store = JSON.parse(JSON.stringify(this.#tasks.snapshot())) as JsonValue;
    this.#persistTasks = this.#persistTasks
      .catch(() => undefined)
      .then(() =>
        conversation.commit(async (tx) => {
          (await tx.doc(TasksDoc, conversation.id)).store = store;
        }, context),
      )
      .catch((error) => console.warn("AI task list could not be persisted", error));
  }

  async #saveMeta(patch: Partial<ChatMeta>, activity = true): Promise<void> {
    this.#meta = { ...this.#meta, ...patch, ...(activity ? { updatedAt: Date.now() } : {}) };
    await this.#store.save(this.#meta);
  }

  #assertIdle(action: string): void {
    if (this.#snapshot.isRunning || this.#snapshot.compacting)
      throw new Error(`Wait for the current run to finish before ${action}.`);
  }

  #requireHarness(): Harness {
    if (!this.#harness) throw new Error("Agent session has not been initialized.");
    return this.#harness;
  }

  #requireConversation(): Conversation {
    if (!this.#conversation) throw new Error("Agent session has not been initialized.");
    return this.#conversation;
  }
}

/** Harness policy read live from the settings store. */
function harnessSettings(settings: () => AgentSettings): HarnessSettings {
  return {
    get stream() {
      const value = settings();
      return {
        transport: value.transport,
        timeoutMs: value.providerTimeoutMs,
        maxRetries: value.providerMaxRetries,
        maxRetryDelayMs: value.providerMaxRetryDelayMs,
      };
    },
    get retry() {
      const value = settings();
      return {
        enabled: value.retryEnabled,
        maxRetries: value.retryMaxRetries,
        baseDelayMs: value.retryBaseDelayMs,
      };
    },
    get compaction() {
      const value = settings();
      return {
        enabled: value.autoCompaction,
        reserveTokens: value.compactionReserveTokens,
        keepRecentTokens: value.compactionKeepRecentTokens,
      };
    },
    // Fewer storage commits while streaming; a crash loses at most this much output.
    progress: { partialIntervalMs: 150, outputIntervalMs: 250 },
    get steeringMode() {
      return settings().steeringMode;
    },
    get followUpMode() {
      return settings().followUpMode;
    },
  };
}

/** Shell exec for the OpenCode CLI: longer timeout than the web relay and captures stderr. */
async function openCodeShell(
  shell: TerminalShell | undefined,
  command: string,
  signal?: AbortSignal,
  timeoutSec = 300,
  env?: NonNullable<Parameters<TerminalShell["exec"]>[1]>["env"],
): Promise<string> {
  if (!shell) return "";
  const chunks: string[] = [];
  const result = await shell.exec(
    command,
    {
      timeout: timeoutSec,
      env,
      onOutput: (text: string, _ctx: unknown) => {
        chunks.push(text);
      },
    },
    { abortSignal: signal } as Parameters<typeof shell.exec>[2],
  );
  return chunks.join("") || (result.ok ? "" : "opencode shell command failed");
}

async function bridgeProbe(
  shell: TerminalShell | undefined,
  url: string,
  timeout: number,
  token?: string,
) {
  if (!shell) {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeout * 1000);
    try {
      const response = await nativeFetch(url, {
        signal: abort.signal,
        redirect: "error",
        headers: token ? { "x-pungoe-bridge-token": token } : undefined,
      });
      return response.ok ? await response.text() : `HTTP ${response.status}`;
    } finally {
      clearTimeout(timer);
    }
  }
  const fetchScript = [
    "const token = process.env.OPENCODE_BRIDGE_TOKEN;",
    "const abort = new AbortController();",
    "const timer = setTimeout(() => abort.abort(), Number(process.argv[2]) * 1000);",
    'fetch(process.argv[1], { redirect: "error", headers: token ? { "x-pungoe-bridge-token": token } : {}, signal: abort.signal })',
    '.then((res) => { if (!res.ok) throw new Error("HTTP " + res.status); return res.text(); })',
    ".then((body) => console.log(body))",
    ".catch((error) => { console.error(error.cause?.code ?? error.message); process.exitCode = 1; })",
    ".finally(() => clearTimeout(timer));",
  ].join("");
  const target = shellQuote(url);
  const fetch = `node -e ${shellQuote(fetchScript)} ${target} ${timeout}`;
  return openCodeShell(
    shell,
    token
      ? fetch
      : `if body=$(wget -q -T ${timeout} -O- ${target} 2>/dev/null) && [ -n "$body" ]; then ` +
          `printf '%s\\n' "$body"; else ${fetch}; fi`,
    undefined,
    timeout * 2 + 5,
    token ? { OPENCODE_BRIDGE_TOKEN: token } : undefined,
  );
}

export async function probeOpenCodeBridgeHealth(
  shell?: TerminalShell,
  workspaceRoot?: string,
): Promise<OpenCodeBridgeHealth> {
  let version: string | undefined;
  let cooldownCount: number | undefined;
  let nextResetMs: number | undefined;
  let healthyCount: number | undefined;
  let slowCount: number | undefined;
  let egressGeneration: number | undefined;
  let egressHash: string | null | undefined;
  let lastWorkingModel: string | null | undefined;
  let errorCounts: Record<string, number> | undefined;
  let rankedModels: OpenCodeBridgeHealth["rankedModels"];
  let lastError: OpenCodeBridgeHealth["lastError"] | undefined;

  const finite = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) ? value : undefined;
  const readTelemetry = (
    data: NonNullable<ReturnType<typeof parseOpenCodeBridgeResponse>>,
  ): void => {
    if (healthyCount === undefined) healthyCount = finite(data.healthyCount);
    if (slowCount === undefined) slowCount = finite(data.slowCount);
    if (egressGeneration === undefined) egressGeneration = finite(data.egressGeneration);
    if (
      egressHash === undefined &&
      (typeof data.egressHash === "string" || data.egressHash === null)
    )
      egressHash = data.egressHash;
    if (
      lastWorkingModel === undefined &&
      (typeof data.lastWorkingModel === "string" || data.lastWorkingModel === null)
    )
      lastWorkingModel = data.lastWorkingModel;
    if (errorCounts === undefined && data.errorCounts && typeof data.errorCounts === "object") {
      const clean: Record<string, number> = {};
      for (const [key, value] of Object.entries(data.errorCounts)) {
        const count = finite(value);
        if (count !== undefined) clean[key] = count;
      }
      errorCounts = clean;
    }
    if (rankedModels === undefined && Array.isArray(data.rankedModels)) {
      rankedModels = data.rankedModels;
    }
    if (lastError === undefined && Object.prototype.hasOwnProperty.call(data, "lastError")) {
      lastError = data.lastError ?? null;
    }
  };
  const optionalTelemetry = (): Partial<OpenCodeBridgeHealth> => ({
    ...(healthyCount === undefined ? {} : { healthyCount }),
    ...(slowCount === undefined ? {} : { slowCount }),
    ...(egressGeneration === undefined ? {} : { egressGeneration }),
    ...(egressHash === undefined ? {} : { egressHash }),
    ...(lastWorkingModel === undefined ? {} : { lastWorkingModel }),
    ...(errorCounts === undefined ? {} : { errorCounts }),
    ...(rankedModels === undefined ? {} : { rankedModels }),
    ...(lastError === undefined ? {} : { lastError }),
  });

  try {
    const root = shell?.root ?? workspaceRoot;
    const token = root ? openCodeBridges.get(root)?.token : undefined;
    const raw = await bridgeProbe(shell, OPENCODE_BRIDGE_HEALTH_URL, 2, token);
    if (/^HTTP 403\b/m.test(raw.trim()))
      return {
        ok: false,
        authFailed: true,
        models: [],
        error: "OpenCode Bridge rejected the bridge token (403).",
      };
    const health = parseOpenCodeBridgeResponse(raw);
    if (health?.ok === true) {
      version = typeof health.version === "string" ? health.version : undefined;
      cooldownCount = finite(health.cooldownCount);
      nextResetMs = finite(health.nextResetMs);
      readTelemetry(health);
      const models = parseOpenCodeBridgeModels(
        await bridgeProbe(shell, `${OPENCODE_BRIDGE_BASE_URL}/models?cached=1`, 2),
      );
      try {
        const diagnostics = parseOpenCodeBridgeResponse(
          await bridgeProbe(shell, OPENCODE_BRIDGE_DIAGNOSTICS_URL, 2),
        );
        if (diagnostics?.ok === true) readTelemetry(diagnostics);
      } catch {
        // Diagnostics are additive; health still works without them.
      }
      return {
        ok: true,
        version,
        models,
        ...(cooldownCount === undefined ? {} : { cooldownCount }),
        ...(nextResetMs === undefined ? {} : { nextResetMs }),
        ...optionalTelemetry(),
      };
    }
  } catch {
    if (version)
      return {
        ok: true,
        version,
        models: [],
        error: "Cached models are unavailable.",
        ...(cooldownCount === undefined ? {} : { cooldownCount }),
        ...(nextResetMs === undefined ? {} : { nextResetMs }),
        ...optionalTelemetry(),
      };
  }
  return {
    ok: false,
    models: [],
    error: "OpenCode Bridge did not respond on port 8781.",
    ...optionalTelemetry(),
  };
}

async function bridgeLogDetail(shell: TerminalShell, fallback = ""): Promise<string> {
  const log = await openCodeShell(
    shell,
    `tail -n 1 ${OPENCODE_BRIDGE_LOG_REL} 2>/dev/null`,
    undefined,
    5,
  );
  const detail = (log.trim() || fallback.trim()).split(/\r?\n/).pop()?.slice(0, 500);
  return detail ? ` (${detail})` : "";
}

// Publish the launch before Executor can emit exit or plugin unload can request stop.
// The callback retains only the shell, never the chat that started the bridge.
async function launchBridgeDaemon(
  shell: TerminalShell,
  root: string,
  state: BridgeState,
  token: string,
) {
  state.exitCode = undefined;
  const onExit = (code: number) => {
    if (openCodeBridges.get(root) !== state || state.daemon !== daemon) return;
    state.daemon = undefined;
    state.exitCode = code;
    if (state.pending) return;
    openCodeBridges.delete(root);
    void bridgeLogDetail(shell)
      .then((detail) => showToast(`OpenCode Bridge stopped (exit ${code})${detail}`))
      .catch(() => undefined);
  };
  const daemon = Promise.resolve().then(() =>
    shell.startDaemon!(`exec node ${OPENCODE_BRIDGE_REL} >> ${OPENCODE_BRIDGE_LOG_REL} 2>&1`, {
      env: { OPENCODE_CLIENT: "desktop", OPENCODE_BRIDGE_TOKEN: token },
      onExit,
    }),
  );
  state.daemon = daemon;
  try {
    await daemon;
  } catch (error) {
    state.daemon = undefined;
    throw error;
  }
}

function totalUsage(usage: UsageState | undefined): { tokens: number; cost: number } {
  let tokens = 0;
  let cost = 0;
  for (const bucket of [usage?.models ?? {}, usage?.tools ?? {}]) {
    for (const item of Object.values(bucket)) {
      tokens += item.totalTokens ?? 0;
      cost += item.cost?.total ?? 0;
    }
  }
  return { tokens, cost };
}

/** A provider failure the user should see: the newest answer after the newest prompt failed. */
function lastTurnError(messages: TranscriptMessage[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role === "user") return undefined;
    if (message.role !== "assistant") continue;
    return message.stopReason === "error"
      ? message.errorMessage?.trim() || "The model request failed."
      : undefined;
  }
  return undefined;
}

type InboxContent =
  | string
  | Array<{ type: string; text?: string; data?: string; mimeType?: string }>;

function restorePrompt(content: unknown): RestoredPrompt {
  const message = { role: "user", content } as const;
  return { text: messagePlainText(message), images: messageImages(message) };
}

function queuedPrompt(content: unknown, mode: QueuedPrompt["mode"]): QueuedPrompt {
  const message = { role: "user", content: content as InboxContent } as const;
  const images = messageImages(message).length;
  return { text: messagePlainText(message), mode, images: images || undefined };
}

function sanitizeArgs(args: unknown): Record<string, unknown> {
  if (!args || typeof args !== "object") return {};
  const value = { ...(args as Record<string, unknown>) };
  if ("content" in value) value.content = `[${String(value.content).length} characters]`;
  if ("new_string" in value) value.new_string = `[${String(value.new_string).length} characters]`;
  if ("old_string" in value) value.old_string = `[${String(value.old_string).length} characters]`;
  if (Array.isArray(value.edits))
    value.edits = value.edits.map((edit) => {
      const pair = editPairs({ edits: [edit] })[0];
      return pair
        ? {
            oldText: `[${pair.oldText.length} characters]`,
            newText: `[${pair.newText.length} characters]`,
          }
        : {};
    });
  if (Array.isArray(value.todos)) value.todos = value.todos.map(summarizeTodoArg);
  if (Array.isArray(value.questions)) value.questions = value.questions.map(summarizeQuestionArg);
  return value;
}

function summarizeTodoArg(item: unknown): Record<string, unknown> {
  if (!item || typeof item !== "object") return {};
  const todo = item as Record<string, unknown>;
  return {
    id: todo.id,
    status: todo.status,
    content: typeof todo.content === "string" ? todo.content.slice(0, 80) : todo.content,
  };
}

function summarizeQuestionArg(item: unknown): Record<string, unknown> {
  if (!item || typeof item !== "object") return {};
  const question = item as Record<string, unknown>;
  const options = Array.isArray(question.options)
    ? question.options.map((option) => {
        if (!option || typeof option !== "object") return {};
        const entry = option as Record<string, unknown>;
        return {
          label: typeof entry.label === "string" ? entry.label.slice(0, 60) : entry.label,
          description:
            typeof entry.description === "string" ? entry.description.slice(0, 80) : undefined,
        };
      })
    : undefined;
  return {
    header: question.header,
    question:
      typeof question.question === "string" ? question.question.slice(0, 80) : question.question,
    multiSelect: question.multiSelect,
    options,
  };
}

function normalizeSkillPath(value: string | undefined): string {
  const path = value?.trim().replace(/\\/g, "/").replace(/^\.\//, "") ?? "";
  if (!path) return "";
  if (path.startsWith("/") || /(^|\/)\.\.(\/|$)/.test(path) || /^[a-z][a-z\d+.-]*:/i.test(path)) {
    throw new Error("Skill reference paths must stay inside the skill folder.");
  }
  return path.replace(/\/+/g, "/");
}

async function readSkillRelativeFile(
  workspace: PungoeWorkspace,
  skillFilePath: string,
  relativePath: string,
): Promise<string> {
  const slash = skillFilePath.lastIndexOf("/");
  const base = slash >= 0 ? skillFilePath.slice(0, slash) : "";
  if (skillFilePath.startsWith("/") || /^[a-z][a-z\d+.-]*:/i.test(skillFilePath)) {
    return acode.fsOperation(acode.joinUrl(base, relativePath)).readFile("utf-8");
  }
  return workspace.readText([base, relativePath].filter(Boolean).join("/"));
}

function summarizeEdits(runs: Record<string, RunEdits>): Record<string, RunEditSummary> {
  return Object.fromEntries(
    Object.entries(runs).flatMap(([entryId, run]) => {
      const files = Object.entries(run.files).map(([path, file]): RunEditFile => {
        const counts = file.skipped
          ? { added: 0, removed: 0 }
          : lineCounts(file.before, file.after);
        return {
          path,
          ...counts,
          created: file.before === null && !file.skipped,
          skipped: Boolean(file.skipped),
        };
      });
      if (!files.length) return [];
      const added = files.reduce((total, file) => total + file.added, 0);
      const removed = files.reduce((total, file) => total + file.removed, 0);
      return [[entryId, { files, added, removed, reverted: Boolean(run.revertedAt) }]];
    }),
  );
}

/** Added and removed lines between two versions of a file; `null` is an absent file. */
function lineCounts(
  before: string | null,
  after: string | null,
): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const part of diffLines(before ?? "", after ?? "")) {
    if (part.added) added += part.count ?? 0;
    else if (part.removed) removed += part.count ?? 0;
  }
  return { added, removed };
}

/** One line on what a running subagent is doing, from its live conversation view. */
function childProgress(view: FeedValue | undefined): string | undefined {
  if (!view) return undefined;
  const live = view.docs["pi.live"] as unknown as LiveState | undefined;
  const steps = view.entries.filter((entry) => entry.kind === "pi.tool-result").length;
  const running = live?.tools?.find((slot) => slot.status !== "done");
  let doing = live?.generation ? "Thinking" : "Starting";
  if (running) {
    const args = toolCallArgs(view, running.callId);
    const target = ["path", "pattern", "query", "command", "url"]
      .map((key) => args?.[key])
      .find((value): value is string => typeof value === "string");
    doing = target ? `${running.name} ${target.slice(0, 80)}` : running.name;
  }
  return steps ? `${doing} · ${steps} step${steps === 1 ? "" : "s"} done` : doing;
}

function toolCallArgs(view: FeedValue, callId: string): Record<string, unknown> | undefined {
  for (let index = view.entries.length - 1; index >= 0; index -= 1) {
    for (const message of view.entries[index]?.model ?? []) {
      if (message.role !== "assistant") continue;
      for (const part of message.content)
        if (part.type === "toolCall" && part.id === callId)
          return part.arguments as Record<string, unknown>;
    }
  }
  return undefined;
}

const MAX_SAVED_IMAGE_BYTES = 20 * 1024 * 1024;

function base64Bytes(data: string): Uint8Array {
  const binary = atob(data.replace(/\s+/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}
