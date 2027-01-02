# 2.5.2

Bug Hunter live-device fix: treat transient invalid/empty provider completions and stream interruptions as recoverable instead of stopping immediately.

- **Recoverable invalid/empty completions**: `classifyRecoveryFailure()` (`RECOVERY_TRANSIENT`) and `planAutoRecovery()` now classify `"did not return a valid completion"`, `"empty completion"`, `"no choices"`, `"step interrupted"`, `"stream closed/ended/interrupted"`, `"connection lost"`, and upstream resets as `transient` so auto-recovery performs a bounded backoff retry instead of stopping with `unknown` (still respecting `hasSideEffects` and never replaying mutating turns).
- **Live-verified on `vivo V2158` Android 14**: OpenCode Bridge `v1.5.0` startup/health/diagnostics, `403` token guard, authenticated reset, non-stream rotation across `429` + `22s` fallback timeout (`transientRotations: 1`), `8.37s` SSE streaming, Bridge live tool call (`pwd && echo`), Adaption Labs `glm-5.3-flash` live tool call (`Listed folder`), Device Doctor (`887.7 ms` cold start, `Bridge ready`), and Usage & Health.

# 2.5.1

Stabilization release fixing upgrade migration, OpenCode Bridge streaming rotation, Pi-native Context Guard, tool-call repair, provisioning durability, and Android ZIP packaging.

- **Complete upgrade migration**: normalizes legacy provider IDs across `providerId`, `customEndpoints`, `customModels`, `roleModels`, `fallbackChains`, `keyPools`, `routeHealth`, and restored chats; migrates IndexedDB chat stores atomically in a single transaction with a completion marker and fallback when `indexedDB.databases()` is unavailable; preserves user-added global skills and prompts during seed migration.
- **Secret-store `keyPools` migration**: moves optional multi-key pools out of plaintext `localStorage` into the host secret store with automatic one-time migration.
- **OpenCode Bridge `v1.5.0`**: delays SSE header commitment until first meaningful output so the 22-second fallback probe timeout stays armed and rotates cleanly on stalls, `ECONNRESET`, and `"Step interrupted"`; classifies statusless runtime errors as retriable network failures instead of permanent `"shape"` errors; stops owned legacy workspace daemons safely on upgrade; unifies Bridge and CLI runtime paths under `.pungoe/opencode/`; authenticates health/preflight probes (detecting `403` `auth_mismatch`) and makes `resetOpenCodeBridgeHealth()` reload-safe; stops rejecting requests when external egress IP probes fail; tightens `region`/`outdated`/`network` regexes; measures TTFT and raises `SLOW_MODEL_MS` to `12_000`.
- **Pi-native Context Guard & tool-call repair**: caps `outputReserve` to 25% of the model context window and preserves a non-empty latest user prompt on `<=16K` models; tracks native Pi `toolCall` / `toolResult` / `toolCallId` pairs atomically with WorkLog receipts and Pi-valid elision markers; runs `repairToolArguments()` in `prepareArguments` before `pi-durable` validation and fixes `#schemaHint()` to inspect `RegistrySnapshot.tools()`.
- **Routing, provisioning & recovery UI**: preserves explicitly configured `opencode-zen` endpoints; surfaces real Bridge setup errors instead of misleading OpenRouter credential prompts; makes `provision.json` fail-honest with verified in-place rewrite and legacy fallback; preserves structured HTTP `status` / `retryAfterMs` / `resetAtMs` metadata in `runFailure.ts`; makes `Wait & Retry`, `Compact & Retry`, and `Resume` execute their true actions; disables Bridge reset while busy; syncs `state.model` on internal rotation; aligns `credentialRef` across `routeHealth` and clears Bridge quarantine on reset/egress change.
- **Packaging & hygiene**: uses POSIX forward slashes in `pack-zip.js` (fixing missing `locales/` extraction on Android when packaged on Windows), removes tracked `.commandcode/taste/taste.md`, fixes contradictory policy wording in `docs/ROUTE_RESILIENCE.md`, and parses optional `/models` context limits cleanly.

# 2.5.0

Original Agent Pungoe identity and provider provisioning.

