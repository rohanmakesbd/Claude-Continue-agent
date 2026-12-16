import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { readFile, mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { createTestServer, closeTestServer, Client, waitFor } from './helpers.js';
import { LocalAgent } from '../local-agent/main.js';
import { AgentStore } from '../local-agent/store.js';
import { classifyPage, detectLimitText, buildObservation, HEURISTIC_VERSION } from '../extension/heuristics.js';

// Tests for the web/PWA client surface and the 1.0.0 additions:
//  - static assets served to the PWA (index/app/style/sw/manifest);
//  - the extension's pure page-state heuristics;
//  - the extension observation endpoint + snapshot websiteObservations;
//  - auto-continue resume verification (sent -> verified / failed, no blind retry);
//  - the desktop local API serving the desktop UI with an injected token;
//  - the local API refusing non-loopback Host headers.

async function setup() {
  const server = await createTestServer({ pushSender: async () => {} });
  const owner = new Client(server.baseUrl);
  await owner.login();
  return { server, owner };
}

test('PWA assets are served with the expected content and no caching of API data', async () => {
  const { server } = await setup();
  try {
    const index = await fetch(`${server.baseUrl}/`);
    assert.equal(index.status, 200);
    const html = await index.text();
    assert.match(html, /ROHAN CLAUDE CONTROL CENTER/);
    assert.match(html, /manifest\.webmanifest/);
    assert.match(html, /\/app\.js/);
    assert.match(html, /id="login-form"/);
    assert.equal(index.headers.get('x-content-type-options'), 'nosniff');

    const app = await fetch(`${server.baseUrl}/app.js`);
    assert.equal(app.status, 200);
    const appSource = await app.text();
    assert.match(appSource, /ws-ticket/);
    assert.match(appSource, /questions\/\$\{id\}\/answer/);
    assert.match(appSource, /permissions\/\$\{id\}\/decide/);
    assert.match(appSource, /push\/subscribe/);
    assert.ok(!/\beval\(/.test(appSource), 'no eval in the dashboard bundle');
    // Every innerHTML assignment in the dashboard comes from an escaped template literal (no raw interpolation of untrusted data outside esc()).
    const assignments = appSource.match(/innerHTML\s*=\s*[^;]+;/g) || [];
    assert.ok(assignments.length > 0);
    for (const line of assignments) {
      const safe = line.includes('`') || line.includes("''") || line.includes('""') || /^innerHTML = (html|\w+);$/.test(line.trim());
      assert.ok(safe, `unexpected innerHTML assignment: ${line.slice(0, 80)}`);
    }

    const sw = await fetch(`${server.baseUrl}/sw.js`);
    assert.equal(sw.status, 200);
    const swSource = await sw.text();
    assert.match(swSource, /addEventListener\('push'/);
    assert.match(swSource, /showNotification/);
    assert.match(swSource, /notificationclick/);
    assert.ok(!/caches\.put\([^)]*\/api\//.test(swSource), 'service worker never caches API responses');

    const manifest = await (await fetch(`${server.baseUrl}/manifest.webmanifest`)).json();
    assert.equal(manifest.display, 'standalone');
    assert.equal(manifest.icons.length, 2);
    const css = await fetch(`${server.baseUrl}/style.css`);
    assert.equal(css.status, 200);
  } finally { await closeTestServer(server); }
});

test('website adapter heuristics classify limit/question/working/ok text', () => {
  const limit = classifyPage({ text: "You've reached your usage limit. The limit will reset at 3pm.", composerVisible: true });
  assert.equal(limit.state, 'possible-limit');
  assert.ok(limit.reason.includes('limit phrase'));
  assert.equal(detectLimitText('all good here').matched, false);
  assert.equal(detectLimitText('Rate limit reached, try again in 10 minutes').matched, true);
  const question = classifyPage({ text: 'Which do you prefer?', composerVisible: true });
  assert.equal(question.state, 'question');
  assert.equal(classifyPage({ text: 'thinking…', composerVisible: true }).state, 'working');
  assert.equal(classifyPage({ text: 'hello', workingVisible: true }).state, 'working');
  assert.equal(classifyPage({ text: 'How can I help you today?', composerVisible: true }).state, 'ok');
  assert.equal(classifyPage({ text: 'nothing recognizable' }).state, 'unknown');
  const observation = buildObservation('possible-limit', 'limit phrase: usage limit', 'profile-1', 'https://claude.ai/chat/abc?x=1#frag');
  assert.equal(observation.url, 'https://claude.ai/chat/abc');
  assert.equal(observation.heuristicVersion, HEURISTIC_VERSION);
  assert.equal(observation.profileId, 'profile-1');
});

test('extension observation endpoint stores observations and surfaces them in state', async () => {
  const { server, owner } = await setup();
  try {
    const account = await owner.post('/api/accounts', { name: 'Website A', platform: 'website' });
    assert.equal(account.status, 201);
    const secretResponse = await owner.post(`/api/accounts/${account.data.id}/secrets`, { kind: 'extension' });
    assert.equal(secretResponse.status, 200);
    const secret = secretResponse.data.secret;
    assert.match(secret, /^[A-Za-z0-9_-]{40,64}$/);

    // Missing/wrong secret is rejected.
    const bad = await new Client(server.baseUrl).post('/api/extension/observe', { state: 'possible-limit' }, { headers: { 'x-rcc-extension-secret': 'x'.repeat(40) } });
    assert.equal(bad.status, 401);

    const observe = await new Client(server.baseUrl).post('/api/extension/observe', { state: 'possible-limit', profileId: 'profile-x', reason: 'limit phrase: usage limit' }, { headers: { 'x-rcc-extension-secret': secret } });
    assert.equal(observe.status, 200, JSON.stringify(observe.data));

    const state = await owner.get('/api/state');
    const found = state.data.websiteObservations.find(o => o.accountId === account.data.id && o.state === 'possible-limit');
    assert.ok(found, 'observation visible in snapshot');
    assert.equal(found.profileId, 'profile-x');
  } finally { await closeTestServer(server); }
});

test('auto-continue verifies delivered resume attempts and marks still-limited ones failed without retry', async () => {
  const { server, owner } = await setup();
  try {
    const pairing = await owner.post('/api/device-pairings', { kind: 'desktop' });
    const claim = await new Client(server.baseUrl).post('/api/device-pairings/claim', { code: pairing.data.code, name: 'PC', kind: 'desktop', mode: 'agent' });
    assert.equal(claim.status, 201);
    const deviceId = claim.data.deviceId;
    const agentClient = new Client(server.baseUrl); agentClient.bearer = claim.data.deviceToken;
    const ticket = await agentClient.post('/api/ws-ticket', {});
    const ws = new WebSocket(`${server.baseUrl.replace('http', 'ws')}/ws?ticket=${encodeURIComponent(ticket.data.ticket)}`);
    const frames = [];
    ws.on('message', data => frames.push(JSON.parse(String(data))));
    await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
    ws.send(JSON.stringify({ type: 'agent.hello', protocol: 1, version: '1.0.0', platform: 'test', capabilities: {}, stats: {}, sessions: [] }));
    await waitFor(async () => (await owner.get('/api/state')).data.agents.some(a => a.online), { label: 'online' });

    await owner.put('/api/auto-continue', { enabled: true, prompt: 'Continue', leadSeconds: 0, maxAttempts: 3 });

    // Session A: will become 'running' after the resume -> verified.
    // Session B: stays 'limited' -> failed + notification, no further retries.
    for (const id of ['verified-session', 'stuck-session']) {
      ws.send(JSON.stringify({ type: 'session.updated', session: { claudeSessionId: id, status: 'running' } }));
    }
    await waitFor(async () => (await owner.get('/api/state')).data.sessions.filter(s => ['verified-session', 'stuck-session'].includes(s.claudeSessionId)).length === 2, { label: 'sessions' });
    const pastReset = Math.floor(Date.now() / 1000) - 5;
    ws.send(JSON.stringify({ type: 'usage.event', kind: 'limit', status: 'rejected', claudeSessionId: 'verified-session', resetsAt: pastReset }));
    ws.send(JSON.stringify({ type: 'usage.event', kind: 'limit', status: 'rejected', claudeSessionId: 'stuck-session', resetsAt: pastReset }));
    ws.on('message', data => {
      const frame = JSON.parse(String(data));
      if (frame.type === 'command' && frame.command === 'session.resume') {
        ws.send(JSON.stringify({ type: 'command.result', commandId: frame.commandId, ok: true, result: { resumed: frame.payload.claudeSessionId } }));
      }
    });
    await waitFor(async () => (await owner.get('/api/state')).data.resumeJobs.length >= 2, { label: 'jobs' });

    const firstTick = await server.autoContinue.tick();
    assert.ok(firstTick.sent >= 2, JSON.stringify(firstTick));
    await waitFor(async () => (await owner.get('/api/state')).data.resumeJobs.every(j => j.state === 'sent'), { label: 'jobs sent' });

    // Backdate updated_at so verifySentJobs considers them (it only verifies jobs
    // older than 60 seconds to give the agent time to report back).
    await server.pool.query("UPDATE rcc_resume_jobs SET updated_at = now() - interval '120 seconds' WHERE state='sent'");
    // Session A resumed; session B is still limited.
    ws.send(JSON.stringify({ type: 'session.updated', session: { claudeSessionId: 'verified-session', status: 'running' } }));
    await waitFor(async () => (await owner.get('/api/state')).data.sessions.find(s => s.claudeSessionId === 'verified-session')?.status === 'running', { label: 'A running' });

    const verifyTick = await server.autoContinue.tick();
    assert.equal(verifyTick.verified, 1, JSON.stringify(verifyTick));
    assert.equal(verifyTick.failed, 1, JSON.stringify(verifyTick));
    let state = await owner.get('/api/state');
    assert.equal(state.data.resumeJobs.find(j => j.claudeSessionId === 'verified-session').state, 'verified');
    assert.equal(state.data.resumeJobs.find(j => j.claudeSessionId === 'stuck-session').state, 'failed');
    assert.ok(state.data.notifications.some(n => /did not clear the limit/i.test(n.title)));

    // A following tick sends nothing new for the failed session (no blind retry).
    const after = await server.autoContinue.tick();
    assert.equal(after.sent, 0, JSON.stringify(after));
    state = await owner.get('/api/state');
    assert.equal(state.data.resumeJobs.find(j => j.claudeSessionId === 'stuck-session').attempts, 1);
    ws.close();
  } finally { await closeTestServer(server); }
});

test('desktop local API serves the desktop UI with an injected token and rejects non-loopback hosts', async () => {
  const { server, owner } = await setup();
  const stateDir = await mkdtemp(join(tmpdir(), 'rcc-desktop-'));
  let agent = null;
  try {
    const pairing = await owner.post('/api/device-pairings', { kind: 'desktop' });
    agent = new LocalAgent({
      backendUrl: server.baseUrl, store: new AgentStore({ dir: stateDir }), sdk: { query() { throw new Error('unused'); } },
      WebSocketImpl: WebSocket, hooksLogPath: join(stateDir, 'hooks.jsonl'), logger: () => {},
      localApi: true, localApiPort: 0, localToken: 'desktop-test-token'
    });
    await agent.loadState();
    await agent.pair(pairing.data.code, { name: 'Desktop PC', kind: 'desktop' });
    await agent.start();
    const port = agent.localApi.port;
    const base = `http://127.0.0.1:${port}`;

    // Static UI: index.html has the token meta injected; app.js/css are served.
    const index = await fetch(`${base}/`, { headers: { Host: `127.0.0.1:${port}` } });
    assert.equal(index.status, 200);
    const html = await index.text();
    assert.match(html, /<meta name="rcc-local-token" content="desktop-test-token">/);
    assert.match(html, /id="page"/);
    const js = await fetch(`${base}/app.js`);
    assert.equal(js.status, 200);
    assert.match(await js.text(), /\/api\/hooks\/install/);
    const css = await fetch(`${base}/style.css`);
    assert.equal(css.status, 200);

    // API without token is rejected; with token works.
    const noToken = await fetch(`${base}/api/local/status`);
    assert.equal(noToken.status, 401);
    const status = await fetch(`${base}/api/local/status`, { headers: { 'x-rcc-local-token': 'desktop-test-token' } });
    assert.equal(status.status, 200);
    const data = await status.json();
    assert.equal(data.paired, true);
    assert.equal(data.bridgePort, port);
    assert.equal(data.localToken, undefined, 'token never echoed in status');

    // Non-loopback Host header (DNS rebinding) is rejected even with the token.
    // fetch() cannot override Host, so use a raw HTTP request.
    const { request } = await import('node:http');
    const evilStatus = await new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path: '/api/local/status', method: 'GET', headers: { Host: 'evil.example.com', 'x-rcc-local-token': 'desktop-test-token' } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      req.on('error', reject); req.end();
    });
    assert.equal(evilStatus, 403);
    const suffixHost = await new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path: '/api/local/status', method: 'GET', headers: { Host: `evil.example.com:${port}`, 'x-rcc-local-token': 'desktop-test-token' } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      req.on('error', reject); req.end();
    });
    assert.equal(suffixHost, 403, 'suffix :port must not bypass the host check');

    // Cross-origin state-changing request is rejected.
    const crossOrigin = await fetch(`${base}/api/local/decision/req-1`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-rcc-local-token': 'desktop-test-token', Origin: 'https://evil.example.com' }, body: '{}' });
    assert.equal(crossOrigin.status, 403);

    // Hook manager smoke test through the local API with an isolated settings file.
    const accountId = '01234567-89ab-cdef-0123-456789abcdef';
    const settingsDir = join(stateDir, 'claude');
    await mkdir(settingsDir, { recursive: true });
    const settingsPath = join(settingsDir, 'settings.json');
    await writeFile(settingsPath, JSON.stringify({ theme: 'dark', hooks: {} }, null, 2));
    const diag = await fetch(`${base}/api/hooks/diagnose`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-rcc-local-token': 'desktop-test-token' }, body: JSON.stringify({ accountId }) }).then(r => r.json());
    assert.ok(diag.settingsPath.endsWith('settings.json'));
    assert.equal(diag.rccHookCount, 0);
    assert.ok(Array.isArray(diag.bridgeEvents) && diag.bridgeEvents.includes('PermissionRequest'));

  } finally {
    try { await agent?.stop(); } catch { /* ignore */ }
    try { await agent?.store?.close?.(); } catch { /* ignore */ }
    await closeTestServer(server);
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('public dashboard viewport uses responsive layout rules', async () => {
  const css = await readFile('public/style.css', 'utf8');
  assert.match(css, /grid-template-columns:\s*248px minmax\(0, 1fr\)/);
  assert.match(css, /@media \(max-width: 860px\)/);
  assert.match(css, /\.sidebar\.open/);
  const html = await readFile('public/index.html', 'utf8');
  assert.match(html, /id="sidebar"/);
  assert.match(html, /data-nav="questions"/);
  assert.match(html, /data-nav="permissions"/);
  assert.match(html, /data-nav="auto-continue"/);
  assert.match(html, /id="pair-form"/);
});
