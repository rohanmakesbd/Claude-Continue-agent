// RCC Managed Session Manager (Master Plan §4B, roadmap step 3–4).
// Owns the lifecycle of RCC-started Claude sessions: start, stream, resume,
// answer questions, decide permissions, apply model/effort, detect limits.
//
// Adapters implement one interface:
//   start({prompt, model, effort, cwd, env})      -> { sessionId }
//   resume({sessionId, prompt, model, effort})    -> void
//   sendAnswer({ sessionId, questionId, answers}) -> void
//   decide({ sessionId, permissionId, decision }) -> void
//   applyModelEffort({ sessionId, model, effort })-> { applied, reason? }
//   probeAvailability()                           -> { available, detail }
//   detectNativeResume(sessionId)                 -> boolean
//   isActive(sessionId)                           -> boolean
//   stop(sessionId, reason)                       -> void
//
// The manager itself is transport-agnostic: bridges (askQuestion,
// requestPermission, reportStatus, reportEvent) are injected, so the same
// code serves the local agent (relay bridges) and tests (in-memory bridges).

import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { EFFORT_LEVELS, MODELS } from '../../shared/contract.js';

const DEFAULT_PERMISSION_TIMEOUT_MS = Number(process.env.RCC_PERMISSION_TIMEOUT_MS || 10 * 60 * 1000);
const DEFAULT_QUESTION_TIMEOUT_MS = Number(process.env.RCC_QUESTION_TIMEOUT_MS || 24 * 60 * 60 * 1000);

export class ManagedSessionManager extends EventEmitter {
  /**
   * @param {object} opts
   * @param {(kind:string)=>object} opts.createAdapter 'mock'|'sdk'|'cli' factory
   * @param {object} opts.bridges {askQuestion, requestPermission, reportStatus, reportEvent}
   * @param {object} [opts.config]
   */
  constructor({ createAdapter, bridges, config = {} }) {
    super();
    this.bridges = bridges || {};
    this.config = config;
    this.createAdapter = createAdapter;
    this.sessions = new Map(); // sessionId -> record
    this.pendingPermissions = new Map(); // permissionId -> {resolve, timer, sessionId}
    this.pendingQuestions = new Map(); // questionId -> {resolve, timer, sessionId}
    this.permissionTimeoutMs = config.permissionTimeoutMs || DEFAULT_PERMISSION_TIMEOUT_MS;
    this.questionTimeoutMs = config.questionTimeoutMs || DEFAULT_QUESTION_TIMEOUT_MS;
  }

  listSessions() {
    return [...this.sessions.values()].map((r) => ({
      sessionId: r.sessionId, accountId: r.accountId, status: r.status,
      title: r.title, model: r.model, effort: r.effort,
      startedAt: r.startedAt, lastEventAt: r.lastEventAt,
      waitingReason: r.waitingReason || null, adapter: r.adapterKind,
    }));
  }

  get(sessionId) { return this.sessions.get(sessionId); }

  /** Start a brand-new managed session. Returns sessionId. */
  async startSession({ accountId, prompt, cwd, model, effort, title, adapterKind }) {
    if (!accountId) throw new Error('accountId required');
    if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('prompt required');
    const kind = adapterKind || this.config.defaultAdapter || 'mock';
    const adapter = await this._adapter(kind);
    const chosenModel = normalizeModel(model, this.config.defaultModel);
    const chosenEffort = normalizeEffort(effort, this.config.defaultEffort);
    const { sessionId } = await adapter.start({ prompt, model: chosenModel, effort: chosenEffort, cwd, env: this._envFor(accountId) });
    if (!sessionId) throw new Error('Adapter did not return a sessionId');
    const record = {
      sessionId, accountId, adapter, adapterKind: kind, status: 'running',
      title: title || null, model: chosenModel, effort: chosenEffort,
      startedAt: Date.now(), lastEventAt: Date.now(), waitingReason: null,
      cwd: cwd || null,
    };
    this.sessions.set(sessionId, record);
    await this._status(record, 'running');
    this.emit('session_started', { sessionId, accountId });
    return { sessionId };
  }

