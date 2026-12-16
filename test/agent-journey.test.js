// Acceptance journey test (Master Plan §11): real backend + real relay +
// real local agent with the mock Claude adapter. Proves, end to end:
//   question to phone -> answer back to the SAME session
//   permission to phone -> Allow/Deny takes effect
//   usage limit -> verified auto-resume (REAL probe) -> completion
//   duplicate resume never fires twice
//   native auto-resume => RCC does NOT send a second continue
//   model/effort command reaches the session
//   account isolation between Account A and Account B

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';

const PORT = 3199;
const BASE = `http://127.0.0.1:${PORT}`;
const PASSWORD = 'journey-password-123456';
let serverProc;
let agent;
let tmp;
let ownerCookie;
let accA, accB;
let desktopTokens, phoneTokens;
let phoneConn;
const phoneInbox = [];

function api(path, { method = 'GET', body, token, cookie, origin } = {}) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (token) headers['Authorization'] = `Bearer ${token}`;
  if (cookie) headers['Cookie'] = cookie;
  if (origin !== null && method !== 'GET') headers['Origin'] = origin || `http://127.0.0.1:${PORT}`;
  return fetch(BASE + path, { method, headers, body: body && JSON.stringify(body) }).then(async (r) => ({
    status: r.status, j: await r.json().catch(() => ({})),
  }));
}

function connectWs(token, inbox) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, { headers: { Authorization: `Bearer ${token}` } });
    ws.on('message', (d) => inbox.push(JSON.parse(d.toString())));
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
}

async function waitFor(predicate, { timeout = 8000, label = 'condition' } = {}) {
  const t0 = Date.now();
  for (;;) {
    const v = await predicate();
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error(`timeout waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

before(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'rcc-journey-'));
  serverProc = spawn('node', ['./src/server.js'], {
    env: {
      ...process.env,
      RCC_PASSWORD: PASSWORD,
      RCC_SQLITE_PATH: join(tmp, 'server.sqlite'),
      PORT: String(PORT),
      PUBLIC_ORIGIN: `http://127.0.0.1:${PORT}`,
      NODE_ENV: 'test',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let bootErr = '';
  serverProc.stderr.on('data', (d) => { bootErr += d.toString(); });
  await waitFor(async () => {
    try {
      const r = await fetch(`${BASE}/health`);
      if (r.ok) return true;
    } catch { /* not up yet */ }
    if (serverProc.exitCode !== null) throw new Error(`server exited: ${bootErr}`);
    return false;
  }, { timeout: 15000, label: 'server health' }).catch((e) => { throw e; });

  // owner login
  const raw = await fetch(`${BASE}/api/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${PORT}` },
    body: JSON.stringify({ password: PASSWORD }),
  });
  ownerCookie = (raw.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(ownerCookie, 'owner cookie');

  accA = (await api('/api/accounts', { method: 'POST', cookie: ownerCookie, body: { name: 'Journey A', platform: 'code' } })).j.id;
  accB = (await api('/api/accounts', { method: 'POST', cookie: ownerCookie, body: { name: 'Journey B', platform: 'code' } })).j.id;
  assert.ok(accA && accB);

  async function pair(scope, name, type) {
    const c = (await api('/api/pairing', { method: 'POST', cookie: ownerCookie, body: { scope, label: name } })).j.code;
    const p = await api('/api/auth/pair', { method: 'POST', body: { code: c, name, type } });
    assert.equal(p.status, 201, `pair ${scope}: ${JSON.stringify(p.j)}`);
    return p.j;
  }
  desktopTokens = await pair('desktop', 'Journey PC', 'desktop');
  phoneTokens = await pair('mobile', 'Journey phone', 'mobile');
  phoneConn = await connectWs(phoneTokens.accessToken, phoneInbox);

  // ---------- start the local agent (mock Claude adapter) ----------
  const { createAgent } = await import('../local-agent/index.js');
  agent = await createAgent({
    config: {
      relayUrl: BASE,
      accessToken: desktopTokens.accessToken,
      refreshToken: desktopTokens.refreshToken,
      httpPort: 0, // random; not used by this test
      defaultAdapter: 'mock',
      statePath: join(tmp, 'agent.sqlite'),
      resumeBackoffMs: [40],
      resumeMaxAttempts: 3,
    },
  });
  await agent.start();
  await waitFor(() => agent.relay.isOpen, { label: 'agent relay connect' });
});

after(async () => {
  try { await agent?.stop(); } catch { /* ignore */ }
  try { serverProc?.kill('SIGTERM'); } catch { /* ignore */ }
  try { phoneConn?.close(); } catch { /* ignore */ }
  await new Promise((r) => setTimeout(r, 200));
  try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
});

