import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { sanitizeQuestions, buildAskUserQuestionInput } from '../shared/protocol.js';
import { classifyToolRisk, summarizeToolInput, buildPermissionResult } from '../shared/risk.js';
import { translateSdkMessage } from './sdk-adapter.js';

// Manages RCC "managed" Claude sessions through the Agent SDK query() loop.
// One query stream per RCC session; prompts are pushed through an async input
// queue so multi-turn conversations keep the same Claude session id.
//
// The controller is transport-agnostic: it emits events (session, question,
// permission, rate_limit, ...) and exposes resolveQuestion/resolvePermission.
// It is fully testable with an injected fake `query` implementation.
export class SessionController extends EventEmitter {
  constructor({ sdk, accountIdFor = () => null, defaultPermissionMode = 'default', cwdDefault = process.cwd(), logger = () => {} }) {
    super();
    this.sdk = sdk; // { query } or null when the SDK is unavailable
    this.accountIdFor = accountIdFor;
    this.defaultPermissionMode = defaultPermissionMode;
    this.cwdDefault = cwdDefault;
    this.logger = logger;
    this.sessions = new Map(); // rccSessionId -> SessionRecord
    this.byClaudeId = new Map(); // claude session id -> SessionRecord
    this.questions = new Map(); // requestId -> { session, input, kind, resolve }
    this.permissions = new Map(); // requestId -> { session, toolName, input, suggestions, resolve }
  }

  available() { return Boolean(this.sdk && typeof this.sdk.query === 'function'); }

  list() {
    return [...this.sessions.values()].map(record => this.present(record));
  }

  present(record) {
    return {
      id: record.id,
      claudeSessionId: record.claudeSessionId,
      accountId: record.accountId,
      title: record.title,
      project: record.project,
      cwd: record.cwd,
      status: record.status,
      model: record.model,
      effort: record.effort,
      permissionMode: record.permissionMode,
      costUsd: record.costUsd,
      numTurns: record.numTurns,
      lastError: record.lastError,
      source: 'sdk',
      createdAt: record.createdAt,
      updatedAt: new Date().toISOString()
    };
  }

