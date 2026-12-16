// Claude Agent SDK adapter — the production Managed Session path
// (Master Plan §4B "RCC Managed Session"). Uses @anthropic-ai/claude-agent-sdk:
//   * canUseTool callback -> RCC permission round-trip (phone Allow/Deny)
//   * AskUserQuestion via canUseTool('AskUserQuestion') -> phone answers
//   * resume with the SAME session id (never a new session)
//   * probeAvailability() performs a REAL minimal query to verify a usage
//     limit reset — RCC never bypasses limits, it verifies them.
//
// Requires the `claude` CLI + credentials on the host (Anthropic Agent SDK
// spawns it). If unavailable, start() fails with a clear error and the
// manager falls back per configuration.

import { randomUUID } from 'node:crypto';
import { classifyRisk } from '../risk.js';

const LIMIT_RE = /usage limit|rate.?limit|too many requests|\b429\b|quota exceeded|resource has been exhausted/i;

const EFFORT_THINKING_TOKENS = { low: '2000', medium: '8000', high: '16000', max: '31999' };

export class SdkAdapter {
  constructor({ manager }) {
    this.manager = manager;
    this.kind = 'sdk';
    this.streams = new Map(); // sessionId -> {alive, lastActivity, record}
    this.sessionByInit = new Map(); // sdkSessionId -> record
    this.queryFn = null;
  }

  async _load() {
    if (this.queryFn) return this.queryFn;
    try {
      const mod = await import('@anthropic-ai/claude-agent-sdk');
      this.queryFn = mod.query;
      return this.queryFn;
    } catch (err) {
      throw new Error(`Claude Agent SDK unavailable: ${err.message}. Install @anthropic-ai/claude-agent-sdk and the claude CLI.`);
    }
  }

  async start({ prompt, model, effort, cwd, env }) {
    await this._load();
    const localId = `rcc-${randomUUID().slice(0, 8)}`;
    const record = { localId, state: 'starting', model, effort };
    // The real session id arrives in the 'system init' message.
    const initPromise = new Promise((resolve) => { record.resolveInit = resolve; });
    this.streams.set(localId, { alive: true, lastActivity: Date.now(), record, sdkSessionId: null });
    this._run({ prompt, resume: undefined, model, effort, cwd, env, localId }).catch((err) => {
      const rec = this.manager.get(record.sdkSessionId);
      if (rec) this.manager.handleFailed(rec, { error: err.message });
    });
    const sdkSessionId = await initPromise;
    record.sdkSessionId = sdkSessionId;
    this.sessionByInit.set(sdkSessionId, record);
    return { sessionId: sdkSessionId };
  }

  async resume({ sessionId, prompt, model, effort, cwd, env }) {
    await this._load();
    if (this.streams.has(sessionId)) {
      const s = this.streams.get(sessionId);
      if (s.alive) return { sessionId, skipped: 'stream_alive' };
      this.streams.delete(sessionId);
    }
    const record = { localId: sessionId, state: 'resuming', model, effort, sdkSessionId: sessionId };
    this.streams.set(sessionId, { alive: true, lastActivity: Date.now(), record, sdkSessionId: sessionId });
    // Resume with the SAME session id; a continuation prompt is only sent
    // when the engine explicitly provides one (never a blind duplicate).
    this._run({ prompt: prompt ?? '', resume: sessionId, model, effort, cwd, env, localId: sessionId }).catch((err) => {
      if (LIMIT_RE.test(err.message)) {
        const rec = this.manager.get(sessionId);
        if (rec) this.manager.handleLimit(rec, { error: err.message, limitEventId: `err-${Date.now()}` });
      } else {
        const rec = this.manager.get(sessionId);
        if (rec) this.manager.handleFailed(rec, { error: err.message });
      }
    });
    return { sessionId };
  }

  async _run({ prompt, resume, model, effort, cwd, env, localId }) {
    const query = this.queryFn;
    const manager = this.manager;
    const opts = {
      maxTurns: Number(process.env.RCC_MAX_TURNS || 0) || undefined,
      cwd: cwd || undefined,
      model: model && model !== 'default' ? model : undefined,
      env: { ...process.env, ...env, ...(effort ? { MAX_THINKING_TOKENS: EFFORT_THINKING_TOKENS[effort] } : {}) },
      permissionMode: 'default', // canUseTool must be consulted — never bypass
      canUseTool: (toolName, toolInput, cbCtx) => this._canUseTool(localId, toolName, toolInput, cbCtx),
      loggingLevel: 'error',
    };
    if (resume) opts.resume = resume;
    const stream = query({ prompt: prompt ?? '', options: opts });
    for await (const msg of stream) {
      this._onMessage(localId, msg);
    }
    const s = this.streams.get(localId);
    if (s) s.alive = false;
  }

  _onMessage(localId, msg) {
    const s = this.streams.get(localId);
    if (!s) return;
    s.lastActivity = Date.now();
    const sessionId = s.sdkSessionId || localId;

    if (msg?.type === 'system' && msg.subtype === 'init') {
      s.sdkSessionId = msg.session_id || localId;
      s.record.resolveInit?.(s.sdkSessionId);
      const rec = this.manager.get(s.sdkSessionId);
      if (rec) rec.adapterRef = this;
      return;
    }
    if (msg?.type === 'result') {
      s.alive = false;
      const rec = this.manager.get(sessionId);
      if (!rec) return;
      const text = String(msg.result || msg.subtype || '');
      if (msg.is_error || (msg.subtype && msg.subtype !== 'success')) {
        if (LIMIT_RE.test(text) || LIMIT_RE.test(String(msg.subtype || ''))) {
          this.manager.handleLimit(rec, { limitEventId: `res-${Date.now()}`, source: 'result', detail: text.slice(0, 300) });
        } else {
          this.manager.handleFailed(rec, { error: text.slice(0, 500) || String(msg.subtype) });
        }
      } else {
        this.manager.handleCompleted(rec, { summary: text.slice(0, 500) });
      }
      return;
    }
    if (msg?.type === 'assistant') {
      const content = msg.message?.content || [];
      for (const block of content) {
        if (block.type === 'text' && /usage limit|rate limit/i.test(block.text || '')) {
          const rec = this.manager.get(sessionId);
          if (rec) this.manager.handleLimit(rec, { limitEventId: `txt-${Date.now()}`, detail: block.text.slice(0, 300) });
        }
      }
    }
  }