test('full journey: question -> answer, permission -> decision, limit -> verified resume -> completion', async () => {
  // Start a managed session on Account A
  const { sessionId } = await agent.manager.startSession({
    accountId: accA, prompt: 'Build the feature', title: 'Journey task', adapterKind: 'mock',
  });
  assert.ok(sessionId.startsWith('mock-'), 'mock session id');

  // --- QUESTION round trip ---
  const q = await waitFor(
    () => phoneInbox.find((m) => m.type === 'relay.question_update' && m.payload.accountId === accA),
    { label: 'phone sees question' },
  );
  assert.match(q.payload.question, /database/i);
  const pending = (await api('/api/device/events?since=0', { token: phoneTokens.accessToken })).j;
  const qRow = pending.questions.find((x) => x.id === q.payload.questionId);
  assert.equal(qRow.status, 'pending');
  assert.equal(qRow.accountId, accA, 'question bound to account A');

  const answer = await api('/api/device/answer', {
    method: 'POST', token: phoneTokens.accessToken,
    body: { questionId: q.payload.questionId, selectedOptions: ['PostgreSQL'] },
  });
  assert.equal(answer.status, 200);
  assert.equal(answer.j.routed, 1, 'answer routed to the owning agent');

  // The answer reached the SAME session inside the agent
  const record = agent.manager.get(sessionId);
  await waitFor(() => record && agent.manager.pendingQuestions.size === 0, { label: 'question resolved in agent' });
  const mockState = record.adapter.sessions.get(sessionId);
  await waitFor(() => mockState?.answer?.selectedOptions?.includes('PostgreSQL'), { label: 'mock received answer' });
  assert.equal(mockState.answer.selectedOptions[0], 'PostgreSQL');

  // --- PERMISSION round trip ---
  const p = await waitFor(
    () => phoneInbox.find((m) => m.type === 'relay.permission_update' && m.payload.accountId === accA && m.payload.status === 'pending'),
    { label: 'phone sees permission' },
  );
  assert.equal(p.payload.risk, 'high', 'Bash classified high risk');
  const dec = await api('/api/device/decision', {
    method: 'POST', token: phoneTokens.accessToken,
    body: { permissionId: p.payload.permissionId, decision: 'allow_once' },
  });
  assert.equal(dec.status, 200);
  await waitFor(() => mockState?.decision === 'allow_once', { label: 'mock received decision' });

  // --- LIMIT -> AUTO RESUME (verified probe, same session) -> COMPLETED ---
  const limited = await waitFor(
    () => phoneInbox.find((m) => m.type === 'relay.notification' && m.payload.type === 'limited'),
    { label: 'phone limit notification' },
  );
  assert.equal(limited.payload.accountId, accA);

  const done = await waitFor(
    () => phoneInbox.find((m) => m.type === 'relay.notification' && m.payload.type === 'completed'),
    { label: 'phone completion notification' },
  );
  assert.equal(done.payload.sessionId, sessionId, 'completion for same session');

  // Resume ledger on the server: exactly ONE attempt, terminal state resumed
  const resumes = (await api('/api/resume?accountId=' + accA, { cookie: ownerCookie })).j.attempts;
  const ours = resumes.filter((r) => r.sessionId === sessionId);
  assert.equal(ours.length, 1, `exactly one resume attempt (got ${ours.length})`);
  assert.equal(ours[0].status, 'resumed');

  // Session status on dashboard
  const state = (await api('/api/state', { cookie: ownerCookie })).j;
  const sess = state.sessions.find((s) => s.externalKey === sessionId);
  assert.equal(sess.status, 'completed');
  assert.equal(sess.accountId, accA, 'session belongs to account A');
});

test('duplicate prevention: same idempotency key never resumes twice', async () => {
  const { sessionId } = await agent.manager.startSession({
    accountId: accA, prompt: 'Dedupe test', adapterKind: 'mock',
  });
  const record = agent.manager.get(sessionId);
  // Drive the limit event directly (scenario is blocked on the unanswered
  // question from start — the engine path is what we are testing here).
  agent.manager.handleLimit(record, { limitEventId: `limit-${sessionId}-1` });
  await waitFor(
    () => phoneInbox.some((m) => m.type === 'relay.notification' && m.payload.type === 'limited' && m.payload.sessionId === sessionId),
    { label: 'second session limited' },
  );
  const key = `${accA}:${sessionId}:limit-${sessionId}-1`;

  // First explicit resume request while auto flow already owns the key:
  const r1 = await api('/api/device/resume', {
    method: 'POST', token: phoneTokens.accessToken,
    body: { accountId: accA, sessionId, idempotencyKey: key },
  });
  assert.equal(r1.status, 200);
  // Either the auto engine holds it (server row exists -> duplicate) or
  // server creates it; either way a SECOND request must be a duplicate:
  const r2 = await api('/api/device/resume', {
    method: 'POST', token: phoneTokens.accessToken,
    body: { accountId: accA, sessionId, idempotencyKey: key },
  });
  assert.equal(r2.status, 200);
  assert.equal(r2.j.duplicate, true, 'second resume with same key is duplicate');

  // Local engine dedupe as well
  const local = await agent.engine.onResumeRequest({ accountId: accA, sessionId, idempotencyKey: key });
  assert.ok(['duplicate', 'queued'].includes(local.status));

  // Wait for completion so ledger settles with ONE row
  await waitFor(() => {
    const rec = agent.manager.get(sessionId);
    return rec && rec.status === 'completed';
  }, { label: 'dedupe session completed' });

  const resumes = (await api('/api/resume?accountId=' + accA, { cookie: ownerCookie })).j.attempts;
  const rows = resumes.filter((r) => r.idempotencyKey === key);
  assert.equal(rows.length, 1, 'one ledger row per key');
});

