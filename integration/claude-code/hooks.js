// Pure helpers for Claude Code's documented command-hook settings.
export const EVENTS = ['SessionStart', 'SessionEnd', 'Stop', 'Notification', 'PermissionRequest'];
export function commandFor(nodePath, receiverPath, accountId) {
  // Refuse shell metacharacters rather than attempting platform-dependent escaping.
  const safePath = /^[A-Za-z0-9_ .:\\/\-]+$/;
  if (!safePath.test(nodePath) || !safePath.test(receiverPath) || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(accountId)) throw new Error('Unsafe executable path or account ID');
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
export function sanitizeEvent(input, accountId) {
  if (!input || typeof input !== 'object' || !EVENTS.includes(input.hook_event_name)) return null;
  if (typeof input.session_id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(input.session_id)) return null;
  return { accountId, sessionId: input.session_id, event: input.hook_event_name, receivedAt: new Date().toISOString() };
}
