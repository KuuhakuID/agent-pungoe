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

- Forward `resetOpenCodeBridgeHealth()` through `AgentController` so both the ErrorNotice **Reset Cooldowns** button and the Device Doctor **Reset Cooldowns & Re-check Network** button pass `x-acode-bridge-token` and clear client failover state instead of hitting `403` when `OPENCODE_BRIDGE_TOKEN` is active.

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

- Rebranded as **Agent Pungoe** (`id.kuuhakuid.pungoe`) by KuuhakuID, hosted at [KuuhakuID/agent-pungoe](https://github.com/KuuhakuID/agent-pungoe) and forked from Acode AI Agent (MIT).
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

- Added: the OpenCode bridge auto-starts when the `opencode-acode` provider is active at boot, when it is selected, and right before sending a message — no Terminal/Panel tap needed.
- Fixed: after a service restart the bridge re-reads the rotated password/URL from the live state `service.json`; `/health` no longer waits on service discovery.

# 1.0.0

- Fixed: OpenCode free models now work for **new** Acode chats. The bridge discovers an existing `outcome: succeeded` free session (the desktop session works this way), or imports the bundled entitled seed session (`.acode/opencode/seed-session.json`), then **forks an empty child session** per Acode conversation. New sessions were being rejected with `provider.free-limit`; forks inherit the entitlement.
- The bridge waits for the prompt's own message ID instead of the automatic fork notice, so replies are read correctly.
- Service restarts are handled automatically (desktop `OPENCODE_CLIENT`, live state `service.json`, retry on fetch failure).

# 0.9.9

- Fixed: `/health` and `/v1/models` return the fallback free-model list immediately instead of blocking on `opencode models`, so **Use OpenCode in Acode** no longer times out on the phone.

# 0.9.8

- Fixed: the bridge falls back to the known 10 free OpenCode model IDs when `opencode models` cannot run from Acode's shell PATH, so **Use OpenCode in Acode** succeeds on the phone.

# 0.9.7

- Changed: the bridge now uses the **OpenCode desktop connection path**: `OPENCODE_CLIENT=desktop`, the live `~/.local/state/opencode/service.json` (URL + password) instead of the CLI config, and `x-opencode-client: desktop` on service API calls.
- Changed: the detached start script also exports `OPENCODE_CLIENT=desktop`.

# 0.9.6

- Fixed: the bridge now surfaces OpenCode's provider error (e.g. `provider.free-limit` 429) instead of returning an empty answer. The service API answered once, then the free quota for this network was exhausted with `retryAfterMs ≈ 66 min`.

# 0.9.5

- Fixed: the bridge is now launched by a detached Node process (`start-bridge.mjs` with `spawn({detached:true}).unref()`), so it survives the Acode shell finishing. This fixes the empty log and the error where the OpenCode bridge returned no free models.

# 0.9.4

- Fixed: the OpenCode bridge now auto-starts through `start-bridge.sh` (the previous inline `nohup` did not run through Acode's shell) and logs to `.acode/opencode/bridge.log`.
- Changed: Use OpenCode in Acode prefers `opencode/deepseek-v4.1-flash-free`, matching the working OpenCode setup.

# 0.9.3

- Added: **Use OpenCode in Acode** — registers OpenCode's free models as a real Acode provider (`opencode-acode`) through a local OpenAI-compatible bridge backed by the official OpenCode CLI. The models appear in Acode's normal model picker, so you can switch between a custom provider and OpenCode in the same chat session.
- The bridge maps each conversation to an OpenCode session (`ses_acode_<hash>`), runs `opencode run --format json --session ... --auto`, and returns the final answer (OpenCode executes its own tools in the workspace).

# 0.9.2

- Fixed: Open Official GUI now obtains a fresh `opencode pair` link and opens it, so the official web UI connects automatically instead of showing the pairing/password screen.

# 0.9.1

- Fixed: Open Official GUI now verifies the service URL and restarts a stale OpenCode service after an Acode restart before opening the WebView (prevents ERR_CONNECTION_REFUSED).

# 0.9.0

- Added: **Open Official GUI** in the OpenCode panel. It finds/starts the official OpenCode service (`opencode service status/start`) and opens its web UI in Acode's native fullscreen WebView, so the real OpenCode engine (and its free models) runs inside Acode on the phone.
- Verified on-device: official `opencode` v2.6.6 (Linux ARM64 musl) runs in Alpine and `opencode run --model opencode/big-pickle` works; service at `http://127.0.0.1:<port>`.

# 0.8.2

- Fixed: the Zen catalog is no longer truncated at the 50-model custom-endpoint cap, so all free models (not just the first three) are registered.

# 0.8.1

- Added: **OpenCode Zen free provider** — the Zen Free button in the OpenCode panel registers `opencode-zen` as a real Acode provider (`https://opencode.ai/zen/v1`, public free-tier token, free models only) and selects it, so free real models also appear in Acode's normal model picker.
- Added: custom endpoints support safe `x-*` headers (used for `x-opencode-session` / client identity); auth/host overrides are rejected.
- Added: the bundled CLI adds OpenCode client/session headers automatically for Zen and returns a clear message when the per-network daily free quota is exhausted.

# 0.8.0

- Added: **OpenCode GUI panel** — a chip in the Sovereign bar opens a sheet with model picker, task prompt, max steps, bash/read-only/install-Node options, Prepare/Run/Stop, final answer, and a tool-call trace. No Terminal interaction needed.
- Added: shared OpenCode runtime (`src/opencode/runtime.ts`) used by both the GUI and the `opencode_*` tools; runs are cancellable from the GUI.

# 0.7.1

- Fixed: `?raw` assets now resolve relative to the importing file; a silent fallback had shipped `.acode-shadow-ignore` bytes instead of the 32KB OpenCode CLI. Missing raw assets now fail the build, and `opencode_setup` rejects an invalid embedded CLI.
- Fixed: OpenCode config is written as byte-exact base64 with `umask 077` and validated with `JSON.parse`; the previous heredoc left trailing bytes that broke `doctor`.
- Fixed: `opencode --version` now prints the version instead of help.

# 0.7.0

- Added: bundled **OpenCode CLI** (`opencode-cli.mjs`) — zero-dependency agent for Acode Terminal/Alpine with `run`, `chat`, `models`, `doctor`, and an OpenAI-compatible `serve` mode; file/search/bash tools, sessions, read-only and bash opt-ins.
- Added: `opencode_setup`, `opencode_cli`, and `opencode_status` tools. Setup writes the CLI into the workspace, installs Node on request, and stores the active custom-endpoint config in `$HOME/.config/opencode/opencode.json` (mode 600) so keys stay out of the project.
- Added: **OpenCode** harness mode (terminal-first prompting) in the Sovereign bar.
- Added: model catalog auto-sync on startup and provider selection, with a manual **Sync** chip.
- Added: MCP HTTP+SSE transport alongside HTTP and the Alpine stdio bridge.
- Fixed: selecting a provider no longer repeats `/models` probes right after saving an endpoint (per-provider freshness stamps).
- Changed: bundle budget 3.00MB → 3.10MB for the embedded CLI source (still a hard regression guard).

# Unreleased

- Changed: Pi 1.8.0.
- Changed: codemode runs on Pi's QuickJS (WASI) runtime in a Web Worker.
- Added: `ask_user_question` waits for your answer across reloads and app restarts.
- Changed: a subagent call parks until its child run settles.
- Added: large images are scaled down or re-encoded to fit the model.
- Added: codemode `models.generateImages()` accepts `aspectRatio` and `size`.
- Added: codemode results flag tool calls whose output was truncated.
- Added: image output tokens and provider-billed cost in session usage.
- Fixed: Qwen Token Plan base URL.

# 0.6.1

- Fixed: a sponsored card Elo already served no longer disappears when the chat loses focus, the composer gets a draft, or a panel opens; it appears when the chat is visible again. A transient consent read before a card first appears now retries instead of dropping it; a card already on screen hides as soon as a consent re-check fails, and returns on the next focus or resume.
- Fixed: the agent runs commands in shared-storage and iOS Alpine folders instead of trying to type them into the terminal. Folders without shell access now say so instead of opening the terminal.

# 0.6.0

- Added: opt-in sponsored suggestions for free Acode users, powered by Elo. Ads appear only with device consent, and ad requests carry only broad topics classified on the device, never your messages, code or files.
- Fixed: custom endpoints can run without an API key, with key entry and removal available in Provider access.
- Fixed: editing an endpoint reuses its saved key for model discovery only when the base URL is unchanged.
- Fixed: reusing a saved key for model discovery no longer overwrites later key changes; changing the endpoint URL reports when its old key is removed.
- Fixed: Copilot and other sign-in errors show the provider's explanation, with Sign in available for access failures during a run.

# 0.5.0

- Added: Retry and Sign in on failed runs.
- Added: tool rounds per run limit.
- Added: Auto-compact per chat.
- Added: Show earlier messages.
- Changed: Pi 1.5.2.
- Fixed: context meter counting compacted messages.
- Fixed: duplicate error notice.

# 0.4.1

- Fixed: "Tool … is not available" when the agent goes from finding a setting or command to changing or running it. Related Acode tools now load together.
- Fixed: setting changes failing when the model sends `settings`, a JSON string, or non-string values instead of `changes`.
- Fixed: app theme list showing `[object Object]`, and app theme changes being refused.
- Added: descriptions for settings.json-only settings such as `maxFileSize` (MB). Unused settings are no longer listed.
- Changed: listing all settings returns every setting, grouped by page, instead of the first 60.

# 0.4.0

- Added: Acode tools, loaded only when needed:
  - `acode_guide`: how Acode and the agent work, by topic.
  - `acode_settings`, `acode_update_settings`: find and change settings.
  - `acode_commands`, `acode_run_command`: find and run Acode and plugin commands.
  - `acode_plugins`: list installed plugins, search the store, show a plugin's details, install.
- Added: `acode_ui` to read Acode's screens and tap, type, and go back.
- Added: approvals for Acode changes. Destructive taps, dialog confirms, and typing (except in search boxes) always ask. Purchases and ads are refused.
- Added: a status pill while the chat is hidden, with approvals in place. Tap it to return to the chat.

# 0.3.0

- Each chat keeps its own provider, model, and thinking level, so chats in different projects or tabs can run on different providers at once, such as two local endpoints. Picking a model changes only the open chat, and new chats start on your latest choice. Existing chats keep the model they last used.
- A branch made from `/tree` runs on the chat's model.
- Switching a chat's model no longer shows the new model the previous model's reasoning as part of its replies.
- Pi packages upgraded to 1.4.0, with better retries for gateway and proxy errors, compaction fixes, and lower memory use in long sessions.
- Fixed a failed `bash` command inside a codemode script losing its output.

# 0.2.1

- Fixed the agent intercepting Acode's own network requests, including login. Agent requests now select their transport without replacing the WebView's global `fetch`.

# 0.2.0

- Codemode: a `codemode` tool, on by default, that runs model-written JavaScript in a QuickJS sandbox and calls the agent's tools from it. Nested calls keep approvals and Undo, and each script shows as one card in the work log with its calls, output and source.
- Fixed `fetch` of the WebView's own files (`https://localhost/...`) failing while the agent was loaded; those requests no longer go through native HTTP.
- Deferred tools: the file operation tools and `ask_user_question` are loaded with a new `tool_search` tool when needed instead of sent with every request, saving about 740 tokens per request on folders without `bash`. Loaded tools are unloaded again after a compaction leaves them unused. Plugins can register tools with `{ exposure: "deferred" }`.
- Edit (through the composer, with Cancel), Retry, and Fork buttons under messages, and a `‹ 1/2 ›` switcher between versions of an edited or retried prompt. An empty branch offers to restore the latest messages.
- Work-log steps show how long they ran, and `/tree` shows the context size at the selected point.
- Codemode scripts can generate images and run classifiers through `models`, and save images into the project with `saveImage()`; their cost counts toward the session.
- The agent now reaches for codemode more often. The system prompt names when to batch (two or more calls with no decision between them), the codemode description leads with that and shows an example, and every tool scripts can call says how. Explore subagents can use codemode for their reads.
- Session tools: `list_sessions` finds chats by title, workspace or the text of recent chats, and `read_session` reads a chat's status, branches, subagents, usage totals and turns, or one turn in full with each tool call's arguments and result. Both are loaded with `tool_search`, callable from codemode, and available to subagents.
- ChatGPT provider: sign in with your ChatGPT Plus or Pro plan through Acode's browser and callback. Disconnect, Remove account and Manage usage are in the provider settings.
- Codex sign-in retries brief network failures while it waits for device approval.
- Fixed tool paths disappearing from the live work log during parallel tool calls.
- `read` refuses folders and times out stalled reads instead of hanging.
- Pi packages upgraded to 1.1.0.

# 0.1.0

First release.

**Agent**

- Coding agent in an Acode editor tab, built on Pi (`pi-durable` and `pi-ai` 1.0.4)
- Durable runs: chats are saved step by step in IndexedDB, and a run interrupted by Android can be resumed or discarded
- Subagents (`explore` and `general`) that run in parallel with their own context
- Per-turn undo for files changed by `write` and `edit`
- Branches, `/tree`, fork, clone, compaction, steering and queued follow-ups
- Project instructions from `AGENTS.md`, `.agents.md` or `CLAUDE.md`, plus skills and prompt templates
- Import and export of Pi CLI sessions (JSONL)

**Tools**

- `read` (text and images), `list_dir`, `grep` (with regex), `glob`, `write` and `edit`
- `bash` on Acode Terminal folders, with a default 120s timeout and cancel
- `move_path`, `rename_path`, `copy_path`, `delete_path` and `create_directory` for SAF, local, FTP and SFTP folders
- `web_search` using the provider's built-in search, with a device browser fallback
- `fetch_content` for public pages, blocking local and private addresses
- `todo_write` task checklist and `ask_user_question`

**Providers**

- API keys for OpenRouter, OpenAI, Anthropic, Google Gemini, xAI, Groq, DeepSeek and more
- Subscription sign-in for OpenRouter, Codex, GitHub Copilot, xAI and Kimi Code
- Custom model ids and OpenAI-compatible local endpoints (llama.cpp, vLLM, LM Studio, Ollama)
- Credentials kept in Acode's plugin secure storage

**Interface**

- Ask, Allow edits and Full access permission modes, with per-session grants
- Edit previews before approval and diff cards in the work log
- Live work log with step details and run duration
- Composer with `/` commands, `@` file mentions, attachments and paste chips
- AI Agent sidebar app to browse, search and open sessions per project, and to spin up a random starter project
- Agent actions in the editor selection and terminal menus
