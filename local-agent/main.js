#!/usr/bin/env node
// RCC Local Desktop Agent.
// Connects this Windows PC to the RCC backend over an authenticated WebSocket,
// manages Claude Code sessions through the Agent SDK, forwards local hook
// observations, and routes questions / permission requests to your phone.
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { stat, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { AgentStore, defaultStateDir } from './store.js';
import { SessionController } from './session-controller.js';
import { loadAgentSdk } from './sdk-adapter.js';
import { LocalApiServer } from './local-api.js';
import { diagnoseHooks, installHooksForAccount, removeHooksForAccount, defaultSettingsPath } from '../integration/claude-code/hooks-manager.js';
import { isUuid, isSafeId } from '../shared/protocol.js';

const VERSION = '1.0.0';
const AGENT_NAME = 'rcc-local-agent';
const RECONNECT_MIN = 500;
const RECONNECT_MAX = 30000;
const HEARTBEAT_MS = 20000;

export function defaultBackendUrl() {
  return process.env.RCC_BACKEND_URL || 'http://localhost:3000';
}

function cwdProjectName(cwd) {
  if (typeof cwd !== 'string') return '';
  return cwd.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1)?.slice(0, 200) || '';
}

// Pure helper: maps a local hook observer record into an RCC session update.
export function hookRecordToSession(record) {
  if (!record || typeof record !== 'object' || !isSafeId(record.sessionId)) return null;
  const statusByEvent = {
    SessionStart: 'running', PreToolUse: 'running', PostToolUse: 'running', UserPromptSubmit: 'running',
    Stop: 'completed', StopFailure: 'failed', SessionEnd: 'completed', PermissionRequest: 'waiting', Elicitation: 'waiting'
  };
  let status = statusByEvent[record.event] || undefined;
  if (record.event === 'Notification') {
    if (record.notificationType === 'quota_auto_resume_stale' || record.notificationType === 'quota_auto_resume_disabled') status = 'limited';
    else if (record.notificationType === 'quota_auto_resume_fired') status = 'running';
  }
  return {
    claudeSessionId: record.sessionId,
    accountId: isUuid(record.accountId) ? record.accountId : null,
    title: record.projectName ? `${record.projectName} (Claude Code)` : 'Claude Code session',
    project: record.projectName || '',
    source: 'hook',
    ...(status ? { status } : {}),
    ...(record.model ? { model: record.model } : {})
  };
}

export class LocalAgent extends EventEmitter {
  constructor({
    backendUrl = defaultBackendUrl(),
    deviceId = '',
    deviceToken = '',
    refreshToken = '',
    name = 'Windows PC',
    accountId = null,
    store,
    sdk,
    WebSocketImpl,
    fetchImpl = globalThis.fetch,
    hooksLogPath = join(defaultStateDir(), 'claude-code-events.jsonl'),
    logger = () => {},
    version = VERSION,
    confirm,
    homedirPath = homedir(),
    localApi = true,
    localApiPort = Number(process.env.RCC_BRIDGE_PORT) || 47631,
    localToken = process.env.RCC_LOCAL_TOKEN || '',
    hookSettingsPath = null
  }) {
    super();
    this.backendUrl = backendUrl.replace(/\/+$/, '');
    this.deviceId = deviceId;
    this.deviceToken = deviceToken;
    this.refreshToken = refreshToken;
    this.name = name;
    this.accountId = accountId;
    this.store = store || new AgentStore();
    this.sdk = sdk; // resolved lazily in start() if undefined
    this.WebSocketImpl = WebSocketImpl;
    this.fetchImpl = fetchImpl;
    this.hooksLogPath = hooksLogPath;
    this.logger = logger;
    this.version = version;
    this.confirm = confirm || (() => true);
    this.homedirPath = homedirPath;
    this.ws = null;
    this.running = false;
    this.reconnectDelay = RECONNECT_MIN;
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
    this.hookTimer = null;
    this.controller = null;
    this.stats = { eventsForwarded: 0, sessionsManaged: 0, questionsAnswered: 0, permissionsDecided: 0, reconnects: 0, lastError: '' };
    this.pendingDecisions = new Map();
    this.bridgeRequests = new Map();
    this.pendingResumePrompts = new Map(); // claudeSessionId -> prompt text (for hook sessions)
    this.autoContinueSettings = null;
    this.localApiEnabled = localApi;
    this.localApiPort = localApiPort;
    this.localToken = localToken;
    this.localApi = null;
    this.hookSettingsPath = hookSettingsPath;
  }