  // Starts a managed session. `prompt` may be empty for an idle session that
  // waits for the first remote prompt.
  async start({ sessionId = randomUUID(), accountId = null, cwd, model, effort, permissionMode, title = '', prompt = '' }) {
    if (!this.available()) throw new Error('Claude Agent SDK is not installed on this PC');
    const id = sessionId;
    const record = {
      id,
      claudeSessionId: '',
      accountId,
      title: title || '',
      project: typeof cwd === 'string' ? cwd.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) || '' : '',
      cwd: cwd || this.cwdDefault,
      status: 'starting',
      model: model || '',
      effort: effort || '',
      permissionMode: permissionMode || this.defaultPermissionMode,
      costUsd: 0,
      numTurns: 0,
      lastError: '',
      createdAt: new Date().toISOString(),
      inputQueue: [],
      inputWaiter: null,
      abortController: new AbortController(),
      query: null,
      closed: false
    };
    this.sessions.set(id, record);
    await this.#launch(record, { prompt, resume: undefined });
    return this.present(record);
  }

  async resume({ sessionId, claudeSessionId, accountId = null, cwd, model, effort, permissionMode, prompt = '', autoContinue = false, jobId = null }) {
    if (!this.available()) throw new Error('Claude Agent SDK is not installed on this PC');
    if (typeof claudeSessionId !== 'string' || !claudeSessionId) throw new Error('claudeSessionId is required');
    const id = sessionId || randomUUID();
    const existing = this.sessions.get(id);
    if (existing && !existing.closed) {
      if (prompt) this.send(id, prompt, { priority: autoContinue ? 'later' : 'now' });
      return this.present(existing);
    }
    const record = {
      id,
      claudeSessionId,
      accountId,
      title: '',
      project: typeof cwd === 'string' ? cwd.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) || '' : '',
      cwd: cwd || this.cwdDefault,
      status: 'starting',
      model: model || '',
      effort: effort || '',
      permissionMode: permissionMode || this.defaultPermissionMode,
      costUsd: 0,
      numTurns: 0,
      lastError: '',
      autoContinue,
      jobId,
      createdAt: new Date().toISOString(),
      inputQueue: [],
      inputWaiter: null,
      abortController: new AbortController(),
      query: null,
      closed: false
    };
    this.sessions.set(id, record);
    await this.#launch(record, { prompt, resume: claudeSessionId });
    return this.present(record);
  }

  #pushInput(record, text) {
    const content = typeof text === 'string' ? text : '';
    if (!content) return;
    const message = {
      type: 'user',
      message: { role: 'user', content },
      parent_tool_use_id: null,
      session_id: record.claudeSessionId || record.id
    };
    record.inputQueue.push(message);
    if (record.inputWaiter) { const wake = record.inputWaiter; record.inputWaiter = null; wake(); }
  }

  async *#inputStream(record) {
    while (!record.closed) {
      if (!record.inputQueue.length) {
        if (record.closed) return;
        await new Promise(resolve => { record.inputWaiter = resolve; });
        continue;
      }
      yield record.inputQueue.shift();
    }
  }

  async #launch(record, { prompt, resume }) {
    // First prompt is streamed through the same queue so later prompts share it.
    if (prompt) this.#pushInput(record, prompt);
    const controller = this;
    const canUseTool = async (toolName, input, options = {}) => {
      return controller.#handleCanUseTool(record, toolName, input, options);
    };
    const settings = {};
    if (resume) settings.resume = resume;
    if (record.model) settings.model = record.model;
    if (record.effort) settings.effort = record.effort;
    settings.permissionMode = record.permissionMode;
    settings.cwd = record.cwd;
    settings.abortController = record.abortController;
    settings.canUseTool = canUseTool;
    // Permission prompts are routed through canUseTool only when that stream
    // hook keeps the session open (documented Agent SDK requirement).
    settings.hooks = {
      PreToolUse: [{ hooks: [async () => ({ continue: true })] }]
    };
    // Do not implicitly load user/project settings so RCC-managed sessions
    // are governed by the approval policy below.
    settings.settingSources = [];

    let query;
    try {
      query = this.sdk.query({ prompt: this.#inputStream(record), options: settings });
    } catch (error) {
      record.status = 'failed';
      record.lastError = String(error?.message || error).slice(0, 500);
      this.emit('session', this.present(record));
      throw error;
    }
    record.query = query;
    record.status = 'running';
    this.emit('session', this.present(record));
    // Consume the async generator in the background.
    (async () => {
      try {
        for await (const message of query) {
          this.#onSdkMessage(record, message);
        }
        if (!record.closed) {
          record.status = record.status === 'failed' ? 'failed' : 'completed';
          this.emit('session', this.present(record));
        }
      } catch (error) {
        if (!record.closed) {
          record.status = 'failed';
          record.lastError = String(error?.message || error).slice(0, 500);
          this.emit('session', this.present(record));
          this.emit('error', { sessionId: record.id, error: record.lastError });
        }
      }
    })();
  }

  #onSdkMessage(record, message) {
    for (const item of translateSdkMessage(message, record.claudeSessionId || record.id)) {
      if (item.kind === 'init') {
        if (item.sessionId) {
          record.claudeSessionId = item.sessionId;
          this.byClaudeId.set(item.sessionId, record);
        }
        if (item.model) record.model = item.model;
        if (item.cwd) record.cwd = item.cwd;
        if (item.permissionMode) record.permissionMode = item.permissionMode;
        record.status = 'running';
        this.emit('session', this.present(record));
      } else if (item.kind === 'assistant') {
        this.emit('assistant', { sessionId: record.id, claudeSessionId: record.claudeSessionId, text: item.text });
        if (record.claudeSessionId) this.emit('session', this.present(record));
      } else if (item.kind === 'delta') {
        this.emit('delta', { sessionId: record.id, claudeSessionId: record.claudeSessionId, text: item.text });
      } else if (item.kind === 'rate_limit') {
        if (item.status === 'rejected') record.status = 'limited';
        this.emit('rate_limit', {
          sessionId: record.id, claudeSessionId: record.claudeSessionId, accountId: record.accountId,
          status: item.status, resetsAt: item.resetsAt, rateLimitType: item.rateLimitType, utilization: item.utilization
        });
        if (item.status === 'rejected') this.emit('session', this.present(record));
      } else if (item.kind === 'result') {
        record.costUsd = item.costUsd || record.costUsd;
        record.numTurns = item.numTurns || record.numTurns;
        if (item.success) {
          if (record.status !== 'limited') record.status = 'completed';
          this.emit('result', { sessionId: record.id, claudeSessionId: item.sessionId || record.claudeSessionId, success: true, result: item.result, costUsd: record.costUsd, numTurns: record.numTurns });
        } else {
          // Usage-limit errors surface as failed results; they are handled via rate_limit events.
          record.status = record.status === 'limited' ? 'limited' : 'failed';
          record.lastError = item.errors?.[0] || item.result || item.subtype;
          this.emit('result', { sessionId: record.id, claudeSessionId: item.sessionId || record.claudeSessionId, success: false, result: item.result, errors: item.errors, subtype: item.subtype });
        }
        this.emit('session', this.present(record));
      }
    }
  }

  async #handleCanUseTool(record, toolName, input, options) {
    const requestId = randomUUID();
    const signal = options?.signal;
    if (toolName === 'AskUserQuestion') {
      const questions = sanitizeQuestions(input?.questions);
      const decision = await new Promise(resolve => {
        const settled = value => { controllerDelete(this.questions, requestId); resolve(value); };
        const controllerDelete = (map, key) => { if (map.get(key)?.resolve === settled) map.delete(key); };
        this.questions.set(requestId, { requestId, sessionId: record.id, claudeSessionId: record.claudeSessionId, questions, kind: 'question', resolve: settled });
        this.emit('question.request', {
          requestId, sessionId: record.id, claudeSessionId: record.claudeSessionId, accountId: record.accountId,
          toolUseId: options?.toolUseID || '', kind: 'question', questions, timeoutSeconds: 300
        });
        const onAbort = () => settled(null);
        signal?.addEventListener?.('abort', onAbort, { once: true });
      });
      if (!decision) return { behavior: 'deny', message: 'Question was cancelled before an answer was received' };
      this.emit('question.resolved', { requestId, sessionId: record.id });
      return { behavior: 'allow', updatedInput: buildAskUserQuestionInput(questions, { answers: decision.answers || {}, response: decision.response || undefined }) };
    }
    // Regular tool permission request.
    const risk = classifyToolRisk(toolName);
    const summary = summarizeToolInput(toolName, input);
    const suggestions = Array.isArray(options?.suggestions) ? options.suggestions : [];
    const decision = await new Promise(resolve => {
      this.permissions.set(requestId, { requestId, sessionId: record.id, claudeSessionId: record.claudeSessionId, toolName, input, suggestions, resolve });
      this.emit('permission.request', {
        requestId, sessionId: record.id, claudeSessionId: record.claudeSessionId, accountId: record.accountId,
        toolUseId: options?.toolUseID || '', toolName, summary, risk, suggestions, timeoutSeconds: 300
      });
      const onAbort = () => { if (this.permissions.delete(requestId)) resolve(null); };
      signal?.addEventListener?.('abort', onAbort, { once: true });
    });
    if (!decision) return { behavior: 'deny', message: 'Permission request timed out or was cancelled' };
    this.emit('permission.resolved', { requestId, sessionId: record.id, behavior: decision.behavior });
    return buildPermissionResult({ behavior: decision.behavior, scope: decision.scope || 'once', message: decision.message }, suggestions);
  }

  // Resolve a pending AskUserQuestion with { answers, response }.
  resolveQuestion(requestId, decision) {
    const pending = this.questions.get(requestId);
    if (!pending) return false;
    this.questions.delete(requestId);
    pending.resolve(decision);
    return true;
  }

  // Resolve a pending permission request with { behavior, scope, message }.
  resolvePermission(requestId, decision) {
    const pending = this.permissions.get(requestId);
    if (!pending) return false;
    this.permissions.delete(requestId);
    pending.resolve(decision);
    return true;
  }

  cancelRequests(sessionRecord, reason = 'Session ended') {
    for (const [requestId, pending] of this.questions.entries()) {
      if (pending.sessionId === sessionRecord.id) { this.questions.delete(requestId); pending.resolve(null); this.emit('request.cancelled', { requestId, reason }); }
    }
    for (const [requestId, pending] of this.permissions.entries()) {
      if (pending.sessionId === sessionRecord.id) { this.permissions.delete(requestId); pending.resolve(null); this.emit('request.cancelled', { requestId, reason }); }
    }
  }

  send(sessionId, text, { priority = 'now' } = {}) {
    const record = this.sessions.get(sessionId);
    if (!record || record.closed) throw new Error('Session not found or closed');
    if (record.status === 'limited') throw new Error('Session is usage-limited; resume after the reset time');
    if (priority === 'later') record.inputQueue.push({
      type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, priority: 'later'
    });
    else this.#pushInput(record, text);
    if (record.status === 'completed' || record.status === 'stopped') record.status = 'running';
    this.emit('session', this.present(record));
    return this.present(record);
  }

  async interrupt(sessionId) {
    const record = this.sessions.get(sessionId);
    if (!record) throw new Error('Session not found');
    if (record.query?.interrupt) await record.query.interrupt();
    return this.present(record);
  }

  async stop(sessionId) {
    const record = this.sessions.get(sessionId);
    if (!record) return false;
    record.closed = true;
    record.status = 'stopped';
    this.cancelRequests(record, 'Session stopped');
    if (record.inputWaiter) { const wake = record.inputWaiter; record.inputWaiter = null; wake(); }
    try { record.abortController.abort(); } catch { /* ignore */ }
    try { record.query?.close?.(); } catch { /* ignore */ }
    this.sessions.delete(sessionId);
    if (record.claudeSessionId) this.byClaudeId.delete(record.claudeSessionId);
    this.emit('session', this.present(record));
    return true;
  }

  async setModel(sessionId, model) {
    const record = this.sessions.get(sessionId);
    if (!record) throw new Error('Session not found');
    if (!record.query?.setModel) throw new Error('Model switching is not supported by this SDK build');
    await record.query.setModel(model || undefined);
    record.model = model || record.model;
    this.emit('session', this.present(record));
    return this.present(record);
  }

  async supportedModels(sessionId) {
    const record = this.sessions.get(sessionId);
    if (!record?.query?.supportedModels) return [];
    const models = await record.query.supportedModels();
    return Array.isArray(models) ? models.map(m => ({ value: m.value || m.id || '', displayName: m.displayName || m.value || '', description: m.description || '' })) : [];
  }

  async setEffort(sessionId, effort) {
    const record = this.sessions.get(sessionId);
    if (!record) throw new Error('Session not found');
    if (!['low', 'medium', 'high', 'xhigh', 'max', ''].includes(effort)) throw new Error('Unsupported effort level');
    if (record.query?.applyFlagSettings) {
      await record.query.applyFlagSettings({ effortLevel: effort || null });
    } else if (effort) {
      throw new Error('Effort switching is not supported by this SDK build');
    }
    record.effort = effort || '';
    this.emit('session', this.present(record));
    return this.present(record);
  }

  async setPermissionMode(sessionId, mode) {
    const record = this.sessions.get(sessionId);
    if (!record) throw new Error('Session not found');
    const allowed = ['default', 'acceptEdits', 'plan'];
    if (!allowed.includes(mode)) throw new Error('Unsupported permission mode for remote control');
    if (record.query?.setPermissionMode) await record.query.setPermissionMode(mode);
    record.permissionMode = mode;
    this.emit('session', this.present(record));
    return this.present(record);
  }

  claudeSessionIdOf(sessionId) {
    return this.sessions.get(sessionId)?.claudeSessionId || '';
  }

  isClaudeSession(sessionId, claudeSessionId) {
    return this.sessions.get(sessionId)?.claudeSessionId === claudeSessionId;
  }

  async stopAll() {
    for (const id of [...this.sessions.keys()]) await this.stop(id).catch(() => {});
  }
}
