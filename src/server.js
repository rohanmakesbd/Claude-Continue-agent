import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import rateLimit from '@fastify/rate-limit';
import QRCode from 'qrcode';
import { randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createConfig } from './config.js';
import { createPool, runMigrations, jsonValue } from './db.js';
import { secretEqual, token, hashToken, validOrigin, cleanText, platforms, statuses, isUuid, securityHeaders } from './security.js';
import { createPairingCode, normalizePairingCode, deviceInput, hashSecret, randomAccessToken } from './device-security.js';
import { PushService, validatePushSubscription } from './push.js';
import { RelayHub } from './relay.js';
import { ControlPlane } from './control-plane.js';
import { AutoContinueEngine } from './auto-continue.js';
import { validateRuleInput, classifyToolRisk, summarizeToolInput } from '../shared/risk.js';
import { validateQuestionDecision, validatePermissionDecision } from '../shared/protocol.js';

const UUID_PARAM = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_RE = /^[A-Za-z0-9_-]{40,64}$/;

// Origin check: exact PUBLIC_ORIGIN or same host (covers reverse probes /
// preview hosts). Absent Origin is allowed because non-browser clients (the
// paired agent, hook forwarder, extension) authenticate with bearer secrets,
// and browsers always send Origin on cross-site state changes. HTTP cookies are
// SameSite=Strict, so a cross-site page cannot ride an owner session anyway.
export function originAllowed(req, publicOrigin) {
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  if (validOrigin(origin, publicOrigin)) return true;
  try {
    const parsed = new URL(origin);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.host === req.headers.host : false;
  } catch { return false; }
}

