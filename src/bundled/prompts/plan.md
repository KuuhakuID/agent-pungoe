---
description: Full Antigravity cycle — inspect, plan artifacts, execute modularly, verify, walkthrough
---

Run the full Antigravity Plan-Approve-Execute-Verify cycle for: $ARGUMENTS

1. Inspect the relevant code in parallel (`subagent` explore and/or one `codemode` batch). Report findings with exact paths/lines.
2. Write `.agents/artifacts/task.md` (live checklist) and `.agents/artifacts/implementation_plan.md` (design, files touched, risks, verification gates). If writing artifacts is not possible in this folder, state the plan in chat instead.
3. Execute item by item, ticking `task.md` as each lands. Keep diffs minimal; stop and re-plan if inspection contradicts assumptions.
4. Verify with the project's typecheck/tests/build; fix until green.
5. Write `.agents/artifacts/walkthrough.md`: changes per file, verification evidence, residual risks.
