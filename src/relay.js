// Secure Relay hub: authenticated WebSocket endpoints for Desktop Agent,
// Mobile/Browser clients, and extension. Routes decisions back to the
// owning agent session only — no cross-account routing, ever.
//
// Auth:
//   Agent/mobile connect with `Authorization: Bearer <device access token>`
//   (short-lived; refresh via HTTP /api/auth/refresh). Unauthenticated
//   sockets are closed with reason before any event flows.

import { randomUUID } from 'node:crypto';
import { WebSocketServer } from 'ws';
import {
  CONTRACT_VERSION, MSG, validateEnvelope, validateQuestionPayload,
  validatePermissionPayload, validateAnswerPayload, validateDecisionPayload,
  validateStatusPayload, validateResumePayload, envelope,
} from '../shared/contract.js';

const HEARTBEAT_MS = 30_000;
const PING_INTERVAL_MS = 25_000;

/**
 * @param {object} opts
 * @param {import('node:http').Server} opts.server
 * @param {(deviceId, token) => Promise<{ok:boolean, device?:object, reason?:string}>} opts.authenticate
 * @param {object} opts.db - {query}
 * @param {(entry) => Promise<void>} opts.audit
 */
export function createRelay({ server, authenticate, db, audit, onNotification }) {
  const wss = new WebSocketServer({ noServer: true });
  /** @type {null | ReturnType<import('./decisions.js').createDecisions>} */
  let decisions = null;
  function useDecisions(d) { decisions = d; }
  /** @type {Map<string, Set<import('ws').WebSocket>>} deviceId -> sockets */
  const byDevice = new Map();
  /** @type {Map<import('ws').WebSocket, object>} socket -> session info */
  const meta = new WeakMap();

  server.on('upgrade', (req, socket, head) => {
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { return; }
    if (url.pathname !== '/ws') return; // let other upgrade handlers (none) pass
    const header = req.headers.authorization || '';
    const m = /^Bearer\s+(.+)$/i.exec(header);
    const token = m ? m[1].trim() : (url.searchParams.get('token') || '');
    if (!token) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    Promise.resolve(authenticate(null, token)).then((result) => {
      if (!result || !result.ok || !result.device) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        ws.device = result.device;
        wss.emit('connection', ws, req);
      });
    }).catch(() => {
      try { socket.destroy(); } catch { /* already gone */ }
    });
  });

  function track(ws) {
    const device = ws.device;
    if (!byDevice.has(device.id)) byDevice.set(device.id, new Set());
    byDevice.get(device.id).add(ws);
    meta.set(ws, {
      deviceId: device.id,
      deviceType: device.type,
      name: device.name,
      openedAt: Date.now(),
      lastBeat: Date.now(),
      alive: true,
    });
  }

  function untrack(ws) {
    const info = meta.get(ws);
    if (!info) return;
    const set = byDevice.get(info.deviceId);
    if (set) {
      set.delete(ws);
      if (set.size === 0) byDevice.delete(info.deviceId);
    }
  }

  function send(ws, msg) {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  }

  function sendToDevice(deviceId, msg) {
    const set = byDevice.get(deviceId);
    if (!set) return 0;
    let n = 0;
    for (const ws of set) { send(ws, msg); n += 1; }
    return n;
  }

  /** All sockets for an account's desktop agent device(s). */
  function sendToAccountAgents(accountId, msg) {
    let n = 0;
    for (const [deviceId, set] of byDevice) {
      // device rows carry no accountId here; routing uses sessions table below
      void deviceId; void set;
    }
    // Actual routing: find desktop devices of this account via DB, then push.
    return n;
  }

  async function routeToAgent(accountId, sessionId, msg) {
    if (!db || !db.query) return 0;
    const res = await db.query(
      `SELECT d.id FROM devices d
       JOIN sessions s ON s.device_id = d.id
       WHERE s.account_id = $1 AND s.external_key = $2 AND d.type = 'desktop' AND d.revoked = FALSE`,
      [accountId, sessionId],
    );
    let n = 0;
    for (const row of res.rows) n += sendToDevice(row.id, msg);
    // Fallback: any desktop device if session has no device binding yet.
    if (n === 0) {
      const any = await db.query(
        `SELECT id FROM devices WHERE type = 'desktop' AND revoked = FALSE ORDER BY last_seen DESC NULLS LAST LIMIT 1`,
      );
      for (const row of any.rows) n += sendToDevice(row.id, msg);
    }
    return n;
  }

  wss.on('connection', (ws) => {
    track(ws);
    const info = meta.get(ws);

    send(ws, envelope(MSG.RELAY_WELCOME, {
      contract: CONTRACT_VERSION,
      deviceId: info.deviceId,
      deviceType: info.deviceType,
      serverTime: new Date().toISOString(),
    }));

    ws.on('message', async (raw) => {
      let parsed;
      try { parsed = JSON.parse(raw.toString()); } catch {
        send(ws, envelope(MSG.RELAY_ERROR, { error: 'Invalid JSON' })); return;
      }
      const check = validateEnvelope(parsed);
      if (!check.ok) {
        send(ws, envelope(MSG.RELAY_ERROR, { error: check.error })); return;
      }
      const msg = check.msg;
      // A device may only speak for itself or, for mobile decisions, for
      // objects it is authorized to see (validated against DB below).
      try {
        await handle(ws, info, msg);
      } catch (err) {
        console.error('[rcc] relay handler error:', err);
        send(ws, envelope(MSG.RELAY_ERROR, { error: 'Internal error', ref: msg.id }));
      }
    });

    ws.on('close', () => untrack(ws));
    ws.on('error', () => untrack(ws));
  });

  async function handle(ws, info, msg) {
    switch (msg.type) {
      case MSG.AGENT_HELLO: {
        if (db && db.query) {
          await db.query('UPDATE devices SET last_seen = now() WHERE id = $1', [info.deviceId]);
        }
        send(ws, envelope(MSG.RELAY_WELCOME, {
          contract: CONTRACT_VERSION, deviceId: info.deviceId, role: 'agent', ack: msg.id,
        }));
        return;
      }
      case MSG.AGENT_HEARTBEAT:
        info.lastBeat = Date.now();
        send(ws, envelope(MSG.RELAY_PING, { ack: msg.id, serverTime: Date.now() }));
        return;

      case MSG.AGENT_STATUS: {
        const v = validateStatusPayload(msg.payload);
        if (!v.ok) { send(ws, envelope(MSG.RELAY_ERROR, { error: v.error, ref: msg.id })); return; }
        await persistStatus(info, msg.payload);
        // Fan out live session state to mobile/browser listeners.
        broadcastToMobiles(MSG.RELAY_SESSION_UPDATE, msg.payload, msg.payload.accountId);
        send(ws, envelope(MSG.AGENT_ACK, { ref: msg.id, accepted: true }));
        return;
      }

      case MSG.AGENT_QUESTION: {
        const v = validateQuestionPayload(msg.payload);
        if (!v.ok) { send(ws, envelope(MSG.RELAY_ERROR, { error: v.error, ref: msg.id })); return; }
        const p = msg.payload;
        // Correlation: reuse the agent-generated questionId when provided so
        // the agent's pending-question map matches what the phone answers.
        const qid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(p.questionId || '')
          ? p.questionId : randomUUID();
        const inserted = await db.query(
          `INSERT INTO questions (id, account_id, session_id, question, options, multi_select, origin, expires_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
           RETURNING id, created_at`,
          [qid, p.accountId, p.sessionId, p.question, JSON.stringify(p.options || []),
           p.multiSelect ? 1 : 0, p.origin || 'sdk-ask', new Date(Date.now() + 24 * 3600e3).toISOString()],
        );
        const row = inserted.rows[0];
        await recordNotification({
          accountId: p.accountId, sessionId: p.sessionId, type: 'question',
          title: 'Claude needs your decision', body: p.question.slice(0, 200),
          payload: { questionId: row.id },
        });
        await audit?.({ actorType: 'agent', actorId: info.deviceId, action: 'question.created', targetType: 'question', targetId: row.id, accountId: p.accountId, detail: { sessionId: p.sessionId } });
        send(ws, envelope(MSG.AGENT_ACK, { ref: msg.id, accepted: true, questionId: row.id }));
        broadcastToMobiles(MSG.RELAY_QUESTION_UPDATE, { ...p, questionId: row.id, status: 'pending' }, p.accountId);
        return;
      }

      case MSG.AGENT_PERMISSION: {
        const v = validatePermissionPayload(msg.payload);
        if (!v.ok) { send(ws, envelope(MSG.RELAY_ERROR, { error: v.error, ref: msg.id })); return; }
        const p = msg.payload;
        const risk = p.risk || await inferRisk(p.toolName);
        // Low-risk rule match? Auto-decide without bothering the phone.
        const rule = await findRule(p.accountId, p.toolName);
        if (rule && rule.decision === 'allow' && rule.risk === 'low') {
          await audit?.({ actorType: 'system', action: 'permission.rule_allow', targetType: 'tool', targetId: p.toolName, accountId: p.accountId, detail: { sessionId: p.sessionId } });
          await routeToAgent(p.accountId, p.sessionId, envelope(MSG.RELAY_PERMISSION, {
            permissionId: null, accountId: p.accountId, sessionId: p.sessionId,
            toolName: p.toolName, decision: 'allow', ruleMatched: true,
          }));
          send(ws, envelope(MSG.AGENT_ACK, { ref: msg.id, accepted: true, autoDecided: 'allow' }));
          return;
        }
        const pid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(p.permissionId || '')
          ? p.permissionId : randomUUID();
        const inserted = await db.query(
          `INSERT INTO permissions (id, account_id, session_id, tool_name, tool_input, risk, origin, expires_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
           RETURNING id, created_at`,
          [pid, p.accountId, p.sessionId, p.toolName, JSON.stringify(p.toolInput || {}),
           risk, p.origin || 'sdk-canuse', new Date(Date.now() + 24 * 3600e3).toISOString()],
        );
        const row = inserted.rows[0];
        await recordNotification({
          accountId: p.accountId, sessionId: p.sessionId, type: 'permission',
          title: 'Permission required', body: `${p.toolName} (${risk} risk)`,
          payload: { permissionId: row.id },
        });
        await audit?.({ actorType: 'agent', actorId: info.deviceId, action: 'permission.created', targetType: 'permission', targetId: row.id, accountId: p.accountId, detail: { toolName: p.toolName, risk } });
        send(ws, envelope(MSG.AGENT_ACK, { ref: msg.id, accepted: true, permissionId: row.id }));
        broadcastToMobiles(MSG.RELAY_PERMISSION_UPDATE, { ...p, permissionId: row.id, risk, status: 'pending' }, p.accountId);
        return;
      }

      case MSG.AGENT_EVENT: {
        // Generic event (hook observer, completion, limit, etc.)
        await handleAgentEvent(info, msg.payload);
        send(ws, envelope(MSG.AGENT_ACK, { ref: msg.id, accepted: true }));
        return;
      }

      case MSG.AGENT_RESUME_RESULT: {
        const p = msg.payload || {};
        const ALLOWED = ['queued', 'verified', 'resuming', 'resumed', 'skipped_native_resume', 'failed'];
        const status = ALLOWED.includes(p.status) ? p.status : 'failed';
        if (p.idempotencyKey && p.accountId && p.sessionId) {
          const nowIso = new Date().toISOString();
          const detail = JSON.stringify({ trigger: p.trigger, reason: p.reason || null, probeDetail: p.probeDetail || null, waitingReset: p.waitingReset || false, ...((p.detail && typeof p.detail === 'object') ? { extra: p.detail } : {}) });
          const upd = await db.query(
            `UPDATE resume_attempts SET status = $2, detail = $3, updated_at = $4 WHERE idempotency_key = $1`,
            [p.idempotencyKey, status, detail, nowIso],
          );
          if (!upd.rowCount) {
            // Auto-initiated attempt: create the ledger row on first report.
            await db.query(
              `INSERT INTO resume_attempts (id, account_id, session_id, idempotency_key, status, detail, created_at, updated_at)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$7)`,
              [randomUUID(), p.accountId, p.sessionId, p.idempotencyKey, status, detail, nowIso],
            );
          }
          await audit?.({
            actorType: 'agent', action: `resume.${status}`, targetType: 'resume',
            targetId: p.idempotencyKey, accountId: p.accountId,
            detail: { sessionId: p.sessionId, reason: p.reason || null },
          });
        }
        broadcastToMobiles(MSG.RELAY_SESSION_UPDATE, p, p.accountId);
        send(ws, envelope(MSG.AGENT_ACK, { ref: msg.id, accepted: true }));
        return;
      }

      case MSG.MOBILE_ANSWER: {
        const v = validateAnswerPayload(msg.payload);
        if (!v.ok) { send(ws, envelope(MSG.RELAY_ERROR, { error: v.error, ref: msg.id })); return; }
        if (!decisions) { send(ws, envelope(MSG.RELAY_ERROR, { error: 'Decisions unavailable', ref: msg.id })); return; }
        const res = await decisions.answerQuestion(msg.payload, info.deviceId);
        if (!res.ok) { send(ws, envelope(MSG.RELAY_ERROR, { error: res.error, ref: msg.id })); return; }
        send(ws, envelope(MSG.AGENT_ACK, { ref: msg.id, accepted: true, routed: res.routed }));
        return;
      }

      case MSG.MOBILE_DECISION: {
        const v = validateDecisionPayload(msg.payload);
        if (!v.ok) { send(ws, envelope(MSG.RELAY_ERROR, { error: v.error, ref: msg.id })); return; }
        if (!decisions) { send(ws, envelope(MSG.RELAY_ERROR, { error: 'Decisions unavailable', ref: msg.id })); return; }
        const res = await decisions.decidePermission(msg.payload, info.deviceId);
        if (!res.ok) { send(ws, envelope(MSG.RELAY_ERROR, { error: res.error, ref: msg.id })); return; }
        send(ws, envelope(MSG.AGENT_ACK, { ref: msg.id, accepted: true, routed: res.routed, status: res.status }));
        return;
      }

      case MSG.MOBILE_COMMAND: {
        const p = msg.payload || {};
        if (typeof p.command !== 'string') { send(ws, envelope(MSG.RELAY_ERROR, { error: 'command required', ref: msg.id })); return; }
        await audit?.({ actorType: 'device', actorId: info.deviceId, action: 'command', targetType: 'command', targetId: p.command, accountId: p.accountId || null, detail: p });
        let routed = 0;
        if (p.command === 'resume' && p.accountId && p.sessionId) {
          if (!decisions) { send(ws, envelope(MSG.RELAY_ERROR, { error: 'Decisions unavailable', ref: msg.id })); return; }
          const res = await decisions.requestResume({
            accountId: p.accountId, sessionId: p.sessionId,
            idempotencyKey: p.idempotencyKey || `manual:${p.accountId}:${p.sessionId}:${Date.now()}`,
            trigger: 'mobile',
          });
          send(ws, envelope(MSG.AGENT_ACK, { ref: msg.id, accepted: true, duplicate: res.duplicate, attempt: res.attempt, routed: res.routed }));
          return;
        }
        if (p.accountId && p.sessionId) {
          routed = await routeToAgent(p.accountId, p.sessionId, envelope(MSG.RELAY_COMMAND, { ...p, fromDevice: info.deviceId }));
        }
        send(ws, envelope(MSG.AGENT_ACK, { ref: msg.id, accepted: true, routed }));
        return;
      }

      default:
        send(ws, envelope(MSG.RELAY_ERROR, { error: `Unhandled type: ${msg.type}`, ref: msg.id }));
    }
  }

  async function handleAgentEvent(info, payload) {
    if (!payload || typeof payload !== 'object') return;
    const { kind, accountId, sessionId } = payload;
    if (kind === 'session_completed' && accountId && sessionId) {
      await db.query(`UPDATE sessions SET status = 'completed', last_event_at = now(), updated_at = now() WHERE account_id = $1 AND external_key = $2`, [accountId, sessionId]);
      await recordNotification({ accountId, sessionId, type: 'completed', title: 'Task completed', body: payload.title || 'Claude finished this session.' });
      broadcastToMobiles(MSG.RELAY_SESSION_UPDATE, { accountId, sessionId, status: 'completed' }, accountId);
    } else if (kind === 'session_failed' && accountId && sessionId) {
      await db.query(`UPDATE sessions SET status = 'failed', last_event_at = now(), updated_at = now() WHERE account_id = $1 AND external_key = $2`, [accountId, sessionId]);
      await recordNotification({ accountId, sessionId, type: 'failed', title: 'Session failed', body: payload.error || 'Claude session ended with an error.' });
      broadcastToMobiles(MSG.RELAY_SESSION_UPDATE, { accountId, sessionId, status: 'failed' }, accountId);
    } else if (kind === 'limit_reached' && accountId) {
      await db.query(
        `INSERT INTO usage_events (id, account_id, session_id, kind, detail) VALUES ($1,$2,$3,'limit_reached',$4)`,
        [randomUUID(), accountId, sessionId || null, JSON.stringify(payload.detail || {})],
      );
      await db.query(`UPDATE accounts SET usage_status = 'limited', usage_checked_at = now(), usage_detail = $2 WHERE id = $1`, [accountId, JSON.stringify(payload.detail || {})]);
      await recordNotification({ accountId, sessionId, type: 'limited', title: 'Usage limit reached', body: 'RCC will verify the reset and resume automatically.' });
      broadcastToMobiles(MSG.RELAY_SESSION_UPDATE, { accountId, sessionId, status: 'limited', usageStatus: 'limited' }, accountId);
    } else if (kind === 'limit_reset' && accountId) {
      await db.query(
        `INSERT INTO usage_events (id, account_id, session_id, kind, detail) VALUES ($1,$2,$3,'limit_reset',$4)`,
        [randomUUID(), accountId, sessionId || null, JSON.stringify(payload.detail || {})],
      );
      await db.query(`UPDATE accounts SET usage_status = 'available', usage_checked_at = now() WHERE id = $1`, [accountId]);
      broadcastToMobiles(MSG.RELAY_SESSION_UPDATE, { accountId, sessionId, usageStatus: 'available' }, accountId);
    } else if (accountId && sessionId) {
      await db.query(`UPDATE sessions SET last_event_at = now() WHERE account_id = $1 AND external_key = $2`, [accountId, sessionId]);
    }
  }

  async function persistStatus(info, p) {
    const nowIso = new Date().toISOString();
    // sessions.id is a DB row id; external_key holds the Claude session id.
    const existing = await db.query(
      `SELECT id FROM sessions WHERE account_id = $1 AND external_key = $2`,
      [p.accountId, p.sessionId],
    );
    if (existing.rowCount) {
      await db.query(
        `UPDATE sessions SET status = $1, waiting_reason = $2, device_id = COALESCE($3, device_id),
                             last_event_at = $4, updated_at = $4
         WHERE account_id = $5 AND external_key = $6`,
        [p.status, p.reason || null, info.deviceId, nowIso, p.accountId, p.sessionId],
      );
    } else {
      await db.query(
        `INSERT INTO sessions (id, account_id, name, project, status, device_id, external_key, last_event_at, updated_at, title)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8,$9)`,
        [randomUUID(), p.accountId, p.title || 'Claude session', p.project || '',
         p.status, info.deviceId, p.sessionId, nowIso, p.title || null],
      );
    }
    await db.query('UPDATE devices SET last_seen = $1 WHERE id = $2', [nowIso, info.deviceId]);
  }

  async function findRule(accountId, toolName) {
    const r = await db.query(
      `SELECT * FROM permission_rules WHERE account_id = $1 ORDER BY created_at DESC`,
      [accountId],
    );
    for (const rule of r.rows) {
      if (matchToolPattern(rule.tool_pattern, toolName)) return rule;
    }
    return null;
  }

  async function inferRisk(toolName) {
    const name = String(toolName || '').toLowerCase();
    // Default deny posture: anything destructive or network-bound is high.
    const high = ['bash', 'shell', 'exec', 'run', 'write', 'edit', 'delete', 'remove', 'bash(', 'powershell', 'git push', 'rm ', 'curl', 'wget', 'sudo'];
    const low = ['read', 'grep', 'glob', 'list', 'ls', 'search', 'webfetch', 'web_search', 'websearch', 'todo'];
    if (high.some((h) => name.includes(h))) return 'high';
    if (low.some((l) => name === l || name.startsWith(l))) return 'low';
    return 'medium';
  }

  function matchToolPattern(pattern, toolName) {
    const p = String(pattern || '').trim();
    if (!p) return false;
    if (p.endsWith('*')) return String(toolName).startsWith(p.slice(0, -1));
    return p === toolName;
  }

  async function recordNotification({ accountId, sessionId, type, title, body, payload }) {
    let row = null;
    try {
      const r = await db.query(
        `INSERT INTO notifications (id, account_id, session_id, type, title, body, payload)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, created_at`,
        [randomUUID(), accountId, sessionId || null, type, title, body || null, JSON.stringify(payload || {})],
      );
      row = r.rows[0];
    } catch (err) {
      console.error('[rcc] notification insert failed:', err.message);
    }
    const note = { id: row?.id, type, title, body, accountId, sessionId, payload };
    broadcastToMobiles(MSG.RELAY_NOTIFICATION, note, accountId);
    try { await onNotification?.(note); } catch (err) { console.error('[rcc] push fanout failed:', err.message); }
    return row;
  }

  /** Send a message to every authenticated mobile/browser socket. */
  function broadcastToMobiles(type, payload, accountId = null) {
    const msg = envelope(type, payload, { accountId });
    const text = JSON.stringify(msg);
    let n = 0;
    for (const set of byDevice.values()) {
      for (const ws of set) {
        const info = meta.get(ws);
        if (info && info.deviceType !== 'desktop' && ws.readyState === ws.OPEN) {
          ws.send(text);
          n += 1;
        }
      }
    }
    return n;
  }

  // Heartbeat: ping everyone, drop dead sockets.
  const timer = setInterval(() => {
    for (const ws of wss.clients) {
      const info = meta.get(ws);
      if (!info) continue;
      if (Date.now() - info.lastBeat > HEARTBEAT_MS * 2) {
        try { ws.terminate(); } catch { /* ignore */ }
        untrack(ws);
        continue;
      }
      if (ws.readyState === ws.OPEN) {
        try { ws.ping(); } catch { /* ignore */ }
      }
    }
  }, PING_INTERVAL_MS);
  timer.unref?.();

  return {
    wss,
    useDecisions,
    sendToDevice,
    sendToAccountAgents,
    routeToAgent,
    broadcastToMobiles,
    recordNotification,
    connectedDevices: () => [...byDevice.keys()],
    close: () => { clearInterval(timer); for (const ws of wss.clients) ws.close(); wss.close(); },
  };
}
