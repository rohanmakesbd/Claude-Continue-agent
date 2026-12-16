BEGIN;
CREATE TABLE IF NOT EXISTS rcc_devices (
  id uuid PRIMARY KEY,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  kind text NOT NULL CHECK (kind IN ('desktop','mobile','browser')),
  access_token_hash bytea NOT NULL UNIQUE,
  access_expires_at timestamptz NOT NULL,
  refresh_token_hash bytea NOT NULL UNIQUE,
  refresh_expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz,
  revoked_at timestamptz
);
CREATE INDEX IF NOT EXISTS rcc_devices_active_idx ON rcc_devices(id) WHERE revoked_at IS NULL;
CREATE TABLE IF NOT EXISTS rcc_pairing_codes (
  code_hash bytea PRIMARY KEY,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  consumed_at timestamptz
);
CREATE INDEX IF NOT EXISTS rcc_pairing_expiry_idx ON rcc_pairing_codes(expires_at);
CREATE TABLE IF NOT EXISTS rcc_device_audit (
  id uuid PRIMARY KEY,
  device_id uuid REFERENCES rcc_devices(id) ON DELETE SET NULL,
  action text NOT NULL CHECK (action IN ('paired','revoked','refresh_rotated')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS rcc_device_audit_time_idx ON rcc_device_audit(created_at DESC);
COMMIT;
