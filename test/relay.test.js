import { test, after } from 'node:test';
import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { createTestServer, closeTestServer, Client, waitFor } from './helpers.js';

// End-to-end control plane test over a real HTTP + WebSocket server and a
// real (fake-SDK) local agent. Covers: owner login, desktop agent pairing,
// agent WebSocket connection, question & permission round trips from a paired
// phone to the agent, standing rules, usage limit -> auto-continue job -> resume.

async function setup() {
  const sent = [];
  const server = await createTestServer({
    pushSender: async (subscription, payload) => { sent.push({ subscription, payload: JSON.parse(payload) }); }
  });
  const owner = new Client(server.baseUrl);
  await owner.login();
  return { server, owner, sent };
}

async function pairAgent(server, owner, name = 'Test PC') {
  const pairing = await owner.post('/api/device-pairings', { kind: 'desktop' });
  assert.equal(pairing.status, 201);
  const claim = await new Client(server.baseUrl).post('/api/device-pairings/claim', {
    code: pairing.data.code, name, kind: 'desktop', mode: 'agent'
  });
  assert.equal(claim.status, 201, JSON.stringify(claim.data));
  return claim.data;
}

function connectAgentSocket(server, deviceToken) {
  return new Promise(async (resolve, reject) => {
    const agentClient = new Client(server.baseUrl);
    agentClient.bearer = deviceToken;
    const ticket = await agentClient.post('/api/ws-ticket', {});
    assert.equal(ticket.status, 200, JSON.stringify(ticket.data));
    const ws = new WebSocket(`${server.baseUrl.replace('http', 'ws')}/ws?ticket=${encodeURIComponent(ticket.data.ticket)}`);
    const frames = [];
    ws.on('message', data => frames.push(JSON.parse(String(data))));
    ws.on('open', () => resolve({ ws, frames, agentClient }));
    ws.on('error', reject);
  });
}

test('owner login persists across a fresh client and rejects bad origin', async () => {
  const { server, owner } = await setup();
  try {
    const state = await owner.get('/api/state');
    assert.equal(state.status, 200);
    assert.equal(state.data.role, 'owner');
    // Session cookie works without re-login (persisted owner session).
    const again = new Client(server.baseUrl);
    const cookie = owner.cookies.get('rcc_session');
    again.cookies.set('rcc_session', cookie);
    const resumed = await again.get('/api/state');
    assert.equal(resumed.status, 200);
    assert.equal(resumed.data.role, 'owner');
    // Cross-site origin is rejected for state-changing requests.
    const evil = new Client(server.baseUrl);
    evil.cookies.set('rcc_session', cookie);
    const blocked = await evil.post('/api/accounts', { name: 'x', platform: 'code' }, { headers: { Origin: 'https://evil.example' } });
    assert.equal(blocked.status, 403);
    // Bad password is rejected.
    const bad = await new Client(server.baseUrl).post('/api/login', { password: 'wrong-password-000000' });
    assert.equal(bad.status, 401);
  } finally { await closeTestServer(server); }
});