- **100% Agent Pungoe namespace**: own identifiers no longer use the legacy name — tools `pungoe_ui`, `pungoe_settings`, `pungoe_update_settings`, `pungoe_commands`, `pungoe_run_command`, `pungoe_plugins`, `pungoe_guide`, `pungoe_bridge`; bridge headers `x-pungoe-*`; storage keys `agent-pungoe.*`; IndexedDB `agent-pungoe-chats`; workspace state `.pungoe/opencode`; checkpoints `.pungoe-shadow-git` / `.pungoe-shadow-ignore`; seed directory `agent-pungoe/`; source modules renamed (`pungoeTools`, `pungoeUi`, `pungoeGuide`, `pungoeSettingsCatalog`, `pungoeWorkspace`, `pungoeSelect`).
- **One-time data migration**: settings, sovereign settings, sponsor consent, global skill roots and the chat database are migrated from the legacy names; older transcripts' revert notes and the legacy shadow-git directory are still recognised. Per-chat task lists, per-turn edit snapshots and codemode documents created before 2.5.0 are not carried over (new turns create fresh ones).
- **Operator provisioning**: `provision.json` in the plugin data directory adds custom endpoints, stores API keys in the host secret store, selects the provider and default model, then rewrites the file without secrets. Failed entries stay pending with a redacted error; `provision.status.json` records the last apply.
- **Adaption Labs**: OpenAI-compatible custom endpoint (`https://api.prod.adaptionlabs.ai/api/v1`) with 9 catalog models; `deepseek-v4.1-flash-1017` is the default.
- **Per-model context limits**: custom endpoints read `contextWindow` / `maxTokens` from provisioned `/models` metadata so 1M-token models get a 1M-token budget; output stays capped at 16k per request.
- **Original assets & docs**: new banner, refreshed device screenshot, rewritten readme, development, contributing and security guides; legacy contributor metadata removed from `plugin.json`.
- **Namespace guard**: new tests fail the build if legacy own-brand tokens or non-original manifest fields reappear.

# 2.4.0

Route resilience: structured failure contract, shared route health, bridge preflight, and context guard.

- **Structured failure contract**: `classifyRecoveryFailure()` distinguishes free daily quota, transient 429/5xx/timeout, auth, region, context overflow, network, and bridge-not-ready. Reset/Retry-After timing is reported only when the provider actually supplied it. `RunFailureNotice` gains optional `providerId`, `modelId`, `failureKind`, `resetAtMs`, `retryAfterMs`, `bridgeReason`, and ordered `actions`.
- **Honest failure actions**: the error notice renders controller actions from the contract instead of regex-guessing 429s. A direct OpenCode Zen route never receives a bridge reset button; only the local bridge route can offer **Reset bridge health**. When a tool with possible side effects ran, transparent retry is replaced by **Resume**; nothing is re-executed twice.
- **Bridge preflight**: new `BridgeReadiness` codes (`ready`, `no_shell`, `no_node`, `no_cli`, `port_busy`, `auth_mismatch`, `version_mismatch`, `no_models`, `unreachable`) shared by auto-recovery, setup, and Device Doctor. Failed starts keep the original error and append the preflight cause. Foreign listeners on port 8781 are reported, never killed.
- **Shared route health**: local `kvStore`-persisted store keyed by profile + provider + model + non-reversible credential reference (200 entries, 7-day TTL, no prompts/keys/IPs). Free-quota quarantines until the reported reset or a 5-minute probation and never retries same-provider siblings; transient 429/5xx uses exponential backoff with jitter honoring Retry-After; success clears failures; reset is explicit.
- **Recovery guardrails**: one same-route transient retry then route change; shared quarantine filters fallback candidates; the bridge route is used only after preflight passes; BYOK stays opt-in (`autoFailoverToByok` default `false`); bridge startup stays single-flight through the existing per-root startup promise; no periodic paid probes.
- **Context guard**: real-token calibration helper, output reserve in the context plan, old large tool outputs summarized into receipts with WorkLog pointers, and tool-pair-safe pruning that never emits orphan tool results. Applied before provider send for main and subagent conversations.
- **Observability**: **Routes** section in the lazy Usage & Health panel (route, free/paid from provider metadata, status, last failure, next try, bridge reason, explicit reset); Device Doctor shows the same preflight; diagnostics report includes a redacted recovery/route summary. No new dashboard or database.
- **Settings defaults unchanged**: auto-heal and Zen→Bridge remain on; paid failover remains off.
- **Zen status fixes**: the live probe now wins over a stale 429 left in the transcript, so the OpenCode panel shows **Zen Ready** again after the limit clears; a generic 429 uses temporary rate-limit guidance while only an explicit `FreeUsageLimitError` gets the daily-quota text; bridge health also reports the slow-model count instead of implying none are usable.
- **Bridge-first routing**: with `autoSwitchZenToBridge` on (default) and a Terminal-backed workspace, sending a prompt prepares and uses the official OpenCode CLI bridge as the primary route before the direct Zen request, so an exhausted free limit no longer costs a failed first request. If bridge setup fails, the direct Zen route is kept and the existing auto-recovery still applies.
- **OpenCode Bridge replaces direct Zen**: fresh startups no longer auto-register the direct OpenCode Zen free provider, and the OpenCode panel and first-run tour now offer only the official OpenCode CLI bridge. Sending from the default unconfigured provider (or a legacy Zen route) in a Terminal-backed folder prepares and selects the bridge automatically; a legacy auto-created Zen endpoint is removed once the bridge is active. The old Zen module stays for backward compatibility and existing manual configuration.

