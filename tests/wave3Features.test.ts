// @vitest-environment happy-dom
import "fake-indexeddb/auto";
import { runInNewContext } from "node:vm";
import { buildSync } from "esbuild";
import { createModels } from "@earendil-works/pi-ai";
import {
  fauxAssistantMessage,
  fauxProvider,
  type FauxResponseStep,
} from "@earendil-works/pi-ai/providers/faux";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, expect, test, vi } from "vitest";
import { computeContextPlan } from "../src/core/contextFitter";
import { classifyError } from "../src/core/errorClassifier";
import { ExtensionRegistry } from "../src/core/extensionRegistry";
import {
  formatLessonsForPrompt,
  loadLessons,
  recordLesson,
  saveLessons,
} from "../src/core/lessonsLedger";
import { transitionPhase } from "../src/core/phaseMachine";
import { SovereignPrefixReader } from "../src/core/promptCache";
import { DEFAULT_SETTINGS } from "../src/core/settings";
import { setSovereignSettingsStore, sovereignSettings } from "../src/core/sovereignSettings";
import { MutationGate } from "../src/permissions/mutationGate";
import { openAgentDatabase } from "../src/platform/idbFileSystem";
import type { ProviderRegistry } from "../src/providers/providerRegistry";
import { AgentSession } from "../src/session/agentSession";
import { ChatStore } from "../src/session/chatStore";
import { loadWorkspaceResources } from "../src/session/workspaceResources";
import { BackgroundQueue, type BackgroundJob } from "../src/tasks/backgroundQueue";
import { createWorkspaceTools } from "../src/tools/createTools";
import { ignoreMatcher } from "../src/tools/glob";
import { DEFERRED_BUILTIN_TOOLS } from "../src/tools/toolSearch";
import { WorkspaceExecutionEnv } from "../src/tools/workspaceEnv";
import { ApprovalPanel } from "../src/ui/App";
import { mentionedFilePaths, splitUserText } from "../src/ui/composerDraft";
import { MemoryEditor } from "../src/ui/MemoryEditor";
import { PhaseBar } from "../src/ui/PhaseBar";
import { PromptPackPicker } from "../src/ui/PromptPackPicker";
import { ShadowGitTimeline } from "../src/ui/ShadowGitTimeline";
import { SkillBrowser } from "../src/ui/SkillBrowser";
import { DiffLeakScanner } from "../src/ui/SovereignPanels";
import { presentTool } from "../src/ui/transcript";
import type { PungoeWorkspace, FileEntry, WalkOptions } from "../src/workspace/pungoeWorkspace";
import { runTool } from "./toolHarness";

const root = document.createElement("div");
document.body.append(root);
const sessions: AgentSession[] = [];
let dbCount = 0;

