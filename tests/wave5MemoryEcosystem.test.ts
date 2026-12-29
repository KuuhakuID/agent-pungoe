// @vitest-environment happy-dom
import { existsSync, readFileSync } from "node:fs";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  DEFAULT_HOOKS,
  HookEngine,
  HOOK_EVENTS,
  V2_HOOK_EVENTS,
  parseHooksConfig,
} from "../src/core/hookEngine";
import {
  availableLocales,
  flattenLocalePack,
  getLocale,
  loadLocalePack,
  missingLocaleKeys,
  resetLocaleRegistry,
  setLocale,
  t,
  type LocalePack,
} from "../src/i18n";
import {
  buildDynamicSkillPrompt,
  parseSkillDocument,
  selectTriggeredSkills,
} from "../src/memory/dynamicSkillLoader";
import {
  buildRecallExcerpt,
  formatRecallMatches,
  recallSessions,
  redactRecallMatch,
} from "../src/memory/sessionRecall";
import {
  SKILL_FRONTMATTER_DELIMITER,
  SkillHarvester,
  proposeSkillDraft,
  saveSkillDraft,
  validateSkillFrontmatter,
} from "../src/memory/skillHarvester";
import {
  MAX_AGENTS_CHARS,
  MAX_TASTE_BUNDLE_CHARS,
  TASTE_BUNDLE_FOOTER,
  TASTE_BUNDLE_HEADER,
  parseTasteBundle,
  serializeTasteBundle,
} from "../src/memory/tasteBundle";
import {
  FIRST_RUN_TOUR_STORAGE_KEY,
  FirstRunTour,
  firstRunTourSteps,
  isFirstRunTourDone,
  markFirstRunTourDone,
  resetFirstRunTour,
} from "../src/ui/FirstRunTour";
import {
  McpPresetStore,
  filterMcpPresets,
  mcpPresetConfig,
  normalizeHealthResult,
  parseMcpPresetCards,
} from "../src/ui/McpPresetStore";
import {
  FirstRunTour as SidecarFirstRunTour,
  McpPresetStore as SidecarMcpPresetStore,
} from "../src/ui/sidecars/sovereignPanelsRuntime";

const root = document.createElement("div");
document.body.append(root);

