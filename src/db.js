// Dual-backend database layer.
//   PostgreSQL (DATABASE_URL set)  -> production relay (Master Plan §8)
//   SQLite (node:sqlite, fallback) -> local mode, first-run, sandbox tests
// Both expose query(sql, params) -> { rows, rowCount } with $N placeholders
// so application SQL is written once and runs on either engine.

import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const NOW_EXPR = { pg: 'now()', sqlite: "datetime('now')" };

/** Rewrite $N placeholders to ordered ? marks (sqlite). */
function translate(sql) {
  const params = [];
  const out = sql.replace(/\$(\d+)/g, (_m, n) => {
    const idx = Number(n) - 1;
    if (idx < 0 || idx > 999) throw new Error(`Bad placeholder $${n}`);
    params.push(idx);
    return '?';
  });
  const rewritten = out.replace(/\bnow\(\)/g, NOW_EXPR.sqlite);
  return { text: rewritten, order: params };
}

export async function createDatabase({ databaseUrl, sqlitePath, logger = console } = {}) {
  if (databaseUrl) {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString: databaseUrl, max: 10 });
    await pool.query('SELECT 1');
    logger.log?.('[rcc] database: postgresql');
    return {
      kind: 'postgres',
      async query(text, params = []) {
        const res = await pool.query(text, params);
        return { rows: res.rows, rowCount: res.rowCount };
      },
      async close() { await pool.end(); },
    };
  }

  const { DatabaseSync } = await import('node:sqlite');
  const path = sqlitePath || './data/rcc.sqlite';
  mkdirSync(dirname(path), { recursive: true });
  const raw = new DatabaseSync(path);
  raw.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  logger.log?.(`[rcc] database: sqlite (${path}) — set DATABASE_URL for production PostgreSQL`);

  return {
    kind: 'sqlite',
    async query(text, params = []) {
      const { text: translated, order } = translate(text);
      const ordered = order.map((i) => params[i]);
      const isSelect = /^\s*(SELECT|PRAGMA|WITH)\b/i.test(translated) || /\bRETURNING\b/i.test(translated);
      if (isSelect) {
        const stmt = raw.prepare(translated);
        const rows = stmt.all(...ordered);
        return { rows, rowCount: rows.length };
      }
      if (params.length === 0) {
        // Multi-statement scripts (migrations) and plain writes without params.
        raw.exec(translated);
        return { rows: [], rowCount: 0 };
      }
      const stmt = raw.prepare(translated);
      const info = stmt.run(...ordered);
      return { rows: [], rowCount: Number(info.changes ?? 0) };
    },
    async close() { raw.close(); },
    uuid: randomUUID,
  };
}

/** Parse a JSON column that may come back as string (sqlite) or object (pg). */
export function asJson(value, fallback = null) {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch { return fallback; }
}

/** Normalize a timestamp column that may be Date (pg) or string (sqlite). */
export function asDate(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value;
  const t = Date.parse(value);
  return Number.isNaN(t) ? null : new Date(t);
}
