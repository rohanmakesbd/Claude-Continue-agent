import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { observeQuotaNotification, canAttemptRecovery } from '../integration/claude-code/auto-continue.js';

test('native successful quota resume is observed without prompting again', () => {
  const state = observeQuotaNotification('quota_auto_resume_fired');
  assert.deepEqual(state, { state: 'native-resume-observed', action: 'do-not-send-duplicate-continue' });
  assert.equal(canAttemptRecovery({ state: state.state, resetVerified: true, retryAllowed: true, sessionMatches: true }), false);
});
test('stale quota resume never retries on timer or without exact session and verified reset', () => {
  const state = observeQuotaNotification('quota_auto_resume_stale');
  assert.equal(canAttemptRecovery({ state: state.state, resetVerified: false, retryAllowed: true, sessionMatches: true }), false);
  assert.equal(canAttemptRecovery({ state: state.state, resetVerified: true, retryAllowed: true, sessionMatches: false }), false);
  assert.equal(canAttemptRecovery({ state: state.state, resetVerified: true, retryAllowed: true, sessionMatches: true }), true);
});
test('disabled native auto-resume remains monitor-only; unknown notifications are ignored', () => {
  assert.deepEqual(observeQuotaNotification('quota_auto_resume_disabled'), { state: 'native-auto-resume-disabled', action: 'monitor-only' });
  assert.deepEqual(observeQuotaNotification('anything-sensitive', { state: 'running' }), { state: 'running', action: 'no-quota-event' });
});
