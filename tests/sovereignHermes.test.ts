import { describe, expect, it, vi } from "vitest";
import {
  MEMORY_BUDGET_CHARS,
  parseEntries,
  serializeEntries,
  USER_BUDGET_CHARS,
} from "../src/memory/hermesMemory";
import { parseHooksConfig, DEFAULT_HOOKS, HookEngine } from "../src/core/hookEngine";
import { renderSkillFile, skillPath } from "../src/memory/skillSynthesizer";
import { tokenizeQuery, scoreText, makeSnippet } from "../src/memory/sessionSearch";

describe("Hermes memory parsing", () => {
  it("parses § separated entries and plain files", () => {
    expect(parseEntries("")).toEqual([]);
    expect(parseEntries("single fact")).toEqual(["single fact"]);
    expect(parseEntries("one\n§\ntwo\n§\nthree")).toEqual(["one", "two", "three"]);
    expect(serializeEntries(["one", "two"])).toBe("one\n§\ntwo");
  });
  it("budgets match Hermes defaults", () => {
    expect(MEMORY_BUDGET_CHARS).toBe(2200);
    expect(USER_BUDGET_CHARS).toBe(1375);
  });
});

describe("HookEngine config", () => {
  it("parses valid config and drops malformed entries", () => {
    const cfg = parseHooksConfig({
      PreToolUse: [
        { name: "a", command: "echo hi" },
        { name: "b" },
        "junk",
        { name: "c", action: "internal:record_error_trace" },
      ],
      Bogus: [{ name: "x", command: "y" }],
    });
    expect(cfg.PreToolUse).toHaveLength(2);
    expect(cfg.Bogus).toBeUndefined();
  });
  it("bundled defaults cover all blueprint events", () => {
    expect(DEFAULT_HOOKS.OnSessionStart?.[0]?.action).toBe("internal:shadow_git_init");
    expect(DEFAULT_HOOKS.PostToolUse?.[0]?.matcher).toContain("edit");
    expect(DEFAULT_HOOKS.OnFinish?.[0]?.threshold_tool_calls).toBeDefined();
  });
  it("fires matcher-filtered shell hooks with substitution, swallows failures", async () => {
    const calls: string[] = [];
    const engine = new HookEngine(
      {
        PostToolUse: [
          { name: "fmt", matcher: "edit|write", command: "fmt {{file_path}}" },
          { name: "never", matcher: "read", command: "nope" },
        ],
      },
      {
        runShell: async (cmd) => {
          calls.push(cmd);
          return { exitCode: 0, output: "" };
        },
      },
    );
    await engine.fire("PostToolUse", { toolName: "edit", filePath: "a.ts" });
    expect(calls).toEqual(["fmt a.ts"]);
  });
  it("treats invalid regex matchers as literal alternatives", async () => {
    const runShell = vi.fn(async () => ({ exitCode: 0, output: "" }));
    const engine = new HookEngine(
      { PostToolUse: [{ name: "literal", matcher: "edit[ | write", command: "format" }] },
      { runShell },
    );
    await engine.fire("PostToolUse", { toolName: "read" });
    expect(runShell).not.toHaveBeenCalled();
    await engine.fire("PostToolUse", { toolName: "write" });
    expect(runShell).toHaveBeenCalledExactlyOnceWith("format");
  });

  it.each([
    [3, 3],
    [0, 0],
    [undefined, 6],
  ])("uses OnFinish threshold %s", async (threshold, expected) => {
    const seen: string[] = [];
    const onHint = vi.fn();
    const engine = new HookEngine(
      {
        OnFinish: [
          {
            name: "skill",
            action: "internal:evaluate_skill_extraction",
            threshold_tool_calls: threshold,
          },
        ],
      },
      { internal: async (a) => void seen.push(a), onHint },
    );
    await engine.fire("OnFinish", { toolCalls: expected - 1 });
    expect(seen).toEqual([]);
    const finish = engine.fire("OnFinish", { toolCalls: expected });
    expect(onHint).not.toHaveBeenCalled();
    await finish;
    expect(seen).toEqual(["internal:evaluate_skill_extraction"]);
    expect(onHint).toHaveBeenCalledOnce();
  });

  it("checks for local Prettier and formats only a successful edit with a path", async () => {
    const runShell = vi.fn(async (_command: string) => ({ exitCode: 1, output: "" }));
    const engine = new HookEngine(DEFAULT_HOOKS, { runShell });
    const edit = { toolName: "edit", filePath: "some file.ts" };
    await engine.fire("PostToolUse", edit);
    expect(runShell.mock.calls).toEqual([["test -x ./node_modules/.bin/prettier"]]);

    runShell.mockClear().mockResolvedValue({ exitCode: 0, output: "" });
    await engine.fire("PostToolUse", { ...edit, failed: true });
    await engine.fire("PostToolUse", { toolName: "edit" });
    expect(runShell).not.toHaveBeenCalled();
    await engine.fire("PostToolUse", edit);
    expect(runShell.mock.calls).toEqual([
      ["test -x ./node_modules/.bin/prettier"],
      ["./node_modules/.bin/prettier --write -- 'some file.ts'"],
    ]);
  });

  it("keeps the last 32 error traces in chronological order", async () => {
    const engine = new HookEngine(DEFAULT_HOOKS);
    for (let n = 0; n < 35; n++) {
      await engine.fire("OnError", { toolName: "edit", filePath: "a.ts", error: `failure ${n}` });
    }
    const traces = engine.errorTraces();
    expect(traces).toHaveLength(32);
    expect(traces[0]).toMatchObject({ toolName: "edit", filePath: "a.ts", error: "failure 3" });
    expect(traces.at(-1)?.error).toBe("failure 34");
    traces[0]!.error = "changed";
    expect(engine.errorTraces()[0]?.error).toBe("failure 3");
  });
});

describe("SkillSynthesizer rendering", () => {
  it("renders frontmatter + triggers and sanitizes path", () => {
    const out = renderSkillFile({
      name: "my-skill",
      description: "Use  when\nneeded",
      body: "steps",
      triggers: ["do x"],
    });
    expect(out).toContain("name: my-skill");
    expect(out).toContain("description: Use when needed");
    expect(out).toContain("- do x");
    expect(skillPath("my-skill")).toBe(".agents/skills/my-skill/SKILL.md");
  });
});

describe("session search helpers", () => {
  it("tokenizes and scores", () => {
    expect(tokenizeQuery("Hello, World! x")).toEqual(["hello", "world"]);
    const { score, at } = scoreText("hello world hello", ["hello"]);
    expect(score).toBe(2);
    expect(at).toBe(0);
    expect(makeSnippet("hello world hello", 0, 5)).toContain("hello");
  });
});
