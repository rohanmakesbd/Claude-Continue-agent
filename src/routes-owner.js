// Owner-facing API (authenticated with the HttpOnly owner cookie).
// Covers Dashboard state, account/session CRUD, device pairing & revocation,
// question/permission review, permission rules, resume ledger, usage monitor,
// model/effort control, history & analytics, agent status & emergency stop.

import { randomUUID } from 'node:crypto';
import { cleanText, platforms, statuses } from './security.js';
import { asJson, asDate } from './db.js';
import { generatePairingCode, pairingExpiry } from './devices.js';
import { MODELS, EFFORT_LEVELS, SESSION_STATUSES } from '../shared/contract.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function registerOwnerRoutes(app, ctx) {
  const { db, audit, decisions, relay, push, vapidPublicKey } = ctx;

  // ---------- Dashboard state ----------
  app.get('/api/state', async () => {
    const [accounts, tracked, activity, devices, pendingQ, pendingP, notifications, agent] = await Promise.all([
      db.query('SELECT * FROM accounts ORDER BY created_at'),
      db.query('SELECT * FROM sessions ORDER BY updated_at DESC'),
      db.query('SELECT * FROM activity ORDER BY created_at DESC LIMIT 50'),
      db.query('SELECT id, name, type, revoked, last_seen, created_at FROM devices ORDER BY created_at'),
      db.query(`SELECT COUNT(*) AS n FROM questions WHERE status = 'pending'`),
      db.query(`SELECT COUNT(*) AS n FROM permissions WHERE status = 'pending'`),
      db.query('SELECT * FROM notifications ORDER BY created_at DESC LIMIT 30'),
      agentStatus(),
    ]);
    return {
      accounts: accounts.rows.map(mapAccount),
      sessions: tracked.rows.map(mapSession),
      activity: activity.rows,
      devices: devices.rows,
      pendingQuestions: Number(pendingQ.rows[0]?.n || 0),
      pendingPermissions: Number(pendingP.rows[0]?.n || 0),
      notifications: notifications.rows.map(mapNotification),
      agent,
      contract: '1.0.0',
    };
  });

  function agentStatus() {
    const connected = relay.connectedDevices();
    return { connectedDeviceIds: connected, online: connected.length > 0 };
  }

  // ---------- Accounts (legacy + extended) ----------
  app.post('/api/accounts', async (req, reply) => {
    const name = cleanText(req.body?.name, 100);
    const platform = req.body?.platform;
    if (!name || !platforms.includes(platform)) return reply.code(400).send({ error: 'Invalid account' });
    const id = randomUUID();
    await db.query('INSERT INTO accounts (id,name,platform) VALUES ($1,$2,$3)', [id, name, platform]);
    await audit({ actorType: 'owner', action: 'account.created', targetType: 'account', targetId: id, accountId: id, detail: { name, platform } });
    return reply.code(201).send({ id });
  });

  app.delete('/api/accounts/:id', async (req, reply) => {
    if (!UUID_RE.test(req.params.id)) return reply.code(400).send({ error: 'Invalid account' });
    const result = await db.query('DELETE FROM accounts WHERE id=$1', [req.params.id]);
    if (!result.rowCount) return reply.code(404).send({ error: 'Account not found' });
    await audit({ actorType: 'owner', action: 'account.deleted', targetType: 'account', targetId: req.params.id });
    return { ok: true };
  });

  // ---------- Sessions (legacy manual tracking + agent-managed) ----------
  app.post('/api/sessions', async (req, reply) => {
    const { accountId, status } = req.body || {};
    const name = cleanText(req.body?.name, 150);
    const project = typeof req.body?.project === 'string' ? req.body.project.trim() : '';
    if (!name || project.length > 200 || !statuses.includes(status) || typeof accountId !== 'string' || !UUID_RE.test(accountId)) {
      return reply.code(400).send({ error: 'Invalid session' });
    }
    const id = randomUUID();
    const result = await db.query(
      'INSERT INTO sessions (id,account_id,name,project,status) SELECT $1,id,$3,$4,$5 FROM accounts WHERE id=$2 RETURNING id',
      [id, accountId, name, project, status],
    );
    if (!result.rowCount) return reply.code(404).send({ error: 'Account not found' });
    await audit({ actorType: 'owner', action: 'session.created', targetType: 'session', targetId: id, accountId, detail: { name } });
    return reply.code(201).send({ id });
  });

  app.patch('/api/sessions/:id', async (req, reply) => {
    const { accountId, status } = req.body || {};
    if (!UUID_RE.test(req.params.id) || typeof accountId !== 'string' || !UUID_RE.test(accountId) || !statuses.includes(status)) {
      return reply.code(400).send({ error: 'Invalid session' });
    }
    const nowIso = new Date().toISOString();
    const result = await db.query(
      'UPDATE sessions SET status=$1,updated_at=$2 WHERE id=$3 AND account_id=$4 RETURNING id',
      [status, nowIso, req.params.id, accountId],
    );
    if (!result.rowCount) return reply.code(404).send({ error: 'Session not found for account' });
    return { ok: true };
  });

  // Send a control command to the agent owning a session (pause/stop/continue…).
  app.post('/api/sessions/:sessionId/command', async (req, reply) => {
    const command = req.body?.command;
    const accountId = req.body?.accountId;
    const allowed = ['pause', 'resume', 'stop', 'continue', 'emergency_stop'];
    if (!allowed.includes(command) || !UUID_RE.test(accountId || '')) {
      return reply.code(400).send({ error: 'Invalid command' });
    }
    const routed = await relay.routeToAgent(accountId, req.params.sessionId, {
      v: '1.0.0', id: randomUUID(), type: 'relay.command', ts: new Date().toISOString(),
      accountId, sessionId: req.params.sessionId, payload: { command, accountId, sessionId: req.params.sessionId },
    });
    await audit({ actorType: 'owner', action: 'session.command', targetType: 'session', targetId: req.params.sessionId, accountId, detail: { command, routed } });
    if (!routed) return reply.code(409).send({ error: 'Agent offline — command queued nowhere; retry when agent is online' });
    return { ok: true, routed };
  });

  // ---------- Device pairing & management ----------
  app.post('/api/pairing', async (req, reply) => {
    const scope = ['mobile', 'desktop', 'browser', 'extension'].includes(req.body?.scope) ? req.body.scope : 'mobile';
    const label = cleanText(req.body?.label || '', 60) || null;
    const code = generatePairingCode();
    await db.query(
      'INSERT INTO pairing_codes (code, scope, label, expires_at) VALUES ($1,$2,$3,$4)',
      [code, scope, label, pairingExpiry()],
    );
    await audit({ actorType: 'owner', action: 'pairing.created', targetType: 'pairing', targetId: code, detail: { scope, label } });
    return reply.code(201).send({ code, scope, expiresAt: pairingExpiry(), pairUrl: `${ctx.origin}/?pair=${code}` });
  });

  app.get('/api/devices', async () => {
    const r = await db.query('SELECT id, name, type, revoked, last_seen, created_at, user_agent FROM devices ORDER BY created_at');
    return { devices: r.rows };
  });

  app.delete('/api/devices/:id', async (req, reply) => {
    if (!UUID_RE.test(req.params.id)) return reply.code(400).send({ error: 'Invalid device' });
    const r = await db.query('UPDATE devices SET revoked = TRUE, refresh_hash = NULL WHERE id = $1 AND revoked = FALSE RETURNING id', [req.params.id]);
    if (!r.rowCount) return reply.code(404).send({ error: 'Device not found or already revoked' });
    await db.query('DELETE FROM push_subscriptions WHERE device_id = $1', [req.params.id]);
    await audit({ actorType: 'owner', action: 'device.revoked', targetType: 'device', targetId: req.params.id });
    return { ok: true };
  });

  // ---------- Questions ----------
  app.get('/api/questions', async (req) => {
    const status = req.query?.status;
    let r;
    if (status && ['pending', 'answered', 'expired', 'cancelled'].includes(status)) {
      r = await db.query('SELECT * FROM questions WHERE status = $1 ORDER BY created_at DESC LIMIT 100', [status]);
    } else {
      r = await db.query('SELECT * FROM questions ORDER BY created_at DESC LIMIT 100');
    }
    return { questions: r.rows.map(mapQuestion) };
  });

  app.post('/api/questions/:id/cancel', async (req, reply) => {
    if (!UUID_RE.test(req.params.id)) return reply.code(400).send({ error: 'Invalid question' });
    const r = await db.query(`UPDATE questions SET status = 'cancelled' WHERE id = $1 AND status = 'pending' RETURNING id`, [req.params.id]);
    if (!r.rowCount) return reply.code(404).send({ error: 'No pending question with that id' });
    await audit({ actorType: 'owner', action: 'question.cancelled', targetType: 'question', targetId: req.params.id });
    return { ok: true };
  });

  // Owner can also answer (same path as phone — single decision layer).
  app.post('/api/questions/:id/answer', async (req, reply) => {
    const res = await decisions.answerQuestion({
      questionId: req.params.id,
      selectedOptions: Array.isArray(req.body?.selectedOptions) ? req.body.selectedOptions : [],
      freeText: typeof req.body?.freeText === 'string' ? req.body.freeText : '',
    }, null);
    if (!res.ok) return reply.code(res.code || 400).send({ error: res.error });
    return { ok: true, routed: res.routed };
  });

  // ---------- Permissions ----------
  app.get('/api/permissions', async (req) => {
    const status = req.query?.status;
    let r;
    if (status && ['pending', 'allowed', 'denied', 'expired', 'cancelled'].includes(status)) {
      r = await db.query('SELECT * FROM permissions WHERE status = $1 ORDER BY created_at DESC LIMIT 100', [status]);
    } else {
      r = await db.query('SELECT * FROM permissions ORDER BY created_at DESC LIMIT 100');
    }
    return { permissions: r.rows.map(mapPermission) };
  });

  app.post('/api/permissions/:id/decide', async (req, reply) => {
    const res = await decisions.decidePermission({ permissionId: req.params.id, decision: req.body?.decision }, null);
    if (!res.ok) return reply.code(res.code || 400).send({ error: res.error });
    return { ok: true, routed: res.routed, status: res.status };
  });

  // Permission rules: allow pre-approval ONLY for low risk. Never allow-all.
  app.get('/api/permission-rules', async (req) => {
    const accountId = req.query?.accountId;
    if (!accountId || !UUID_RE.test(accountId)) return { rules: [] };
    const r = await db.query('SELECT * FROM permission_rules WHERE account_id = $1 ORDER BY created_at', [accountId]);
    return { rules: r.rows.map(mapRule) };
  });

  app.post('/api/permission-rules', async (req, reply) => {
    const { accountId, toolPattern, risk, decision } = req.body || {};
    if (!UUID_RE.test(accountId || '')) return reply.code(400).send({ error: 'Invalid accountId' });
    const pattern = cleanText(toolPattern || '', 200);
    if (!pattern) return reply.code(400).send({ error: 'toolPattern required' });
    if (!['low', 'medium', 'high'].includes(risk) || !['allow', 'deny'].includes(decision)) {
      return reply.code(400).send({ error: 'Invalid risk/decision' });
    }
    if (decision === 'allow' && risk !== 'low') {
      return reply.code(400).send({ error: 'Pre-allowed rules are only permitted for LOW risk. Medium/High always ask. No universal allow-all.' });
    }
    const id = randomUUID();
    await db.query(
      'INSERT INTO permission_rules (id, account_id, tool_pattern, risk, decision) VALUES ($1,$2,$3,$4,$5)',
      [id, accountId, pattern, risk, decision],
    );
    await audit({ actorType: 'owner', action: 'rule.created', targetType: 'rule', targetId: id, accountId, detail: { pattern, risk, decision } });
    return reply.code(201).send({ id });
  });

  app.delete('/api/permission-rules/:id', async (req, reply) => {
    if (!UUID_RE.test(req.params.id)) return reply.code(400).send({ error: 'Invalid rule' });
    const r = await db.query('DELETE FROM permission_rules WHERE id = $1 RETURNING id', [req.params.id]);
    if (!r.rowCount) return reply.code(404).send({ error: 'Rule not found' });
    await audit({ actorType: 'owner', action: 'rule.deleted', targetType: 'rule', targetId: req.params.id });
    return { ok: true };
  });

  // ---------- Resume / Auto-Continue ----------
  app.get('/api/resume', async (req) => {
    const accountId = req.query?.accountId;
    const where = accountId && UUID_RE.test(accountId) ? 'WHERE account_id = $1' : '';
    const params = where ? [accountId] : [];
    const r = await db.query(`SELECT * FROM resume_attempts ${where} ORDER BY created_at DESC LIMIT 100`, params);
    return { attempts: r.rows.map(mapAttempt) };
  });

  app.post('/api/resume', async (req, reply) => {
    const { accountId, sessionId, idempotencyKey } = req.body || {};
    if (!UUID_RE.test(accountId || '') || typeof sessionId !== 'string' || !sessionId) {
      return reply.code(400).send({ error: 'Invalid accountId/sessionId' });
    }
    const key = typeof idempotencyKey === 'string' && idempotencyKey
      ? idempotencyKey.slice(0, 200)
      : `manual:${accountId}:${sessionId}:${Date.now()}`;
    const res = await decisions.requestResume({ accountId, sessionId, idempotencyKey: key, trigger: 'owner' });
    if (!res.ok) return reply.code(400).send({ error: res.error });
    return { ok: true, duplicate: res.duplicate, attempt: res.attempt, routed: res.routed };
  });

  // ---------- Usage monitor ----------
  app.get('/api/usage', async () => {
    const [accounts, events] = await Promise.all([
      db.query('SELECT id, name, usage_status, usage_checked_at, usage_detail, model, effort FROM accounts ORDER BY created_at'),
      db.query('SELECT * FROM usage_events ORDER BY created_at DESC LIMIT 100'),
    ]);
    return {
      accounts: accounts.rows.map((a) => ({
        accountId: a.id, name: a.name, usageStatus: a.usage_status,
        checkedAt: asDate(a.usage_checked_at), detail: asJson(a.usage_detail, {}),
        model: a.model, effort: a.effort,
      })),
      events: events.rows.map((e) => ({
        id: e.id, accountId: e.account_id, sessionId: e.session_id, kind: e.kind,
        detail: asJson(e.detail, {}), createdAt: asDate(e.created_at),
      })),
    };
  });

  // ---------- Model & Effort ----------
  app.put('/api/accounts/:id/model-effort', async (req, reply) => {
    const { model, effort, sessionId } = req.body || {};
    if (model === undefined && effort === undefined) return reply.code(400).send({ error: 'model or effort required' });
    if (model !== undefined && model !== null && !MODELS.includes(model)) return reply.code(400).send({ error: 'Unknown model' });
    if (effort !== undefined && effort !== null && !EFFORT_LEVELS.includes(effort)) return reply.code(400).send({ error: 'Unknown effort' });
    const res = await decisions.applyModelEffort({
      accountId: req.params.id,
      sessionId: typeof sessionId === 'string' && sessionId ? sessionId : null,
      model, effort,
    });
    if (!res.ok) return reply.code(res.code || 400).send({ error: res.error });
    return { ok: true, model: res.model, effort: res.effort, routed: res.routed };
  });

  // ---------- History & Analytics ----------
  app.get('/api/history', async (req) => {
    const limit = Math.min(Number(req.query?.limit) || 100, 500);
    const [auditRows, notifRows, qRows, pRows] = await Promise.all([
      db.query('SELECT * FROM audit_log ORDER BY created_at DESC LIMIT $1', [limit]),
      db.query('SELECT * FROM notifications ORDER BY created_at DESC LIMIT $1', [limit]),
      db.query(`SELECT * FROM questions WHERE status <> 'pending' ORDER BY created_at DESC LIMIT $1`, [limit]),
      db.query(`SELECT * FROM permissions WHERE status <> 'pending' ORDER BY created_at DESC LIMIT $1`, [limit]),
    ]);
    return {
      audit: auditRows.rows.map(mapAudit),
      notifications: notifRows.rows.map(mapNotification),
      questions: qRows.rows.map(mapQuestion),
      permissions: pRows.rows.map(mapPermission),
    };
  });

  app.get('/api/analytics', async () => {
    const [qByStatus, pByStatus, resumeByStatus, sessionsByStatus, recentAudit] = await Promise.all([
      db.query('SELECT status, COUNT(*) AS n FROM questions GROUP BY status'),
      db.query('SELECT status, COUNT(*) AS n FROM permissions GROUP BY status'),
      db.query('SELECT status, COUNT(*) AS n FROM resume_attempts GROUP BY status'),
      db.query('SELECT status, COUNT(*) AS n FROM sessions GROUP BY status'),
      db.query('SELECT action, COUNT(*) AS n FROM audit_log GROUP BY action ORDER BY n DESC LIMIT 20'),
    ]);
    const pack = (r) => Object.fromEntries(r.rows.map((x) => [x.status ?? x.action, Number(x.n)]));
    return {
      questions: pack(qByStatus), permissions: pack(pByStatus),
      resumes: pack(resumeByStatus), sessions: pack(sessionsByStatus),
      actions: pack(recentAudit),
    };
  });

  // ---------- Notifications ----------
  app.get('/api/notifications', async (req) => {
    const limit = Math.min(Number(req.query?.limit) || 50, 200);
    const r = await db.query('SELECT * FROM notifications ORDER BY created_at DESC LIMIT $1', [limit]);
    return { notifications: r.rows.map(mapNotification) };
  });

  app.post('/api/notifications/:id/read', async (req, reply) => {
    if (!UUID_RE.test(req.params.id)) return reply.code(400).send({ error: 'Invalid id' });
    const nowIso = new Date().toISOString();
    const r = await db.query('UPDATE notifications SET read_at = $2 WHERE id = $1 AND read_at IS NULL RETURNING id', [req.params.id, nowIso]);
    if (!r.rowCount) return reply.code(404).send({ error: 'Notification not found or already read' });
    return { ok: true };
  });

  // ---------- Agent manager ----------
  app.get('/api/agent/status', async () => {
    const devices = await db.query(`SELECT id, name, type, last_seen FROM devices WHERE type = 'desktop' AND revoked = FALSE ORDER BY last_seen DESC`);
    return { ...agentStatus(), desktopAgents: devices.rows };
  });

  app.post('/api/agent/emergency-stop', async (req, reply) => {
    // Stops RCC-managed Claude sessions on all connected agents.
    let routed = 0;
    for (const accountIdRow of (await db.query('SELECT id FROM accounts')).rows) {
      routed += await relay.routeToAgent(accountIdRow.id, '*', {
        v: '1.0.0', id: randomUUID(), type: 'relay.command', ts: new Date().toISOString(),
        accountId: accountIdRow.id, sessionId: null,
        payload: { command: 'emergency_stop' },
      });
    }
    await audit({ actorType: 'owner', action: 'agent.emergency_stop', detail: { routed } });
    return { ok: true, routed, note: routed ? 'Stop command delivered to connected agents.' : 'No agent connected.' };
  });

  // ---------- Integrations (Claude Code hooks / extension status) ----------
  // (GET /api/push/vapid-public-key lives in routes-device.js and is public.)
  app.get('/api/integrations', async () => ({
    claudeCode: {
      hooksInstalled: Boolean(process.env.RCC_HOOKS_INSTALLED === '1' || ctx.hooksInstalled?.()),
      eventsFile: '~/.rcc/claude-code-events.jsonl',
      note: 'Hook observer forwards events to the local agent; managed sessions use the Agent SDK.',
    },
    website: { extension: 'MV3 extension pairs as an extension device and reports visible status.' },
    desktop: { shell: 'Tauri 2 tray app with autostart and diagnostics.' },
  }));

  // ---------- Legacy activity ----------
  app.post('/api/activity', async (req, reply) => {
    const message = cleanText(req.body?.message, 500);
    if (!message) return reply.code(400).send({ error: 'message required' });
    const accountId = UUID_RE.test(req.body?.accountId || '') ? req.body.accountId : null;
    const id = randomUUID();
    await db.query('INSERT INTO activity (id, account_id, message) VALUES ($1,$2,$3)', [id, accountId, message]);
    return reply.code(201).send({ id });
  });
}

