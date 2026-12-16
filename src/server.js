import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import rateLimit from '@fastify/rate-limit';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { secretEqual, token, validOrigin, platforms, statuses, cleanText } from './security.js';

const { DATABASE_URL, RCC_PASSWORD, PUBLIC_ORIGIN = 'http://localhost:3000', PORT = '3000', NODE_ENV } = process.env;
if (!DATABASE_URL || !RCC_PASSWORD || RCC_PASSWORD.length < 16) throw new Error('Set DATABASE_URL and RCC_PASSWORD (at least 16 characters).');
const origin = new URL(PUBLIC_ORIGIN);
if (origin.origin !== PUBLIC_ORIGIN || (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(origin.hostname)))) throw new Error('PUBLIC_ORIGIN must be an HTTPS origin (HTTP allowed only on localhost).');
const db = new pg.Pool({ connectionString: DATABASE_URL });
const app = Fastify({ logger: true, bodyLimit: 16384 });
await app.register(rateLimit, { max: 100, timeWindow: '1 minute' });
await app.register(fastifyStatic, { root: fileURLToPath(new URL('../public/', import.meta.url)) });
const sessions = new Map(); // Sessions deliberately expire on restart and are not persisted.
const secure = origin.protocol === 'https:' ? '; Secure' : '';
const cookie = value => `rcc_session=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=28800${secure}`;
function getToken(req) { return /(?:^|;\s*)rcc_session=([A-Za-z0-9_-]+)/.exec(req.headers.cookie || '')?.[1]; }
app.addHook('onRequest', async (req, reply) => {
  reply.header('X-Content-Type-Options', 'nosniff').header('X-Frame-Options', 'DENY').header('Referrer-Policy', 'no-referrer').header('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
  if (!req.url.startsWith('/api/')) return;
  if (!['GET', 'HEAD'].includes(req.method) && !validOrigin(req.headers.origin, PUBLIC_ORIGIN)) return reply.code(403).send({ error: 'Origin rejected' });
  if (req.url === '/api/login') return;
  const key = getToken(req); const expires = sessions.get(key);
  if (!expires || expires <= Date.now()) { if (key) sessions.delete(key); return reply.code(401).send({ error: 'Sign in required' }); }
});
app.post('/api/login', { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (req, reply) => {
  if (!secretEqual(req.body?.password, RCC_PASSWORD)) return reply.code(401).send({ error: 'Invalid credentials' });
  const key = token(); sessions.set(key, Date.now() + 8 * 60 * 60 * 1000);
  reply.header('Set-Cookie', cookie(key)).send({ ok: true });
});
app.post('/api/logout', async (req, reply) => { sessions.delete(getToken(req)); reply.header('Set-Cookie', `rcc_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure}`).send({ ok: true }); });
app.get('/health', async (_req, reply) => { try { await db.query('SELECT 1'); return { status: 'ok' }; } catch { return reply.code(503).send({ status: 'unavailable' }); } });
app.get('/api/state', async () => {
  const [accounts, tracked, activity] = await Promise.all([db.query('SELECT * FROM accounts ORDER BY created_at'), db.query('SELECT * FROM sessions ORDER BY updated_at DESC'), db.query('SELECT * FROM activity ORDER BY created_at DESC LIMIT 50')]);
  return { accounts: accounts.rows, sessions: tracked.rows, activity: activity.rows };
});
app.post('/api/accounts', async (req, reply) => {
  const name = cleanText(req.body?.name, 100), platform = req.body?.platform;
  if (!name || !platforms.includes(platform)) return reply.code(400).send({ error: 'Invalid account' });
  const id = randomUUID(); await db.query('INSERT INTO accounts (id,name,platform) VALUES ($1,$2,$3)', [id,name,platform]);
  return reply.code(201).send({ id });
});
app.post('/api/sessions', async (req, reply) => {
  const { accountId, status } = req.body || {}; const name = cleanText(req.body?.name, 150);
  const project = typeof req.body?.project === 'string' ? req.body.project.trim() : '';
  if (!name || project.length > 200 || !statuses.includes(status) || typeof accountId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(accountId)) return reply.code(400).send({ error: 'Invalid session' });
  const id = randomUUID();
  const result = await db.query('INSERT INTO sessions (id,account_id,name,project,status) SELECT $1,id,$3,$4,$5 FROM accounts WHERE id=$2 RETURNING id', [id,accountId,name,project,status]);
  if (!result.rowCount) return reply.code(404).send({ error: 'Account not found' });
  return reply.code(201).send({ id });
});
app.patch('/api/sessions/:id', async (req, reply) => {
  const { accountId, status } = req.body || {};
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!uuid.test(req.params.id) || typeof accountId !== 'string' || !uuid.test(accountId) || !statuses.includes(status)) return reply.code(400).send({ error: 'Invalid session' });
  const result = await db.query('UPDATE sessions SET status=$1,updated_at=now() WHERE id=$2 AND account_id=$3 RETURNING id', [status, req.params.id, accountId]);
  if (!result.rowCount) return reply.code(404).send({ error: 'Session not found for account' });
  return { ok: true };
});
app.delete('/api/accounts/:id', async (req, reply) => {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(req.params.id)) return reply.code(400).send({error:'Invalid account'});
  const result = await db.query('DELETE FROM accounts WHERE id=$1', [req.params.id]);
  return result.rowCount ? { ok: true } : reply.code(404).send({ error: 'Account not found' });
});
if (process.argv.includes('--migrate')) { await db.query(await readFile(new URL('../migrations/001_initial.sql', import.meta.url), 'utf8')); await db.end(); await app.close(); }
else { await app.listen({ port: Number(PORT), host: '0.0.0.0' }); }
