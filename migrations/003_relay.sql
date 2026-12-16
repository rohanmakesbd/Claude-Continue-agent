BEGIN;

-- Descriptive metadata on paired devices: which devices are desktop agents.
ALTER TABLE rcc_devices ADD COLUMN IF NOT EXISTS agent boolean NOT NULL DEFAULT false;
ALTER TABLE rcc_devices ADD COLUMN IF NOT EXISTS agent_version text;

-- Persistent owner sessions so a backend restart does not sign the owner out.
CREATE TABLE IF NOT EXISTS rcc_owner_sessions (
  token_hash bytea PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  user_agent text NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS rcc_owner_sessions_expiry_idx ON rcc_owner_sessions(expires_at);

-- One-time WebSocket tickets (opaque, 60 seconds, single use).
CREATE TABLE IF NOT EXISTS rcc_ws_tickets (
  ticket_hash bytea PRIMARY KEY,
  device_id uuid REFERENCES rcc_devices(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('agent', 'device', 'owner')),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz
);

-- Live state reported by the local desktop agent.
CREATE TABLE IF NOT EXISTS rcc_agent_state (
  device_id uuid PRIMARY KEY REFERENCES rcc_devices(id) ON DELETE CASCADE,
  version text NOT NULL DEFAULT '',
  platform text NOT NULL DEFAULT '',
  capabilities jsonb NOT NULL DEFAULT '{}'::jsonb,
  online boolean NOT NULL DEFAULT false,
  last_seen_at timestamptz,
  connected_at timestamptz,
  stats jsonb NOT NULL DEFAULT '{}'::jsonb
);

-- Claude sessions observed or managed by an agent.
CREATE TABLE IF NOT EXISTS rcc_claude_sessions (
  id uuid PRIMARY KEY,
  device_id uuid NOT NULL REFERENCES rcc_devices(id) ON DELETE CASCADE,
  account_id uuid REFERENCES accounts(id) ON DELETE SET NULL,
  claude_session_id text NOT NULL,
  title text NOT NULL DEFAULT '',
  project text NOT NULL DEFAULT '',
  cwd text NOT NULL DEFAULT '',
  source text NOT NULL DEFAULT 'hook' CHECK (source IN ('sdk', 'hook', 'manual')),
  status text NOT NULL DEFAULT 'unknown' CHECK (status IN ('starting','running','waiting','limited','completed','failed','stopped','unknown')),
  model text NOT NULL DEFAULT '',
  effort text NOT NULL DEFAULT '',
  permission_mode text NOT NULL DEFAULT '',
  last_error text NOT NULL DEFAULT '',
  cost_usd double precision NOT NULL DEFAULT 0,
  num_turns integer NOT NULL DEFAULT 0,
  meta jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  last_event_at timestamptz,
  UNIQUE (device_id, claude_session_id)
);
CREATE INDEX IF NOT EXISTS rcc_claude_sessions_account_idx ON rcc_claude_sessions(account_id);
CREATE INDEX IF NOT EXISTS rcc_claude_sessions_device_idx ON rcc_claude_sessions(device_id);

-- Claude questions (AskUserQuestion / Elicitation) waiting for a human answer.
CREATE TABLE IF NOT EXISTS rcc_questions (
  id uuid PRIMARY KEY,
  request_id text NOT NULL,
  device_id uuid NOT NULL REFERENCES rcc_devices(id) ON DELETE CASCADE,
  account_id uuid REFERENCES accounts(id) ON DELETE SET NULL,
  claude_session_id text NOT NULL DEFAULT '',
  kind text NOT NULL DEFAULT 'question' CHECK (kind IN ('question', 'elicitation')),
  tool_use_id text NOT NULL DEFAULT '',
  questions jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','answered','cancelled','expired')),
  answers jsonb NOT NULL DEFAULT '{}'::jsonb,
  response text NOT NULL DEFAULT '',
  requested_at timestamptz NOT NULL DEFAULT now(),
  answered_at timestamptz,
  answered_by_device_id uuid REFERENCES rcc_devices(id) ON DELETE SET NULL,
  expires_at timestamptz NOT NULL,
  UNIQUE (device_id, request_id)
);
CREATE INDEX IF NOT EXISTS rcc_questions_status_idx ON rcc_questions(status);

-- Tool permission requests waiting for Allow/Deny.
CREATE TABLE IF NOT EXISTS rcc_permission_requests (
  id uuid PRIMARY KEY,
  request_id text NOT NULL,
  device_id uuid NOT NULL REFERENCES rcc_devices(id) ON DELETE CASCADE,
  account_id uuid REFERENCES accounts(id) ON DELETE SET NULL,
  claude_session_id text NOT NULL DEFAULT '',
  tool_use_id text NOT NULL DEFAULT '',
  tool_name text NOT NULL,
  summary text NOT NULL DEFAULT '',
  risk text NOT NULL DEFAULT 'high' CHECK (risk IN ('low','medium','high')),
  suggestions jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','allowed','denied','cancelled','expired','auto_allowed','auto_denied')),
  decision jsonb NOT NULL DEFAULT '{}'::jsonb,
  reason text NOT NULL DEFAULT '',
  requested_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  decided_by_device_id uuid REFERENCES rcc_devices(id) ON DELETE SET NULL,
  expires_at timestamptz NOT NULL,
  UNIQUE (device_id, request_id)
);
CREATE INDEX IF NOT EXISTS rcc_permission_status_idx ON rcc_permission_requests(status);

-- Standing permission rules (Low risk allow, never a blanket allow-all).
CREATE TABLE IF NOT EXISTS rcc_permission_rules (
  id uuid PRIMARY KEY,
  account_id uuid REFERENCES accounts(id) ON DELETE CASCADE,
  tool_name text NOT NULL,
  pattern text NOT NULL DEFAULT '',
  behavior text NOT NULL CHECK (behavior IN ('allow','deny')),
  risk text NOT NULL DEFAULT 'medium' CHECK (risk IN ('low','medium','high')),
  note text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS rcc_permission_rules_account_idx ON rcc_permission_rules(account_id);

-- Usage / quota observations and auto-continue scheduling.
CREATE TABLE IF NOT EXISTS rcc_usage_events (
  id uuid PRIMARY KEY,
  device_id uuid REFERENCES rcc_devices(id) ON DELETE CASCADE,
  account_id uuid REFERENCES accounts(id) ON DELETE SET NULL,
  claude_session_id text NOT NULL DEFAULT '',
  kind text NOT NULL,
  resets_at timestamptz,
  utilization double precision,
  rate_limit_type text NOT NULL DEFAULT '',
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS rcc_usage_events_time_idx ON rcc_usage_events(created_at DESC);

CREATE TABLE IF NOT EXISTS rcc_resume_jobs (
  id uuid PRIMARY KEY,
  dedupe_key text NOT NULL UNIQUE,
  device_id uuid NOT NULL REFERENCES rcc_devices(id) ON DELETE CASCADE,
  account_id uuid REFERENCES accounts(id) ON DELETE SET NULL,
  claude_session_id text NOT NULL,
  scheduled_for timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','sent','verified','failed','skipped','cancelled')),
  attempts integer NOT NULL DEFAULT 0,
  note text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS rcc_resume_jobs_due_idx ON rcc_resume_jobs(state, scheduled_for);

-- Web Push subscriptions owned by paired devices.
CREATE TABLE IF NOT EXISTS rcc_push_subscriptions (
  id uuid PRIMARY KEY,
  device_id uuid NOT NULL REFERENCES rcc_devices(id) ON DELETE CASCADE,
  endpoint text NOT NULL UNIQUE,
  p256dh text NOT NULL,
  auth text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_success_at timestamptz,
  failure_count integer NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS rcc_push_device_idx ON rcc_push_subscriptions(device_id);

-- Notification history (also surfaced in the mobile PWA).
CREATE TABLE IF NOT EXISTS rcc_notifications (
  id uuid PRIMARY KEY,
  device_id uuid REFERENCES rcc_devices(id) ON DELETE CASCADE,
  account_id uuid REFERENCES accounts(id) ON DELETE SET NULL,
  kind text NOT NULL CHECK (kind IN ('question','permission','usage','completed','failed','system','agent')),
  title text NOT NULL,
  body text NOT NULL DEFAULT '',
  data jsonb NOT NULL DEFAULT '{}'::jsonb,
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS rcc_notifications_time_idx ON rcc_notifications(created_at DESC);

-- Bounded event log for history / analytics.
CREATE TABLE IF NOT EXISTS rcc_events (
  id uuid PRIMARY KEY,
  event_id text NOT NULL,
  device_id uuid REFERENCES rcc_devices(id) ON DELETE CASCADE,
  account_id uuid REFERENCES accounts(id) ON DELETE SET NULL,
  claude_session_id text NOT NULL DEFAULT '',
  type text NOT NULL,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (device_id, event_id)
);
CREATE INDEX IF NOT EXISTS rcc_events_time_idx ON rcc_events(created_at DESC);

-- Website observations reported by the Chrome extension (best effort).
CREATE TABLE IF NOT EXISTS rcc_website_observations (
  id uuid PRIMARY KEY,
  account_id uuid REFERENCES accounts(id) ON DELETE CASCADE,
  profile_id text NOT NULL DEFAULT '',
  state text NOT NULL DEFAULT 'unknown',
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS rcc_website_obs_account_idx ON rcc_website_observations(account_id, created_at DESC);

-- Key/value settings (auto-continue toggles, notification preferences).
CREATE TABLE IF NOT EXISTS rcc_settings (
  key text PRIMARY KEY,
  value jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);

COMMIT;
