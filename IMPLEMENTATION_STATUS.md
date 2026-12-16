# RCC implementation status (verified in this checkout)

This is a delivery checklist and an explicit boundary against overclaiming. Version remains **0.1.0**. No Windows build or real Claude account/environment was available in this workspace.

## Implemented and tested here

- [x] Existing Node/Fastify and PostgreSQL manual account/session tracker preserved.
- [x] Origin checks, password login, rate limiting, HTTP security headers, database health endpoint remain in place.
- [x] Tauri desktop UI has Dashboard, local Claude Account Profiles, Diagnostics, Settings, and About navigation; account profile CRUD persists in SQLite without storing credentials. Dashboard displays actual metadata records read from the opt-in local hook log.
- [x] Existing Tauri settings persistence, tray menu/open/exit flow, close-to-tray behavior, and per-user startup toggle remain in place. Tray click now opens the window. Emergency Stop persists tray mode OFF, disables startup, and exits RCC; it explicitly does not stop Claude Code.
- [x] Claude Code hook manager installs/removes observer hooks idempotently, preserves unrelated settings, writes a backup, does not edit managed settings, and now offers read-only diagnostics.
- [x] Hook observer recognizes the requested event names, validates account/session IDs, stores only selected metadata in a local JSONL log, caps the log at 2 MiB, and never emits a hook decision. Desktop reads this actual local log and renders recent event records. It does not transmit events to the web dashboard or control the originating session.
- [x] Pure, fail-closed quota-notification policy recognizes `quota_auto_resume_fired`, `quota_auto_resume_stale`, and `quota_auto_resume_disabled`; a successful native resume is explicitly classified as “do not send duplicate Continue.” Recovery eligibility requires independently verified reset, retry permission, and exact session match. This policy is not wired to a remote controller and does not send prompts.
- [x] Existing Android-oriented PWA shell, static asset service worker, and manual tracking dashboard remain. Owner UI can create/claim one-time pairing codes, list and revoke devices; paired browsers authenticate with rotated HttpOnly cookie tokens and are read-only. Installability has not been verified on a device.
- [x] Chrome extension stores a local browser-profile ID and optional account label/UUID, and keeps visible-page usage/question/waiting indicators explicitly best-effort and local-only.
- [x] Node syntax checks and isolated unit tests pass in this workspace (see current test run).

## Not implemented / not acceptance-tested

- [ ] A continuously running local desktop agent, event forwarding, authenticated desktop relay client, WebSocket server/relay, or remote session control. Device pairing/revocation exists but paired devices are read-only and do not connect to an agent.
- [x] One-time device pairing codes and QR links (five-minute expiry), hashed token storage, short-lived access tokens, HttpOnly browser cookies, refresh rotation, owner listing and revocation, and device audit records are implemented in the backend/PWA. Paired devices are deliberately read-only in this build.
- [ ] Multi-user identity, WebSocket relay, event/question/permission APIs, push subscriptions or Web Push delivery. Device pairing does not yet connect a Windows agent or deliver remote actions.
- [ ] Interactive Claude Code question/permission control, deferred-tool response, MCP elicitation reply, risk policy, approval audit, and safe remote answer delivery. Current hooks observe only and do not return decisions.
- [ ] Auto-continue execution, reset verification, retries/cooldowns, real session resumption, Website recovery, or real quota event delivery to the UI. The quota helper is policy-only.
- [ ] Official Agent SDK integration, Claude Code managed-session lifecycle, model/effort mutation, Website control, Desktop control, Chrome-to-agent communications, or Claude account authentication.
- [ ] Full 18-section dashboard, task history, export/deletion workflows beyond existing account deletion, true usage monitoring, or complete Bengali localization.
- [ ] Tauri signed updater, public update key, signed artifacts, update manifest, download/installation flow.
- [ ] Successful Windows NSIS build, EXE artifact, GitHub Release, HTTPS deployment, real device PWA install, real push test, real Claude session test, or real Windows startup/tray verification.

## Manual Claude Code hook check (observer only)

1. Make a backup of the intended per-user `~/.claude/settings.json` and close Claude Code before editing.
2. Use a real account UUID from the RCC dashboard. Run `node integration/claude-code/manage.js diagnose UUID` first; it makes no changes. It reports the detected CLI version and default managed-settings presence where possible.
3. Read the diagnostic output. It will state that this is metadata observation only and does not answer questions, decide permissions, relay, or control sessions.
4. Only after reviewing the target path and backup implications, install explicitly with `node integration/claude-code/manage.js install UUID --yes`; use `--settings PATH` for an explicitly chosen profile settings file. It does not modify `managed-settings.json`.
5. Start a disposable Claude Code session and inspect `~/.rcc/claude-code-events.jsonl`. Confirm the account and session IDs. Do not interpret this local file as a connection to the RCC dashboard.
6. Remove only RCC command hooks with `node integration/claude-code/manage.js remove UUID --yes [--settings PATH]`; verify unrelated settings remain.
7. Never use this observer as a remote permission gate or a session-resume mechanism. No real Claude environment was available for testing during this implementation.
