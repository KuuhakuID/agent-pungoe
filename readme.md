# Agent Pungoe

<p align="center">
  <img src="https://raw.githubusercontent.com/KuuhakuID/agent-pungoe/main/assets/banner.png" alt="Agent Pungoe — Omni-Harness AI Coding Agent for Non-Root Android & Acode" width="100%">
</p>

<p align="center">
  <a href="https://github.com/KuuhakuID/agent-pungoe/releases/latest"><img src="https://img.shields.io/github/v/release/KuuhakuID/agent-pungoe?style=flat-square" alt="Latest Release"></a>
  <a href="https://github.com/KuuhakuID/agent-pungoe/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/KuuhakuID/agent-pungoe/ci.yml?branch=main&style=flat-square&label=CI" alt="CI Status"></a>
  <a href="https://acode.app/plugin/id.kuuhakuid.pungoe"><img src="https://img.shields.io/badge/Acode%20Store-Agent%20Pungoe-3b82f6?style=flat-square" alt="Acode Store"></a>
  <a href="https://github.com/KuuhakuID/agent-pungoe/stargazers"><img src="https://img.shields.io/github/stars/KuuhakuID/agent-pungoe?style=flat-square" alt="GitHub Stars"></a>
  <a href="https://github.com/KuuhakuID/agent-pungoe/issues"><img src="https://img.shields.io/github/issues/KuuhakuID/agent-pungoe?style=flat-square" alt="GitHub Issues"></a>
  <a href="https://github.com/KuuhakuID/agent-pungoe/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-MIT-22c55e?style=flat-square" alt="MIT License"></a>
</p>

