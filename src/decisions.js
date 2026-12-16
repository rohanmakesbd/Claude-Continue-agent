// Shared decision layer: the SINGLE implementation of question answering,
// permission decisions and resume requests. Both the WebSocket relay and
// the HTTP device API call into this module so behavior can never diverge.

import { randomUUID } from 'node:crypto';
import { MSG, envelope, MODELS, EFFORT_LEVELS } from '../shared/contract.js';
import { asJson } from './db.js';

export function createDecisions({ db, audit, relay }) {
  /** Answer a pending question and route it back to the owning agent session. */
  async function answerQuestion(payload, actorDeviceId) {
    const { questionId, selectedOptions = [], freeText = '' } = payload || {};
    if (!questionId) return { ok: false, error: 'questionId required' };
    const q = await db.query('SELECT * FROM questions WHERE id = $1', [questionId]);
    const question = q.rows[0];
    if (!question) return { ok: false, error: 'Question not found', code: 404 };
    if (question.status !== 'pending') return { ok: false, error: `Question already ${question.status}`, code: 409 };
    const nowIso = new Date().toISOString();
    const upd = await db.query(
      `UPDATE questions SET status = 'answered', answer = $2, answered_by = $3, answered_at = $4
       WHERE id = $1 AND status = 'pending' RETURNING id`,
      [questionId, JSON.stringify({ selectedOptions, freeText }), actorDeviceId || null, nowIso],
    );
    if (!upd.rowCount) return { ok: false, error: 'Question already answered', code: 409 };
    await audit?.({
      actorType: actorDeviceId ? 'device' : 'owner', actorId: actorDeviceId,
      action: 'question.answered', targetType: 'question', targetId: questionId,
      accountId: question.account_id, detail: { selectedOptions, freeText: freeText?.slice?.(0, 200) },
    });
    const routed = await relay.routeToAgent(question.account_id, question.session_id, envelope(MSG.RELAY_QUESTION, {
      questionId, accountId: question.account_id, sessionId: question.session_id,
      selectedOptions, freeText,
    }));
    relay.broadcastToMobiles(MSG.RELAY_QUESTION_UPDATE, { questionId, status: 'answered' }, question.account_id);
    return { ok: true, routed, questionId };
  }

  /** Approve/deny a pending permission and route it to the owning agent. */
  async function decidePermission(payload, actorDeviceId) {
    const { permissionId, decision } = payload || {};
    if (!permissionId || !['allow', 'deny', 'allow_once', 'allow_session'].includes(decision)) {
      return { ok: false, error: 'permissionId and valid decision required' };
    }
    const r = await db.query('SELECT * FROM permissions WHERE id = $1', [permissionId]);
    const perm = r.rows[0];
    if (!perm) return { ok: false, error: 'Permission not found', code: 404 };
    if (perm.status !== 'pending') return { ok: false, error: `Permission already ${perm.status}`, code: 409 };
    const nowIso = new Date().toISOString();
    const upd = await db.query(
      `UPDATE permissions SET status = $2, decision = $3, decided_by = $4, decided_at = $5
       WHERE id = $1 AND status = 'pending' RETURNING id`,
      [permissionId, decision === 'deny' ? 'denied' : 'allowed', decision, actorDeviceId || null, nowIso],
    );
    if (!upd.rowCount) return { ok: false, error: 'Permission already decided', code: 409 };
    await audit?.({
      actorType: actorDeviceId ? 'device' : 'owner', actorId: actorDeviceId,
      action: 'permission.decided', targetType: 'permission', targetId: permissionId,
      accountId: perm.account_id, detail: { decision, toolName: perm.tool_name, risk: perm.risk },
    });
    const routed = await relay.routeToAgent(perm.account_id, perm.session_id, envelope(MSG.RELAY_PERMISSION, {
      permissionId, accountId: perm.account_id, sessionId: perm.session_id,
      toolName: perm.tool_name, decision,
    }));
    const status = decision === 'deny' ? 'denied' : 'allowed';
    relay.broadcastToMobiles(MSG.RELAY_PERMISSION_UPDATE, { permissionId, status, decision }, perm.account_id);
    return { ok: true, routed, permissionId, status };
  }

  /**
   * Request a session resume with an idempotency key.
   * Duplicate requests return the existing attempt — a second Continue can
   * never be queued for the same limit event (Master Plan §14).
   */
  async function requestResume({ accountId, sessionId, idempotencyKey, trigger = 'manual' }) {
    if (!accountId || !sessionId || !idempotencyKey) {
      return { ok: false, error: 'accountId, sessionId and idempotencyKey required' };
    }
    const existing = await db.query('SELECT * FROM resume_attempts WHERE idempotency_key = $1', [idempotencyKey]);
    if (existing.rowCount) {
      const row = existing.rows[0];
      // Idempotent success: already done or in flight.
      if (['queued', 'verified', 'resuming', 'resumed'].includes(row.status)) {
        return { ok: true, duplicate: true, attempt: normalizeAttempt(row) };
      }
      // Previous attempt failed: allow a retry under the SAME key.
    }
    const nowIso = new Date().toISOString();
    const id = randomUUID();
    if (existing.rowCount) {
      await db.query(
        `UPDATE resume_attempts SET status = 'queued', detail = $2, updated_at = $3, created_at = $3 WHERE idempotency_key = $1`,
        [idempotencyKey, JSON.stringify({ trigger, retry: true }), nowIso],
      );
    } else {
      await db.query(
        `INSERT INTO resume_attempts (id, account_id, session_id, idempotency_key, status, detail, created_at, updated_at)
         VALUES ($1,$2,$3,$4,'queued',$5,$6,$6)`,
        [id, accountId, sessionId, idempotencyKey, JSON.stringify({ trigger }), nowIso],
      );
    }
    const routed = await relay.routeToAgent(accountId, sessionId, envelope(MSG.RELAY_RESUME, {
      accountId, sessionId, idempotencyKey, trigger,
    }));
    await audit?.({
      actorType: trigger === 'auto' ? 'system' : 'owner', action: 'resume.requested',
      targetType: 'resume', targetId: idempotencyKey, accountId,
      detail: { sessionId, trigger, routed },
    });
    const after = await db.query('SELECT * FROM resume_attempts WHERE idempotency_key = $1', [idempotencyKey]);
    return { ok: true, duplicate: false, routed, attempt: normalizeAttempt(after.rows[0]) };
  }

  /** Queue or update a model/effort change and command the agent to apply it. */
  async function applyModelEffort({ accountId, sessionId = null, model = undefined, effort = undefined, actorDeviceId = null }) {
    if (!accountId) return { ok: false, error: 'accountId required' };
    const acc = await db.query('SELECT * FROM accounts WHERE id = $1', [accountId]);
    if (!acc.rowCount) return { ok: false, error: 'Account not found', code: 404 };
    const account = acc.rows[0];
    if (model !== undefined && model !== null && model !== 'default' && !isKnownModel(model)) {
      return { ok: false, error: 'Unknown model' };
    }
    if (effort !== undefined && effort !== null && !EFFORT_LEVELS.includes(effort)) {
      return { ok: false, error: 'Unknown effort level' };
    }
    const newModel = model !== undefined && model !== null ? model : account.model;
    const newEffort = effort !== undefined && effort !== null ? effort : account.effort;
    await db.query('UPDATE accounts SET model = $1, effort = $2 WHERE id = $3', [newModel, newEffort, accountId]);
    await db.query(
      `INSERT INTO model_changes (id, account_id, session_id, model_from, model_to, effort_from, effort_to, applied, detail)
       VALUES ($1,$2,$3,$4,$5,$6,$7,0,$8)`,
      [randomUUID(), accountId, sessionId, account.model, newModel, account.effort, newEffort,
       JSON.stringify({ actorDeviceId })],
    );
    let routed = 0;
    if (sessionId) {
      routed = await relay.routeToAgent(accountId, sessionId, envelope(MSG.RELAY_COMMAND, {
        command: 'apply_model_effort', accountId, sessionId, model: newModel, effort: newEffort,
      }));
    }
    await audit?.({
      actorType: actorDeviceId ? 'device' : 'owner', actorId: actorDeviceId,
      action: 'model_effort.changed', targetType: 'account', targetId: accountId,
      detail: { model: newModel, effort: newEffort, sessionId, routed },
    });
    return { ok: true, model: newModel, effort: newEffort, routed };
  }

  return { answerQuestion, decidePermission, requestResume, applyModelEffort };
}

function isKnownModel(model) {
  return MODELS.includes(model);
}

function normalizeAttempt(row) {
  if (!row) return null;
  return {
    id: row.id,
    accountId: row.account_id,
    sessionId: row.session_id,
    idempotencyKey: row.idempotency_key,
    status: row.status,
    detail: asJson(row.detail, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
