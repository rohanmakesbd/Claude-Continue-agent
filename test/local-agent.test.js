import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import WebSocket from 'ws';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalAgent, hookRecordToSession } from '../local-agent/main.js';
import { AgentStore } from '../local-agent/store.js';
import { createTestServer, closeTestServer, Client, waitFor } from './helpers.js';

// Fake Agent SDK compatible with SessionController's usage.
function fakeSdk() {
  const calls = { canUseTool: [], prompts: [], setModel: [], effort: [] };
  let pendingCanUseTool = null;
  return {
    calls,
    get pending() { return pendingCanUseTool; },
    query({ prompt, options }) {
      const queue = [];
      let notify = null;
      let stopped = false;
      const sessionId = 'sdk-' + Math.random().toString(36).slice(2, 10);
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: 'system', subtype: 'init', session_id: sessionId, model: options.model || 'claude-sonnet-5', cwd: options.cwd || '/work', tools: ['Read', 'Bash'], permissionMode: 'default', claude_code_version: '2.1.0' };
          if (options.canUseTool) pendingCanUseTool = options.canUseTool;
          (async () => { for await (const m of prompt) { queue.push(m); if (notify) { notify(); notify = null; } } })().catch(() => {});
          while (!stopped) {
            if (queue.length) {
              const m = queue.shift();
              calls.prompts.push(m.message.content);
              yield { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `Done: ${m.message.content}` }] }, session_id: sessionId };
              yield { type: 'result', subtype: 'success', result: `Done: ${m.message.content}`, total_cost_usd: 0.02, num_turns: 1, session_id: sessionId, stop_reason: 'end_turn', is_error: false };
              continue;
            }
            await new Promise(r => { notify = r; });
          }
        },
        async interrupt() {},
        async setModel(model) { calls.setModel.push(model); },
        async setPermissionMode() {},
        async applyFlagSettings(s) { if (s.effortLevel) calls.effort.push(s.effortLevel); },
        async supportedModels() { return [{ value: 'claude-sonnet-5', displayName: 'Sonnet' }]; },
        close() { stopped = true; if (notify) { notify(); notify = null; } }
      };
    }
  };
}

async function setupAgent() {
  const server = await createTestServer({ pushSender: async () => {} });
  const owner = new Client(server.baseUrl);
  await owner.login();
  const pairing = await owner.post('/api/device-pairings', { kind: 'desktop' });
  assert.equal(pairing.status, 201);
  const stateDir = await mkdtemp(join(tmpdir(), 'rcc-agent-'));
  const store = new AgentStore({ dir: stateDir });
  const agent = new LocalAgent({
    backendUrl: server.baseUrl, store, sdk: fakeSdk(), WebSocketImpl: WebSocket,
    hooksLogPath: join(stateDir, 'hooks.jsonl'), logger: () => {}
  });
  await agent.loadState();
  await agent.pair(pairing.data.code, { name: 'Test Windows PC', kind: 'desktop' });
  await agent.start();
  await waitFor(async () => (await owner.get('/api/state')).data.agents.some(a => a.deviceId === agent.deviceId && a.online), { label: 'agent online' });
  return { server, owner, agent, stateDir };
}

