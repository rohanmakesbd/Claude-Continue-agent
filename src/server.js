import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import rateLimit from '@fastify/rate-limit';
import pg from 'pg';
import QRCode from 'qrcode';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { createPairingCode, normalizePairingCode, deviceInput, hashSecret, randomAccessToken } from './device-security.js';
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
const deviceAccessCookie = value => `rcc_device_access=${value}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=900${secure}`;
const deviceRefreshCookie = value => `rcc_device_refresh=${value}; Path=/api/device/refresh; HttpOnly; SameSite=Strict; Max-Age=2592000${secure}`;
function getToken(req) { return /(?:^|;\s*)rcc_session=([A-Za-z0-9_-]+)/.exec(req.headers.cookie || '')?.[1]; }
function getBearer(req) { return /^Bearer ([A-Za-z0-9_-]{40,64})$/.exec(req.headers.authorization || '')?.[1] || /(?:^|;\s*)rcc_device_access=([A-Za-z0-9_-]{40,64})/.exec(req.headers.cookie || '')?.[1]; }
function getRefreshCookie(req) { return /(?:^|;\s*)rcc_device_refresh=([A-Za-z0-9_-]{40,64})/.exec(req.headers.cookie || '')?.[1]; }
function requireOwner(req, reply) {
  if (req.authType !== 'owner') { reply.code(403).send({ error: 'Owner sign-in required for this action' }); return false; }
  return true;
}
app.addHook('onRequest', async (req, reply) => {
  reply.header('X-Content-Type-Options', 'nosniff').header('X-Frame-Options', 'DENY').header('Referrer-Policy', 'no-referrer').header('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
  if (!req.url.startsWith('/api/')) return;
  if (!['GET', 'HEAD'].includes(req.method) && !validOrigin(req.headers.origin, PUBLIC_ORIGIN)) return reply.code(403).send({ error: 'Origin rejected' });
  if (req.url === '/api/login' || req.url === '/api/device/refresh') return;
  const key = getToken(req); const expires = sessions.get(key);
  if (expires && expires > Date.now()) { req.authType = 'owner'; return; }
  if (key) sessions.delete(key);
  const bearer = getBearer(req);
  if (bearer) {
    try {
      const result = await db.query('SELECT id,kind FROM rcc_devices WHERE access_token_hash=$1 AND revoked_at IS NULL AND access_expires_at>now()', [hashSecret(bearer)]);
      if (result.rowCount) { req.authType = 'device'; req.device = result.rows[0]; await db.query('UPDATE rcc_devices SET last_seen_at=now() WHERE id=$1', [req.device.id]); return; }
    } catch { return reply.code(503).send({ error: 'Device authentication unavailable' }); }
  }
  return reply.code(401).send({ error: 'Sign in required or device token expired' });
});
app.addHook('preHandler', async (req, reply) => {
  if (req.authType === 'device' && !['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.url !== '/api/device/logout') return reply.code(403).send({ error: 'Paired device is read-only in this build; owner sign-in is required for changes' });
});
app.post('/api/login', { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (req, reply) => {
  if (!secretEqual(req.body?.password, RCC_PASSWORD)) return reply.code(401).send({ error: 'Invalid credentials' });
  const key = token(); sessions.set(key, Date.now() + 8 * 60 * 60 * 1000);
  reply.header('Set-Cookie', cookie(key)).send({ ok: true });
});
app.post('/api/logout', async (req, reply) => { sessions.delete(getToken(req)); reply.header('Set-Cookie', `rcc_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure}`).send({ ok: true }); });
app.post('/api/device-pairings', { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (req, reply) => {
  if (!requireOwner(req, reply)) return;
  const code = createPairingCode();
  const pairUrl = new URL('/', PUBLIC_ORIGIN); pairUrl.searchParams.set('pair', code);
  const qrDataUrl = await QRCode.toDataURL(pairUrl.toString(), { errorCorrectionLevel: 'M', margin: 2, width: 240 });
  await db.query('DELETE FROM rcc_pairing_codes WHERE expires_at<now() OR consumed_at IS NOT NULL');
  await db.query('INSERT INTO rcc_pairing_codes(code_hash,expires_at) VALUES($1,now()+interval \'5 minutes\')', [hashSecret(normalizePairingCode(code))]);
  reply.header('Cache-Control', 'no-store');
  return reply.code(201).send({ code, qrDataUrl, expiresInSeconds: 300 });
});
app.post('/api/device-pairings/claim', { config: { rateLimit: { max: 5, timeWindow: '1 minute' } } }, async (req, reply) => {
  if (!requireOwner(req, reply)) return;
  const pairingCode = normalizePairingCode(req.body?.code); const device = deviceInput(req.body?.name, req.body?.kind);
  if (!pairingCode || !device) return reply.code(400).send({ error: 'Invalid or expired pairing request' });
  const client = await db.connect();
  const deviceId = randomUUID(), accessToken = randomAccessToken(), refreshToken = randomAccessToken();
  try {
    await client.query('BEGIN');
    const codeRow = await client.query('SELECT code_hash FROM rcc_pairing_codes WHERE code_hash=$1 AND consumed_at IS NULL AND expires_at>now() FOR UPDATE', [hashSecret(pairingCode)]);
    if (!codeRow.rowCount) { await client.query('ROLLBACK'); return reply.code(400).send({ error: 'Invalid or expired pairing request' }); }
    await client.query('UPDATE rcc_pairing_codes SET consumed_at=now() WHERE code_hash=$1', [hashSecret(pairingCode)]);
    await client.query(`INSERT INTO rcc_devices(id,name,kind,access_token_hash,access_expires_at,refresh_token_hash,refresh_expires_at)
      VALUES($1,$2,$3,$4,now()+interval '15 minutes',$5,now()+interval '30 days')`, [deviceId,device.name,device.kind,hashSecret(accessToken),hashSecret(refreshToken)]);
    await client.query('INSERT INTO rcc_device_audit(id,device_id,action) VALUES($1,$2,\'paired\')', [randomUUID(),deviceId]);
    await client.query('COMMIT');
    sessions.delete(getToken(req));
    return reply.header('Set-Cookie', [deviceAccessCookie(accessToken), deviceRefreshCookie(refreshToken), `rcc_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure}`]).code(201).send({ deviceId, accessExpiresIn: 900, refreshExpiresIn: 2592000 });
  } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
  finally { client.release(); }
});
app.post('/api/device/refresh', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req, reply) => {
  const deviceId = req.body?.deviceId;
  const refreshToken = req.body?.refreshToken || getRefreshCookie(req);
  if (typeof deviceId !== 'string' || !/^[0-9a-f-]{36}$/i.test(deviceId) || typeof refreshToken !== 'string' || !/^[A-Za-z0-9_-]{40,64}$/.test(refreshToken)) return reply.code(401).send({ error: 'Invalid refresh token' });
  const client = await db.connect(); const nextAccess = randomAccessToken(), nextRefresh = randomAccessToken();
  try {
    await client.query('BEGIN');
    const found = await client.query('SELECT id FROM rcc_devices WHERE id=$1 AND refresh_token_hash=$2 AND revoked_at IS NULL AND refresh_expires_at>now() FOR UPDATE', [deviceId,hashSecret(refreshToken)]);
    if (!found.rowCount) { await client.query('ROLLBACK'); return reply.code(401).send({ error: 'Refresh token expired, revoked, or already rotated' }); }
    await client.query(`UPDATE rcc_devices SET access_token_hash=$2,access_expires_at=now()+interval '15 minutes',refresh_token_hash=$3,refresh_expires_at=now()+interval '30 days',last_seen_at=now() WHERE id=$1`, [deviceId,hashSecret(nextAccess),hashSecret(nextRefresh)]);
    await client.query('INSERT INTO rcc_device_audit(id,device_id,action) VALUES($1,$2,\'refresh_rotated\')', [randomUUID(),deviceId]);
    await client.query('COMMIT');
    reply.header('Set-Cookie', [deviceAccessCookie(nextAccess), deviceRefreshCookie(nextRefresh)]);
    return req.body?.refreshToken ? { deviceId, accessToken: nextAccess, refreshToken: nextRefresh, accessExpiresIn: 900, refreshExpiresIn: 2592000 } : { deviceId, accessExpiresIn: 900, refreshExpiresIn: 2592000 };
  } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
  finally { client.release(); }
});
app.get('/api/devices', async (req) => {
  const result = req.authType === 'device'
    ? await db.query('SELECT id,name,kind,created_at,last_seen_at,revoked_at FROM rcc_devices WHERE id=$1', [req.device.id])
    : await db.query('SELECT id,name,kind,created_at,last_seen_at,revoked_at FROM rcc_devices ORDER BY created_at DESC');
  return { devices: result.rows };
});
app.delete('/api/devices/:id', async (req, reply) => {
  if (!requireOwner(req, reply)) return;
  if (!/^[0-9a-f-]{36}$/i.test(req.params.id)) return reply.code(400).send({ error: 'Invalid device ID' });
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query('UPDATE rcc_devices SET revoked_at=now(),access_token_hash=$2,refresh_token_hash=$3 WHERE id=$1 AND revoked_at IS NULL RETURNING id', [req.params.id,hashSecret(randomAccessToken()),hashSecret(randomAccessToken())]);
    if (!result.rowCount) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Active device not found' }); }
    await client.query('INSERT INTO rcc_device_audit(id,device_id,action) VALUES($1,$2,\'revoked\')', [randomUUID(),req.params.id]);
    await client.query('COMMIT'); return { ok: true };
  } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
  finally { client.release(); }
});
app.post('/api/device/logout', async (_req, reply) => reply.header('Set-Cookie', [`rcc_device_access=; Path=/api; HttpOnly; SameSite=Strict; Max-Age=0${secure}`, `rcc_device_refresh=; Path=/api/device/refresh; HttpOnly; SameSite=Strict; Max-Age=0${secure}`]).send({ ok: true }));
app.get('/health', async (_req, reply) => { try { await db.query('SELECT 1'); return { status: 'ok' }; } catch { return reply.code(503).send({ status: 'unavailable' }); } });
app.get('/api/state', async (req) => {
  const [accounts, tracked, activity] = await Promise.all([db.query('SELECT * FROM accounts ORDER BY created_at'), db.query('SELECT * FROM sessions ORDER BY updated_at DESC'), db.query('SELECT * FROM activity ORDER BY created_at DESC LIMIT 50')]);
  return { role: req.authType, accounts: accounts.rows, sessions: tracked.rows, activity: activity.rows };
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
if (process.argv.includes('--migrate')) {
  const directory = fileURLToPath(new URL('../migrations/', import.meta.url));
  const migrations = (await readdir(directory)).filter(name => /^\d+_[a-z0-9_-]+\.sql$/i.test(name)).sort();
  for (const migration of migrations) await db.query(await readFile(new URL(`../migrations/${migration}`, import.meta.url), 'utf8'));
  await db.end(); await app.close();
} else { await app.listen({ port: Number(PORT), host: '0.0.0.0' }); }
