import pg from 'pg';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export function createPool(connectionString) {
  return new pg.Pool({ connectionString });
}

const MIGRATION_RE = /^\d+_[a-z0-9_-]+\.sql$/i;

// Applies unapplied SQL migrations in filename order, recording each in
// rcc_schema_migrations. Migration files carry their own BEGIN/COMMIT; on
// error we stop so a half-applied schema is never recorded.
export async function runMigrations(pool, directory = fileURLToPath(new URL('../migrations/', import.meta.url)), log = () => {}) {
  const existing = await pool.query(
    `SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name='rcc_schema_migrations'`
  );
  if (!existing.rowCount) {
    await pool.query(`CREATE TABLE rcc_schema_migrations (
      name text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
  }
  const files = (await readdir(directory)).filter(name => MIGRATION_RE.test(name)).sort();
  const done = new Set((await pool.query('SELECT name FROM rcc_schema_migrations')).rows.map(row => row.name));
  const applied = [];
  for (const name of files) {
    if (done.has(name)) continue;
    const sql = await readFile(join(directory, name), 'utf8');
    try {
      await pool.query(sql);
      await pool.query('INSERT INTO rcc_schema_migrations (name) VALUES ($1)', [name]);
      applied.push(name);
      log(`Applied migration ${name}`);
    } catch (error) {
      throw new Error(`Migration ${name} failed: ${error.message}`);
    }
  }
  return applied;
}

// pg returns jsonb parsed; pg-mem can return it as text. Accept both.
export function jsonValue(value, fallback = {}) {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'string') {
    try { return JSON.parse(value); } catch { return fallback; }
  }
  return value;
}
