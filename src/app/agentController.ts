import type { AuthEvent, AuthPrompt, ImageContent, Model, Provider } from "@earendil-works/pi-ai";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import type { ToolExposure } from "../tools/toolSearch";
import { sponsorIdentityCleared, sponsorPreferencesChanged } from "../suggestions/preferences";
import { SponsorBudget } from "../suggestions/session";
import { Signal } from "../core/events";
import { BUILT_IN_SLASH_COMMANDS } from "../core/slashCommands";
import { ExtensionRegistry, type ContextContribution } from "../core/extensionRegistry";
import { DEFAULT_SETTINGS, normalizeProviderId, SettingsStore } from "../core/settings";
import type { PermissionMode } from "../core/schema";
import type {
  AgentFeature,
  AgentSettings,
  ChatSummary,
  ModelSelection,
  MutationDecision,
  ProviderId,
  PublicAgentState,
  RestoredPrompt,
  SessionTreeItem,
  WorkspaceInfo,
} from "../core/types";
import type { QuestionAnswer } from "../ask/types";
import type { Task, TaskStatus } from "../tasks/types";
import { openEditorUri } from "../platform/deviceImage";
import { collectPromptImages } from "../platform/promptImages";
import { MutationGate } from "../permissions/mutationGate";
import { closeAuthTab, openAuthTab } from "../platform/authTab";
import { PortableCredentialStore } from "../platform/credentials";
import { nativeFetch } from "../platform/nativeHttp";
import { SIGN_IN_SUSPENDED } from "../providers/portableOAuth";
import { createModelCatalogStore } from "../platform/modelCatalogStore";
import { ChatStore, createChatId, type ChatMeta } from "../session/chatStore";
import { fromPiSessionJsonl } from "../session/history";
import { ProviderRegistry } from "../providers/providerRegistry";
import {
  AgentSession,
  disposeOpenCodeBridges,
  probeOpenCodeBridgeHealth,
  type RevertResult,
} from "../session/agentSession";
import { pickGlobalSkillsFolder } from "../session/workspaceResources";
import {
  finalizeCustomEndpoint,
  normalizeOpenAIBaseUrl,
  probeOpenAIModels,
  upsertCustomEndpoint,
  type CustomEndpoint,
  type CustomEndpointDraft,
} from "../providers/customEndpoints";
import {
  isCatalogStale,
  mergeDiscoveredModels,
  readLastCatalogSync,
  readProviderCatalogSync,
  writeLastCatalogSync,
  writeProviderCatalogSync,
} from "../core/catalogSync";
import {
  mergeKeyPools,
  parseKeyPools,
  sovereignSettings,
  type SovereignSettings,
} from "../core/sovereignSettings";
import { getAutoRecoveryLog } from "../core/autoRecovery";
import type { RouteHealthEntry } from "../core/routeHealth";
import { resetSharedRouteHealth, routeHealthEntries } from "../core/routeHealthRuntime";
import { fallbackChain, nextInChain } from "../core/omniModelRouter";
import type { OpenCodeRunResult, OpenCodeTaskOptions } from "../opencode/runtime";
import type { BridgeReadiness } from "../opencode/bridgePreflight";
import {
  OPENCODE_BRIDGE_BASE_URL,
  OPENCODE_BRIDGE_NAME,
  OPENCODE_BRIDGE_PROVIDER_ID,
  type OpenCodeBridgeHealth,
} from "../opencode/bridgeSource";
import {
  OPENCODE_ZEN_BASE_URL,
  OPENCODE_ZEN_DEFAULT_FREE_MODELS,
  OPENCODE_ZEN_NAME,
  OPENCODE_ZEN_PROVIDER_ID,
  OPENCODE_ZEN_PUBLIC_KEY,
  fetchZenFreeModels,
  isZenFreeModel,
  probeZenHealth,
  zenEndpoint,
  zenRateLimitGuidance,
} from "../opencode/zen";
import { sanitizeModelId } from "../providers/customModels";
import { clampThinkingLevel } from "../providers/thinkingLevels";
import {
  PROVISION_FILE,
  applyProviderProvisioning,
  parseProvisionState,
  redactProvisionError,
} from "../core/providerProvisioning";
import { LEGACY_SEED_DIRS, SOVEREIGN_SEED_DIR } from "../bundled/runtimeAssets";
import { PungoeWorkspace } from "../workspace/pungoeWorkspace";
import { searchWorkspaceFiles, type MentionFile } from "../workspace/fileMentions";
import { getAvailableWorkspaces, subscribeToSidebarFolders } from "../workspace/sidebarFolders";
import { subscribeToSourceFiles } from "../workspace/sourceFile";

export class AgentController {
  readonly changes = new Signal<PublicAgentState>();
  readonly sponsorBudget = new SponsorBudget();
  readonly settings = new SettingsStore();
  readonly credentials: PortableCredentialStore;
  readonly keyPoolsReady?: Promise<void>;
  readonly providers: ProviderRegistry;
  readonly extensions = new ExtensionRegistry();
  #sessionStore = new ChatStore();
  #sessions = new Map<string, AgentSession>();
  #sessionListeners = new Map<string, () => void>();
  #activeId?: string;
  #uiUnsubscribers: Array<() => void> = [];
  #hostUnsubscribers: Array<() => void> = [];
  #workspaceSelection: Promise<void> = Promise.resolve();
  #chatSelection: Promise<void> = Promise.resolve();
  #authAbort?: AbortController;
  #openCodeAbort?: AbortController;
  #authTabAbort?: AbortController;
  #startup?: Promise<void>;
  #keyPoolWrites = Promise.resolve();
  #disposed = false;
  #authPrompt?: { resolve(value: string): void; reject(error: Error): void };
  #state: PublicAgentState;