// ---------- row mappers (normalize pg Date/jsonb vs sqlite text) ----------
function mapAccount(a) {
  return {
    id: a.id, name: a.name, platform: a.platform, createdAt: asDate(a.created_at),
    model: a.model ?? null, effort: a.effort ?? null,
    usageStatus: a.usage_status ?? 'unknown', usageCheckedAt: asDate(a.usage_checked_at),
    usageDetail: asJson(a.usage_detail, {}),
  };
}
function mapSession(s) {
  return {
    id: s.id, accountId: s.account_id, name: s.name, project: s.project,
    status: s.status, updatedAt: asDate(s.updated_at),
    model: s.model ?? null, effort: s.effort ?? null, title: s.title ?? null,
    waitingReason: s.waiting_reason ?? null, lastEventAt: asDate(s.last_event_at),
    externalKey: s.external_key ?? null, deviceId: s.device_id ?? null,
  };
}
function mapQuestion(q) {
  return {
    id: q.id, accountId: q.account_id, sessionId: q.session_id, question: q.question,
    options: asJson(q.options, []), multiSelect: Boolean(q.multi_select),
    status: q.status, answer: asJson(q.answer, null), origin: q.origin,
    createdAt: asDate(q.created_at), answeredAt: asDate(q.answered_at), expiresAt: asDate(q.expires_at),
  };
}
function mapPermission(p) {
  return {
    id: p.id, accountId: p.account_id, sessionId: p.session_id, toolName: p.tool_name,
    toolInput: asJson(p.tool_input, {}), risk: p.risk, status: p.status,
    decision: p.decision ?? null, origin: p.origin,
    createdAt: asDate(p.created_at), decidedAt: asDate(p.decided_at), expiresAt: asDate(p.expires_at),
  };
}
function mapRule(r) {
  return { id: r.id, accountId: r.account_id, toolPattern: r.tool_pattern, risk: r.risk, decision: r.decision, createdAt: asDate(r.created_at) };
}
function mapAttempt(a) {
  return {
    id: a.id, accountId: a.account_id, sessionId: a.session_id, idempotencyKey: a.idempotency_key,
    status: a.status, detail: asJson(a.detail, {}), createdAt: asDate(a.created_at), updatedAt: asDate(a.updated_at),
  };
}
function mapNotification(n) {
  return {
    id: n.id, accountId: n.account_id, sessionId: n.session_id, type: n.type,
    title: n.title, body: n.body, payload: asJson(n.payload, {}),
    readAt: asDate(n.read_at), createdAt: asDate(n.created_at),
  };
}
function mapAudit(a) {
  return {
    id: a.id, actorType: a.actor_type, actorId: a.actor_id, action: a.action,
    targetType: a.target_type, targetId: a.target_id, accountId: a.account_id,
    detail: asJson(a.detail, {}), createdAt: asDate(a.created_at),
  };
}
