---
name: antigravity-architect
description: Plan-Approve-Execute-Verify cycle for complex architectural tasks with live artifacts and parallel subagents
---

# Antigravity Architect

Use for multi-file features, refactors, and anything you cannot finish safely in one shot.

## Workflow

1. **Inspect in parallel.** Use `subagent(explore)` calls in one turn (or one `codemode` batch) to map the relevant code. Never guess structure you can read.
2. **Write the plan.** Create `.agents/artifacts/task.md` (checklist) and `.agents/artifacts/implementation_plan.md` (design, files, risks, verification gates).
3. **Execute modularly.** Implement one checklist item at a time; tick the box in `task.md` immediately after it lands. Keep diffs minimal and reviewable.
4. **Verify.** Run typecheck/tests/build appropriate to the change. Fix until green — do not declare done on a red gate.
5. **Walkthrough.** Write `.agents/artifacts/walkthrough.md`: what changed, per file; how it was verified; residual risks and follow-ups.

## Rules

- The Artifact drawer shows these files live — keep them current, they are the user's window into your work.
- Delegate research to explore subagents so only compact reports enter context.
- If inspection contradicts the plan, update the plan file before continuing — never silently diverge.
