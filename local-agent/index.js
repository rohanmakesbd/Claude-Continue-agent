// RCC Local Background Agent (Master Plan §4A, roadmap step 2).
// Runs on the Windows PC (or anywhere Claude Code runs):
//   * connects to the Secure Relay with a device token (auto-reconnect)
//   * hosts Managed Sessions (Agent SDK / CLI / mock adapters)
//   * runs the Auto-Continue engine (verify reset -> resume, no duplicates)
//   * ingests Claude Code hook events (local observer) and forwards them
//   * exposes a localhost HTTP API for the Tauri shell / desktop UI
//   * persists sessions, queue and resume ledger in SQLite (state recovery)

import http from 'node:http';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { RelayClient } from './relay-client.js';
import { openState } from './state.js';
import { ManagedSessionManager } from '../integration/claude-code/managed-session.js';
import { AutoContinueEngine } from '../integration/claude-code/auto-continue.js';
import { MSG } from '../shared/contract.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_CONFIG_PATHS = [
  process.env.RCC_AGENT_CONFIG,
  join(__dirname, 'config.json'),
  join(process.env.HOME || process.env.USERPROFILE || '.', '.rcc', 'config.json'),
].filter(Boolean);

async function loadConfig() {
  for (const p of DEFAULT_CONFIG_PATHS) {
    if (existsSync(p)) {
      const raw = JSON.parse(await readFile(p, 'utf8'));
      return { config: raw, path: p };
    }
  }
  throw new Error(`Agent config not found. Run: node local-agent/pair.js --url <relay> --code <pairing-code> (looked in: ${DEFAULT_CONFIG_PATHS.join(', ')})`);
}

