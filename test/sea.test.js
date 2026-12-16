import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// End-to-end check of the single-executable (Node SEA) agent path used by the
// Windows desktop installer: `rcc-agent hook-observer <uuid>` must write the
// observer event log and `rcc-agent hook-bridge <uuid>` must fail open (exit 0,
// empty stdout) when the local bridge API is unreachable. Skips if the SEA
// binary has not been built (npm run bundle:agent).

const BIN = resolve('build', process.platform === 'win32' ? 'rcc-agent.exe' : 'rcc-agent');
const ACCOUNT = '01234567-89ab-cdef-0123-456789abcdef';

async function exists(path) {
  try { await readFile(path); return true; } catch { return false; }
}

function runSea(args, { input = '', env = {} } = {}) {
  return new Promise(resolveExit => {
    const child = spawn(BIN, args, { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', d => { stdout += d; });
    child.stderr.on('data', d => { stderr += d; });
    child.stdin.end(input);
    child.on('close', code => resolveExit({ code, stdout, stderr }));
  });
}

test('single-executable agent handles hook-observer and hook-bridge subcommands', async t => {
  if (!(await exists(BIN))) { t.skip('build/rcc-agent not built (run: npm run bundle:agent)'); return; }
  const home = await mkdtemp(join(tmpdir(), 'rcc-sea-home-'));
  try {
    // The observer writes ~/.rcc/claude-code-events.jsonl relative to HOME.
    const observer = await runSea(['hook-observer', ACCOUNT], {
      input: JSON.stringify({ session_id: 'sea-session-1', hook_event_name: 'Stop', cwd: '/tmp/sea-project' }),
      env: { HOME: home, USERPROFILE: home, RCC_STATE_DIR: join(home, '.rcc') }
    });
    assert.equal(observer.code, 0, observer.stderr);
    assert.equal(observer.stdout.trim(), '', 'observer never prints a hook decision');
    const log = await readFile(join(home, '.rcc', 'claude-code-events.jsonl'), 'utf8');
    const record = JSON.parse(log.trim().split('\n').at(-1));
    assert.equal(record.event, 'Stop');
    assert.equal(record.accountId, ACCOUNT);
    assert.equal(record.sessionId, 'sea-session-1');
    assert.equal(record.projectName, 'sea-project');

    // Bridge with unreachable local API -> fail open: no output, exit 0.
    const bridge = await runSea(['hook-bridge', ACCOUNT], {
      input: JSON.stringify({ session_id: 'sea-session-1', hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'rm -rf /' }, cwd: '/tmp/sea-project' }),
      env: { RCC_BRIDGE_PORT: '1', RCC_BRIDGE_TIMEOUT: '2' }
    });
    assert.equal(bridge.code, 0, bridge.stderr);
    assert.equal(bridge.stdout.trim(), '', 'bridge prints nothing when the agent is offline');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