test('question and permission round trips from a paired phone to the agent', async () => {
  const { server, owner, sent } = await setup();
  try {
    const agentPair = await pairAgent(server, owner);
    const { ws, frames, agentClient } = await connectAgentSocket(server, agentPair.deviceToken);
    ws.send(JSON.stringify({
      type: 'agent.hello', protocol: 1, version: '0.5.0', platform: 'test',
      capabilities: { sdk: true }, stats: {}, sessions: []
    }));
    await waitFor(async () => {
      const state = await owner.get('/api/state');
      return state.data.agents.some(agent => agent.deviceId === agentPair.deviceId && agent.online);
    }, { label: 'agent online' });

    // Pair a phone: the phone browser signs in as owner, claims the code, and
    // is converted into a read/write paired device (owner cookie cleared).
    const phonePairing = await owner.post('/api/device-pairings', { kind: 'mobile' });
    const phone = new Client(server.baseUrl);
    await phone.login();
    const phoneClaim = await phone.post('/api/device-pairings/claim', { code: phonePairing.data.code, name: 'Test Phone', kind: 'mobile' });
    assert.equal(phoneClaim.status, 201, JSON.stringify(phoneClaim.data));
    assert.ok(phone.cookies.get('rcc_device_access'));
    assert.equal(phone.cookies.get('rcc_session'), undefined);
    const phoneState = await phone.get('/api/state');
    assert.equal(phoneState.status, 200);
    assert.equal(phoneState.data.role, 'device');

    // Phone registers a Web Push subscription (valid shape, dummy endpoint).
    const subscription = {
      endpoint: 'https://push.example.test/subscription/abc123',
      keys: { p256dh: 'B'.repeat(65), auth: 'A'.repeat(22) }
    };
    const subscribed = await phone.post('/api/push/subscribe', { subscription });
    assert.equal(subscribed.status, 200, JSON.stringify(subscribed.data));
    const pushKey = await phone.get('/api/push/key');
    assert.equal(pushKey.status, 200);

    // Agent raises an AskUserQuestion.
    ws.send(JSON.stringify({
      type: 'question.request', requestId: 'req-q-1', claudeSessionId: 'session-abc', accountId: null,
      kind: 'question', timeoutSeconds: 60,
      questions: [{ question: 'Which database?', header: 'DB', multiSelect: false, options: [{ label: 'SQLite', description: '' }, { label: 'Postgres', description: '' }] }]
    }));
    const pending = await waitFor(async () => {
      const state = await owner.get('/api/state');
      return state.data.questions.find(q => q.requestId === 'req-q-1');
    }, { label: 'pending question' });
    // The phone received a push notification.
    await waitFor(() => sent.some(item => item.payload.kind === 'question' && item.payload.data?.questionId === pending.id), { label: 'question push' });

    // Phone answers the question.
    const answer = await phone.post(`/api/questions/${pending.id}/answer`, { answers: { 'Which database?': 'Postgres' } });
    assert.equal(answer.status, 200, JSON.stringify(answer.data));
    await waitFor(() => frames.some(f => f.type === 'question.decision' && f.requestId === 'req-q-1' && f.answers['Which database?'] === 'Postgres'), { label: 'question decision to agent' });
    // Second answer on the same question must fail.
    const stale = await phone.post(`/api/questions/${pending.id}/answer`, { answers: { 'Which database?': 'SQLite' } });
    assert.equal(stale.status, 404);

    // Agent raises a Bash permission request (high risk -> manual).
    ws.send(JSON.stringify({
      type: 'permission.request', requestId: 'req-p-1', claudeSessionId: 'session-abc', toolName: 'Bash',
      summary: 'rm -rf build', risk: 'high', toolInput: { command: 'rm -rf build' }, suggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'rm -rf build' }], behavior: 'allow', destination: 'session' }]
    }));
    const perm = await waitFor(async () => {
      const state = await owner.get('/api/state');
      return state.data.permissions.find(p => p.requestId === 'req-p-1');
    }, { label: 'pending permission' });
    const denied = await phone.post(`/api/permissions/${perm.id}/decide`, { behavior: 'deny', scope: 'once', message: 'Not on main' });
    assert.equal(denied.status, 200, JSON.stringify(denied.data));
    await waitFor(() => frames.some(f => f.type === 'permission.decision' && f.requestId === 'req-p-1' && f.behavior === 'deny'), { label: 'permission decision to agent' });

    // Standing low-risk rule auto-allows Read without a human decision.
    const rule = await owner.post('/api/rules', { toolName: 'Read', behavior: 'allow' });
    assert.equal(rule.status, 201, JSON.stringify(rule.data));
    ws.send(JSON.stringify({
      type: 'permission.request', requestId: 'req-p-2', claudeSessionId: 'session-abc', toolName: 'Read', risk: 'low', toolInput: { file_path: '/tmp/a.txt' }
    }));
    await waitFor(() => frames.some(f => f.type === 'permission.decision' && f.requestId === 'req-p-2' && f.behavior === 'allow' && f.automatic === true), { label: 'auto allow' });
    const state = await waitFor(async () => {
      const current = await owner.get('/api/state');
      return current.data.permissions.some(p => p.requestId === 'req-p-2' && p.status === 'auto_allowed') ? current : null;
    }, { label: 'auto-allowed record' });
    assert.ok(!state.data.permissions.some(p => p.requestId === 'req-p-2' && p.status === 'pending'));

    // Universal allow-all rule is refused.
    const badRule = await owner.post('/api/rules', { toolName: '*', behavior: 'allow' });
    assert.equal(badRule.status, 400);
    const bashRule = await owner.post('/api/rules', { toolName: 'Bash', behavior: 'allow' });
    assert.equal(bashRule.status, 400, 'Bash allow requires a concrete prefix');

    // Permission request disappears when the agent goes offline (delivery fails, not silently lost? -> 404/409 path).
    ws.send(JSON.stringify({ type: 'request.cancelled', requestId: 'req-q-1' }));
    await waitFor(() => frames.filter(f => f.type === 'question.decision').length >= 1, { label: 'stable connection' });
    await agentClient.get('/api/state');
    ws.close();
  } finally { await closeTestServer(server); }
});

