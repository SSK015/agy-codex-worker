# Security Policy

## Supported Versions

Until `1.0.0`, only the latest commit on the default branch is supported.

## Reporting a Vulnerability

Do **not** open a public issue containing local paths, credentials, Codex session transcripts, or private repository details. Please use GitHub's private security advisory flow on this repository.

## Security & Privilege Boundaries

`agy-codex-worker` runs strictly on the local machine as an Antigravity stdio MCP server and never opens an HTTP or WebSocket network listener.

1. **Verified Local Pipe Ownership (Windows)**
   `server/vendor/codex-bridge/desktop-app-tools-discovery.mjs` and `scripts/query-desktop-app-tools.ps1` enumerate only `\\.\pipe\codex-*` pipes within the current Windows login session and verify via `GetNamedPipeServerProcessId` + `Win32_Process` that the pipe owner is the packaged Codex Desktop process before connecting.

2. **Single-Writer Separation**
   The bundled `codex-session-chief` subagent and direct `agy` CLI Gemini Desk sessions are instructed not to modify project files directly (`EnableWriteTools: false` for subagents). **Codex Desktop remains the sole code writer**, and prompts drafted by Gemini require explicit user approval (`Approve & Send`) before dispatching to Codex Desktop.

3. **Local Plugin Data Only**
   Runtime state (watchlist slots/aliases, Gemini Desk conversation history, and pasted screenshot attachments) is stored locally under `${PLUGIN_DATA}` (defaulting to `~/.gemini/antigravity/plugin_data/codex-desktop-worker/`). Nothing is uploaded to third-party servers by this plugin; prompts and screenshots are sent only to your authenticated local `agy` CLI and local Codex Desktop instance.

4. **Attachment Path Safety**
   `codex_desk_image` strictly validates attachment IDs against `/^[a-zA-Z0-9._-]+$/` (rejecting `..` traversal) and serves only files inside the plugin's `attachments/` directory.

5. **Permission Visibility on New Threads**
   After `codex_delegate_task` creates a new Codex Desktop thread, the bridge inspects the newly created rollout header on disk and surfaces `permissionWarning` whenever Codex Desktop starts a thread in a restricted profile (`workspace-write` / `on-request`) instead of Full Access, preventing silent hangs without bypassing Codex Desktop's permission controls.
