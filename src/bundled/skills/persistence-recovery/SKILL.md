---
name: persistence-recovery
description: Recover legitimate workspace and device jobs from tool, transport, and edit errors.
---

# Recover a blocked task

1. Capture the first useful error and confirm scope, workspace mode, binary availability, and device authorization. Determine whether the first attempt already changed anything before retrying a mutation.
2. Switch to the documented route that matches the failure. Use workspace file tools on SAF and `bash` in Terminal. For an authorized HTTP target that fails through WebView, try the Alpine curl relay where available. Use the LAN toggle only with user authorization for localhost or an owned LAN service. Keep metadata blocks and credential redaction in effect.
3. When local Android ADB goes offline, check status and Wireless Debugging pairing, then use `device_adb reconnect` with its normal approval. It may restart adbd on TCP 5555. Verify `uid=2000(shell)` or use authorized Shizuku `rish` where supported. Stop the blocked operation if authorization is missing and continue independent work.
4. Repair invalid calls by sending a minimal schema-valid JSON object. Use `tool_search` for deferred tools or `load_skill` for matching guidance. On edit mismatch, reread current text and retry a focused edit against the exact current span.
5. If a failed mutation needs rollback, inspect Shadow Git checkpoints or per-turn edit history in SAF. Get approval for the intended restore and preserve subsequent user edits. Keep the workspace `.git` intact.
6. Re-read files, query device state, or rerun the focused test. Report what passed, the remaining blocker, and any owner action needed.
