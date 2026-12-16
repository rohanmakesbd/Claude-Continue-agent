import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, normalize, extname, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.webmanifest': 'application/manifest+json'
};
const MAX_BODY = 1024 * 1024;

// Local-only HTTP API used by:
//  - the Claude Code bridge hook (127.0.0.1 only)
//  - the desktop UI (via Tauri's Rust proxy)
// It binds 127.0.0.1 and rejects any request whose Host is not loopback, and
// any state-changing request that carries a non-loopback Origin (DNS rebinding
// protection). The optional RCC_LOCAL_TOKEN adds a shared-secret header.
export class LocalApiServer {
  constructor({ agent, port = 47631, host = '127.0.0.1', token = '', uiRoot, bridgeTimeoutMs = (Number(process.env.RCC_BRIDGE_TIMEOUT) || 300) * 1000, fetchImpl = globalThis.fetch, logger = () => {} }) {
    this.agent = agent;
    this.port = port;
    this.host = host;
    this.token = token;
    this.uiRoot = uiRoot || fileURLToPath(new URL('../desktop-ui/', import.meta.url));
    this.bridgeTimeoutMs = bridgeTimeoutMs;
    this.fetchImpl = fetchImpl;
    this.logger = logger;
    this.server = null;
    this.pending = new Map(); // requestId -> { resolve, timer }
  }

  allowedHost(hostHeader) {
    if (!hostHeader) return false;
    const host = hostHeader.toLowerCase();
    // Only loopback hostnames are accepted. A Host like evil.example.com:47631
    // must fail (DNS rebinding), and IPv6 loopback [::1] is tolerated.
    return host === `127.0.0.1:${this.port}` || host === `localhost:${this.port}` || host === '127.0.0.1' || host === 'localhost'
      || host === `[::1]:${this.port}` || host === '[::1]';
  }

  allowedOrigin(origin) {
    if (!origin) return true;
    try {
      const url = new URL(origin);
      return ['127.0.0.1', 'localhost'].includes(url.hostname);
    } catch { return false; }
  }

