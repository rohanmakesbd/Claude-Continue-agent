BEGIN;
CREATE TABLE IF NOT EXISTS accounts (
 id uuid PRIMARY KEY, name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
 platform text NOT NULL CHECK (platform IN ('code','website','desktop')), created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS sessions (
 id uuid PRIMARY KEY, account_id uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
 name text NOT NULL CHECK (length(name) BETWEEN 1 AND 150), project text NOT NULL DEFAULT '',
 status text NOT NULL CHECK (status IN ('unknown','running','waiting','limited','completed','failed')),
 updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sessions_account_idx ON sessions(account_id);
CREATE TABLE IF NOT EXISTS activity (
 id uuid PRIMARY KEY, account_id uuid REFERENCES accounts(id) ON DELETE SET NULL,
 session_id uuid REFERENCES sessions(id) ON DELETE SET NULL, message text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS activity_created_idx ON activity(created_at DESC);
COMMIT;
