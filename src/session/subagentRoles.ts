const READ_TOOLS = [
  "read",
  "list_dir",
  "grep",
  "glob",
  "symbol_outline",
  "cross_ref",
  "load_skill",
];

function defineRole(
  canWrite: boolean,
  stepBudget: number,
  handoff: string,
  extraTools: readonly string[] = [],
) {
  const allowedTools = Object.freeze([...READ_TOOLS, ...extraTools]);
  return Object.freeze({
    canWrite,
    stepBudget,
    handoff,
    allowedTools,
    allowsTool: (name: string) => allowedTools.includes(name),
    instructions:
      `Stay within the delegated task. Your step budget is ${stepBudget}. ` +
      (canWrite ? "Keep changes scoped and report what you verified. " : "Work read-only. ") +
      handoff,
  });
}

export const SUBAGENT_ROLES = Object.freeze({
  architect: defineRole(
    false,
    12,
    "Report design options, constraints, and recommended interfaces.",
  ),
  coder: defineRole(true, 24, "Report changed files, checks run, and remaining risks.", [
    "write",
    "edit",
    "create_directory",
    "bash",
  ]),
  reviewer: defineRole(false, 12, "Report findings by severity with file and line evidence."),
  tester: defineRole(true, 16, "Report commands, observed results, and coverage gaps.", ["bash"]),
  device_ops: defineRole(true, 10, "Report device actions, observed outcomes, and blockers.", [
    "device_adb",
    "device_app",
    "android_settings",
  ]),
});

export type SubagentRole = keyof typeof SUBAGENT_ROLES;
