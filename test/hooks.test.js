import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { EVENTS, commandFor, installHooks, removeHooks, sanitizeEvent } from '../integration/claude-code/hooks.js';
const id = '01234567-89ab-cdef-0123-456789abcdef';
test('hook install preserves existing hooks and is idempotent', () => {
  const original = { model: 'example', hooks: { Stop: [{ hooks: [{ type: 'command', command: 'existing' }] }] } };
  const result = installHooks(original, 'rcc'); const twice = installHooks(result, 'rcc');
  assert.deepEqual(result, twice); assert.equal(original.hooks.Stop.length, 1); assert.equal(result.hooks.Stop.length, 2);
  for (const event of EVENTS) assert.ok(result.hooks[event]);
  assert.deepEqual(removeHooks(result, 'rcc'), original);
});
test('remove retains unrelated hooks in shared group', () => {
  const input = {hooks:{Stop:[{matcher:'x',hooks:[{type:'command',command:'rcc'},{type:'command',command:'other'}]}]}};
  assert.deepEqual(removeHooks(input,'rcc'), {hooks:{Stop:[{matcher:'x',hooks:[{type:'command',command:'other'}]}]}});
});
test('command construction rejects shell injection', () => { assert.match(commandFor('C:\\Program Files\\node.exe','C:\\RCC\\receive.js',id), /node\.exe/); assert.throws(() => commandFor('/bin/node','/tmp/$(evil)',id)); assert.throws(() => commandFor('/bin/node','/tmp/a','bad')); });
test('event metadata excludes sensitive content and validates routing', () => {
  const event = sanitizeEvent({session_id:'session_1',hook_event_name:'PermissionRequest',tool_input:{secret:'private'},cwd:'/private/project',transcript_path:'/private/transcript.jsonl'},id);
  assert.equal(event.accountId,id); assert.equal(event.sessionId,'session_1'); assert.equal(event.projectName,'project');
  assert.equal(event.transcriptAvailable,true); assert.ok(!JSON.stringify(event).includes('/private'));
  assert.ok(!JSON.stringify(event).includes('secret'));
  assert.equal(sanitizeEvent({session_id:'../bad',hook_event_name:'Stop'},id),null);
  assert.equal(sanitizeEvent({session_id:'session',hook_event_name:'Other'},id),null);
  assert.equal(sanitizeEvent({session_id:'session',hook_event_name:'Stop'},'bad'),null);
});
test('required hook events are registered and quota notices are classified without private message text', () => {
  for (const name of ['SessionStart','SessionEnd','Stop','StopFailure','Notification','PermissionRequest','Elicitation','PreToolUse','PostToolUse']) assert.ok(EVENTS.includes(name));
  for (const type of ['quota_auto_resume_fired','quota_auto_resume_stale','quota_auto_resume_disabled']) {
    const event = sanitizeEvent({session_id:'session1',hook_event_name:'Notification',notification_type:type,message:'private user content'},id);
    assert.equal(event.notificationType,type); assert.ok(event.action); assert.ok(!JSON.stringify(event).includes('private user content'));
  }
  const unknown = sanitizeEvent({session_id:'session1',hook_event_name:'Notification',notification_type:'unknown',message:'private'},id);
  assert.equal(unknown.notificationType,undefined);
});
