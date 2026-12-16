-- Per-account bearer secrets for the legacy HTTP hook observer and the Chrome
-- website adapter. Stored only as SHA-256 hashes; shown once at generation.
BEGIN;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS hook_secret_hash text;
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS extension_secret_hash text;
CREATE UNIQUE INDEX IF NOT EXISTS accounts_hook_secret_idx ON accounts(hook_secret_hash) WHERE hook_secret_hash IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS accounts_extension_secret_idx ON accounts(extension_secret_hash) WHERE extension_secret_hash IS NOT NULL;
COMMIT;
