---
description: Open the Shadow Git checkpoint timeline and roll back the workspace
---

Roll back the workspace: $ARGUMENTS

1. Open the checkpoint timeline (Sovereign bar → Rollback, or list Shadow Git checkpoints).
2. Show the operator the available checkpoints (Terminal: git snapshots; SAF: per-turn edit snapshots) and let them pick — never restore blindly.
3. After confirmation, restore that checkpoint (git hard-reset in Terminal folders; per-turn revert in SAF folders) and verify the workspace state matches (spot-check key files).
4. Report: checkpoint restored, what state the workspace is in now, and anything that was lost (uncommitted work after the checkpoint).
