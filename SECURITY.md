# Security

This repository is an incomplete experimental foundation, not a secure remote-control product. Keep it on localhost; do not expose it publicly or store sensitive project content in it. The current authentication is a single shared password with process-local sessions; it has not undergone security review. Database records are not encrypted by the application. No Claude credentials, cookies, or tokens should be entered into this software.

Report security issues privately to the repository owner; do not include passwords or tokens in reports. Rotate the RCC_PASSWORD and restart the service to invalidate sessions. Delete `.env` only after retaining any credentials needed to access your database; deleting the database volume irreversibly removes stored records.

The opt-in Claude Code hooks retain account and session identifiers locally in a growing JSONL file; they do not yet have automatic retention. Protect and delete that file as appropriate. The extension reads rendered text only when explicitly invoked, and does not transmit it. Neither component has received a security review.

---

## RCC 1.0.0 — Security Architecture (Addendum)

### Device authentication (pairing → tokens)

- **Pairing codes**: `RCC-XXXX-XXXX` (unambiguous alphabet), single-use, 5-minute expiry,
  created only by an authenticated owner. Redemption issues the device record.
- **Access token**: 32 random bytes (base64url), 15-minute TTL, stored **only as SHA-256
  hash**; compared with `crypto.timingSafeEqual`.
- **Refresh token**: 30-day TTL, **rotated on every use** — the old refresh hash is replaced
  atomically (`WHERE refresh_hash = old`), so a stolen/leaked old token dies on first use.
- **Revocation**: owner (or the device itself) can revoke; revoking deletes push
  subscriptions and invalidates both tokens. Revoked devices are rejected on HTTP and on
  WebSocket upgrade.
- **CSRF**: cookie-authenticated state-changing requests require an exact `Origin` match
  (`PUBLIC_ORIGIN`, plus the Arena preview origin pattern). Bearer-authenticated requests
  carry their own credential and are origin-independent; browser WebSocket upgrades with an
  `Origin` header must match, while header-less native clients (local agent) authenticate
  by token only.

### Permission model — no universal allow-all

| Risk | Behavior |
|------|----------|
| **low** | May be pre-approved by an explicit per-account rule (`Read*`, exact names). Rules with `decision=allow` on medium/high are rejected by a DB `CHECK` constraint **and** by API validation. |
| **medium** | Always requires a human decision (phone or desktop). |
| **high** | Always requires an explicit human decision, every time. |

- Decision options: `allow_once`, `allow_session`, `deny` — there is no "allow everything".
- **Fail-safe timeout**: if no decision arrives within `RCC_PERMISSION_TIMEOUT_MS`
  (default 10 min), the agent returns **deny** to Claude. Silence never grants access.
- Every decision is written to `audit_log` with actor (owner/device/agent), account, tool,
  risk and outcome.

### Account isolation

- Every account-scoped table carries `account_id` with FK cascade; question/permission/
  resume lookups always filter by `account_id` — never by client-supplied claims alone.
- Relay routing resolves the target agent through `sessions.account_id + external_key`
  bound to a desktop device; one account's decisions cannot reach another account's session.
- Enforced at three layers: SQL schema, decision layer (`src/decisions.js`), and the
  acceptance test `account isolation` in `test/agent-journey.test.js`.

### Auto-continue safety (never bypass limits)

- Resume requires a **real availability probe** (a minimal live query). If the probe still
  reports a limit, the engine backs off and retries up to `resumeMaxAttempts`, then fails —
  it never resumes "hoping" the limit expired.
- **Idempotency**: `resume_attempts.idempotency_key` is `UNIQUE` in the database; the agent
  also keeps in-flight/done sets. A duplicate continue is structurally impossible.
- **Native resume detection**: if Anthropic's own auto-resume is already running the
  session, RCC records `skipped_native_resume` and sends nothing.

### Push (Web Push / VAPID)

- VAPID keypair is generated once and persisted in the `settings` table (or supplied via
  `RCC_VAPID_PUBLIC_KEY` / `RCC_VAPID_PRIVATE_KEY` for multi-instance deployments).
- Private key material is never sent to clients; `/api/push/vapid-public-key` returns only
  the public key. Subscriptions are bound to a device id and deleted on revocation.

### Signed updates (Tauri)

- Public key ships in the app config; **private key exists only as the GitHub Actions
  secret `RCC_UPDATER_PRIVATE_KEY`** (password in `RCC_UPDATER_KEY_PASSWORD`).
- Signature verification is implemented by the Tauri updater plugin and is **never
  disabled or bypassed anywhere in this repository** — builds without secrets simply omit
  updater artifacts (`.github/workflows/release.yml`), they do not disable verification.
- `.github/workflows/updater.yml` refuses to run if secrets are missing or malformed.

### Local agent control plane

- The agent's HTTP API binds to `127.0.0.1` only (optional `localToken` via
  `X-RCC-Token`), so nothing on the network can start/stop sessions directly.
- Hook ingestion (`receive.js`) writes only allowlisted metadata and never blocks Claude;
  forwarding to the agent is best-effort with the JSONL file as the durable record.

### Operational notes

- Rate limiting: global 300 req/min, login 5/min, pairing redemption 10/min.
- `RCC_PASSWORD` must be ≥16 characters or the server refuses to start.
- Response headers: CSP (`default-src 'self'`), `X-Frame-Options: DENY`,
  `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`.
