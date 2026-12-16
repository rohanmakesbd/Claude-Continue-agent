import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import WebSocket from 'ws';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { LocalAgent } from '../local-agent/main.js';
import { AgentStore } from '../local-agent/store.js';
import { createTestServer, closeTestServer, Client, waitFor } from './helpers.js';
import { resolveHookOutput } from '../integration/claude-code/receiver-bridge.js';

function fakeSdk() {
  return { query() { throw new Error('not used'); } };
}

async function setupBridge() {
  const server = await createTestServer({ pushSender: async () => {} });
  const owner = new Client(server.baseUrl);
  await owner.login();
  const pairing = await owner.post('/api/device-pairings', { kind: 'desktop' });
  const stateDir = await mkdtemp(join(tmpdir(), 'rcc-bridge-'));
  const agent = new LocalAgent({
    backendUrl: server.baseUrl, store: new AgentStore({ dir: stateDir }), sdk: fakeSdk(), WebSocketImpl: WebSocket,
    hooksLogPath: join(stateDir, 'hooks.jsonl'), logger: () => {}, localApi: true, localApiPort: 0, localToken: 'bridge-test-token'
  });
  await agent.loadState();
  await agent.pair(pairing.data.code, { name: 'Bridge PC', kind: 'desktop' });
  await agent.start();
  await waitFor(async () => (await owner.get('/api/state')).data.agents.some(a => a.deviceId === agent.deviceId && a.online), { label: 'agent online' });
  const port = agent.localApi.port;
  // Phone for remote decisions.
  const phonePair = await owner.post('/api/device-pairings', { kind: 'mobile' });
  const phone = new Client(server.baseUrl);
  await phone.login();
  await phone.post('/api/device-pairings/claim', { code: phonePair.data.code, name: 'Phone', kind: 'mobile' });
  return { server, owner, agent, phone, port, stateDir };
}

async function runBridge(input, { port, accountId = '01234567-89ab-cdef-0123-456789abcdef', env = {} } = {}) {
  const child = spawn(process.execPath, ['integration/claude-code/receiver-bridge.js', accountId], {
    cwd: resolve('.'), env: { ...process.env, RCC_BRIDGE_PORT: String(port), RCC_LOCAL_TOKEN: 'bridge-test-token', RCC_BRIDGE_TIMEOUT: '20', ...env },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  let stdout = ''; let stderr = '';
  child.stdout.on('data', d => { stdout += d; });
  child.stderr.on('data', d => { stderr += d; });
  child.stdin.end(JSON.stringify(input));
  const code = await new Promise(resolveExit => child.on('close', resolveExit));
  return { code, stdout, stderr };
}

test('hook bridge routes PermissionRequest to the phone and returns exact Claude Code JSON', async () => {
  const { server, owner, agent, phone, port, stateDir } = await setupBridge();
  try {
    const hookInput = {
      session_id: 'bridge-session-1', cwd: '/home/me/project', hook_event_name: 'PermissionRequest',
      tool_name: 'Bash', tool_input: { command: 'npm test', description: 'Run tests' },
      permission_suggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm test' }], behavior: 'allow', destination: 'session' }]
    };
    const bridgePromise = runBridge(hookInput, { port });
    // Wait for the permission request on the owner/phone view.
    const pending = await waitFor(async () => {
      const state = await phone.get('/api/state');
      return state.data.permissions.find(p => p.toolName === 'Bash' && p.summary.includes('npm test'));
    }, { label: 'bridge permission on phone' });
    assert.equal(pending.risk, 'high');
    assert.equal(pending.claudeSessionId, 'bridge-session-1');
    assert.equal(pending.suggestions.length, 1);
    // Approve "always" (session) so updatedPermissions are echoed back.
    const decision = await phone.post(`/api/permissions/${pending.id}/decide`, { behavior: 'allow', scope: 'session' });
    assert.equal(decision.status, 200, JSON.stringify(decision.data));
    const { stdout, code } = await bridgePromise;
    assert.equal(code, 0);
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.hookSpecificOutput.hookEventName, 'PermissionRequest');
    assert.equal(parsed.hookSpecificOutput.decision.behavior, 'allow');
    assert.equal(parsed.hookSpecificOutput.decision.updatedPermissions.length, 1);
  } finally {
    await agent.stop(); try { await agent.store?.close?.(); } catch { /* ignore */ }
    await closeTestServer(server); await rm(stateDir, { recursive: true, force: true });
  }
});

test('hook bridge answers AskUserQuestion with updatedInput answers', async () => {
  const { server, agent, phone, port, stateDir } = await setupBridge();
  try {
    const hookInput = {
      session_id: 'bridge-session-2', cwd: '/home/me/project', hook_event_name: 'PermissionRequest', tool_name: 'AskUserQuestion',
      tool_input: {
        questions: [
          { question: 'Which database?', header: 'DB', multiSelect: false, options: [{ label: 'SQLite', description: '' }, { label: 'Postgres', description: '' }] }
        ]
      }
    };
    const bridgePromise = runBridge(hookInput, { port });
    const pending = await waitFor(async () => {
      const state = await phone.get('/api/state');
      return state.data.questions.find(q => q.kind === 'question' && q.questions?.[0]?.question === 'Which database?');
    }, { label: 'bridge question on phone' });
    const answer = await phone.post(`/api/questions/${pending.id}/answer`, { answers: { 'Which database?': 'Postgres' } });
    assert.equal(answer.status, 200, JSON.stringify(answer.data));
    const { stdout } = await bridgePromise;
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.hookSpecificOutput.decision.behavior, 'allow');
    assert.deepEqual(parsed.hookSpecificOutput.decision.updatedInput.answers, { 'Which database?': 'Postgres' });
    assert.equal(parsed.hookSpecificOutput.decision.updatedInput.questions.length, 1);
  } finally {
    await agent.stop(); try { await agent.store?.close?.(); } catch { /* ignore */ }
    await closeTestServer(server); await rm(stateDir, { recursive: true, force: true });
  }
});

