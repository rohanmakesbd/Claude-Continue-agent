// Local agent durable state (SQLite — Master Plan §8 "SQLite: Windows PC").
// Survives restarts: session bindings, offline event queue, resume ledger.

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS event_queue (
  id TEXT NOT NULL PRIMARY KEY,
  envelope TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  attempts INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS sessions (
  session_id TEXT NOT NULL PRIMARY KEY,
  account_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'unknown',
  title TEXT,
  model TEXT,
  effort TEXT,
  adapter_kind TEXT,
  started_at INTEGER,
  last_event_at INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS resume_ledger (
  idempotency_key TEXT NOT NULL PRIMARY KEY,
  account_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  status TEXT NOT NULL,
  detail TEXT,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
`;

export function openState(path) {
  const p = path || './data/agent-state.sqlite';
  mkdirSync(dirname(p), { recursive: true });
  const db = new DatabaseSync(p);
  db.exec(SCHEMA);

  return {
    path: p,
    db,

    // --- offline queue ---
    enqueue(envelope) {
      const id = randomUUID();
      db.prepare('INSERT INTO event_queue (id, envelope) VALUES (?,?)')
        .run(id, JSON.stringify(envelope));
      return id;
    },
    listQueued() {
      return db.prepare('SELECT * FROM event_queue ORDER BY created_at').all()
        .map((r) => ({ id: r.id, envelope: JSON.parse(r.envelope), attempts: r.attempts }));
    },
    markSent(id) { db.prepare('DELETE FROM event_queue WHERE id = ?').run(id); },
    bumpAttempt(id) { db.prepare('UPDATE event_queue SET attempts = attempts + 1 WHERE id = ?').run(id); },
    queueSize() { return Number(db.prepare('SELECT COUNT(*) AS n FROM event_queue').get().n); },

    // --- session bindings ---
    saveSession(rec) {
      db.prepare(`INSERT INTO sessions (session_id, account_id, status, title, model, effort, adapter_kind, started_at, last_event_at)
                  VALUES (?,?,?,?,?,?,?,?,?)
                  ON CONFLICT(session_id) DO UPDATE SET
                    status=excluded.status, title=COALESCE(excluded.title, sessions.title),
                    model=COALESCE(excluded.model, sessions.model), effort=COALESCE(excluded.effort, sessions.effort),
                    adapter_kind=COALESCE(excluded.adapter_kind, sessions.adapter_kind),
                    last_event_at=excluded.last_event_at`)
        .run(rec.sessionId, rec.accountId, rec.status || 'unknown', rec.title || null,
          rec.model || null, rec.effort || null, rec.adapterKind || null,
          rec.startedAt || Date.now(), rec.lastEventAt || Date.now());
    },
    listSessions() {
      return db.prepare('SELECT * FROM sessions ORDER BY last_event_at DESC').all().map((r) => ({
        sessionId: r.session_id, accountId: r.account_id, status: r.status,
        title: r.title, model: r.model, effort: r.effort, adapterKind: r.adapter_kind,
        startedAt: r.started_at, lastEventAt: r.last_event_at,
      }));
    },
    deleteSession(sessionId) { db.prepare('DELETE FROM sessions WHERE session_id = ?').run(sessionId); },

    // --- resume ledger (local mirror of server idempotency) ---
    upsertResume({ key, accountId, sessionId, status, detail }) {
      db.prepare(`INSERT INTO resume_ledger (idempotency_key, account_id, session_id, status, detail, updated_at)
                  VALUES (?,?,?,?,?,strftime('%Y-%m-%dT%H:%M:%fZ','now'))
                  ON CONFLICT(idempotency_key) DO UPDATE SET status=excluded.status, detail=excluded.detail,
                    updated_at=excluded.updated_at`)
        .run(key, accountId, sessionId, status, JSON.stringify(detail || {}));
    },
    listResume() {
      return db.prepare('SELECT * FROM resume_ledger ORDER BY updated_at DESC').all().map((r) => ({
        idempotencyKey: r.idempotency_key, accountId: r.account_id, sessionId: r.session_id,
        status: r.status, detail: r.detail ? JSON.parse(r.detail) : {}, updatedAt: r.updated_at,
      }));
    },

    // --- kv ---
    setKv(key, value) {
      db.prepare('INSERT INTO kv (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
        .run(key, typeof value === 'string' ? value : JSON.stringify(value));
    },
    getKv(key, fallback = null) {
      const r = db.prepare('SELECT value FROM kv WHERE key = ?').get(key);
      if (!r) return fallback;
      try { return JSON.parse(r.value); } catch { return r.value; }
    },

    close() { db.close(); },
  };
}