afterEach(() => {
  act(() => render(null, root));
  root.replaceChildren();
  localStorage.clear();
  resetFirstRunTour();
  resetLocaleRegistry();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const SECRET = "sk-" + "SyntheticFixture".repeat(2);

describe("#78 Skill Harvester", () => {
  test("proposes a redacted, validated SKILL.md draft with all sections", () => {
    const draft = proposeSkillDraft({
      title: "Fix Gradle cache after SDK upgrade",
      triggers: ["gradle cache", "sdk upgrade"],
      commands: [`echo ${SECRET}`, "gradle --no-daemon assembleDebug"],
      pitfalls: ["Clear stale build caches before retrying"],
      verification: ["gradle assembleDebug passes", `Authorization: Bearer ${SECRET}`],
      steps: [{ command: "rm -rf ~/.gradle/caches", summary: "clear cache" }],
      verified: true,
    });
    expect(draft.name).toBe("fix-gradle-cache-after-sdk-upgrade");
    expect(draft.approved).toBe(false);
    expect(draft.verified).toBe(true);
    expect(draft.redacted).toBe(true);
    expect(draft.content).toBe(draft.markdown);
    expect(draft.markdown).toContain(`${SKILL_FRONTMATTER_DELIMITER}\nname: ${draft.name}`);
    expect(draft.markdown).toContain("## Triggers");
    expect(draft.markdown).toContain("## Commands");
    expect(draft.markdown).toContain("## Pitfalls");
    expect(draft.markdown).toContain("## Verification");
    expect(draft.markdown).toContain("gradle --no-daemon assembleDebug");
    expect(draft.markdown).toContain("rm -rf ~/.gradle/caches");
    expect(draft.markdown).not.toContain(SECRET);
    expect(draft.markdown).toContain("[REDACTED_API_KEY]");
    const validation = validateSkillFrontmatter(draft.markdown);
    expect(validation.valid).toBe(true);
    expect(validation.ok).toBe(true);
    expect(validation.errors).toEqual([]);
    expect(validation.frontmatter.name).toBe(draft.name);
  });

  test("validates frontmatter strictly and rejects malformed delimiters or fields", () => {
    const good = `---\nname: demo-skill\ndescription: Demo workflow\n---\n\n# Demo\n`;
    expect(validateSkillFrontmatter(good).valid).toBe(true);
    expect(validateSkillFrontmatter("no frontmatter").errors[0]).toContain("start with");
    expect(
      validateSkillFrontmatter("---\nname: demo-skill\ndescription: Demo\n# missing close").valid,
    ).toBe(false);
    expect(
      validateSkillFrontmatter("---\nname: Bad Name\ndescription: Demo\n---\nbody").valid,
    ).toBe(false);
    expect(validateSkillFrontmatter("---\nname: demo\ndescription: \n---\nbody").valid).toBe(false);
    expect(
      validateSkillFrontmatter("---\nname: demo\ndescription: Demo\nnot a pair\n---\nbody").valid,
    ).toBe(false);
    expect(
      validateSkillFrontmatter("---\nname: demo\nname: other\ndescription: Demo\n---\nbody").valid,
    ).toBe(false);
  });

  test("rejects unverified or empty workflows before drafting", () => {
    expect(() =>
      proposeSkillDraft({
        title: "Unverified fix",
        commands: ["npm test"],
        verification: ["tests pass"],
        verified: false,
      }),
    ).toThrow(/verified/i);
    expect(() =>
      proposeSkillDraft({
        title: "No commands",
        commands: [],
        verification: ["tests pass"],
        verified: true,
      }),
    ).toThrow(/command/i);
    expect(() =>
      proposeSkillDraft({
        title: "No verification",
        commands: ["npm test"],
      }),
    ).toThrow(/verification|verified/i);
  });

  test("saves only after explicit approved: true via injected writer", async () => {
    const draft = proposeSkillDraft({
      title: "Retry failing Android build",
      triggers: ["android build"],
      commands: ["gradle assembleDebug"],
      verification: ["BUILD SUCCESSFUL"],
      verified: true,
    });
    const writer = vi.fn();
    const harvester = new SkillHarvester(writer);
    const blocked = await harvester.save(draft);
    expect(blocked.ok).toBe(false);
    expect(blocked.saved).toBe(false);
    expect(writer).not.toHaveBeenCalled();
    expect(blocked.message).toMatch(/approved/i);

    const saved = await harvester.save(draft, { approved: true });
    expect(saved.ok).toBe(true);
    expect(saved.saved).toBe(true);
    expect(saved.path).toBe(".agents/skills/retry-failing-android-build/SKILL.md");
    expect(writer).toHaveBeenCalledExactlyOnceWith(saved.path, draft.markdown);

    const explicit = await saveSkillDraft({ ...draft, approved: true }, { writer });
    expect(explicit.ok).toBe(true);
    expect(writer).toHaveBeenCalledTimes(2);

    const failing = await saveSkillDraft(draft, {
      approved: true,
      writer: async () => {
        throw new Error(`disk full ${SECRET}`);
      },
    });
    expect(failing.ok).toBe(false);
    expect(failing.message).not.toContain(SECRET);
    expect(failing.message).toContain("[REDACTED_API_KEY]");
  });
});

describe("#80 Taste Bundle", () => {
  test("round-trips TASTE.md and AGENTS.md even with marker-like content and CRLF", () => {
    const taste = `# TASTE\n---\n${TASTE_BUNDLE_HEADER}\n<!-- file: AGENTS.md chars=999 -->\nconst x = 1;\n`;
    const agents = "# AGENTS\nUse `---` fences.\r\nFinal line without newline";
    const bundle = serializeTasteBundle({ taste, agents }, { redact: false });
    expect(bundle.startsWith(TASTE_BUNDLE_HEADER)).toBe(true);
    expect(bundle).toContain(`<!-- file: TASTE.md chars=${taste.length} -->`);
    expect(bundle.trimEnd().endsWith(TASTE_BUNDLE_FOOTER)).toBe(true);
    const parsed = parseTasteBundle(bundle);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.taste).toBe(taste);
      expect(parsed.agents).toBe(agents);
      expect(parsed.files["TASTE.md"]).toBe(taste);
      expect(parsed.files["AGENTS.md"]).toBe(agents);
      expect(parsed.bundle).toEqual({ taste, agents });
      expect(parsed.errors).toEqual([]);
    }
    const positional = serializeTasteBundle("plain taste", "plain agents", { redact: false });
    const parsedPositional = parseTasteBundle(positional);
    expect(parsedPositional.ok).toBe(true);
    if (parsedPositional.ok) {
      expect(parsedPositional.taste).toBe("plain taste");
      expect(parsedPositional.agents).toBe("plain agents");
    }
  });

  test("redacts secrets by default and supports opt-out and parse-time redaction", () => {
    const raw = serializeTasteBundle(
      { taste: `token=${SECRET}`, agents: "clean" },
      { redact: false },
    );
    expect(raw).toContain(SECRET);
    const redacted = serializeTasteBundle({ taste: `token=${SECRET}`, agents: "clean" });
    expect(redacted).not.toContain(SECRET);
    expect(redacted).toMatch(/\[REDACTED/);
    const parsed = parseTasteBundle(raw, { redact: true });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.redacted).toBe(true);
      expect(parsed.taste).not.toContain(SECRET);
      expect(parsed.taste).toMatch(/\[REDACTED/);
    }
  });

  test("enforces strict header delimiters and size caps", () => {
    const bundle = serializeTasteBundle({ taste: "a", agents: "b" });
    expect(parseTasteBundle("not a bundle").ok).toBe(false);
    expect(parseTasteBundle(bundle.replace(TASTE_BUNDLE_HEADER, "<!-- wrong -->")).ok).toBe(false);
    expect(parseTasteBundle(bundle.replace(TASTE_BUNDLE_FOOTER, "<!-- wrong -->")).ok).toBe(false);
    expect(parseTasteBundle(`${bundle}unexpected`).ok).toBe(false);
    expect(parseTasteBundle(bundle.slice(0, bundle.length - 30)).ok).toBe(false);
    const swapped = bundle
      .replace("TASTE.md", "__TMP__")
      .replace("AGENTS.md", "TASTE.md")
      .replace("__TMP__", "AGENTS.md");
    expect(parseTasteBundle(swapped).ok).toBe(false);
    expect(() =>
      serializeTasteBundle({ taste: "x".repeat(MAX_AGENTS_CHARS + 1), agents: "" }),
    ).toThrow(/exceeds/);
    expect(parseTasteBundle("x".repeat(MAX_TASTE_BUNDLE_CHARS + 1)).ok).toBe(false);
    const roundTrip = parseTasteBundle(bundle);
    expect(roundTrip.ok && roundTrip.taste === "a" && roundTrip.agents === "b").toBe(true);
  });
});