test('hook bridge handles Elicitation accept/decline and fail-open when offline', async () => {
  const { server, agent, phone, port, stateDir } = await setupBridge();
  try {
    const hookInput = {
      session_id: 'bridge-session-3', cwd: '/home/me/project', hook_event_name: 'Elicitation',
      mcp_server_name: 'deploy-desk', mode: 'form', message: 'Release details',
      requested_schema: { type: 'object', properties: { version: { type: 'string', title: 'Version' }, channel: { type: 'string', enum: ['beta', 'stable'] } }, required: ['version'] }
    };
    const bridgePromise = runBridge(hookInput, { port });
    const pending = await waitFor(async () => {
      const state = await phone.get('/api/state');
      return state.data.questions.find(q => q.kind === 'elicitation');
    }, { label: 'elicitation on phone' });
    assert.equal(pending.elicitation.mcpServerName, 'deploy-desk');
    assert.equal(pending.elicitation.fields.length, 2);
    assert.deepEqual(pending.elicitation.fields.find(f => f.name === 'channel').enumValues, ['beta', 'stable']);
    const answer = await phone.post(`/api/questions/${pending.id}/answer`, { answers: { version: '2.1.0', channel: 'beta' } });
    assert.equal(answer.status, 200, JSON.stringify(answer.data));
    const { stdout } = await bridgePromise;
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.hookSpecificOutput.action, 'accept');
    assert.equal(parsed.hookSpecificOutput.content.version, '2.1.0');

    // Fail-open: when the bridge cannot reach a running agent it prints nothing.
    const offline = await runBridge({ hookEventName: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'ls' }, session_id: 's' }, { port: 1 });
    assert.equal(offline.code, 0);
    assert.equal(offline.stdout, '');

    // Fail-open when the agent is connected but nobody answers before the timeout.
    const quick = await runBridge({
      session_id: 'bridge-timeout', hook_event_name: 'PermissionRequest', tool_name: 'Bash',
      tool_input: { command: 'touch x' }, cwd: '/tmp'
    }, { port, env: { RCC_BRIDGE_TIMEOUT: '2' } });
    assert.equal(quick.stdout, '');
  } finally {
    await agent.stop(); try { await agent.store?.close?.(); } catch { /* ignore */ }
    await closeTestServer(server); await rm(stateDir, { recursive: true, force: true });
  }
});

test('hook bridge forwards metadata-only events without blocking and respects its timeout', async () => {
  const { server, owner, agent, port, stateDir } = await setupBridge();
  try {
    const started = Date.now();
    const quick = await runBridge({ session_id: 'obs-session', cwd: '/home/me/my-app', hook_event_name: 'SessionStart', model: 'claude-sonnet-5' }, { port });
    assert.equal(quick.code, 0);
    assert.equal(quick.stdout, '');
    assert.ok(Date.now() - started < 5000, 'Observation path must not wait for the bridge timeout');
    await waitFor(async () => {
      const state = await owner.get('/api/state');
      return state.data.sessions.some(s => s.claudeSessionId === 'obs-session' && s.project === 'my-app');
    }, { label: 'hook session via local API' });
  } finally {
    await agent.stop(); try { await agent.store?.close?.(); } catch { /* ignore */ }
    await closeTestServer(server); await rm(stateDir, { recursive: true, force: true });
  }
});