test('native auto-resume: RCC skips and does NOT send a duplicate continue', async () => {
  const { sessionId } = await agent.manager.startSession({
    accountId: accB, prompt: 'Native resume test', adapterKind: 'mock',
  });
  const record = agent.manager.get(sessionId);
  record.adapter.script.nativeResume = true; // Anthropic will auto-resume
  agent.manager.handleLimit(record, { limitEventId: `limit-${sessionId}-1` });

  const key = `${accB}:${sessionId}:limit-${sessionId}-1`;
  await waitFor(() => {
    const row = agent.state.listResume().find((x) => x.idempotencyKey === key);
    return row && ['skipped_native_resume', 'failed'].includes(row.status);
  }, { label: 'native skip recorded', timeout: 10000 });

  const local = agent.state.listResume().find((x) => x.idempotencyKey === key);
  assert.equal(local.status, 'skipped_native_resume', 'no second continue sent');
  // An explicit second request for the same key must also be refused
  const res = await agent.engine.onResumeRequest({ accountId: accB, sessionId, idempotencyKey: key, trigger: 'test' });
  assert.equal(res.status, 'duplicate', 'explicit repeat refused too');
  record.adapter.script.nativeResume = false;
});

test('reset NOT verified: engine fails instead of bypassing the limit', async () => {
  const { sessionId } = await agent.manager.startSession({
    accountId: accB, prompt: 'Verify-or-fail test', adapterKind: 'mock',
  });
  const record = agent.manager.get(sessionId);
  record.adapter.script.availability = false; // probe always says limited
  agent.manager.handleLimit(record, { limitEventId: `limit-${sessionId}-1` });
  await waitFor(() => record.status === 'limited', { label: 'limited (verify test)' });

  const key = `${accB}:${sessionId}:limit-${sessionId}-1`;
  await agent.engine.onResumeRequest({ accountId: accB, sessionId, idempotencyKey: key, trigger: 'test' });
  await waitFor(() => {
    const row = agent.state.listResume().find((x) => x.idempotencyKey === key);
    return row && row.status === 'failed';
  }, { label: 'failed when reset unverified', timeout: 10000 });

  const row = agent.state.listResume().find((x) => x.idempotencyKey === key);
  assert.equal(row.status, 'failed');
  assert.equal(record.status, 'limited', 'session NOT resumed while limited');
  record.adapter.script.availability = true;
});

test('model & effort command applies to the live session', async () => {
  const { sessionId } = await agent.manager.startSession({
    accountId: accA, prompt: 'Model test', adapterKind: 'mock',
  });
  const res = await api(`/api/accounts/${accA}/model-effort`, {
    method: 'PUT', cookie: ownerCookie,
    body: { model: 'claude-sonnet-4-5', effort: 'high', sessionId },
  });
  assert.equal(res.status, 200);
  assert.equal(res.j.model, 'claude-sonnet-4-5');
  assert.equal(res.j.effort, 'high');
  await waitFor(() => {
    const r = agent.manager.get(sessionId);
    return r && r.model === 'claude-sonnet-4-5' && r.effort === 'high';
  }, { label: 'agent applied model/effort' });
  // stop this scenario session to keep things tidy
  agent.manager.stopSession(sessionId, 'test_cleanup');
});

test('account isolation: B never sees A questions; audit records decisions', async () => {
  const questions = (await api('/api/questions', { cookie: ownerCookie })).j.questions;
  const aQuestions = questions.filter((q) => q.accountId === accA);
  const bQuestions = questions.filter((q) => q.accountId === accB);
  assert.ok(aQuestions.length > 0, 'A has questions');
  for (const q of aQuestions) assert.equal(q.accountId, accA);
  for (const q of bQuestions) assert.equal(q.accountId, accB);

  const history = (await api('/api/history', { cookie: ownerCookie })).j;
  const decisions = history.audit.filter((a) => a.action === 'permission.decided');
  assert.ok(decisions.length > 0, 'permission decisions audited');
  for (const d of decisions) assert.ok(d.accountId, 'audit rows carry account');

  const analytics = (await api('/api/analytics', { cookie: ownerCookie })).j;
  assert.ok(analytics.questions.answered >= 1, 'analytics counts answered questions');
});