  async start() {
    if (this.server) return this;
    this.server = createServer((req, res) => {
      this.#handle(req, res).catch(error => {
        this.logger(`Local API error: ${error.message}`);
        if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Local API error' }));
      });
    });
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, this.host, () => { this.server.off('error', reject); resolve(); });
      this.server.on('error', () => {});
    });
    const address = this.server.address();
    if (address && typeof address === 'object') this.port = address.port;
    return this;
  }

  async stop() {
    for (const { resolve, timer } of this.pending.values()) { clearTimeout(timer); resolve({ action: 'unavailable' }); }
    this.pending.clear();
    if (!this.server) return;
    await new Promise(resolve => this.server.close(() => resolve()));
    this.server = null;
  }

  async #readBody(req) {
    let size = 0; const chunks = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY) return null;
      chunks.push(chunk);
    }
    if (!chunks.length) return {};
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return null; }
  }

  #json(res, status, data) {
    const body = Buffer.from(JSON.stringify(data ?? null), 'utf8');
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length, 'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer'
    });
    res.end(body);
  }

  #tokenOk(req) {
    if (!this.token) return true;
    return req.headers['x-rcc-local-token'] === this.token;
  }

  async #handle(req, res) {
    if (!this.allowedHost(req.headers.host)) return this.#json(res, 403, { error: 'Host rejected' });
    const url = new URL(req.url, `http://${req.headers.host}`);
    const path = url.pathname;
    if (path.startsWith('/local/') || path.startsWith('/api/')) {
      if (!['GET', 'HEAD'].includes(req.method) && !this.allowedOrigin(req.headers.origin)) return this.#json(res, 403, { error: 'Origin rejected' });
      if (!this.#tokenOk(req)) return this.#json(res, 401, { error: 'Local token required' });
    }
    const agent = this.agent;

    if (path === '/local/status' && req.method === 'GET') {
      return this.#json(res, 200, await this.#status());
    }

    // ---- bridge: request that needs a human decision --------------------
    if (path === '/local/request' && req.method === 'POST') {
      const body = await this.#readBody(req);
      if (!body || typeof body !== 'object') return this.#json(res, 400, { error: 'Invalid body' });
      return this.#json(res, 200, await this.#bridgeRequest(body));
    }

    // ---- bridge: metadata-only event forwarding --------------------------
    if (path === '/local/event' && req.method === 'POST') {
      const body = await this.#readBody(req);
      if (!body || !body.event) return this.#json(res, 400, { error: 'Invalid event' });
      agent.sendFrame({ type: 'event', eventId: body.event.eventId || randomUUID(), event: body.event, payload: { source: 'hook' } });
      if (body.event.sessionId) {
        agent.sendFrame({
          type: 'session.updated',
          session: {
            claudeSessionId: body.event.sessionId, accountId: body.accountId || agent.accountId,
            source: 'hook', project: body.event.projectName || '',
            title: body.event.projectName ? `${body.event.projectName} (Claude Code)` : 'Claude Code session',
            status: body.event.event === 'Stop' ? 'completed' : body.event.event === 'PermissionRequest' ? 'waiting' : 'running',
            ...(body.event.model ? { model: body.event.model } : {})
          }
        });
      }
      return this.#json(res, 200, { ok: true });
    }

    // ---- desktop UI API (proxied by the Rust shell with a token) ---------
    if (path === '/api/local/status' && req.method === 'GET') return this.#json(res, 200, await this.#status());
    if (path === '/api/local/config' && req.method === 'POST') {
      const body = await this.#readBody(req);
      if (!body || typeof body !== 'object') return this.#json(res, 400, { error: 'Invalid body' });
      return this.#json(res, 200, await this.#configure(body));
    }
    if (path.startsWith('/api/local/decision/') && req.method === 'POST') {
      const requestId = path.split('/')[4];
      const body = await this.#readBody(req);
      if (!body) return this.#json(res, 400, { error: 'Invalid body' });
      const ok = this.#resolveLocal(requestId, body);
      return this.#json(res, ok ? 200 : 404, ok ? { ok: true } : { error: 'Request not pending' });
    }
    if (path === '/api/agent/command' && req.method === 'POST') {
      const body = await this.#readBody(req);
      if (!body || typeof body.command !== 'string') return this.#json(res, 400, { error: 'Invalid command' });
      try {
        const result = await agent.handleCommandDirect(body.command, body.payload || {});
        return this.#json(res, 200, { ok: true, result });
      } catch (error) { return this.#json(res, 400, { error: error.message }); }
    }
    if (path === '/api/accounts' && req.method === 'GET') return this.#json(res, 200, { accounts: await agent.listAccounts() });
    if (path === '/api/accounts' && req.method === 'POST') {
      const body = await this.#readBody(req);
      try { return this.#json(res, 201, await agent.createAccount(body || {})); }
      catch (error) { return this.#json(res, 400, { error: error.message }); }
    }
    if (path.startsWith('/api/accounts/') && req.method === 'DELETE') {
      const id = path.split('/')[3];
      return this.#json(res, 200, { ok: await agent.deleteAccount(id) });
    }
    if (path === '/api/hooks/diagnose' && req.method === 'POST') {
      const body = await this.#readBody(req);
      try { return this.#json(res, 200, await agent.hookDiagnose(body?.accountId)); }
      catch (error) { return this.#json(res, 400, { error: error.message }); }
    }
    if (path === '/api/hooks/install' && req.method === 'POST') {
      const body = await this.#readBody(req);
      try { return this.#json(res, 200, await agent.hookInstall(body || {})); }
      catch (error) { return this.#json(res, 400, { error: error.message }); }
    }
    if (path === '/api/hooks/remove' && req.method === 'POST') {
      const body = await this.#readBody(req);
      try { return this.#json(res, 200, await agent.hookRemove(body || {})); }
      catch (error) { return this.#json(res, 400, { error: error.message }); }
    }
    if (path === '/api/auto-continue' && req.method === 'PUT') {
      const body = await this.#readBody(req);
      try { return this.#json(res, 200, await agent.setAutoContinue(body || {})); }
      catch (error) { return this.#json(res, 400, { error: error.message }); }
    }
    if (path === '/api/emergency-stop' && req.method === 'POST') {
      await agent.emergencyStop();
      return this.#json(res, 200, { ok: true });
    }

    // ---- static desktop UI ------------------------------------------------
    if (!['GET', 'HEAD'].includes(req.method)) return this.#json(res, 404, { error: 'Not found' });
    return this.#static(res, path);
  }

  #static(res, path) {
    const requested = path === '/' ? '/index.html' : path;
    const filePath = resolvePath(join(this.uiRoot, normalize(requested)));
    if (!filePath.startsWith(resolvePath(this.uiRoot))) return this.#json(res, 403, { error: 'Forbidden' });
    if (!existsSync(filePath)) return this.#json(res, 404, { error: 'Not found' });
    const { createReadStream, statSync } = requireNodeFs();
    let stat;
    try { stat = statSync(filePath); } catch { return this.#json(res, 404, { error: 'Not found' }); }
    if (!stat.isFile()) return this.#json(res, 404, { error: 'Not found' });
    const headers = {
      'Content-Type': MIME[extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"
    };
    // The desktop UI is same-origin with the loopback API; inject the local
    // token as a meta tag so the page can authenticate its fetches. Cross-origin
    // pages cannot read this response (no CORS headers) and the Host check
    // blocks DNS rebinding.
    if (extname(filePath).toLowerCase() === '.html' && this.token) {
      let html = readFileProxy(filePath, 'utf8');
      const meta = `<meta name="rcc-local-token" content="${String(this.token).replace(/[^A-Za-z0-9_-]/g, '')}">`;
      html = html.replace('</head>', `${meta}\n</head>`);
      const body = Buffer.from(html, 'utf8');
      res.writeHead(200, { ...headers, 'Content-Length': body.length });
      res.end(body);
      return;
    }
    res.writeHead(200, { ...headers, 'Content-Length': stat.size });
    createReadStream(filePath).pipe(res);
  }

  async #status() {
    const agent = this.agent;
    return {
      name: agent.name || 'RCC local agent', version: agent.version, paired: Boolean(agent.deviceId),
      deviceId: agent.deviceId || null, backendUrl: agent.backendUrl, connected: Boolean(agent.ws),
      accountId: agent.accountId, sdkAvailable: Boolean(agent.controller?.available()),
      sessions: agent.controller ? agent.controller.list() : [],
      pendingQuestions: agent.controller ? [...agent.controller.questions.values()].map(item => ({ requestId: item.requestId, sessionId: item.sessionId })) : [],
      pendingPermissions: agent.controller ? [...agent.controller.permissions.values()].map(item => ({ requestId: item.requestId, sessionId: item.sessionId, toolName: item.toolName })) : [],
      pendingBridge: [...this.pending.keys()].length,
      stats: { ...agent.stats }, store: agent.store.backend,
      hooksLog: agent.hooksLogPath, bridgePort: this.port,
      autoContinue: agent.autoContinueSettings || null
    };
  }

  async #configure(body) {
    const agent = this.agent;
    if (typeof body.backendUrl === 'string' && /^https?:\/\//.test(body.backendUrl)) {
      agent.backendUrl = body.backendUrl.replace(/\/+$/, '');
    }
    if (typeof body.accountId === 'string' && /^[0-9a-f-]{36}$/i.test(body.accountId)) agent.accountId = body.accountId;
    else if (body.accountId === null || body.accountId === '') agent.accountId = null;
    if (typeof body.name === 'string' && body.name.trim()) agent.name = body.name.trim().slice(0, 100);
    if (typeof body.pairCode === 'string' && body.pairCode.trim()) {
      await agent.pair(body.pairCode.trim(), { name: agent.name, kind: 'desktop', accountId: agent.accountId });
      await agent.restartConnection();
    }
    await agent.saveState();
    // Apply optional auto-continue settings locally (the backend is authoritative
    // once connected, but the desktop can stage them before pairing).
    if (body.autoContinue && typeof body.autoContinue === 'object') {
      agent.autoContinueSettings = { ...(agent.autoContinueSettings || {}), ...body.autoContinue };
    }
    return { ok: true, status: await this.#status() };
  }

  // Bridge requests: turn a Claude Code hook into the same RCC flow used by
  // managed sessions, then wait for the phone/owner decision with a timeout.
  async #bridgeRequest(body) {
    const agent = this.agent;
    const request = {
      requestId: typeof body.requestId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(body.requestId) ? body.requestId : randomUUID(),
      hookEventName: String(body.hookEventName || ''),
      payload: body.payload && typeof body.payload === 'object' ? body.payload : {},
      sessionId: typeof body.sessionId === 'string' ? body.sessionId : '',
      accountId: typeof body.accountId === 'string' ? body.accountId : (agent.accountId || null),
      timeoutSeconds: Math.min(900, Math.max(5, Number(body.timeoutSeconds) || 300))
    };
    if (!agent.ws) {
      // Offline: report and let Claude fall back to its local prompt.
      return { ok: true, token: request.requestId, result: { action: 'unavailable' } };
    }
    const outcome = new Promise(resolve => {
      const timer = setTimeout(() => {
        this.pending.delete(request.requestId);
        agent.sendFrame({ type: 'request.cancelled', requestId: request.requestId });
        resolve({ action: 'timeout' });
      }, Math.max(1000, this.bridgeTimeoutMs));
      this.pending.set(request.requestId, { resolve, timer });
    });
    agent.bridgeRequests = agent.bridgeRequests || new Map();
    agent.bridgeRequests.set(request.requestId, request);
    try {
      const forwarded = await this.#forwardBridgeRequest(agent, request);
      if (!forwarded) {
        const entry = this.pending.get(request.requestId);
        if (entry) { clearTimeout(entry.timer); this.pending.delete(request.requestId); }
        return { ok: true, token: request.requestId, result: { action: 'unavailable' } };
      }
    } catch (error) {
      this.logger(`Bridge forward failed: ${error.message}`);
      const entry = this.pending.get(request.requestId);
      if (entry) { clearTimeout(entry.timer); this.pending.delete(request.requestId); }
      return { ok: true, token: request.requestId, result: { action: 'unavailable' } };
    }
    const result = await outcome;
    agent.bridgeRequests?.delete(request.requestId);
    return { ok: true, token: request.requestId, result };
  }

  async #forwardBridgeRequest(agent, request) {
    const { hookEventName, payload } = request;
    const sessionId = request.sessionId || `bridge-${request.requestId}`;
    const accountId = request.accountId;
    const baseSession = {
      claudeSessionId: sessionId, accountId, source: 'hook', status: 'waiting',
      project: typeof payload.cwd === 'string' ? payload.cwd.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) || '' : '',
      title: 'Claude Code session'
    };
    if (hookEventName === 'PermissionRequest') {
      const toolName = typeof payload.tool_name === 'string' ? payload.tool_name.slice(0, 120) : 'UnknownTool';
      const toolInput = payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : {};
      agent.sendFrame({ type: 'session.updated', session: baseSession });
      if (toolName === 'AskUserQuestion') {
        const questions = Array.isArray(toolInput.questions) ? toolInput.questions.slice(0, 8).map(q => ({
          question: String(q?.question || '').slice(0, 1000),
          header: String(q?.header || '').slice(0, 80),
          multiSelect: Boolean(q?.multiSelect),
          options: Array.isArray(q?.options) ? q.options.slice(0, 12).map(o => ({ label: String(o?.label || '').slice(0, 120), description: String(o?.description || '').slice(0, 400) })).filter(o => o.label) : []
        })).filter(q => q.question) : [];
        if (!questions.length) return false;
        agent.sendFrame({
          type: 'question.request', requestId: request.requestId, claudeSessionId: sessionId,
          accountId, kind: 'question', questions, timeoutSeconds: request.timeoutSeconds
        });
        return true;
      }
      agent.sendFrame({
        type: 'permission.request', requestId: request.requestId, claudeSessionId: sessionId,
        accountId, toolName, toolInput, summary: '', risk: undefined,
        suggestions: Array.isArray(payload.permission_suggestions) ? payload.permission_suggestions.slice(0, 20) : [],
        timeoutSeconds: request.timeoutSeconds
      });
      return true;
    }
    if (hookEventName === 'Elicitation') {
      agent.sendFrame({ type: 'session.updated', session: baseSession });
      agent.sendFrame({
        type: 'question.request', requestId: request.requestId, claudeSessionId: sessionId,
        accountId, kind: 'elicitation',
        message: typeof payload.message === 'string' ? payload.message : '',
        mode: payload.mode === 'url' ? 'url' : 'form',
        url: typeof payload.url === 'string' ? payload.url : '',
        mcpServerName: typeof payload.mcp_server_name === 'string' ? payload.mcp_server_name : '',
        requestedSchema: payload.requested_schema && typeof payload.requested_schema === 'object' ? payload.requested_schema : {},
        timeoutSeconds: request.timeoutSeconds
      });
      return true;
    }
    if (hookEventName === 'PreToolUse') {
      const toolName = typeof payload.tool_name === 'string' ? payload.tool_name.slice(0, 120) : 'UnknownTool';
      agent.sendFrame({ type: 'session.updated', session: baseSession });
      agent.sendFrame({
        type: 'permission.request', requestId: request.requestId, claudeSessionId: sessionId,
        accountId, toolName, toolInput: payload.tool_input && typeof payload.tool_input === 'object' ? payload.tool_input : {},
        summary: '', risk: undefined, suggestions: [], timeoutSeconds: request.timeoutSeconds
      });
      return true;
    }
    if (hookEventName === 'UserPromptSubmit') {
      // Auto-continue prompts are injected as additionalContext when a pending
      // resume decision targets this exact session.
      const prompt = agent.takeResumePrompt ? agent.takeResumePrompt(sessionId) : null;
      if (prompt) {
        request.resumePrompt = prompt;
        return true;
      }
      return false;
    }
    return false;
  }

  #resolveLocal(requestId, body) {
    const pending = this.pending.get(requestId);
    if (!pending) return false;
    clearTimeout(pending.timer);
    this.pending.delete(requestId);
    const agent = this.agent;
    const request = agent.bridgeRequests?.get(requestId);
    if (agent.bridgeRequests) agent.bridgeRequests.delete(requestId);
    let result;
    if (request?.hookEventName === 'PermissionRequest' || request?.hookEventName === 'PreToolUse') {
      const isQuestion = request.payload?.tool_name === 'AskUserQuestion';
      if (isQuestion) {
        result = body.answers || body.response
          ? { ok: true, action: 'answered', answers: body.answers || {}, response: body.response || '' }
          : { ok: true, action: body.behavior === 'deny' ? 'denied' : 'unavailable' };
      } else if (body.behavior === 'allow') {
        result = { ok: true, action: 'allowed', updatedPermissions: Array.isArray(body.updatedPermissions) ? body.updatedPermissions : undefined };
      } else {
        result = { ok: true, action: 'denied', message: typeof body.message === 'string' ? body.message.slice(0, 500) : 'Denied from RCC desktop' };
      }
    } else if (request?.hookEventName === 'Elicitation') {
      const action = ['accept', 'decline', 'cancel'].includes(body.action) ? body.action : (body.behavior === 'deny' ? 'decline' : '');
      if (!action) return false;
      result = { ok: true, action, content: action === 'accept' && body.content && typeof body.content === 'object' ? body.content : undefined };
    } else if (request?.resumePrompt) {
      result = { ok: true, action: 'resumed', prompt: request.resumePrompt };
    } else {
      result = { action: 'unavailable' };
    }
    pending.resolve(result);
    return true;
  }

  // Called by the agent when a phone/backend decision arrives.
  resolveBridge(requestId, result) {
    const pending = this.pending.get(requestId);
    if (!pending) return false;
    clearTimeout(pending.timer);
    this.pending.delete(requestId);
    pending.resolve(result);
    return true;
  }
}

function requireNodeFs() {
  return { createReadStream: (file) => createReadStreamProxy(file), statSync: (file) => statSyncProxy(file) };
}
import { createReadStream as createReadStreamProxy, statSync as statSyncProxy, readFileSync as readFileProxy } from 'node:fs';