  async _canUseTool(localId, toolName, toolInput, cbCtx) {
    const s = this.streams.get(localId);
    const sessionId = s?.sdkSessionId || localId;
    const record = this.manager.get(sessionId);
    if (!record) return { behavior: 'deny', message: 'RCC: unknown session' };

    // AskUserQuestion -> phone question round-trip
    if (toolName === 'AskUserQuestion') {
      const questions = Array.isArray(toolInput?.questions) ? toolInput.questions : [];
      const primary = questions[0] || { question: 'Claude has a question', options: [] };
      const answer = await this.manager._askQuestion(record, {
        question: questions.map((q) => q.question).join('\n---\n'),
        options: (primary.options || []).map((o) => ({ label: o.label, description: o.description })),
        multiSelect: Boolean(primary.multiSelect),
        origin: 'sdk-ask',
        raw: toolInput,
      });
      if (answer.timedOut) {
        return { behavior: 'deny', message: 'RCC: question timed out before a phone answer arrived' };
      }
      return { behavior: 'allow', updatedInput: buildQuestionAnswers(toolInput, answer) };
    }

    // Regular tool permission -> phone Allow/Deny round-trip
    const risk = classifyRisk(toolName);
    const decision = await this.manager._requestPermission(record, {
      toolName, toolInput, risk, origin: 'sdk-canuse',
    });
    if (decision === 'deny' || decision === 'expired') {
      return { behavior: 'deny', message: `RCC: ${decision === 'expired' ? 'permission timed out (fail-safe deny)' : 'denied from RCC mobile'}` };
    }
    // allow / allow_once / allow_session
    return { behavior: 'allow' };
  }

  async sendAnswer({ sessionId, answers }) {
    // Answer is delivered through canUseTool's return value; this hook exists
    // for parity and future streaming-input support.
    void sessionId; void answers;
  }

  async decide({ sessionId, decision }) {
    void sessionId; void decision;
  }

  async applyModelEffort({ sessionId, model, effort }) {
    const s = this.streams.get(sessionId);
    if (s?.alive) {
      // Model/effort bind to the next query turn: recorded now, applied on resume.
      s.record.model = model;
      s.record.effort = effort;
      return { applied: true, reason: 'applied_on_next_turn', model, effort };
    }
    return { applied: true, reason: 'applied_on_resume', model, effort };
  }

  /** REAL availability probe: a 1-turn haiku query; limit errors => not reset. */
  async probeAvailability() {
    try {
      await this._load();
      const stream = this.queryFn({
        prompt: 'Reply with the single word OK.',
        options: { maxTurns: 1, model: 'claude-haiku-4-5', loggingLevel: 'error', permissionMode: 'bypassPermissions' },
      });
      for await (const msg of stream) {
        if (msg?.type === 'result') {
          if (msg.is_error || (msg.subtype && msg.subtype !== 'success')) {
            const text = `${msg.subtype} ${msg.result || ''}`;
            if (LIMIT_RE.test(text)) return { available: false, detail: text.slice(0, 200) };
            // Non-limit errors do not prove a limit; treat as unknown-but-try.
            return { available: true, detail: `probe error (non-limit): ${text.slice(0, 120)}` };
          }
          return { available: true, detail: 'probe ok' };
        }
      }
      return { available: true, detail: 'probe completed' };
    } catch (err) {
      if (LIMIT_RE.test(err.message)) return { available: false, detail: err.message.slice(0, 200) };
      return { available: false, detail: `probe failed: ${err.message.slice(0, 200)}` };
    }
  }

  /** True when our stream never ended — Anthropic native auto-resume is running. */
  async detectNativeResume(sessionId) {
    const s = this.streams.get(sessionId);
    if (!s) return false;
    if (s.alive && Date.now() - s.lastActivity > 5_000) return true;
    return false;
  }

  async isActive(sessionId) {
    return Boolean(this.streams.get(sessionId)?.alive);
  }

  stop(sessionId, reason) {
    const s = this.streams.get(sessionId);
    if (s) { s.alive = false; s.stoppedReason = reason; }
    this.streams.delete(sessionId);
  }
}

/** Map phone answers onto the AskUserQuestion input shape. */
export function buildQuestionAnswers(toolInput, answer) {
  const questions = Array.isArray(toolInput?.questions) ? toolInput.questions : [];
  const answers = {};
  const selected = answer.selectedOptions || [];
  const freeText = (answer.freeText || '').trim();
  questions.forEach((q, i) => {
    const opts = q.options || [];
    const chosen = i === 0
      ? (selected.length ? selected : (freeText ? [freeText] : []))
      : [];
    const label = chosen[0] || freeText || opts[0]?.label || '';
    answers[q.question] = {
      text: String(label).slice(0, 500),
      description: chosen.length > 1 ? chosen.slice(1).join(', ') : '',
      metadata: { source: 'rcc-mobile', selected: chosen },
    };
  });
  return { ...toolInput, answers };
}
