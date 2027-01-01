/**
 * Hermes self-evolution tools: memory write, session full-text search, skill synthesis.
 *
 * Registered from `agentSession` alongside the upstream tool set. Memory writes persist
 * immediately to MEMORY.md/USER.md but only enter the prompt next session (frozen prefix).
 */
import { arr, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import type { ChatStore } from "../session/chatStore";
import { syncWorkspaceAssets } from "../bundled/FirstBootBootstrapper";
import type { PungoeWorkspace } from "../workspace/pungoeWorkspace";
import { HermesMemoryStore, type MemoryKind } from "./hermesMemory";
import { SESSION_SEARCH_TOOL_NAME, searchSessions } from "./sessionSearch";
import { SkillSynthesizer } from "./skillSynthesizer";

export type HermesToolDeps = {
  workspace: PungoeWorkspace;
  store: ChatStore;
  /** Notify the session prefix reader that a memory file changed. */
  onMemoryWrite?: (kind: MemoryKind) => void;
  /** Reload workspace resources after a skill write so it appears immediately. */
  reloadResources?: () => Promise<void>;
};

export function createHermesTools(deps: HermesToolDeps): ToolRegistration[] {
  const memory = new HermesMemoryStore(deps.workspace, deps.onMemoryWrite);
  const synthesizer = new SkillSynthesizer(deps.workspace);

  const memoryAdd = defineTool({
    name: "memory_add",
    description:
      "Add an entry to MEMORY.md (project facts) or USER.md (operator profile). Budgets: 2200/1375 chars.",
    parameters: obj({
      kind: oneOf(["memory", "user"], {
        description: "memory = environment/project, user = operator profile",
      }),
      text: str({ description: "One concise fact or preference" }),
    }),
    executionMode: "sequential",
    execute: async (args) => {
      const result = await memory.add(args.kind, args.text);
      return textResult(result.message, result.ok);
    },
  });

  const memoryReplace = defineTool({
    name: "memory_replace",
    description:
      "Replace the memory entry matching `old_text` (exact or substring) with `new_text`.",
    parameters: obj({
      kind: oneOf(["memory", "user"]),
      old_text: str({ description: "Text identifying the entry to replace" }),
      new_text: str({ description: "Replacement entry" }),
    }),
    executionMode: "sequential",
    execute: async (args) => {
      const result = await memory.replace(args.kind, args.old_text, args.new_text);
      return textResult(result.message, result.ok);
    },
  });

  const memoryRemove = defineTool({
    name: "memory_remove",
    description: "Remove the memory entry matching `text` (exact or substring).",
    parameters: obj({
      kind: oneOf(["memory", "user"]),
      text: str({ description: "Text identifying the entry to remove" }),
    }),
    executionMode: "sequential",
    execute: async (args) => {
      const result = await memory.remove(args.kind, args.text);
      return textResult(result.message, result.ok);
    },
  });

  const sessionSearch = defineTool({
    name: SESSION_SEARCH_TOOL_NAME,
    description: "Full-text search across past chats, ranked. Use read_session for full turns.",
    parameters: obj({
      query: str({ description: "Search terms" }),
      limit: opt(num({ description: "Max hits, default 10" })),
    }),
    executionMode: "parallel",
    replay: "safe",
    execute: async (args) => {
      const hits = await searchSessions(deps.store, args.query, args.limit ?? 10);
      if (!hits.length) return textResult(`No chats match "${args.query}".`);
      const lines = hits.map(
        (hit, i) =>
          `${i + 1}. [${hit.chatId}] ${hit.title} (${hit.workspace}) — score ${hit.score}\n   ${hit.snippet}`,
      );
      return textResult(
        `Found ${hits.length} chat(s) matching "${args.query}":\n\n${lines.join("\n\n")}`,
      );
    },
  });

  const skillCreate = defineTool({
    name: "skill_create",
    description: "Capture a repeatable workflow as .agents/skills/<name>/SKILL.md (no overwrite).",
    parameters: obj({
      name: str({ description: "Kebab-case skill name" }),
      description: str({ description: "One line: when to use this skill" }),
      body: str({ description: "The workflow: steps, commands, gotchas" }),
      triggers: opt(arr(str(), { description: "Phrases/situations that should invoke it" })),
    }),
    executionMode: "sequential",
    execute: async (args) => {
      const result = await synthesizer.create(args);
      if (result.ok) await deps.reloadResources?.().catch(() => undefined);
      return textResult(result.message, result.ok);
    },
  });

  const skillUpdate = defineTool({
    name: "skill_update",
    description: "Rewrite an existing project skill's body (and optionally its description).",
    parameters: obj({
      name: str({ description: "Existing kebab-case skill name" }),
      body: str({ description: "New skill body" }),
      description: opt(
        str({ description: "New one-line description; keeps the old one when omitted" }),
      ),
      triggers: opt(arr(str())),
    }),
    executionMode: "sequential",
    execute: async (args) => {
      const result = await synthesizer.update(args.name, args);
      if (result.ok) await deps.reloadResources?.().catch(() => undefined);
      return textResult(result.message, result.ok);
    },
  });

  const skillCurate = defineTool({
    name: "skill_curate",
    description:
      "List project skills in .agents/skills. Use to audit coverage before creating or updating.",
    parameters: obj({}),
    executionMode: "parallel",
    replay: "safe",
    execute: async () => {
      const names = await synthesizer.list();
      return textResult(
        names.length
          ? `Project skills (${names.length}): ${names.join(", ")}`
          : "No project skills yet.",
      );
    },
  });

  const syncWorkspace = defineTool({
    name: "sovereign_sync_workspace",
    description:
      "Copy bundled sovereign workspace files (AGENTS.md, TASTE.md, MEMORY.md, USER.md, hooks.json, mcp.presets.json, .pungoe-shadow-ignore) into this project. Never overwrites existing files.",
    parameters: obj({}),
    executionMode: "sequential",
    execute: async () => {
      const report = await syncWorkspaceAssets(deps.workspace);
      await deps.reloadResources?.().catch(() => undefined);
      return textResult(
        `Synced sovereign workspace: seeded [${report.seeded.join(", ") || "none"}], skipped existing [${report.skipped.join(", ") || "none"}].`,
      );
    },
  });

  return [
    memoryAdd,
    memoryReplace,
    memoryRemove,
    sessionSearch,
    skillCreate,
    skillUpdate,
    skillCurate,
    syncWorkspace,
  ];
}

function textResult(text: string, ok = true) {
  return {
    output: [{ type: "text" as const, text }],
    details: { operation: "hermes", ok },
  };
}
