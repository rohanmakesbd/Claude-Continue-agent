# Security model (RCC v1.0.0)

RCC is a **single-owner, self-hosted** control plane. It is not a multi-tenant service and has not been externally audited.

## What RCC never stores or asks for
- Claude passwords, cookies, session tokens, or OAuth tokens. Sign in to Claude only inside the official Claude apps/browser.
- Raw conversation content. Hook events are reduced to metadata (event name, account/session IDs, project name, timestamps, notification type). MCP elicitation form fields are displayed to the owner but not stored beyond the pending request row.
- The Chrome extension sends only a page-state classification (`possible-limit | question | working | ok | unknown`), a profile UUID and a reason string — never page text.

## Secrets
| Secret | Storage | Notes |
|---|---|---|
| Owner password | env `RCC_PASSWORD` (≥16 chars) | compared with constant-time equality |
| Owner session token | SHA-256 hash in `rcc_owner_sessions` | HttpOnly, SameSite=Strict cookie, 8h |
| Device access token | SHA-256 hash in `rcc_devices.access_token_hash` | 15 min, bearer or HttpOnly cookie |
| Device refresh token | SHA-256 hash; rotated on every refresh | 30 days, single use |
| WebSocket ticket | SHA-256 hash in `rcc_ws_tickets` | single use, 60 s |
| Hook / extension secrets | SHA-256 hash on `accounts` | shown once at generation |
| Local API token | shell SQLite settings / agent state | header `x-rcc-local-token` on loopback only |
| VAPID private key | env or `rcc_settings` | used to sign Web Push |

## Permission safety
- No universal "Allow All". Standing rules reject wildcard tool names and wildcard patterns; a `Bash` allow rule requires a concrete command prefix.
- Risk tiers (`shared/risk.js`): read-only tools are low risk; `Write`/`Edit` are medium; `Bash`/`WebFetch`/`Task` and unknown tools are high risk. High-risk requests show an explicit confirmation in the UI.
- `AskUserQuestion` and `Elicitation` are never auto-answered by rules.
- "Always allow" returns only the permission suggestion Claude itself produced (`destination: localSettings`/`session`), scoped to that rule; "Never allow" creates a deny rule for the whole tool on the account.
- `bypassPermissions` and `session.start` are refused for paired-device (phone) credentials; only the owner session can start sessions.
- Deny rules always win over allow rules.

## Auto Continue safety
- RCC never bypasses a usage limit. A resume job is only sent after the reported reset time (+ lead seconds), once per reset window (dedupe key), up to `maxAttempts`.
- Native Claude auto-resume observed on the session skips the pending RCC job (no duplicate Continue).
- After sending, the job is verified: session running/completed → `verified`; still limited → `failed` with a notification and no blind retry.
- External terminal sessions cannot be injected; RCC stages the prompt for the session's next prompt via the bridge.

## Network & process hardening
- Backend: state-changing requests require an origin matching `PUBLIC_ORIGIN` or the request Host; cookies are `SameSite=Strict` (+`Secure` when the origin is HTTPS); rate limiting on auth/pairing/decisions/commands; CSP and security headers on static assets; 32 KB body limit.
- Relay `/ws`: single-use ticket; agent/device/owner roles; heartbeat timeouts; invalid frames dropped.
- Local agent API: binds `127.0.0.1` only; requires loopback `Host` (exact match against `127.0.0.1`, `localhost`, `[::1]`, with the configured port); requires a loopback `Origin` on writes; optional-but-recommended `x-rcc-local-token`; CSP `default-src 'self'`; static file path traversal blocked; body cap 1 MB.
- Claude Code hooks: written only to a regular non-symlink settings file, with a timestamped backup, atomic temp+rename, `managed-settings.json` refused, unrelated settings preserved. Bridge hooks fail open (print nothing, exit 0) when the agent is offline or a request times out.
- Desktop shell: no network scope in the webview; the Rust proxy only forwards `/api/*` and `/local/*` to the loopback agent and injects the local token; child agent is launched without a console window; autostart is per-user.

## Known limitations
- One shared owner password; no MFA, no per-user accounts.
- Database contents (account names, session metadata, request summaries, answers) are not encrypted at rest.
- VAPID keys auto-generated at first start are not rotated automatically.
- Tests use an in-memory PostgreSQL emulator (pg-mem); no real PostgreSQL or Windows host was available in the development sandbox.
- No third-party audit. Review before exposing beyond localhost; always use HTTPS (reverse proxy) so cookies (`Secure`) and Web Push work.