afterEach(async () => {
  await act(() => render(null, root));
  for (const session of sessions.splice(0)) await session.dispose();
  setSovereignSettingsStore(undefined);
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

test("Chrome 90 fallbacks cover the missing platform methods used by bundled dependencies", async () => {
  const script = buildSync({
    entryPoints: ["src/platform/polyfills.ts"],
    target: "chrome90",
    bundle: true,
    write: false,
  }).outputFiles[0]!.text;
  const result: Promise<unknown> = runInNewContext(
    `
    delete Array.prototype.at;
    class AbortSignal extends EventTarget { aborted = false; }
    class AbortController {
      signal = new AbortSignal();
      abort() {
        this.signal.aborted = true;
        this.signal.dispatchEvent(new Event("abort"));
      }
    }
    ${script}
    (async () => {
      const array = [3, 5];
      const input = { array, again: array, missing: undefined };
      const clone = globalThis.structuredClone;
      const copy = clone(input);
      const timeout = AbortSignal["timeout"](0);
      const merged = AbortSignal.any([timeout]);
      await new Promise((resolve) => merged.addEventListener("abort", resolve));
      let reason;
      try { merged.throwIfAborted(); } catch (error) { reason = error.name; }
      return [
        array["at"](-1), array["at"](-3), copy.array !== input.array,
        copy.array === copy.again, Object.prototype.hasOwnProperty.call(copy, "missing"), reason
      ];
    })();
    `,
    { DOMException, EventTarget, Event, setTimeout },
  );
  await expect(result).resolves.toEqual([5, undefined, true, true, true, "TimeoutError"]);
});

function memoryWorkspace(files: Record<string, string>): PungoeWorkspace {
  const file = (path: string): FileEntry => ({
    path,
    name: path.split("/").pop()!,
    isFile: true,
    isDirectory: false,
    size: files[path]?.length,
  });
  return {
    info: { id: "workspace", name: "Test", rootUri: "file:///workspace", remote: false },
    sandbox: { normalize: (path: string) => path.replace(/^\/+/, "") },
    list: async () => [],
    async stat(path: string) {
      if (!(path in files)) throw new Error("not found");
      return file(path);
    },
    async readText(path: string) {
      if (!(path in files)) throw new Error("not found");
      return files[path]!;
    },
    async writeText(path: string, content: string) {
      files[path] = content;
      return "disk";
    },
    async walk(options: WalkOptions) {
      let visited = 0;
      let skipped = 0;
      let scanned = 0;
      let stop = "done";
      for (const path of Object.keys(files)) {
        if (options.path && !path.startsWith(`${options.path}/`)) continue;
        if (options.signal?.aborted) throw new DOMException("aborted", "AbortError");
        if (scanned >= (options.maxScanned ?? Infinity)) {
          stop = "scan-limit";
          break;
        }
        scanned++;
        const entry = file(path);
        if (options.filter && !options.filter(entry)) continue;
        if (skipped < (options.skip ?? 0)) {
          skipped++;
          continue;
        }
        if (visited >= options.maxFiles) {
          stop = "file-limit";
          break;
        }
        visited++;
        if (await options.onEntry(entry)) {
          stop = "callback";
          break;
        }
      }
      return { visited, skipped, scanned, stop, truncated: stop !== "done", skippedFolders: [] };
    },
  } as unknown as PungoeWorkspace;
}

async function openSession(files: Record<string, string> = {}) {
  vi.stubGlobal("acode", { require: (name: string) => (name === "toast" ? vi.fn() : undefined) });
  const faux = fauxProvider({
    models: [
      { id: "a", contextWindow: 32_000 },
      { id: "b", contextWindow: 900 },
      { id: "c", contextWindow: 32_000 },
    ],
  });
  const models = createModels();
  models.setProvider(faux.provider);
  const store = new ChatStore(openAgentDatabase(`wave3-features-${++dbCount}`));
  const ref = (modelId: string) => ({
    providerId: faux.provider.id,
    modelId,
    thinkingLevel: "off" as const,
  });
  const session = new AgentSession({
    meta: {
      id: "wave3",
      title: "Wave 3",
      workspaceId: "workspace",
      workspaceName: "Test",
      createdAt: 1,
      updatedAt: 1,
    },
    workspace: memoryWorkspace(files),
    shell: null,
    providers: { models, harnessModels: models } as unknown as ProviderRegistry,
    extensions: new ExtensionRegistry(),
    settings: () => ({
      ...DEFAULT_SETTINGS,
      ...ref("a"),
      autoCompaction: false,
      retryEnabled: false,
      compactionReserveTokens: 250,
    }),
    store,
    mutationGate: new MutationGate(),
  });
  sessions.push(session);
  await session.initialize();
  return { session, faux, ref };
}

async function waitForAnswer(session: AgentSession, text: string) {
  await vi.waitFor(
    () => {
      expect(session.snapshot.isRunning).toBe(false);
      expect(JSON.stringify(session.snapshot.messages)).toContain(text);
    },
    { timeout: 3_000, interval: 10 },
  );
}

test("session skips a cooling fallback in configured order and clears cooldown after success", async () => {
  const { session, faux, ref } = await openSession();
  sovereignSettings().update({
    profileId: "proxy",
    fallbackChains: { coder: [ref("a"), ref("b"), ref("c")] },
  });
  const attempted: string[] = [];
  const transient: FauxResponseStep = (_messages, _options, _state, model) => {
    attempted.push(model.id);
    return fauxAssistantMessage("", { stopReason: "error", errorMessage: "HTTP 503 overloaded" });
  };
  const answer =
    (text: string): FauxResponseStep =>
    (_messages, _options, _state, model) => {
      attempted.push(model.id);
      return fauxAssistantMessage(text);
    };

  faux.setResponses([transient, answer("first backup")]);
  await session.prompt("one");
  await waitForAnswer(session, "first backup");
  faux.setResponses([transient, answer("skip the first model")]);
  await session.prompt("two");
  await waitForAnswer(session, "skip the first model");
  expect(attempted).toEqual(["a", "b", "b", "c"]);

  await session.applyModel(ref("a"));
  faux.setResponses([answer("manual success")]);
  await session.prompt("three");
  await waitForAnswer(session, "manual success");
  await session.applyModel(ref("c"));
  faux.setResponses([transient, answer("preferred model available again")]);
  await session.prompt("four");
  await waitForAnswer(session, "preferred model available again");
  expect(attempted.slice(4)).toEqual(["a", "c", "a"]);
});

test("session recalculates the safe context plan when switching models", async () => {
  const { session, faux, ref } = await openSession();
  faux.setResponses([fauxAssistantMessage("finished context fixture")]);
  await session.prompt("context ".repeat(500));
  await waitForAnswer(session, "finished context fixture");
  await vi.waitFor(() => expect(session.snapshot.contextTokens).toBeGreaterThan(650));
  expect(session.snapshot.contextPlan).toEqual(computeContextPlan(32_000, 250));
  expect(session.snapshot.contextOverBudget).toBe(false);
  await session.applyModel(ref("b"));
  expect(session.snapshot.contextPlan).toEqual({
    safeInputTokens: 650,
    warningTokens: 552,
    compactTargetTokens: 422,
  });
  expect(session.snapshot.contextOverBudget).toBe(true);
});

test("phase machine stays disabled until toggled and advances in order", async () => {
  expect(transitionPhase(null, "advance")).toBeNull();
  const plan = transitionPhase(null, "toggle");
  const execute = transitionPhase(plan, "advance");
  const verify = transitionPhase(execute, "advance");
  expect([plan, execute, verify]).toEqual(["Plan", "Execute", "Verify"]);
  expect(transitionPhase(verify, "advance")).toBe("Verify");
  expect(transitionPhase(verify, "reset")).toBe("Plan");
  expect(transitionPhase(verify, "toggle")).toBeNull();
  const change = vi.fn();
  await act(() => render(h(PhaseBar, { phase: null, onChange: change }), root));
  expect(root.childElementCount).toBe(0);
  await act(() => render(h(PhaseBar, { phase: plan, onChange: change }), root));
  expect(root.querySelector('[aria-current="step"]')?.textContent).toBe("Plan");
  root.querySelector("button")!.click();
  expect(change).toHaveBeenCalledWith("Execute");
});

test("background jobs run in order, report status, and support queued and running cancellation", async () => {
  const queue = new BackgroundQueue();
  const events: BackgroundJob[] = [];
  const unlisten = queue.changes.subscribe((event) => events.push(event));
  const first = queue.enqueue(
    "first",
    (signal) =>
      new Promise<void>((resolve) =>
        signal.addEventListener("abort", () => resolve(), { once: true }),
      ),
  );
  const skipped = vi.fn();
  const second = queue.enqueue("second", skipped);
  const third = queue.enqueue("third", () => {
    throw new Error("failure");
  });
  const fourth = queue.enqueue("fourth", () => {});
  await vi.waitFor(() =>
    expect(events.some(({ id, status }) => id === first.id && status === "running")).toBe(true),
  );
  expect(queue.cancel(second.id)).toBe(true);
  expect(queue.cancel(first.id)).toBe(true);
  await expect(first.done).resolves.toMatchObject({ status: "failed", cancelled: true });
  await expect(second.done).resolves.toMatchObject({ status: "failed", cancelled: true });
  await expect(third.done).resolves.toMatchObject({ status: "failed" });
  await expect(fourth.done).resolves.toMatchObject({ status: "done" });
  expect(skipped).not.toHaveBeenCalled();
  expect(events.filter(({ status }) => status === "running").map(({ id }) => id)).toEqual([
    first.id,
    third.id,
    fourth.id,
  ]);
  unlisten();
  await queue.enqueue("unobserved", () => {}).done;
  expect(events[events.length - 1]?.id).toBe(fourth.id);
});

test.each([
  ["SyntaxError: Unexpected token", "syntax"],
  ["Cannot find module that-package", "missing-dep"],
  ["ETIMEDOUT", "timeout"],
  ["EACCES: permission denied", "permission"],
  ["toybox: unknown option", "toybox"],
  ["429 Too Many Requests", "rate-limit"],
  ["unexpected failure", "unknown"],
] as const)("classifies %s and supplies retry advice", (message, kind) => {
  expect(classifyError(new Error(message))).toMatchObject({
    kind,
    advice: expect.stringMatching(/\.$/),
  });
});

test("write and edit report advisory syntax findings without failing the mutation", async () => {
  const files = { "valid.json": '{"ready":true}', "invalid.json": "" };
  const workspace = memoryWorkspace(files);
  const env = new WorkspaceExecutionEnv(workspace, null);
  const tools = createWorkspaceTools(workspace, { maxWalkFiles: () => 10 });
  const write = tools.find(({ name }) => name === "write")!;
  const edit = tools.find(({ name }) => name === "edit")!;
  const invalid = await runTool(write, { path: "invalid.json", content: "{" }, { env });
  expect(invalid.isError).toBeFalsy();
  expect(invalid.content.map(({ text }) => text).join("\n")).toContain(
    "Syntax advisory: line 1: Invalid JSON.",
  );
  expect(files["invalid.json"]).toBe("{");
  const valid = await runTool(write, { path: "valid.json", content: '{"ready":true}' }, { env });
  expect(valid.content).toHaveLength(1);
  expect(valid.content[0]?.text).not.toContain("Syntax advisory");
  const changed = await runTool(
    edit,
    { path: "valid.json", oldText: "true", newText: "?" },
    { env },
  );
  expect(changed.isError).toBeFalsy();
  expect(changed.content.map(({ text }) => text).join("\n")).toContain("Invalid JSON.");
  expect(files["valid.json"]).toBe('{"ready":?}');
});

test("symbol outline and cross reference tools are discoverable and present their WorkLog details", async () => {
  const workspace = memoryWorkspace({
    "src/api.ts": "export function load() {}\n",
    "src/use.ts": 'import { load } from "./api";\nload();\n// load()\nconst text = "load()";\n',
    "tests/api.test.ts": "expect(load()).toBeDefined();\n",
    "ignored/other.ts": "load();\n",
    ".gitignore": "ignored/",
  });
  const tools = createWorkspaceTools(workspace, { maxWalkFiles: () => 10 });
  const outline = await runTool(
    tools.find(({ name }) => name === "symbol_outline")!,
    { path: "src/api.ts" },
  );
  expect(outline.content[0]?.text).toContain("1: function export function load()");
  const cross = await runTool(
    tools.find(({ name }) => name === "cross_ref")!,
    { symbol: "load" },
  );
  expect(cross.content[0]?.text?.split("\n")).toEqual([
    "src/use.ts:1 reference",
    "src/use.ts:2 call",
    "tests/api.test.ts:1 test call",
  ]);
  expect(DEFERRED_BUILTIN_TOOLS.has("symbol_outline")).toBe(true);
  expect(DEFERRED_BUILTIN_TOOLS.has("cross_ref")).toBe(true);
  expect(presentTool("symbol_outline", { path: "src/api.ts" })).toEqual({
    kind: "read",
    label: "Symbol outline",
    detail: "src/api.ts",
  });
  expect(presentTool("cross_ref", { symbol: "load" })).toEqual({
    kind: "search",
    label: "Cross references",
    detail: "load",
  });
});

test("glob applies root ignore rules and binary fallback before its paginated match cap", async () => {
  const ignored = ignoreMatcher("build/\n/root.txt\n*.tmp\n!good.tmp\nbuild/**\n!build/keep.ts");
  expect(["build/keep.ts", "root.txt", "nested/a.tmp"].map(ignored)).toEqual([true, true, true]);
  expect(["nested/root.txt", "good.tmp", "src/a.ts"].map(ignored)).toEqual([false, false, false]);
  const workspace = memoryWorkspace({
    ".gitignore": "build/",
    ".pungoe-shadow-ignore": "*.tmp",
    "build/a.ts": "",
    "asset.png": "",
    "junk.tmp": "",
    "a.ts": "",
    "b.ts": "",
    "opencode-seed.json": "",
  });
  const glob = createWorkspaceTools(workspace, { maxWalkFiles: () => 10 }).find(
    ({ name }) => name === "glob",
  )!;
  const pattern = "**/*.{ts,png,tmp,json}";
  const first = await runTool(glob, { pattern, limit: 1 });
  expect(first.content[0]?.text).toMatch(/^a\.ts\n.*offset=1/);
  const second = await runTool(glob, { pattern, limit: 1, offset: 1 });
  expect(second.content[0]?.text).toBe("b.ts");
  const all = await runTool(glob, { pattern, includeIgnored: true, includeBinary: true });
  expect(all.content[0]?.text?.split("\n")).toEqual([
    "a.ts",
    "asset.png",
    "b.ts",
    "build/a.ts",
    "junk.tmp",
  ]);
});

test("composer context mentions round trip without being mistaken for workspace paths", () => {
  const text = "@symbol @diff @logcat @terminal @src/file.ts example@diff";
  expect(splitUserText(text).filter(({ type }) => type === "context")).toEqual(
    ["symbol", "diff", "logcat", "terminal"].map((name) => ({ type: "context", name })),
  );
  expect(mentionedFilePaths(text)).toEqual(["src/file.ts"]);
});

test("lessons load safely, save to the workspace, and enter the bounded sovereign prefix", async () => {
  const files: Record<string, string> = {};
  const workspace = memoryWorkspace(files);
  expect(await loadLessons(workspace)).toEqual([]);
  files[".agents/lessons.json"] = "{";
  expect(await loadLessons(workspace)).toEqual([]);
  files[".agents/lessons.json"] = '[{"scope":"fixture"}]';
  expect(await loadLessons(workspace)).toEqual([]);
  const lesson = recordLesson([], {
    scope: "UI",
    symptom: "Stale position",
    fix: "Refresh the index",
  });
  const ledger = recordLesson(lesson, { scope: "Long", symptom: "Large", fix: "x".repeat(1_300) });
  await saveLessons(workspace, ledger);
  expect(await loadLessons(workspace)).toEqual(ledger);
  const formatted = formatLessonsForPrompt(ledger, 1_200);
  expect(formatted).toBe("- [UI] Stale position → Refresh the index (1 hit)");
  expect(await new SovereignPrefixReader(workspace).section()).toContain(
    `## Workspace lessons\n${formatted}`,
  );
});

const click = (button: HTMLElement) => act(() => button.click());
const button = (text: string) =>
  [...root.querySelectorAll("button")].find((item) => item.textContent === text)!;

test("Shadow Git timeline switches checkpoints, inspects details, and confirms rollback", async () => {
  const onInspect = vi.fn(async (id: string) => `${id} files changed`);
  const onRollback = vi.fn(async (_id: string) => {});
  await act(() =>
    render(
      h(ShadowGitTimeline, {
        checkpoints: [
          { id: "abc", label: "First", timestamp: 0 },
          { id: "def", label: "Second", timestamp: 1 },
        ],
        onInspect,
        onRollback,
      }),
      root,
    ),
  );
  await click(root.querySelector<HTMLButtonElement>('[aria-label="Inspect checkpoint Second"]')!);
  await vi.waitFor(() => expect(root.textContent).toContain("def files changed"));
  expect(onInspect).toHaveBeenLastCalledWith("def");
  await click(button("Rollback"));
  expect(onRollback).not.toHaveBeenCalled();
  await click(button("Confirm rollback"));
  expect(onRollback).toHaveBeenCalledWith("def");
});

test("skill cards show byte cost and toggle through their callback", async () => {
  const onToggle = vi.fn();
  await act(() =>
    render(
      h(SkillBrowser, {
        skills: [
          { name: "local-style", description: "Style preferences", bytes: 42, enabled: true },
        ],
        onToggle,
      }),
      root,
    ),
  );
  expect(root.textContent).toContain("42 B");
  const checkbox = root.querySelector("input")!;
  expect(checkbox.checked).toBe(true);
  await click(checkbox);
  expect(checkbox.checked).toBe(false);
  expect(onToggle).toHaveBeenCalledWith("local-style", false);
});

test("skill preferences apply across open chats and disable skill commands", async () => {
  const files = {
    ".agents/skills/fixture/SKILL.md":
      "---\nname: fixture\ndescription: Fixture skill\n---\nFixture body\n",
  };
  const { session } = await openSession(files);
  const { session: another } = await openSession(files);
  expect(another.snapshot.commands.some(({ name }) => name === "skill:fixture")).toBe(true);
  session.setSkillEnabled("fixture", false);
  expect(another.skillCards()).toEqual([
    { name: "fixture", description: "Fixture skill", bytes: 12, enabled: false },
  ]);
  expect(another.snapshot.commands.some(({ name }) => name === "skill:fixture")).toBe(false);
  await expect(another.invokeResource("skill:fixture", "")).rejects.toThrow(
    "Unknown skill command",
  );
  expect(localStorage.getItem("pungoe.disabled-skills:workspace")).toBe('["fixture"]');
  another.setSkillEnabled("fixture", true);
  expect(session.skillCards()[0]?.enabled).toBe(true);
});

test("prompt pack picker offers each preset and custom template exactly once", async () => {
  const onPick = vi.fn();
  await act(() => render(h(PromptPackPicker, { custom: ["plan", "triage"], onPick }), root));
  expect([...root.querySelectorAll("button")].map((item) => item.textContent)).toEqual([
    "/plan",
    "/god",
    "/audit",
    "/device",
    "/rollback",
    "/craft-skill",
    "/triage",
  ]);
  await click(button("/triage"));
  expect(onPick).toHaveBeenCalledWith("/triage");
});

test("resource loading discovers seeded Sovereign prompts and keeps project overrides", async () => {
  const root = "file:///global/agent-pungoe/prompts";
  vi.stubGlobal("DATA_STORAGE", "file:///global");
  vi.stubGlobal("acode", {
    joinUrl: (dir: string, path: string) => `${dir}/${path}`,
    fsOperation: (path: string) => ({
      lsDir: async () =>
        path === root
          ? ["plan", "god", "audit", "device", "rollback", "craft-skill"].map((name) => ({
              name: `${name}.md`,
              url: `${root}/${name}.md`,
              isFile: true,
              isDirectory: false,
            }))
          : [],
      readFile: async () => "Bundled prompt",
    }),
  });
  const workspace = memoryWorkspace({ ".agents/prompts/plan.md": "Project plan" });
  workspace.list = async (path) =>
    path === ".agents/prompts"
      ? [{ path: `${path}/plan.md`, name: "plan.md", isFile: true, isDirectory: false }]
      : [];
  const resources = await loadWorkspaceResources(workspace);
  expect(resources.promptTemplates.map(({ name }) => name).sort()).toEqual([
    "audit",
    "craft-skill",
    "device",
    "god",
    "plan",
    "rollback",
  ]);
  expect(resources.promptTemplates.find(({ name }) => name === "plan")?.content).toBe(
    "Project plan",
  );
});

function input(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  return act(() => {
    field.value = value;
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

test("memory editor searches all three files and saves the selected draft", async () => {
  const read = vi.fn(async (path: string) => (path === "TASTE.md" ? "code style" : ""));
  const save = vi.fn(async (_file: string, _text: string) => "disk" as const);
  await act(() => render(h(MemoryEditor, { read, save }), root));
  await vi.waitFor(() => expect(root.querySelector("textarea")).toBeTruthy());
  expect(read.mock.calls.flat()).toEqual(["MEMORY.md", "USER.md", "TASTE.md"]);
  await input(root.querySelector('input[type="search"]')!, "style");
  await click(button("TASTE.md • Match"));
  const editor = root.querySelector("textarea")!;
  expect(editor.value).toBe("code style");
  await click(button("Find next"));
  expect(editor.selectionStart).toBe(5);
  await input(editor, "code style updated");
  await click(button("Save"));
  expect(save).toHaveBeenCalledWith("TASTE.md", "code style updated");
  await vi.waitFor(() => expect(root.textContent).toContain("TASTE.md saved."));
});

test.each([
  ["symbol_outline", {}, "Read-Only", "read"],
  ["edit", {}, "Workspace Edit", "workspace"],
  ["device_app", { action: "disable" }, "Device Mutation", "device"],
  ["device_app", { action: "uninstall" }, "Destructive", "destructive"],
] as const)("approval panel displays the %s tier badge", async (toolName, args, label, tier) => {
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  await act(() =>
    render(
      h(ApprovalPanel, {
        approval: {
          id: toolName,
          toolName,
          args,
          title: "Confirm action",
          path: "",
          preview: "",
          resolve: vi.fn(),
        },
        onApprove: vi.fn(),
      }),
      root,
    ),
  );
  expect(root.querySelector(`.approval .risk-${tier}`)?.textContent).toBe(label);
});

test("diff scanner reports only count and finding metadata and clears pasted content", async () => {
  const fixture = "glpat-" + "fixture-only-1234567890";
  await act(() => render(h(DiffLeakScanner, {}), root));
  const field = root.querySelector("textarea")!;
  await input(field, `@@ -1 +1 @@\n-old\n+token=${fixture}`);
  await click(button("Scan Diff for Leaks"));
  expect(root.querySelector('[role="status"]')?.textContent).toBe("1 finding");
  expect(root.querySelector("li")?.textContent).toBe(
    "Line 3 · secret · Possible credential or token in an added line.",
  );
  expect(root.textContent).not.toContain(fixture);
  expect(field.value).toBe("");
  await input(field, "ordinary input");
  await click(button("Scan Diff for Leaks"));
  expect(root.querySelector('[role="status"]')?.textContent).toBe("0 findings");
});