  constructor(ctx: Acode.PluginContext | null) {
    this.credentials = new PortableCredentialStore(ctx, () =>
      this.settings.value.customEndpoints.map((endpoint) => endpoint.id),
    );
    this.providers = new ProviderRegistry(
      this.credentials,
      () => this.settings.value.customModels,
      createModelCatalogStore(ctx),
      () => this.settings.value.customEndpoints,
    );
    this.#state = {
      status: "booting",
      messages: [],
      activities: [],
      queued: [],
      compacting: false,
      models: [],
      settings: this.settings.value,
      usage: { tokens: 0, cost: 0 },
      contextTokens: 0,
      chats: [],
      commands: BUILT_IN_SLASH_COMMANDS,
      tasks: [],
      edits: {},
    };
    this.settings.subscribe(() => {
      this.providers.syncCustomEndpoints();
      this.#activeSession()?.applySettings();
      this.#emit();
    });
    this.#hostUnsubscribers = [
      sponsorPreferencesChanged.subscribe((value) => this.sponsorBudget.consentChanged(value)),
      sponsorIdentityCleared.subscribe(() => this.sponsorBudget.clearCards()),
      subscribeToSidebarFolders(() => {
        void this.#syncWorkspaces().catch((error) => {
          console.warn("AI workspace list could not be refreshed", error);
        });
      }),
      subscribeToSourceFiles(),
    ];
    if (ctx) this.keyPoolsReady = this.#initializeKeyPools();
  }

  get state(): PublicAgentState {
    return {
      ...this.#state,
      messages: [...this.#state.messages],
      activities: [...this.#state.activities],
      queued: [...this.#state.queued],
      models: [...this.#state.models],
      commands: [...this.#state.commands],
      tasks: [...this.#state.tasks],
      settings: { ...this.#state.settings },
    };
  }

  get workspaces(): WorkspaceInfo[] {
    return getAvailableWorkspaces();
  }

  async searchFiles(query: string): Promise<MentionFile[]> {
    const workspace = this.#activeSession()?.workspace;
    if (!workspace) return [];
    try {
      return await searchWorkspaceFiles(workspace, query);
    } catch (error) {
      console.warn("AI file mention search failed", error);
      return [];
    }
  }

  async openWorkspaceFile(path: string): Promise<void> {
    const workspace = this.#activeSession()?.workspace;
    if (!workspace) throw new Error("Open a project folder first.");
    const { uri } = workspace.sandbox.resolve(path);
    await openEditorUri(uri);
  }

  async initialize(): Promise<void> {
    let started!: () => void;
    this.#startup = new Promise((resolve) => {
      started = resolve;
    });
    try {
      await this.#initialize();
    } finally {
      started();
    }
  }

  async #initialize(): Promise<void> {
    await this.keyPoolsReady;
    const pending = await this.credentials.pendingSignIn("openrouter");
    if (pending && pending.expiresAt > Date.now()) {
      await new Promise<void>((resolve) => {
        // Give the recovered listener a head start without holding up the workspace indefinitely.
        const timer = setTimeout(finish, 1_000);
        function finish() {
          clearTimeout(timer);
          unsubscribe();
          resolve();
        }
        const unsubscribe = this.changes.subscribe((state) => {
          const flow = state.authFlow;
          // Ready once the callback listener is live, or once the flow has moved past waiting.
          if (!flow || flow.verificationUri || flow.status !== "waiting") finish();
        });
        void this.loginSubscription("openrouter", true)
          // loginSubscription already exposes failures in the provider sign-in UI.
          .catch(() => undefined)
          .finally(finish);
      });
    } else if (pending) await this.credentials.clearPendingSignIn("openrouter", pending.state);
    await this.#sessionStore.hydrate();
    try {
      await this.providers.restoreCatalogs();
    } catch (error) {
      console.warn("Cached Pi model catalogs could not be restored", error);
    }
    await this.#removeLegacyZenEndpoint();
    await this.#applyProviderProvisioning();
    const availableModels = await this.providers.refreshModelAvailability(
      this.settings.value.providerId,
    );
    if (
      availableModels.length &&
      !availableModels.some((model) => model.id === this.settings.value.modelId)
    ) {
      const model = preferredModel(this.settings.value.providerId, availableModels);
      this.settings.update({
        modelId: model.id,
        thinkingLevel: clampThinkingLevel(model, this.settings.value.thinkingLevel),
      });
    }
    const workspaces = this.workspaces;
    const selected =
      workspaces.find((workspace) => workspace.id === this.settings.value.activeWorkspaceId) ??
      workspaces[0];
    if (selected) await this.selectWorkspace(selected.id);
    else {
      this.#state = {
        ...this.#state,
        status: "ready",
        models: this.providers.getModels(this.settings.value.providerId),
        chats: this.#summaries(),
      };
      this.#emit();
    }
    const { providerId, modelId } = this.#model();
    void this.#refreshProviderModel(providerId, modelId);
    if (providerId === OPENCODE_BRIDGE_PROVIDER_ID) {
      void this.#activeSession()
        ?.openCodeBridgeSetup(true)
        .catch(() => undefined);
    }
    // Sovereign: pull newly published models from the active providers right after boot,
    // in the background so startup is never blocked by a slow catalog endpoint.
    void this.syncModelCatalogs().catch((error) =>
      console.warn("Sovereign catalog auto-sync failed", error),
    );
  }

  #initializeKeyPools(): Promise<void> {
    const settings = sovereignSettings();
    const warn = () => console.warn("Sovereign key pools could not be synced with host secrets");
    const save = async (pools: SovereignSettings["keyPools"]) => {
      if (await this.credentials.saveKeyPools(pools)) settings.clearLegacyLocalStorageKeyPools();
    };
    let updated = false;
    const restore = async () => {
      const raw = await this.credentials.readKeyPools();
      if (updated) return;
      const legacy = settings.legacyLocalStorageKeyPools();
      if (!raw && !legacy) return;
      const stored = raw ? parseKeyPools(JSON.parse(raw)) : {};
      const pools = legacy ? mergeKeyPools(stored, legacy) : stored;
      settings.hydrateKeyPools(pools);
      if (legacy || raw !== JSON.stringify(pools)) await save(pools);
    };
    const ready = restore().catch(warn);
    this.#keyPoolWrites = ready;
    this.#hostUnsubscribers.push(
      settings.onKeyPoolsChange((pools) => {
        updated = true;
        this.#keyPoolWrites = this.#keyPoolWrites.then(() => save(pools)).catch(warn);
      }),
    );
    return ready;
  }

  /**
   * Operator provisioning: apply `provision.json` dropped into the plugin data directory by
   * the device owner. One-shot, idempotent, and never logs or echoes API keys.
   */
  async #applyProviderProvisioning(): Promise<void> {
    const root = (globalThis as { DATA_STORAGE?: string }).DATA_STORAGE;
    if (!root || typeof acode === "undefined" || typeof acode.fsOperation !== "function") return;
    const join = (a: string, b: string): string => {
      try {
        const joined = acode.joinUrl(a, b);
        if (typeof joined === "string" && joined) return joined;
      } catch {
        // Fall back to plain path joining below.
      }
      return `${a.replace(/\/+$/, "")}/${b.replace(/^\/+/, "")}`;
    };
    let dir = join(root, SOVEREIGN_SEED_DIR);
    const status: {
      at: string;
      uri: string;
      stage: string;
      exists?: boolean;
      applied?: string[];
      failed?: Array<{ id: string; error: string }>;
      pending?: number;
      error?: string;
    } = { at: new Date().toISOString(), uri: join(dir, PROVISION_FILE), stage: "start" };
    const writeFile = async (name: string, text: string, original?: string): Promise<void> => {
      const target = join(dir, name);
      const fs = acode.fsOperation(target);
      const parent = acode.fsOperation(dir);
      if (original === undefined && !(await fs.exists())) {
        await parent.createFile(name, text);
      } else {
        try {
          await fs.writeFile(text);
        } catch (error) {
          // An ADB-owned file may be read-only. Keep a verified copy for rollback and
          // never unlink a provision file replaced by the operator since we read it.
          const backup = await fs.readFile("utf-8");
          if (original !== undefined && backup !== original) throw error;
          await fs.delete();
          try {
            await parent.createFile(name, text);
          } catch (createError) {
            if (!(await fs.exists())) await parent.createFile(name, backup);
            throw createError;
          }
        }
      }
      if ((await acode.fsOperation(target).readFile("utf-8")) !== text)
        throw new Error(`Could not verify ${name} after writing.`);
    };
    try {
      let original: string | undefined;
      for (const seedDir of [SOVEREIGN_SEED_DIR, ...LEGACY_SEED_DIRS]) {
        dir = join(root, seedDir);
        status.uri = join(dir, PROVISION_FILE);
        const fs = acode.fsOperation(status.uri);
        status.exists = await fs.exists();
        if (!status.exists) continue;
        const text = await fs.readFile("utf-8");
        if (seedDir !== SOVEREIGN_SEED_DIR && !parseProvisionState(text).providers.length) continue;
        original = text;
        break;
      }
      if (original === undefined) return;
      const summary = await applyProviderProvisioning({
        read: async () => original,
        write: async (text) => {
          if (!this.settings.persisted) throw new Error("Provider settings were not persisted.");
          await writeFile(PROVISION_FILE, text, original);
        },
        endpoints: () => this.settings.value.customEndpoints,
        saveEndpoint: (draft, apiKey) => this.saveCustomEndpoint(draft, apiKey),
        selectModel: (modelId) => this.selectModel(modelId),
      });
      status.stage = "done";
      status.applied = summary.applied;
      status.failed = summary.failed;
      status.pending = summary.pending;
      if (summary.applied.length) {
        console.warn(`Provider provisioning applied: ${summary.applied.join(", ")}`);
      }
      if (summary.failed.length) {
        console.warn(
          `Provider provisioning pending: ${summary.failed.map((entry) => entry.id).join(", ")}`,
        );
      }
    } catch (error) {
      const message = redactProvisionError(error instanceof Error ? error.message : String(error));
      status.stage = "error";
      status.error = message;
      console.warn("Provider provisioning skipped:", message);
    } finally {
      const worthRecording =
        Boolean(status.error) ||
        status.stage === "error" ||
        Boolean(status.applied?.length) ||
        Boolean(status.failed?.length);
      if (worthRecording) {
        try {
          await writeFile("provision.status.json", `${JSON.stringify(status, null, 2)}\n`);
        } catch {
          // Diagnostics are best-effort only.
        }
      }
    }
  }

  async send(
    text: string,
    mode: "steer" | "followUp" = "steer",
    images?: ImageContent[],
  ): Promise<void> {
    const prompt = text.trim();
    const session = this.#activeSession();
    if (!session) throw new Error("Open a project folder before starting the agent.");
    const attached = await collectPromptImages(
      prompt,
      images ?? [],
      session.workspace,
      this.settings.value.imageAutoResize,
    );
    if (this.settings.value.blockImages && attached.length)
      throw new Error("Images are blocked in Pi settings.");
    if (!prompt && !attached.length) return;
    let { providerId } = session.model;
    const currentAuthed = await this.providers.models.checkAuth(providerId).catch(() => false);
    const wantsBridge =
      providerId === OPENCODE_ZEN_PROVIDER_ID ||
      (providerId === DEFAULT_SETTINGS.providerId && !currentAuthed);
    if (
      wantsBridge &&
      sovereignSettings().value.autoSwitchZenToBridge &&
      session.hasTerminalShell()
    ) {
      // Only a real Zen selection has a direct route if Bridge startup fails.
      try {
        const switched = await this.switchZenToBridge(session.model.modelId);
        if (!switched) throw new Error("OpenCode Bridge switch did not complete.");
        providerId = OPENCODE_BRIDGE_PROVIDER_ID;
      } catch (error) {
        if (providerId !== OPENCODE_ZEN_PROVIDER_ID) throw error;
        console.warn("Sovereign bridge-first switch failed; trying Zen direct", error);
      }
    } else if (providerId === OPENCODE_BRIDGE_PROVIDER_ID) {
      await session.openCodeBridgeSetup(true).catch((error) => {
        console.warn("Sovereign OpenCode bridge auto-start failed", error);
      });
    }
    if (!(await this.providers.models.checkAuth(providerId)))
      throw new Error(`Add a ${providerId} credential before sending a message.`);
    try {
      await session.prompt(prompt, mode, attached);
    } catch (error) {
      const guidance = providerId === OPENCODE_ZEN_PROVIDER_ID && zenRateLimitGuidance(error);
      this.#state.error = guidance || (error instanceof Error ? error.message : String(error));
      this.#state.status = "error";
      this.#emit();
      throw guidance ? new Error(guidance) : error;
    }
  }

  async addGlobalSkillRoot(): Promise<
    { skills: string[]; prompts: string[]; roots: string[] } | undefined
  > {
    const picked = await pickGlobalSkillsFolder();
    if (!picked) return undefined;
    const roots = [...new Set([...this.settings.value.globalSkillRoots, picked.uri])];
    this.settings.update({ globalSkillRoots: roots });
    return this.#activeSession()?.reloadResources();
  }

  async removeGlobalSkillRoot(uri: string): Promise<void> {
    this.settings.update({
      globalSkillRoots: this.settings.value.globalSkillRoots.filter((root) => root !== uri),
    });
    await this.#activeSession()?.reloadResources();
  }

  async executeSlashCommand(name: string, args: string): Promise<SlashCommandExecution> {
    const session = this.#activeSession();
    if (!session) throw new Error("Open a project folder before running a command.");
    const command = session.snapshot.commands.find(
      (item) => item.name.toLowerCase() === name.toLowerCase(),
    );
    if (!command) throw new Error(`Unknown command: /${name}`);
    if (command.source !== "action") {
      await this.#requireProviderAuth();
      await session.invokeResource(command.name, args);
      return {};
    }
    switch (command.name) {
      case "model":
      case "scoped-models":
        return { action: "models" };
      case "settings":
        return { action: "pi-settings" };
      case "login":
      case "logout":
        return { action: "settings" };
      case "resume":
        return { action: "sessions" };
      case "new":
        await this.newConversation();
        return {};
      case "compact":
        await session.compact(args);
        return {};
      case "name":
        await session.rename(args);
        this.#emit();
        return {};
      case "tasks": {
        const action = args.trim().toLowerCase();
        if (action === "clear") {
          const removed = session.clearAllTasks();
          return {
            message: removed
              ? `Cleared ${removed} task${removed === 1 ? "" : "s"}.`
              : "The task list is already empty.",
          };
        }
        if (action === "clear-completed" || action === "clear completed") {
          const removed = session.clearCompletedTasks();
          return {
            message: removed
              ? `Cleared ${removed} finished task${removed === 1 ? "" : "s"}.`
              : "No finished tasks to clear.",
          };
        }
        return { action: "tasks" };
      }
      case "session": {
        const info = session.sessionInfo();
        return {
          panel: {
            title: "Session details",
            description: info.title,
            rows: [
              { label: "Session ID", value: info.id },
              { label: "Tokens", value: formatTokens(info.tokens) },
              { label: "Cost", value: info.cost > 0 ? `$${info.cost.toFixed(4)}` : "—" },
              { label: "Provider", value: session.model.providerId },
              { label: "Model", value: this.#state.model?.name ?? session.model.modelId },
            ],
          },
        };
      }
      case "tree":
        return { action: "tree" };
      case "fork":
        return { action: "fork" };
      case "clone":
        await this.forkConversation();
        return {};
      case "copy": {
        const copyText = session.latestAssistantText();
        if (!copyText) throw new Error("There is no assistant response to copy yet.");
        return { copyText, message: "Response copied." };
      }
      case "reload": {
        const loaded = await session.reloadResources();
        return { panel: resourcePanel(loaded) };
      }
      case "export": {
        const body = await session.exportJsonl();
        return {
          panel: {
            title: "Export session",
            description: "Pi session JSONL, readable by Pi CLI and /import",
            body,
            copyText: body,
          },
        };
      }
      case "import":
        await this.importConversation();
        return {};
      case "hotkeys":
        return { panel: hotkeysPanel() };
      default:
        throw new Error(`Command /${command.name} is not available in Acode.`);
    }
  }

  async getTreeItems(): Promise<SessionTreeItem[]> {
    return this.#activeSession()?.treeItems() ?? [];
  }

  async contextAt(targetId: string): Promise<{ messages: number; tokens: number } | undefined> {
    return this.#activeSession()?.contextAt(targetId);
  }

  async promptAt(targetId: string): Promise<RestoredPrompt | undefined> {
    return this.#activeSession()?.promptAt(targetId);
  }

  async navigateTree(targetId: string): Promise<string | undefined> {
    return this.#activeSession()?.navigateTree(targetId);
  }

  /** Copy the active branch, or the history before a user message, into a new chat. */
  async forkConversation(targetId?: string): Promise<string | undefined> {
    const session = this.#activeSession();
    const workspace = this.#state.workspace;
    if (!session || !workspace) throw new Error("Open a session before forking it.");
    const { entries, restoredText } = await session.historyUntil(targetId);
    if (!entries.length && !targetId) throw new Error("There is no conversation to clone yet.");
    const tasks = session.taskSnapshot();
    await this.#openChat(createChatId(), workspace, {
      title: `${session.title} (${targetId ? "fork" : "clone"})`,
    });
    const created = this.#activeSession();
    await created?.importHistory(entries);
    created?.restoreTasks(tasks);
    return restoredText;
  }

  /** Import a Pi CLI session (JSONL) as a new chat. */
  async importConversation(): Promise<void> {
    const workspace = this.#state.workspace;
    if (!workspace) throw new Error("Open a project folder before importing a session.");
    const browser = acode.require("fileBrowser") as FileBrowser | undefined;
    if (typeof browser !== "function") throw new Error("Acode's file picker is unavailable.");
    let picked: SelectedFile;
    try {
      picked = await browser("file", "Choose a Pi session (.jsonl)", true);
    } catch (error) {
      if (/cancel|abort/i.test(error instanceof Error ? error.message : String(error))) return;
      throw error;
    }
    const entries = fromPiSessionJsonl(await acode.fsOperation(picked.url).readFile("utf-8"));
    await this.#openChat(createChatId(), workspace, {
      title: picked.name.replace(/\.(?:jsonl?|txt)$/i, "") || "Imported session",
    });
    await this.#activeSession()?.importHistory(entries);
  }

  /** Put back the files one turn changed; see `AgentSession.revertRun`. */
  async revertRun(entryId: string, force = false): Promise<RevertResult> {
    const session = this.#activeSession();
    if (!session) throw new Error("Open a session before reverting changes.");
    return session.revertRun(entryId, force);
  }

  /** Sovereign UI: read a workspace text file (artifacts drawer). */
  async readWorkspaceText(path: string, allowMissing = false): Promise<string> {
    const session = this.#activeSession();
    if (!session) throw new Error("Open a session first.");
    return session.readWorkspaceText(path, allowMissing);
  }

  async writeWorkspaceText(path: string, text: string): Promise<"buffer" | "disk"> {
    const session = this.#activeSession();
    if (!session) throw new Error("Open a project folder before saving.");
    return session.writeWorkspaceText(path, text);
  }

  skillCards() {
    return this.#activeSession()?.skillCards() ?? [];
  }

  setSkillEnabled(name: string, enabled: boolean): void {
    this.#activeSession()?.setSkillEnabled(name, enabled);
  }

  async checkDeviceDoctor(): Promise<string> {
    return (
      this.#activeSession()?.checkDeviceDoctor() ?? "Open a Terminal-backed folder to check ADB."
    );
  }

  /** Sovereign UI: checkpoint timeline data (Shadow Git or SAF edits). */
  async shadowCheckpoints(): Promise<Awaited<ReturnType<AgentSession["shadowCheckpoints"]>>> {
    const session = this.#activeSession();
    if (!session) return { mode: "none", checkpoints: [] };
    return session.shadowCheckpoints();
  }

  async inspectShadowCheckpoint(id: string): Promise<string> {
    const session = this.#activeSession();
    if (!session) throw new Error("Open a session first.");
    return session.inspectShadowCheckpoint(id);
  }

  async #ensureZenCredential(): Promise<void> {
    await this.credentials.modify(OPENCODE_ZEN_PROVIDER_ID, async (current) => {
      const endpoint = this.providers.customEndpoint(OPENCODE_ZEN_PROVIDER_ID);
      if (endpoint && endpoint.baseUrl !== OPENCODE_ZEN_BASE_URL)
        throw new Error("The opencode-zen provider ID is already used by another endpoint.");
      return current ? undefined : { type: "api_key", key: OPENCODE_ZEN_PUBLIC_KEY };
    });
  }

  /** Drop the legacy auto-created Zen free endpoint once the bridge is the active route. */
  async #removeLegacyZenEndpoint(): Promise<void> {
    if (!this.providers.customEndpoint(OPENCODE_ZEN_PROVIDER_ID)) return;
    try {
      const credential = await this.credentials.read(OPENCODE_ZEN_PROVIDER_ID);
      if (
        credential &&
        (credential.type !== "api_key" || credential.key !== OPENCODE_ZEN_PUBLIC_KEY)
      )
        return;
    } catch {
      return; // An unreadable secret store cannot establish that Zen is public.
    }
    const settings = this.settings.value;
    const zen = settings.customEndpoints.find((item) => item.id === OPENCODE_ZEN_PROVIDER_ID);
    if (
      settings.providerId !== OPENCODE_BRIDGE_PROVIDER_ID ||
      settings.keepZenEndpoint ||
      settings.customModels[OPENCODE_ZEN_PROVIDER_ID]?.length ||
      this.#sessionStore
        .list()
        .some((chat) => chat.model?.providerId === OPENCODE_ZEN_PROVIDER_ID) ||
      !zen ||
      zen.baseUrl !== OPENCODE_ZEN_BASE_URL ||
      zen.name !== OPENCODE_ZEN_NAME ||
      zen.fetchModels !== false ||
      zen.vision ||
      !zen.reasoning ||
      !zen.localCompat ||
      zen.modelLimits ||
      !zen.models.every(isZenFreeModel) ||
      sovereignSettings().value.keyPools[OPENCODE_ZEN_PROVIDER_ID]?.length
    )
      return;
    const defaults = zenEndpoint(zen.models, zen.headers?.["x-opencode-session"] ?? "");
    if (Object.entries(zen.headers ?? {}).some(([key, value]) => defaults.headers?.[key] !== value))
      return;
    this.settings.update({
      customEndpoints: settings.customEndpoints.filter(
        (item) => item.id !== OPENCODE_ZEN_PROVIDER_ID,
      ),
    });
    this.providers.syncCustomEndpoints();
    this.#refreshModels();
  }

  async installOpenCodeZen(): Promise<{
    providerId: string;
    endpointName: string;
    models: string[];
    refreshed: boolean;
  }> {
    const providerId = OPENCODE_ZEN_PROVIDER_ID;
    const models = await fetchZenFreeModels(nativeFetch);
    await this.#ensureZenCredential();
    const existing = this.providers.customEndpoint(providerId);
    if (existing && existing.baseUrl !== OPENCODE_ZEN_BASE_URL)
      throw new Error("The opencode-zen provider ID is already used by another endpoint.");
    const session = existing?.headers?.["x-opencode-session"];
    const endpoint = zenEndpoint(
      models,
      session && /^[!-~]{1,500}$/.test(session) ? session : undefined,
    );
    const settings = this.settings.value;
    this.settings.update({
      customEndpoints: upsertCustomEndpoint(settings.customEndpoints, endpoint),
    });
    const model = this.providers.resolveModel(providerId, models[0]!);
    const selection = {
      providerId,
      modelId: model.id,
      thinkingLevel: clampThinkingLevel(model, this.#model().thinkingLevel),
    };
    await this.#activeSession()?.applyModel(selection);
    this.#state.model = model;
    this.settings.update(selection);
    this.#refreshModels();
    return {
      providerId,
      endpointName: endpoint.name,
      models: endpoint.models,
      refreshed: models !== OPENCODE_ZEN_DEFAULT_FREE_MODELS,
    };
  }

  /** Add OpenCode free models to Acode's model picker through the local bridge. */
  async installOpenCodeBridge(): Promise<{
    providerId: string;
    endpointName: string;
    models: string[];
  }> {
    const session = this.#activeSession();
    if (!session) throw new Error("Open a project folder before adding OpenCode.");
    const { providerId, endpointName, models } = await this.#installOpenCodeBridge(session);
    return { providerId, endpointName, models };
  }

  async switchZenToBridge(modelId?: string): Promise<string> {
    const session = this.#activeSession();
    if (!session) throw new Error("Open a project folder before switching to OpenCode Bridge.");
    const result = await this.#installOpenCodeBridge(session, {
      modelId: modelId ?? session.model.modelId,
    });
    return result.modelId;
  }

  async #installOpenCodeBridge(
    session: AgentSession,
    switchFromZen?: { modelId: string; canSwitch?: () => boolean },
  ) {
    const existing = this.providers.customEndpoint(OPENCODE_BRIDGE_PROVIDER_ID);
    if (existing && existing.baseUrl !== OPENCODE_BRIDGE_BASE_URL)
      throw new Error("The opencode-pungoe provider ID is already used by another endpoint.");
    const setup = await session.openCodeBridgeSetup(Boolean(switchFromZen));
    if (this.#disposed || switchFromZen?.canSwitch?.() === false)
      throw new Error("OpenCode Bridge switch was interrupted.");
    const modelId = switchFromZen?.modelId.replace(/^opencode\//, "") ?? "deepseek-v4.1-flash-free";
    const preferred =
      setup.models.find((id) => id.replace(/^opencode\//, "") === modelId) ?? setup.models[0];
    if (!preferred) throw new Error("No free OpenCode Bridge models are available.");
    const models = [preferred, ...setup.models.filter((id) => id !== preferred)];
    const endpoint: CustomEndpoint = {
      id: OPENCODE_BRIDGE_PROVIDER_ID,
      name: OPENCODE_BRIDGE_NAME,
      baseUrl: OPENCODE_BRIDGE_BASE_URL,
      models,
      fetchModels: true,
      vision: false,
      reasoning: true,
      localCompat: true,
    };
    this.settings.update({
      customEndpoints: upsertCustomEndpoint(this.settings.value.customEndpoints, endpoint),
    });
    this.providers.syncCustomEndpoints();
    const model = this.providers.resolveModel(endpoint.id, preferred);
    const selection = {
      providerId: endpoint.id,
      modelId: model.id,
      thinkingLevel: clampThinkingLevel(model, session.model.thinkingLevel),
    };
    const wasZen = session.model.providerId === OPENCODE_ZEN_PROVIDER_ID;
    await session.applyModel(selection);
    if (this.#activeSession() === session && !this.#disposed) {
      this.#state.model = model;
      this.settings.update(wasZen ? { ...selection, keepZenEndpoint: true } : selection);
      if (!wasZen) await this.#removeLegacyZenEndpoint();
      this.#refreshModels();
    }
    return {
      providerId: endpoint.id,
      endpointName: endpoint.name,
      models,
      modelId: model.id,
    };
  }

  getZenHealth() {
    return probeZenHealth(nativeFetch);
  }

  getOpenCodeBridgeHealth(): Promise<OpenCodeBridgeHealth> {
    return this.#activeSession()?.getOpenCodeBridgeHealth() ?? probeOpenCodeBridgeHealth();
  }

  /** Same structured preflight used by auto-recovery, the setup action, and Device Doctor. */
  async getBridgeReadiness(refresh = false): Promise<BridgeReadiness> {
    const session = this.#activeSession();
    if (session) return session.getBridgeReadiness(refresh);
    return {
      ok: false,
      code: "no_shell",
      detail: "Open a Terminal-backed folder to check the OpenCode Bridge.",
      checkedAt: Date.now(),
    };
  }

  /** Shared route health across sessions and subagents, newest first. */
  async getRouteHealth(): Promise<RouteHealthEntry[]> {
    return routeHealthEntries();
  }

  /** Route health plus free/paid from provider/model metadata (never from the model name). */
  async getRouteHealthView(): Promise<Array<RouteHealthEntry & { free?: boolean }>> {
    const entries = await routeHealthEntries();
    return entries.map((entry) => {
      let free: boolean | undefined;
      try {
        const model = this.providers.resolveModel(entry.providerId, entry.modelId);
        const cost = (model as { cost?: { input?: number; output?: number } }).cost;
        if (cost) free = (cost.input ?? 0) <= 0 && (cost.output ?? 0) <= 0;
      } catch {
        free = undefined;
      }
      if (
        entry.providerId === OPENCODE_ZEN_PROVIDER_ID ||
        entry.providerId === OPENCODE_BRIDGE_PROVIDER_ID
      ) {
        free = true;
      }
      return { ...entry, free };
    });
  }

  /** Explicit user action: clear quarantine for every route. */
  async resetRouteHealth(): Promise<RouteHealthEntry[]> {
    await resetSharedRouteHealth();
    return routeHealthEntries();
  }

  async resetOpenCodeBridgeHealth(options?: { restart?: boolean }): Promise<boolean> {
    return this.#activeSession()?.resetOpenCodeBridgeHealth(options) ?? false;
  }

  getAutoRecoveryLog() {
    return this.#activeSession()?.getAutoRecoveryLog() ?? getAutoRecoveryLog();
  }

  async repairOpenCodeBridge(): Promise<OpenCodeBridgeHealth> {
    const session = this.#activeSession();
    if (!session) throw new Error("Open a Terminal-backed folder to repair OpenCode Bridge.");
    await session.openCodeBridgeSetup(true);
    return session.getOpenCodeBridgeHealth();
  }

  async failoverOpenCode(): Promise<string> {
    const current = this.#model();
    const customEndpoints = this.settings.value.customEndpoints ?? [];
    const chain = fallbackChain({ current, customEndpoints });
    const next = nextInChain(
      chain.filter((ref, index) => index === 0 || ref.providerId !== current.providerId),
      current,
    );
    if (next) {
      const model = this.providers.resolveModel(next.providerId, next.modelId);
      if (next.providerId === OPENCODE_BRIDGE_PROVIDER_ID) await this.repairOpenCodeBridge();
      const selection = {
        ...next,
        modelId: model.id,
        thinkingLevel: clampThinkingLevel(model, current.thinkingLevel),
      };
      await this.#activeSession()?.applyModel(selection);
      this.#state.model = model;
      this.settings.update(selection);
      this.#refreshModels();
      return model.name ?? model.id;
    }
    if (current.providerId === OPENCODE_BRIDGE_PROVIDER_ID)
      throw new Error("Set a provider fallback in Sovereign settings to switch from Local Bridge.");
    return (await this.installOpenCodeBridge()).endpointName;
  }

  /** Prepare the bundled OpenCode CLI for the active workspace (GUI button). */
  async openCodeSetup(installNode = false): Promise<string> {
    const session = this.#activeSession();
    if (!session) throw new Error("Open a project folder before preparing OpenCode.");
    return session.openCodeSetup(installNode);
  }

  /** Run one OpenCode task from the GUI; aborts any previous GUI run. */
  async openCodeRun(options: OpenCodeTaskOptions): Promise<OpenCodeRunResult> {
    const session = this.#activeSession();
    if (!session) throw new Error("Open a project folder before running OpenCode.");
    this.#openCodeAbort?.abort();
    const controller = new AbortController();
    this.#openCodeAbort = controller;
    try {
      return await session.openCodeRun({ ...options, signal: controller.signal });
    } finally {
      if (this.#openCodeAbort === controller) this.#openCodeAbort = undefined;
    }
  }

  stopOpenCode(): void {
    this.#openCodeAbort?.abort();
  }

  /** Sovereign UI: restore a checkpoint by id. */
  async restoreShadowCheckpoint(id: string): Promise<string> {
    const session = this.#activeSession();
    if (!session) throw new Error("Open a session before restoring a checkpoint.");
    this.#assertSessionIdle(session);
    return session.restoreShadowCheckpoint(id);
  }

  #assertSessionIdle(session: AgentSession): void {
    if (session.snapshot.isRunning)
      throw new Error("Wait for the current run to finish before restoring a checkpoint.");
  }

  /** Stop one running tool call, such as a subagent, without stopping the run. */
  async stopTool(callId: string): Promise<void> {
    await this.#activeSession()?.stopTool(callId);
  }

  async abort(): Promise<RestoredPrompt[]> {
    return (await this.#activeSession()?.abort()) ?? [];
  }

  /** Run the failed turn again from the context as it is, without a new prompt. */
  async continueRun(): Promise<void> {
    const session = this.#activeSession();
    if (!session) throw new Error("Open a session before retrying a run.");
    await this.#requireProviderAuth();
    await session.continueRun();
  }

  async resume(): Promise<void> {
    const session = this.#activeSession();
    if (!session) throw new Error("Open a session before resuming a run.");
    await this.#requireProviderAuth();
    try {
      await session.resume();
    } catch (error) {
      this.#state.error = error instanceof Error ? error.message : String(error);
      this.#state.status = "error";
      this.#emit();
      throw error;
    }
  }

  async newConversation(workspaceId?: string): Promise<void> {
    const workspace = workspaceId
      ? this.workspaces.find((item) => item.id === workspaceId)
      : this.#state.workspace;
    if (!workspace) throw new Error("Open a project folder before starting the agent.");
    await this.#openChat(createChatId(), workspace);
  }

  async refreshWorkspaces(): Promise<void> {
    await this.#syncWorkspaces();
  }

  selectChat(chatId: string): Promise<void> {
    const select = () => this.#selectChat(chatId);
    const pending = this.#chatSelection.then(select, select);
    this.#chatSelection = pending.catch(() => undefined);
    return pending;
  }

  async #selectChat(chatId: string): Promise<void> {
    await this.#sessionStore.hydrate();
    const meta = this.#sessionStore.get(chatId);
    const workspaceId =
      this.#sessions.get(chatId)?.workspace.info.id ??
      meta?.workspaceId ??
      this.#state.workspace?.id;
    if (!workspaceId) throw new Error("That chat is no longer available.");
    const info = this.workspaces.find((workspace) => workspace.id === workspaceId);
    if (!info) throw new Error("Open the workspace for this chat first.");
    await this.#openChat(chatId, info);
  }

  async deleteChat(chatId: string): Promise<void> {
    await this.#sessionStore.hydrate();
    const session = this.#sessions.get(chatId);
    this.#sessionListeners.get(chatId)?.();
    this.#sessionListeners.delete(chatId);
    this.#sessions.delete(chatId);
    await session?.dispose();
    await this.#sessionStore.remove(chatId);
    this.sponsorBudget.forgetChat(chatId);
    if (this.#activeId === chatId) {
      this.#activeId = undefined;
      const next = this.#sessionStore.list()[0];
      if (next) await this.selectChat(next.id);
      else if (this.#state.workspace) await this.newConversation();
      else this.#emit();
      return;
    }
    this.#emit();
  }

  setPermissionMode(mode: PermissionMode): void {
    this.settings.update({ permissionMode: mode });
    this.#emit();
  }

  updateTaskStatus(id: string, status: TaskStatus | "deleted"): Promise<void> {
    this.#activeSession()?.updateTaskStatus(id, status);
    return Promise.resolve();
  }

  addTask(subject: string): Promise<Task> {
    const session = this.#activeSession();
    if (!session) return Promise.reject(new Error("Open a session before adding a task."));
    return Promise.resolve(session.addTask(subject));
  }

  clearCompletedTasks(): number {
    return this.#activeSession()?.clearCompletedTasks() ?? 0;
  }

  clearAllTasks(): number {
    return this.#activeSession()?.clearAllTasks() ?? 0;
  }

  selectWorkspace(workspaceIdOrUri: string): Promise<void> {
    const select = () => this.#selectWorkspace(workspaceIdOrUri);
    const pending = this.#workspaceSelection.then(select, select);
    this.#workspaceSelection = pending.catch(() => undefined);
    return pending;
  }

  async #selectWorkspace(workspaceIdOrUri: string): Promise<void> {
    await this.#sessionStore.hydrate();
    const info = this.workspaces.find(
      (workspace) => workspace.id === workspaceIdOrUri || workspace.rootUri === workspaceIdOrUri,
    );
    if (!info) throw new Error("The selected Acode workspace is no longer open.");
    this.settings.update({ activeWorkspaceId: info.id });
    const existing = this.#sessionStore.list().find((item) => item.workspaceId === info.id);
    await this.#openChat(existing?.id ?? createChatId(), info);
  }

  listProviders() {
    return this.providers.descriptors();
  }

  async saveCustomEndpoint(
    draft: CustomEndpointDraft,
    apiKey?: string,
  ): Promise<{ endpoint: CustomEndpoint; removedApiKey: boolean }> {
    const existing = this.settings.value.customEndpoints;
    const endpoint = finalizeCustomEndpoint(draft, existing);
    let models = endpoint.models;
    const replacementKey = apiKey?.trim();
    const key = await this.#customEndpointApiKey(endpoint.baseUrl, replacementKey, draft.id);
    if (endpoint.fetchModels) {
      try {
        const discovered = await probeOpenAIModels(endpoint.baseUrl, key);
        models = [...new Set([...models, ...discovered])].slice(
          0,
          sovereignSettings().value.catalogMaxModels,
        );
      } catch (error) {
        if (!models.length) throw error;
      }
    }
    if (!models.length)
      throw new Error("Add at least one model id, or load the list from /models.");
    const saved = { ...endpoint, models };
    const customModels = { ...this.settings.value.customModels };
    delete customModels[saved.id];
    let removedApiKey = false;
    if (draft.id && existing.find((item) => item.id === draft.id)?.baseUrl !== saved.baseUrl) {
      // Clear the old credential before publishing a URL that must never receive it.
      await this.credentials.delete(saved.id, undefined, async (credential) => {
        removedApiKey = Boolean(
          credential?.type === "api_key" && credential.key && !replacementKey,
        );
      });
    }
    this.settings.update({
      customEndpoints: upsertCustomEndpoint(existing, saved),
      customModels,
    });
    // A reused probe key may have been removed or replaced while /models was pending.
    if (replacementKey) await this.credentials.setApiKey(saved.id, replacementKey);
    // Saving already probed /models (when fetchModels is on), so the selection sync below
    // must not repeat that request.
    if (saved.fetchModels) writeProviderCatalogSync(saved.id);
    await this.selectProvider(saved.id);
    return { endpoint: saved, removedApiKey };
  }

  async probeCustomEndpointModels(
    baseUrl: string,
    apiKey?: string,
    endpointId?: string,
  ): Promise<string[]> {
    const key = await this.#customEndpointApiKey(baseUrl, apiKey, endpointId);
    return probeOpenAIModels(baseUrl, key);
  }

  async #customEndpointApiKey(
    baseUrl: string,
    apiKey?: string,
    endpointId?: string,
  ): Promise<string | undefined> {
    if (apiKey?.trim()) return apiKey.trim();
    const endpoint = this.settings.value.customEndpoints.find((item) => item.id === endpointId);
    // A saved key belongs to this exact endpoint, never a new destination typed into the form.
    if (!endpoint || endpoint.baseUrl !== normalizeOpenAIBaseUrl(baseUrl)) return undefined;
    const credential = await this.credentials.read(endpoint.id);
    return credential?.type === "api_key" ? credential.key : undefined;
  }

  async removeCustomEndpoint(id: string): Promise<void> {
    const remaining = this.settings.value.customEndpoints.filter((endpoint) => endpoint.id !== id);
    if (remaining.length === this.settings.value.customEndpoints.length) return;
    const customModels = { ...this.settings.value.customModels };
    delete customModels[id];
    const fallback = remaining[0]?.id ?? "openrouter";
    const activeUses = this.#model().providerId === id;
    const defaultUses = this.settings.value.providerId === id;
    this.settings.update({ customEndpoints: remaining, customModels });
    await this.credentials.delete(id);
    if (activeUses) await this.selectProvider(fallback);
    else if (defaultUses) {
      // Only new chats started on it; the open chat keeps its own model.
      const models = await this.providers.refreshModelAvailability(fallback);
      if (models.length)
        this.settings.update({
          providerId: fallback,
          modelId: preferredModel(fallback, models).id,
        });
    }
  }

  async refreshCustomEndpointModels(
    providerId: ProviderId = this.#model().providerId,
  ): Promise<string[]> {
    const endpoint = this.providers.customEndpoint(providerId);
    if (!endpoint) throw new Error("That provider is not a custom OpenAI-compatible endpoint.");
    const discovered = await this.probeCustomEndpointModels(
      endpoint.baseUrl,
      undefined,
      providerId,
    );
    const models = [...new Set([...endpoint.models, ...discovered])].slice(
      0,
      sovereignSettings().value.catalogMaxModels,
    );
    this.settings.update({
      customEndpoints: upsertCustomEndpoint(this.settings.value.customEndpoints, {
        ...endpoint,
        models,
      }),
    });
    writeProviderCatalogSync(providerId);
    this.#refreshModels();
    return discovered;
  }

  /**
   * Sovereign catalog auto-sync: merge newly published models from every active provider
   * (`/v1/models` for custom endpoints, Pi's remote catalog for built-ins) into the local
   * lists. Existing ids are preserved; nothing the operator typed is ever removed.
   *
   * - `force`: ignore the freshness window (manual "Sync models").
   * - `providerId`: sync only that provider (provider selection).
   * Automatic runs honor `SovereignSettings.autoRefreshCatalogs` and `catalogRefreshHours`.
   */
  async syncModelCatalogs(options: { force?: boolean; providerId?: ProviderId } = {}): Promise<{
    ran: boolean;
    reason?: string;
    syncedAt?: number;
    providers: Array<{
      providerId: string;
      name: string;
      added: string[];
      total: number;
      error?: string;
    }>;
  }> {
    const settings = sovereignSettings().value;
    const providers: Array<{
      providerId: string;
      name: string;
      added: string[];
      total: number;
      error?: string;
    }> = [];
    if (!options.force) {
      if (!settings.autoRefreshCatalogs) return { ran: false, reason: "disabled", providers };
      // The freshness window applies to every automatic run. A scoped run checks the
      // provider's own timestamp, so saving an endpoint (which already probed /models)
      // or selecting it repeatedly never fires duplicate probes.
      const lastSync = options.providerId
        ? readProviderCatalogSync(options.providerId)
        : readLastCatalogSync();
      if (!isCatalogStale(lastSync, settings.catalogRefreshHours)) {
        return { ran: false, reason: "fresh", providers };
      }
    }

    const endpoints = this.settings.value.customEndpoints.filter(
      (endpoint) => !options.providerId || endpoint.id === options.providerId,
    );
    const updatedEndpoints: CustomEndpoint[] = [];
    for (const endpoint of endpoints) {
      // Curated endpoints (e.g. Zen free) must not be re-expanded with paid models.
      if (!endpoint.fetchModels) {
        providers.push({
          providerId: endpoint.id,
          name: endpoint.name,
          added: [],
          total: endpoint.models.length,
        });
        continue;
      }
      try {
        const bridge =
          endpoint.id === OPENCODE_BRIDGE_PROVIDER_ID &&
          endpoint.baseUrl === OPENCODE_BRIDGE_BASE_URL;
        const credential = bridge ? undefined : await this.credentials.read(endpoint.id);
        const key = credential?.type === "api_key" ? credential.key : undefined;
        const discovered = await probeOpenAIModels(endpoint.baseUrl, key).catch(async (error) => {
          const session = bridge && this.#activeSession();
          if (!session) throw error;
          return (await session.openCodeBridgeSetup()).models;
        });
        const merged = mergeDiscoveredModels(endpoint.models, discovered);
        writeProviderCatalogSync(endpoint.id);
        if (merged.added.length) updatedEndpoints.push({ ...endpoint, models: merged.models });
        providers.push({
          providerId: endpoint.id,
          name: endpoint.name,
          added: merged.added,
          total: merged.models.length,
        });
      } catch (error) {
        providers.push({
          providerId: endpoint.id,
          name: endpoint.name,
          added: [],
          total: endpoint.models.length,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (updatedEndpoints.length) {
      let endpointsNext = this.settings.value.customEndpoints;
      for (const endpoint of updatedEndpoints)
        endpointsNext = upsertCustomEndpoint(endpointsNext, endpoint);
      this.settings.update({ customEndpoints: endpointsNext });
      this.providers.syncCustomEndpoints();
    }

    // Built-in provider catalogs: refresh the remote catalog for the active provider
    // (subscription/API-key providers publish model lists server-side).
    const activeId = options.providerId ?? this.#model().providerId;
    if (!this.providers.customEndpoint(activeId)) {
      try {
        const credential = await this.credentials.read(activeId);
        if (credential) await this.providers.refreshCatalog(activeId, options.force === true);
        writeProviderCatalogSync(activeId);
      } catch (error) {
        console.warn(`${activeId} model catalog could not be refreshed`, error);
      }
    }

    // A scoped run only refreshed one provider; stamping the global clock would make
    // every other provider look fresh and delay its next update.
    if (!options.providerId) writeLastCatalogSync();
    this.#refreshModels();
    this.#emit();
    return { ran: true, syncedAt: Date.now(), providers };
  }

  async selectProvider(providerId: ProviderId): Promise<void> {
    if (providerId === OPENCODE_BRIDGE_PROVIDER_ID) {
      await this.#activeSession()
        ?.openCodeBridgeSetup(true)
        .catch(() => undefined);
    }
    // Sovereign: a provider being selected is the moment its catalog should be current.
    void this.syncModelCatalogs({ providerId }).catch((error) =>
      console.warn("Sovereign catalog sync failed", error),
    );
    const models = await this.providers.refreshModelAvailability(providerId);
    if (!models.length) {
      const endpoint = this.providers.customEndpoint(providerId);
      throw new Error(
        endpoint
          ? "Add a model id for this endpoint, or load the list from /models."
          : `No models are available for this ${providerId} account.`,
      );
    }
    const current = this.#model();
    const currentModel =
      providerId === current.providerId
        ? models.find((model) => model.id === current.modelId)
        : undefined;
    const model = currentModel ?? preferredModel(providerId, models);
    const thinkingLevel = clampThinkingLevel(model, current.thinkingLevel);
    this.#state.models = models;
    this.#state.model = model;
    this.#chooseModel({ providerId, modelId: model.id, thinkingLevel });
    this.#emit();
    void this.#refreshProviderModel(providerId, model.id);
  }

  selectModel(modelId: string): void {
    const { providerId, thinkingLevel } = this.#model();
    if (providerId === OPENCODE_BRIDGE_PROVIDER_ID) {
      void this.#activeSession()
        ?.openCodeBridgeSetup(true)
        .catch(() => undefined);
    }
    const model = this.providers.resolveModel(providerId, modelId);
    this.#state.model = model;
    this.#chooseModel({
      modelId: model.id,
      thinkingLevel: clampThinkingLevel(model, thinkingLevel),
    });
    this.#refreshModels();
    void this.#refreshProviderModel(providerId, model.id);
  }

  addCustomModel(modelId: string): void {
    const id = sanitizeModelId(modelId);
    if (!id) throw new Error("Enter a model id like anthropic/claude-sonnet-4.6");
    const providerId = this.#model().providerId;
    const existing = this.settings.value.customModels[providerId] ?? [];
    if (!this.providers.models.getModel(providerId, id))
      this.settings.update({
        customModels: {
          ...this.settings.value.customModels,
          [providerId]: [...new Set([id, ...existing])],
        },
      });
    const model = this.providers.resolveModel(providerId, id);
    this.#state.model = model;
    this.#chooseModel({ modelId: id });
    this.#refreshModels();
    void this.#refreshProviderModel(providerId, model.id);
  }

  removeCustomModel(modelId: string): void {
    const { providerId, modelId: currentId } = this.#model();
    const remaining = (this.settings.value.customModels[providerId] ?? []).filter(
      (id) => id !== modelId,
    );
    const customModels = { ...this.settings.value.customModels };
    if (remaining.length) customModels[providerId] = remaining;
    else delete customModels[providerId];
    const nextId =
      currentId === modelId
        ? (remaining[0] ??
          this.providers.getModels(providerId).find((model) => model.id !== modelId)?.id)
        : currentId;
    this.settings.update({ customModels });
    if (nextId) this.selectModel(nextId);
    else this.#refreshModels();
  }

  async loadEarlier(): Promise<void> {
    await this.#activeSession()?.loadEarlier();
  }

  /** This chat's auto-compaction: on, off, or undefined to follow Pi settings. */
  async setChatAutoCompaction(enabled: boolean | undefined): Promise<void> {
    const session = this.#activeSession();
    if (!session) throw new Error("Open a session before changing its compaction.");
    await session.setAutoCompaction(enabled);
  }

  setThinkingLevel(level: AgentSettings["thinkingLevel"]): void {
    this.#chooseModel({ thinkingLevel: level });
  }

  async refreshModels(force = false): Promise<void> {
    const { providerId, modelId } = this.#model();
    await this.#refreshProviderModel(providerId, modelId, force);
  }

  async saveApiKey(providerId: ProviderId, key: string): Promise<void> {
    await this.credentials.setApiKey(providerId, key);
    const current = this.#model();
    if (current.providerId === providerId) {
      await this.#refreshProviderModel(providerId, current.modelId, true);
    }
    this.#state.error = undefined;
    this.#emit();
  }

  async loginSubscription(
    providerId: ProviderId,
    resumePending = false,
    advanced = false,
  ): Promise<void> {
    closeAuthTab();
    this.#authTabAbort?.abort();
    this.#authAbort?.abort();
    const abort = new AbortController();
    this.#authAbort = abort;
    this.#state.authFlow = { providerId, status: "waiting", message: "Preparing secure sign-in…" };
    this.#emit();
    try {
      if (providerId === "openrouter" && !resumePending)
        await this.credentials.clearPendingSignIn(providerId);
      abort.signal.throwIfAborted();
      await this.providers.models.login(providerId, "oauth", {
        signal: abort.signal,
        prompt: (prompt) => {
          if (prompt.type === "manual_code")
            return Promise.reject(new Error("Use automatic sign-in or an API key instead."));
          if (!advanced && providerId === "github-copilot" && prompt.type === "text")
            return Promise.resolve("");
          return this.#requestAuthPrompt(providerId, prompt, abort.signal);
        },
        notify: (event) => {
          if (this.#authAbort === abort) this.#onAuthEvent(providerId, event, !resumePending);
        },
      });
      if (abort.signal.aborted) return;
      closeAuthTab();
      this.#state.authFlow = {
        providerId,
        status: "connecting",
        signedIn: true,
        message: "Signed in. Loading your models…",
      };
      this.#emit();
      // A sign-in resumed during startup must not select models until the workspace is restored.
      await this.#startup;
      if (abort.signal.aborted) return;
      await this.selectProvider(providerId);
      if (abort.signal.aborted) return;
      this.#state.authFlow = {
        providerId,
        status: "connected",
        message: "Subscription connected. Choose a model to start chatting.",
      };
      this.#state.error = undefined;
      this.#emit();
    } catch (error) {
      if (abort.signal.aborted || (error instanceof DOMException && error.name === "AbortError"))
        return;
      const message = error instanceof Error ? error.message : String(error);
      this.#state.authFlow = { providerId, status: "error", message };
      this.#emit();
      throw error;
    } finally {
      if (this.#authAbort === abort) {
        closeAuthTab();
        this.#authTabAbort?.abort();
        this.#authAbort = undefined;
      }
    }
  }

  submitSubscriptionPrompt(value: string): void {
    const prompt = this.#authPrompt;
    if (!prompt) return;
    prompt.resolve(value);
  }

  cancelSubscriptionLogin(): void {
    closeAuthTab();
    this.#authTabAbort?.abort();
    this.#authAbort?.abort();
    this.#authAbort = undefined;
    if (this.#state.authFlow?.status === "waiting" || this.#state.authFlow?.status === "connecting")
      this.#state.authFlow = undefined;
    this.#emit();
  }

  async openSignIn(): Promise<void> {
    const flow = this.#state.authFlow;
    const login = this.#authAbort;
    if (!flow?.verificationUri || !login) throw new Error("No sign-in page is ready yet.");
    this.#authTabAbort?.abort();
    const tab = new AbortController();
    this.#authTabAbort = tab;
    const update = (message?: string) => {
      if (this.#authTabAbort !== tab || this.#authAbort !== login) return;
      if (this.#state.authFlow?.status !== "waiting") return;
      this.#state.authFlow = {
        ...this.#state.authFlow,
        browserReturned: true,
        ...(message ? { message } : {}),
      };
      this.#emit();
    };
    this.#state.authFlow = { ...flow, browserReturned: false };
    this.#emit();
    try {
      await openAuthTab(flow.verificationUri, { signal: tab.signal, onReturn: () => update() });
    } catch (error) {
      update(error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  async removeCredential(providerId: ProviderId): Promise<void> {
    if (this.#state.authFlow?.providerId === providerId) this.cancelSubscriptionLogin();
    const flow = this.#state.authFlow;
    const revoked =
      providerId === "chatgpt"
        ? await this.providers.chatgptAccount.disconnect()
        : (await this.providers.models.logout(providerId), true);
    await this.providers.refreshModelAvailability(providerId);
    if (this.#model().providerId === providerId) this.#refreshModels();
    if (this.#state.authFlow === flow) this.#state.authFlow = undefined;
    this.#emit();
    if (!revoked)
      throw new Error(
        "Signed out locally. Remote revocation could not be confirmed; disconnect Agent Pungoe in ChatGPT Settings → Usage.",
      );
  }

  async forgetChatGPTAccount(): Promise<void> {
    if (this.#state.authFlow?.providerId === "chatgpt") this.cancelSubscriptionLogin();
    await this.providers.chatgptAccount.forget();
  }

  async hasCredential(providerId: ProviderId): Promise<boolean> {
    const credential = await this.credentials.read(providerId);
    // Presence only: the provider validates the key, OAuth grant, or environment when used.
    return Boolean(
      credential?.type === "oauth" || credential?.key || Object.keys(credential?.env ?? {}).length,
    );
  }

  async #requireProviderAuth(): Promise<void> {
    const { providerId } = this.#model();
    if (!(await this.providers.models.checkAuth(providerId))) {
      throw new Error(`Add a ${providerId} credential before running this command.`);
    }
  }

  approve(decision: MutationDecision): void {
    this.#activeSession()?.mutationGate.resolve(decision);
  }

  answerQuestionnaire(answers: QuestionAnswer[]): void {
    this.#activeSession()?.questionGate.submit(answers);
  }

  skipQuestionnaire(): void {
    this.#activeSession()?.questionGate.cancel();
  }

  /**
   * Add a Pi tool (`defineTool` from @earendil-works/pi-durable) to every chat. With
   * `exposure: "deferred"` it is loaded through `tool_search` instead of declared on every request.
   */
  registerTool(tool: ToolRegistration, options?: { exposure?: ToolExposure }): () => void {
    const unregister = this.extensions.registerTool(tool, options);
    for (const session of this.#sessions.values()) session.refreshTools();
    return () => {
      unregister();
      for (const session of this.#sessions.values()) session.refreshTools();
    };
  }

  registerProvider(provider: Provider): () => void {
    return this.providers.register(provider);
  }

  registerContext(id: string, source: ContextContribution): () => void {
    return this.extensions.registerContext(id, source);
  }

  registerFeature(feature: AgentFeature): () => void {
    return this.extensions.registerFeature(feature);
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    closeAuthTab();
    this.#authTabAbort?.abort();
    // Keep a pending browser sign-in so the next plugin load can still receive its callback.
    this.#authAbort?.abort(SIGN_IN_SUSPENDED);
    for (const unsubscribe of this.#hostUnsubscribers.splice(0)) unsubscribe();
    await this.#keyPoolWrites;
    await disposeOpenCodeBridges();
    await this.#disposeAllSessions();
    this.changes.clear();
  }

  #onAuthEvent(providerId: ProviderId, event: AuthEvent, openBrowser = true): void {
    if (event.type === "device_code") {
      this.#state.authFlow = {
        providerId,
        status: "waiting",
        browserReturned: true,
        userCode: event.userCode,
        verificationUri: event.verificationUri,
        message:
          providerId === "openai-codex"
            ? "Enter this code in ChatGPT to approve. Enable device-code login in ChatGPT Settings → Security if needed."
            : "Enter this code on the provider page. Acode connects automatically after approval.",
      };
      this.#emit();
      return;
    }
    if (event.type === "auth_url") {
      this.#state.authFlow = {
        providerId,
        status: "waiting",
        browserReturned: !openBrowser,
        verificationUri: event.url,
        message: event.instructions ?? "Complete sign-in in your browser.",
      };
      this.#emit();
      if (openBrowser) void this.openSignIn().catch(() => undefined);
      return;
    }
    const message = event.message;
    const flow = this.#state.authFlow?.providerId === providerId ? this.#state.authFlow : undefined;
    if (event.type === "progress") {
      closeAuthTab();
      this.#authTabAbort?.abort();
      this.#state.authFlow = { providerId, status: "connecting", message };
    } else this.#state.authFlow = { ...flow, providerId, status: "waiting", message };
    this.#emit();
  }

  #requestAuthPrompt(
    providerId: ProviderId,
    prompt: AuthPrompt,
    loginSignal: AbortSignal,
  ): Promise<string> {
    this.#authPrompt?.reject(new Error("A newer sign-in question replaced this one."));
    return new Promise<string>((resolve, reject) => {
      let settled = false;
      const finish = (action: () => void) => {
        if (settled) return;
        settled = true;
        loginSignal.removeEventListener("abort", onAbort);
        prompt.signal?.removeEventListener("abort", onAbort);
        if (this.#authPrompt === pending) {
          this.#authPrompt = undefined;
          closeAuthTab();
          this.#authTabAbort?.abort();
        }
        if (this.#state.authFlow?.providerId === providerId) {
          this.#state.authFlow = {
            ...this.#state.authFlow,
            prompt: undefined,
            browserReturned: false,
            message: "Finishing secure sign-in…",
          };
          this.#emit();
        }
        action();
      };
      const onAbort = () =>
        finish(() => reject(new DOMException("Sign-in cancelled", "AbortError")));
      const pending = {
        resolve: (value: string) => finish(() => resolve(value)),
        reject: (error: Error) => finish(() => reject(error)),
      };
      this.#authPrompt = pending;
      this.#state.authFlow = {
        browserReturned: this.#state.authFlow?.browserReturned,
        providerId,
        status: "waiting",
        verificationUri:
          this.#state.authFlow?.providerId === providerId
            ? this.#state.authFlow.verificationUri
            : undefined,
        message: prompt.message,
        prompt: {
          type: prompt.type,
          message: prompt.message,
          ...(prompt.type === "select"
            ? { options: prompt.options.map((option) => ({ ...option })) }
            : { placeholder: prompt.placeholder }),
        },
      };
      loginSignal.addEventListener("abort", onAbort, { once: true });
      prompt.signal?.addEventListener("abort", onAbort, { once: true });
      if (loginSignal.aborted || prompt.signal?.aborted) onAbort();
      else this.#emit();
    });
  }

  #refreshModels(): void {
    this.#state.models = this.providers.getModels(this.#model().providerId);
    this.#emit();
  }

  async #refreshProviderModel(
    providerId: ProviderId,
    modelId: string,
    force = false,
  ): Promise<void> {
    const chatId = this.#activeId;
    let model: Model<any>;
    try {
      const available = await this.providers.refreshModelAvailability(providerId, force);
      const availableModelId = available.some((entry) => entry.id === modelId)
        ? modelId
        : (available[0]?.id ?? modelId);
      model = await this.providers.refreshModel(providerId, availableModelId, force);
    } catch (error) {
      console.warn(`${providerId} model metadata could not be refreshed`, error);
      return;
    }
    // Another chat is showing, or the user picked again while this ran.
    const current = this.#model();
    if (
      this.#activeId !== chatId ||
      current.providerId !== providerId ||
      current.modelId !== modelId
    )
      return;
    const thinkingLevel = clampThinkingLevel(model, current.thinkingLevel);
    if (model.id !== current.modelId || thinkingLevel !== current.thinkingLevel)
      this.#chooseModel({ modelId: model.id, thinkingLevel });
    this.#state.model = model;
    this.#refreshModels();
  }

  /** The active chat's model, or the one a new chat starts with. */
  #model(): ModelSelection {
    const { providerId, modelId, thinkingLevel } =
      this.#activeSession()?.model ?? this.settings.value;
    return { providerId: normalizeProviderId(providerId), modelId, thinkingLevel };
  }

  /** Change the active chat's model; new chats start on the latest choice. */
  #chooseModel(patch: Partial<ModelSelection>): void {
    const next = { ...this.#model(), ...patch };
    void this.#activeSession()
      ?.applyModel(next)
      .catch((error) => console.warn("AI model could not be applied to the chat", error));
    this.settings.update(next);
  }

  #emit(): void {
    this.#state.settings = { ...this.settings.value, ...this.#model() };
    this.#state.chats = this.#summaries();
    this.#state.activeChatId = this.#activeId;
    this.changes.emit(this.state);
  }

  #activeSession(): AgentSession | undefined {
    return this.#activeId ? this.#sessions.get(this.#activeId) : undefined;
  }

  #summaries(): ChatSummary[] {
    return this.#sessionStore.list().map((item) => ({
      id: item.id,
      title: this.#sessions.get(item.id)?.title ?? item.title,
      workspaceId: item.workspaceId,
      updatedAt: item.updatedAt,
      workspaceName:
        this.#sessions.get(item.id)?.workspace.info.name ||
        item.workspaceName ||
        this.workspaces.find((workspace) => workspace.id === item.workspaceId)?.name ||
        "",
      running: this.#sessions.get(item.id)?.snapshot.isRunning ?? false,
    }));
  }

  async #openChat(
    chatId: string,
    info: WorkspaceInfo,
    create: Partial<Pick<ChatMeta, "title">> = {},
  ): Promise<void> {
    this.#unbindUi();
    this.settings.update({ activeWorkspaceId: info.id, activeChatId: chatId });
    let session = this.#sessions.get(chatId);
    if (!session) {
      await this.#sessionStore.hydrate();
      let meta = this.#sessionStore.get(chatId);
      if (!meta) {
        const now = Date.now();
        meta = {
          id: chatId,
          title: create.title ?? "New chat",
          workspaceId: info.id,
          workspaceName: info.name,
          createdAt: now,
          updatedAt: now,
        };
        await this.#sessionStore.save(meta);
      }
      session = new AgentSession({
        meta,
        workspace: new PungoeWorkspace(info.rootUri, info.name),
        providers: this.providers,
        extensions: this.extensions,
        settings: () => this.settings.value,
        store: this.#sessionStore,
        mutationGate: new MutationGate(),
        switchZenToBridge: async (session, modelId, canSwitch) =>
          (await this.#installOpenCodeBridge(session, { modelId, canSwitch })).modelId,
      });
      this.#sessions.set(chatId, session);
      this.#sessionListeners.set(
        chatId,
        session.changes.subscribe(() => {
          if (this.#activeId === chatId) this.#applyActiveSnapshot();
          else this.#emit();
        }),
      );
      try {
        await session.initialize();
      } catch (error) {
        this.#sessionListeners.get(chatId)?.();
        this.#sessionListeners.delete(chatId);
        this.#sessions.delete(chatId);
        throw error;
      }
    }
    this.#activeId = chatId;
    this.#uiUnsubscribers = [
      session.mutationGate.changes.subscribe((approval) => {
        if (this.#activeId === chatId) {
          this.#state.approval = approval;
          this.#emit();
        }
      }),
      session.questionGate.changes.subscribe((questionnaire) => {
        if (this.#activeId === chatId) {
          this.#state.questionnaire = questionnaire;
          this.#emit();
        }
      }),
    ];
    this.#state.workspace = info;
    this.#state.approval = session.mutationGate.pending;
    this.#state.questionnaire = session.questionGate.pending;
    await this.#showChatModel(session);
    this.#applyActiveSnapshot();
  }

  /** Point the picker at the chat's model, falling back when its provider is gone. */
  async #showChatModel(session: AgentSession): Promise<void> {
    if (!this.providers.models.getProvider(this.#model().providerId)) {
      const { providerId, modelId, thinkingLevel } = this.settings.value;
      await session.applyModel({
        providerId: normalizeProviderId(providerId),
        modelId,
        thinkingLevel,
      });
    }
    const { providerId, modelId } = this.#model();
    this.#state.models = this.providers.getModels(providerId);
    try {
      this.#state.model = this.providers.resolveModel(providerId, modelId);
    } catch {
      this.#state.model = undefined;
    }
    void this.#refreshProviderModel(providerId, modelId);
  }

  #applyActiveSnapshot(): void {
    const session = this.#activeSession();
    const snapshot = session?.snapshot;
    if (session) {
      const { providerId, modelId } = session.model;
      if (this.#state.model?.provider !== providerId || this.#state.model.id !== modelId) {
        this.#state.models = this.providers.getModels(providerId);
        try {
          this.#state.model = this.providers.resolveModel(providerId, modelId);
        } catch {
          this.#state.model = undefined;
        }
      }
    }
    this.#state = {
      ...this.#state,
      status: snapshot?.error ? "error" : snapshot?.isRunning ? "running" : "ready",
      messages: snapshot?.messages ?? [],
      streamingMessage: snapshot?.streamingMessage,
      activities: snapshot?.activities ?? [],
      queued: snapshot?.queued ?? [],
      compacting: snapshot?.compacting ?? false,
      error: snapshot?.error,
      usage: snapshot?.usage ?? { tokens: 0, cost: 0 },
      contextTokens: snapshot?.contextTokens ?? 0,
      contextPlan: snapshot?.contextPlan,
      contextOverBudget: snapshot?.contextOverBudget,
      backgroundJob: snapshot?.backgroundJob,
      commands: snapshot?.commands ?? BUILT_IN_SLASH_COMMANDS,
      tasks: snapshot?.tasks ?? [],
      edits: snapshot?.edits ?? {},
      recovery: snapshot?.recovery,
      retry: snapshot?.retry,
      failure: snapshot?.failure,
      chatAutoCompaction: snapshot?.chatAutoCompaction,
      hasEarlier: snapshot?.hasEarlier,
      model: this.#state.model,
      workspace: session?.workspace.info ?? this.#state.workspace,
    };
    this.#emit();
  }

  #unbindUi(): void {
    for (const unsubscribe of this.#uiUnsubscribers.splice(0)) unsubscribe();
  }

  async #syncWorkspaces(): Promise<void> {
    const workspaces = this.workspaces;
    const currentId = this.#state.workspace?.id;
    if (currentId && !workspaces.some((workspace) => workspace.id === currentId)) {
      if (workspaces[0]) await this.selectWorkspace(workspaces[0].id);
      else {
        this.#unbindUi();
        this.#state = { ...this.#state, workspace: undefined, status: "ready" };
        this.#emit();
      }
      return;
    }
    if (!currentId && workspaces[0]) {
      await this.selectWorkspace(workspaces[0].id);
      return;
    }
    this.#emit();
  }

  async #disposeAllSessions(): Promise<void> {
    this.#unbindUi();
    for (const unsubscribe of this.#sessionListeners.values()) unsubscribe();
    this.#sessionListeners.clear();
    await Promise.all([...this.#sessions.values()].map((session) => session.dispose()));
    this.#sessions.clear();
    this.#activeId = undefined;
  }
}

export type SlashCommandExecution = {
  action?: "models" | "settings" | "pi-settings" | "sessions" | "tree" | "fork" | "tasks";
  message?: string;
  copyText?: string;
  panel?: CommandPanelData;
};

export type CommandPanelData = {
  title: string;
  description?: string;
  rows?: Array<{ label: string; value: string }>;
  body?: string;
  copyText?: string;
  markdown?: boolean;
};

function preferredModel(providerId: ProviderId, models: Model<any>[]): Model<any> {
  const preferred: Partial<Record<ProviderId, string[]>> = {
    openrouter: ["nvidia/nemotron-3.5-lightning:free", "auto"],
    openai: ["gpt-5-mini", "gpt-4.1-mini"],
    "openai-codex": ["gpt-5.6-terra", "gpt-5.4-mini", "gpt-5.4"],
    anthropic: ["claude-haiku-4-5", "claude-sonnet-4-5"],
    google: ["gemini-2.5-flash", "gemini-2.0-flash"],
    xai: ["grok-4.6", "grok-4.5", "grok-4.3"],
    groq: ["openai/gpt-oss-20b", "llama-3.3-70b-versatile"],
  };
  for (const id of preferred[providerId] ?? []) {
    const match = models.find((model) => model.id === id);
    if (match) return match;
  }
  return models[0]!;
}

function formatTokens(tokens: number): string {
  return tokens >= 1000
    ? `${(tokens / 1000).toFixed(tokens >= 10_000 ? 0 : 1)}k tokens`
    : `${tokens} tokens`;
}

function resourcePanel(loaded: {
  skills: string[];
  prompts: string[];
  roots: string[];
}): CommandPanelData {
  const parts = [
    loaded.skills.length
      ? `Skills\n${loaded.skills.map((name) => `• /skill:${name}`).join("\n")}`
      : "Skills\nNone found",
    loaded.prompts.length
      ? `Prompts\n${loaded.prompts.map((name) => `• /${name}`).join("\n")}`
      : "Prompts\nNone found",
  ];
  return {
    title: "Pi resources",
    description: `${loaded.skills.length} skills · ${loaded.prompts.length} prompts`,
    body: parts.join("\n\n"),
    rows: loaded.roots.length
      ? [{ label: "Global roots", value: `${loaded.roots.length} scanned` }]
      : undefined,
  };
}

function hotkeysPanel(): CommandPanelData {
  return {
    title: "Composer shortcuts",
    description: "Keyboard controls available in Acode",
    rows: [
      { label: "Send / steer", value: "Ctrl/⌘ + Enter" },
      { label: "Queue follow-up", value: "Ctrl/⌘ + Shift + Enter" },
      { label: "Commands", value: "Type /" },
      { label: "Files", value: "Type @" },
      { label: "Navigate picker", value: "↑ / ↓" },
      { label: "Choose item", value: "Enter / Tab" },
      { label: "Close picker", value: "Escape" },
    ],
  };
}
