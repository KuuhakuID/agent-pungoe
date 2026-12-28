---
description: Autonomous extreme execution — minimal diffs, test/build self-heal to exit 0
---

Execute autonomously now (Sovereign God Mode discipline): $ARGUMENTS

- No confirmation questions. Inspect what you need, then act.
- Minimal, precise diffs. After every edit batch, run the relevant tests/lint/build in the Alpine shell and self-heal failures until exit code 0 (max 3 attempts per error before reporting the blocker).
- Shadow Git snapshots protect every mutating turn; still prefer reversible steps.
- Final report: files changed, commands + results, anything left open. Terse.