describe("#81 Session Recall", () => {
  const now = Date.UTC(2025, 0, 31);
  const day = 86_400_000;

  test("ranks full-text matches with recency decay and ignores unrelated transcripts", () => {
    const sessions = [
      {
        id: "old-shadow",
        title: "Shadow Git rollback",
        updatedAt: now - 60 * day,
        messages: [{ role: "user", text: "How do I rollback a bad edit with shadow git?" }],
      },
      {
        id: "new-shadow",
        title: "Shadow Git rollback",
        updatedAt: now - day,
        messages: [
          {
            role: "user",
            text: "How do I rollback a bad edit with shadow git? Use git restore.",
          },
        ],
      },
      {
        id: "unrelated",
        title: "Composer styling",
        updatedAt: now,
        messages: [{ role: "assistant", text: "Change the composer placeholder color." }],
      },
    ];
    const hits = recallSessions(sessions, "shadow git rollback", { now, limit: 5 });
    expect(hits.map((hit) => hit.sessionId)).toEqual(["new-shadow", "old-shadow"]);
    expect(hits[0]!.recencyFactor).toBeGreaterThan(hits[1]!.recencyFactor);
    expect(hits[0]!.score).toBeGreaterThan(hits[1]!.score);
    expect(hits[0]!.matchedTerms).toEqual(expect.arrayContaining(["shadow", "git", "rollback"]));
    expect(hits[0]!.highlightedSnippet).toContain("**shadow**");
    expect(hits[0]!.quote).toContain("> ");
    expect(hits[0]!.quote).toContain("Shadow Git rollback");
    expect(formatRecallMatches(hits)).toContain("new-shadow");
    expect(recallSessions(sessions, "", { now })).toEqual([]);
    expect(recallSessions(sessions, "shadow git", { now, limit: 1 })).toHaveLength(1);
  });

  test("returns bounded highlighted excerpts and respects role filters and secret redaction", () => {
    const longPrefix = "word ".repeat(150);
    const longText = `${longPrefix}needle in a long transcript ${"tail ".repeat(80)}`;
    const excerpt = buildRecallExcerpt(longText, ["needle"], 120);
    expect(excerpt.snippet.length).toBeLessThanOrEqual(130);
    expect(excerpt.snippet).toContain("needle");
    expect(excerpt.highlightedSnippet).toContain("**needle**");
    for (const highlight of excerpt.highlights) {
      expect(excerpt.snippet.slice(highlight.start, highlight.end).toLowerCase()).toBe(
        highlight.term,
      );
    }
    const session = {
      id: "s1",
      title: "Debug session",
      updatedAt: now,
      messages: [
        { role: "system", text: "needle only in system prompt" },
        { role: "user", text: `needle ${SECRET}` },
      ],
    };
    const assistantOnly = recallSessions([session], "needle", { now, roles: ["assistant"] });
    expect(assistantOnly).toEqual([]);
    const hits = recallSessions([session], "needle", { now });
    expect(hits).toHaveLength(1);
    expect(hits[0]!.messageIndex).toBe(1);
    expect(hits[0]!.role).toBe("user");
    const safe = redactRecallMatch(hits[0]!);
    expect(safe.snippet).not.toContain(SECRET);
    expect(safe.quote).not.toContain(SECRET);
    expect(safe.quote).toContain("[REDACTED_API_KEY]");
  });
});

