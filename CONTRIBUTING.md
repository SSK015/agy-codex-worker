# Contributing

Contributions, bug reports, and compatibility updates for new Codex Desktop or Antigravity releases are welcome!

## Development Setup

Requirements:
- Windows 10/11 with **Codex Desktop** running and signed in
- **Antigravity** (`agy` CLI installed and signed in)
- **Node.js 22+**

Install dev dependencies (only needed if you modify `ui-src/`):

```powershell
npm install
```

## Editing the MCP App Dashboard UI

1. Edit source files under `ui-src/` (`app.js`, `styles.css`, `template.html`).
2. Rebuild the pre-bundled single-file HTML:

   ```powershell
   npm run build:ui
   ```

3. Sync into your local Antigravity plugin folder to test live:

   ```powershell
   .\scripts\install.ps1
   ```

   Then refresh `codex-desktop-worker_bridge` in Antigravity's **MCP Servers** panel.

## Checks Before Opening a PR

Run all checks locally and make sure everything passes cleanly:

```powershell
npm run check
npm test
npm run release:check
agy plugin validate . --strict
```

Never commit personal paths, usernames, real session transcripts, Codex thread UUIDs, screenshots from private repos, or credentials.
