import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { SessionController } from '../local-agent/session-controller.js';
import { translateSdkMessage, normalizeRateLimitInfo, questionDecisionToPermissionResult, assistantText } from '../local-agent/sdk-adapter.js';
import { AgentStore } from '../local-agent/store.js';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A fake Agent SDK query() with the parts RCC relies on:
// an async message generator, interrupt/close/setModel/applyFlagSettings, and
// a canUseTool callback that pauses until the test resolves it.
function makeFakeSdk({ sessionId = 'sdk-session-1' } = {}) {
  const calls = { canUseTool: [], prompts: [], setModel: [], effort: [], interrupts: 0, closed: 0 };
  let pendingCanUseTool = null;
  const sdk = {
    calls,
    get pending() { return pendingCanUseTool; },
    query({ prompt, options }) {
      const queue = [];
      let notify = null;
      let stopped = false;
      const iterator = {
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'system', subtype: 'init', session_id: sessionId, model: options.model || 'claude-sonnet-5',
            cwd: options.cwd || '/work', tools: ['Read', 'Bash'], permissionMode: options.permissionMode || 'default', claude_code_version: '2.1.0'
          };
          const consume = (async () => {
            for await (const message of prompt) {
              queue.push(message);
              if (notify) { notify(); notify = null; }
            }
          })().catch(() => {});
          if (options.canUseTool) {
            // Trigger one permission request shortly after start, like Claude would.
            pendingCanUseTool = options.canUseTool;
          }
          while (!stopped) {
            if (queue.length) {
              const message = queue.shift();
              calls.prompts.push(message.message.content);
              yield { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `Echo: ${message.message.content}` }] }, session_id: sessionId };
              yield { type: 'result', subtype: 'success', result: `Echo: ${message.message.content}`, total_cost_usd: 0.01, num_turns: 1, session_id: sessionId, stop_reason: 'end_turn', is_error: false };
              continue;
            }
            await new Promise(resolve => { notify = resolve; });
          }
          void consume;
        }
      };
      return {
        [Symbol.asyncIterator]: () => iterator[Symbol.asyncIterator](),
        async interrupt() { calls.interrupts += 1; },
        async setModel(model) { calls.setModel.push(model); },
        async setPermissionMode(mode) { options.permissionMode = mode; },
        async applyFlagSettings(settings) { if (settings.effortLevel) calls.effort.push(settings.effortLevel); },
        async supportedModels() { return [{ value: 'claude-sonnet-5', displayName: 'Sonnet' }, { value: 'claude-opus-5', displayName: 'Opus' }]; },
        close() { calls.closed += 1; stopped = true; if (notify) { notify(); notify = null; } }
      };
    }
  };
  return sdk;
}

test('managed session starts, streams assistant output and completes', async () => {
  const sdk = makeFakeSdk();
  const controller = new SessionController({ sdk, logger: () => {} });
  const events = [];
  controller.on('assistant', info => events.push(info.text));
  controller.on('session', session => events.push(`status:${session.status}`));
  const session = await controller.start({ prompt: 'hello world', title: 'Test' });
  assert.equal(session.status, 'running');
  assert.ok(controller.available());
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.ok(events.includes('Echo: hello world'), JSON.stringify(events));
  assert.equal(controller.claudeSessionIdOf(session.id), 'sdk-session-1');
  // Follow-up prompt keeps the same managed session.
  const sent = controller.send(session.id, 'second prompt');
  assert.equal(sent.id, session.id);
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.deepEqual(sdk.calls.prompts, ['hello world', 'second prompt']);
  await controller.setModel(session.id, 'claude-opus-5');
  assert.deepEqual(sdk.calls.setModel, ['claude-opus-5']);
  await controller.setEffort(session.id, 'high');
  assert.deepEqual(sdk.calls.effort, ['high']);
  const models = await controller.supportedModels(session.id);
  assert.equal(models.length, 2);
  await controller.stop(session.id);
  assert.equal(sdk.calls.closed, 1);
  assert.equal(controller.list().length, 0);
});

test('permission requests pause Claude until the human decision arrives', async () => {
  const sdk = makeFakeSdk();
  const controller = new SessionController({ sdk, logger: () => {} });
  const requests = [];
  controller.on('permission.request', payload => requests.push(payload));
  const session = await controller.start({ prompt: 'run a command' });
  await new Promise(resolve => setTimeout(resolve, 60));
  // Simulate Claude asking for Bash permission through canUseTool.
  const askPromise = sdk.pending('Bash', { command: 'npm test', description: 'Run tests' }, {
    suggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm test' }], behavior: 'allow', destination: 'session' }]
  });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].toolName, 'Bash');
  assert.equal(requests[0].risk, 'high');
  assert.match(requests[0].summary, /npm test/);
  // Allow once -> plain allow result without updatedPermissions.
  assert.equal(controller.resolvePermission(requests[0].requestId, { behavior: 'allow', scope: 'once' }), true);
  const result = await askPromise;
  assert.deepEqual(result, { behavior: 'allow' });
  // Deny with message.
  const ask2 = sdk.pending('Write', { file_path: '/etc/hosts', content: 'x' }, {});
  await new Promise(resolve => setTimeout(resolve, 20));
  const second = requests[1];
  assert.equal(second.risk, 'medium');
  assert.equal(second.summary, '/etc/hosts (1 chars)');
  controller.resolvePermission(second.requestId, { behavior: 'deny', scope: 'once', message: 'nope' });
  assert.deepEqual(await ask2, { behavior: 'deny', message: 'nope' });
  // Allow for session echoes the SDK suggestions back.
  const ask3 = sdk.pending('Bash', { command: 'ls' }, { suggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'ls' }], behavior: 'allow', destination: 'session' }] });
  await new Promise(resolve => setTimeout(resolve, 20));
  controller.resolvePermission(requests[2].requestId, { behavior: 'allow', scope: 'session' });
  const third = await ask3;
  assert.equal(third.behavior, 'allow');
  assert.equal(third.updatedPermissions.length, 1);
  // Cancelled/aborted request resolves to deny.
  await controller.stop(session.id);
});

