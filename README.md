# AGY Codex Worker (`codex-desktop-worker`)

English | [简体中文](README.zh-CN.md)

**Orchestrate multiple live local Codex Desktop sessions from Antigravity (AGY)**—with a 1:1 parallel **Gemini Desk** Chief-of-Staff per watched Codex thread, an interactive **MCP App** side-pane / full-page dashboard, inline **Approve & Send** prompt cards, automatic completion summaries, and zero-dependency Node.js runtime.

> **Unofficial community project**: Not affiliated with, endorsed by, or supported by OpenAI or Google. Does not redistribute Codex Desktop, Antigravity, models, or credentials. See [NOTICE.md](NOTICE.md).

---

## Why This Exists

Running 3–8 parallel coding or research tasks in **Codex Desktop** quickly creates two problems:
1. **Attention overload**: Jumping across long Codex logs, noisy terminal outputs, and Git diffs to check what finished, what stalled, and what to prompt next.
2. **Single-chat bottleneck**: Using one AI chat window to manage multiple Codex threads mixes project contexts and serializes your interactions.

**AGY Codex Worker** separates planning from execution:
- **Antigravity (Gemini)** acts as your **1:1 Chief-of-Staff** for each watched Codex thread—reading live snapshots and independent Git diffs, explaining progress in plain language, viewing pasted screenshots, and polishing your rough ideas into bounded engineering prompts.
- **Codex Desktop (Windows)** stays the **sole code writer**, running directly in its native GUI via its verified `codex_app` Named Pipe so every delegated task appears live in Codex Desktop with full diff review and worktree support.

---

## Interactive Sanitized Demo & Preview

