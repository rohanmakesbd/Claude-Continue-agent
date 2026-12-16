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