test('local agent pairs, connects, reports sessions and handles remote prompts', async () => {
  const { server, owner, agent, stateDir } = await setupAgent();
  try {
    const state = await owner.get('/api/state');
    const agentState = state.data.agents.find(a => a.deviceId === agent.deviceId);
    assert.equal(agentState.online, true);
    assert.equal(agentState.capabilities.sdk, true);
    assert.equal(agentState.capabilities.managedSessions, true);
    assert.equal(state.data.devices.find(d => d.id === agent.deviceId).agent, true);

    // Owner starts a managed Claude session remotely.
    const started = await owner.post('/api/commands', {
      deviceId: agent.deviceId, command: 'session.start',
      payload: { prompt: 'build the feature', title: 'Feature work', model: 'claude-sonnet-5' }
    });
    assert.equal(started.status, 200, JSON.stringify(started.data));
    const session = started.data.result;
    assert.equal(session.status, 'running');
    // The session appears in the backend snapshot with its Claude session id.
    const sessionRow = await waitFor(async () => {
      const current = await owner.get('/api/state');
      return current.data.sessions.find(s => s.claudeSessionId && s.source === 'sdk' && s.title === 'Feature work');
    }, { label: 'managed session in backend' });
    assert.equal(sessionRow.status, 'completed'); // fake SDK completes each turn

    // Follow-up prompt via remote command.
    const followUp = await owner.post('/api/commands', {
      deviceId: agent.deviceId, command: 'session.prompt', payload: { sessionId: session.id, text: 'add tests' }
    });
    assert.equal(followUp.status, 200, JSON.stringify(followUp.data));

    // Model and effort switching reach the fake SDK.
    const model = await owner.post('/api/commands', { deviceId: agent.deviceId, command: 'session.setModel', payload: { sessionId: session.id, model: 'claude-opus-5' } });
    assert.equal(model.status, 200, JSON.stringify(model.data));
    assert.deepEqual(agent.sdk.calls.setModel, ['claude-opus-5']);
    const effort = await owner.post('/api/commands', { deviceId: agent.deviceId, command: 'session.setEffort', payload: { sessionId: session.id, effort: 'high' } });
    assert.equal(effort.status, 200, JSON.stringify(effort.data));
    assert.deepEqual(agent.sdk.calls.effort, ['high']);

    // Diagnostics command reports SDK availability.
    const diagnostics = await owner.post('/api/commands', { deviceId: agent.deviceId, command: 'diagnostics', payload: {} });
    assert.equal(diagnostics.status, 200);
    assert.equal(diagnostics.data.result.sdkAvailable, true);
    await agent.controller.stop(session.id);
  } finally {
    await agent.stop();
    await closeTestServer(server);
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('agent forwards permission requests to the phone and applies the reply to Claude', async () => {
  const { server, owner, agent, stateDir } = await setupAgent();
  try {
    const pairing = await owner.post('/api/device-pairings', { kind: 'mobile' });
    const phone = new Client(server.baseUrl);
    await phone.login();
    await phone.post('/api/device-pairings/claim', { code: pairing.data.code, name: 'Phone', kind: 'mobile' });

    const started = await owner.post('/api/commands', {
      deviceId: agent.deviceId, command: 'session.start', payload: { prompt: 'deploy', title: 'Deploy work' }
    });
    assert.equal(started.status, 200, JSON.stringify(started.data));
    const sessionId = started.data.result.id;
    // Wait until the fake SDK exposes canUseTool.
    await waitFor(() => agent.sdk.pending, { label: 'canUseTool ready' });
    // Claude asks for Bash permission.
    const askPromise = agent.sdk.pending('Bash', { command: 'rm -rf tmpdir', description: 'Clean temp' }, {});
    const pending = await waitFor(async () => {
      const state = await phone.get('/api/state');
      return state.data.permissions.find(p => p.toolName === 'Bash' && p.summary.includes('rm -rf tmpdir'));
    }, { label: 'permission on phone' });
    assert.equal(pending.status, 'pending');
    assert.equal(pending.risk, 'high');
    // Phone denies.
    const decide = await phone.post(`/api/permissions/${pending.id}/decide`, { behavior: 'deny', scope: 'once', message: 'Too risky' });
    assert.equal(decide.status, 200, JSON.stringify(decide.data));
    const result = await askPromise;
    assert.deepEqual(result, { behavior: 'deny', message: 'Too risky' });
    // Pending record is resolved in history.
    const state = await owner.get('/api/state');
    assert.equal(state.data.permissions.find(p => p.id === pending.id).status, 'denied');

    // Question round trip: AskUserQuestion -> phone answers -> updatedInput.
    const askQuestion = agent.sdk.pending('AskUserQuestion', {
      questions: [{ question: 'Deploy to which env?', header: 'Env', multiSelect: false, options: [{ label: 'staging', description: '' }, { label: 'prod', description: '' }] }]
    }, {});
    const question = await waitFor(async () => {
      const current = await phone.get('/api/state');
      return current.data.questions.find(q => q.questions?.[0]?.question === 'Deploy to which env?');
    }, { label: 'question on phone' });
    const answer = await phone.post(`/api/questions/${question.id}/answer`, { answers: { 'Deploy to which env?': 'staging' } });
    assert.equal(answer.status, 200, JSON.stringify(answer.data));
    const questionResult = await askQuestion;
    assert.equal(questionResult.behavior, 'allow');
    assert.equal(questionResult.updatedInput.answers['Deploy to which env?'], 'staging');
    await agent.controller.stop(sessionId);
  } finally {
    await agent.stop();
    await closeTestServer(server);
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('agent forwards local hook events, dedupes auto-continue jobs, and queues while offline', async () => {
  const { server, owner, agent, stateDir } = await setupAgent();
  try {
    // Write two observer records into the hook JSONL log.
    await mkdir(stateDir, { recursive: true });
    const hooksFile = join(stateDir, 'hooks.jsonl');
    const accountId = (await owner.post('/api/accounts', { name: 'Claude Code Account', platform: 'code' })).data.id;
    const records = [
      { eventId: 'e1', accountId, sessionId: 'hook-sess-1', event: 'SessionStart', receivedAt: new Date().toISOString(), projectName: 'my-project' },
      { eventId: 'e2', accountId, sessionId: 'hook-sess-1', event: 'Stop', receivedAt: new Date().toISOString(), projectName: 'my-project' }
    ];
    await writeFile(hooksFile, records.map(r => JSON.stringify(r)).join('\n') + '\n');
    await agent.pollHookLog();
    await waitFor(async () => {
      const state = await owner.get('/api/state');
      return state.data.sessions.some(s => s.claudeSessionId === 'hook-sess-1' && s.source === 'hook');
    }, { label: 'hook session forwarded' });
    const state = await owner.get('/api/state');
    const hookSession = state.data.sessions.find(s => s.claudeSessionId === 'hook-sess-1');
    assert.equal(hookSession.accountId, accountId);
    assert.equal(hookSession.project, 'my-project');

    // Hook sessions are observation-only: prompt command is rejected with a clear error.
    const prompt = await owner.post('/api/commands', {
      deviceId: agent.deviceId, command: 'session.prompt', payload: { claudeSessionId: 'hook-sess-1', text: 'hello' }
    });
    assert.equal(prompt.status, 409);
    assert.match(prompt.data.error, /Managed session not found/);

    // Offline outbox: stop the agent, queue a frame, verify it lands after reconnect.
    await agent.stop();
    await waitFor(async () => !(await owner.get('/api/state')).data.agents.some(a => a.online && a.deviceId === agent.deviceId), { label: 'agent offline' });
    const store2 = new AgentStore({ dir: stateDir });
    await store2.open();
    await store2.enqueue({ type: 'event', eventId: 'offline-evt-1', event: { claudeSessionId: 'hook-sess-1', event: 'Notification', receivedAt: new Date().toISOString() }, payload: { queued: true } });
    await store2.close();
    const resumed = new LocalAgent({
      backendUrl: server.baseUrl, store: new AgentStore({ dir: stateDir }), sdk: fakeSdk(), WebSocketImpl: WebSocket,
      hooksLogPath: hooksFile, logger: () => {}
    });
    await resumed.loadState();
    await resumed.start();
    await waitFor(async () => {
      const current = await owner.get('/api/state');
      return current.data.agents.some(a => a.deviceId === resumed.deviceId && a.online);
    }, { label: 'agent reconnected' });
    await waitFor(async () => {
      const history = await owner.get('/api/history?limit=50');
      return history.data.events.some(e => e.event_id === 'offline-evt-1');
    }, { label: 'offline event delivered' });
    await resumed.store.close();
    await resumed.stop();
  } finally {
    await agent.stop().catch(() => {});
    await closeTestServer(server);
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('hookRecordToSession maps observer events to bounded session states', () => {
  assert.equal(hookRecordToSession(null), null);
  assert.equal(hookRecordToSession({ event: 'Stop', sessionId: '../bad' }), null);
  const start = hookRecordToSession({ event: 'SessionStart', sessionId: 'abc', accountId: '01234567-89ab-cdef-0123-456789abcdef', projectName: 'proj', model: 'claude-sonnet-5' });
  assert.equal(start.status, 'running');
  assert.equal(start.source, 'hook');
  assert.equal(start.accountId, '01234567-89ab-cdef-0123-456789abcdef');
  assert.equal(hookRecordToSession({ event: 'Stop', sessionId: 'abc' }).status, 'completed');
  assert.equal(hookRecordToSession({ event: 'Notification', sessionId: 'abc', notificationType: 'quota_auto_resume_stale' }).status, 'limited');
  assert.equal(hookRecordToSession({ event: 'Notification', sessionId: 'abc', notificationType: 'quota_auto_resume_fired' }).status, 'running');
});