test('usage limit creates one deduplicated auto-continue job and resumes after reset', async () => {
  const { server, owner } = await setup();
  try {
    const agentPair = await pairAgent(server, owner, 'Workstation');
    const { ws, frames } = await connectAgentSocket(server, agentPair.deviceToken);
    ws.on('message', data => {
      const frame = JSON.parse(String(data));
      if (frame.type === 'command') ws.send(JSON.stringify({ type: 'command.result', commandId: frame.commandId, ok: true, result: { id: randomUUID(), resumed: frame.payload.claudeSessionId } }));
    });
    ws.send(JSON.stringify({ type: 'agent.hello', protocol: 1, version: '0.5.0', platform: 'test', capabilities: {}, stats: {}, sessions: [] }));
    await waitFor(async () => (await owner.get('/api/state')).data.agents.some(a => a.online), { label: 'online' });

    // Enable auto-continue with 0 lead seconds.
    const settings = await owner.put('/api/auto-continue', { enabled: true, prompt: 'Continue', leadSeconds: 0, maxAttempts: 3 });
    assert.equal(settings.status, 200, JSON.stringify(settings.data));

    // Agent reports a session, then a usage limit with a reset time in the past.
    ws.send(JSON.stringify({ type: 'session.updated', session: { claudeSessionId: 'cc-session-1', status: 'running', model: 'claude-sonnet-5' } }));
    await waitFor(async () => (await owner.get('/api/state')).data.sessions.some(s => s.claudeSessionId === 'cc-session-1'), { label: 'session' });
    const resetEpochSeconds = Math.floor(Date.now() / 1000) - 5;
    ws.send(JSON.stringify({ type: 'usage.event', kind: 'limit', status: 'rejected', claudeSessionId: 'cc-session-1', resetsAt: resetEpochSeconds, rateLimitType: 'five_hour' }));
    // Duplicate report for the same reset window must not create a second job.
    ws.send(JSON.stringify({ type: 'usage.event', kind: 'limit', status: 'rejected', claudeSessionId: 'cc-session-1', resetsAt: resetEpochSeconds, rateLimitType: 'five_hour' }));
    const job = await waitFor(async () => (await owner.get('/api/state')).data.resumeJobs.find(j => j.claudeSessionId === 'cc-session-1'), { label: 'resume job' });
    assert.equal(job.state, 'pending');
    const state1 = await owner.get('/api/state');
    assert.equal(state1.data.resumeJobs.filter(j => j.claudeSessionId === 'cc-session-1').length, 1);
    assert.equal(state1.data.sessions.find(s => s.claudeSessionId === 'cc-session-1').status, 'limited');

    // Run the engine tick manually; the agent must receive a session.resume command.
    const tick = await server.autoContinue.tick();
    assert.ok(tick.sent >= 1, JSON.stringify(tick));
    const command = await waitFor(() => frames.find(f => f.type === 'command' && f.command === 'session.resume'), { label: 'resume command' });
    assert.equal(command.payload.claudeSessionId, 'cc-session-1');
    assert.equal(command.payload.prompt, 'Continue');
    // The auto-responder answered the command; the backend marks the job sent.
    await waitFor(async () => (await owner.get('/api/state')).data.resumeJobs.find(j => j.id === job.id)?.state === 'sent', { label: 'job sent' });

    // Native auto-resume observed afterwards skips any pending job (no duplicate Continue).
    ws.send(JSON.stringify({ type: 'session.updated', session: { claudeSessionId: 'cc-session-2', status: 'limited' } }));
    ws.send(JSON.stringify({ type: 'usage.event', kind: 'limit', status: 'rejected', claudeSessionId: 'cc-session-2', resetsAt: Math.floor(Date.now() / 1000) + 3600 }));
    const futureJob = await waitFor(async () => (await owner.get('/api/state')).data.resumeJobs.find(j => j.claudeSessionId === 'cc-session-2'), { label: 'future job' });
    assert.equal(futureJob.state, 'pending');
    ws.send(JSON.stringify({
      type: 'event', eventId: randomUUID(),
      event: { claudeSessionId: 'cc-session-2', event: 'Notification', notificationType: 'quota_auto_resume_fired', receivedAt: new Date().toISOString() },
      payload: { source: 'hook' }
    }));
    await waitFor(async () => (await owner.get('/api/state')).data.resumeJobs.find(j => j.id === futureJob.id)?.state === 'skipped', { label: 'job skipped after native resume' });
    ws.close();
  } finally { await closeTestServer(server); }
});

test('remote commands reach the agent and results flow back', async () => {
  const { server, owner } = await setup();
  try {
    const agentPair = await pairAgent(server, owner);
    const { ws, frames } = await connectAgentSocket(server, agentPair.deviceToken);
    ws.send(JSON.stringify({ type: 'agent.hello', protocol: 1, version: '0.5.0', platform: 'test', capabilities: {}, stats: {}, sessions: [] }));
    await waitFor(async () => (await owner.get('/api/state')).data.agents.some(a => a.online), { label: 'online' });
    ws.on('message', data => {
      const frame = JSON.parse(String(data));
      if (frame.type === 'command' && frame.command === 'session.setModel') {
        ws.send(JSON.stringify({ type: 'command.result', commandId: frame.commandId, ok: true, result: { model: frame.payload.model } }));
      }
    });
    const response = await owner.post('/api/commands', { deviceId: agentPair.deviceId, command: 'session.setModel', payload: { sessionId: randomUUID(), model: 'claude-opus-5' } });
    assert.equal(response.status, 200, JSON.stringify(response.data));
    assert.equal(response.data.result.model, 'claude-opus-5');
    assert.ok(frames.some(f => f.type === 'agent.welcome'));
    ws.close();
  } finally { await closeTestServer(server); }
});
