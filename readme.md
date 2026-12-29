# Agent Pungoe

[![Release](https://img.shields.io/github/v/release/KuuhakuID/agent-pungoe)](https://github.com/KuuhakuID/agent-pungoe/releases/latest)
[![Stars](https://img.shields.io/github/stars/KuuhakuID/agent-pungoe)](https://github.com/KuuhakuID/agent-pungoe/stargazers)
[![Issues](https://img.shields.io/github/issues/KuuhakuID/agent-pungoe)](https://github.com/KuuhakuID/agent-pungoe/issues)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue)](https://github.com/KuuhakuID/agent-pungoe/blob/sovereign/LICENSE)

Plugin Omni-Harness untuk Acode (`id.kuuhakuid.pungoe`) oleh **KuuhakuID**. Agent Pungoe adalah fork berlisensi MIT dari [Acode-Foundation/acode-ai-agent](https://github.com/Acode-Foundation/acode-ai-agent). Keduanya bisa dipasang berdampingan karena ID plugin berbeda.

## Instalasi di Acode

Buka **Settings → Plugins → + → REMOTE**, lalu tempel URL GitHub Release ini.

https://github.com/KuuhakuID/agent-pungoe/releases/latest/download/plugin.zip

- **File lokal**. Jalankan `npm ci` dan `npm run build` untuk membuat `plugin.zip`. Salin ZIP ke HP dan pilih **Settings → Plugins → + → LOCAL**.
- **Server lokal**. Jalankan `npm run dev` (mode `--serve`) di komputer, lalu masukkan `http://<IP-laptop>:3000/plugin.zip` di **REMOTE** dari HP di jaringan yang sama.

## Sorotan v1.0.11

- Skill `device-compat-doctor` dan `persistence-recovery` memandu diagnosis perangkat dan pemulihan lewat jalur resmi. Agent memeriksa akses dan hasil aktual sebelum menyimpulkan pekerjaan selesai atau terblokir.
- **OpenCode Option A bridge** menghubungkan chat Acode ke layanan OpenCode dan mengisolasi sesi per workspace.
- **WorkLog** menampilkan panggilan tool OpenCode saat berjalan dan bisa diciutkan atau dibuka kembali untuk melihat perintah, hasil, dan error.
- **ADB non-root** memakai Android shell `uid=2000`. Setelah reboot, jalankan skrip bawaan `adb-reconnect.sh` untuk menemukan kembali Wireless Debugging. Shizuku `rish` tersedia sebagai fallback bila sudah diotorisasi.

## Fitur Agent Pungoe

Fitur tambahan dibangun di atas Pi durable harness, MutationGate, EditsDoc, dan nativeFetch dari upstream. Batas bundle fork adalah 3,10 MB (`esbuild.config.mjs`).

### Yang ditambahkan

- **Sovereign God Mode** (toggle Crown di bar atas composer, default OFF): approval prompt dimatikan total termasuk tap destruktif `acode_ui`; cross-folder flag tersedia.
- **Subagent**: budget turn configurable (default 200, `0` = unlimited; upstream 30) + delegasi rekursif depth ≤4 hanya saat God Mode; role routing (explore→worker, general→coder).
- **LAN unlock + Alpine relay**: `fetch_content` bisa menjangkau localhost/LAN privat (metadata endpoints tetap diblokir); kegagalan WebView otomatis di-relay via `curl` di Terminal.
- **Shadow Git checkpoints**: snapshot `.acode-shadow-git` sebelum turn mutasi (Terminal), rollback 1-tap dari timeline; folder SAF fallback ke snapshot edit per-turn.
- **Interleaved thinking**: `reasoning_content` di-replay verbatim untuk API OpenAI-compatible (DeepSeek-style), termasuk split `<think>` model lokal.
- **Tool-call repair**: JSON rusak (trailing comma, kurung belum tutup, XML/Hermes `<tool_call>`, koersi tipe) diperbaiki sebelum eksekusi.
- **Prompt cache lock**: prefix statis (mode + TASTE + MEMORY/USER beku per sesi) sebagai section Pi tersendiri — memori berubah di sesi berjalan tanpa memecah KV-cache.
- **Router & profil**: role models (architect/coder/worker/vision), fallback chain 429/5xx/timeout, multi-key pools; isolasi tegas **Official / Proxy / Local** — kredensial resmi tidak pernah lewat proxy pihak ketiga.
- **Hermes self-evolution**: `memory_add/replace/remove` (budgeted, atomik), `session_search` FTS, `skill_create/update/curate`, `sovereign_sync_workspace`.
- **Lifecycle hooks**: `hooks.json` (OnSessionStart/PreToolUse/PostToolUse/OnError/OnFinish) dengan aksi internal + shell Alpine.
- **MCP omni-client**: HTTP/LAN langsung + **SSE** (HTTP+SSE legacy transport, satu stream per server) + **Alpine bridge daemon** (`dist/mcp-bridge-daemon.mjs` → `127.0.0.1:8780`) untuk server stdio; tools `mcp_list_tools`/`mcp_call` (deferred).
- **OpenCode CLI + GUI untuk HP**: `opencode-cli.mjs` zero-dependency (Node 18+) ikut `plugin.zip`, dengan agent loop + tool baca/tulis/edit/list/grep/bash, session, `models`, `doctor`, dan `serve` (endpoint OpenAI-compatible lokal). **Panel GUI** di Sovereign bar menyediakan model picker, prompt, Prepare/Run/Stop, dan tool trace tanpa Terminal. Tool `opencode_setup`/`opencode_cli`/`opencode_status` tetap tersedia; key disimpan di `$HOME/.config/opencode/opencode.json` (mode 600), bukan di project.
- **Auto-sync katalog model**: saat plugin dibuka dan saat provider dipilih, model yang baru dipublikasikan di `GET /v1/models` provider aktif otomatis digabung ke daftar (model lama/ketikan operator tidak pernah dihapus). Throttle default 6 jam, bisa dipaksa dengan chip **Sync** di Sovereign bar. Untuk provider bawaan, remote catalog Pi ikut direfresh.
- **Device bridge**: `device_daemon` (start/stop/logs/health daemon Alpine), `device_webhook`, dan **`device_adb`** Wireless ADB opsional/eksperimental (terisolasi; absennya `adb` sekali pun tidak memblokir startup).
- **Sovereign UI**: bar mode (Antigravity/Codex/OpenCode/Hermes/God) + profil + LAN + model; **Artifact drawer** (`task.md`, `implementation_plan.md`, `walkthrough.md`); **Checkpoint timeline**.
- **Zero-setup bundled** (`src/bundled/`): AGENTS.md konstitusi, TASTE/MEMORY/USER, hooks.json, mcp.presets.json, `.acode-shadow-ignore`, 10 skills, 6 prompt (`/plan /god /audit /craft-skill /device /rollback`), `setup-sovereign-env.sh`. FirstBoot seed ke `DATA_STORAGE/acode-sovereign/` (idempotent, tidak menimpa kustomisasi) dan mendaftarkannya sebagai global skill roots.

### Konfigurasi profil & model

1. Buka **Sovereign bar** → chip **Profile** untuk beralih Official/Proxy/Local. Router menolak model di luar profil aktif.
2. **Provider access** (upstream): API key / sign-in per provider; custom endpoint untuk gateway (Proxy) atau server LAN lokal (Local — pakai IP LAN mesin, bukan `localhost`).
3. **Role models** diatur di settings Sovereign (`roleModels`, `fallbackChains`, `keyPools` di localStorage `acode.sovereign.settings.v1`); subagent mewarisi sesuai role.
4. Nyalakan **LAN** di bar Sovereign bila perlu `fetch_content` ke host privat.

### Alpine MCP bridge

```bash
# di Acode Terminal
sh ~/.sovereign/setup-sovereign-env.sh        # dari seed FirstBoot, atau salin dari plugin.zip
nohup node ~/.sovereign/mcp-bridge-daemon.mjs > ~/.sovereign/daemons/mcp-bridge.log 2>&1 &
curl http://127.0.0.1:8780/healthz
```

Lalu panggil `mcp_list_tools` dari chat. Server stdio hanya jalan di folder Terminal-backed; folder SAF tetap bisa memakai server HTTP/LAN.

### OpenCode CLI (Android/Alpine)

OpenCode tidak punya versi HP. Fork ini membawa **`opencode-cli.mjs`** — CLI zero-dependency (Node 18+) yang terinspirasi OpenCode dan bisa jalan di Acode Terminal/Alpine. Ini implementasi mandiri, bukan kode upstream OpenCode.

**GUI (tanpa Terminal):** tap chip **OpenCode** di Sovereign bar → panel berisi model picker, prompt, max steps, opsi Bash/Read-only/Install Node, tombol **Prepare/Run/Stop**, hasil akhir, dan daftar tool call. Prepare menulis CLI + config provider aktif ke `$HOME/.config/opencode/opencode.json` (mode 600 — key tidak masuk project).

**OpenCode Zen (model gratis asli):** tombol **Zen Free** di panel mendaftarkan `opencode-zen` sebagai provider Acode (`https://opencode.ai/zen/v1`) berisi model gratis dari katalog Zen — masuk ke model picker Acode biasa maupun panel OpenCode. Token free-tier memakai `public`; kuota gratis dibatasi **per jaringan per hari**, jadi jika muncul 429 tunggu reset harian, ganti jaringan, atau pakai OpenCode Go/API key sendiri.

**Tool agent:** minta `opencode_setup` (tambahkan `installNode: true` bila Node belum ada), lalu `opencode_cli {command:"run", prompt:"..."}`.

**Terminal (opsional):**

```bash
node .acode/opencode/opencode-cli.mjs run "fix the failing tests" --max-steps 10
node .acode/opencode/opencode-cli.mjs models
node .acode/opencode/opencode-cli.mjs doctor
node .acode/opencode/opencode-cli.mjs serve --port 4096
```

`serve` membuka endpoint OpenAI-compatible lokal (`http://127.0.0.1:4096/v1`) yang bisa dipakai sebagai provider di Acode. Tool bawaan: `read`, `write`, `edit`, `list`, `grep`, dan `bash` (opt-in dengan `--allow-bash`/`--yolo`; `--read-only` mematikan mutasi). Semua path file dijail ke workspace.

Contoh konfigurasi gateway manual.

```json
{
  "baseUrl": "https://api.example.com/v1",
  "apiKey": "sk-...",
  "model": "provider/model-id"
}
```

Simpan di `.acode/opencode/config.json` (per project) atau `~/.config/opencode/opencode.json` (global). Environment `OPENCODE_BASE_URL`/`OPENCODE_API_KEY`/`OPENCODE_MODEL` juga didukung.

### File kunci fork

| File | Peran |
|---|---|
| `src/core/sovereignSettings.ts` | Settings Sovereign terpisah dari skema upstream |
| `src/core/shadowGit.ts`, `promptCache.ts`, `interleavedThinking.ts`, `toolCallRepair.ts` | Snapshot, prefix cache, reasoning replay, repair |
| `src/core/omniModelRouter.ts`, `profileManager.ts` | Role routing, isolasi profil |
| `src/core/hookEngine.ts` | Runner `hooks.json` |
| `src/memory/*` | Hermes memory/FTS/skills + tools |
| `src/tools/mcpClient.ts`, `deviceAgentBridge.ts`, `web/extract.ts` (relay) | MCP, device, Alpine HTTP relay |
| `src/bundled/*` | Semua asset zero-setup (di-inline) + FirstBoot |
| `src/ui/SovereignBar.tsx`, `SovereignPanels.tsx` | Bar mode/God + drawer/timeline |

---

## Dokumentasi upstream

Banner, tangkapan layar, dan dokumentasi berikut berasal dari [Acode-Foundation/acode-ai-agent](https://github.com/Acode-Foundation/acode-ai-agent).

<p align="center"><img src="https://raw.githubusercontent.com/Acode-Foundation/acode-ai-agent/main/assets/banner.png" alt="Acode AI Agent: a coding agent in an Acode tab" width="100%"></p>

A coding agent for [Acode](https://acode.app). It opens as an editor tab, reads and edits your project, searches the web, and runs shell commands on Terminal-backed folders. You connect your own model provider.

The agent core comes from [Pi](https://github.com/earendil-works/pi) (`@earendil-works/pi-durable` and `@earendil-works/pi-ai` 1.8.0): providers, durable sessions, compaction, queues, retries, and the `read`, `write`, `edit` and `bash` tools. This plugin adds the Acode side: the editor UI, the workspace sandbox, approvals, and everything needed to run in an Android WebView without Node.

If you use Pi on a desktop, most of it carries over:

- Providers, models, thinking levels, API-key and device-code login
- Durable runs. Each model turn and tool call is saved before it is shown, so a run that Android interrupts can resume.
- Branches, compaction, steer and follow-up queues, fork, clone, `/tree`
- Skills and prompt templates (`.pi/skills`, `.agents/skills`, `/skill:name`, `load_skill`)
- Project instructions from `AGENTS.md` or `CLAUDE.md`
- Import and export of Pi CLI session files (JSONL)

What differs: files go through Acode's `fsOperation` (local, SAF, FTP, SFTP), `bash` only exists on Terminal-backed folders, and OAuth uses Acode's native browser and callback support. Pi packages, tmux and the Pi TUI are not included.

## Requirements

- Acode version code 1002 or newer
- An open project folder (local, SAF, FTP or SFTP)
- An API key or subscription for a supported provider

There is no backend. Requests go straight to the provider you connect.

## Screenshots

<table>
  <tr>
    <td align="center"><img src="https://raw.githubusercontent.com/Acode-Foundation/acode-ai-agent/main/assets/screenshots/chat.png" alt="New chat with starter prompts" width="240"><br><sub>Start a chat</sub></td>
    <td align="center"><img src="https://raw.githubusercontent.com/Acode-Foundation/acode-ai-agent/main/assets/screenshots/codemode.png" alt="A codemode script card and its results table" width="240"><br><sub>Codemode script</sub></td>
  </tr>
  <tr>
    <td align="center"><img src="https://raw.githubusercontent.com/Acode-Foundation/acode-ai-agent/main/assets/screenshots/question.png" alt="The agent asking which option to use" width="240"><br><sub>The agent asks instead of guessing</sub></td>
    <td align="center"><img src="https://raw.githubusercontent.com/Acode-Foundation/acode-ai-agent/main/assets/screenshots/session.png" alt="Session sheet with permission, auto-compact, provider and model" width="240"><br><sub>Permission, provider and model</sub></td>
  </tr>
</table>

## Install

From the plugin store: **Settings → Plugins**, search for **Acode AI Agent**, install and enable it.

From a zip: run `npm run build` (or download a release), then **Settings → Plugins → + → LOCAL** and pick `plugin.zip`.

## Getting started

1. Open a project folder in Acode. The agent only works inside that folder.
2. Open the agent from the **AI Agent** sidebar app or the command palette (**AI Agent: Open**).
3. Tap **⋯** (top right) and add a provider. If you're not sure which, an [OpenRouter](https://openrouter.ai) API key covers many models with one key.
4. Tap the chip in the composer (for example `Ask · Med · <model>`) to set:
   - **Permission mode.** Start with **Ask** so you approve every edit, delete and command.
   - **Thinking level.** Higher thinks longer and costs more. **Med** is a sensible default.
   - **Model.**
5. Ask for something. An empty chat offers starter prompts like **Map the project** and **Review the open file**.

Acode commands:

| Command                        | What it does                                 |
| ------------------------------ | -------------------------------------------- |
| `AI Agent: Open`               | Open the agent tab                           |
| `AI Agent: New conversation`   | Start a session in the current folder        |
| `AI Agent: New Random project` | Create a starter project in Home and open it |

In the sidebar, **Spin up new session** suggests a project name. Keep it or enter your own, then confirm to create the folder in Home and start its first session. Cancel dismisses the prompt.

Sessions are stored per project. The sidebar lists and searches them and can open one in its own tab.

## Using it

**Asking well**

- Say what to change and how you'll know it's done ("disable the button while saving").
- Mention files with `@` (e.g. `@src/app.js`) so the agent doesn't have to look for them.
- For larger changes, ask for a plan first ("plan this, don't edit yet"), then tell it to go ahead.
- One task per chat. Tap **+** when you switch topics.

**During a run**

- The work log shows each step as it happens. Tap a finished step to see its details.
- **Stop** ends the run. Sending a message mid-run steers it; **Queue follow-up** holds a message until the run finishes.
- When it's done the log collapses to "Worked for …". Tap it to look back.

**Branching**

- Under each prompt, **Edit** loads it into the composer with its mentions, files, and images, so `@`, attachments, and commands all work. Sending replaces the prompt where it is and reruns from there, keeping the original as an earlier version; **Cancel** puts back whatever you had typed. **Fork** starts a new chat from that prompt.
- Under each answer, **Retry** sends the same prompt again on a new branch, and **Fork** copies the chat up to that answer into a new chat.
- A prompt that was edited or retried shows `‹ 1/2 ›` to switch between its versions; each brings back the rest of its branch.
- Earlier branches also stay in `/tree`, which shows how much context each point carries before you move there. If you ever land on an empty branch, **Restore** brings back the latest messages.

**Reviewing changes**

- In **Ask** mode, each edit shows the removed (`−`) and added (`+`) lines before you approve.
- Edits to files that are open in Acode stay unsaved, so you can read them and use undo before saving.
- After a turn, a card lists the changed files with line counts. **Undo** restores them to their state before that turn and deletes files the turn created. If a file changed again since, it asks first. Moves, deletes and `bash` commands are not undone.

**Context and cost**

- The ring in the composer shows how full the model's context window is. Run `/compact` to summarize older turns, or start a new chat.
- Your provider bills usage. `/session` shows this chat's totals.

**Troubleshooting**

- **"Open a folder first"**: open a project folder in Acode's sidebar.
- **Empty or failed response**: try another model or a lower thinking level.
- **No `bash` tool**: commands only run on Acode Terminal folders. Elsewhere the agent can edit files but not run them.
- **"Run interrupted"**: Android stopped the app mid-run. **Resume** continues from the last saved step; **Discard** drops it.

## Providers

Add credentials under **Provider access**. Keys and tokens are kept in Acode's plugin secure storage, never in settings, chat history or tool output.

**API key:** OpenRouter, OpenAI, Anthropic, Google Gemini, xAI, Groq, DeepSeek, Cerebras, Fireworks, Together, Moonshot / Kimi, MiniMax, Z.AI, Kimi Coding, Qwen Token Plan, Ant Ling, Xiaomi.

**Subscription sign-in:**

| Provider       | Account               |
| -------------- | --------------------- |
| OpenRouter     | OpenRouter account    |
| Codex          | ChatGPT Plus / Pro    |
| ChatGPT        | ChatGPT Plus / Pro    |
| GitHub Copilot | Copilot subscription  |
| xAI            | Grok / X subscription |
| Kimi Code      | Kimi Code             |

- **OpenRouter** opens a custom tab and connects when you approve. No code to paste.
- **ChatGPT** uses OpenAI's official Sign in with ChatGPT integration. Tap **Continue with ChatGPT**, approve plan usage, then tap **Return to Acode** if needed. On Android, use Chrome for browser sign-in. One ChatGPT account is saved at a time. **Disconnect** signs out; **Remove account** then forgets the saved account so you can connect another. Reconnecting uses the saved registration directly. Use **Manage usage** to review access and limits in ChatGPT. Requests use the public Responses API and your ChatGPT plan allowance.
- **Codex, xAI and Kimi Code** use device codes: tap **Copy code & sign in**, paste the code on the provider's page and approve. For Codex, first enable device-code authorization in ChatGPT under Settings → Security.
- **GitHub Copilot** uses github.com by default. **Other sign-in options** accepts an Enterprise domain.

Anthropic is API-key only. Anthropic doesn't allow third-party apps to use Claude subscription sign-in, so Claude Pro / Max login was removed. If you used it before, add a Console API key.

**Custom models and endpoints**

- In the model picker, paste any model id the provider accepts (e.g. `anthropic/claude-sonnet-4.6` on OpenRouter) to use a model missing from the catalog.
- **Provider access → Add custom endpoint…** adds a local or hosted OpenAI-compatible server, including llama.cpp, vLLM, LM Studio or Ollama. Set the base URL (e.g. `http://192.168.1.10:8080/v1`), provide an API key only if required, and list model ids or fetch them from `/models`. Up to 20 endpoints. Provider access also lets you replace or remove a saved key.
- `/scoped-models` chooses which models this agent offers.

## Tools

**Workspace** (any open folder)

| Tool       | Does                                                                                                                                                                                  |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `read`     | Read text or images (`jpg`, `png`, `gif`, `webp`, `bmp`); images too large for the model are scaled down first. Unsaved editor content wins. Long files page with `offset` / `limit`. |
| `list_dir` | List a folder, 500 entries per call by default (max 2000)                                                                                                                             |
| `grep`     | Text or regex search with an optional file glob, 100 matches by default (max 1000)                                                                                                    |
| `glob`     | Find files by pattern, 200 by default (max 1000)                                                                                                                                      |
| `write`    | Create or replace a file                                                                                                                                                              |
| `edit`     | Exact text replacements in a file                                                                                                                                                     |

Results that are cut off say so and explain how to get the rest. `grep` and `glob` also name any folders they skipped.

**How `edit` works.** One call can make several replacements, each an exact `oldText` → `newText`. Each `oldText` must match exactly one spot in the file, and replacements can't overlap. Small whitespace and curly-quote differences are tolerated. Line endings and a UTF-8 BOM are kept. Older `old_string` / `new_string` calls still work.

If the file is open in Acode, `edit` and `write` change the editor buffer and leave it unsaved. Otherwise they write to disk. Each change gets a diff card in the work log.

**Shell** (Acode Terminal folders only)

`bash` streams output, supports timeout and cancel, and starts in the project folder. It isn't available on SAF, local storage, FTP or SFTP folders because the Terminal can't reach those paths.

**File operations** (folders without `bash`)

So refactors can still move things around, these work on every folder type:

- `move_path`: move or rename to a new path, creating missing parent folders
- `rename_path`: rename in place, including case-only renames
- `copy_path`: copy a file or folder; open files are copied from the editor
- `delete_path`: delete a file, or a folder with `recursive: true`
- `create_directory`: create a folder and its parents

None of them overwrite an existing path. Open tabs follow moves and renames. A deleted file's tab stays open as an unsaved buffer, the same as deleting from Acode's file browser.

**Web**

- `web_search` uses the provider's built-in search on OpenAI, Codex, Google Gemini, xAI and Anthropic (API key), and falls back to the device browser otherwise.
- `fetch_content` fetches a public page as markdown. GitHub file links are fetched raw. Local and private addresses are blocked.

**Subagents**

`subagent` hands a self-contained task to a child agent with its own context and returns only its report. `explore` (default) can only read and search; `general` can also edit and run commands.

- Several subagents in one turn run in parallel. Each appears in the work log with live progress and its own **Stop**.
- Subagents can't start subagents, ask you questions or edit the task list. Their edits still need approval, labeled "Subagent".
- Stopping the run stops them, and a resumed run picks them back up. After 30 model turns a subagent is told to wrap up.

**Codemode**

The `codemode` tool is on by default (**Pi settings → Codemode** turns it off). The agent writes one JavaScript script that calls other tools as `await tools.read({ path })`, so it can run several reads or searches at once, chain them, and filter large results before they reach the model. Only the script's output goes back into the context, which saves model turns and tokens.

- Scripts run in Pi's QuickJS (WASI) runtime inside a Web Worker: no DOM, network, file system or timers, only the tools. A script that loops forever is stopped by its timeout or **Stop**, memory is capped at 64 MB, and runaway recursion throws a catchable `RangeError` instead of crashing the worker.
- The work log shows each script as one card: the tools it called with their results and times, its output, and the script itself. If a script read truncated tool output, its result says which calls were cut.
- Nested calls are validated and approved like direct ones (the prompt says "Codemode"), and edits are covered by **Undo**. Calls made before a script fails are not undone.
- `store()` / `load()` keep small JSON values across scripts in the same chat.
- Subagents, `ask_user_question` and `codemode` itself can't be called from scripts.
- Scripts can run image and classifier models with the chat's credentials through `models` (for example OpenRouter's image models): `models.getAvailableOfType("image")`, `models.generateImages(model, { input }, { aspectRatio, size })`, `models.classify(model, { state, questions })`. `saveImage(path, image)` writes a generated image into the project after the usual approval. Their cost counts toward the session. OpenRouter needs a credit balance for image output.

**Other**

- `todo_write`: a checklist for multi-step work
- `ask_user_question`: ask you to pick between options instead of guessing. The question waits until you answer, even across a reload; Acode shows **AI Agent has a question** while the tab is closed.
- `tool_search`: load a deferred tool (see below)

**Deferred tools**

Tools the agent seldom needs are not sent with every request: the file operation tools and `ask_user_question`. The system prompt names them, and the agent loads one with `tool_search` when it needs it. A loaded tool stays available on that chat branch until a compaction summarizes away both its loading and its use; then it is hidden again at the next prompt and can be reloaded. Codemode scripts can call deferred tools without loading them. This saves about 740 tokens per request on folders without `bash` and about 180 on Terminal folders.

- `load_skill`: load a skill into context

## Permissions

Set from the composer:

| Mode            | Behavior                                                          |
| --------------- | ----------------------------------------------------------------- |
| **Ask**         | Approve every edit, delete and terminal command                   |
| **Allow edits** | Writes, moves and copies run freely; deletes and `bash` still ask |
| **Full access** | Nothing asks                                                      |

An approval prompt can also allow that kind of action for the rest of the session. Edits, deletes and commands are allowed separately, and the grants reset on a new, forked or cloned session.

**Full access** means the agent can write and delete files and, on Terminal folders, run any command without asking.

## Composer

- `/` for slash commands, `@` to mention a file
- Attach images or files from the device
- Large pastes collapse into chips
- `Ctrl/⌘ + Enter` sends (or steers a running turn); `Ctrl/⌘ + Shift + Enter` queues a follow-up
- On a phone, Enter adds a newline; use the send button

The agent also sees the active file and, if enabled, the current selection.

## Instructions, skills and prompts

**Project instructions.** The first of `AGENTS.md`, `.agents.md` or `CLAUDE.md` in the folder root is added to the system prompt (up to 32,000 characters). `AGENTS.md` wins if there are several.

**Skills** are folders containing a `SKILL.md` with `name` (lowercase letters, digits, hyphens) and `description` front matter. They're found in `.agents/skills/` and `.pi/skills/`.

```md
---
name: review-pr
description: Review the current changes like a code reviewer.
---

Focus on bugs, missing tests, and API breakage. Do not rewrite style-only issues.
```

**Prompt templates** are markdown files in `.agents/prompts/` or `.pi/prompts/`. Each becomes a slash command.

**Global skills** come from a folder added under **Pi settings → Add global skills folder**, plus `.agents/skills` and `.pi/agent/skills` in Acode's data storage. A project skill wins over a global one with the same name. `/reload` rescans; `/skill:name` runs a skill when skill commands are enabled.

## Slash commands

| Command            | Action                                          |
| ------------------ | ----------------------------------------------- |
| `/model`           | Choose the model for this session               |
| `/scoped-models`   | Choose which models this agent offers           |
| `/settings`        | Open Pi settings                                |
| `/login` `/logout` | Manage provider credentials                     |
| `/resume`          | List sessions                                   |
| `/new`             | Start a new session                             |
| `/compact`         | Summarize older context                         |
| `/name`            | Rename this session                             |
| `/session`         | Show usage and session info                     |
| `/tasks`           | Show the task list (`clear`, `clear-completed`) |
| `/tree`            | Branch from an earlier point                    |
| `/fork`            | New chat from before a user message             |
| `/clone`           | Copy the current branch into a new chat         |
| `/copy`            | Copy the latest reply                           |
| `/export`          | Export as Pi CLI session JSONL                  |
| `/import`          | Import a Pi CLI session (`.jsonl`)              |
| `/reload`          | Reload skills and prompts                       |
| `/hotkeys`         | Show composer shortcuts                         |

Project prompts and `/skill:name` commands are added once they load.

## Workspaces

The agent only sees paths relative to the project root. Device URIs, absolute paths, `..` and remote URLs with credentials are rejected and never reach the model.

| Folder type               | Files              | `bash`                      |
| ------------------------- | ------------------ | --------------------------- |
| Local / Acode Terminal FS | yes                | yes, if Executor is present |
| SAF `content://`          | yes                | no (file operation tools)   |
| FTP / SFTP                | yes, bounded walks | no (file operation tools)   |

Folder walks on remote storage are sequential and capped (200 files by default, fewer for FTP/SFTP search).

## Privacy and storage

- Absolute paths, URI schemes, `..`, backslashes and null bytes are rejected, and workspace URIs never appear in tool output or the transcript.
- Credentials use Acode's plugin secret storage. On hosts without it, they stay in memory only.
- Chats live in the WebView's IndexedDB, one Pi session per chat. Deleting a chat deletes its data. Keys and tokens are redacted before anything is saved.
- `fetch_content` refuses localhost, private networks and URLs with embedded credentials.
- A run keeps going when the app is in the background. If Android kills the app, the chat offers to resume from the last saved step.

### Sponsored suggestions

Configured builds can show an occasional **Sponsored · Elo** card to users without Acode Pro, after they allow sponsored suggestions. Turn this off in **⋯ → Sponsored suggestions**. Provider subscriptions and API keys do not determine Acode Pro status.

When an eligible ad request is about to start, the current prompt and up to four recent user prompts from the same chat are classified locally, with the newest task taking priority. The ad request contains up to three predefined task topics (for example, “Web development”), never the chat transcript, source code, attachments, tool output, or account details. Elo also receives device/network information and an anonymous advertising identifier. Ads stay outside model context and saved chats. A missing ad or failed network request leaves chat working normally.

Suggestions appear as a compact card above the message input after you opt in, stay through the reply, and hide while you compose. You can dismiss them or turn them off in AI settings. If Acode cannot supply the required advertising consent signals, suggestions stay off. Turning suggestions off clears advertising identities and cached cards.

## Contributing, Issues & Stars

Ikuti [panduan kontribusi](CONTRIBUTING.md) untuk pengembangan dan PR. Laporkan bug atau usulkan fitur lewat [GitHub Issues](https://github.com/KuuhakuID/agent-pungoe/issues/new/choose). Jika plugin ini membantu, beri [bintang di GitHub](https://github.com/KuuhakuID/agent-pungoe).

Untuk pengajuan resmi ke Acode Store, simpan `ACODE_API_KEY` dengan izin yang sesuai sebagai repository secret. [publish.yml](.github/workflows/publish.yml) memakai action resmi Acode untuk mengajukan plugin baru ke review atau menerbitkan pembaruan. [Panduan penerbitan Acode](https://docs.acode.app/docs/getting-started/publish-from-ci)

## License

MIT. See [LICENSE](LICENSE).