export function buildApp({ config, pool, pushService, controlPlane, logger = true }) {
  const app = Fastify({ logger, bodyLimit: 32768, trustProxy: false });
  const secure = config.secureCookies ? '; Secure' : '';

  const ownerCookie = value => `rcc_session=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=28800${secure}`;
  const deviceAccessCookie = value => `rcc_device_access=${value}; Path=/api; HttpOnly; SameSite=Strict; Max-Age=900${secure}`;
  const deviceRefreshCookie = value => `rcc_device_refresh=${value}; Path=/api/device/refresh; HttpOnly; SameSite=Strict; Max-Age=2592000${secure}`;
  const clearOwnerCookie = `rcc_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure}`;

  const readOwnerToken = req => /(?:^|;\s*)rcc_session=([A-Za-z0-9_-]{40,64})/.exec(req.headers.cookie || '')?.[1];
  const readDeviceAccess = req => /^Bearer ([A-Za-z0-9_-]{40,64})$/.exec(req.headers.authorization || '')?.[1]
    || /(?:^|;\s*)rcc_device_access=([A-Za-z0-9_-]{40,64})/.exec(req.headers.cookie || '')?.[1] || null;
  const readDeviceRefresh = req => /(?:^|;\s*)rcc_device_refresh=([A-Za-z0-9_-]{40,64})/.exec(req.headers.cookie || '')?.[1] || null;

  const push = pushService;
  let relay = null;

  const PUBLIC_ENDPOINTS = new Set(['/api/login', '/api/device/refresh', '/api/device-pairings/claim', '/api/events/hook', '/api/extension/observe']);
  const OPTIONAL_AUTH = new Set(['/api/device-pairings/claim']);

  app.addHook('onRequest', async (req, reply) => {
    for (const [k, v] of Object.entries(securityHeaders())) reply.header(k, v);
    if (!req.url.startsWith('/api/')) return;
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !originAllowed(req, config.PUBLIC_ORIGIN)) {
      return reply.code(403).send({ error: 'Origin rejected' });
    }
    const path = req.url.split('?')[0];
    if (PUBLIC_ENDPOINTS.has(path) && !OPTIONAL_AUTH.has(path)) return;
    const optional = OPTIONAL_AUTH.has(path);
    // Owner session cookie (persisted hashed, 8 hours).
    const ownerToken = readOwnerToken(req);
    if (ownerToken) {
      try {
        const found = await pool.query('SELECT token_hash FROM rcc_owner_sessions WHERE token_hash=$1 AND expires_at>now()', [hashToken(ownerToken)]);
        if (found.rowCount) { req.authType = 'owner'; req.authRole = 'owner'; return; }
      } catch { return reply.code(503).send({ error: 'Authentication store unavailable' }); }
    }
    // Paired agent or phone access token.
    const access = readDeviceAccess(req);
    if (access) {
      try {
        const result = await pool.query(
          'SELECT id,kind,agent FROM rcc_devices WHERE access_token_hash=$1 AND revoked_at IS NULL AND access_expires_at>now()',
          [hashSecret(access)]
        );
        if (result.rowCount) {
          req.authType = result.rows[0].agent ? 'agent' : 'device';
          req.authRole = req.authType;
          req.device = result.rows[0];
          await pool.query('UPDATE rcc_devices SET last_seen_at=now() WHERE id=$1', [req.device.id]).catch(() => {});
          return;
        }
      } catch { return reply.code(503).send({ error: 'Device authentication unavailable' }); }
    }
    if (optional) return;
    return reply.code(401).send({ error: 'Sign in required' });
  });

  const requireOwner = (req, reply) => {
    if (req.authRole !== 'owner') { reply.code(403).send({ error: 'Owner sign-in required for this action' }); return false; }
    return true;
  };
  const requireDeviceAction = (req, reply) => {
    if (!['owner', 'device', 'agent'].includes(req.authRole)) { reply.code(403).send({ error: 'A paired device or owner session is required' }); return false; }
    return true;
  };
  const actorOf = req => ({ role: req.authRole, deviceId: req.device?.id || null });

  // ---- authentication -----------------------------------------------------
  app.post('/api/login', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req, reply) => {
    if (!secretEqual(req.body?.password, config.RCC_PASSWORD)) return reply.code(401).send({ error: 'Invalid credentials' });
    const key = token();
    await pool.query('DELETE FROM rcc_owner_sessions WHERE expires_at<now()');
    await pool.query(
      `INSERT INTO rcc_owner_sessions(token_hash, expires_at, user_agent) VALUES($1, now()+interval '8 hours', $2)`,
      [hashToken(key), String(req.headers['user-agent'] || '').slice(0, 200)]
    );
    reply.header('Set-Cookie', ownerCookie(key)).send({ ok: true });
  });
  app.post('/api/logout', async (req, reply) => {
    const key = readOwnerToken(req);
    if (key) await pool.query('DELETE FROM rcc_owner_sessions WHERE token_hash=$1', [hashToken(key)]).catch(() => {});
    reply.header('Set-Cookie', clearOwnerCookie).send({ ok: true });
  });

  // ---- state, accounts, manual session tracker ---------------------------
  app.get('/api/state', async req => controlPlane.snapshot({ role: req.authRole, deviceId: req.device?.id || null }));

  app.post('/api/accounts', async (req, reply) => {
    if (!requireOwner(req, reply)) return;
    const name = cleanText(req.body?.name, 100); const platform = req.body?.platform;
    if (!name || !platforms.includes(platform)) return reply.code(400).send({ error: 'Invalid account' });
    const id = randomUUID();
    await pool.query('INSERT INTO accounts (id,name,platform) VALUES ($1,$2,$3)', [id, name, platform]);
    return reply.code(201).send({ id });
  });
  app.delete('/api/accounts/:id', async (req, reply) => {
    if (!requireOwner(req, reply)) return;
    if (!isUuid(req.params.id)) return reply.code(400).send({ error: 'Invalid account' });
    const result = await pool.query('DELETE FROM accounts WHERE id=$1', [req.params.id]);
    return result.rowCount ? { ok: true } : reply.code(404).send({ error: 'Account not found' });
  });
  app.post('/api/sessions', async (req, reply) => {
    if (!requireOwner(req, reply)) return;
    const { accountId, status } = req.body || {};
    const name = cleanText(req.body?.name, 150);
    const project = typeof req.body?.project === 'string' ? req.body.project.trim().slice(0, 200) : '';
    if (!name || !statuses.includes(status) || !isUuid(accountId)) return reply.code(400).send({ error: 'Invalid session' });
    const id = randomUUID();
    const result = await pool.query(
      'INSERT INTO sessions (id,account_id,name,project,status) SELECT $1,id,$3,$4,$5 FROM accounts WHERE id=$2 RETURNING id',
      [id, accountId, name, project, status]
    );
    if (!result.rowCount) return reply.code(404).send({ error: 'Account not found' });
    return reply.code(201).send({ id });
  });
  app.patch('/api/sessions/:id', async (req, reply) => {
    if (!requireOwner(req, reply)) return;
    const { accountId, status } = req.body || {};
    if (!UUID_PARAM.test(req.params.id) || !isUuid(accountId) || !statuses.includes(status)) return reply.code(400).send({ error: 'Invalid session' });
    const result = await pool.query(
      'UPDATE sessions SET status=$1,updated_at=now() WHERE id=$2 AND account_id=$3 RETURNING id',
      [status, req.params.id, accountId]
    );
    if (!result.rowCount) return reply.code(404).send({ error: 'Session not found for account' });
    return { ok: true };
  });

  // ---- device & agent pairing -------------------------------------------
  app.post('/api/device-pairings', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req, reply) => {
    if (!requireOwner(req, reply)) return;
    const kind = ['mobile', 'desktop', 'browser'].includes(req.body?.kind) ? req.body.kind : 'mobile';
    const code = createPairingCode();
    const pairUrl = new URL('/', config.PUBLIC_ORIGIN);
    pairUrl.searchParams.set('pair', code);
    if (kind === 'desktop') pairUrl.searchParams.set('kind', 'agent');
    const qrDataUrl = await QRCode.toDataURL(pairUrl.toString(), { errorCorrectionLevel: 'M', margin: 2, width: 240 });
    await pool.query('DELETE FROM rcc_pairing_codes WHERE expires_at<now() OR consumed_at IS NOT NULL');
    await pool.query(
      `INSERT INTO rcc_pairing_codes(code_hash, expires_at) VALUES($1, now()+interval '5 minutes')`,
      [hashSecret(normalizePairingCode(code))]
    );
    reply.header('Cache-Control', 'no-store');
    return reply.code(201).send({ code, qrDataUrl, expiresInSeconds: 300, pairUrl: pairUrl.toString(), kind });
  });

  // Claim a pairing code. Phone/browser claims require an owner session;
  // desktop agent claims carry mode:'agent' and receive a device token.
  app.post('/api/device-pairings/claim', { config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req, reply) => {
    const pairingCode = normalizePairingCode(req.body?.code);
    if (!pairingCode) return reply.code(400).send({ error: 'Invalid or expired pairing request' });
    const isAgentClaim = req.body?.mode === 'agent';
    if (!isAgentClaim && !requireOwner(req, reply)) return;
    const device = deviceInput(req.body?.name, req.body?.kind || (isAgentClaim ? 'desktop' : 'mobile'));
    if (!device) return reply.code(400).send({ error: 'Invalid device name or kind' });
    const client = await pool.connect();
    const deviceId = randomUUID();
    const accessToken = randomAccessToken();
    const refreshToken = randomAccessToken();
    try {
      await client.query('BEGIN');
      const codeRow = await client.query(
        'SELECT code_hash FROM rcc_pairing_codes WHERE code_hash=$1 AND consumed_at IS NULL AND expires_at>now() FOR UPDATE',
        [hashSecret(pairingCode)]
      );
      if (!codeRow.rowCount) { await client.query('ROLLBACK'); return reply.code(400).send({ error: 'Invalid or expired pairing request' }); }
      await client.query('UPDATE rcc_pairing_codes SET consumed_at=now() WHERE code_hash=$1', [hashSecret(pairingCode)]);
      await client.query(
        `INSERT INTO rcc_devices(id,name,kind,agent,access_token_hash,access_expires_at,refresh_token_hash,refresh_expires_at)
         VALUES($1,$2,$3,$4,$5,now()+interval '15 minutes',$6,now()+interval '30 days')`,
        [deviceId, device.name, device.kind, Boolean(isAgentClaim || req.body?.agent === true), hashSecret(accessToken), hashSecret(refreshToken)]
      );
      await client.query(`INSERT INTO rcc_device_audit(id,device_id,action) VALUES($1,$2,'paired')`, [randomUUID(), deviceId]);
      await client.query('COMMIT');
      if (isAgentClaim) {
        return reply.code(201).send({ deviceId, deviceToken: accessToken, refreshToken, accessExpiresIn: 900, refreshExpiresIn: 2592000 });
      }
      const ownerKey = readOwnerToken(req);
      if (ownerKey) {
        await pool.query('DELETE FROM rcc_owner_sessions WHERE token_hash=$1', [hashToken(ownerKey)]).catch(() => {});
        reply.header('Set-Cookie', [deviceAccessCookie(accessToken), deviceRefreshCookie(refreshToken), clearOwnerCookie]);
      } else {
        reply.header('Set-Cookie', [deviceAccessCookie(accessToken), deviceRefreshCookie(refreshToken)]);
      }
      return reply.code(201).send({ deviceId, accessExpiresIn: 900, refreshExpiresIn: 2592000 });
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { client.release(); }
  });

  // Token refresh shared by phones and agents. Agent calls pass deviceId+refreshToken in JSON.
  app.post('/api/device/refresh', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
    const deviceId = req.body?.deviceId;
    const refreshToken = req.body?.refreshToken || readDeviceRefresh(req);
    if (!isUuid(deviceId) || typeof refreshToken !== 'string' || !TOKEN_RE.test(refreshToken)) {
      return reply.code(401).send({ error: 'Invalid refresh token' });
    }
    const client = await pool.connect(); const nextAccess = randomAccessToken(); const nextRefresh = randomAccessToken();
    try {
      await client.query('BEGIN');
      const found = await client.query(
        'SELECT id FROM rcc_devices WHERE id=$1 AND refresh_token_hash=$2 AND revoked_at IS NULL AND refresh_expires_at>now() FOR UPDATE',
        [deviceId, hashSecret(refreshToken)]
      );
      if (!found.rowCount) { await client.query('ROLLBACK'); return reply.code(401).send({ error: 'Refresh token expired, revoked, or already rotated' }); }
      await client.query(
        `UPDATE rcc_devices SET access_token_hash=$2, access_expires_at=now()+interval '15 minutes',
           refresh_token_hash=$3, refresh_expires_at=now()+interval '30 days', last_seen_at=now() WHERE id=$1`,
        [deviceId, hashSecret(nextAccess), hashSecret(nextRefresh)]
      );
      await client.query(`INSERT INTO rcc_device_audit(id,device_id,action) VALUES($1,$2,'refresh_rotated')`, [randomUUID(), deviceId]);
      await client.query('COMMIT');
      if (req.body?.refreshToken) {
        return { deviceId, accessToken: nextAccess, deviceToken: nextAccess, refreshToken: nextRefresh, accessExpiresIn: 900, refreshExpiresIn: 2592000 };
      }
      reply.header('Set-Cookie', [deviceAccessCookie(nextAccess), deviceRefreshCookie(nextRefresh)]);
      return { deviceId, accessExpiresIn: 900, refreshExpiresIn: 2592000 };
    } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
    finally { client.release(); }
  });

  app.get('/api/devices', async req => {
    if (req.authRole === 'device') {
      const result = await pool.query('SELECT id,name,kind,agent,created_at,last_seen_at,revoked_at FROM rcc_devices WHERE id=$1', [req.device.id]);
      return { devices: result.rows };
    }
    const result = await pool.query('SELECT id,name,kind,agent,created_at,last_seen_at,revoked_at FROM rcc_devices ORDER BY created_at DESC');
    return { devices: result.rows };
  });

  app.delete('/api/devices/:id', async (req, reply) => {
    if (!requireOwner(req, reply)) return;
    if (!isUuid(req.params.id)) return reply.code(400).send({ error: 'Invalid device ID' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query(
        `UPDATE rcc_devices SET revoked_at=now(), access_token_hash=$2, refresh_token_hash=$3
         WHERE id=$1 AND revoked_at IS NULL RETURNING id`,
        [req.params.id, hashSecret(randomAccessToken()), hashSecret(randomAccessToken())]
      );
      if (!result.rowCount) { await client.query('ROLLBACK'); return reply.code(404).send({ error: 'Active device not found' }); }
      await client.query(`INSERT INTO rcc_device_audit(id,device_id,action) VALUES($1,$2,'revoked')`, [randomUUID(), req.params.id]);
      await client.query('COMMIT');
      relay?.dropDevice(req.params.id);
      return { ok: true };
    } catch (error) { await client.query('ROLLBACK').catch(() => {}); throw error; }
    finally { client.release(); }
  });

  app.post('/api/device/logout', async (_req, reply) => reply.header('Set-Cookie', [
    `rcc_device_access=; Path=/api; HttpOnly; SameSite=Strict; Max-Age=0${secure}`,
    `rcc_device_refresh=; Path=/api/device/refresh; HttpOnly; SameSite=Strict; Max-Age=0${secure}`
  ]).send({ ok: true }));

  // ---- realtime tickets ---------------------------------------------------
  app.post('/api/ws-ticket', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
    if (req.authRole === 'owner') return { ticket: await controlPlane.issueTicket('owner'), role: 'owner' };
    if (req.authRole === 'device') return { ticket: await controlPlane.issueTicket('device', req.device.id), role: 'device' };
    if (req.authRole === 'agent') return { ticket: await controlPlane.issueTicket('agent', req.device.id), role: 'agent' };
    return reply.code(403).send({ error: 'No realtime role for this credential' });
  });

  // ---- observer forwarding (opt-in, never returns a hook decision) --------
  app.post('/api/events/hook', { config: { rateLimit: { max: 240, timeWindow: '1 minute' } } }, async (req, reply) => {
    const secret = req.headers['x-rcc-hook-secret'];
    if (typeof secret !== 'string' || !TOKEN_RE.test(secret)) return reply.code(401).send({ error: 'Hook secret required' });
    const account = await pool.query('SELECT id FROM accounts WHERE hook_secret_hash=$1', [hashSecret(secret)]);
    if (!account.rowCount) return reply.code(401).send({ error: 'Unknown hook secret' });
    const internal = req.body?.event?.internal;
    if (!internal || typeof internal !== 'object') return reply.code(400).send({ error: 'Invalid event' });
    await controlPlane.handleEvent(account.rows[0].id, {
      eventId: req.body?.eventId,
      event: { ...internal, accountId: account.rows[0].id },
      payload: { source: 'hook', ...(req.body?.payload && typeof req.body.payload === 'object' ? req.body.payload : {}) }
    });
    return { ok: true };
  });

  app.post('/api/extension/observe', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
    const secret = req.headers['x-rcc-extension-secret'];
    if (typeof secret !== 'string' || !TOKEN_RE.test(secret)) return reply.code(401).send({ error: 'Extension secret required' });
    const account = await pool.query('SELECT id FROM accounts WHERE extension_secret_hash=$1', [hashSecret(secret)]);
    if (!account.rowCount) return reply.code(401).send({ error: 'Unknown extension secret' });
    const state = ['ok', 'possible-limit', 'question', 'working', 'unknown'].includes(req.body?.state) ? req.body.state : 'unknown';
    await pool.query(
      'INSERT INTO rcc_website_observations(id, account_id, profile_id, state, details) VALUES($1,$2,$3,$4,$5)',
      [randomUUID(), account.rows[0].id, String(req.body?.profileId || '').slice(0, 80), state, '{}']
    );
    return { ok: true };
  });

  app.post('/api/accounts/:id/secrets', async (req, reply) => {
    if (!requireOwner(req, reply)) return;
    if (!isUuid(req.params.id)) return reply.code(400).send({ error: 'Invalid account' });
    const exists = await pool.query('SELECT id FROM accounts WHERE id=$1', [req.params.id]);
    if (!exists.rowCount) return reply.code(404).send({ error: 'Account not found' });
    const which = req.body?.kind === 'extension' ? 'extension' : 'hook';
    const secret = randomAccessToken();
    const column = which === 'extension' ? 'extension_secret_hash' : 'hook_secret_hash';
    await pool.query(`UPDATE accounts SET ${column}=$2 WHERE id=$1`, [req.params.id, hashSecret(secret)]);
    reply.header('Cache-Control', 'no-store');
    return { kind: which, accountId: req.params.id, secret, createdAt: new Date().toISOString() };
  });

  app.get('/api/agent/info', async req => ({ deviceId: req.device?.id || null, agent: Boolean(req.device?.agent), origin: config.PUBLIC_ORIGIN }));

  // ---- agent telemetry over HTTP (fallback when WS is down) ---------------
  app.post('/api/agent/command-result', { config: { rateLimit: { max: 240, timeWindow: '1 minute' } } }, async (req, reply) => {
    if (req.authRole !== 'agent') return reply.code(403).send({ error: 'Agent authentication required' });
    const { commandId } = req.body || {};
    if (!isUuid(commandId)) return reply.code(400).send({ error: 'Invalid commandId' });
    controlPlane.handleCommandResult(req.device.id, { commandId, ok: Boolean(req.body?.ok), result: req.body?.result, error: req.body?.error });
    return { ok: true };
  });
  app.post('/api/agent/session-update', { config: { rateLimit: { max: 240, timeWindow: '1 minute' } } }, async (req, reply) => {
    if (req.authRole !== 'agent') return reply.code(403).send({ error: 'Agent authentication required' });
    await controlPlane.upsertSession(req.device.id, req.body?.session || {});
    return { ok: true };
  });
  app.post('/api/agent/usage', { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } }, async (req, reply) => {
    if (req.authRole !== 'agent') return reply.code(403).send({ error: 'Agent authentication required' });
    await controlPlane.handleUsageEvent(req.device.id, { ...(req.body || {}), kind: req.body?.kind || 'usage' });
    return { ok: true };
  });

  // ---- decisions & remote control -----------------------------------------
  app.post('/api/questions/:id/answer', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
    if (!requireDeviceAction(req, reply)) return;
    const validated = validateQuestionDecision({ requestId: 'placeholder', answers: req.body?.answers, response: req.body?.response, action: req.body?.action });
    if (!validated.ok) return reply.code(400).send({ error: validated.error });
    const result = await controlPlane.answerQuestion(req.params.id, { answers: validated.decision.answers, response: validated.decision.response, action: validated.decision.action }, actorOf(req));
    if (!result.ok) return reply.code(result.status).send({ error: result.error });
    return { ok: true, question: result.question };
  });

  app.post('/api/permissions/:id/decide', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
    if (!requireDeviceAction(req, reply)) return;
    const validated = validatePermissionDecision({ requestId: 'placeholder', behavior: req.body?.behavior, scope: req.body?.scope, message: req.body?.message });
    if (!validated.ok) return reply.code(400).send({ error: validated.error });
    const result = await controlPlane.decidePermission(req.params.id, validated.decision, actorOf(req));
    if (!result.ok) return reply.code(result.status).send({ error: result.error });
    return { ok: true, permission: result.permission };
  });

  const ALLOWED_COMMANDS = new Set(['session.start', 'session.prompt', 'session.resume', 'session.interrupt', 'session.stop', 'session.setModel', 'session.setEffort', 'session.setPermissionMode', 'session.listModels', 'diagnostics']);
  app.post('/api/commands', { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } }, async (req, reply) => {
    if (!requireDeviceAction(req, reply)) return;
    const { deviceId, command, payload } = req.body || {};
    if (!isUuid(deviceId) || !ALLOWED_COMMANDS.has(command)) return reply.code(400).send({ error: 'Invalid command' });
    if (req.authRole === 'device' && command === 'session.start') return reply.code(403).send({ error: 'Starting new sessions requires owner sign-in' });
    if (req.authRole === 'device' && command === 'session.setPermissionMode' && payload?.mode === 'bypassPermissions') {
      return reply.code(403).send({ error: 'Bypassing permissions requires owner sign-in' });
    }
    const result = await controlPlane.sendCommand(deviceId, command, payload && typeof payload === 'object' ? payload : {});
    if (!result.ok) return reply.code(409).send({ error: result.error || 'Agent unavailable' });
    return { ok: true, result: result.result };
  });

  // ---- permission rules & auto-continue settings --------------------------
  app.post('/api/rules', async (req, reply) => {
    if (!requireOwner(req, reply)) return;
    const validated = validateRuleInput(req.body);
    if (!validated.ok) return reply.code(400).send({ error: validated.error });
    const accountId = isUuid(req.body?.accountId) ? req.body.accountId : null;
    const id = randomUUID();
    await pool.query(
      'INSERT INTO rcc_permission_rules(id, account_id, tool_name, pattern, behavior, risk, note) VALUES($1,$2,$3,$4,$5,$6,$7)',
      [id, accountId, validated.rule.toolName, validated.rule.pattern, validated.rule.behavior, validated.rule.risk, String(req.body?.note || '').slice(0, 200)]
    );
    return reply.code(201).send({ id, rule: validated.rule });
  });
  app.delete('/api/rules/:id', async (req, reply) => {
    if (!requireOwner(req, reply)) return;
    if (!isUuid(req.params.id)) return reply.code(400).send({ error: 'Invalid rule ID' });
    const result = await pool.query('DELETE FROM rcc_permission_rules WHERE id=$1', [req.params.id]);
    return result.rowCount ? { ok: true } : reply.code(404).send({ error: 'Rule not found' });
  });

  app.get('/api/auto-continue', async req => ({ ...(await controlPlane.autoContinueSettings()), role: req.authRole }));
  app.put('/api/auto-continue', async (req, reply) => {
    if (!requireDeviceAction(req, reply)) return;
    const result = await controlPlane.saveAutoContinueSettings(req.body || {});
    if (!result.ok) return reply.code(400).send({ error: result.error });
    return result;
  });

  app.post('/api/system/tool-preview', async req => {
    const toolName = typeof req.body?.toolName === 'string' ? req.body.toolName.slice(0, 120) : '';
    const input = req.body?.input && typeof req.body.input === 'object' ? req.body.input : {};
    return { toolName, risk: classifyToolRisk(toolName), summary: summarizeToolInput(toolName, input) };
  });

  // ---- history ---------------------------------------------------------------
  app.get('/api/sessions/:id/history', async (req, reply) => {
    if (!isUuid(req.params.id)) return reply.code(400).send({ error: 'Invalid session ID' });
    const session = await pool.query('SELECT * FROM rcc_claude_sessions WHERE id=$1', [req.params.id]);
    if (!session.rowCount) return reply.code(404).send({ error: 'Session not found' });
    const row = session.rows[0];
    const events = await pool.query(
      'SELECT id, type, payload, created_at FROM rcc_events WHERE device_id=$1 AND claude_session_id=$2 ORDER BY created_at DESC LIMIT 100',
      [row.device_id, row.claude_session_id]
    );
    return { session: controlPlane.presentSession(row), events: events.rows };
  });
  app.get('/api/history', async req => controlPlane.history({ limit: req.query?.limit, kind: req.query?.kind }));

  // ---- push notifications ----------------------------------------------------
  app.get('/api/push/key', async () => ({ publicKey: push?.publicKey() || '', enabled: Boolean(push?.ready) }));
  app.post('/api/push/subscribe', { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } }, async (req, reply) => {
    if (!['owner', 'device'].includes(req.authRole)) return reply.code(403).send({ error: 'A paired device is required' });
    const subscription = validatePushSubscription(req.body?.subscription);
    if (!subscription) return reply.code(400).send({ error: 'Invalid push subscription' });
    const deviceId = req.device?.id || req.body?.deviceId;
    if (!isUuid(deviceId)) return reply.code(400).send({ error: 'deviceId required' });
    await push?.subscribe(deviceId, subscription);
    return { ok: true };
  });
  app.post('/api/push/unsubscribe', async (req, reply) => {
    if (!['owner', 'device'].includes(req.authRole)) return reply.code(403).send({ error: 'A paired device is required' });
    const endpoint = typeof req.body?.endpoint === 'string' ? req.body.endpoint : '';
    if (!endpoint) return reply.code(400).send({ error: 'endpoint required' });
    const removed = await push?.unsubscribe(req.device?.id, endpoint);
    return { ok: true, removed: Boolean(removed) };
  });
  app.get('/api/notifications', async () => {
    const result = await pool.query('SELECT * FROM rcc_notifications ORDER BY created_at DESC LIMIT 100');
    return {
      notifications: result.rows.map(row => ({
        id: row.id, kind: row.kind, title: row.title, body: row.body, data: jsonValue(row.data, {}), readAt: row.read_at, createdAt: row.created_at
      }))
    };
  });
  app.post('/api/notifications/read', async (req, reply) => {
    if (!requireDeviceAction(req, reply)) return;
    if (req.body?.all === true) {
      await pool.query('UPDATE rcc_notifications SET read_at=now() WHERE read_at IS NULL').catch(() => {});
      return { ok: true };
    }
    if (!isUuid(req.body?.id)) return reply.code(400).send({ error: 'Invalid notification ID' });
    await pool.query('UPDATE rcc_notifications SET read_at=now() WHERE id=$1', [req.body.id]);
    return { ok: true };
  });

  // ---- health -----------------------------------------------------------------
  app.get('/health', async (_req, reply) => {
    try { await pool.query('SELECT 1'); return { status: 'ok', time: new Date().toISOString() }; }
    catch { return reply.code(503).send({ status: 'unavailable' }); }
  });

  app.setRelay = value => { relay = value; };
  app.rcc = { controlPlane, push, get relay() { return relay; } };
  // Expose for tests
  app.originAllowed = req => originAllowed(req, config.PUBLIC_ORIGIN);
  return app;
}