describe("#82 Dynamic Skill Loader", () => {
  const skills = [
    {
      name: "shadow-git-recovery",
      content: `---\nname: shadow-git-recovery\ndescription: Recover edits using Shadow Git snapshots\ntriggers:\n  - shadow git\n  - rollback\n---\n# Shadow Git\nFULL-BODY-SHADOW-SECRET\n`,
    },
    {
      name: "android-device-ops",
      content: `---\nname: android-device-ops\ndescription: ADB commands for device debugging\ntriggers: [adb, logcat]\n---\n# Android\nFULL-BODY-ANDROID-SECRET\n`,
    },
    {
      name: "idle-skill",
      content: `---\nname: idle-skill\ndescription: Never selected for this prompt\ntriggers: [unrelated, zebra]\n---\n# Idle\nIDLE-FULL-BODY-SECRET\n`,
    },
  ];

  test("parses triggers from frontmatter and selects only matching skills", () => {
    const parsed = parseSkillDocument(skills[0]);
    expect(parsed.name).toBe("shadow-git-recovery");
    expect(parsed.triggers).toEqual(["shadow git", "rollback"]);
    const selected = selectTriggeredSkills(skills, "Please rollback my edit using shadow git");
    expect(selected.map((entry) => entry.skill.name)).toEqual(["shadow-git-recovery"]);
    expect(selected[0]!.matched).toEqual(expect.arrayContaining(["shadow git", "rollback"]));
    const bodyTrigger = parseSkillDocument(
      "---\nname: body-skill\ndescription: Body triggers\n---\n# Body\n## Triggers\n- deploy\n- release\n",
    );
    expect(bodyTrigger.triggers).toEqual(["deploy", "release"]);
  });

  test("builds a one-line idle index and injects full bodies only for matches", () => {
    const plan = buildDynamicSkillPrompt(skills, "Please rollback my edit using shadow git", {
      maxChars: 8_000,
    });
    expect(plan.activeNames).toEqual(["shadow-git-recovery"]);
    expect(plan.prompt).toContain("FULL-BODY-SHADOW-SECRET");
    expect(plan.prompt).not.toContain("FULL-BODY-ANDROID-SECRET");
    expect(plan.prompt).not.toContain("IDLE-FULL-BODY-SECRET");
    expect(plan.index).toContain("android-device-ops: ADB commands for device debugging");
    expect(plan.index).toContain("idle-skill: Never selected for this prompt");
    expect(plan.index).not.toContain("FULL-BODY");
    expect(plan.indexLines).toHaveLength(2);
    expect(plan.idleNames).toEqual(["android-device-ops", "idle-skill"]);
    expect(plan.chars).toBe(plan.prompt.length);
    expect(plan.prompt.length).toBeLessThanOrEqual(8_000);

    const unmatched = buildDynamicSkillPrompt(skills, "hello world");
    expect(unmatched.activeNames).toEqual([]);
    expect(unmatched.prompt).not.toContain("FULL-BODY");
    expect(unmatched.prompt).not.toContain("IDLE-FULL-BODY");
    expect(unmatched.indexLines).toHaveLength(3);
  });

  test("enforces the total character budget and reports truncation", () => {
    const tiny = buildDynamicSkillPrompt(skills, "shadow git rollback", { maxChars: 180 });
    expect(tiny.prompt.length).toBeLessThanOrEqual(180);
    expect(tiny.chars).toBe(tiny.prompt.length);
    expect(tiny.truncated).toBe(true);
    const zero = buildDynamicSkillPrompt(skills, "shadow git", { maxChars: 0 });
    expect(zero.prompt).toBe("");
    expect(zero.chars).toBe(0);
    expect(zero.truncated).toBe(true);
  });
});