# 2.3.0

Self-healing auto-recovery and UI hardening.

- **Self-Healing Auto-Recovery**: Adds opt-in auto-recovery settings (`autoHealErrors`, `autoSwitchZenToBridge`) for recoverable 403/429/5xx/context errors and Zen direct to Local Bridge switching using bounded, real recovery actions only — no quota bypass or request spoofing.
- **Authenticated Bridge Reset**: Removes unauthenticated `127.0.0.1:8781/v1/health/reset` fetch fallbacks from the Error Notice and Device Doctor reset actions; resets now go through the authenticated controller path and ask you to open a Terminal-backed folder when unavailable.
- **Auto-Recovery Activity**: Shows the bridge `autoRecoveries` counters and up to 5 recent redacted auto-recovery log entries in the Usage & Health tab.

# 2.2.1

- Forward `resetOpenCodeBridgeHealth()` through `AgentController` so both the ErrorNotice **Reset Cooldowns** button and the Device Doctor **Reset Cooldowns & Re-check Network** button pass `x-pungoe-bridge-token` and clear client failover state instead of hitting `403` when `OPENCODE_BRIDGE_TOKEN` is active.

# 2.2.0

Reliability and observability upgrade: **OpenCode Bridge v1.3.0** fixes network-switch cooldown handling, tracks per-network model health, adds diagnostics and error taxonomy, plus Unicode Context Guard, opt-in BYOK failover, a local Usage & Health dashboard, and Doctor v2.