// Wires services + HTTP server together. Tests pass a pg-mem pool and listen:false.
export async function startServer({ pool, config = createConfig(), logger = true, listen = true, pushService, startEngine = true } = {}) {
  const ownsPool = !pool;
  const actualPool = pool || createPool(config.DATABASE_URL);
  const push = pushService || new PushService({ pool: actualPool, config });
  if (!pushService) await push.init();

  const controlPlane = new ControlPlane({ pool: actualPool, config, push, relay: null, logger: m => { if (logger) console.log(m); } });
  const app = buildApp({ config, pool: actualPool, pushService: push, controlPlane, logger });
  await app.register(rateLimit, { max: 240, timeWindow: '1 minute' });
  await app.register(fastifyStatic, { root: fileURLToPath(new URL('../public/', import.meta.url)), prefix: '/' });
  await app.ready();

  const relay = new RelayHub({ app, pool: actualPool, controlPlane, config, logger: m => { if (logger) console.log(m); } });
  app.setRelay(relay);
  controlPlane.relay = relay;

  const autoContinue = new AutoContinueEngine({ pool: actualPool, controlPlane, logger: m => { if (logger) console.log(m); } });
  if (listen) {
    await app.listen({ port: config.port, host: '0.0.0.0' });
    relay.attach();
    if (startEngine) autoContinue.start(config.tickIntervalMs);
  }
  return { app, pool: actualPool, controlPlane, relay, push, autoContinue, config, ownsPool };
}

// CLI entrypoint
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = createConfig();
  const pool = createPool(config.DATABASE_URL);
  // mem:// databases are per-process and empty on every boot, so apply the
  // schema automatically; real PostgreSQL is migrated explicitly via --migrate.
  if (config.DATABASE_URL.startsWith('mem://') && !process.argv.includes('--migrate')) {
    await runMigrations(pool, undefined, m => console.log(m));
  }
  if (process.argv.includes('--migrate')) {
    const applied = await runMigrations(pool, undefined, m => console.log(m));
    console.log(applied.length ? `Applied ${applied.length} migration(s).` : 'No pending migrations.');
    await pool.end();
    process.exit(0);
  }
  const server = await startServer({ pool, config });
  const shutdown = async () => {
    try { await server.autoContinue.stop(); await server.relay.close(); await server.app.close(); await pool.end(); } catch { /* ignore */ }
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
