# Notice

Copyright 2026 SSK015

**AGY Codex Worker** (`codex-desktop-worker`) is an independent, unofficial open-source project. It is not affiliated with, endorsed by, or supported by OpenAI or Google.

OpenAI and Codex may be trademarks of OpenAI. Google, Gemini, and Antigravity may be trademarks of Google LLC. This repository does not include or redistribute the Codex Desktop application, Codex CLI, Antigravity application, models, credentials, or any proprietary binary or service.

## Compatibility Note

The bridge talks to a live local Windows **Codex Desktop** instance via its native `codex_app` Named Pipe and reads local rollout files under `~/.codex/sessions/` as a read-only fallback when a session exceeds Desktop's pipe response size cap. Upstream Desktop tool schemas and permission defaults may change when Codex Desktop updates.

## Third-Party & Vendored Notices

1. **Codex Desktop Pipe Modules (`server/vendor/codex-bridge/`)**
   Vendored from [SSK015/codex-mobile-web-bridge](https://github.com/SSK015/codex-mobile-web-bridge) under the Apache License, Version 2.0 (`Copyright 2026 SSK015`). See `server/vendor/codex-bridge/LICENSE` and `server/vendor/codex-bridge/NOTICE.md`.

2. **Prebuilt MCP App UI Bundle (`server/ui/dashboard.html`)**
   Built from `ui-src/` using `scripts/build-ui.mjs` (`esbuild`, MIT License) and bundles `@modelcontextprotocol/ext-apps` (MIT License) along with its transitive validation library `zod` (MIT License) so the plugin runs with zero runtime npm dependencies under Antigravity's strict single-file MCP App CSP. Regenerate `server/ui/dashboard.html` after editing `ui-src/` via `npm install && npm run build:ui`.
