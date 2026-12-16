// Conservative interpretation of Claude Code native quota notifications.
// This policy observes native results only; it never sends a prompt or bypasses a limit.
const TYPES = new Set(['quota_auto_resume_fired', 'quota_auto_resume_stale', 'quota_auto_resume_disabled']);
export function observeQuotaNotification(type, previous = {}) {
  if (!TYPES.has(type)) return { state: previous.state || 'unknown', action: 'no-quota-event' };
  if (type === 'quota_auto_resume_fired') {
    return { state: 'native-resume-observed', action: 'do-not-send-duplicate-continue' };
  }
  if (type === 'quota_auto_resume_stale') {
    return { state: 'native-resume-stale', action: 'wait-for-user-or-verified-reset' };
  }
  return { state: 'native-auto-resume-disabled', action: 'monitor-only' };
}
export function canAttemptRecovery({ state, resetVerified, retryAllowed, sessionMatches }) {
  return state === 'native-resume-stale' && resetVerified === true && retryAllowed === true && sessionMatches === true;
}

// Pure scheduling policy used by the backend AutoContinueEngine and the local
// agent: decides when a resume attempt is allowed. All conditions are strict.
export function evaluateResumeJob(job, { nowMs, maxAttempts = 3, sessionStatus }) {
  if (!job) return { action: 'none', reason: 'missing job' };
  if (job.state !== 'pending') return { action: 'none', reason: `state ${job.state}` };
  const dueMs = new Date(job.scheduled_for).getTime();
  if (!Number.isFinite(dueMs)) return { action: 'fail', reason: 'invalid schedule' };
  if (nowMs < dueMs) return { action: 'wait', reason: 'reset not reached' };
  if ((job.attempts || 0) >= maxAttempts) return { action: 'fail', reason: 'max attempts reached' };
  if (sessionStatus !== 'limited') return { action: 'skip', reason: `session is ${sessionStatus || 'unknown'}` };
  return { action: 'resume', reason: 'reset verified and session limited' };
}

// Reset verification: a reset is only "verified" when the reported reset time
// has passed and the session is still the exact same Claude session id.
export function verifyReset({ resetsAtMs, sessionId, currentSessionId, nowMs }) {
  if (!Number.isFinite(resetsAtMs)) return { verified: false, reason: 'reset time unknown' };
  if (sessionId !== currentSessionId) return { verified: false, reason: 'session mismatch' };
  if (nowMs < resetsAtMs) return { verified: false, reason: 'reset time not reached' };
  return { verified: true, reason: 'reset reached for matching session' };
}

// Duplicate prevention helper for agents: ensures a resume prompt is only sent
// once per (session, reset bucket) pair even across restarts.
export class ResumeDeduplicator {
  constructor() { this.seen = new Map(); }
  shouldResume(key) {
    if (this.seen.has(key)) return false;
    this.seen.set(key, Date.now());
    if (this.seen.size > 500) {
      const oldest = [...this.seen.entries()].sort((a, b) => a[1] - b[1]).slice(0, 100);
      for (const [k] of oldest) this.seen.delete(k);
    }
    return true;
  }
  forget(key) { this.seen.delete(key); }
}
