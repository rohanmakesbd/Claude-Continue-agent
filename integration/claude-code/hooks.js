import { observeQuotaNotification } from './auto-continue.js';

// Claude Code hook events the push-only observer records (metadata only).
// Permission decisions and user answers are intentionally NOT emitted by the
// observer. The interactive bridge (receiver-bridge.js) uses BRIDGE_EVENTS
// instead and is installed only when explicitly requested.
export const EVENTS = [
  'SessionStart', 'SessionEnd', 'Stop', 'StopFailure', 'Notification',
  'PermissionRequest', 'Elicitation', 'PreToolUse', 'PostToolUse', 'UserPromptSubmit'
];

// Events where the interactive bridge may answer for the human. Each of these
// supports a decision/answer mechanism documented in the Claude Code hooks
// reference: PermissionRequest.decision, Elicitation.action, PreToolUse
// permissionDecision, UserPromptSubmit additionalContext for resume.
export const BRIDGE_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PermissionRequest', 'Elicitation', 'Stop', 'SessionEnd'];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const QUOTA_NOTIFICATIONS = new Set([
  'quota_auto_resume_fired', 'quota_auto_resume_stale', 'quota_auto_resume_disabled'
]);
const safePath = /^[A-Za-z0-9_ .:\\/\-]+$/;

export function commandFor(nodePath, receiverPath, accountId, mode = '') {
  if (!safePath.test(nodePath) || !safePath.test(receiverPath) || !UUID.test(accountId)) throw new Error('Unsafe executable path or account ID');
  // A bundled single-executable agent passes `mode` ('hook-observer' or
  // 'hook-bridge') as the argument before the account UUID.
  if (mode) {
    if (!/^[a-z-]{1,32}$/.test(mode)) throw new Error('Unsafe hook mode');
    return `"${nodePath}" ${mode} ${accountId}`;
  }
  return `"${nodePath}" "${receiverPath}" ${accountId}`;
}

function addCommandHook(copy, event, entry) {
  copy.hooks ??= {};
  copy.hooks[event] ??= [];
  if (!Array.isArray(copy.hooks[event])) throw new Error(`Invalid ${event} hooks`);
  const command = entry.command;
  if (!copy.hooks[event].some(group => Array.isArray(group?.hooks) && group.hooks.some(h => h?.type === 'command' && h.command === command))) {
    copy.hooks[event].push({ hooks: [entry] });
  }
}

export function installHooks(settings, command) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('Settings must be an object');
  const copy = structuredClone(settings);
  if (copy.hooks !== undefined && (!copy.hooks || typeof copy.hooks !== 'object' || Array.isArray(copy.hooks))) throw new Error('Invalid hooks setting');
  for (const event of EVENTS) addCommandHook(copy, event, { type: 'command', command, timeout: 5 });
  return copy;
}

function stripCommand(copy, events, command) {
  for (const event of events) {
    if (!Array.isArray(copy.hooks?.[event])) continue;
    copy.hooks[event] = copy.hooks[event].map(group => {
      if (!Array.isArray(group?.hooks)) return group;
      return { ...group, hooks: group.hooks.filter(h => !(h?.type === 'command' && h.command === command)) };
    }).filter(group => !Array.isArray(group?.hooks) || group.hooks.length);
    if (!copy.hooks[event].length) delete copy.hooks[event];
  }
  if (copy.hooks && !Object.keys(copy.hooks).length) delete copy.hooks;
}

export function removeHooks(settings, command) {
  const copy = structuredClone(settings);
  stripCommand(copy, EVENTS, command);
  return copy;
}

// Interactive bridge hooks. The timeout on blocking events (PermissionRequest,
// Elicitation, PreToolUse) is long enough for a remote phone decision; the
// bridge itself gives up slightly before the timeout and prints nothing so the
// terminal prompt still works.
export function installBridgeHooks(settings, command) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('Settings must be an object');
  const copy = structuredClone(settings);
  if (copy.hooks !== undefined && (!copy.hooks || typeof copy.hooks !== 'object' || Array.isArray(copy.hooks))) throw new Error('Invalid hooks setting');
  const timeouts = { PermissionRequest: 330, Elicitation: 330, PreToolUse: 330, UserPromptSubmit: 10, SessionStart: 10, Stop: 10, SessionEnd: 10 };
  for (const event of BRIDGE_EVENTS) addCommandHook(copy, event, { type: 'command', command, timeout: timeouts[event] || 30 });
  return copy;
}

export function removeBridgeHooks(settings, command) {
  const copy = structuredClone(settings);
  stripCommand(copy, BRIDGE_EVENTS, command);
  return copy;
}

// Deliberately persist metadata only: transcripts, prompt text, commands, file paths,
// tool inputs/outputs, and permission payloads may contain private data.
export function sanitizeEvent(input, accountId, receivedAt = new Date().toISOString()) {
  if (!input || typeof input !== 'object' || !EVENTS.includes(input.hook_event_name) || !UUID.test(accountId || '')) return null;
  if (typeof input.session_id !== 'string' || !SAFE_ID.test(input.session_id)) return null;
  const event = {
    accountId,
    sessionId: input.session_id,
    event: input.hook_event_name,
    receivedAt
  };
  if (typeof input.cwd === 'string' && input.cwd.length <= 2048) {
    const projectName = input.cwd.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1);
    if (projectName && projectName.length <= 200) event.projectName = projectName;
  }
  if (typeof input.transcript_path === 'string' && input.transcript_path.length <= 4096) event.transcriptAvailable = true;
  if (input.hook_event_name === 'Notification' && typeof input.notification_type === 'string' && QUOTA_NOTIFICATIONS.has(input.notification_type)) {
    event.notificationType = input.notification_type;
    Object.assign(event, observeQuotaNotification(input.notification_type));
  }
  if (input.hook_event_name === 'SessionStart' && typeof input.source === 'string' && ['startup', 'resume', 'clear', 'compact'].includes(input.source)) event.startSource = input.source;
  if (input.hook_event_name === 'PreToolUse' && typeof input.tool_name === 'string' && /^[A-Za-z0-9_.:-]{1,80}$/.test(input.tool_name)) event.toolName = input.tool_name;
  if (typeof input.model === 'string' && /^[A-Za-z0-9_.:-]{1,80}$/.test(input.model)) event.model = input.model;
  return event;
}

// Hook event names that can block/decide. The push-only observer must never
// emit output for these; only the interactive bridge may answer.
export const DECISION_EVENTS = ['PermissionRequest', 'PreToolUse', 'Elicitation', 'UserPromptSubmit'];

export function assertObserverIsNonBlocking(output) {
  if (output === undefined || output === null || output === '') return true;
  throw new Error('Observer hooks must not emit decisions');
}
