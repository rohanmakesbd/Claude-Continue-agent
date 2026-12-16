-- RCC SQLite schema (local mode / tests / Windows single-user).
-- Mirrors migrations/001_initial.sql + 002_relay.sql for PostgreSQL.
-- ids and timestamps are TEXT (ISO-8601 UTC); JSON columns are TEXT.

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS accounts (
  id              TEXT NOT NULL PRIMARY KEY,
  name            TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  platform        TEXT NOT NULL CHECK (platform IN ('code','website','desktop')),
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  model           TEXT,
  effort          TEXT CHECK (effort IS NULL OR effort IN ('low','medium','high','max')),
  usage_status    TEXT NOT NULL DEFAULT 'unknown'
    CHECK (usage_status IN ('unknown','available','limited','waiting_reset','resuming','error')),
  usage_checked_at TEXT,
  usage_detail    TEXT
);

CREATE TABLE IF NOT EXISTS devices (
  id              TEXT NOT NULL PRIMARY KEY,
  name            TEXT NOT NULL,
  type            TEXT NOT NULL CHECK (type IN ('desktop','mobile','browser','extension')),
  token_hash      TEXT NOT NULL,
  refresh_hash    TEXT,
  access_expires  TEXT,
  refresh_expires TEXT,
  revoked         INTEGER NOT NULL DEFAULT 0,
  last_seen       TEXT,
  user_agent      TEXT,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS devices_type_idx ON devices (type) WHERE revoked = 0;

CREATE TABLE IF NOT EXISTS sessions (
  id              TEXT NOT NULL PRIMARY KEY,
  account_id      TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name            TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 150),
  project         TEXT NOT NULL DEFAULT '',
  status          TEXT NOT NULL DEFAULT 'unknown'
    CHECK (status IN ('unknown','running','waiting','limited','completed','failed','paused')),
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  model           TEXT,
  effort          TEXT CHECK (effort IS NULL OR effort IN ('low','medium','high','max')),
  title           TEXT,
  waiting_reason  TEXT,
  last_event_at   TEXT,
  device_id       TEXT REFERENCES devices(id) ON DELETE SET NULL,
  external_key    TEXT
);
CREATE INDEX IF NOT EXISTS sessions_account_idx ON sessions(account_id);
CREATE UNIQUE INDEX IF NOT EXISTS sessions_account_external_idx
  ON sessions (account_id, external_key) WHERE external_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS activity (
  id          TEXT NOT NULL PRIMARY KEY,
  account_id  TEXT REFERENCES accounts(id) ON DELETE SET NULL,
  session_id  TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  message     TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS activity_created_idx ON activity(created_at DESC);

CREATE TABLE IF NOT EXISTS pairing_codes (
  code          TEXT PRIMARY KEY,
  scope         TEXT NOT NULL CHECK (scope IN ('mobile','desktop','browser','extension')),
  label         TEXT,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  expires_at    TEXT NOT NULL,
  used_at       TEXT,
  created_by    TEXT NOT NULL DEFAULT 'owner'
);

CREATE TABLE IF NOT EXISTS questions (
  id                TEXT NOT NULL PRIMARY KEY,
  account_id        TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  session_id        TEXT NOT NULL,
  question          TEXT NOT NULL,
  options           TEXT,
  multi_select      INTEGER NOT NULL DEFAULT 0,
  status            TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','answered','expired','cancelled')),
  answer            TEXT,
  answered_by       TEXT REFERENCES devices(id) ON DELETE SET NULL,
  origin            TEXT,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  answered_at       TEXT,
  expires_at        TEXT
);
CREATE INDEX IF NOT EXISTS questions_status_idx ON questions (status, created_at DESC);
CREATE INDEX IF NOT EXISTS questions_account_idx ON questions (account_id, status);
CREATE INDEX IF NOT EXISTS questions_session_idx ON questions (account_id, session_id);

CREATE TABLE IF NOT EXISTS permissions (
  id                TEXT NOT NULL PRIMARY KEY,
  account_id        TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  session_id        TEXT NOT NULL,
  tool_name         TEXT NOT NULL,
  tool_input        TEXT,
  risk              TEXT NOT NULL DEFAULT 'medium' CHECK (risk IN ('low','medium','high')),
  status            TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','allowed','denied','expired','cancelled')),
  decision          TEXT CHECK (decision IS NULL OR decision IN ('allow','deny','allow_once','allow_session')),
  decided_by        TEXT REFERENCES devices(id) ON DELETE SET NULL,
  origin            TEXT,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  decided_at        TEXT,
  expires_at        TEXT
);
CREATE INDEX IF NOT EXISTS permissions_status_idx ON permissions (status, created_at DESC);
CREATE INDEX IF NOT EXISTS permissions_account_idx ON permissions (account_id, status);

CREATE TABLE IF NOT EXISTS permission_rules (
  id            TEXT NOT NULL PRIMARY KEY,
  account_id    TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  tool_pattern  TEXT NOT NULL,
  risk          TEXT NOT NULL CHECK (risk IN ('low','medium','high')),
  decision      TEXT NOT NULL CHECK (decision IN ('allow','deny')),
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CONSTRAINT allow_only_low CHECK (NOT (decision = 'allow' AND risk <> 'low'))
);
CREATE INDEX IF NOT EXISTS permission_rules_account_idx ON permission_rules (account_id);

CREATE TABLE IF NOT EXISTS resume_attempts (
  id              TEXT NOT NULL PRIMARY KEY,
  account_id      TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  session_id      TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  status          TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','verified','resuming','resumed','skipped_native_resume','failed')),
  detail          TEXT,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS resume_attempts_account_idx ON resume_attempts (account_id, session_id);

CREATE TABLE IF NOT EXISTS usage_events (
  id          TEXT NOT NULL PRIMARY KEY,
  account_id  TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  session_id  TEXT,
  kind        TEXT NOT NULL
    CHECK (kind IN ('limit_reached','limit_reset','rate_limited','reset_verified','reset_failed','checkpoint')),
  detail      TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS usage_events_account_idx ON usage_events (account_id, created_at DESC);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id          TEXT NOT NULL PRIMARY KEY,
  device_id   TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  endpoint    TEXT NOT NULL UNIQUE,
  p256dh      TEXT NOT NULL,
  auth        TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS notifications (
  id          TEXT NOT NULL PRIMARY KEY,
  account_id  TEXT REFERENCES accounts(id) ON DELETE CASCADE,
  session_id  TEXT,
  device_id   TEXT REFERENCES devices(id) ON DELETE SET NULL,
  type        TEXT NOT NULL
    CHECK (type IN ('question','permission','limited','completed','failed','info')),
  title       TEXT NOT NULL,
  body        TEXT,
  payload     TEXT,
  read_at     TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS notifications_recent_idx ON notifications (created_at DESC);
CREATE INDEX IF NOT EXISTS notifications_account_idx ON notifications (account_id, created_at DESC);

CREATE TABLE IF NOT EXISTS audit_log (
  id          TEXT NOT NULL PRIMARY KEY,
  actor_type  TEXT NOT NULL CHECK (actor_type IN ('owner','device','agent','system')),
  actor_id    TEXT,
  action      TEXT NOT NULL,
  target_type TEXT,
  target_id   TEXT,
  account_id  TEXT REFERENCES accounts(id) ON DELETE SET NULL,
  detail      TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS audit_recent_idx ON audit_log (created_at DESC);
CREATE INDEX IF NOT EXISTS audit_account_idx ON audit_log (account_id, created_at DESC);

CREATE TABLE IF NOT EXISTS model_changes (
  id          TEXT NOT NULL PRIMARY KEY,
  account_id  TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  session_id  TEXT,
  model_from  TEXT,
  model_to    TEXT,
  effort_from TEXT,
  effort_to   TEXT,
  applied     INTEGER NOT NULL DEFAULT 0,
  detail      TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS model_changes_account_idx ON model_changes (account_id, created_at DESC);

CREATE TABLE IF NOT EXISTS settings (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL,
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
