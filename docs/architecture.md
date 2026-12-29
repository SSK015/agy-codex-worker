# Architecture Deep Dive

`agy-codex-worker` (`codex-desktop-worker`) uses a **Dual-Plane, Single-Writer Architecture**: **Antigravity (Gemini)** acts as your architect, reviewer, and Chief-of-Staff, while your live local **Codex Desktop GUI** remains the **sole code writer**.

![Architecture Overview](../assets/architecture.svg)

---

## 1. Two Collaboration Modes (Zero-Relay vs. Single-Window Chat)

### A. Gemini Desk (Zero-Relay, Full Parallelism — Default in Dashboard UI)
In Antigravity's **Codex Tasks** MCP App (available both in the side pane and full-page sidebar), each watched Codex Desktop thread (`#1`, `#2`, `#3`…) gets a dedicated local `agy` CLI conversation managed by `server/lib/agy-desk.mjs`:

1. **Direct `agy` CLI Spawn**: Clicking a button or typing in the `/N` prompt bar calls the app-only tool `codex_desk_send`. The server immediately records your message and spawns a non-blocking `agy --conversation <id> --output-format json --json-schema <schema> -p <prompt>` process in the background.
2. **True Multi-Session Concurrency**: Because each watched Codex thread has its own independent `agy` conversation and `inFlight` slot, 5 watched threads can summarize, analyze screenshots, or draft prompts simultaneously—with zero bottleneck on your main Antigravity chat window.
3. **Structured Output & Inline Approval Cards**: Every Gemini Desk reply conforms to `desk-response.schema.json`:
   - `reply`: concise plain-language briefing or answer.
   - `currentStage`: optional `≤20`-char milestone objective pinned at the top of the panel.
   - `pendingDispatch`: optional `{ summary, prompt, steer, createNewThread, newTitle }` rendered as an editable **Approve & Send** card. Nothing is dispatched to Codex Desktop until you click **Approve**.
4. **Automatic Completion Summaries**: A background watcher (`startAutoSummaryMonitor`) tracks watched Codex threads every 6 seconds. When a running thread transitions to `idle` (or a freshly dispatched turn finishes), the paired Gemini Chief-of-Staff automatically summarizes the completed turn and places the session into the **Unread** queue.

### B. Single-Window Chat Router (`rules/AGENTS.md` + `skills/codex-desktop-worker/SKILL.md`)
When working directly inside a normal Antigravity conversation, you can type `/1 汇报一下`, `/api 跑一下测试`, or `/all`. The bundled rule and skill teach Antigravity to spawn one persistent, read-only `codex-session-chief` subagent (`EnableWriteTools: false`, `EnableMCPTools: true`) per watched Codex session, save its `conversationId` via `codex_watchlist(action="bind_gemini")`, and relay clean briefings back under `[#N alias]` headings.

---

## 2. Talking to Live Codex Desktop Safely

Instead of launching a competing headless `codex app-server` (which would split state from your Desktop GUI), `server/lib/bridge.mjs` connects directly to your running Windows **Codex Desktop** instance via vendored modules from [SSK015/codex-mobile-web-bridge](https://github.com/SSK015/codex-mobile-web-bridge):

1. **Verified Named Pipe Discovery (`desktop-app-tools-discovery.mjs`)**:
   - Enumerates `\\.\pipe\codex-app-tools-*` within the current Windows login session.
   - Uses `GetNamedPipeServerProcessId` + `Win32_Process` (`scripts/query-desktop-app-tools.ps1`) to confirm the pipe belongs to the installed packaged Codex Desktop process before sending any JSON-RPC frame.
   - Auto-recovers if Codex Desktop restarts or rotates its pipe.
2. **Context Thread Discovery (`control-thread.mjs`)**:
   - Global `codex_app` tools require a valid local `threadId` context envelope. The bridge automatically discovers the most recent valid thread UUID from `~/.codex/session_index.jsonl` (preferring threads whose local rollout files exist) unless `CODEX_CONTROL_THREAD_ID` is set explicitly.
3. **Zero-Dependency Runtime**:
   - The MCP server (`server/mcp-server.mjs`) implements MCP JSON-RPC 2.0 over stdio and the `ui://codex-desktop/dashboard.html` MCP App resource using only Node.js 22 built-in modules.

---

## 3. Production Reliability Guardrails

### Local Rollout Fallback (`server/lib/rollout-fallback.mjs`)
Codex Desktop's Named Pipe `read_thread` tool enforces a **1 MiB** response cap (`DESKTOP_TOOL_RESPONSE_TOO_LARGE`). On long-running "mega-threads", Desktop returns a plain-text error instead of JSON.
- Whenever `read_thread` hits this cap, `bridge.mjs` transparently falls back to reading the **6 MiB tail** of the thread's local rollout file under `~/.codex/sessions/YYYY/MM/DD/*.jsonl` (plus the first 32 KiB header for `cwd`), reconstructing recent turns, commentary, tool counts, and final answers with zero size-limit failure.
- When `continueTask` detects a mega-thread, it bypasses `startTurn`'s pre-send `read_thread` and sends directly over the pipe.
- Once a thread's rollout reaches **15 MiB+**, Gemini Desk surfaces a subtle **Handoff to New Thread** chip so you can summarize milestones and cleanly hand off to a fresh Codex thread in the same registered project.

### Default Model & Reasoning Effort Inheritance (`#normalizeModelThinking`)
- By default, `codex_delegate_task` and `codex_continue_task` **omit both `model` and `thinking`** so Codex Desktop inherits your `~/.codex/config.toml` defaults (including high or `persistent` reasoning efforts).
- Passing `model` without `thinking` causes Codex Desktop to reset reasoning effort to `medium`; the bridge detects redundant default `model` overrides and strips them to prevent accidental effort downgrades.
- If a requested reasoning effort (such as `persistent`) is configured in `config.toml` but not yet enumerated in Desktop's `create_thread` tool schema, the bridge automatically omits overrides so Desktop inherits it cleanly.

### Post-Create Permission & Effort Verification (`readRolloutInitialSettings`)
On newer Codex Desktop releases, `create_thread` over the tools pipe can start a thread in a restricted profile (`workspace-write` / `on-request`)—especially for `projectless` threads—even when `config.toml` requests Full Access.
- Right after `delegateTask` creates a thread, the bridge briefly polls for the new thread's rollout header (`turn_context` / `thread_settings_applied`) and returns `effectiveSettings`.
- If the thread did not start in Full Access (`approvalPolicy: "never"` + `:danger-full-access`), the bridge immediately returns a clear `permissionWarning` so you can switch it in Codex Desktop before the task silently hangs on an approval dialog.

### Independent Git Verification (`server/lib/git-summary.mjs`)
Every `codex_inspect_task`, `codex_briefing`, and completed `codex_delegate_task` / `codex_continue_task` runs a read-only `git status --short` + `git diff --stat` directly on disk—independent of Codex's own summary—so Gemini and the user always see ground-truth file changes.
