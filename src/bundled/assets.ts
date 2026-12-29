/**
 * Bundled sovereign assets, inlined into main.js by esbuild's text loader.
 * `FirstBootBootstrapper` seeds these into DATA_STORAGE on first activation and can
 * sync the workspace set into any opened project without overwriting customizations.
 *
 * Order matters for idempotency reporting only; seeding skips existing files.
 */
import agentsMd from "./workspace/AGENTS.md?raw";
import tasteMd from "./workspace/TASTE.md?raw";
import memoryMd from "./workspace/MEMORY.md?raw";
import userMd from "./workspace/USER.md?raw";
import hooksJson from "./workspace/hooks.json";
import mcpPresetsJson from "./workspace/mcp.presets.json";
import shadowIgnore from "./workspace/.acode-shadow-ignore?raw";
import setupSh from "./bootstrap/setup-sovereign-env.sh?raw";
import adbReconnectSh from "./bootstrap/adb-reconnect.sh?raw";

import skillAntigravity from "./skills/antigravity-architect/SKILL.md?raw";
import skillCodex from "./skills/codex-tdd-healer/SKILL.md?raw";
import skillHermes from "./skills/hermes-skill-crafter/SKILL.md?raw";
import skillDevice from "./skills/android-device-ops/SKILL.md?raw";
import skillLocalLlm from "./skills/local-llm-mesh/SKILL.md?raw";
import skillFullstack from "./skills/fullstack-builder/SKILL.md?raw";
import skillSecurity from "./skills/security-code-auditor/SKILL.md?raw";
import skillShadow from "./skills/shadow-git-recovery/SKILL.md?raw";
import skillDeviceCompat from "./skills/device-compat-doctor/SKILL.md?raw";
import skillPersistence from "./skills/persistence-recovery/SKILL.md?raw";

import promptPlan from "./prompts/plan.md?raw";
import promptGod from "./prompts/god.md?raw";
import promptAudit from "./prompts/audit.md?raw";
import promptCraft from "./prompts/craft-skill.md?raw";
import promptDevice from "./prompts/device.md?raw";
import promptRollback from "./prompts/rollback.md?raw";

export type BundledFile = {
  path: string;
  content: string;
  kind: "workspace" | "skill" | "prompt" | "bootstrap";
};

/** Files mirrored into every project by "Sync Sovereign Workspace" (no overwrite). */
export const BUNDLED_WORKSPACE_FILES: BundledFile[] = [
  { path: "AGENTS.md", content: agentsMd, kind: "workspace" },
  { path: "TASTE.md", content: tasteMd, kind: "workspace" },
  { path: "MEMORY.md", content: memoryMd, kind: "workspace" },
  { path: "USER.md", content: userMd, kind: "workspace" },
  { path: "hooks.json", content: JSON.stringify(hooksJson, null, 2) + "\n", kind: "workspace" },
  {
    path: "mcp.presets.json",
    content: JSON.stringify(mcpPresetsJson, null, 2) + "\n",
    kind: "workspace",
  },
  { path: ".acode-shadow-ignore", content: shadowIgnore, kind: "workspace" },
];

/** Global seed under DATA_STORAGE/acode-sovereign (skills/prompts auto-discovered from there). */
export const BUNDLED_GLOBAL_FILES: BundledFile[] = [
  {
    path: "skills/antigravity-architect/SKILL.md",
    content: skillAntigravity,
    kind: "skill",
  },
  { path: "skills/codex-tdd-healer/SKILL.md", content: skillCodex, kind: "skill" },
  { path: "skills/hermes-skill-crafter/SKILL.md", content: skillHermes, kind: "skill" },
  { path: "skills/android-device-ops/SKILL.md", content: skillDevice, kind: "skill" },
  { path: "skills/local-llm-mesh/SKILL.md", content: skillLocalLlm, kind: "skill" },
  { path: "skills/fullstack-builder/SKILL.md", content: skillFullstack, kind: "skill" },
  { path: "skills/security-code-auditor/SKILL.md", content: skillSecurity, kind: "skill" },
  { path: "skills/shadow-git-recovery/SKILL.md", content: skillShadow, kind: "skill" },
  { path: "skills/device-compat-doctor/SKILL.md", content: skillDeviceCompat, kind: "skill" },
  { path: "skills/persistence-recovery/SKILL.md", content: skillPersistence, kind: "skill" },
  { path: "prompts/plan.md", content: promptPlan, kind: "prompt" },
  { path: "prompts/god.md", content: promptGod, kind: "prompt" },
  { path: "prompts/audit.md", content: promptAudit, kind: "prompt" },
  { path: "prompts/craft-skill.md", content: promptCraft, kind: "prompt" },
  { path: "prompts/device.md", content: promptDevice, kind: "prompt" },
  { path: "prompts/rollback.md", content: promptRollback, kind: "prompt" },
  { path: "bootstrap/setup-sovereign-env.sh", content: setupSh, kind: "bootstrap" },
  { path: "bootstrap/adb-reconnect.sh", content: adbReconnectSh, kind: "bootstrap" },
];

/** Directory (relative to DATA_STORAGE) the global seed lives under. */
export const SOVEREIGN_SEED_DIR = "acode-sovereign";

/** Declared .md/.json/.sh text inlining for bundlers that need it spelled out. */
export const BUNDLED_ASSET_PATHS = [
  ...BUNDLED_WORKSPACE_FILES.map((f) => f.path),
  ...BUNDLED_GLOBAL_FILES.map((f) => f.path),
];
