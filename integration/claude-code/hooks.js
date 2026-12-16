import { observeQuotaNotification } from './auto-continue.js';

// Claude Code hook events we observe without taking control of the session.
// Permission decisions and user answers are intentionally not emitted by the
// push-only observer. The managed-session bridge (bridge.js) is a separate,
// explicit opt-in mode that does answer PermissionRequest/AskUserQuestion.
export const EVENTS = [
  'SessionStart', 'SessionEnd', 'Stop', 'StopFailure', 'Notification',
  'PermissionRequest', 'Elicitation', 'PreToolUse', 'PostToolUse', 'UserPromptSubmit'
];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const QUOTA_NOTIFICATIONS = new Set([
  'quota_auto_resume_fired', 'quota_auto_resume_stale', 'quota_auto_resume_disabled'
]);
const safePath = /^[A-Za-z0-9_ .:\\/\-]+$/;

export function commandFor(nodePath, receiverPath, accountId) {
  if (!safePath.test(nodePath) || !safePath.test(receiverPath) || !UUID.test(accountId)) throw new Error('Unsafe executable path or account ID');
  return `"${nodePath}" "${receiverPath}" ${accountId}`;
}

export function installHooks(settings, command) {
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('Settings must be an object');
  const copy = structuredClone(settings);
  if (copy.hooks !== undefined && (!copy.hooks || typeof copy.hooks !== 'object' || Array.isArray(copy.hooks))) throw new Error('Invalid hooks setting');
  copy.hooks ??= {};
  for (const event of EVENTS) {
    copy.hooks[event] ??= [];
    if (!Array.isArray(copy.hooks[event])) throw new Error(`Invalid ${event} hooks`);
    if (!copy.hooks[event].some(group => Array.isArray(group?.hooks) && group.hooks.some(h => h?.type === 'command' && h.command === command))) {
      copy.hooks[event].push({ hooks: [{ type: 'command', command, timeout: 5 }] });
    }
  }
  return copy;
}

export function removeHooks(settings, command) {
  const copy = structuredClone(settings);
  for (const event of EVENTS) {
    if (!Array.isArray(copy.hooks?.[event])) continue;
    copy.hooks[event] = copy.hooks[event].map(group => {
      if (!Array.isArray(group?.hooks)) return group;
      return { ...group, hooks: group.hooks.filter(h => !(h?.type === 'command' && h.command === command)) };
    }).filter(group => !Array.isArray(group?.hooks) || group.hooks.length);
    if (!copy.hooks[event].length) delete copy.hooks[event];
  }
  if (copy.hooks && !Object.keys(copy.hooks).length) delete copy.hooks;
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

// Hook event names that can block/decide. The observer must never emit output
// for these; the managed-session bridge is the only component that may.
export const DECISION_EVENTS = ['PermissionRequest', 'PreToolUse', 'Elicitation', 'UserPromptSubmit'];

export function assertObserverIsNonBlocking(output) {
  if (output === undefined || output === null || output === '') return true;
  throw new Error('Observer hooks must not emit decisions');
}
