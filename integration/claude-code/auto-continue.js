// Auto-Continue Engine (Master Plan §17 center, roadmap step 8).
//
// Guarantees:
//   1. NEVER bypasses a usage limit — reset is verified with a REAL probe.
//   2. NEVER sends a duplicate continue — idempotency key enforced locally
//      (in-flight/done sets) AND remotely (server UNIQUE idempotency_key).
//   3. NEVER resumes when Anthropic native auto-resume already runs —
//      detectNativeResume() short-circuits to skipped_native_resume.
//   4. Resumes the SAME session id — no new session is ever created.

import { resumeKey } from '../../shared/contract.js';

const DEFAULT_BACKOFF_MS = [30_000, 60_000, 120_000, 300_000, 600_000, 900_000];

export class AutoContinueEngine {
  /**
   * @param {object} opts
   * @param {import('./managed-session.js').ManagedSessionManager} opts.manager
   * @param {(payload)=>Promise<void>} opts.report  -> AGENT_RESUME_RESULT to relay
   * @param {object} [opts.config] {backoffMs, maxAttempts, recheckEnabled}
   */
  constructor({ manager, report, onEvent, config = {} }) {
    this.manager = manager;
    this.report = report || (async () => {});
    this.onEvent = onEvent || (async () => {});
    this.backoffMs = config.backoffMs || DEFAULT_BACKOFF_MS;
    this.maxAttempts = config.maxAttempts ??6;
    this.recheckEnabled = config.recheckEnabled !== false;
    this.inFlight = new Set();   // keys currently being processed
    this.done = new Set();       // keys that reached a terminal state
    this.timers = new Set();
    this.waiting = new Map();    // key -> {attempt, timer}
  }

  isDuplicate(key) {
    return this.inFlight.has(key) || this.done.has(key);
  }

  /** Agent observed a limit event: start the verify-then-resume flow. */
  async onLimit({ accountId, sessionId, detail = {} }) {
    const key = resumeKey(accountId, sessionId, detail.limitEventId || `${sessionId}:${detail.resetAt || 'unknown'}`);
    if (this.isDuplicate(key)) return { status: 'duplicate', key };
    this._run(key, { accountId, sessionId, trigger: 'auto_limit' }).catch((err) => {
      console.error('[rcc] auto-continue failed:', err);
    });
    return { status: 'queued', key };
  }

  /** Relay delivered a resume request (phone/owner/server-routed). */
  async onResumeRequest({ accountId, sessionId, idempotencyKey, trigger = 'remote' }) {
    if (!accountId || !sessionId || !idempotencyKey) return { status: 'invalid' };
    if (this.isDuplicate(idempotencyKey)) return { status: 'duplicate', key: idempotencyKey };
    this._run(idempotencyKey, { accountId, sessionId, trigger }).catch((err) => {
      console.error('[rcc] resume request failed:', err);
    });
    return { status: 'queued', key: idempotencyKey };
  }

  /** Re-queue persisted attempts after an agent restart. */
  restore(attempts) {
    let n = 0;
    for (const a of attempts || []) {
      if (!a?.idempotencyKey || this.isDuplicate(a.idempotencyKey)) continue;
      if (!['queued', 'verified', 'resuming'].includes(a.status)) continue;
      this._run(a.idempotencyKey, {
        accountId: a.accountId, sessionId: a.sessionId, trigger: 'restore',
      }).catch(() => {});
      n += 1;
    }
    return n;
  }

  async _run(key, { accountId, sessionId, trigger }) {
    this.inFlight.add(key);
    const record = () => this.manager.get(sessionId);
    const report = (status, detail = {}) => this.report({
      accountId, sessionId, idempotencyKey: key, status, trigger, ...detail,
    }).catch((err) => console.error('[rcc] resume report failed:', err));

    try {
      await report('queued', { trigger });

      // 1) Native resume check FIRST — if Anthropic already resumed, do nothing.
      const adapter = record()?.adapter;
      if (adapter) {
        const native = await adapter.detectNativeResume(sessionId).catch(() => false);
        if (native) {
          await report('skipped_native_resume', { reason: 'Anthropic native auto-resume already active' });
          this._finish(key);
          return { status: 'skipped_native_resume' };
        }
      } else {
        await report('failed', { reason: 'unknown_session — cannot resume a session this agent does not own' });
        this._finish(key);
        return { status: 'failed' };
      }

      // 2) Verify the reset with a REAL probe — never assume, never bypass.
      let attempt = 0;
      let probe;
      for (;;) {
        probe = await adapter.probeAvailability().catch((e) => ({ available: false, detail: e.message }));
        if (probe.available) break;
        attempt += 1;
        await report('queued', { waitingReset: true, probeAttempt: attempt, probeDetail: probe.detail || null });
        if (!this.recheckEnabled || attempt >= this.maxAttempts) {
          await report('failed', { reason: 'reset_not_verified', probeDetail: probe.detail || null });
          this._finish(key);
          return { status: 'failed' };
        }
        const delay = this.backoffMs[Math.min(attempt - 1, this.backoffMs.length - 1)];
        await this._sleep(key, delay);
        if (this.done.has(key)) return { status: 'cancelled' }; // engine stopped
      }
      await report('verified', { probeDetail: probe.detail || null });
      // Real reset observed: flip account usage back to available.
      this.onEvent({ kind: 'limit_reset', accountId, sessionId, detail: { probe: probe.detail || 'verified', idempotencyKey: key } }).catch(() => {});

      // 3) Resume the SAME session id (manager skips if already running).
      await report('resuming', {});
      const res = await this.manager.resumeSession({ accountId, sessionId });
      if (res?.skipped === 'already_running') {
        await report('skipped_native_resume', { reason: 'session already running' });
        this._finish(key);
        return { status: 'skipped_native_resume' };
      }
      await report('resumed', { resumedAt: new Date().toISOString() });
      this._finish(key);
      return { status: 'resumed' };
    } catch (err) {
      await report('failed', { reason: err.message?.slice(0, 300) || 'error' });
      this._finish(key);
      return { status: 'failed' };
    } finally {
      this.inFlight.delete(key);
    }
  }

  _finish(key) {
    this.done.add(key);
    this.inFlight.delete(key);
    const w = this.waiting.get(key);
    if (w?.timer) { clearTimeout(w.timer); this.timers.delete(w.timer); }
    this.waiting.delete(key);
  }

  _sleep(key, ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.timers.delete(timer);
        this.waiting.delete(key);
        resolve();
      }, ms);
      timer.unref?.();
      this.timers.add(timer);
      this.waiting.set(key, { timer });
    });
  }

  shutdown() {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.waiting.clear();
  }
}