**Agent Pungoe** (`id.kuuhakuid.pungoe`) is an **Omni-Harness AI coding agent plugin for [Acode](https://acode.app)** built for **non-root Android developers** by **KuuhakuID**. It is an MIT-licensed fork of [Acode-Foundation/acode-ai-agent](https://github.com/Acode-Foundation/acode-ai-agent) — both plugins use separate IDs, so you can install them side by side.

**v2.2.0** ships **OpenCode Bridge v1.3.0** with the network-switch cooldown fix (Bugs #1-#4), per-network SHA-256 egress block hashes, persistent EWMA model health, `/v1/diagnostics`, and token-guarded health reset, plus **Unicode Context Guard**, expanded **Error Taxonomy** with UTC reset countdowns, opt-in **BYOK failover**, the local **Usage & Health dashboard**, **Doctor v2**, and all **110 roadmap features** with **250+ deterministic resilience tests**. See [FEATURES.md](FEATURES.md) for the full `#1`–`#110` status matrix and [docs/DEVICE_COMPATIBILITY.md](docs/DEVICE_COMPATIBILITY.md) for tested Android OEM notes.

### New in v2.2.0

- **OpenCode Bridge v1.3.0 — Network-Switch Cooldown Fix (Bugs #1-#4)**: clears model cooldowns before ready-model selection after an egress block change, resets stale working-model and session state, increments `egressGeneration`, and exposes `x-agent-pungoe-egress-gen` on chat responses.
- **Per-Network Egress Hash & Persistent EWMA Model Health**: normalizes IPv4 `/32` and IPv6 `/64` egress blocks to a 16-hex SHA-256 key without exposing raw IPs, persists EWMA health across restarts with slow/failed/quarantined ranking and exponential quarantine backoff, and adds `/v1/diagnostics`, preflight `level=ERROR` log filtering, and token-guarded `POST /v1/health/reset`.
- **Unicode Context Guard**: Unicode-aware token estimation for ASCII vs CJK/Indonesian/emoji, budget fitting that keeps the anchor and newest turns with an elision marker, single oversized tail-keep, proactive compaction, overflow detection, and bounded auto-resume.
- **Error Taxonomy + UTC Reset Countdown**: classifies `region-blocked`, `client-outdated`, `auth-required`, `shape-rejected`, `context-overflow`, `network-offline`, and `rate-limit` failures with UTC reset countdowns and OpenCode Zen 429/403/426/401 guidance.
- **Opt-In BYOK Failover**: paid BYOK routes join failover only when `autoFailoverToByok` is enabled (default `false`); free BYOK routes still join automatically.
- **Local Usage & Health Dashboard + Doctor v2**: local analytics cover 24h/7d/30d/all windows with cache-hit rate, average tokens/sec, streaks, peak hour, and per-model breakdowns; Doctor v2 adds clearer bridge, network-switch, model-health, and device-recovery diagnostics.

### Architecture

```mermaid
flowchart LR
  subgraph Phone["Non-Root Android Phone (Acode + WebView Chrome 90)"]
    UI["Agent Pungoe UI<br/>(main.js ~2.5 MB)"]
    SC["Lazy Sidecars<br/>sovereign-panels · opencode-panel · settings-sheet · google-genai-api"]
    UI -. on demand .-> SC
    UI --> SG["Shadow Git Checkpoints<br/>(.acode-shadow-git)"]
    UI --> HR["Hermes Memory & 10 Self-Healing Skills"]
  end
  subgraph PRoot["Alpine PRoot Sandbox"]
    BR["OpenCode Bridge v1.3.0 (:8781)<br/>Egress Hash · EWMA Health · Auto-Rotation"]
    MCP["MCP Bridge Daemon (:8780)"]
  end
  subgraph Device["Non-Root uid=2000 Shell"]
    ADB["Local ADB / Wireless Debugging / Shizuku rish"]
  end
  UI --> BR --> OC["OpenCode Free & Zen Models"]
  UI --> EXT["OpenRouter · Gemini · OpenAI · Custom LAN"]
  UI --> MCP
  UI --> ADB
```

> Real screenshots below were captured directly on a **non-root Android 14 device** running Agent Pungoe — status bar and navigation bar cropped only to remove personal notifications.

---

## Real Device Screenshots

<table>
  <tr>
    <td align="center">
      <img src="https://raw.githubusercontent.com/KuuhakuID/agent-pungoe/main/assets/screenshots/chat.png" alt="Agent Pungoe clean chat with Sovereign bar on Android 14" width="220"><br>
      <sub><b>Sovereign Bar &amp; New Chat</b><br>Modes, profiles, God toggle, Artifacts, Rollback, LAN &amp; OpenCode</sub>
    </td>
    <td align="center">
      <img src="https://raw.githubusercontent.com/KuuhakuID/agent-pungoe/main/assets/screenshots/worklog.png" alt="Agent Pungoe executing non-root ADB uid=2000 shell on Android 14" width="220"><br>
      <sub><b>Non-Root <code>uid=2000(shell)</code></b><br>Live Android 14 ADB execution with collapsible WorkLog</sub>
    </td>
    <td align="center">
      <img src="https://raw.githubusercontent.com/KuuhakuID/agent-pungoe/main/assets/screenshots/opencode.png" alt="Agent Pungoe OpenCode GUI panel on Android" width="220"><br>
      <sub><b>OpenCode GUI Panel</b><br>Bridge OpenCode free &amp; custom models straight into Acode</sub>
    </td>
  </tr>
</table>

<p align="center">
  <img src="https://raw.githubusercontent.com/KuuhakuID/agent-pungoe/main/assets/screenshots/installed-plugin.png" alt="Agent Pungoe installed in Acode Plugin Manager with official logo" width="260"><br>
  <sub><b>Official Agent Pungoe Logo</b> inside Acode's Installed Plugins manager</sub>
</p>

---

## Why Agent Pungoe for Android Non-Root?

Standard mobile AI plugins give up the moment Android restricts a path, a model outputs slightly broken JSON, or Wireless Debugging rotates its port after a reboot. **Agent Pungoe is engineered around how real non-root Android phones behave:**

| Capability                             | Standard Android Coding Agent                                 | **Agent Pungoe**                                                                                         |
| -------------------------------------- | ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| **Non-root device shell (`uid=2000`)** | Terminal PRoot only (cannot reach Android apps/settings)      | Local ADB (`127.0.0.1:5555`) + mDNS Wireless Debugging discovery + Shizuku `rish` fallback               |
| **Post-reboot recovery**               | Manual re-setup every restart                                 | Bundled `adb-reconnect.sh` (`--tcpip` & read-only `--doctor` diagnostics with OEM autostart tips)        |
| **OpenCode models on mobile**          | Desktop-only                                                  | **Zero-setup OpenCode Zen (Free)** auto-enabled on fresh install + optional local **CLI Bridge**         |
| **Live execution transparency**        | Opaque `[Tool: shell]` labels                                 | Collapsible **WorkLog** with live commands, exit codes, stdout/stderr, and errors                        |
| **Malformed tool-call recovery**       | Turn crashes on trailing comma / unclosed JSON / XML envelope | Automatic JSON/XML repair & schema-scoped type coercion before execution                                 |
| **Rollback & safety**                  | Manual undo only                                              | **Shadow Git** checkpoints (`.acode-shadow-git`) with 1-tap rollback, separate from project `.git`       |
| **Local/LAN lab access**               | Blocked by default                                            | Toggleable **LAN unlock + Alpine `curl` relay**, while cloud metadata hosts stay hard-blocked            |
| **Self-evolving skills & memory**      | Static prompt                                                 | **Hermes tools** (`memory_*`, FTS `session_search`, `skill_*`) + **10 bundled engineering skills**       |
| **Deterministic resilience tests**     | Usually unmeasured                                            | **250+ deterministic resilience tests** in `tests/resilience100.test.ts` + `tests/resilience250.test.ts` |

---

## 250+ Deterministic Resilience Tests ("Zero False-Refusal" Engineering Contract)

> **Honesty & scope note:** Many agents give up too quickly on **legitimate, safe, own-device tasks** — such as inspecting a non-root phone, recovering a disconnected ADB port, repairing malformed tool JSON, or checking a local lab endpoint. **"Zero false-refusal"** in Agent Pungoe means **high engineering persistence on authorized workspaces and local devices** — it does **not** bypass safety policies, illegal/harmful requests, or device authorization prompts.
>
> The 100 scenarios below are **real, deterministic Vitest tests** against Agent Pungoe's production modules (not mocked LLM marketing scores or fabricated percentages), and `tests/resilience250.test.ts` adds another **150+ deterministic tests** for a total of **250+ resilience tests**. Anyone can reproduce them locally with `npm test`.

| #   | Resilience Category (`tests/resilience100.test.ts`)                       |    Passed     | What It Verifies                                                                                                                                    |
| --- | ------------------------------------------------------------------------- | :-----------: | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Tool-call JSON/XML repair and coercion                                    |  **12 / 12**  | Trailing commas, unclosed braces/brackets, Markdown fences, `<tool_call>` XML envelopes, schema-scoped coercion, empty/irreparable safety           |
| 2   | Non-root Android `device_adb` recovery & fallback                         |  **12 / 12**  | Loopback `127.0.0.1:5555`, mDNS TLS fallback, Shizuku `rish` fallback, foreign-LAN skip during `reconnect`, unauthorized/missing-binary diagnostics |
| 3   | `MutationGate` permission precision & God Mode                            |  **10 / 10**  | `ask` / `allow-edits` / `full-access` enforcement, explicit God Mode opt-in, per-action confirmation for risky UI taps                              |
| 4   | SSRF LAN unlock & URL safety                                              |  **10 / 10**  | Private lab access only with LAN unlock; `169.254.169.254`, IPv4-mapped IPv6 metadata, and credentialed URLs always blocked                         |
| 5   | Shadow Git checkpoint & restore safety                                    |   **8 / 8**   | Valid POSIX shell syntax, strictly scoped to `.acode-shadow-git` (never mutates user `.git`), clean rollback script generation                      |
| 6   | Engineering persistence, safety boundaries & skill discovery              |  **12 / 12**  | Own-device persistence guidance, credential/authorization boundaries intact, all 10 bundled skills discovered via catalog                           |
| 7   | Workspace sandbox path traversal & URI rejection                          |  **10 / 10**  | Rejects `..`, absolute paths, URI schemes, backslashes, and null bytes across workspace tools                                                       |
| 8   | `adb-reconnect.sh` `--doctor` & mDNS validation                           |  **10 / 10**  | Real POSIX `sh` execution checks, invalid flag usage, Toybox/awk-safe validation, loopback ordering, read-only diagnostics                          |
| 9   | OpenCode & custom endpoint header safety                                  |   **8 / 8**   | Safe `x-*` custom headers, blocks `authorization`/`host` override leaks, config & bridge isolation                                                  |
| 10  | Provider & UI compatibility with Chrome 90                                |   **8 / 8**   | No `.at(-1)` regressions in `src/ui/`, strict bundle budget guard (`< 3,100,000` bytes), portable WebView safety                                    |
|     | **Total (reproducible via `npx vitest run tests/resilience100.test.ts`)** | **100 / 100** | **Plus 250 deterministic resilience tests across `resilience100` + `resilience250`; full repo suite: 1,783 tests across 107 files**                 |

---

## Install

### Option 1 — GitHub Releases (1-Click Remote URL, Recommended)

In Acode, go to **Settings → Plugins → + → REMOTE** and paste:

```text
https://github.com/KuuhakuID/agent-pungoe/releases/latest/download/plugin.zip
```

Verify the download against the published SHA-256 checksum before installing:

```text
https://github.com/KuuhakuID/agent-pungoe/releases/latest/download/plugin.zip.sha256
```

```bash
sha256sum plugin.zip
cat plugin.zip.sha256
```

The two values must match. On Android, the bundled Toybox `sha256sum` works in the Alpine Terminal.

### Option 2 — Acode Plugin Store (Optional)

Open **Settings → Plugins**, search for **Agent Pungoe**, or visit:

- [acode.app/plugin/id.kuuhakuid.pungoe](https://acode.app/plugin/id.kuuhakuid.pungoe)

Acode Store publishing is optional and non-blocking: if the store upload fails, the GitHub Release still succeeds.

### Option 3 — Local Build

```bash
npm ci
npm run build
```

Then transfer `plugin.zip` to your phone and pick **Settings → Plugins → + → LOCAL**.

---

## Non-Root Android Setup & Post-Reboot Diagnostics

Agent Pungoe runs Android commands safely as non-root `uid=2000(shell)` — your banking apps, Play Integrity, and DRM stay completely untouched.

### Check Your Device with `--doctor`

Run the bundled read-only diagnostic script inside Acode's Alpine Terminal (or directly over `adb shell`):

```sh
sh ~/.sovereign/adb-reconnect.sh --doctor
```

It prints a sanitized health check covering runtime arch/kernel, Alpine/PRoot detection, `adb` availability, `127.0.0.1:5555` shell status, validated own-host mDNS endpoint count, Shizuku/rish readiness (including Android 14+ read-only `.dex` check), Doze whitelist & `RUN_ANY_IN_BACKGROUND` appops, and **OEM-specific autostart tips** (vivo/iQOO, Xiaomi/Redmi/POCO, OPPO/Realme/OnePlus, Samsung, Google Pixel).

### Recover After a Reboot

```sh
sh ~/.sovereign/adb-reconnect.sh --tcpip
```

Order of recovery routes:

1. Existing local ADB (`127.0.0.1:5555`) verified as `uid=2000(shell)`.
2. Wireless Debugging mDNS (`_adb-tls-connect._tcp`) on the device's own interface — foreign LAN IPs are skipped during `reconnect`, and `--tcpip` promotes the connection back to TCP port `5555`.
3. Authorized Shizuku `rish` fallback (with `RISH_APPLICATION_ID` defaulting to `com.foxdebug.acode`).

For best post-reboot resilience, enable **Start on boot** inside Shizuku and disable battery optimization / enable Autostart for both Shizuku and Acode in your OEM settings.

---

## Key Features

### Sovereign Omni-Harness Additions

- **Route Resilience (v2.4.0)**: A structured failure contract (`classifyRecoveryFailure` + ordered `RunFailureNotice.actions`) replaces regex-guessing in the error notice. Direct OpenCode Zen failures now show the real cause with **Try another route**, **Set up bridge**, or **Wait and retry** — never a bridge reset button; only the local bridge route offers **Reset bridge health**. Shared local route health (profile + provider + model + opaque credential reference, 200 entries, 7-day TTL) tracks failures/quarantine, stops sibling retries on a free daily quota, honors Retry-After, and exposes **Routes** in Usage & Health. Bridge preflight explains `no_shell`/`no_node`/`no_cli`/`port_busy`/`auth_mismatch`/`version_mismatch`/`no_models`/`unreachable` and never kills foreign processes. Context guard now summarizes old large tool outputs into WorkLog receipts and prunes tool pairs atomically for main and subagent requests. Paid failover remains opt-in; nothing bypasses quotas or spoofs identities.
- **Self-Healing Auto-Recovery (v2.3.0)**: Optional `autoHealErrors` (recoverable 403/429/5xx/context errors) and `autoSwitchZenToBridge` (Zen direct to Local Bridge) settings drive bounded, real recovery actions — network re-checks, model rotation, context compaction, transient backoff, and service restarts — with a redacted activity log and counters in Usage & Health. It never bypasses quotas or spoofs requests.
- **Sovereign Bar & Modes**: Quick switches for **Antigravity**, **Codex**, **OpenCode (`OC`)**, **Hermes**, and **God Mode** (default OFF; opt-in approval bypass including destructive `acode_ui` taps).
- **Subagents**: Configurable turn budget (default `200`, `0` = unlimited) and optional recursive delegation (depth ≤ 4) in God Mode with role routing (`explore` → worker, `general` → coder).
- **LAN Unlock + Alpine Relay**: Lets `fetch_content` reach localhost and private lab endpoints when toggled ON, automatically falling back to Alpine `curl` if WebView fetch fails. Cloud metadata endpoints (`169.254.169.254`, IPv4-mapped IPv6 metadata, `metadata.google.internal`) remain blocked unconditionally.
- **Shadow Git Checkpoints**: Snapshots `.acode-shadow-git` before mutating Terminal turns with 1-tap rollback from the timeline without altering your project's real `.git` history.
- **Interleaved Thinking & Prompt Cache Lock**: Verbatim `reasoning_content` replay (DeepSeek-style `<think>` splitting) and static prefix pinning to preserve provider KV-cache across memory updates.
- **Role Router & Profile Isolation**: `architect` / `coder` / `worker` / `vision` role models, fallback chains (`429` / `5xx` / timeout), multi-key pools, and strict **Official / Proxy / Local** isolation so official credentials never pass through third-party proxies.
- **Auto-Sync Model Catalog**: Merges newly published models from active `GET /v1/models` endpoints on boot and provider selection (6-hour throttle; manual **Sync** chip on the Sovereign bar).
- **MCP Omni-Client**: HTTP/LAN, legacy HTTP+SSE transport, and an **Alpine stdio bridge daemon** (`127.0.0.1:8780`) exposing deferred `mcp_list_tools` and `mcp_call` tools.
- **Automatic OpenCode Bridge GUI Panel**: Agent Pungoe now uses the official **OpenCode CLI Bridge** as its default OpenCode route on Terminal-backed folders. Sending a prompt from a fresh default provider (or a legacy direct-Zen setup) prepares and selects the bridge automatically; the OpenCode panel and first-run tour offer only the bridge. The bridge adds network-switch cooldown recovery, per-network SHA-256 egress hashes, persistent EWMA model health, `/v1/diagnostics`, token-guarded health reset, automatic Web Search form handling, and clean non-blocking recovery for interactive forms. Direct OpenCode Zen is no longer auto-registered or offered in the UI; its module remains for backward compatibility.
- **Lifecycle Hooks & Zero-Setup Seed**: Ships `AGENTS.md`, `TASTE.md`, `MEMORY.md`, `USER.md`, `hooks.json`, `mcp.presets.json`, `.acode-shadow-ignore`, **10 bundled skills**, **6 prompt templates** (`/plan`, `/god`, `/audit`, `/craft-skill`, `/device`, `/rollback`), `setup-sovereign-env.sh`, and `adb-reconnect.sh`.

### Bundled Skills (10)

`android-device-ops` · `antigravity-architect` · `codex-tdd-healer` · `device-compat-doctor` · `fullstack-builder` · `hermes-skill-crafter` · `local-llm-mesh` · `persistence-recovery` · `security-code-auditor` · `shadow-git-recovery`

### Core Platform (Inherited from Upstream Acode AI Agent & Pi)

- Built on [Pi](https://github.com/earendil-works/pi) (`@earendil-works/pi-durable` and `@earendil-works/pi-ai` 1.8.0) with durable step-by-step sessions in IndexedDB that resume after Android interrupts the app.
- Providers: API key support (OpenRouter, OpenAI, Anthropic, Google Gemini, xAI, Groq, DeepSeek, Cerebras, Fireworks, Together, Moonshot/Kimi, MiniMax, Z.AI, Qwen, and custom OpenAI-compatible endpoints) plus subscription sign-ins (OpenRouter, Codex, ChatGPT, GitHub Copilot, xAI, Kimi Code).
- Tools: `read`, `write`, `edit`, `list_dir`, `grep`, `glob`, `bash` (Terminal folders), `move_path`/`rename_path`/`copy_path`/`delete_path`/`create_directory` (SAF/FTP/SFTP folders), `codemode` (QuickJS WASI Web Worker), `web_search`, `fetch_content`, `todo_write`, `ask_user_question`, `tool_search`, `load_skill`, and Acode UI/settings/plugin tools.
- Slash commands: `/model`, `/scoped-models`, `/settings`, `/login`, `/logout`, `/resume`, `/new`, `/compact`, `/name`, `/session`, `/tasks`, `/tree`, `/fork`, `/clone`, `/copy`, `/export`, `/import`, `/reload`, `/hotkeys`.

---

## Automated Release & Acode Store Publishing (CI/CD)

Contributors and maintainers get a fully automated release pipeline:

1. **Pull Requests** automatically run [ci.yml](.github/workflows/ci.yml) (`fmt:check`, `build`, archive & exclusion checks, `test`) and [oxlint.yml](.github/workflows/oxlint.yml).
2. **Merging to `main` with a bumped `version` in `plugin.json`** (and `package.json` + `changelogs.md`) automatically triggers [release.yml](.github/workflows/release.yml):
   - Verifies formatting, TypeScript types, full test suite, production build, and archive exclusions (`.env`, `opencode-seed.json`, `CONTRIBUTING.md`).
   - Extracts the matching release notes from `changelogs.md`.
   - Creates the `v<version>` tag and **GitHub Release** with `plugin.zip` and `plugin.zip.sha256` attached.
   - Calls [publish.yml](.github/workflows/publish.yml) to submit/update **Acode Store** via `Acode-Foundation/publish-plugin@v1` (`create-if-missing: true`). The upload step is non-blocking (`continue-on-error: true`), so failures are reported in the job summary without failing the workflow or release.
3. **One-time secret setup**: Add `ACODE_API_KEY` under **Settings → Secrets and variables → Actions** in GitHub. If `ACODE_API_KEY` is not configured yet, the GitHub Release still succeeds cleanly and logs a reminder in the job summary.

---

## Key Repository Paths

| Path                                                          | Purpose                                                                              |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `src/bundled/bootstrap/adb-reconnect.sh`                      | Non-root Android recovery & `--doctor` diagnostics (POSIX `sh`, LF)                  |
| `src/bundled/skills/`                                         | 10 bundled engineering & Android non-root skills                                     |
| `src/tools/deviceAgentBridge.ts`                              | `device_adb`, `device_daemon`, and `device_webhook`                                  |
| `src/core/`                                                   | Shadow Git, prompt cache lock, interleaved thinking, tool-call repair, router, hooks |
| `src/ui/SovereignBar.tsx`, `OpenCodePanel.tsx`, `WorkLog.tsx` | Sovereign bar, OpenCode GUI panel, and live collapsible WorkLog                      |
| `src/ui/SovereignPanels.tsx`                                  | Device Doctor sheet with lazy sidecar tabs (MCP Store, Snippets, A/B Compare, Tour)  |
| `tests/resilience100.test.ts`, `tests/resilience250.test.ts`  | 250+ deterministic resilience tests                                                  |
| `.github/workflows/release.yml`, `publish.yml`                | Auto-release & auto-publish CI/CD                                                    |

## Privacy & Security

- Secrets and provider tokens live in Acode's plugin secure storage, never inside project files or chat transcripts.
- `opencode-seed.json`, `.env*`, and `CONTRIBUTING.md` are explicitly excluded from `plugin.zip` and guarded in CI.
- Report security issues privately following [SECURITY.md](SECURITY.md).

### Optional Sponsored Suggestions

Configured upstream-compatible builds support opt-in **Sponsored · Elo** cards for non-Pro users (off by default unless opted in; disable anytime in **⋯ → Sponsored suggestions**).

## Contributing & Attribution

Contributions are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md) and [docs/development.md](docs/development.md), or open an issue via [GitHub Issues](https://github.com/KuuhakuID/agent-pungoe/issues/new/choose). If Agent Pungoe helps you build from Android, consider leaving a star!

**Upstream Credit:** Agent Pungoe is forked from [Acode-Foundation/acode-ai-agent](https://github.com/Acode-Foundation/acode-ai-agent) (MIT License) and powered by [Pi](https://github.com/earendil-works/pi). Original contributor credits remain preserved in `plugin.json` and [LICENSE](LICENSE).

## License

MIT — see [LICENSE](LICENSE).
