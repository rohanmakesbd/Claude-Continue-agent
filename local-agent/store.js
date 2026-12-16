import { mkdir, readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';

// Persistent local state for the RCC desktop agent. Uses Node's built-in
// SQLite (node:sqlite, Node >= 22.5) when available, and falls back to an
// atomic JSON file. Nothing here stores Claude credentials.
export const defaultStateDir = () => process.env.RCC_STATE_DIR || join(homedir(), '.rcc');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY, seq INTEGER NOT NULL, created_at TEXT NOT NULL, frame TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS processed_jobs (job_id TEXT PRIMARY KEY, processed_at TEXT NOT NULL);
`;

export class AgentStore {
  constructor({ dir = defaultStateDir(), useSqlite = true } = {}) {
    this.dir = dir;
    this.useSqlite = useSqlite;
    this.db = null;
    this.json = { kv: {}, outbox: [], processedJobs: [] };
    this.seq = 0;
    this.sqliteModule = null;
    this.sqliteWarning = null;
  }

  async open() {
    await mkdir(this.dir, { recursive: true, mode: 0o700 }).catch(() => {});
    if (this.useSqlite) {
      try {
        const sqlite = await import('node:sqlite');
        this.sqliteModule = sqlite;
        this.db = new sqlite.DatabaseSync(join(this.dir, 'agent-state.sqlite3'));
        this.db.exec(SCHEMA);
        return this;
      } catch (error) {
        this.sqliteWarning = error.message;
        this.db = null;
      }
    }
    try {
      const raw = await readFile(join(this.dir, 'agent-state.json'), 'utf8');
      const parsed = JSON.parse(raw);
      this.json = {
        kv: parsed.kv && typeof parsed.kv === 'object' ? parsed.kv : {},
        outbox: Array.isArray(parsed.outbox) ? parsed.outbox.slice(-2000) : [],
        processedJobs: Array.isArray(parsed.processedJobs) ? parsed.processedJobs.slice(-500) : []
      };
    } catch { /* fresh state */ }
    this.seq = this.json.outbox.reduce((max, item) => Math.max(max, item.seq || 0), 0);
    return this;
  }

  get backend() { return this.db ? 'sqlite' : 'json'; }

  async get(key) {
    if (this.db) {
      const row = this.db.prepare('SELECT value FROM kv WHERE key = ?').get(key);
      return row ? JSON.parse(row.value) : undefined;
    }
    return this.json.kv[key];
  }

  async set(key, value) {
    if (this.db) {
      this.db.prepare('INSERT INTO kv(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, JSON.stringify(value));
      return;
    }
    this.json.kv[key] = value;
    await this.flush();
  }

  async enqueue(frame, maxSize = 2000) {
    const id = randomUUID();
    const seq = ++this.seq;
    const createdAt = new Date().toISOString();
    if (this.db) {
      this.db.prepare('INSERT INTO outbox(id,seq,created_at,frame) VALUES(?,?,?,?)').run(id, seq, createdAt, JSON.stringify(frame));
      this.db.prepare('DELETE FROM outbox WHERE id IN (SELECT id FROM outbox ORDER BY seq DESC LIMIT -1 OFFSET ?)').run(maxSize);
      return;
    }
    this.json.outbox.push({ id, seq, createdAt, frame });
    if (this.json.outbox.length > maxSize) this.json.outbox = this.json.outbox.slice(-maxSize);
    await this.flush();
  }

  async dequeue(limit = 50) {
    if (this.db) {
      const rows = this.db.prepare('SELECT id, frame FROM outbox ORDER BY seq ASC LIMIT ?').all(limit);
      const frames = rows.map(row => ({ id: row.id, frame: JSON.parse(row.frame) }));
      const remove = this.db.prepare('DELETE FROM outbox WHERE id = ?');
      for (const row of rows) remove.run(row.id);
      return frames;
    }
    const batch = this.json.outbox.splice(0, limit);
    await this.flush();
    return batch.map(item => ({ id: item.id || '', frame: item.frame }));
  }

  async outboxSize() {
    if (this.db) return this.db.prepare('SELECT count(*) AS c FROM outbox').get().c;
    return this.json.outbox.length;
  }

  async markJobProcessed(jobId) {
    if (!jobId) return false;
    if (this.db) {
      if (this.db.prepare('SELECT job_id FROM processed_jobs WHERE job_id = ?').get(jobId)) return true;
      this.db.prepare('INSERT INTO processed_jobs(job_id, processed_at) VALUES(?,?)').run(jobId, new Date().toISOString());
      this.db.exec('DELETE FROM processed_jobs WHERE job_id NOT IN (SELECT job_id FROM processed_jobs ORDER BY processed_at DESC LIMIT 500)');
      return false;
    }
    if (this.json.processedJobs.includes(jobId)) return true;
    this.json.processedJobs.push(jobId);
    if (this.json.processedJobs.length > 500) this.json.processedJobs = this.json.processedJobs.slice(-500);
    await this.flush();
    return false;
  }

  async flush() {
    if (this.db) return;
    const file = join(this.dir, 'agent-state.json');
    const temp = `${file}.${randomUUID()}.tmp`;
    await mkdir(dirname(file), { recursive: true, mode: 0o700 }).catch(() => {});
    await writeFile(temp, JSON.stringify(this.json), { mode: 0o600 });
    try { await rename(temp, file); } catch { await unlink(temp).catch(() => {}); }
  }

  async close() {
    if (this.db) { try { this.db.close(); } catch { /* ignore */ } this.db = null; }
    await this.flush().catch(() => {});
  }
}
