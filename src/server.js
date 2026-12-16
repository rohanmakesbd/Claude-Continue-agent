// RCC backend server — Fastify + WebSocket secure relay.
// Auth model:
//   * Owner browser: HttpOnly cookie (password login) — CSRF-protected by Origin check.
//   * Devices (desktop agent / mobile PWA / extension): Bearer access token
//     from one-time pairing; refresh tokens rotate on use.
// Storage:
//   * PostgreSQL when DATABASE_URL is set (production, Master Plan §8)
//   * SQLite (node:sqlite) otherwise — local mode, first-run, tests
// All business decisions live in src/decisions.js so WS and HTTP never diverge.

import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import rateLimit from '@fastify/rate-limit';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { secretEqual, token, validOrigin, platforms, statuses, cleanText, allowedOrigin } from './security.js';
import { createDatabase, asDate } from './db.js';
import { createAuditLogger } from './audit.js';
import { createPushService, generateVapidKeys } from './push.js';
import { createRelay } from './relay.js';
import { createDecisions } from './decisions.js';
import { registerOwnerRoutes } from './routes-owner.js';
import { registerDeviceRoutes, createBearerAuth, isDevicePath, isDevicePublicPath } from './routes-device.js';

const { DATABASE_URL, RCC_PASSWORD, PUBLIC_ORIGIN = 'http://localhost:3000', PORT = '3000', NODE_ENV } = process.env;
const SQLITE_PATH = process.env.RCC_SQLITE_PATH || './data/rcc.sqlite';

if (!RCC_PASSWORD || RCC_PASSWORD.length < 16) {
  throw new Error('Set RCC_PASSWORD (at least 16 characters).');
}
const origin = new URL(PUBLIC_ORIGIN);
if (origin.origin !== PUBLIC_ORIGIN
  || (origin.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(origin.hostname))) {
  throw new Error('PUBLIC_ORIGIN must be an HTTPS origin (HTTP allowed only on localhost).');
}

const db = await createDatabase({ databaseUrl: DATABASE_URL, sqlitePath: SQLITE_PATH });

// ---------- migrations (idempotent; safe on every boot) ----------
async function runMigrations() {
  if (db.kind === 'postgres') {
    for (const file of ['001_initial.sql', '002_relay.sql']) {
      const sql = await readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8');
      await db.query(sql);
    }
  } else {
    const sql = await readFile(new URL('../migrations/sqlite/schema.sql', import.meta.url), 'utf8');
    await db.query(sql);
  }
}
await runMigrations();

// ---------- VAPID keys (persisted so push subscriptions survive restarts) ----------
async function loadVapid() {
  const envPub = process.env.RCC_VAPID_PUBLIC_KEY;
  const envPriv = process.env.RCC_VAPID_PRIVATE_KEY;
  if (envPub && envPriv) return { publicKey: envPub, privateKey: envPriv };
  const r = await db.query('SELECT value FROM settings WHERE key = $1', ['vapid_keys']);
  if (r.rows[0]?.value) {
    try {
      const parsed = JSON.parse(r.rows[0].value);
      if (parsed.publicKey && parsed.privateKey) return parsed;
    } catch { /* regenerate below */ }
  }
  const keys = generateVapidKeys();
  await db.query(
    `INSERT INTO settings (key, value) VALUES ($1,$2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = ${db.kind === 'postgres' ? 'now()' : "strftime('%Y-%m-%dT%H:%M:%fZ','now')"}`,
    ['vapid_keys', JSON.stringify(keys)],
  );
  console.log('[rcc] generated and stored VAPID keys');
  return keys;
}
const vapid = await loadVapid();

// ---------- core services ----------
const app = Fastify({ logger: NODE_ENV !== 'test', bodyLimit: 65536 });
await app.register(rateLimit, { max: 300, timeWindow: '1 minute' });
await app.register(fastifyStatic, { root: fileURLToPath(new URL('../public/', import.meta.url)) });
// Full desktop dashboard (same-origin, owner cookie): http://localhost:3000/desktop/
await app.register(fastifyStatic, {
  root: fileURLToPath(new URL('../desktop-ui/', import.meta.url)),
  prefix: '/desktop/',
  decorateReply: false,
});

const ownerSessions = new Map(); // owner cookie sessions: key -> expiry (deliberately in-memory)
const audit = createAuditLogger({ query: db.query.bind(db) });
const authenticate = createBearerAuth({ db });

const relay = createRelay({
  server: app.server,
  authenticate,
  db,
  audit,
  onNotification: async (note) => {
    // Fan out Web Push to every subscribed device; failures are non-fatal.
    try { await push.broadcast({ ...note, tag: note.type }); } catch (err) { console.error('[rcc] push broadcast error:', err.message); }
  },
});
const decisions = createDecisions({ db, audit, relay });
relay.useDecisions(decisions);

