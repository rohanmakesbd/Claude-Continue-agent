// Device-facing API (authenticated with Bearer device access token).
// Pairing, token refresh/rotation, push subscribe, decision fallbacks
// (HTTP mirror of the WebSocket relay) and a poll endpoint for degraded
// networks. Devices only ever see their own token scope; questions and
// permissions are scoped by account in SQL, never by client claims.

import { randomUUID } from 'node:crypto';
import {
  issueDeviceTokens, rotateDeviceTokens, verifyAccessToken,
  verifyRefreshToken, hashToken, normalizeDeviceType,
} from './devices.js';
import { cleanText } from './security.js';
import { asJson, asDate } from './db.js';

const PAIR_PUBLIC = new Set(['/api/auth/pair', '/api/push/vapid-public-key']);

export function isDevicePublicPath(path) {
  const p = path.split('?')[0];
  return PAIR_PUBLIC.has(p);
}

export function isDevicePath(path) {
  const p = path.split('?')[0];
  return p.startsWith('/api/auth/') || p.startsWith('/api/device/') || p.startsWith('/api/push/');
}

/** Bearer auth used by both HTTP hook and the WebSocket upgrade. */
export function createBearerAuth({ db }) {
  return async function authenticate(_deviceId, token) {
    if (typeof token !== 'string' || token.length < 20 || token.length > 200) return { ok: false, reason: 'malformed' };
    const hash = hashToken(token);
    const r = await db.query('SELECT * FROM devices WHERE token_hash = $1 AND revoked = FALSE', [hash]);
    const device = r.rows[0];
    if (!device) return { ok: false, reason: 'unknown' };
    const v = verifyAccessToken(device, token);
    if (!v.ok) return { ok: false, reason: v.reason };
    return { ok: true, device };
  };
}