  /** Resume an existing session (same session id — never a new one). */
  async resumeSession({ accountId, sessionId, prompt, model, effort }) {
    const record = this.sessions.get(sessionId);
    if (!record) throw new Error(`Unknown session ${sessionId} — agent restart required to rebind`);
    if (record.status === 'running' && record.activeQuery) {
      // Already running: never start a second concurrent query (duplicate continue).
      return { sessionId, skipped: 'already_running' };
    }
    const chosenModel = model || record.model;
    const chosenEffort = effort || record.effort;
    record.model = chosenModel;
    record.effort = chosenEffort;
    await record.adapter.resume({ sessionId, prompt, model: chosenModel, effort: chosenEffort, env: this._envFor(record.accountId) });
    record.status = 'running';
    record.waitingReason = null;
    record.lastEventAt = Date.now();
    await this._status(record, 'running');
    return { sessionId };
  }

  /** Answer a pending AskUserQuestion coming from the phone. */
  async answerQuestion({ questionId, selectedOptions, freeText }) {
    const pending = this.pendingQuestions.get(questionId);
    if (!pending) return { ok: false, error: 'No pending question in this agent' };
    clearTimeout(pending.timer);
    this.pendingQuestions.delete(questionId);
    const record = this.sessions.get(pending.sessionId);
    if (record) {
      try { await record.adapter.sendAnswer({ sessionId: pending.sessionId, questionId, answers: { selectedOptions, freeText } }); }
      catch (err) { console.error('[rcc] adapter sendAnswer failed:', err.message); }
    }
    pending.resolve({ selectedOptions: selectedOptions || [], freeText: freeText || '' });
    return { ok: true };
  }

  /** Apply an Allow/Deny coming from the phone (or a local rule). */
  async decidePermission({ permissionId, decision }) {
    const pending = this.pendingPermissions.get(permissionId);
    if (!pending) return { ok: false, error: 'No pending permission in this agent' };
    clearTimeout(pending.timer);
    this.pendingPermissions.delete(permissionId);
    const record = this.sessions.get(pending.sessionId);
    if (record) {
      try { await record.adapter.decide({ sessionId: pending.sessionId, permissionId, decision }); }
      catch (err) { console.error('[rcc] adapter decide failed:', err.message); }
    }
    pending.resolve(decision);
    return { ok: true };
  }

  /** Model/Effort change requested from phone/desktop. */
  async applyModelEffort({ sessionId, model, effort }) {
    const record = this.sessions.get(sessionId);
    if (!record) return { applied: false, reason: 'unknown_session' };
    const nextModel = model !== undefined && model !== null ? normalizeModel(model, record.model) : record.model;
    const nextEffort = effort !== undefined && effort !== null ? normalizeEffort(effort, record.effort) : record.effort;
    const res = await record.adapter.applyModelEffort({ sessionId, model: nextModel, effort: nextEffort });
    record.model = nextModel;
    record.effort = nextEffort;
    if (res?.applied) {
      await this.bridges.reportEvent?.({ kind: 'model_effort_applied', accountId: record.accountId, sessionId, detail: { model: nextModel, effort: nextEffort } });
    }
    this.emit('model_effort', { sessionId, model: nextModel, effort: nextEffort, ...res });
    return { applied: Boolean(res?.applied), model: nextModel, effort: nextEffort, reason: res?.reason };
  }

  stopSession(sessionId, reason = 'stopped') {
    const record = this.sessions.get(sessionId);
    if (!record) return false;
    try { record.adapter.stop(sessionId, reason); } catch { /* ignore */ }
    record.status = 'paused';
    record.waitingReason = reason;
    this._status(record, 'paused', { reason }).catch(() => {});
    return true;
  }

  stopAll(reason = 'emergency_stop') {
    const ids = [...this.sessions.keys()];
    for (const id of ids) this.stopSession(id, reason);
    return ids.length;
  }

  // ---------- bridge plumbing (called by adapters) ----------