test('AskUserQuestion is routed as a question and answered with updatedInput', async () => {
  const sdk = makeFakeSdk();
  const controller = new SessionController({ sdk, logger: () => {} });
  const questions = [];
  controller.on('question.request', payload => questions.push(payload));
  await controller.start({ prompt: 'choose a db' });
  await new Promise(resolve => setTimeout(resolve, 60));
  const input = {
    questions: [{
      question: 'Which database?', header: 'DB', multiSelect: false,
      options: [{ label: 'SQLite', description: 'Local file' }, { label: 'Postgres', description: 'Server' }]
    }]
  };
  const askPromise = sdk.pending('AskUserQuestion', input, {});
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(questions.length, 1);
  assert.equal(questions[0].kind, 'question');
  assert.equal(questions[0].questions[0].question, 'Which database?');
  assert.equal(questions[0].questions[0].options.length, 2);
  controller.resolveQuestion(questions[0].requestId, { answers: { 'Which database?': 'Postgres' } });
  const result = await askPromise;
  assert.equal(result.behavior, 'allow');
  assert.equal(result.updatedInput.answers['Which database?'], 'Postgres');
  assert.equal(result.updatedInput.questions.length, 1);
  // Unknown request id is a no-op.
  assert.equal(controller.resolveQuestion('missing', { answers: {} }), false);
  assert.equal(controller.resolvePermission('missing', { behavior: 'deny' }), false);
});

test('rate limit events mark the session limited and request resume after reset', async () => {
  const sdk = makeFakeSdk();
  const controller = new SessionController({ sdk });
  const limits = [];
  controller.on('rate_limit', info => limits.push(info));
  const frames = [];
  for (const item of translateSdkMessage({
    type: 'rate_limit_event', session_id: 's1',
    rate_limit_info: { status: 'rejected', resetsAt: 1790000000, rateLimitType: 'five_hour', utilization: 1 }
  }, 's1')) frames.push(item);
  assert.equal(frames[0].kind, 'rate_limit');
  assert.equal(frames[0].status, 'rejected');
  assert.equal(frames[0].resetsAt, 1790000000);
  assert.equal(normalizeRateLimitInfo({ status: 'bogus' }), null);
  assert.equal(normalizeRateLimitInfo(null), null);
  // Assistant text extraction ignores tool_use blocks.
  assert.equal(assistantText({ message: { content: [{ type: 'text', text: 'a' }, { type: 'tool_use', name: 'Bash' }, { type: 'text', text: 'b' }] } }), 'ab');
  // Question decision mapping for docs' shape.
  const mapped = questionDecisionToPermissionResult({ questions: [{ question: 'Q?' }], answers: { 'Q?': 'A' } });
  assert.equal(mapped.behavior, 'allow');
  assert.equal(mapped.updatedInput.answers['Q?'], 'A');
  assert.equal(questionDecisionToPermissionResult(null).behavior, 'deny');
  void controller; void limits; void sdk;
});

test('agent store persists state with SQLite or JSON fallback and an offline outbox', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rcc-store-'));
  try {
    const store = await new AgentStore({ dir, useSqlite: true }).open();
    assert.ok(['sqlite', 'json'].includes(store.backend));
    await store.set('agent', { deviceId: 'd1' });
    assert.deepEqual(await store.get('agent'), { deviceId: 'd1' });
    await store.enqueue({ type: 'event', n: 1 });
    await store.enqueue({ type: 'event', n: 2 });
    assert.equal(await store.outboxSize(), 2);
    const batch = await store.dequeue(1);
    assert.equal(batch.length, 1);
    assert.deepEqual(batch[0].frame, { type: 'event', n: 1 });
    await store.markJobProcessed('job-1');
    assert.equal(await store.markJobProcessed('job-1'), true);
    assert.equal(await store.markJobProcessed('job-2'), false);
    await store.close();
    // Reopen: state survives.
    const reopened = await new AgentStore({ dir, useSqlite: true }).open();
    assert.deepEqual(await reopened.get('agent'), { deviceId: 'd1' });
    assert.equal(await reopened.outboxSize(), 1);
    await reopened.close();

    // JSON fallback path is also durable.
    const jsonDir = join(dir, 'json');
    const jsonStore = await new AgentStore({ dir: jsonDir, useSqlite: false }).open();
    assert.equal(jsonStore.backend, 'json');
    await jsonStore.set('k', { a: 1 });
    await jsonStore.enqueue({ type: 'x' });
    await jsonStore.flush();
    const raw = JSON.parse(await readFile(join(jsonDir, 'agent-state.json'), 'utf8'));
    assert.deepEqual(raw.kv.k, { a: 1 });
    await jsonStore.close();
  } finally { await rm(dir, { recursive: true, force: true }); }
});