  // ---- persistence ------------------------------------------------------
  async loadState() {
    await this.store.open();
    this.storeOpened = true;
    const saved = await this.store.get('agent');
    if (saved && typeof saved === 'object') {
      this.deviceId = saved.deviceId || this.deviceId;
      this.deviceToken = saved.deviceToken || this.deviceToken;
      this.refreshToken = saved.refreshToken || this.refreshToken;
      this.backendUrl = saved.backendUrl || this.backendUrl;
      this.accountId = saved.accountId || this.accountId;
      this.name = saved.name || this.name;
    }
  }

  async saveState() {
    await this.store.set('agent', {
      backendUrl: this.backendUrl, deviceId: this.deviceId, deviceToken: this.deviceToken,
      refreshToken: this.refreshToken, accountId: this.accountId, name: this.name
    });
  }

  // ---- REST helpers -----------------------------------------------------
  async api(path, { method = 'GET', body, auth = true, headers = {}, retried = false } = {}) {
    const url = `${this.backendUrl}/api/${path.replace(/^\/+/, '')}`;
    const requestHeaders = { 'Content-Type': 'application/json', ...headers };
    if (auth && this.deviceToken) requestHeaders.Authorization = `Bearer ${this.deviceToken}`;
    const response = await this.fetchImpl(url, {
      method, headers: requestHeaders, body: body === undefined ? undefined : JSON.stringify(body)
    });
    if (response.status === 401 && auth && !retried && this.refreshToken && this.deviceId) {
      const refreshed = await this.refreshTokens();
      if (refreshed) return this.api(path, { method, body, auth, headers, retried: true });
    }
    let data = null;
    try { data = await response.json(); } catch { /* empty body */ }
    if (!response.ok) {
      const error = new Error(data?.error || `HTTP ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return data;
  }

  async refreshTokens() {
    try {
      const data = await this.api('device/refresh', {
        method: 'POST', auth: false, body: { deviceId: this.deviceId, refreshToken: this.refreshToken }
      });
      const token = data.accessToken || data.deviceToken;
      if (!token) return false;
      this.deviceToken = token;
      this.refreshToken = data.refreshToken || this.refreshToken;
      await this.saveState();
      return true;
    } catch (error) {
      this.logger(`Token refresh failed: ${error.message}`);
      return false;
    }
  }

  // Claims a one-time pairing code created by the owner dashboard and stores
  // the resulting device credentials locally (0600).
  async pair(code, { name = this.name, kind = 'desktop', accountId = this.accountId } = {}) {
    const data = await this.api('device-pairings/claim', {
      method: 'POST', auth: false, body: { code, name, kind, mode: 'agent' }
    });
    if (!data?.deviceId || !data?.deviceToken) throw new Error('Pairing did not return agent credentials');
    this.deviceId = data.deviceId;
    this.deviceToken = data.deviceToken;
    this.refreshToken = data.refreshToken || '';
    this.name = name;
    this.accountId = accountId;
    await this.saveState();
    return { deviceId: this.deviceId };
  }

  // ---- lifecycle --------------------------------------------------------
  async start() {
    if (this.running) return;
    this.running = true;
    if (!this.storeOpened) await this.loadState();
    if (this.sdk === undefined) {
      try { this.sdk = await loadAgentSdk(); } catch { this.sdk = null; }
    }
    this.controller = new SessionController({
      sdk: this.sdk, accountIdFor: () => this.accountId, logger: this.logger
    });
    this.#wireController();
    this.#startHookTail();
    if (this.localApiEnabled) await this.startLocalApi();
    await this.connect();
    this.#startHeartbeat();
  }

  // Starts the loopback-only HTTP API used by the Claude Code bridge hook and
  // the desktop UI. A port conflict is logged, not fatal: the agent still runs.
  async startLocalApi() {
    if (this.localApi) return this.localApi;
    try {
      const server = new LocalApiServer({ agent: this, port: this.localApiPort, token: this.localToken, logger: this.logger }).start();
      this.localApi = await server;
      this.logger(`Local API listening on 127.0.0.1:${this.localApi.port}`);
    } catch (error) {
      this.localApi = null;
      this.logger(`Local API could not start (port ${this.localApiPort}): ${error.message}`);
    }
    return this.localApi;
  }

  async restartConnection() {
    try { this.ws?.close(1000, 'Reconnecting'); } catch { /* ignore */ }
    if (this.running) this.#scheduleReconnect();
  }

  async stop() {
    this.running = false;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.hookTimer) clearInterval(this.hookTimer);
    this.reconnectTimer = this.heartbeatTimer = this.hookTimer = null;
    try { this.ws?.close(1000, 'Agent stopped'); } catch { /* ignore */ }
    this.ws = null;
    if (this.controller) await this.controller.stopAll().catch(() => {});
    if (this.localApi) { await this.localApi.stop().catch(() => {}); this.localApi = null; }
    await this.store.close().catch(() => {});
    this.storeOpened = false;
  }

  // ---- websocket --------------------------------------------------------
  async connect() {
    if (!this.running) return;
    if (!this.deviceId || !this.deviceToken) {
      this.stats.lastError = 'Agent is not paired. Run: node local-agent/main.js pair <code>';
      this.emit('status', { connected: false, error: this.stats.lastError });
      return;
    }
    let ticket;
    try {
      const data = await this.api('ws-ticket', { method: 'POST', body: {} });
      ticket = data.ticket;
    } catch (error) {
      this.stats.lastError = `Ticket request failed: ${error.message}`;
      this.logger(this.stats.lastError);
      this.#scheduleReconnect();
      return;
    }
    const wsUrl = `${this.backendUrl.replace(/^http/, 'ws')}/ws?ticket=${encodeURIComponent(ticket)}`;
    const WSImpl = this.WebSocketImpl
      || await import('ws').then(mod => mod.default || mod.WebSocket).catch(() => null)
      || globalThis.WebSocket;
    const ws = new WSImpl(wsUrl);
    this.ws = ws;
    let opened = false;
    if (typeof ws.on === 'function') {
      ws.on('open', () => { opened = true; this.#onOpen(ws).catch(error => this.logger(`Agent hello failed: ${error.message}`)); });
      ws.on('message', data => this.#onFrame(ws, data));
      ws.on('close', () => this.#onClose(ws));
      ws.on('error', error => {
        this.stats.lastError = error?.message || 'WebSocket error';
        if (!opened) this.#onClose(ws);
      });
    } else if (typeof ws.addEventListener === 'function') {
      // Browser-compatible WebSocket implementation.
      ws.addEventListener('open', () => { opened = true; this.#onOpen(ws).catch(error => this.logger(`Agent hello failed: ${error.message}`)); });
      ws.addEventListener('message', event => this.#onFrame(ws, event.data));
      ws.addEventListener('close', () => this.#onClose(ws));
      ws.addEventListener('error', () => { if (!opened) this.#onClose(ws); });
    }
  }

  #sendRaw(ws, frame) {
    try {
      const payload = JSON.stringify(frame);
      if (typeof ws.send === 'function') ws.send(payload);
      return true;
    } catch { return false; }
  }

  async #onOpen(ws) {
    if (ws !== this.ws) return;
    this.reconnectDelay = RECONNECT_MIN;
    this.logger('Connected to RCC backend');
    this.emit('status', { connected: true });
    const sessions = this.controller ? this.controller.list() : [];
    let outbox = 0;
    try { outbox = await this.store.outboxSize(); } catch { /* ignore */ }
    this.#sendRaw(ws, {
      type: 'agent.hello', protocol: 1, version: this.version, platform: process.platform,
      capabilities: {
        sdk: Boolean(this.controller?.available()), managedSessions: Boolean(this.controller?.available()),
        hookObserver: true, autoContinue: true, streamDeltas: true, modelSwitch: Boolean(this.controller?.available()),
        effortSwitch: Boolean(this.controller?.available())
      },
      stats: { ...this.stats, outbox, sessions: sessions.length },
      sessions
    });
    this.flushOutbox().catch(error => this.logger(`Outbox flush failed: ${error.message}`));
  }

  async flushOutbox() {
    if (!this.ws) return;
    for (;;) {
      const batch = await this.store.dequeue(50);
      if (!batch.length) break;
      for (const item of batch) {
        if (!this.#sendRaw(this.ws, item.frame)) {
          await this.store.enqueue(item.frame);
          return;
        }
      }
    }
  }

  #onClose(ws) {
    if (ws !== this.ws) return;
    this.ws = null;
    this.emit('status', { connected: false });
    if (this.running) this.#scheduleReconnect();
  }

  #scheduleReconnect() {
    if (this.reconnectTimer || !this.running) return;
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(RECONNECT_MAX, Math.round(this.reconnectDelay * 1.8));
    this.stats.reconnects += 1;
    this.logger(`Reconnecting in ${delay}ms`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch(error => this.logger(`Reconnect failed: ${error.message}`));
    }, delay);
    this.reconnectTimer.unref?.();
  }

  #startHeartbeat() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = setInterval(() => {
      if (this.ws) this.sendFrame({ type: 'agent.heartbeat', stats: { ...this.stats, sessions: this.controller?.list().length || 0 } });
    }, HEARTBEAT_MS);
    this.heartbeatTimer.unref?.();
  }

  // Send a frame immediately, or queue it in the durable outbox when offline.
  sendFrame(frame, { queue = true } = {}) {
    if (this.ws) {
      if (this.#sendRaw(this.ws, frame)) return true;
    }
    if (queue) this.store.enqueue(frame).catch(() => {});
    return false;
  }

  sendNotification({ kind = 'agent', title, body = '', data = {} }) {
    this.sendFrame({ type: 'notification', kind, title, body, data, accountId: this.accountId });
  }

  #onFrame(ws, data) {
    if (ws !== this.ws) return;
    let frame;
    try { frame = JSON.parse(typeof data === 'string' ? data : Buffer.from(data).toString('utf8')); } catch { return; }
    if (!frame || typeof frame !== 'object') return;
    this.emit('frame', frame);
    switch (frame.type) {
      case 'agent.welcome':
        return;
      case 'question.decision': {
        if (this.controller?.resolveQuestion(frame.requestId, { answers: frame.answers || {}, response: frame.response })) {
          this.stats.questionsAnswered += 1;
          this.pendingDecisions.delete(frame.requestId);
          return;
        }
        const bridgeRequest = this.bridgeRequests.get(frame.requestId);
        if (bridgeRequest) {
          let result;
          if (bridgeRequest.hookEventName === 'Elicitation') {
            const action = ['accept', 'decline', 'cancel'].includes(frame.action) ? frame.action : 'accept';
            result = { ok: true, action, content: action === 'accept' ? (frame.answers || {}) : undefined };
          } else {
            result = { ok: true, action: 'answered', answers: frame.answers || {}, response: frame.response || '' };
          }
          this.localApi?.resolveBridge(frame.requestId, result);
          this.stats.questionsAnswered += 1;
        }
        return;
      }
      case 'permission.decision': {
        if (this.controller?.resolvePermission(frame.requestId, { behavior: frame.behavior, scope: frame.scope, message: frame.message })) {
          this.stats.permissionsDecided += 1;
          this.pendingDecisions.delete(frame.requestId);
          return;
        }
        if (this.bridgeRequests.has(frame.requestId)) {
          const result = frame.behavior === 'allow'
            ? { ok: true, action: 'allowed', updatedPermissions: frame.updatedPermissions }
            : { ok: true, action: 'denied', message: frame.message || 'Denied from RCC' };
          this.localApi?.resolveBridge(frame.requestId, result);
          this.stats.permissionsDecided += 1;
        }
        return;
      }
      case 'request.expired':
        if (this.controller?.resolveQuestion(frame.requestId, null)) { /* declined */ }
        if (this.controller?.resolvePermission(frame.requestId, null)) { /* declined */ }
        if (this.bridgeRequests.has(frame.requestId)) {
          this.localApi?.resolveBridge(frame.requestId, { action: 'timeout' });
          this.bridgeRequests.delete(frame.requestId);
        }
        return;
      case 'command':
        this.#handleCommand(frame).catch(error => {
          this.#sendCommandResult(frame.commandId, false, undefined, error.message);
        });
        return;
      default:
        return;
    }
  }

  #sendCommandResult(commandId, ok, result, error) {
    this.sendFrame({ type: 'command.result', commandId, ok, result, error });
  }

  // Command handlers: remote control entry points from web/mobile.
  async #handleCommand(frame) {
    const { commandId, command, payload = {} } = frame;
    try {
      const result = await this.handleCommandDirect(command, payload);
      this.#sendCommandResult(commandId, true, result);
    } catch (error) {
      this.#sendCommandResult(commandId, false, undefined, String(error?.message || error).slice(0, 500));
    }
  }

  async handleCommandDirect(command, payload = {}) {
    {
      if (!this.controller) throw new Error('Session controller is not ready');
      let result;
      switch (command) {
        case 'diagnostics':
          result = {
            version: this.version, platform: process.platform, paired: Boolean(this.deviceId),
            sdkAvailable: this.controller.available(), sessions: this.controller.list(),
            hookLog: this.hooksLogPath, stats: { ...this.stats }, store: this.store.backend
          };
          break;
        case 'session.start': {
          if (!this.controller.available()) throw new Error('Claude Agent SDK is not installed on this PC');
          if (typeof payload.prompt !== 'string' || !payload.prompt.trim()) throw new Error('prompt is required');
          const session = await this.controller.start({
            sessionId: isUuid(payload.sessionId) ? payload.sessionId : randomUUID(),
            accountId: isUuid(payload.accountId) ? payload.accountId : this.accountId,
            cwd: typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : undefined,
            model: typeof payload.model === 'string' ? payload.model : undefined,
            effort: typeof payload.effort === 'string' ? payload.effort : undefined,
            permissionMode: typeof payload.permissionMode === 'string' ? payload.permissionMode : undefined,
            title: typeof payload.title === 'string' ? payload.title.slice(0, 150) : '',
            prompt: payload.prompt
          });
          result = session;
          break;
        }
        case 'session.prompt': {
          const session = this.#resolveSession(payload);
          if (!session) throw new Error('Managed session not found (external Claude Code sessions cannot receive prompts)');
          const text = typeof payload.text === 'string' ? payload.text : payload.prompt;
          if (typeof text !== 'string' || !text.trim()) throw new Error('text is required');
          result = this.controller.send(session.id, text);
          break;
        }
        case 'session.resume': {
          const claudeSessionId = payload.claudeSessionId;
          if (!isSafeId(claudeSessionId)) throw new Error('claudeSessionId is required');
          if (isUuid(payload.jobId)) {
            const already = await this.store.markJobProcessed(payload.jobId);
            if (already) { result = { skipped: true, reason: 'duplicate auto-continue job' }; break; }
          }
          const prompt = typeof payload.prompt === 'string' && payload.prompt.trim() ? payload.prompt : 'Continue';
          const existing = this.controller.list().find(item => item.claudeSessionId === claudeSessionId);
          if (!existing) {
            // External (hook-observed) Claude Code session: RCC cannot inject a
            // new turn into the terminal. Stage the prompt so the bridge adds it
            // as additionalContext on the next prompt for this exact session.
            this.pendingResumePrompts.set(claudeSessionId, prompt);
            result = { staged: true, claudeSessionId, reason: 'external session — prompt will be attached to the next UserPromptSubmit via the Claude Code bridge' };
            break;
          }
          const session = await this.controller.resume({
            sessionId: existing?.id,
            claudeSessionId,
            accountId: isUuid(payload.accountId) ? payload.accountId : this.accountId,
            cwd: typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : existing?.cwd,
            model: typeof payload.model === 'string' && payload.model ? payload.model : existing?.model,
            effort: typeof payload.effort === 'string' && payload.effort ? payload.effort : existing?.effort,
            prompt,
            autoContinue: Boolean(payload.autoContinue),
            jobId: isUuid(payload.jobId) ? payload.jobId : null
          });
          result = session;
          break;
        }
        case 'session.interrupt': {
          const session = this.#resolveSession(payload);
          if (!session) throw new Error('Managed session not found');
          result = await this.controller.interrupt(session.id);
          break;
        }
        case 'session.stop': {
          const session = this.#resolveSession(payload);
          if (!session) throw new Error('Managed session not found');
          await this.controller.stop(session.id);
          result = { stopped: true };
          break;
        }
        case 'session.setModel': {
          const session = this.#resolveSession(payload);
          if (!session) throw new Error('Managed session not found');
          result = await this.controller.setModel(session.id, payload.model);
          break;
        }
        case 'session.setEffort': {
          const session = this.#resolveSession(payload);
          if (!session) throw new Error('Managed session not found');
          result = await this.controller.setEffort(session.id, payload.effort || '');
          break;
        }
        case 'session.setPermissionMode': {
          const session = this.#resolveSession(payload);
          if (!session) throw new Error('Managed session not found');
          result = await this.controller.setPermissionMode(session.id, payload.mode);
          break;
        }
        case 'session.listModels': {
          const session = this.#resolveSession(payload);
          if (!session) throw new Error('Managed session not found');
          result = { models: await this.controller.supportedModels(session.id) };
          break;
        }
        default:
          throw new Error(`Unknown command: ${command}`);
      }
      return result;
    }
  }

  // ---- local desktop UI helpers ------------------------------------------
  async listAccounts() {
    await this.#ensureStore();
    const accounts = (await this.store.get('local_accounts')) || [];
    return Array.isArray(accounts) ? accounts : [];
  }

  async createAccount({ name, platform = 'code', profile = '' } = {}) {
    const cleanName = typeof name === 'string' ? name.trim() : '';
    if (!cleanName || cleanName.length > 100 || /[\u0000-\u001f\u007f]/.test(cleanName)) throw new Error('Account name must be 1–100 printable characters');
    if (!['code', 'website', 'desktop'].includes(platform)) throw new Error('Unsupported platform');
    const cleanProfile = typeof profile === 'string' ? profile.trim().slice(0, 150) : '';
    const accounts = await this.listAccounts();
    const account = { id: randomUUID(), name: cleanName, platform, profile: cleanProfile, createdAt: new Date().toISOString() };
    accounts.push(account);
    await this.store.set('local_accounts', accounts);
    return account;
  }

  async deleteAccount(id) {
    const accounts = await this.listAccounts();
    const next = accounts.filter(account => account.id !== id);
    if (next.length === accounts.length) return false;
    await this.store.set('local_accounts', next);
    return true;
  }

  async hookDiagnose(accountId) {
    if (!isUuid(accountId)) throw new Error('A valid account UUID is required');
    return diagnoseHooks({ accountId, settingsPath: this.hookSettingsPath || defaultSettingsPath(), runCli: false });
  }

  async hookInstall({ accountId, mode = 'observe', settingsPath, bridge } = {}) {
    if (!isUuid(accountId)) throw new Error('A valid account UUID is required');
    return installHooksForAccount({ accountId, settingsPath: settingsPath || this.hookSettingsPath || defaultSettingsPath(), mode, bridge: Boolean(bridge) });
  }

  async hookRemove({ accountId, mode = 'all', settingsPath } = {}) {
    if (!isUuid(accountId)) throw new Error('A valid account UUID is required');
    return removeHooksForAccount({ accountId, settingsPath: settingsPath || this.hookSettingsPath || defaultSettingsPath(), mode });
  }

  async setAutoContinue(settings) {
    this.autoContinueSettings = { ...(this.autoContinueSettings || {}), ...(settings || {}) };
    await this.#ensureStore();
    await this.store.set('auto_continue', this.autoContinueSettings);
    return this.autoContinueSettings;
  }

  // Emergency stop: stop accepting new work, close Claude SDK sessions (which
  // interrupts their agent loop), disconnect the relay, and leave the process.
  async emergencyStop() {
    this.stats.lastError = 'Emergency stop requested';
    try { await this.controller?.stopAll(); } catch { /* ignore */ }
    try { await this.stop(); } catch { /* ignore */ }
    if (this.onEmergencyStop) this.onEmergencyStop();
    else process.exit(0);
  }

  async #ensureStore() {
    if (!this.storeOpened) await this.loadState();
  }

  // Returns and clears a staged resume prompt for an external session.
  takeResumePrompt(claudeSessionId) {
    if (!this.pendingResumePrompts.has(claudeSessionId)) return null;
    const prompt = this.pendingResumePrompts.get(claudeSessionId);
    this.pendingResumePrompts.delete(claudeSessionId);
    return prompt;
  }

  #resolveSession(payload) {
    if (!this.controller) return null;
    if (isUuid(payload.sessionId)) {
      const byId = this.controller.sessions.get(payload.sessionId);
      if (byId) return byId;
    }
    if (isSafeId(payload.claudeSessionId)) {
      const byClaude = this.controller.byClaudeId.get(payload.claudeSessionId);
      if (byClaude) return byClaude;
    }
    return null;
  }

  // ---- SessionController event wiring -----------------------------------
  #wireController() {
    const controller = this.controller;
    const sessionFrame = session => ({
      type: 'session.updated',
      session: {
        claudeSessionId: session.claudeSessionId || session.id, accountId: session.accountId,
        title: session.title || (session.project ? `${session.project} (RCC managed)` : 'RCC managed session'),
        project: session.project, cwd: session.cwd, source: 'sdk', status: session.status,
        model: session.model, effort: session.effort, permissionMode: session.permissionMode,
        costUsd: session.costUsd, numTurns: session.numTurns, lastError: session.lastError,
        meta: { rccSessionId: session.id, managed: true }
      }
    });
    const lastStatus = new Map();
    controller.on('session', session => {
      const key = `${session.status}:${session.claudeSessionId}:${session.model}:${session.effort}:${session.numTurns}:${session.costUsd}:${session.lastError}`;
      if (lastStatus.get(session.id) === key) return;
      lastStatus.set(session.id, key);
      if (session.claudeSessionId) this.sendFrame(sessionFrame(session));
    });
    controller.on('question.request', payload => {
      this.stats.lastQuestionAt = new Date().toISOString();
      this.sendFrame({
        type: 'question.request', requestId: payload.requestId, claudeSessionId: payload.claudeSessionId || '',
        toolUseId: payload.toolUseId, kind: payload.kind, accountId: this.accountId,
        questions: payload.questions, timeoutSeconds: payload.timeoutSeconds || 300
      });
      this.emit('question', payload);
    });
    controller.on('permission.request', payload => {
      this.stats.lastPermissionAt = new Date().toISOString();
      this.sendFrame({
        type: 'permission.request', requestId: payload.requestId, claudeSessionId: payload.claudeSessionId || '',
        toolUseId: payload.toolUseId, toolName: payload.toolName, summary: payload.summary,
        risk: payload.risk, suggestions: payload.suggestions, toolInput: payload.toolInput || undefined,
        accountId: this.accountId, timeoutSeconds: payload.timeoutSeconds || 300
      });
      this.emit('permission', payload);
    });
    controller.on('request.cancelled', payload => {
      this.sendFrame({ type: 'request.cancelled', requestId: payload.requestId });
    });
    controller.on('rate_limit', info => {
      this.sendFrame({
        type: 'usage.event', kind: info.status === 'rejected' ? 'limit' : 'usage', status: info.status,
        resetsAt: info.resetsAt, rateLimitType: info.rateLimitType, utilization: info.utilization,
        claudeSessionId: info.claudeSessionId || '', accountId: info.accountId || this.accountId
      });
    });
    controller.on('result', info => {
      if (!info.success) {
        this.sendFrame({
          type: 'event', eventId: randomUUID(),
          event: { claudeSessionId: info.claudeSessionId || '', event: 'StopFailure', receivedAt: new Date().toISOString() },
          payload: { source: 'sdk', subtype: info.subtype || '', errors: (info.errors || []).slice(0, 3) }
        });
      }
    });
    controller.on('assistant', info => {
      this.sendFrame({
        type: 'event', eventId: randomUUID(),
        event: { claudeSessionId: info.claudeSessionId || '', event: 'AssistantMessage', receivedAt: new Date().toISOString() },
        payload: { source: 'sdk', text: info.text.slice(0, 2000) }
      });
    });
    controller.on('error', info => {
      this.logger(`Session error: ${info.error}`);
    });
  }

  // ---- local hook observer tail ------------------------------------------
  #startHookTail() {
    if (this.hookTimer) clearInterval(this.hookTimer);
    this.pollHookLog().catch(() => {});
    this.hookTimer = setInterval(() => { this.pollHookLog().catch(() => {}); }, 2000);
    this.hookTimer.unref?.();
  }

  // Reads new lines appended to ~/.rcc/claude-code-events.jsonl by the
  // opt-in observer hook and forwards them. Metadata only: the hook never
  // stores prompt text, commands, or file contents.
  async pollHookLog() {
    let info;
    try { info = await stat(this.hooksLogPath); } catch { return 0; }
    let offset = (await this.store.get('hookOffset')) || 0;
    if (info.size < offset) offset = 0; // log rotated
    if (info.size === offset) return 0;
    const handle = await readFile(this.hooksLogPath);
    const chunk = handle.subarray(offset).toString('utf8');
    const lines = chunk.split('\n').filter(Boolean);
    let forwarded = 0;
    for (const line of lines) {
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      if (!record || typeof record !== 'object' || !isSafeId(record.sessionId)) continue;
      const session = hookRecordToSession(record);
      if (session) this.sendFrame({ type: 'session.updated', session: { ...session, accountId: session.accountId || this.accountId } });
      this.sendFrame({ type: 'event', eventId: isSafeId(record.eventId) ? record.eventId : randomUUID(), event: record, payload: { source: 'hook' } });
      forwarded += 1;
      this.stats.eventsForwarded += 1;
    }
    await this.store.set('hookOffset', info.size);
    return forwarded;
  }
}

// ---- CLI ---------------------------------------------------------------------
function parseArgs(argv) {
  const [command, ...rest] = argv;
  const flags = {};
  const positional = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i].startsWith('--')) {
      const key = rest[i].slice(2);
      const value = rest[i + 1] && !rest[i + 1].startsWith('--') ? rest[++i] : true;
      flags[key] = value;
    } else positional.push(rest[i]);
  }
  return { command, flags, positional };
}

async function runCli() {
  const { command = 'run', flags, positional } = parseArgs(process.argv.slice(2));
  // Hook entry points used when the agent is packaged as a single executable
  // (Claude Code hooks then call `rcc-agent hook-bridge <accountId>`).
  if (command === 'hook-observer' || command === 'hook-bridge') {
    const { runObserverCli } = await import('../integration/claude-code/receive.js');
    const { runBridgeCli } = await import('../integration/claude-code/receiver-bridge.js');
    if (command === 'hook-observer') await runObserverCli(positional);
    else await runBridgeCli(positional);
    process.exitCode = 0;
    return;
  }
  if (command === '--help' || command === 'help') {
    console.log(`RCC local agent ${VERSION}

Usage:
  node local-agent/main.js pair <CODE> [--backend URL] [--name "My PC"] [--account UUID]
  node local-agent/main.js run  [--backend URL]
  node local-agent/main.js status

Pairing codes are created in the RCC web dashboard (Devices -> Pair desktop agent)
and expire after five minutes.`);
    return;
  }
  const store = new AgentStore({ dir: flags['state-dir'] || defaultStateDir() });
  // When packaged as a single executable the hooks point at this binary.
  if (!process.env.RCC_BUNDLED_AGENT && import.meta.url === 'file:///rcc/') {
    process.env.RCC_BUNDLED_AGENT = process.execPath;
  }
  const agent = new LocalAgent({
    backendUrl: flags.backend || defaultBackendUrl(),
    store,
    localApiPort: Number(flags['bridge-port'] || process.env.RCC_BRIDGE_PORT) || 47631,
    localToken: flags['local-token'] || process.env.RCC_LOCAL_TOKEN || '',
    hookSettingsPath: flags['settings-path'] || undefined,
    logger: message => console.log(`[${new Date().toISOString()}] ${message}`)
  });
  await agent.loadState();
  if (flags.backend) agent.backendUrl = flags.backend.replace(/\/+$/, '');
  if (command === 'pair') {
    const code = positional[0];
    if (!code) { console.error('Pairing code required'); process.exit(1); }
    const result = await agent.pair(code, {
      name: flags.name || agent.name,
      kind: flags.kind || 'desktop',
      accountId: flags.account || null
    });
    console.log(`Paired as device ${result.deviceId}. Credentials stored in ${store.dir} (mode 0600).`);
    console.log('Start the agent with: node local-agent/main.js run');
    await agent.store.close();
    return;
  }
  if (command === 'status') {
    console.log(JSON.stringify({
      backendUrl: agent.backendUrl, paired: Boolean(agent.deviceId), name: agent.name,
      stateDir: store.dir, store: store.backend, hookLog: agent.hooksLogPath
    }, null, 2));
    await agent.store.close();
    return;
  }
  if (command !== 'run') { console.error(`Unknown command: ${command}`); process.exit(1); }
  process.on('SIGINT', async () => { await agent.stop(); process.exit(0); });
  process.on('SIGTERM', async () => { await agent.stop(); process.exit(0); });
  await agent.start();
  if (!agent.deviceId) {
    console.error('This PC is not paired yet. Run: node local-agent/main.js pair <CODE> --backend URL');
    process.exit(2);
  }
  console.log(`RCC local agent ${VERSION} running -> ${agent.backendUrl} (device ${agent.deviceId})`);
}

// Direct CLI invocation OR single-executable (SEA) build where argv[1] is the
// executable itself and import.meta.url is a synthetic file:///rcc/ URL.
const isSeaLiteral = import.meta.url === 'file:///rcc/';
const isDirectCli = isSeaLiteral || (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href);
if (isDirectCli && process.argv[1]) {
  runCli().catch(error => { console.error(`RCC agent error: ${error.message}`); process.exit(1); });
}
