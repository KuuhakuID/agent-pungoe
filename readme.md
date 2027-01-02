# Agent Pungoe

<p align="center">
  <img src="https://raw.githubusercontent.com/KuuhakuID/agent-pungoe/main/assets/banner.png" alt="Agent Pungoe — Omni-Harness AI Coding Agent for Non-Root Android" width="100%">
</p>

<p align="center">
  <a href="https://github.com/KuuhakuID/agent-pungoe/releases/latest"><img src="https://img.shields.io/github/v/release/KuuhakuID/agent-pungoe?style=flat-square" alt="Latest Release"></a>
  <a href="https://github.com/KuuhakuID/agent-pungoe/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/KuuhakuID/agent-pungoe/ci.yml?branch=main&style=flat-square&label=CI" alt="CI Status"></a>
  <a href="https://acode.app/plugin/id.kuuhakuid.pungoe"><img src="https://img.shields.io/badge/Acode%20Store-Agent%20Pungoe-3b82f6?style=flat-square" alt="Acode Store"></a>
  <a href="https://github.com/KuuhakuID/agent-pungoe/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-MIT-22c55e?style=flat-square" alt="MIT License"></a>
</p>

**Agent Pungoe** (`id.kuuhakuid.pungoe`) is an **Omni-Harness AI coding agent plugin for [Acode](https://acode.app)**, built for **non-root Android developers** by **KuuhakuID**. Everything that belongs to the agent — tool names, bridge headers, storage keys, settings, checkpoints, seed data and brand — lives under the `agent-pungoe` / `pungoe` namespace. Only the host contract (the `acode.*` runtime API, `Acode.*` types and `com.foxdebug.acode` package id) keeps the host's name.

## What's new in v2.5.2

- **Auto-recovery for transient empty/invalid completions**: recognizes `"did not return a valid completion"`, `"empty completion"`, `"no choices"`, `"step interrupted"`, `"stream closed"`, and `"connection lost"` as retriable transient failures in `classifyRecoveryFailure()` and `planAutoRecovery()` (live-caught on `vivo V2158` against upstream providers).
- **Verified live on non-root Android 14 (`vivo V2158`)**: Bridge `v1.5.0` auto-rotation, SSE streaming, `403` reset guard, authenticated reset, live shell & workspace tool calls, Device Doctor (`887.7 ms` cold start), and Usage & Health.

### Previously in v2.5.1

- **Complete upgrade stability**: atomic IndexedDB chat migration, full legacy-to-`opencode-pungoe` provider migration across endpoints/roles/fallbacks/chats, custom global skill preservation, and automatic migration of optional `keyPools` out of plaintext `localStorage` into host secret storage.
- **OpenCode Bridge `v1.5.0`**: delays SSE commit until first meaningful output so stalled/interrupted models rotate at 22 seconds instead of hanging; classifies `"Step interrupted"` and `ECONNRESET` as retriable network failures; unifies `.pungoe/opencode/` paths; authenticates health probes; stops owned legacy workspace daemons cleanly; handles failed egress IP probes without false offline errors; measures TTFT with a 12-second mobile slow threshold.
- **Pi-native Context Guard & tool-call repair**: caps output reserve to 25% of smaller context windows, preserves native Pi `toolCall`/`toolResult` pairs atomically, and runs argument repair before `pi-durable` schema validation.
- **Honest recovery UI & packaging fixes**: true `Wait & Retry`, `Compact & Retry`, and `Resume` actions; durable `provision.json` handling; preserved custom `opencode-zen` endpoints; forward-slash `plugin.zip` entries so `locales/` extracts cleanly on Android.

### Previously in v2.5.0

- **Operator provisioning (`provision.json`)**: drop a small JSON file into the plugin data directory (`DATA_STORAGE/agent-pungoe/provision.json`) and the agent applies it once on boot — adds the custom endpoint, probes `/v1/models`, stores the API key in the host secret store, selects the provider and the default model, then rewrites the file without the key. API keys never live in the source tree, `dist/` or `plugin.zip`.
- **Adaption Labs provider**: first-class OpenAI-compatible custom endpoint (`adaption-labs`, `https://api.prod.adaptionlabs.ai/api/v1`) with its catalog of 9 models — `deepseek-v4.1-flash-1017` (default), `glm-5.3-flash`, `glm-5.2`, `qwen3.5-397b`, `qwen4-35b-a3b`, `gemma-4-26b-a4b-it`, `gemma-4-31b-it`, `nemotron-SEA-LION-v4.8-120b-a12b`, `qwen-SEA-LION-v5-397b-a17b-plus`.
- **Per-model context limits from `/models`**: custom endpoints now remember each model's declared context window (e.g. 1,048,576 tokens for `deepseek-v4.1-flash-1017`) instead of assuming 128k. The context guard, compaction budget and the 1M-token session all follow the real window.
- **100% Agent Pungoe namespace**: `pungoe_ui` / `pungoe_settings` / `pungoe_commands` / `pungoe_run_command` / `pungoe_plugins` / `pungoe_guide` / `pungoe_bridge` tools, `x-pungoe-*` bridge headers, `agent-pungoe.*` storage keys, `.pungoe-shadow-git` checkpoints, `.pungoe/opencode` state, `agent-pungoe-chats` chat database, and a fresh original banner.
- **Automatic data migration**: existing installs keep their settings, provider selection, custom endpoints, API keys, sponsor consent, chats and checkpoints. Legacy storage keys, the old chat IndexedDB and the old shadow-repo directory are migrated once and the old names are accepted transparently.
- **Recovery hardening carried over from v2.4.0**: structured failure contract, shared route health, bridge preflight, context guard with tool-output receipts, and honest error actions.

### Architecture

```mermaid
flowchart LR
  subgraph Phone["Non-Root Android Phone (Acode + WebView Chrome 90)"]
    UI["Agent Pungoe UI<br/>(main.js ~2.6 MB)"]
    SC["Lazy Sidecars<br/>sovereign-panels · opencode-panel · settings-sheet · google-genai-api"]
    UI -. on demand .-> SC
    UI --> SG["Shadow Git Checkpoints<br/>(.pungoe-shadow-git)"]
    UI --> HR["Hermes Memory & 10 Self-Healing Skills"]
  end
  subgraph PRoot["Alpine PRoot Sandbox"]
    BR["OpenCode Bridge (:8781)<br/>Egress Hash · EWMA Health · Auto-Rotation"]
    MCP["MCP Bridge Daemon (:8780)"]
  end
  subgraph Device["Non-Root uid=2000 Shell"]
    ADB["Local ADB / Wireless Debugging / Shizuku rish"]
  end
  UI --> BR --> OC["OpenCode Free & Zen Models"]
  UI --> EXT["Adaption Labs · OpenRouter · Gemini · OpenAI · Custom LAN"]
  UI --> MCP
  UI --> ADB
```

---

## Real Device Screenshots

<table>
  <tr>
    <td align="center">
      <img src="https://raw.githubusercontent.com/KuuhakuID/agent-pungoe/main/assets/screenshots/chat.png" alt="Agent Pungoe new chat replying through Adaption Labs on Android 14" width="220"><br>
      <sub><b>Live chat via Adaption Labs</b><br>Fresh chat answered in 1 s on a non-root Android 14 device</sub>
    </td>
    <td align="center">
      <img src="https://raw.githubusercontent.com/KuuhakuID/agent-pungoe/main/assets/screenshots/worklog.png" alt="Agent Pungoe executing non-root ADB uid=2000 shell on Android 14" width="220"><br>
      <sub><b>Non-Root <code>uid=2000(shell)</code></b><br>Live Android 14 ADB execution with collapsible WorkLog</sub>
    </td>
    <td align="center">
      <img src="https://raw.githubusercontent.com/KuuhakuID/agent-pungoe/main/assets/screenshots/opencode.png" alt="Agent Pungoe OpenCode GUI panel on Android" width="220"><br>
      <sub><b>OpenCode GUI Panel</b><br>Bridge OpenCode free &amp; custom models straight into the editor</sub>
    </td>
  </tr>
</table>

<p align="center">
  <img src="https://raw.githubusercontent.com/KuuhakuID/agent-pungoe/main/assets/screenshots/installed-plugin.png" alt="Agent Pungoe installed in the plugin manager with its official logo" width="260"><br>
  <sub><b>Official Agent Pungoe Logo</b> in the installed plugins manager</sub>
</p>

---

## Why Agent Pungoe for Android Non-Root?

Standard mobile AI plugins give up the moment Android restricts a path, a model outputs slightly broken JSON, or Wireless Debugging rotates its port after a reboot. **Agent Pungoe is engineered around how real non-root Android phones behave:**

| Capability                             | Standard Android Coding Agent | **Agent Pungoe**                                                                                        |
| -------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------------------- |
| **Non-root device shell (`uid=2000`)** | Terminal PRoot only           | Local ADB (`127.0.0.1:5555`) + mDNS Wireless Debugging discovery + Shizuku `rish` fallback              |
| **Post-reboot recovery**               | Manual re-setup               | Bundled `adb-reconnect.sh` (`--tcpip` & read-only `--doctor` diagnostics with OEM autostart tips)       |
| **OpenCode models on mobile**          | Desktop-only                  | Local **CLI Bridge** with auto-rotation, egress hashing and EWMA model health                           |
| **Live execution transparency**        | Opaque tool labels            | Collapsible **WorkLog** with live commands, exit codes, stdout/stderr and errors                        |
| **Malformed tool-call recovery**       | Turn crashes on bad JSON      | Automatic JSON/XML repair and schema-scoped type coercion before execution                              |
| **Rollback & safety**                  | Manual undo only              | **Shadow Git** checkpoints (`.pungoe-shadow-git`) with 1-tap rollback, separate from the project `.git` |
| **Local/LAN lab access**               | Blocked by default            | Toggleable **LAN unlock + Alpine `curl` relay**; cloud metadata hosts stay hard-blocked                 |
| **Self-evolving skills & memory**      | Static prompt                 | **Hermes tools** (`memory_*`, FTS `session_search`, `skill_*`) + **10 bundled engineering skills**      |
| **Long-context providers**             | Fixed 128k assumption         | Per-model context limits read from the endpoint's `/models` metadata (up to 1M+ tokens)                 |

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

### Option 2 — Acode Plugin Store (Optional)

Open **Settings → Plugins**, search for **Agent Pungoe**, or visit [acode.app/plugin/id.kuuhakuid.pungoe](https://acode.app/plugin/id.kuuhakuid.pungoe).

### Option 3 — Local Build

```bash
npm ci
npm run build
```

Then transfer `plugin.zip` to your phone and pick **Settings → Plugins → + → LOCAL**.

---

## Providers

Built-in providers (API key or subscription): OpenRouter, OpenAI, Codex/ChatGPT, Anthropic, GitHub Copilot, Google Gemini, xAI, Groq, DeepSeek, Cerebras, Fireworks, Together, Moonshot/Kimi, MiniMax, Z.AI, Qwen, Xiaomi — plus **custom OpenAI-compatible endpoints** with `/models` discovery, safe `x-*` headers and per-model context limits.

### Adaption Labs

Adaption Labs is supported as a provisioned custom endpoint. Add it on a device in one of two ways:

1. **Provisioning file (no UI taps, key never enters the repo or bundle)**

   ```json
   {
     "version": 1,
     "providers": [
       {
         "name": "Adaption Labs",
         "id": "adaption-labs",
         "baseUrl": "https://api.prod.adaptionlabs.ai/api/v1",
         "apiKey": "<your key>",
         "defaultModel": "deepseek-v4.1-flash-1017",
         "reasoning": true,
         "localCompat": true,
         "modelLimits": {
           "deepseek-v4.1-flash-1017": { "contextWindow": 1048576, "maxTokens": 1048576 }
         }
       }
     ]
   }
   ```

   Copy it to `DATA_STORAGE/agent-pungoe/provision.json` (for example `/sdcard/Android/data/com.foxdebug.acode/files/agent-pungoe/provision.json`), restart Acode, and open Agent Pungoe once. The plugin applies every pending entry, stores the key in the host secret store, and rewrites the file without secrets. `provision.status.json` records the last result. Failed entries stay pending for the next boot.

2. **Settings UI**: Provider → Add custom endpoint → name `Adaption Labs`, base URL `https://api.prod.adaptionlabs.ai/api/v1`, paste the API key, **Load from /models**, then pick a model.

Rate limit on the hosted endpoint is 60 requests/minute. All nine catalog models answered tool calls in live tests (`deepseek-v4.1-flash-1017` is the default).

---

## Non-Root Android Setup & Post-Reboot Diagnostics

Agent Pungoe runs Android commands safely as non-root `uid=2000(shell)` — banking apps, Play Integrity and DRM stay untouched.

### Check the device with `--doctor`

```sh
sh ~/.sovereign/adb-reconnect.sh --doctor
```

Prints a sanitized health check: runtime arch/kernel, Alpine/PRoot detection, `adb` availability, `127.0.0.1:5555` shell status, validated own-host mDNS endpoint count, Shizuku/rish readiness (including the Android 14+ read-only `.dex` check), Doze whitelist & `RUN_ANY_IN_BACKGROUND` appops, and OEM autostart tips.

### Recover after a reboot

```sh
sh ~/.sovereign/adb-reconnect.sh --tcpip
```

Recovery order: verified local ADB (`uid=2000(shell)`) → Wireless Debugging mDNS on the device's own interface (foreign LAN IPs skipped; `--tcpip` promotes back to port 5555) → authorized Shizuku `rish` fallback.

---

## Key Features

- **Operator provisioning**: one-shot `provision.json` for custom endpoints and keys, with redacted failure records and idempotent re-apply.
- **Route resilience**: structured failure contract (`classifyRecoveryFailure` + ordered `RunFailureNotice.actions`), shared local route health (profile + provider + model + opaque credential reference, 200 entries, 7-day TTL), bridge preflight (`no_shell`/`no_node`/`no_cli`/`port_busy`/`auth_mismatch`/`version_mismatch`/`no_models`/`unreachable`), context guard with tool-output receipts, opt-in BYOK failover.
- **Self-healing auto-recovery**: bounded recovery actions (network re-check, model rotation, context compaction, transient backoff, service restart) with a redacted activity log and counters in Usage & Health.
- **Sovereign bar & modes**: Antigravity, Codex, OpenCode (`OC`), Hermes and God Mode (default OFF; opt-in approval bypass).
- **Shadow Git checkpoints**: snapshots `.pungoe-shadow-git` before mutating Terminal turns with 1-tap rollback; never touches the project `.git` history.
- **Subagents**: configurable turn budget (default 200, 0 = unlimited), optional recursive delegation (depth ≤ 4) in God Mode with role routing (`explore` → worker, `general` → coder).
- **LAN unlock + Alpine relay**: `fetch_content` can reach localhost/private lab endpoints when toggled ON, falling back to Alpine `curl`; cloud metadata endpoints stay blocked unconditionally.
- **Interleaved thinking & prompt-cache lock**: verbatim `reasoning_content` replay and static prefix pinning for provider KV-cache stability.
- **Role router & profile isolation**: `architect` / `coder` / `worker` / `vision` role models, fallback chains, multi-key pools, strict Official / Proxy / Local isolation.
- **Auto-sync model catalog**: merges newly published models from active `GET /v1/models` endpoints on boot and provider selection (6-hour throttle; manual **Sync** chip).
- **MCP omni-client**: HTTP/LAN, legacy HTTP+SSE transport and an Alpine stdio bridge daemon (`127.0.0.1:8780`) exposing deferred `mcp_list_tools` and `mcp_call`.
- **OpenCode bridge panel**: official OpenCode CLI bridge as the OpenCode route on Terminal-backed folders, with network-switch cooldown recovery, per-network SHA-256 egress hashes, persistent EWMA model health, `/v1/diagnostics` and token-guarded health reset.
- **Lifecycle hooks & zero-setup seed**: ships `AGENTS.md`, `TASTE.md`, `MEMORY.md`, `USER.md`, `hooks.json`, `mcp.presets.json`, `.pungoe-shadow-ignore`, **10 bundled skills**, **6 prompt templates** (`/plan`, `/god`, `/audit`, `/craft-skill`, `/device`, `/rollback`), `setup-sovereign-env.sh` and `adb-reconnect.sh`.

### Bundled skills (10)

`android-device-ops` · `antigravity-architect` · `codex-tdd-healer` · `device-compat-doctor` · `fullstack-builder` · `hermes-skill-crafter` · `local-llm-mesh` · `persistence-recovery` · `security-code-auditor` · `shadow-git-recovery`

### Tools

`read`, `write`, `edit`, `list_dir`, `grep`, `glob`, `bash` (Terminal folders), `move_path`/`rename_path`/`copy_path`/`delete_path`/`create_directory` (SAF/FTP/SFTP folders), `codemode` (QuickJS WASI Web Worker), `web_search`, `fetch_content`, `todo_write`, `ask_user_question`, `tool_search`, `load_skill`, plus the host tools `pungoe_ui`, `pungoe_settings`, `pungoe_update_settings`, `pungoe_commands`, `pungoe_run_command`, `pungoe_plugins`, `pungoe_guide`, `pungoe_bridge`, the Android tools `device_adb`, `device_daemon`, `device_webhook`, and Hermes tools (`memory_*`, `session_search`, `skill_*`).

### Slash commands

`/model`, `/scoped-models`, `/settings`, `/login`, `/logout`, `/resume`, `/new`, `/compact`, `/name`, `/session`, `/tasks`, `/tree`, `/fork`, `/clone`, `/copy`, `/export`, `/import`, `/reload`, `/hotkeys`.

### Core platform

- Durable step-by-step sessions in IndexedDB (`agent-pungoe-chats`) built on [Pi](https://github.com/earendil-works/pi) (`@earendil-works/pi-durable`, `@earendil-works/pi-ai`, `@earendil-works/pi-codemode` 1.8.0) that resume after Android interrupts the app.
- Credentials stay in the host plugin secure storage — never in project files or chat transcripts.

---

## Automated Release & Store Publishing (CI/CD)

1. **Pull requests** run [ci.yml](.github/workflows/ci.yml) (`fmt:check`, `build`, archive & exclusion checks, `test`) and [oxlint.yml](.github/workflows/oxlint.yml).
2. **Merging to `main` with a bumped `version`** in `plugin.json` (plus `package.json` and `changelogs.md`) triggers [release.yml](.github/workflows/release.yml): verifies formatting, types, tests, build and archive exclusions; extracts release notes; creates the `v<version>` tag and GitHub Release with `plugin.zip` and `plugin.zip.sha256`; then calls [publish.yml](.github/workflows/publish.yml) which submits the plugin to the Acode Store via `Acode-Foundation/publish-plugin@v1` (non-blocking).
3. **One-time secret setup**: add `ACODE_API_KEY` under **Settings → Secrets and variables → Actions**.

---

## Key Repository Paths

| Path                                                                                         | Purpose                                                                              |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `src/bundled/bootstrap/adb-reconnect.sh`                                                     | Non-root Android recovery & `--doctor` diagnostics (POSIX `sh`, LF)                  |
| `src/bundled/skills/`                                                                        | 10 bundled engineering & Android non-root skills                                     |
| `src/core/providerProvisioning.ts`                                                           | One-shot `provision.json` applier (no secrets in logs or rewritten file)             |
| `src/tools/deviceAgentBridge.ts`                                                             | `device_adb`, `device_daemon`, `device_webhook`                                      |
| `src/tools/pungoeTools.ts`, `pungoeUi.ts`, `pungoeGuide.ts`, `pungoeSettingsCatalog.ts`      | Host UI / settings / command / plugin tools                                          |
| `src/core/`                                                                                  | Shadow Git, prompt-cache lock, interleaved thinking, tool-call repair, router, hooks |
| `src/ui/SovereignBar.tsx`, `OpenCodePanel.tsx`, `WorkLog.tsx`, `SovereignPanels.tsx`         | Sovereign bar, OpenCode panel, live WorkLog, Device Doctor sheet                     |
| `tests/providerProvisioning.test.ts`, `namespaceMigration.test.ts`, `namespaceGuard.test.ts` | Provisioning, migration and namespace-originality guards                             |
| `tests/resilience100.test.ts`, `tests/resilience250.test.ts`                                 | 250+ deterministic resilience tests                                                  |

## Privacy & Security

- Secrets and provider tokens live in the host plugin secure storage; `provision.json` is rewritten without secrets right after it is applied.
- `opencode-seed.json`, `.env*` and `CONTRIBUTING.md` are excluded from `plugin.zip` and guarded in CI.
- Optional opt-in **Sponsored · Elo** cards for non-Pro host builds are off unless the user consents; disable anytime in **⋯ → Sponsored suggestions**.
- Report security issues privately following [SECURITY.md](SECURITY.md).

## Contributing & License

Contributions are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md) and [docs/development.md](docs/development.md), or open an issue via [GitHub Issues](https://github.com/KuuhakuID/agent-pungoe/issues/new/choose).

MIT — see [LICENSE](LICENSE). Agent Pungoe is an independent project by KuuhakuID, built on Pi (MIT). Portions of the code derive from a prior MIT-licensed project; its copyright notice is retained in `LICENSE` as the license requires.