  /** Adapter asks a question: goes out through the bridge, waits for phone. */
  async _askQuestion(record, payload) {
    const questionId = payload.questionId || randomUUID();
    const envelope = {
      questionId, accountId: record.accountId, sessionId: record.sessionId,
      question: payload.question, options: payload.options || [],
      multiSelect: Boolean(payload.multiSelect), origin: payload.origin || 'sdk-ask',
    };
    const answerPromise = new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingQuestions.delete(questionId);
        resolve({ timedOut: true, selectedOptions: [], freeText: '' });
      }, this.questionTimeoutMs);
      timer.unref?.();
      this.pendingQuestions.set(questionId, { resolve, timer, sessionId: record.sessionId });
    });
    await this.bridges.askQuestion?.(envelope);
    this.emit('question', { ...envelope });
    return answerPromise;
  }

  /** Adapter requests a tool permission: out through bridge, waits for decision. */
  async _requestPermission(record, payload) {
    const permissionId = payload.permissionId || randomUUID();
    const envelope = {
      permissionId, accountId: record.accountId, sessionId: record.sessionId,
      toolName: payload.toolName, toolInput: payload.toolInput || {},
      risk: payload.risk, origin: payload.origin || 'sdk-canuse',
    };
    const decisionPromise = new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingPermissions.delete(permissionId);
        // Fail-safe: no answer = deny. Never a silent allow.
        resolve('deny');
        this.bridges.reportEvent?.({ kind: 'permission_timeout', accountId: record.accountId, sessionId: record.sessionId, detail: { permissionId, toolName: envelope.toolName } }).catch(() => {});
      }, this.permissionTimeoutMs);
      timer.unref?.();
      this.pendingPermissions.set(permissionId, { resolve, timer, sessionId: record.sessionId });
    });
    await this.bridges.requestPermission?.(envelope);
    this.emit('permission', { ...envelope });
    return decisionPromise;
  }

  _adapter(kind) {
    if (!this.createAdapter) throw new Error('No adapter factory configured');
    return this.createAdapter(kind);
  }

  _envFor(accountId) {
    const acct = (this.config.accounts || []).find((a) => a.id === accountId || a.backendId === accountId);
    return acct?.env || {};
  }

  async _status(record, status, extra = {}) {
    record.status = status;
    record.lastEventAt = Date.now();
    const payload = {
      accountId: record.accountId, sessionId: record.sessionId, status,
      title: record.title, model: record.model, effort: record.effort,
      reason: record.waitingReason, ...extra,
    };
    try { await this.bridges.reportStatus?.(payload); } catch { /* offline queue handles it */ }
    this.emit('status', payload);
  }

  // ---------- event handlers wired by adapters ----------

  handleLimit(record, detail) {
    record.status = 'limited';
    record.waitingReason = 'usage_limit';
    this._status(record, 'limited', { reason: 'usage_limit' }).catch(() => {});
    this.bridges.reportEvent?.({ kind: 'limit_reached', accountId: record.accountId, sessionId: record.sessionId, detail }).catch(() => {});
    this.emit('limit', { accountId: record.accountId, sessionId: record.sessionId, detail });
  }

  handleCompleted(record, detail) {
    record.status = 'completed';
    record.waitingReason = null;
    this._status(record, 'completed').catch(() => {});
    this.bridges.reportEvent?.({ kind: 'session_completed', accountId: record.accountId, sessionId: record.sessionId, title: record.title, detail }).catch(() => {});
    this.emit('completed', { accountId: record.accountId, sessionId: record.sessionId, detail });
  }

  handleFailed(record, detail) {
    record.status = 'failed';
    this._status(record, 'failed', { error: detail?.error }).catch(() => {});
    this.bridges.reportEvent?.({ kind: 'session_failed', accountId: record.accountId, sessionId: record.sessionId, error: detail?.error || 'unknown', detail }).catch(() => {});
    this.emit('failed', { accountId: record.accountId, sessionId: record.sessionId, detail });
  }

  /** Rebind adapter instances after an agent restart (state restored from SQLite). */
  async rebind({ sessionId, accountId, status, title, model, effort, adapterKind, startedAt }) {
    const kind = adapterKind || this.config.defaultAdapter || 'mock';
    const adapter = await this._adapter(kind);
    const record = {
      sessionId, accountId, adapter, adapterKind: kind, status: status || 'unknown',
      title: title || null, model: model || this.config.defaultModel || null,
      effort: effort || this.config.defaultEffort || null,
      startedAt: startedAt || Date.now(), lastEventAt: Date.now(),
      waitingReason: null, restored: true,
    };
    this.sessions.set(sessionId, record);
    return record;
  }
}

function normalizeModel(model, fallback) {
  if (!model || model === 'default') return fallback || null;
  if (!MODELS.includes(model)) throw new Error(`Unknown model: ${model}`);
  return model;
}
function normalizeEffort(effort, fallback) {
  if (!effort) return fallback || null;
  if (!EFFORT_LEVELS.includes(effort)) throw new Error(`Unknown effort: ${effort}`);
  return effort;
}