- **Network-switch cooldown fix (Bugs #1-#4)**: Clears per-model cooldowns before `readyModels()` when the egress block changes, resets stale working-model and session state, increments `egressGeneration`, and returns `x-agent-pungoe-egress-gen` on chat responses.
- **OpenCode Bridge `v1.3.0`**: Hashes per-network egress blocks to a 16-hex SHA-256 key (`/32` IPv4, `/64` IPv6, raw IPs never exposed) and persists EWMA model health (`model-health.json`) with slow/failed/quarantined ranking, exponential quarantine backoff, `/v1/diagnostics`, preflight `level=ERROR` log filtering, and `BRIDGE_TOKEN`-guarded `POST /v1/health/reset`.
- **Unicode Context Guard**: Adds Unicode-aware token estimation (ASCII vs CJK/Indonesian/emoji), message and budget fitting that preserves the anchor and newest turns with an elision marker, single oversized tail-keep, proactive compaction checks, overflow detection, and bounded auto-resume guards.
- **Error Taxonomy + UTC reset countdown**: Classifies `region-blocked`, `client-outdated`, `auth-required`, `shape-rejected`, `context-overflow`, `network-offline`, and `rate-limit` errors with actionable advice, formats UTC reset countdowns, and gives OpenCode Zen specific 429/403/426/401 guidance.
- **Opt-in BYOK failover**: `buildFailoverChain` includes free BYOK routes automatically while paid routes remain behind `autoFailoverToByok` (default `false`).
- **Local Usage & Health dashboard**: Adds pure local usage analytics (24h/7d/30d/all windows, cache-hit rate, average tokens/sec, streaks, peak hour, and per-model breakdowns) alongside local model-health visibility.
- **Doctor v2**: Improves local diagnostics with clearer bridge, network-switch, model-health, and device-recovery checks.

# 2.1.3

Refines OpenCode fallback rotation timing and placeholder filtering (`vivo V2158` live verification).

- **OpenCode Bridge `v1.2.3`**: Widens fallback probe timeout from `15s` to `22s` (accommodates cold-start warm-up and Web Search turns) and treats `"(OpenCode finished with no text response)"` as empty during fallback rotation so healthy models keep answering cleanly.

# 2.1.2

Fixes empty fallback responses during OpenCode auto-rotation (live-verified on `vivo V2158` Android 14).

- **OpenCode Bridge `v1.2.2`**: Treats stalled/timed-out or empty fallback responses during model rotation as unhealthy, cools them down for `120s`, and continues rotating until a healthy free model returns a real response (e.g., skipping `big-pickle` 429, `deepseek-v4.1-flash-free` 429, and stalled `flint-v1.1-free` directly to `iceman-free`).

# 2.1.1

Live-device rotation hardening caught on `vivo V2158` Android 14.

- **OpenCode Bridge `v1.2.1` (Fast Fallback Probe Timeout)**: Adds a bounded `15s` probe timeout (`OPENCODE_ROTATE_PROBE_MS`) when auto-rotating across fallback models so hung/stalled free models (e.g. `flint-v1.1-free`) are cooled down for `120s` and skipped automatically instead of stalling rotation before healthy models like `iceman-free` can reply.
- **Setup Wizard command layout**: Gives copyable command rows clean flex spacing on narrow mobile screens.

# 2.1.0

Major reliability, performance, and flagship upgrade — smart OpenCode 429 auto-rotation, verified live Web Search on non-root Android 14, 10/10 self-healing skills, ~450 KB slimmer `main.js`, Live Dual-Model A/B Compare, and 1-Tap Setup Wizard.

- **OpenCode Bridge `v1.2.0` (Smart 429 Auto-Rotation & `firstAfterId` fix)**: Tracks per-model rate-limit cooldowns from `Retry-After` / `retryAfterMs`, automatically rotates transparently to healthy free models before failing (eliminating `"limit reached"` dead-ends when individual models hit hourly quotas), remembers `lastWorkingModel`, exposes `x-agent-pungoe-model` / `x-agent-pungoe-rotated-from` headers and `/health` cooldown counts, supports `x-opencode-no-rotate: 1` opt-out for fair A/B comparisons, and closes the `firstAfterId` window-overflow edge case.
- **Verified Live Web Search**: Confirmed live on non-root Android 14 (`vivo V2158`) with zero Web Search form aborts.
- **10/10 Self-Healing Bundled Skills**: `parseFrontmatter()` now strips UTF-8 BOM and leading blank lines; `FirstBootBootstrapper` exports `hasValidSkillFrontmatter()` and automatically repairs corrupted/legacy `skills/*/SKILL.md` files on upgrade.
- **~450 KB Slimmer `dist/main.js` & Adaptive Shadow Git**: Externalizes `@google/genai` into an on-demand `google-genai-api.js` sidecar (leaving Google Gemini 100% functional via Chrome 90 Blob URL fallback) and uses adaptive pre-tool wait/backoff in Shadow Git so slow Android PRoot storage never stalls edits.
- **Live Dual-Model `A/B Compare` & 1-Tap Non-Root `uid=2000` `Setup Wizard`**: Run real parallel text-only prompts across OpenCode Bridge or OpenAI-compatible custom endpoints with exact latency & token counts (`Pick A` / `Pick B` / `Merge`), and verify Bridge, ADB/Shizuku `uid=2000`, and post-reboot reconnect commands in one tap inside `Device Doctor`.
- **Dark-Mode `Snippet Vault` & English `MCP Preset Store`**: Added dark-mode mobile CSS rules for Snippet Vault, responsive mobile stacking for A/B Compare, Setup Wizard styles, and English descriptions in `mcp.presets.json`.

# 2.0.2

Live-device UI polish for the newly surfaced `Device Doctor` sidecar tabs (`vivo V2158` Android 14).

- **MCP Preset Store & Snippet Vault height fix**: Fixed nested `.oc-body` flex collapse inside `DeviceDoctorSheet` so preset cards and the snippet vault render at full height instead of collapsing to `0px`.
- **A/B Compare dark-mode button contrast**: Styled `Close`, `Pick A`, `Pick B`, and `Merge` buttons with theme-aware dark surfaces, borders, and crisp foreground contrast.
- **First-Run Tour card spacing**: Added clean flexbox header spacing between the tour title and step progress badge plus consistent card padding and action gaps.

# 2.0.1

Zero-abort OpenCode Bridge upgrade, Chrome 90 runtime hardening, newly surfaced sidecar superpowers, and open-source repository polish.

- **OpenCode Bridge `v1.1.0` — zero form aborts & zero stalls**: Automatically replies to OpenCode's one-time `websearch.provider` consent form (`choice: "allow"` / provider selection) so Web Search tasks never stop mid-run. Non-websearch interactive forms (`question`, `env-secret`, `mcp-elicitation`) are cleanly cancelled via `DELETE /api/session/:id/form/:formID` with guidance so the model continues in chat (with a 3-form anti-loop guard). Also fixes batch permission replies, expands `EDIT_ACTION` for read/search actions, recovers when long multi-tool turns scroll past the `limit=100` message window, adds `OPENCODE_BRIDGE_CHECK_EGRESS=0` opt-out, and standardizes bridge errors to English for accurate failover detection.
- **Sidecar superpowers surfaced (0 bytes added to `main.js`)**: Mounted **MCP Preset Store**, **Snippet Vault**, **A/B Compare**, and **First-Run Tour** as live tabs inside `DeviceDoctorSheet` (`sovereign-panels.js`).
- **Runtime & Chrome 90 WebView hardening**: Added `crypto.randomUUID` fallback and extended `structuredClone` fallback (`Date`, `RegExp`, `ArrayBuffer`, `DataView`, TypedArrays, `Map`, `Set`), capped abort/timeout cleanup waits in `terminalShell.ts` to 3 seconds, threaded `AbortSignal` into `opencode-cli.mjs` `bash` execution, added Blob URL fallback in `loadRuntimeScript` for restricted WebView builds, prevented useless same-provider failover loops on bridge free-limit responses, and cleaned up mixed-language runtime messages.
- **Open-source GitHub polish**: Promoted 1-click GitHub Release remote install + SHA-256 verification in `readme.md`, updated `CONTRIBUTING.md` and `.github/PULL_REQUEST_TEMPLATE.md`, and made optional Acode Store publishing non-blocking in CI so GitHub Releases always finish green.

# 2.0.0

Major milestone completing the full **110-feature Sovereign roadmap** (`FEATURES.md`) across lazy sidecar architecture, non-root Android tooling, smart routing, multi-agent autonomy, mobile UX, localization, security hardening, and release attestation.

- **Sidecar architecture & performance**: Offloaded `SovereignPanels`, `OpenCodePanel`, `SovereignSettingsSheet`, `ShadowGitTimeline`, `SkillBrowser`, `PromptPackPicker`, `MemoryEditor`, `ConflictResolver`, `WhatsNewCard`, `SnippetVault`, `McpPresetStore`, `FirstRunTour`, and `AbCompareModal` into lazy sidecars (`sovereign-panels.js`, `opencode-panel.js`, `settings-sheet.js`), added pre-warmed QuickJS worker pooling, `VirtualChatList`, `outputRingBuffer`, `sessionIndexDb`, `localAssetCache`, `ramProfile`, and `reports/bundle-report.json` profiling.
- **Core wiring & autonomy**: Wired `failoverChain` cooldowns, `contextFitter` budgets, post-write `syntaxCheck` advisories, `symbol_outline` & `cross_ref` tools, `.agents/lessons.json`, `ApprovalPanel` color-coded risk tiers, 1-tap `leakGuard` scanning, `PhaseBar` (`Plan -> Execute -> Verify`), `backgroundQueue`, `errorClassifier`, `subagentRoles`, `parallelFanout`, `tddHealer`, `reviewerGate`, `sessionBranch`, `specToPr`, `multiRepo`, `localScheduler`, and bounded `/goal` runner.
- **Non-root Android `uid=2000` suite**: Added exponential mDNS backoff, `shizukuProbe` (`API_V23` / Android 14 `chmod 400` DEX / TCP `5555` fallback), `scopedStorageBridge`, `apkPipeline`, sanitized `uiAutomator`, `thermalGuard`, `visualDiff`, `perfProfiler` (`gfxinfo`/`meminfo`), `intentTester`, and `docs/DEVICE_COMPATIBILITY.md`.
- **Smart routing, DevOps & memory**: Added `modelScoreboard`, `routeTaskModel`, BYOK `keyRotation`, opt-in LAN `localDiscovery` & `offlineGguf`, `budgetMeter`, `computeCacheStats`, `ModelCapabilityBadges`, `persistentShell`, `pkgHelper`, `previewServer`, `ghActions`, `releaseAssistant`, `sshProfiles`, `envDoctor`, `sandbox-presets.sh`, `skillHarvester`, `tasteBundle`, `sessionRecall`, `dynamicSkillLoader`, `skillRegistry`, `skillBenchmark`, `workspacePack`, `hybridSearch` (offline BM25), and optional standalone `companion/pungoe-companion.mjs` (outside `plugin.zip`).
- **Mobile IDE UX, localization & security**: Added `ThumbActionBar`, `WhatsNewCard`, `voiceInput`, `feedbackSignals`, OLED & WCAG AA high-contrast themes, `>= 720px` tablet/DeX split layout, markdown code block actions, redacted `sessionExporter`, swipe `gestures`, sidecar `i18n` packs (`en.json` + `id.json`), `hooks.json` v2 lifecycle events, `scripts/dev-mock.mjs` contributor harness, hardened `injectionFirewall` (Unicode tags, CSS concealment, malformed HTML attributes), optional fail-closed DNS pinning in `egressAudit`, `credentialVault`, Chrome 90 `diffViewRuntime` fix, `resilience250.test.ts` (150 new tests alongside `resilience100`), and SHA-256 release attestation (`plugin.zip.sha256`).

# 1.2.0

- Manage Android apps with `device_app`. Inspect packages and permissions, change app state, and get rollback commands where the previous state can be restored.
- Group repeated crashes and ANRs with `device_adb logcat_analyze`. Read structured battery, memory, and foreground activity data with `device_adb dumpsys_summary`.
- Read and update allowlisted `android_settings` presets with restore commands. See both Android management tools in WorkLog.
- Mark fetched page bodies and excerpts as untrusted data with prompt-injection boundary helpers.
- Add reusable modules for preflight syntax checks, diff leak detection, provider failover cooldowns, context fitting, structural symbol outlines, and a lessons ledger.
- Add MutationGate risk tiers for read, workspace, device, and destructive actions. Android app and settings changes follow the current approval mode.

# 1.1.0

- Redact credentials in outbound messages while preserving media and provider signatures.
- Show OpenCode Zen quota status and offer one-tap provider failover and local bridge repair.
- Check startup timing, bridge health, and ADB in Device Doctor, with Android OEM guides and a copyable workspace diagnostics report.
- Show clearer tool labels in WorkLog and shell portability tips in ADB output.

# 1.0.14

- Start new installs on OpenCode Zen free models with no Terminal, Node, CLI, or API key setup.
- Refresh the free catalog in the background and show guidance when Zen rate-limits requests.
- Choose Zen or the local OpenCode Bridge from the OpenCode panel.

# 1.0.13

- Added read-only `adb-reconnect.sh --doctor` diagnostics for non-root Android (fixed Toybox `awk` newline handling on real Android 14 devices).
- Added automated GitHub Release (`release.yml`) and shared Acode Store publishing (`publish.yml` with `workflow_call`).
- Added the 100-scenario deterministic resilience suite (`tests/resilience100.test.ts`, **100/100 passing** across 10 engineering categories).
- Updated README, banner, bundled workspace docs, and visible plugin titles (`Agent Pungoe`) to English with real device screenshots captured on Android 14 (non-root).

# 1.0.12

- Replaced the plugin icon with the official **Agent Pungoe** logo (256×256 PNG, under 50 KB for Acode Store).

# 1.0.11

- Added device compatibility and recovery skills, plus verified fallback guidance for authorized workspaces and Android labs.
- Kept cloud metadata IPs blocked with LAN unlock enabled and added 25 deterministic recovery contract tests.
- Added GitHub community guides and issue forms, scrubbed gateway examples, and enabled initial Acode Store submission through CI.

# 1.0.10

- Renamed the project to **Agent Pungoe** (`id.kuuhakuid.pungoe`) by KuuhakuID, hosted at [KuuhakuID/agent-pungoe](https://github.com/KuuhakuID/agent-pungoe).
- Recover non-root Android shell access after reboot through Wireless Debugging mDNS or Shizuku rish. `device_adb reconnect` and the bundled `adb-reconnect.sh --tcpip` can promote an authorized connection to TCP port 5555.

# 1.0.9

- OpenCode isolates chats by workspace, handles permission requests and pending forms, and interrupts cancelled runs. Private session exports stay out of the plugin.
- The work log shows live OpenCode tool calls with expandable commands, results and errors.
- Android device tools can connect to local ADB and run shell commands with the configured approval mode.

# 1.0.5

- Added: public-egress IP check before each prompt. If the IP changed (Wi-Fi/mobile switch), the bridge restarts OpenCode service and re-forks before asking, so stale provider connections cannot hang.
- Added: if there is no internet at all, return a clear `network` error immediately instead of waiting.
- Changed: a single OpenCode attempt is capped at 2 minutes; a stalled attempt restarts the service and retries once.

# 1.0.4

- Added: OpenCode bridge **self-healing** — a failed request restarts the OpenCode service, drops the stale session mapping, forks a fresh entitled session, and retries once. This covers switching Wi-Fi/mobile data and service restarts.
- Added: agent privilege rules in the system prompt — Alpine shell is root; Android `/data` is outside PRoot, so the agent must try the device bridge/ADB/Shizuku and finish accessible cleanup instead of stopping at “no access”.
- Added: retry rule — a failed tool/network call must be retried through another route before handing work back.

# 1.0.3

- Fixed: OpenCode refuses to fork a session with **zero messages** (“Cannot fork empty session”). The bundled seed now carries a minimal test exchange (`Reply with exactly OK` / `OK`) so it can be forked on a fresh install.

# 1.0.2

- Fixed: the bridge now **always prefers the bundled entitled seed** as the fork source, instead of an incidental succeeded session that may not carry the entitlement.
- Fixed: session-mapping cache is versioned; old mappings to non-fork/failed sessions are discarded, and any mapped session without a `fork` lineage or with `outcome: failed` is re-forked from the seed.

# 1.0.1

- Added: the OpenCode bridge auto-starts when the `opencode-pungoe` provider is active at boot, when it is selected, and right before sending a message — no Terminal/Panel tap needed.
- Fixed: after a service restart the bridge re-reads the rotated password/URL from the live state `service.json`; `/health` no longer waits on service discovery.

# 1.0.0

- Fixed: OpenCode free models now work for **new** Acode chats. The bridge discovers an existing `outcome: succeeded` free session (the desktop session works this way), or imports the bundled entitled seed session (`.pungoe/opencode/seed-session.json`), then **forks an empty child session** per Acode conversation. New sessions were being rejected with `provider.free-limit`; forks inherit the entitlement.
- The bridge waits for the prompt's own message ID instead of the automatic fork notice, so replies are read correctly.
- Service restarts are handled automatically (desktop `OPENCODE_CLIENT`, live state `service.json`, retry on fetch failure).

---

Earlier internal iterations before 1.0.10 are not part of this changelog.
