#!/usr/bin/env node
// RCC interactive Claude Code bridge (opt-in, installed by explicit account
// hook installation). Invoked by Claude Code as a command hook.
//
// It forwards a permission/question request to the RCC local agent on
// 127.0.0.1 (127.0.0.1:47631 by default) and waits up to RCC_BRIDGE_TIMEOUT
// seconds for your Allow/Deny or question answer from the RCC web/mobile
// dashboard. When the agent is unreachable, times out, or has no decision,
// the bridge prints NOTHING and exits 0 so Claude Code falls back to its
// normal terminal prompt. Fail-open is deliberate: RCC must never silently
// block or auto-approve work.
import { randomUUID } from 'node:crypto';

const DEFAULT_PORT = 47631;
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

function argValue(flag) {
  const index = process.argv.indexOf(flag);
  return index === -1 ? null : process.argv[index + 1];
}

function emit(decision) {
  if (decision === null || decision === undefined) return;
  process.stdout.write(JSON.stringify(decision));
}

async function readStdin() {
  let input = '';
  const limit = 512 * 1024;
  for await (const chunk of process.stdin) {
    input += chunk;
    if (Buffer.byteLength(input) > limit) return null;
  }
  return input;
}

export function bridgePort() {
  return Number(process.env.RCC_BRIDGE_PORT) || DEFAULT_PORT;
}
export function bridgeTimeoutSeconds() {
  return Number(process.env.RCC_BRIDGE_TIMEOUT) || 300;
}

const BASE_URL = () => `http://127.0.0.1:${bridgePort()}`;

async function postJson(path, body, { headers = {}, timeoutMs = 5000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${BASE_URL()}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body), signal: controller.signal
    });
    let data = null;
    try { data = await response.json(); } catch { /* empty */ }
    return { status: response.status, data };
  } finally { clearTimeout(timer); }
}

// Converts a bridge request into the exact JSON hook output Claude Code reads.
export function resolveHookOutput(request, result) {
  if (!result || !result.ok) return null;
  if (request.hook_event_name === 'PermissionRequest') {
    if (request.tool_name === 'AskUserQuestion') {
      if (result.action === 'denied') return null; // terminal prompt still applies
      const input = request.tool_input && typeof request.tool_input === 'object' ? request.tool_input : {};
      const answers = result.answers && typeof result.answers === 'object' ? result.answers : {};
      if (!Object.keys(answers).length && !result.response) return null;
      return {
        hookSpecificOutput: {
          hookEventName: 'PermissionRequest',
          decision: {
            behavior: 'allow',
            updatedInput: { questions: input.questions || [], ...(result.response ? { response: result.response } : { answers }) }
          }
        }
      };
    }
    if (result.action === 'allowed') {
      const decision = { behavior: 'allow' };
      if (Array.isArray(result.updatedPermissions) && result.updatedPermissions.length) decision.updatedPermissions = result.updatedPermissions;
      return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } };
    }
    if (result.action === 'denied') {
      return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: result.message || 'Denied from RCC' } } };
    }
    return null;
  }
  if (request.hook_event_name === 'Elicitation') {
    const action = ['accept', 'decline', 'cancel'].includes(result.action) ? result.action : null;
    if (!action) return null;
    const output = { hookSpecificOutput: { hookEventName: 'Elicitation', action } };
    if (action === 'accept' && result.content && typeof result.content === 'object') output.hookSpecificOutput.content = result.content;
    return output;
  }
  if (request.hook_event_name === 'PreToolUse') {
    const decision = ['allow', 'deny', 'ask'].includes(result.action) ? result.action : null;
    if (!decision) return null;
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse', permissionDecision: decision,
        permissionDecisionReason: result.message || 'Decided from RCC'
      }
    };
  }
  if (request.hook_event_name === 'UserPromptSubmit') {
    if (typeof result.prompt !== 'string' || !result.prompt) return null;
    return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: result.prompt.slice(0, 4000) } };
  }
  return null;
}

async function main(argv = process.argv.slice(2)) {
  const accountId = argv[0];
  const timeoutSeconds = bridgeTimeoutSeconds();
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(accountId || '')) return;
  const raw = await readStdin().catch(() => null);
  if (!raw) return;
  let input;
  try { input = JSON.parse(raw); } catch { return; }
  if (!input || typeof input !== 'object' || typeof input.hook_event_name !== 'string') return;
  const secret = process.env.RCC_LOCAL_TOKEN || '';

  // Metadata-only events are fire-and-forget: never delay Claude for them.
  const observational = !['PermissionRequest', 'Elicitation', 'PreToolUse', 'UserPromptSubmit'].includes(input.hook_event_name);
  if (observational) {
    if (!SAFE_ID.test(String(input.session_id || ''))) return;
    postJson('/local/event', {
      accountId, event: {
        eventId: randomUUID(), sessionId: input.session_id, event: input.hook_event_name,
        projectName: typeof input.cwd === 'string' ? input.cwd.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1)?.slice(0, 200) : undefined,
        model: typeof input.model === 'string' ? input.model : undefined, receivedAt: new Date().toISOString()
      }
    }, { headers: { 'x-rcc-local-token': secret }, timeoutMs: 1500 }).catch(() => {});
    return;
  }

  // Blocking events: forward to the local agent and wait for the remote decision.
  const request = {
    accountId,
    requestId: randomUUID(),
    hookEventName: input.hook_event_name,
    payload: input,
    sessionId: typeof input.session_id === 'string' && SAFE_ID.test(input.session_id) ? input.session_id : '',
    timeoutSeconds
  };
  const forwarded = await postJson('/local/request', request, {
    headers: { 'x-rcc-local-token': secret }, timeoutMs: Math.min(10000, (timeoutSeconds + 5) * 1000)
  }).catch(() => null);
  if (!forwarded || forwarded.status !== 200 || !forwarded.data?.token) return;
  const result = forwarded.data.result && typeof forwarded.data.result === 'object' ? forwarded.data.result : null;
  if (!result) return;
  if (result.action === 'timeout' || result.action === 'unavailable') return;
  const output = resolveHookOutput(input, result);
  if (output) emit(output);
  // A prompt answer (Stop hook resume) is delivered via UserPromptSubmit
  // additionalContext; nothing else to print here.
}

// Exported so the bundled SEA agent can act as the hook entry point
// (`rcc-agent hook-bridge <accountId>`).
export async function runBridgeCli(argv = process.argv.slice(2)) {
  return main(argv).catch(() => { /* fail-open: never block Claude */ }).finally(() => { process.exitCode = 0; });
}

const isDirectRun = process.argv[1] && /receiver-bridge\.js$/.test(process.argv[1]);
if (isDirectRun) {
  runBridgeCli(process.argv.slice(2));
}
