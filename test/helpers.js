// Test helpers: an in-memory PostgreSQL-compatible database (pg-mem) with the
// real RCC migrations applied, plus a live HTTP server on an ephemeral port.
import { newDb, DataType } from 'pg-mem';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createConfig } from '../src/config.js';
import { startServer } from '../src/server.js';
import { PushService } from '../src/push.js';

const TEST_PASSWORD = 'test-password-1234567890';
const TEST_ORIGIN = 'http://localhost:3000';

// pg-mem lacks a few PostgreSQL functions used by RCC migrations and queries.
// These shims preserve semantics for the test-suite only.
export function createTestDb() {
  const db = newDb({ autoCreateForeignKeyIndices: true });
  db.public.registerFunction({
    name: 'length', args: [DataType.text], returns: DataType.int,
    implementation: value => (value === null || value === undefined ? null : String(value).length)
  });
  db.public.registerFunction({
    name: 'length', args: [DataType.regclass], returns: DataType.int, implementation: () => 1, impure: true
  });
  return db;
}

export async function applyMigrations(pool) {
  // Migration runner needs the schema table; pg-mem cannot run CREATE TABLE IF
  // NOT EXISTS on a table with a now() default (quirk), so create it first.
  const tables = await pool.query("SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name='rcc_schema_migrations'");
  if (!tables.rowCount) {
    await pool.query('CREATE TABLE rcc_schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
  }
  for (const file of ['001_initial.sql', '002_devices.sql', '003_relay.sql', '004_account_secrets.sql']) {
    const sql = await readFile(join(process.cwd(), 'migrations', file), 'utf8');
    await pool.query(sql);
    await pool.query('INSERT INTO rcc_schema_migrations (name) VALUES ($1)', [file]);
  }
}

export async function createTestServer({ pushSender, listen = true } = {}) {
  const db = createTestDb();
  const pg = db.adapters.createPg();
  const pool = new pg.Pool();
  await applyMigrations(pool);
  const config = {
    ...createConfig({
      DATABASE_URL: 'postgresql://test/test', RCC_PASSWORD: TEST_PASSWORD,
      PUBLIC_ORIGIN: TEST_ORIGIN, PORT: '0', RCC_TICK_INTERVAL_MS: '60000'
    }),
    port: 0
  };
  const pushService = pushSender
    ? new PushService({ pool, config, sender: pushSender })
    : new PushService({ pool, config, sender: async () => {} });
  await pushService.init();
  const server = await startServer({ pool, config, logger: false, listen, pushService, startEngine: false });
  if (listen && server.app.server.listening) {
    const address = server.app.server.address();
    server.baseUrl = `http://127.0.0.1:${address.port}`;
    // Use 127.0.0.1 host header as PUBLIC_ORIGIN for origin checks in tests.
    server.publicOrigin = TEST_ORIGIN;
  }
  server.testPassword = TEST_PASSWORD;
  server.testOrigin = TEST_ORIGIN;
  return server;
}

// Best-effort shutdown with a per-step bound: a lingering socket or pool
// connection must never wedge the whole test run (intermittent CI hangs).
async function bounded(label, fn, timeoutMs = 5000) {
  let timer;
  try {
    await Promise.race([
      fn(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} close timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
  } catch { /* ignore */ } finally { clearTimeout(timer); }
}

export async function closeTestServer(server) {
  await bounded('autoContinue', () => server.autoContinue.stop());
  await bounded('relay', () => server.relay.close());
  await bounded('app', () => server.app.close());
  await bounded('pool', () => server.pool.end());
}

// Minimal cookie-jar HTTP client for tests.
export class Client {
  constructor(baseUrl, origin = TEST_ORIGIN) {
    this.baseUrl = baseUrl;
    this.origin = origin;
    this.cookies = new Map();
    this.bearer = null;
  }

  cookieHeader() {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  storeCookies(response) {
    const setCookies = typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : (response.headers.get('set-cookie') ? [response.headers.get('set-cookie')] : []);
    for (const raw of setCookies) {
      const [pair] = raw.split(';');
      const index = pair.indexOf('=');
      const name = pair.slice(0, index).trim();
      const value = pair.slice(index + 1).trim();
      if (!value || /Max-Age=0/i.test(raw)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  async request(method, path, body, { headers = {}, omitOrigin = false, raw = false } = {}) {
    const requestHeaders = { ...headers };
    if (!omitOrigin && !Object.keys(requestHeaders).some(key => key.toLowerCase() === 'origin')) requestHeaders.Origin = this.origin;
    if (body !== undefined) requestHeaders['Content-Type'] = 'application/json';
    const cookies = this.cookieHeader();
    if (cookies) requestHeaders.Cookie = cookies;
    if (this.bearer) requestHeaders.Authorization = `Bearer ${this.bearer}`;
    const response = await fetch(`${this.baseUrl}${path}`, {
      method, headers: requestHeaders, body: body === undefined ? undefined : JSON.stringify(body)
    });
    if (!raw) {
      this.storeCookies(response);
      let data = null;
      try { data = await response.json(); } catch { /* no body */ }
      return { status: response.status, data, headers: response.headers };
    }
    return response;
  }

  get(path, options) { return this.request('GET', path, undefined, options); }
  post(path, body, options) { return this.request('POST', path, body ?? {}, options); }
  put(path, body, options) { return this.request('PUT', path, body ?? {}, options); }
  patch(path, body, options) { return this.request('PATCH', path, body ?? {}, options); }
  del(path, options) { return this.request('DELETE', path, undefined, options); }

  async login(password = TEST_PASSWORD) {
    const result = await this.post('/api/login', { password });
    if (result.status !== 200) throw new Error(`Login failed: ${JSON.stringify(result.data)}`);
    return result;
  }
}

// Waits for a predicate to become true, polling every few ms.
export async function waitFor(predicate, { timeoutMs = 4000, intervalMs = 20, label = 'condition' } = {}) {
  const start = Date.now();
  let lastError;
  while (Date.now() - start < timeoutMs) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (error) { lastError = error; }
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
}

export { TEST_PASSWORD, TEST_ORIGIN, randomUUID };
