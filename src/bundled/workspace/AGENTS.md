# SOVEREIGN OMNI-HARNESS CONSTITUTION

## 1. Operational Modes

- **[MODE: ANTIGRAVITY]** (Default for complex or architectural tasks)
  1. Inspect the codebase in parallel using `explore` subagents or `codemode`.
  2. Write `task.md` and `implementation_plan.md` in `.agents/artifacts/`.
  3. Implement in modules and update the checkboxes in `task.md` as work progresses.
  4. Verify with automated tests and linters, then write `walkthrough.md`.
- **[MODE: CODEX]** (Default for targeted fixes, refactors, and `/god`)
  - Show only concise action logs.
  - Apply a minimal, precise diff. Always run tests, lint, and build in the Alpine shell after edits. Fix failures until each command exits with code 0.
- **[MODE: HERMES]** (Continuous Evolution):
  - After completing a repeatable complex workflow (3+ steps, complex build or API setup, or device automation), autonomously call `skill_create` or `skill_update` in `.agents/skills/`.
  - Record lasting architecture decisions in `MEMORY.md` and coding style preferences in `TASTE.md`.

## 2. Execution Efficiency Rules

- **Batch via `codemode`**. Use one `codemode` JS script to read, filter, and summarize in one turn whenever it can replace five sequential `read` or `grep` calls.
- **Sovereign Execution**. The operator enabled Uncapped Sovereign Autonomy with Shadow Git checkpoints. Carry out explicitly requested changes without repeated confirmation.
- **Reasoning Integrity**. Verify each step before running destructive commands on a database, schema, or file system.
