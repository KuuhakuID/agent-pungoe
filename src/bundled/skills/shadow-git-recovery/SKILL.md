---
name: shadow-git-recovery
description: Recover workspace state after bad agent turns using Shadow Git checkpoints or per-turn edit snapshots
---

# Shadow Git Recovery

Use when a turn went wrong and the operator (or you, on request) wants the workspace back.

## Terminal folders (Shadow Git)

- Sovereign commits the worktree to the hidden `.pungoe-shadow-git` repo before every mutating turn; your own `.git` is untouched (shadow paths are in `.git/info/exclude`).
- Open **Rollback** in the Sovereign bar → checkpoint timeline → pick a snapshot → confirm restore (hard reset of the worktree to that commit).
- If asked to recover via tools instead: list with the shadow log script, restore the chosen checkpoint, then verify with `git status`-equivalent file reads. Warn the operator that uncommitted work after the checkpoint is lost.

## SAF/FTP/SFTP folders (no shell)

- No git available: the per-turn edit snapshots (EditsDoc) are the safety net. Rollback reverts that turn's file changes (conflicts are reported, nothing is forced silently).
- Moves/deletes/terminal effects are _not_ covered by per-turn snapshots — say so plainly.

## Rules

- Never restore without the operator choosing the checkpoint (except an explicitly requested `/rollback` flow with confirmation).
- After restore, tell the model-visible truth: summarize what state the workspace is in now.