export function registerDeviceRoutes(app, ctx) {
  const { db, audit, decisions, relay, authenticate, vapidPublicKey } = ctx;

  // ---------- Pairing: redeem a one-time code for device tokens ----------
  app.post('/api/auth/pair', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req, reply) => {
    const code = cleanText(req.body?.code || '', 40).toUpperCase().trim();
    const name = cleanText(req.body?.name || '', 60) || 'Unnamed device';
    const type = normalizeDeviceType(req.body?.type) || 'mobile';
    const userAgent = cleanText(req.body?.userAgent || req.headers['user-agent'] || '', 300);
    if (!code) return reply.code(400).send({ error: 'Pairing code required' });

    const found = await db.query('SELECT * FROM pairing_codes WHERE code = $1', [code]);
    const row = found.rows[0];
    if (!row) return reply.code(404).send({ error: 'Invalid pairing code' });
    if (row.used_at) return reply.code(410).send({ error: 'Pairing code already used' });
    const exp = asDate(row.expires_at);
    if (exp && exp.getTime() < Date.now()) return reply.code(410).send({ error: 'Pairing code expired' });

    const used = await db.query(
      'UPDATE pairing_codes SET used_at = $2 WHERE code = $1 AND used_at IS NULL RETURNING code',
      [code, new Date().toISOString()],
    );
    if (!used.rowCount) return reply.code(410).send({ error: 'Pairing code already used' });

    const tokens = issueDeviceTokens();
    const id = randomUUID();
    await db.query(
      `INSERT INTO devices (id, name, type, token_hash, refresh_hash, access_expires, refresh_expires, user_agent)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [id, name, type, tokens.accessHash, tokens.refreshHash, tokens.accessExpires, tokens.refreshExpires, userAgent],
    );
    await audit({ actorType: 'device', actorId: id, action: 'device.paired', targetType: 'device', targetId: id, detail: { name, type } });
    return reply.code(201).send({
      deviceId: id, deviceType: type,
      accessToken: tokens.accessToken, refreshToken: tokens.refreshToken,
      accessExpires: tokens.accessExpires, refreshExpires: tokens.refreshExpires,
      vapidPublicKey: vapidPublicKey || null,
    });
  });

  // ---------- Refresh with rotation: old refresh dies on use ----------
  app.post('/api/auth/refresh', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
    const refreshToken = req.body?.refreshToken;
    if (typeof refreshToken !== 'string' || !refreshToken) return reply.code(400).send({ error: 'refreshToken required' });
    const h = hashToken;
    const r = await db.query('SELECT * FROM devices WHERE refresh_hash = $1 AND revoked = FALSE', [h(refreshToken)]);
    const device = r.rows[0];
    const check = verifyRefreshToken(device, refreshToken);
    if (!check.ok) return reply.code(401).send({ error: `Refresh rejected: ${check.reason}` });

    const next = rotateDeviceTokens(h(refreshToken));
    const upd = await db.query(
      `UPDATE devices SET token_hash = $2, refresh_hash = $3, access_expires = $4, refresh_expires = $5
       WHERE id = $1 AND refresh_hash = $6 RETURNING id`,
      [device.id, next.accessHash, next.refreshHash, next.accessExpires, next.refreshExpires, h(refreshToken)],
    );
    if (!upd.rowCount) return reply.code(409).send({ error: 'Refresh race — retry with current token' });
    await audit({ actorType: 'device', actorId: device.id, action: 'device.refreshed', targetType: 'device', targetId: device.id });
    return {
      accessToken: next.accessToken, refreshToken: next.refreshToken,
      accessExpires: next.accessExpires, refreshExpires: next.refreshExpires,
    };
  });

  // ---------- Revoke self (logout on phone) ----------
  app.post('/api/auth/revoke', async (req, reply) => {
    await db.query('UPDATE devices SET revoked = TRUE, refresh_hash = NULL WHERE id = $1', [req.device.id]);
    await db.query('DELETE FROM push_subscriptions WHERE device_id = $1', [req.device.id]);
    await audit({ actorType: 'device', actorId: req.device.id, action: 'device.revoked_self', targetType: 'device', targetId: req.device.id });
    return { ok: true };
  });

  app.get('/api/device/me', async (req) => ({
    device: {
      id: req.device.id, name: req.device.name, type: req.device.type,
      lastSeen: asDate(req.device.last_seen), createdAt: asDate(req.device.created_at),
    },
  }));

  app.post('/api/device/heartbeat', async (req) => {
    const nowIso = new Date().toISOString();
    await db.query('UPDATE devices SET last_seen = $2 WHERE id = $1', [req.device.id, nowIso]);
    return { ok: true, serverTime: nowIso, connected: relay.connectedDevices().includes(req.device.id) };
  });

  // ---------- Push subscription ----------
  app.post('/api/push/subscribe', async (req, reply) => {
    const endpoint = req.body?.endpoint;
    const keys = req.body?.keys || {};
    if (typeof endpoint !== 'string' || !endpoint.startsWith('https://') || endpoint.length > 2000) {
      return reply.code(400).send({ error: 'Valid https endpoint required' });
    }
    if (typeof keys.p256dh !== 'string' || typeof keys.auth !== 'string' || !keys.p256dh || !keys.auth) {
      return reply.code(400).send({ error: 'keys.p256dh and keys.auth required' });
    }
    if (!ctx.push.ready) return reply.code(503).send({ error: 'Push not configured on server (VAPID missing)' });
    await ctx.push.subscribe({ deviceId: req.device.id, endpoint, p256dh: keys.p256dh, auth: keys.auth });
    await audit({ actorType: 'device', actorId: req.device.id, action: 'push.subscribed', detail: { endpoint: endpoint.slice(0, 80) } });
    return { ok: true };
  });

  app.post('/api/push/unsubscribe', async (req) => {
    if (typeof req.body?.endpoint === 'string') await ctx.push.unsubscribe(req.body.endpoint);
    return { ok: true };
  });

  app.get('/api/push/vapid-public-key', async () => ({ publicKey: vapidPublicKey || null, ready: ctx.push.ready }));

  // ---------- Decision fallbacks (HTTP mirror of WS relay) ----------
  app.post('/api/device/answer', async (req, reply) => {
    const res = await decisions.answerQuestion(req.body, req.device.id);
    if (!res.ok) return reply.code(res.code || 400).send({ error: res.error });
    return { ok: true, routed: res.routed };
  });

  app.post('/api/device/decision', async (req, reply) => {
    const res = await decisions.decidePermission(req.body, req.device.id);
    if (!res.ok) return reply.code(res.code || 400).send({ error: res.error });
    return { ok: true, routed: res.routed, status: res.status };
  });

  app.post('/api/device/resume', async (req, reply) => {
    const { accountId, sessionId, idempotencyKey } = req.body || {};
    if (typeof accountId !== 'string' || typeof sessionId !== 'string' || !sessionId) {
      return reply.code(400).send({ error: 'accountId and sessionId required' });
    }
    const key = (typeof idempotencyKey === 'string' && idempotencyKey ? idempotencyKey : `device:${req.device.id}:${accountId}:${sessionId}:${Date.now()}`).slice(0, 200);
    const res = await decisions.requestResume({ accountId, sessionId, idempotencyKey: key, trigger: 'device' });
    if (!res.ok) return reply.code(400).send({ error: res.error });
    return { ok: true, duplicate: res.duplicate, attempt: res.attempt, routed: res.routed };
  });

  app.post('/api/device/command', async (req, reply) => {
    const { command, accountId, sessionId } = req.body || {};
    if (typeof command !== 'string' || !accountId || !sessionId) {
      return reply.code(400).send({ error: 'command, accountId, sessionId required' });
    }
    const routed = await relay.routeToAgent(accountId, sessionId, {
      v: '1.0.0', id: randomUUID(), type: 'relay.command', ts: new Date().toISOString(),
      accountId, sessionId, payload: { command, accountId, sessionId, fromDevice: req.device.id },
    });
    await audit({ actorType: 'device', actorId: req.device.id, action: 'command', targetType: 'command', targetId: command, accountId, detail: { sessionId } });
    return { ok: true, routed };
  });

  // ---------- Website adapter ingest (Chrome Extension) ----------
  app.post('/api/device/event', async (req, reply) => {
    const kind = cleanText(req.body?.kind || '', 60);
    const detail = req.body?.detail || {};
    const allowedKinds = ['website_status', 'limit_reached', 'question_seen', 'waiting_seen', 'completed_seen'];
    if (!allowedKinds.includes(kind)) return reply.code(400).send({ error: `kind must be one of: ${allowedKinds.join(', ')}` });
    const accountId = typeof detail.accountId === 'string' ? detail.accountId : null;
    const message = cleanText(`${kind}: ${detail.note || ''}`.slice(0, 400), 400);
    await db.query(
      'INSERT INTO activity (id, account_id, message) VALUES ($1,$2,$3)',
      [randomUUID(), accountId && /^[0-9a-f-]{36}$/i.test(accountId) ? accountId : null, message],
    );
    if (kind === 'limit_reached' && accountId) {
      await db.query(`UPDATE accounts SET usage_status = 'limited', usage_checked_at = $2 WHERE id = $1`, [accountId, new Date().toISOString()]);
      await relay.recordNotification({
        accountId, sessionId: detail.sessionId || null, type: 'limited',
        title: 'Usage limit detected (website)', body: String(detail.note || '').slice(0, 200),
      });
    }
    if (kind === 'completed_seen') {
      await relay.recordNotification({
        accountId, sessionId: detail.sessionId || null, type: 'completed',
        title: 'Task completed (website)', body: String(detail.note || '').slice(0, 200),
      });
    }
    await audit({ actorType: 'device', actorId: req.device.id, action: `event.${kind}`, targetType: 'website', detail });
    return reply.code(202).send({ ok: true });
  });

  // ---------- Poll fallback: what changed since a timestamp (WS down mode) ----------
  app.get('/api/device/events', async (req) => {
    const since = Number(req.query?.since) || Date.now() - 60 * 60 * 1000;
    const sinceIso = new Date(since).toISOString();
    const [questions, permissions, notifications, sessions] = await Promise.all([
      db.query(`SELECT * FROM questions WHERE created_at >= $1 OR answered_at >= $1 ORDER BY created_at DESC LIMIT 50`, [sinceIso]),
      db.query(`SELECT * FROM permissions WHERE created_at >= $1 OR decided_at >= $1 ORDER BY created_at DESC LIMIT 50`, [sinceIso]),
      db.query('SELECT * FROM notifications WHERE created_at >= $1 ORDER BY created_at DESC LIMIT 50', [sinceIso]),
      db.query('SELECT * FROM sessions WHERE last_event_at >= $1 OR updated_at >= $1 ORDER BY updated_at DESC LIMIT 50', [sinceIso]),
    ]);
    return {
      serverTime: Date.now(),
      questions: questions.rows.map((q) => ({
        id: q.id, accountId: q.account_id, sessionId: q.session_id, question: q.question,
        options: asJson(q.options, []), multiSelect: Boolean(q.multi_select), status: q.status,
        answer: asJson(q.answer, null), createdAt: asDate(q.created_at),
      })),
      permissions: permissions.rows.map((p) => ({
        id: p.id, accountId: p.account_id, sessionId: p.session_id, toolName: p.tool_name,
        toolInput: asJson(p.tool_input, {}), risk: p.risk, status: p.status, decision: p.decision,
        createdAt: asDate(p.created_at),
      })),
      notifications: notifications.rows.map((n) => ({
        id: n.id, type: n.type, title: n.title, body: n.body, accountId: n.account_id,
        sessionId: n.session_id, payload: asJson(n.payload, {}), createdAt: asDate(n.created_at),
      })),
      sessions: sessions.rows.map((s) => ({
        id: s.id, accountId: s.account_id, name: s.name, status: s.status,
        externalKey: s.external_key, waitingReason: s.waiting_reason,
        lastEventAt: asDate(s.last_event_at),
      })),
    };
  });
}