const push = createPushService({
  vapidPublicKey: vapid.publicKey,
  vapidPrivateKey: vapid.privateKey,
  query: db.query.bind(db),
});
// (relay captured push via closure above — declared after but referenced lazily inside callback: OK)

const secure = origin.protocol === 'https:' ? '; Secure' : '';
const cookie = (value) => `rcc_session=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=28800${secure}`;
function getToken(req) { return /(?:^|;\s*)rcc_session=([A-Za-z0-9_-]+)/.exec(req.headers.cookie || '')?.[1]; }

// ---------- security headers + auth ----------
app.addHook('onRequest', async (req, reply) => {
  reply.header('X-Content-Type-Options', 'nosniff')
    .header('X-Frame-Options', 'DENY')
    .header('Referrer-Policy', 'no-referrer')
    .header('Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; manifest-src 'self'; worker-src 'self'");
  if (!req.url.startsWith('/api/')) return;
  const path = req.url.split('?')[0];
  if (isDevicePublicPath(path)) return; // pairing code redemption + VAPID public key
  if (path === '/api/login') {
    if (!allowedOrigin(req.headers.origin, PUBLIC_ORIGIN)) return reply.code(403).send({ error: 'Origin rejected' });
    return;
  }

  const methodNeedsCsrf = !['GET', 'HEAD'].includes(req.method);

  // 1) Device Bearer token (works on device routes AND owner routes —
  //    every paired device belongs to the same owner; Bearer has no CSRF risk).
  const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
  if (bearer) {
    const res = await authenticate(null, bearer[1].trim());
    if (res.ok) {
      req.device = res.device;
      req.actor = 'device';
      if (methodNeedsCsrf && !allowedOrigin(req.headers.origin, PUBLIC_ORIGIN)) {
        // Bearer requests from non-browser clients send no Origin — allowed.
        if (req.headers.origin) return reply.code(403).send({ error: 'Origin rejected' });
      }
      return;
    }
    return reply.code(401).send({ error: `Invalid device token (${res.reason})` });
  }

  // 2) Owner cookie
  const key = getToken(req);
  const expires = ownerSessions.get(key);
  if (!expires || expires <= Date.now()) {
    if (key) ownerSessions.delete(key);
    return reply.code(401).send({ error: 'Sign in required' });
  }
  req.actor = 'owner';
  if (methodNeedsCsrf && !allowedOrigin(req.headers.origin, PUBLIC_ORIGIN)) {
    return reply.code(403).send({ error: 'Origin rejected' });
  }
});

// ---------- owner login (unchanged contract) ----------
app.post('/api/login', { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (req, reply) => {
  if (!secretEqual(req.body?.password, RCC_PASSWORD)) return reply.code(401).send({ error: 'Invalid credentials' });
  const key = token();
  ownerSessions.set(key, Date.now() + 8 * 60 * 60 * 1000);
  reply.header('Set-Cookie', cookie(key)).send({ ok: true });
});
app.post('/api/logout', async (req, reply) => {
  ownerSessions.delete(getToken(req));
  reply.header('Set-Cookie', `rcc_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure}`).send({ ok: true });
});

app.get('/health', async (_req, reply) => {
  try {
    await db.query('SELECT 1');
    return { status: 'ok', db: db.kind, contract: '1.0.0', push: push.ready, agentOnline: relay.connectedDevices().length > 0 };
  } catch {
    return reply.code(503).send({ status: 'unavailable' });
  }
});

// ---------- routes ----------
const ctx = {
  db, app, origin: PUBLIC_ORIGIN, ownerSessions, audit, relay, decisions, push,
  vapidPublicKey: vapid.publicKey, authenticate, hooksInstalled: () => process.env.RCC_HOOKS_INSTALLED === '1',
};
registerOwnerRoutes(app, ctx);
registerDeviceRoutes(app, ctx);

// ---------- WebSocket origin guard (browser WS must be same-origin) ----------
app.server.on('upgrade', (req, socket, head) => {
  const o = req.headers.origin;
  if (o && !allowedOrigin(o, PUBLIC_ORIGIN)) {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
  }
});

// ---------- lifecycle ----------
async function shutdown() {
  try { relay.close(); } catch { /* ignore */ }
  try { await app.close(); } catch { /* ignore */ }
  try { await db.close(); } catch { /* ignore */ }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

if (process.argv.includes('--migrate')) {
  console.log('[rcc] migrations applied');
  await app.close();
  await db.close();
} else {
  await app.listen({ port: Number(PORT), host: '0.0.0.0' });
  console.log(`[rcc] server up on :${PORT} (${db.kind}) origin=${PUBLIC_ORIGIN} push=${push.ready ? 'vapid' : 'in-app only'}`);
}