export async function createAgent(overrides = {}) {
  const { config: loaded, path: configPath } = overrides.config ? { config: overrides.config, path: overrides.configPath || 'inline' } : await loadConfig();
  const config = {
    httpPort: 39217,
    defaultAdapter: 'sdk',
    statePath: './data/agent-state.sqlite',
    ...loaded,
    ...overrides,
  };
  if (!config.relayUrl) throw new Error('config.relayUrl required (e.g. https://relay.example or http://localhost:3000)');
  if (!config.accessToken) throw new Error('config.accessToken required — pair first with local-agent/pair.js');

  const state = openState(config.statePath);
  const wsUrl = config.relayUrl.replace(/^http/, 'ws').replace(/\/$/, '') + '/ws';
  const httpBase = config.relayUrl.replace(/\/$/, '');

  // ---------- adapters ----------
  const adapterCache = new Map();
  async function createAdapter(kind) {
    if (adapterCache.has(kind)) return adapterCache.get(kind);
    let adapter;
    if (kind === 'sdk') {
      const { SdkAdapter } = await import('../integration/claude-code/adapters/sdk.js');
      adapter = new SdkAdapter({ manager });
    } else if (kind === 'cli') {
      const { CliAdapter } = await import('../integration/claude-code/adapters/cli.js');
      adapter = new CliAdapter({ manager });
    } else {
      const { MockAdapter } = await import('../integration/claude-code/adapters/mock.js');
      adapter = new MockAdapter({ manager, script: config.mockScript || {} });
    }
    adapterCache.set(kind, adapter);
    return adapter;
  }

  // ---------- relay client ----------
  const relay = new RelayClient({
    url: wsUrl,
    accessToken: config.accessToken,
    refreshToken: config.refreshToken,
    state,
    onStatus: (s) => {
      status.relay = s.state;
      if (s.state === 'connected') restoreFromServerPending?.();
    },
    onRefresh: async () => {
      const r = await fetch(`${httpBase}/api/auth/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: config.refreshToken }),
      });
      if (!r.ok) throw new Error(`refresh failed: ${r.status}`);
      const j = await r.json();
      config.accessToken = j.accessToken;
      config.refreshToken = j.refreshToken;
      if (configPath !== 'inline') await saveConfig(configPath, config);
      return j;
    },
    onMessage: (msg) => handleRelay(msg).catch((e) => console.error('[agent] relay handler:', e)),
  });

  const status = { relay: 'init', startedAt: Date.now() };

  // ---------- bridges (manager -> relay) ----------
  const bridges = {
    async askQuestion(payload) {
      await relay.send(MSG.AGENT_QUESTION, payload);
    },
    async requestPermission(payload) {
      await relay.send(MSG.AGENT_PERMISSION, payload);
    },
    async reportStatus(payload) {
      state.saveSession({ ...payload, adapterKind: undefined, lastEventAt: Date.now() });
      await relay.send(MSG.AGENT_STATUS, payload).catch(() => { /* offline queue inside send */ });
    },
    async reportEvent(payload) {
      const msg = { kind: payload.kind, accountId: payload.accountId, sessionId: payload.sessionId, detail: payload.detail || {}, title: payload.title, error: payload.error };
      await relay.send(MSG.AGENT_EVENT, msg, { expectAck: false });
    },
  };

  const manager = new ManagedSessionManager({
    createAdapter: (kind) => createAdapter(kind),
    bridges,
    config: {
      defaultAdapter: config.defaultAdapter,
      defaultModel: config.defaultModel || null,
      defaultEffort: config.defaultEffort || null,
      accounts: config.accounts || [],
      permissionTimeoutMs: config.permissionTimeoutMs,
      questionTimeoutMs: config.questionTimeoutMs,
    },
  });

  // ---------- auto-continue engine ----------
  const engine = new AutoContinueEngine({
    manager,
    onEvent: async (payload) => {
      await relay.send(MSG.AGENT_EVENT, payload, { expectAck: false });
    },
    report: async (payload) => {
      state.upsertResume({ key: payload.idempotencyKey, accountId: payload.accountId, sessionId: payload.sessionId, status: payload.status, detail: payload });
      await relay.send(MSG.AGENT_RESUME_RESULT, payload, { expectAck: false });
    },
    config: {
      backoffMs: config.resumeBackoffMs,
      maxAttempts: config.resumeMaxAttempts,
      recheckEnabled: config.resumeRecheck !== false,
    },
  });

  // manager events -> relay + engine
  manager.on('limit', (e) => {
    engine.onLimit(e).catch((err) => console.error('[agent] onLimit:', err.message));
  });
  manager.on('status', (p) => { state.saveSession({ ...p, lastEventAt: Date.now() }); });
  manager.on('session_started', (p) => {
    const r = manager.get(p.sessionId);
    if (r) state.saveSession({ ...p, status: r.status, title: r.title, model: r.model, effort: r.effort, adapterKind: r.adapterKind, startedAt: r.startedAt });
  });

  // ---------- relay message routing ----------
  async function handleRelay(msg) {
    const p = msg.payload || {};
    switch (msg.type) {
      case MSG.RELAY_QUESTION:
        await manager.answerQuestion({ questionId: p.questionId, selectedOptions: p.selectedOptions, freeText: p.freeText });
        break;
      case MSG.RELAY_PERMISSION:
        if (p.permissionId) await manager.decidePermission({ permissionId: p.permissionId, decision: p.decision });
        break;
      case MSG.RELAY_RESUME:
        await engine.onResumeRequest({ accountId: p.accountId, sessionId: p.sessionId, idempotencyKey: p.idempotencyKey, trigger: p.trigger });
        break;
      case MSG.RELAY_COMMAND:
        await handleCommand(p);
        break;
      case MSG.RELAY_WELCOME:
        break;
      default:
        break;
    }
  }

  async function handleCommand(p) {
    switch (p.command) {
      case 'apply_model_effort': {
        const res = await manager.applyModelEffort({ sessionId: p.sessionId, model: p.model, effort: p.effort });
        await bridges.reportEvent({ kind: 'model_effort_result', accountId: p.accountId, sessionId: p.sessionId, detail: res });
        break;
      }
      case 'pause':
        manager.stopSession(p.sessionId, 'paused_by_remote');
        break;
      case 'stop':
        manager.stopSession(p.sessionId, 'stopped_by_remote');
        break;
      case 'continue':
      case 'resume':
        await engine.onResumeRequest({
          accountId: p.accountId, sessionId: p.sessionId,
          idempotencyKey: p.idempotencyKey || `cmd:${p.accountId}:${p.sessionId}:${Date.now()}`,
          trigger: 'command',
        });
        break;
      case 'emergency_stop': {
        const n = manager.stopAll('emergency_stop');
        await bridges.reportEvent({ kind: 'emergency_stop', accountId: p.accountId, sessionId: p.sessionId, detail: { stopped: n } });
        break;
      }
      default:
        console.warn('[agent] unknown command:', p.command);
    }
  }

  // ---------- restore state after restart ----------
  let restoreFromServerPending = null;
  async function restoreLocalState() {
    const sessions = state.listSessions();
    for (const s of sessions) {
      if (s.status === 'completed' || s.status === 'failed') continue;
      await manager.rebind({
        sessionId: s.sessionId, accountId: s.accountId, status: s.status,
        title: s.title, model: s.model, effort: s.effort,
        adapterKind: s.adapterKind || config.defaultAdapter, startedAt: s.startedAt,
      });
    }
    const attempts = state.listResume();
    const n = engine.restore(attempts);
    return { sessions: sessions.length, resumedAttempts: n };
  }

  // ---------- localhost HTTP control (Tauri shell / desktop UI / hooks) ----------
  const hooksIngest = [];
  function createHttpServer() {
    const server = http.createServer(async (req, res) => {
      // Localhost-only control plane. Optional shared token for safety.
      if (req.socket.remoteAddress !== '127.0.0.1' && req.socket.remoteAddress !== '::1') {
        res.writeHead(403).end(JSON.stringify({ error: 'localhost only' }));
        return;
      }
      if (config.localToken && req.headers['x-rcc-token'] !== config.localToken) {
        res.writeHead(401).end(JSON.stringify({ error: 'bad local token' }));
        return;
      }
      const url = new URL(req.url, 'http://localhost');
      let body = '';
      for await (const chunk of req) body += chunk;
      let json = {};
      try { json = body ? JSON.parse(body) : {}; } catch { /* empty */ }
      const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

      try {
        if (req.method === 'GET' && url.pathname === '/health') {
          return send(200, { ok: true, relay: status.relay, sessions: manager.listSessions().length, queue: state.queueSize() });
        }
        if (req.method === 'GET' && url.pathname === '/status') {
          return send(200, {
            relay: status.relay, startedAt: status.startedAt,
            sessions: manager.listSessions(), resumeLedger: state.listResume(),
            queue: state.queueSize(), pendingQuestions: manager.pendingQuestions.size,
            pendingPermissions: manager.pendingPermissions.size,
          });
        }
        if (req.method === 'POST' && url.pathname === '/session/start') {
          const r = await manager.startSession({
            accountId: json.accountId, prompt: json.prompt, cwd: json.cwd,
            model: json.model, effort: json.effort, title: json.title,
            adapterKind: json.adapter,
          });
          return send(201, r);
        }
        if (req.method === 'POST' && url.pathname === '/session/resume') {
          const r = await engine.onResumeRequest({
            accountId: json.accountId, sessionId: json.sessionId,
            idempotencyKey: json.idempotencyKey || `local:${json.accountId}:${json.sessionId}:${Date.now()}`,
            trigger: 'local_http',
          });
          return send(200, r);
        }
        if (req.method === 'POST' && url.pathname === '/session/stop') {
          return send(200, { ok: manager.stopSession(json.sessionId, json.reason || 'stopped_locally') });
        }
        if (req.method === 'POST' && url.pathname === '/session/stop-all') {
          const n = manager.stopAll(json.reason || 'stopped_locally');
          return send(200, { ok: true, stopped: n });
        }
        if (req.method === 'POST' && url.pathname === '/session/answer') {
          return send(200, await manager.answerQuestion(json));
        }
        if (req.method === 'POST' && url.pathname === '/session/decision') {
          return send(200, await manager.decidePermission(json));
        }
        if (req.method === 'POST' && url.pathname === '/model-effort') {
          return send(200, await manager.applyModelEffort(json));
        }
        // Claude Code hook ingest (from integration/claude-code/receive.js)
        if (req.method === 'POST' && url.pathname === '/event') {
          hooksIngest.push({ ...json, receivedAt: Date.now() });
          if (hooksIngest.length > 500) hooksIngest.splice(0, hooksIngest.length - 500);
          await bridges.reportEvent({
            kind: 'hook_event', accountId: json.accountId, sessionId: json.sessionId,
            detail: { event: json.event, source: 'claude-code-hook' },
          }).catch(() => {});
          return send(202, { ok: true });
        }
        if (req.method === 'GET' && url.pathname === '/events') {
          return send(200, { events: hooksIngest.slice(-100) });
        }
        send(404, { error: 'not found' });
      } catch (err) {
        send(err.statusCode || 500, { error: err.message });
      }
    });
    return server;
  }

  let httpServer = null;

  return {
    config, state, manager, engine, relay, status,
    async start() {
      const restored = await restoreLocalState();
      relay.connect();
      httpServer = createHttpServer();
      await new Promise((resolve) => httpServer.listen(config.httpPort, '127.0.0.1', resolve));
      console.log(`[agent] local control on http://127.0.0.1:${config.httpPort} | relay ${wsUrl} | restored ${restored.sessions} sessions`);
      return { ...restored, controlPort: config.httpPort };
    },
    async stop() {
      engine.shutdown();
      relay.close();
      await new Promise((resolve) => httpServer?.close(resolve));
      state.close();
    },
    // exposed for tests
    handleRelay, handleCommand,
  };
}

async function saveConfig(path, config) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(config, null, 2), { mode: 0o600 });
}

// CLI entry: node local-agent/index.js
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const agent = await createAgent();
  await agent.start();
  const shutdown = async () => { await agent.stop(); process.exit(0); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