**[▶ Open Live Interactive Demo](https://ssk015.github.io/agy-codex-worker/docs/demo.html)** *(100% synthetic in-browser sandbox — try `/N` routing, Approve & Send cards, auto-summaries, Light/Dark themes, and Codex Direct without installing anything)*

The screenshots below are rendered from the **real MCP App UI** (`server/ui/dashboard.html`) using a completely synthetic dataset (`docs/demo.html`). They contain no real Codex transcripts, local user paths, accounts, or credentials.

<table>
  <tr>
    <td width="50%"><img src="assets/demo-gemini-desk.png" alt="Sanitized Gemini Desk view (Light theme) showing Running/Unread/Idle queues, pinned Stage Goal, auto-summary card, inline Approve & Send prompt card, and /alias prompt bar"></td>
    <td width="50%"><img src="assets/demo-codex-direct.png" alt="Sanitized Codex Direct view (Dark theme) showing expanded read-only Git diff strip, collapsed Process/tool counts, live running turn banner, and Gemini/Direct composer"></td>
  </tr>
  <tr>
    <td align="center"><strong>Gemini Desk (Light)</strong> — 1:1 Chief-of-Staff, auto-summary &amp; Approve &amp; Send card</td>
    <td align="center"><strong>Codex Direct (Dark)</strong> — independent Git diff strip, raw turns &amp; live status</td>
  </tr>
</table>

Contributors can also run the sanitized interactive demo locally (never connects to Codex Desktop or `agy` CLI):

```powershell
npm run demo
# Open http://127.0.0.1:4795/docs/demo.html
```

---

## Architecture

![AGY Codex Worker Architecture](assets/architecture.svg)

See [docs/architecture.md](docs/architecture.md) for the full technical design (Named Pipe discovery, parallel `agy` CLI sessions, 1 MiB rollout fallback, permission/effort checks, and mega-thread handoff).

---

## Key Features

### 1. Gemini Desk — 1:1 Zero-Relay Parallel Chiefs-of-Staff
- **Full multi-session parallelism**: Each watched Codex thread (`#1`, `#2`, `/api`…) pairs with its own dedicated `agy` CLI conversation (`server/lib/agy-desk.mjs`)—zero main-chat relay, zero queueing across threads.
- **Prompt-bar `/N` & `/alias` routing**: Switch targets inline with `/1`, `/api`, `/status`, `/handoff`, `/all`, `/alias 4 api`, or `/main` (keyboard shortcuts: `Ctrl+K`, `i`, `/`).
- **Inline Approve & Send cards**: Gemini polishes your instructions into structured `pendingDispatch` cards (editable before sending; supports `New Turn`, mid-flight `Steer`, and **New Thread Handoff**). Nothing is sent to Codex without your explicit click.
- **Automatic completion summaries**: A background watcher detects when any watched Codex thread finishes a turn, triggers its paired Gemini Chief-of-Staff to summarize results/risks/next steps, and moves the session into the **Unread** queue.
- **Pinned Stage Goal (`≤20` chars)**: Tracks the user-assigned milestone objective for each session at the top of the desk (auto-extracted or inline-editable).
- **Screenshot support**: Paste (`Ctrl+V`), drag-and-drop, or pick up to 4 images per message; Gemini inspects them via `read_file` and can forward local image paths to Codex.
- **Mega-thread handoff**: Detects large Codex threads (`≥15 MiB` rollout) and offers one-click **Summarize & Handoff to New Thread**, inheriting the registered Codex project and stage goal cleanly.

### 2. Codex Direct & Live Dashboard (MCP App)
- Open **"Codex Tasks"** from Antigravity's left sidebar (full-page) or side pane `+` menu.
- Live connection indicator, Codex plan & remaining quota bar, thread search & filtering (`All` / `Watched` / `Active`).
- Collapsible per-turn commentary & tool call summaries, independent read-only **Git status + `diff --stat`** strip, one-click **Open in Codex Desktop** & **Diff Review**, soft-stop, archive/delete, and a **New Task** drawer with project selector and optional Git worktree isolation.

### 3. Production Guardrails
- **Local rollout tail fallback**: Transparently reads `~/.codex/sessions/**/*.jsonl` when Codex Desktop's Named Pipe hits its 1 MiB `read_thread` size cap—never breaks on long sessions.
- **Config-respecting model & effort inheritance**: Omits `model` and `thinking` overrides by default so Codex Desktop inherits `~/.codex/config.toml` (including `persistent` / `ultra` / `xhigh` efforts) without accidental downgrades to `medium`.
- **Post-create permission check**: Inspects newly created thread rollout headers and immediately warns if Codex Desktop started a thread in restricted mode (`workspace-write` / `on-request`) instead of Full Access.
- **Single-writer safety**: Subagent definitions enforce `EnableWriteTools: false`, preventing concurrent file-edit races while Codex Desktop is active.

---

## Requirements

| Component | Requirement | Notes |
|---|---|---|
| OS | **Windows 10 / 11** | Codex Desktop Named Pipe auto-discovery is Windows-specific (`\\.\pipe\codex-app-tools-*`). |
| Node.js | **Node.js 22+** on `PATH` | Zero runtime npm dependencies (`server/ui/dashboard.html` is pre-built). |
| Codex Desktop | Running & signed in | Must have at least one prior local thread in `~/.codex/session_index.jsonl` (or set `CODEX_CONTROL_THREAD_ID`). |
| Antigravity (AGY) | Installed & signed in | For **Gemini Desk** direct parallel sessions, ensure `agy` CLI is signed in (run `agy` once in a terminal). |

---

## Quick Start (Windows)

### Option 1: Install Script (Recommended)

```powershell
git clone https://github.com/SSK015/agy-codex-worker.git
cd agy-codex-worker
.\scripts\install.ps1
```

The installer copies only runtime plugin files into `~/.gemini/config/plugins/codex-desktop-worker` (never touching your saved watchlist or chat history under `~/.gemini/antigravity/plugin_data/`) and runs `agy plugin validate --strict`.

### Option 2: Direct Clone into Antigravity Plugins Directory

Because the repository root is itself a valid, zero-dependency Antigravity plugin (with portable `${PLUGIN_ROOT}` / `${PLUGIN_DATA}` config and pre-built `server/ui/dashboard.html`), you can clone directly:

```powershell
git clone https://github.com/SSK015/agy-codex-worker.git "$HOME\.gemini\config\plugins\codex-desktop-worker"
```

### Activate in Antigravity

1. Ensure **Codex Desktop** is running and signed in.
2. Ensure **Antigravity CLI (`agy`)** is signed in (run `agy` once in a terminal if Gemini Desk reports an auth error).
3. Open Antigravity → open **Codex Tasks** from the sidebar or side-pane `+` button (if updating an existing install, refresh `codex-desktop-worker_bridge` under **MCP Servers**).

---

## Usage Examples

### In the Codex Tasks Dashboard (Gemini Desk)
- Click **+ Watch** (or star any thread in **Codex Direct**) to assign stable slots `#1`, `#2`, `#3`…
- Give threads short aliases via `+ Alias` or `/alias 2 api`.
- Type directly in the bottom prompt bar:
  - `/2 check why the integration test timed out` → routes straight to `#2`'s dedicated Gemini Chief-of-Staff.
  - `/status` → read-only progress briefing (never interrupts Codex).
  - `/handoff` → summarizes milestones and drafts a clean **New Thread** handoff card.
  - `/all` → concurrently briefs all watched sessions in parallel.

### In Any Antigravity Chat Window (Single-Window Router)
- `汇报一下` or `/all` → Executive briefing across all watched & running Codex sessions + plan quota + Git diffs.
- `/1 帮我让它把鉴权中间件单测补齐` → Routes to `#1`'s dedicated `codex-session-chief` subagent and returns a polished **Pending Dispatch Plan** waiting for your approval (`发` / `ok` / `确认`).
- `/alias 1 auth` → Renames slot `#1` to `auth`.

### Standalone CLI
```powershell
node server/cli.mjs health
node server/cli.mjs usage
node server/cli.mjs projects
node server/cli.mjs threads --limit 15
node server/cli.mjs briefing
node server/cli.mjs inspect "#1"
node server/cli.mjs open "#1" --review
```

---

## MCP Tools Reference

| Category | Tools |
|---|---|
| **Orchestration & Briefing** | `codex_briefing`, `codex_watchlist`, `codex_open_dashboard` (`ui://` entrypoint) |
| **Task Control** | `codex_delegate_task`, `codex_continue_task`, `codex_wait_task`, `codex_inspect_task`, `codex_soft_stop`, `codex_manage_thread` |
| **Desktop GUI & Info** | `codex_open_in_desktop`, `codex_health`, `codex_usage_summary`, `codex_list_projects`, `codex_list_threads` |
| **App-Only (`visibility: ["app"]`)** | `codex_app_snapshot`, `codex_desk_send`, `codex_desk_dispatch`, `codex_desk_reset`, `codex_desk_settings`, `codex_desk_upload`, `codex_desk_image`, `codex_desk_seen`, `codex_desk_stage` |

---

## Environment Variables (Optional)

| Variable | Purpose | Default |
|---|---|---|
| `CODEX_DESK_DATA_DIR` | Persistent directory for watchlist, desk sessions, settings, and screenshot attachments | `${PLUGIN_DATA}` (or `~/.gemini/antigravity/plugin_data/codex-desktop-worker`) |
| `CODEX_WATCHLIST_FILE` | Explicit override path for `watchlist.json` | `<CODEX_DESK_DATA_DIR>/watchlist.json` |
| `CODEX_DESK_MODEL` | Optional Gemini model override passed to `agy --model` in Gemini Desk | `agy` default |
| `CODEX_DESK_EFFORT` | Reasoning effort passed to `agy --effort` in Gemini Desk | `low` |
| `AGY_CLI_PATH` | Explicit path to `agy.exe` if not on `PATH` or default `%LOCALAPPDATA%\agy\bin\` | auto-detected |
| `CODEX_CONTROL_THREAD_ID` | Explicit Codex thread UUID used as context envelope for global `codex_app` tools | auto-discovered from `~/.codex/session_index.jsonl` |
| `CODEX_HOME` | Custom Codex home directory | `~/.codex` |
| `CODEX_DASHBOARD_HTML` | Override path to `dashboard.html` for live UI iteration | `server/ui/dashboard.html` |

---

## Development & Verification

```powershell
# Only needed when modifying ui-src/
npm install
npm run build:ui

# Run syntax check, unit tests, privacy/release audit, and plugin manifest check
npm run check
npm test
npm run release:check
agy plugin validate . --strict
```

---

## License & Acknowledgments

- Licensed under the **Apache License 2.0** — see [LICENSE](LICENSE) and [NOTICE.md](NOTICE.md).
- Windows Codex Desktop Named Pipe discovery and controlled App Server modules under `server/vendor/codex-bridge/` are vendored from [SSK015/codex-mobile-web-bridge](https://github.com/SSK015/codex-mobile-web-bridge) (Apache-2.0).
- Security model & reporting: see [SECURITY.md](SECURITY.md).
