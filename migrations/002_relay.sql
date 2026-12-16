-- RCC 002: Secure Relay, Device Pairing, Question/Permission round-trip,
-- Auto-Continue resume ledger, Push, Model/Effort, History & Analytics.
-- All ids are UUIDs. Every account-scoped row carries account_id so that
-- account isolation is enforced at the database level, not only in code.

-- --- Device pairing & device registry ---
CREATE TABLE IF NOT EXISTS pairing_codes (
  code          TEXT PRIMARY KEY,
  scope         TEXT NOT NULL CHECK (scope IN ('mobile','desktop','browser','extension')),
  label         TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at    TIMESTAMPTZ NOT NULL,
  used_at       TIMESTAMPTZ,
  created_by    TEXT NOT NULL DEFAULT 'owner'
);

CREATE TABLE IF NOT EXISTS devices (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name            TEXT NOT NULL,
  type            TEXT NOT NULL CHECK (type IN ('desktop','mobile','browser','extension')),
  token_hash      TEXT NOT NULL,          -- SHA-256 of access token
  refresh_hash    TEXT,                   -- SHA-256 of refresh token (rotated)
  access_expires  TIMESTAMPTZ,
  refresh_expires TIMESTAMPTZ,
  revoked         BOOLEAN NOT NULL DEFAULT FALSE,
  last_seen       TIMESTAMPTZ,
  user_agent      TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS devices_type_idx ON devices (type) WHERE revoked = FALSE;

-- --- Claude accounts & sessions: live state columns ---
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS model TEXT;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS effort TEXT CHECK (effort IN ('low','medium','high','max'));
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS usage_status TEXT NOT NULL DEFAULT 'unknown'
  CHECK (usage_status IN ('unknown','available','limited','waiting_reset','resuming','error'));
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS usage_checked_at TIMESTAMPTZ;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS usage_detail JSONB;

ALTER TABLE sessions ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'unknown'
  CHECK (status IN ('unknown','running','waiting','limited','completed','failed','paused'));
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS model TEXT;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS effort TEXT CHECK (effort IN ('low','medium','high','max'));
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS title TEXT;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS waiting_reason TEXT;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS last_event_at TIMESTAMPTZ;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS device_id UUID REFERENCES devices (id) ON DELETE SET NULL;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS external_key TEXT; -- external session key (hooks path)
CREATE UNIQUE INDEX IF NOT EXISTS sessions_account_external_idx
  ON sessions (account_id, external_key) WHERE external_key IS NOT NULL;

-- --- Pending questions (Claude asks; phone answers) ---
CREATE TABLE IF NOT EXISTS questions (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id        UUID NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  session_id        TEXT NOT NULL,
  question          TEXT NOT NULL,
  options           JSONB,                -- [{label, description}]
  multi_select      BOOLEAN NOT NULL DEFAULT FALSE,
  status            TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','answered','expired','cancelled')),
  answer            JSONB,                -- {selectedOptions:[labels], freeText}
  answered_by       UUID REFERENCES devices (id) ON DELETE SET NULL,
  origin            TEXT,                 -- 'sdk-ask' | 'mcp-elicitation' | 'hook'
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  answered_at       TIMESTAMPTZ,
  expires_at        TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS questions_status_idx ON questions (status, created_at DESC);
CREATE INDEX IF NOT EXISTS questions_account_idx ON questions (account_id, status);
CREATE INDEX IF NOT EXISTS questions_session_idx ON questions (account_id, session_id);

-- --- Permission requests (Claude wants tool approval; phone Allow/Deny) ---
CREATE TABLE IF NOT EXISTS permissions (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id        UUID NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  session_id        TEXT NOT NULL,
  tool_name         TEXT NOT NULL,
  tool_input        JSONB,
  risk              TEXT NOT NULL DEFAULT 'medium' CHECK (risk IN ('low','medium','high')),
  status            TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','allowed','denied','expired','cancelled')),
  decision          TEXT CHECK (decision IN ('allow','deny','allow_once','allow_session')),
  decided_by        UUID REFERENCES devices (id) ON DELETE SET NULL,
  origin            TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at        TIMESTAMPTZ,
  expires_at        TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS permissions_status_idx ON permissions (status, created_at DESC);
CREATE INDEX IF NOT EXISTS permissions_account_idx ON permissions (account_id, status);

-- --- Permission rules: Low-risk pre-approval only. NEVER a universal allow-all.
-- decision is restricted to allow/deny; 'allow' only valid when risk='low'.
CREATE TABLE IF NOT EXISTS permission_rules (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id    UUID NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  tool_pattern  TEXT NOT NULL,            -- glob-ish: exact name or prefix* (e.g. "Read*", "Bash(git status)")
  risk          TEXT NOT NULL CHECK (risk IN ('low','medium','high')),
  decision      TEXT NOT NULL CHECK (decision IN ('allow','deny')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT allow_only_low CHECK (NOT (decision = 'allow' AND risk <> 'low'))
);
CREATE INDEX IF NOT EXISTS permission_rules_account_idx ON permission_rules (account_id);

-- --- Auto-Continue resume ledger: duplicate prevention is a DB constraint ---
CREATE TABLE IF NOT EXISTS resume_attempts (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id      UUID NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  session_id      TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,   -- accountId:sessionId:limitEventId
  status          TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','verified','resuming','resumed','skipped_native_resume','failed')),
  detail          JSONB,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS resume_attempts_account_idx ON resume_attempts (account_id, session_id);

-- --- Usage / limit events ---
CREATE TABLE IF NOT EXISTS usage_events (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  UUID NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  session_id  TEXT,
  kind        TEXT NOT NULL
    CHECK (kind IN ('limit_reached','limit_reset','rate_limited','reset_verified','reset_failed','checkpoint')),
  detail      JSONB,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS usage_events_account_idx ON usage_events (account_id, created_at DESC);

-- --- Push subscriptions (Web Push / VAPID) ---
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  device_id   UUID NOT NULL REFERENCES devices (id) ON DELETE CASCADE,
  endpoint    TEXT NOT NULL UNIQUE,
  p256dh      TEXT NOT NULL,
  auth        TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- --- Notification history ---
CREATE TABLE IF NOT EXISTS notifications (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  UUID REFERENCES accounts (id) ON DELETE CASCADE,
  session_id  TEXT,
  device_id   UUID REFERENCES devices (id) ON DELETE SET NULL,
  type        TEXT NOT NULL
    CHECK (type IN ('question','permission','limited','completed','failed','info')),
  title       TEXT NOT NULL,
  body        TEXT,
  payload     JSONB,
  read_at     TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS notifications_recent_idx ON notifications (created_at DESC);
CREATE INDEX IF NOT EXISTS notifications_account_idx ON notifications (account_id, created_at DESC);

-- --- Audit log: who approved what, when ---
CREATE TABLE IF NOT EXISTS audit_log (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_type  TEXT NOT NULL CHECK (actor_type IN ('owner','device','agent','system')),
  actor_id    TEXT,
  action      TEXT NOT NULL,
  target_type TEXT,
  target_id   TEXT,
  account_id  UUID REFERENCES accounts (id) ON DELETE SET NULL,
  detail      JSONB,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS audit_recent_idx ON audit_log (created_at DESC);
CREATE INDEX IF NOT EXISTS audit_account_idx ON audit_log (account_id, created_at DESC);

-- --- Model/effort change history ---
CREATE TABLE IF NOT EXISTS model_changes (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  UUID NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
  session_id  TEXT,
  model_from  TEXT,
  model_to    TEXT,
  effort_from TEXT,
  effort_to   TEXT,
  applied     BOOLEAN NOT NULL DEFAULT FALSE,
  detail      JSONB,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS model_changes_account_idx ON model_changes (account_id, created_at DESC);

-- Key/value settings (VAPID keys, app flags)
CREATE TABLE IF NOT EXISTS settings (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 001 created sessions.status without 'paused' and without a default.
ALTER TABLE sessions DROP CONSTRAINT IF EXISTS sessions_status_check;
ALTER TABLE sessions ADD CONSTRAINT sessions_status_check
  CHECK (status IN ('unknown','running','waiting','limited','completed','failed','paused'));
ALTER TABLE sessions ALTER COLUMN status SET DEFAULT 'unknown';