test('resolveHookOutput maps decisions to documented Claude Code hook output', () => {
  const perm = { hook_event_name: 'PermissionRequest', tool_name: 'Bash' };
  assert.deepEqual(resolveHookOutput(perm, { ok: true, action: 'allowed' }), { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });
  assert.deepEqual(resolveHookOutput(perm, { ok: true, action: 'denied', message: 'no' }), { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: 'no' } } });
  assert.equal(resolveHookOutput(perm, { ok: true, action: 'timeout' }), null);
  assert.equal(resolveHookOutput(perm, null), null);
  const ask = { hook_event_name: 'PermissionRequest', tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Q' }] } };
  const answered = resolveHookOutput(ask, { ok: true, action: 'answered', answers: { Q: 'A' } });
  assert.deepEqual(answered.hookSpecificOutput.decision.updatedInput.answers, { Q: 'A' });
  assert.equal(resolveHookOutput(ask, { ok: true, action: 'answered', answers: {} }), null);
  const elicitation = { hook_event_name: 'Elicitation' };
  assert.deepEqual(resolveHookOutput(elicitation, { ok: true, action: 'decline' }), { hookSpecificOutput: { hookEventName: 'Elicitation', action: 'decline' } });
  assert.deepEqual(resolveHookOutput(elicitation, { ok: true, action: 'accept', content: { a: 1 } }), { hookSpecificOutput: { hookEventName: 'Elicitation', action: 'accept', content: { a: 1 } } });
  const pre = { hook_event_name: 'PreToolUse' };
  assert.deepEqual(resolveHookOutput(pre, { ok: true, action: 'deny', message: 'x' }).hookSpecificOutput.permissionDecision, 'deny');
  const ups = { hook_event_name: 'UserPromptSubmit' };
  assert.deepEqual(resolveHookOutput(ups, { ok: true, prompt: 'Continue now' }), { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: 'Continue now' } });
});

test('hook manager installs observer and bridge hooks with backup, preserves unrelated settings, and diagnoses', async () => {
  const { diagnoseHooks, installHooksForAccount, removeHooksForAccount } = await import('../integration/claude-code/hooks-manager.js');
  const dir = await mkdtemp(join(tmpdir(), 'rcc-hooks-'));
  const settings = join(dir, 'settings.json');
  const account = '01234567-89ab-cdef-0123-456789abcdef';
  try {
    const original = { model: 'existing', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'other-tool' }] }] } };
    await writeFile(settings, JSON.stringify(original));
    const before = await diagnoseHooks({ accountId: account, settingsPath: settings, runCli: false });
    assert.equal(before.configuration, 'valid');
    assert.equal(before.rccHookCount, 0);
    assert.equal(before.rccBridgeHookCount, 0);
    assert.match(before.controlCapability, /metadata observation only/);

    const installed = await installHooksForAccount({ accountId: account, settingsPath: settings, bridge: true });
    assert.ok(installed.backup);
    const afterInstall = JSON.parse(await readFile(settings, 'utf8'));
    assert.equal(afterInstall.hooks.Stop.length, 3); // unrelated hook kept + observer + bridge
    for (const event of ['SessionStart', 'Stop', 'PostToolUse', 'Notification', 'PermissionRequest', 'Elicitation', 'PreToolUse', 'SessionEnd']) {
      assert.ok(Array.isArray(afterInstall.hooks[event]) && afterInstall.hooks[event].length >= 1, `missing ${event}`);
    }
    const bridgeEntry = afterInstall.hooks.PermissionRequest.find(group => group.hooks.some(h => h.command.includes('receiver-bridge.js')));
    assert.ok(bridgeEntry);
    assert.ok(bridgeEntry.hooks[0].timeout >= 300);
    const diag = await diagnoseHooks({ accountId: account, settingsPath: settings, runCli: false });
    assert.ok(diag.rccHookCount > 0);
    assert.ok(diag.rccBridgeHookCount > 0);
    assert.match(diag.controlCapability, /interactive bridge installed/);
    // Installing twice is idempotent (no duplicate hook entries).
    const second = await installHooksForAccount({ accountId: account, settingsPath: settings, bridge: true });
    assert.ok(second.backup);
    const twice = JSON.parse(await readFile(settings, 'utf8'));
    const bridgeCommands = twice.hooks.PermissionRequest.flatMap(g => g.hooks).filter(h => h.command.includes('receiver-bridge.js'));
    assert.equal(bridgeCommands.length, 1);
    // Removing all RCC hooks restores the user's original settings exactly.
    const removed = await removeHooksForAccount({ accountId: account, settingsPath: settings, mode: 'all' });
    assert.equal(removed.changed, true);
    assert.deepEqual(JSON.parse(await readFile(settings, 'utf8')), original);
    // Managed settings are never touched.
    await assert.rejects(installHooksForAccount({ accountId: account, settingsPath: join(dir, 'managed-settings.json') }));
  } finally { await rm(dir, { recursive: true, force: true }); }
});
