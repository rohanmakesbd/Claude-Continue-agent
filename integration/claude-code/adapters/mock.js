// Mock adapter — proves the full RCC journey without a Claude account:
// question -> phone answer -> permission -> phone decision -> limit ->
// verified resume -> completion. Used by acceptance tests and demo mode.

import { randomUUID } from 'node:crypto';

export class MockAdapter {
  constructor({ manager, script = {} }) {
    this.manager = manager;
    this.kind = 'mock';
    this.sessions = new Map();
    this.script = {
      availability: script.availability ?? true,     // probeAvailability() result
      nativeResume: script.nativeResume ?? false,    // pretend Anthropic auto-resumed
      failProbeFirst: script.failProbeFirst ?? false, // first probe fails, later succeed
      autoScenario: script.autoScenario ?? true,
      question: script.question || {
        question: 'Which database should the project use?',
        options: [{ label: 'PostgreSQL', description: 'Robust' }, { label: 'SQLite', description: 'Embedded' }],
        multiSelect: false,
      },
      permission: script.permission || {
        toolName: 'Bash', toolInput: { command: 'npm run build' }, risk: 'high',
      },
      ...script,
    };
    this.probeCount = 0;
  }

  async start({ prompt, model, effort }) {
    const sessionId = `mock-${randomUUID().slice(0, 8)}`;
    this.sessions.set(sessionId, {
      sessionId, state: 'running', prompt, model: model || null, effort: effort || null,
      answer: null, decision: null, resumed: 0, createdAt: Date.now(),
    });
    if (this.script.autoScenario) {
      setImmediate(() => { this._scenario(sessionId).catch((err) => console.error('[mock scenario]', err)); });
    }
    return { sessionId };
  }

  async _scenario(sessionId) {
    const st = this.sessions.get(sessionId);
    if (!st) return;
    const mgr = this.manager;
    const record = mgr.get(sessionId);
    if (!record) { setTimeout(() => this._scenario(sessionId), 10); return; }

    // 1) Claude asks a question (AskUserQuestion equivalent)
    const answer = await mgr._askQuestion(record, { ...this.script.question, origin: 'mock-sdk-ask' });
    st.answer = answer;
    mgr.emit('mock:answered', { sessionId, answer });

    // 2) Claude requests a high-risk tool permission
    const decision = await mgr._requestPermission(record, { ...this.script.permission, origin: 'mock-sdk-canuse' });
    st.decision = decision;
    mgr.emit('mock:decided', { sessionId, decision });

    // 3) Claude hits the usage limit
    st.state = 'limited';
    st.limitEventId = `limit-${sessionId}-1`;
    mgr.handleLimit(record, { limitEventId: st.limitEventId, resetAt: new Date(Date.now() + 60_000).toISOString() });

    // 4) Wait for resume (Auto-Continue engine drives this)
  }

  async resume({ sessionId }) {
    const st = this.sessions.get(sessionId);
    if (!st) throw new Error('mock resume: unknown session');
    st.state = 'running';
    st.resumed += 1;
    const record = this.manager.get(sessionId);
    setTimeout(() => {
      st.state = 'completed';
      this.manager.handleCompleted(record, { summary: 'Mock task finished after verified resume', resumed: st.resumed });
    }, 30);
    return { sessionId };
  }

  async sendAnswer({ sessionId, answers }) {
    const st = this.sessions.get(sessionId);
    if (st) st.answer = { ...(st.answer || {}), ...answers, deliveredAt: Date.now() };
  }

  async decide({ sessionId, decision }) {
    const st = this.sessions.get(sessionId);
    if (st) st.decision = decision;
  }

  async applyModelEffort({ sessionId, model, effort }) {
    const st = this.sessions.get(sessionId);
    if (!st) return { applied: false, reason: 'unknown_session' };
    st.model = model;
    st.effort = effort;
    return { applied: true };
  }

  async probeAvailability() {
    this.probeCount += 1;
    if (this.script.failProbeFirst && this.probeCount === 1) {
      return { available: false, detail: 'mock: usage limit still active' };
    }
    return { available: this.script.availability, detail: this.script.availability ? 'mock: probe ok' : 'mock: limited' };
  }

  async detectNativeResume(sessionId) {
    const st = this.sessions.get(sessionId);
    if (this.script.nativeResume && st && st.state !== 'completed' && st.state !== 'stopped') {
      // Simulate Anthropic native auto-resume kicking in before RCC acts.
      st.state = 'running';
      return true;
    }
    return false;
  }

  async isActive(sessionId) {
    const st = this.sessions.get(sessionId);
    return Boolean(st && (st.state === 'running' || st.state === 'limited'));
  }

  stop(sessionId, reason) {
    const st = this.sessions.get(sessionId);
    if (st) { st.state = 'stopped'; st.stopReason = reason; }
  }
}

export function createMockAdapter(manager, script) {
  return new MockAdapter({ manager, script });
}