describe("#103 MCP Preset Store", () => {
  test("parses bundled presets and filters by category and search", () => {
    const cards = parseMcpPresetCards();
    expect(cards.map((card) => card.id)).toEqual([
      "local-alpine-tools",
      "workstation-bridge",
      "droidspaces-worker",
    ]);
    expect(cards[0]!.category).toBe("local");
    expect(cards[1]!.category).toBe("network");
    expect(cards[1]!.transport).toBe("http");
    expect(mcpPresetConfig(cards[1])).toMatchObject({
      transport: "http",
      url: "http://192.168.1.100:8765/mcp",
      category: "network",
      enabled: false,
    });
    expect(filterMcpPresets(cards, "", "local").map((card) => card.id)).toEqual([
      "local-alpine-tools",
    ]);
    expect(filterMcpPresets(cards, "playwright", "all").map((card) => card.id)).toEqual([
      "workstation-bridge",
    ]);
    expect(filterMcpPresets(cards, "droidspaces", "network").map((card) => card.id)).toEqual([
      "droidspaces-worker",
    ]);
    expect(filterMcpPresets(cards, "no-such-server", "all")).toEqual([]);
    expect(normalizeHealthResult(true)).toEqual({ status: "online" });
    expect(normalizeHealthResult("offline")).toEqual({
      status: "offline",
      message: "offline",
    });
    expect(normalizeHealthResult({ ok: true, version: "1.2.3" })).toEqual({
      status: "online",
      message: "v1.2.3",
    });
  });

  test("renders cards, filters, install/configure callbacks and health ping", async () => {
    expect(SidecarMcpPresetStore).toBe(McpPresetStore);
    const onInstall = vi.fn();
    const onConfigure = vi.fn();
    const onHealthPing = vi.fn(async () => ({ ok: true, version: "2.0.0" }));
    const onToast = vi.fn();
    act(() =>
      render(h(SidecarMcpPresetStore, { onInstall, onConfigure, onHealthPing, onToast }), root),
    );
    expect(root.querySelectorAll(".mcp-preset-card")).toHaveLength(3);
    expect(root.textContent).toContain("workstation-bridge");

    const search = root.querySelector<HTMLInputElement>(".mcp-preset-search")!;
    act(() => {
      search.value = "playwright";
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(root.querySelectorAll(".mcp-preset-card")).toHaveLength(1);
    expect(root.querySelector(".mcp-preset-card")?.getAttribute("data-preset")).toBe(
      "workstation-bridge",
    );

    act(() => {
      search.value = "";
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => root.querySelector<HTMLButtonElement>('[data-category="local"]')!.click());
    expect(root.querySelectorAll(".mcp-preset-card")).toHaveLength(1);
    expect(root.querySelector(".mcp-preset-card")?.getAttribute("data-preset")).toBe(
      "local-alpine-tools",
    );
    act(() => root.querySelector<HTMLButtonElement>('[data-category="all"]')!.click());

    const findButton = (label: string) =>
      [
        ...root.querySelectorAll<HTMLButtonElement>('[data-preset="workstation-bridge"] button'),
      ].find((button) => button.textContent === label)!;
    const install = findButton("Install");
    await act(async () => {
      install.click();
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(onInstall).toHaveBeenCalledTimes(1));
    expect(onInstall.mock.calls[0]![0].id).toBe("workstation-bridge");
    expect(onInstall.mock.calls[0]![1]).toMatchObject({
      transport: "http",
      url: "http://192.168.1.100:8765/mcp",
    });
    await vi.waitFor(() => expect(onToast).toHaveBeenCalled());

    const configure = findButton("Configure");
    await act(async () => {
      configure.click();
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(onConfigure).toHaveBeenCalledTimes(1));

    const health = findButton("Check health");
    await act(async () => {
      health.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(onHealthPing).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => {
      const currentCard = root.querySelector<HTMLElement>('[data-preset="workstation-bridge"]')!;
      const badge = currentCard.querySelector<HTMLElement>(".mcp-health-badge")!;
      expect(badge.getAttribute("data-health")).toBe("online");
      expect(badge.textContent).toContain("Online");
      expect(badge.textContent).toContain("v2.0.0");
    });
  });
});

describe("#105 First Run Tour", () => {
  test("renders three skippable cards and persists completion in localStorage", async () => {
    expect(SidecarFirstRunTour).toBe(FirstRunTour);
    expect(firstRunTourSteps().map((step) => step.id)).toEqual([
      "opencode-zen",
      "non-root-uid-2000",
      "shadow-git",
    ]);
    const onDone = vi.fn();
    const onSkip = vi.fn();
    act(() => render(h(SidecarFirstRunTour, { onDone, onSkip }), root));
    expect(root.querySelector(".first-run-tour")).toBeTruthy();
    expect(root.textContent).toContain("OpenCode Zen Free is ready");
    expect(root.textContent).toContain("Step 1 of 3");

    act(() => root.querySelector<HTMLButtonElement>(".first-run-tour-next")!.click());
    expect(root.textContent).toContain("uid=2000");
    expect(root.querySelector(".first-run-tour")?.getAttribute("data-step")).toBe(
      "non-root-uid-2000",
    );

    act(() => root.querySelector<HTMLButtonElement>(".first-run-tour-back")!.click());
    expect(root.textContent).toContain("OpenCode Zen Free is ready");

    act(() => root.querySelector<HTMLButtonElement>(".first-run-tour-next")!.click());
    act(() => root.querySelector<HTMLButtonElement>(".first-run-tour-next")!.click());
    expect(root.textContent).toContain("Shadow Git undo safety");
    expect(root.querySelector(".first-run-tour")?.getAttribute("data-step")).toBe("shadow-git");

    act(() => root.querySelector<HTMLButtonElement>(".first-run-tour-done")!.click());
    expect(onDone).toHaveBeenCalledOnce();
    expect(onSkip).not.toHaveBeenCalled();
    expect(localStorage.getItem(FIRST_RUN_TOUR_STORAGE_KEY)).toBe("1");
    expect(isFirstRunTourDone()).toBe(true);

    // Remounting with the persisted flag shows nothing.
    act(() => render(null, root));
    act(() => render(h(SidecarFirstRunTour, { onDone, onSkip }), root));
    expect(root.querySelector(".first-run-tour")).toBeNull();

    // Skip also persists and is one-shot; force allows previewing again.
    resetFirstRunTour();
    act(() => render(null, root));
    act(() => render(h(SidecarFirstRunTour, { onDone, onSkip }), root));
    act(() => root.querySelector<HTMLButtonElement>(".first-run-tour-skip")!.click());
    expect(onSkip).toHaveBeenCalledOnce();
    expect(isFirstRunTourDone()).toBe(true);
    act(() => render(null, root));
    act(() => render(h(SidecarFirstRunTour, { onDone, onSkip }), root));
    expect(root.querySelector(".first-run-tour")).toBeNull();
    act(() => render(null, root));
    act(() => render(h(SidecarFirstRunTour, { force: true }), root));
    expect(root.querySelector(".first-run-tour")).toBeTruthy();
    expect(typeof markFirstRunTourDone).toBe("function");
  });
});

describe("#106 i18n EN/ID packs and loader", () => {
  const enPack = JSON.parse(readFileSync("src/i18n/locales/en.json", "utf8")) as LocalePack;
  const idPack = JSON.parse(readFileSync("src/i18n/locales/id.json", "utf8")) as LocalePack;

  test("English and Indonesian packs have key parity across all required groups", () => {
    const enFlat = flattenLocalePack(enPack);
    const idFlat = flattenLocalePack(idPack);
    expect(Object.keys(idFlat).sort()).toEqual(Object.keys(enFlat).sort());
    expect(missingLocaleKeys(idPack, enPack)).toEqual([]);
    for (const group of [
      "doctor",
      "opencode",
      "settings",
      "shadow_git",
      "skills",
      "memory",
      "tour",
      "approval",
      "composer",
    ]) {
      expect(Object.keys(enFlat).some((key) => key.startsWith(`${group}.`))).toBe(true);
      expect(Object.keys(idFlat).some((key) => key.startsWith(`${group}.`))).toBe(true);
    }
    const built = readFileSync("esbuild.config.mjs", "utf8");
    expect(built).toContain("src/i18n/locales");
    expect(built).toContain("dist/locales");
    if (existsSync("dist/locales/en.json") && existsSync("dist/locales/id.json")) {
      const distEn = JSON.parse(readFileSync("dist/locales/en.json", "utf8")) as LocalePack;
      const distId = JSON.parse(readFileSync("dist/locales/id.json", "utf8")) as LocalePack;
      expect(Object.keys(flattenLocalePack(distEn)).sort()).toEqual(Object.keys(enFlat).sort());
      expect(Object.keys(flattenLocalePack(distId)).sort()).toEqual(Object.keys(enFlat).sort());
    }
  });

  test("translates with params, switches locale, and falls back to English", async () => {
    expect(t("doctor.title")).toBe("Device Doctor");
    expect(t("tour.progress", { current: 2, total: 3 })).toBe("Step 2 of 3");
    expect(t("composer.tokens", { count: 42 })).toBe("42 tokens");
    expect(t("doctor.reportSaved", { path: "report.md" })).toBe("Diagnostics saved to report.md");
    expect(t("missing.key")).toBe("missing.key");

    expect(setLocale("id")).toBe("id");
    expect(getLocale()).toBe("id");
    expect(t("doctor.title")).toBe("Dokter Perangkat");
    expect(t("tour.progress", { current: 2, total: 3 })).toBe("Langkah 2 dari 3");
    expect(t("composer.tokens", { count: 42 })).toBe("42 token");

    const loader = vi.fn(async () => ({ doctor: { title: "Docteur" } }));
    const loaded = await loadLocalePack("fr", loader);
    expect(loader).toHaveBeenCalledOnce();
    expect(loaded.doctor).toMatchObject({ title: "Docteur" });
    expect(availableLocales()).toContain("fr");
    expect(setLocale("fr")).toBe("fr");
    expect(t("doctor.title")).toBe("Docteur");
    // Missing keys fall back to the English default pack.
    expect(t("opencode.title")).toBe("OpenCode");
    expect(t("doctor.refresh")).toBe("Refresh");

    await expect(loadLocalePack("de", () => "not json")).rejects.toThrow();
    await expect(loadLocalePack("de", () => ({ bad: 1 }))).rejects.toThrow(/Invalid locale pack/);
    setLocale("en");
    expect(t("doctor.title")).toBe("Device Doctor");
  });
});

describe("#107 HookEngine v2 lifecycle events", () => {
  test("parses v2 events alongside legacy events and stays backwards compatible", () => {
    expect(V2_HOOK_EVENTS).toEqual([
      "onSessionStart",
      "beforeTool",
      "afterEdit",
      "onVerifyFail",
      "onRelease",
    ]);
    expect(HOOK_EVENTS).toEqual(expect.arrayContaining([...V2_HOOK_EVENTS]));
    expect(DEFAULT_HOOKS.OnSessionStart?.[0]?.action).toBe("internal:shadow_git_init");
    const cfg = parseHooksConfig({
      onSessionStart: [{ name: "v2-start", command: "echo start" }],
      beforeTool: [{ name: "v2-before", matcher: "bash|edit", command: "echo before {{tool}}" }],
      afterEdit: [{ name: "v2-after", matcher: "edit|write", command: "echo after {{file_path}}" }],
      onVerifyFail: [{ name: "v2-fail", action: "internal:record_error_trace" }],
      onRelease: [{ name: "v2-release", command: "echo {{version}} {{tag}}" }],
      PreToolUse: [{ name: "legacy", command: "echo legacy" }],
      Bogus: [{ name: "x", command: "y" }],
    });
    expect(Object.keys(cfg).sort()).toEqual(
      [
        "PreToolUse",
        "afterEdit",
        "beforeTool",
        "onRelease",
        "onSessionStart",
        "onVerifyFail",
      ].sort(),
    );
    expect(cfg.Bogus).toBeUndefined();
  });

  test("aliases onSessionStart/beforeTool/afterEdit with legacy events and defaults", async () => {
    const calls: string[] = [];
    const actions: string[] = [];
    const engine = new HookEngine(
      {
        OnSessionStart: [{ name: "legacy-start", action: "internal:legacy_start" }],
        onSessionStart: [{ name: "v2-start", command: "echo v2-start" }],
        PreToolUse: [{ name: "legacy-before", command: "echo old {{tool}}" }],
        beforeTool: [{ name: "v2-before", command: "echo new {{tool}}" }],
        PostToolUse: [{ name: "legacy-fmt", matcher: "edit|write", command: "fmt {{file_path}}" }],
        afterEdit: [{ name: "v2-after", command: "after {{file_path}} {{tool}}" }],
      },
      {
        runShell: async (command) => {
          calls.push(command);
          return { exitCode: 0, output: "" };
        },
        internal: async (action) => {
          actions.push(action);
        },
      },
    );
    await engine.fire("onSessionStart");
    expect(actions).toEqual(["internal:legacy_start"]);
    expect(calls).toEqual(["echo v2-start"]);

    calls.length = 0;
    await engine.fire("beforeTool", { toolName: "edit" });
    expect(calls).toEqual(["echo new edit", "echo old edit"]);
    calls.length = 0;
    await engine.fire("PreToolUse", { toolName: "read" });
    expect(calls).toEqual(["echo old read", "echo new read"]);
    calls.length = 0;
    await engine.fire("beforeTool", { toolName: "edit" });
    expect(calls).toHaveLength(2);

    calls.length = 0;
    await engine.fire("afterEdit", { filePath: "some file.ts" });
    expect(calls).toEqual(["after 'some file.ts' edit", "fmt 'some file.ts'"]);
  });

  test("supports onVerifyFail diagnostics and onRelease substitution", async () => {
    const calls: string[] = [];
    const seen: { action: string; failed?: boolean; error?: string }[] = [];
    const engine = new HookEngine(
      {
        onVerifyFail: [
          { name: "verify-hook", action: "internal:verify_fail" },
          { name: "record-trace", action: "internal:record_error_trace" },
        ],
        onRelease: [{ name: "release-hook", command: "release {{version}} {{tag}} {{tool}}" }],
      },
      {
        runShell: async (command) => {
          calls.push(command);
          return { exitCode: 0, output: "" };
        },
        internal: async (action, ctx) => {
          seen.push({ action, failed: ctx.failed, error: ctx.error });
        },
      },
    );
    await engine.fire("onVerifyFail", {
      toolName: "bash",
      filePath: "a.ts",
      error: "tests failed",
    });
    expect(seen[0]).toMatchObject({ action: "internal:verify_fail", failed: true });
    expect(seen.some((entry) => entry.action === "internal:record_error_trace")).toBe(true);
    expect(engine.errorTraces()[0]).toMatchObject({
      toolName: "bash",
      filePath: "a.ts",
      error: "tests failed",
    });

    await engine.fire("onRelease", { version: "1.2.0", tag: "v1.2.0", toolName: "bump" });
    expect(calls).toEqual(["release 1.2.0 v1.2.0 bump"]);

    // Legacy OnError also feeds the v2 verify-fail hook via the alias family.
    seen.length = 0;
    await engine.fire("OnError", { toolName: "bash", error: "lint failed" });
    expect(seen.some((entry) => entry.action === "internal:verify_fail")).toBe(true);
    expect(seen.some((entry) => entry.action === "internal:verify_fail" && entry.failed)).toBe(
      true,
    );
  });
});
