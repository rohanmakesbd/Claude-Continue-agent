import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { mkdtemp, readFile, writeFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
const account = '01234567-89ab-cdef-0123-456789abcdef';
test('CLI installs, backs up and removes hooks without losing other settings', async () => {
 const dir = await mkdtemp(join(tmpdir(), 'rcc-test-')); const settings = join(dir, 'settings.json');
 try {
  const original = { model: 'existing', hooks: { Stop: [{ hooks: [{type:'command',command:'other'}] }] } };
  await writeFile(settings, JSON.stringify(original));
  const run = action => spawnSync(process.execPath, ['integration/claude-code/manage.js', action, account, '--yes', '--settings', settings], { cwd: resolve('.'), encoding: 'utf8' });
  const installed = run('install'); assert.equal(installed.status, 0, installed.stderr);
  const current = JSON.parse(await readFile(settings, 'utf8')); assert.equal(current.hooks.Stop.length, 2);
  assert.ok((await readdir(dir)).some(f => f.includes('.rcc-backup-')));
  const removed = run('remove'); assert.equal(removed.status, 0, removed.stderr);
  assert.deepEqual(JSON.parse(await readFile(settings, 'utf8')), original);
 } finally { await rm(dir, {recursive:true,force:true}); }
});
test('read-only hook diagnostics do not create or modify Claude settings', async () => {
 const dir = await mkdtemp(join(tmpdir(), 'rcc-diagnose-')); const settings = join(dir, 'missing-settings.json');
 try {
  const result = spawnSync(process.execPath, ['integration/claude-code/manage.js', 'diagnose', account, '--settings', settings], { cwd: resolve('.'), encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr); const data = JSON.parse(result.stdout);
  assert.equal(data.configuration, 'missing'); assert.equal(data.rccHookCount, 0); assert.equal(data.controlCapability, 'metadata observation only; no answer, permission decision, relay, or session control');
  await assert.rejects(readFile(settings));
 } finally { await rm(dir,{recursive:true,force:true}); }
});
test('receiver stores only allowlisted metadata and does not expose a decision', async () => {
 const dir = await mkdtemp(join(tmpdir(), 'rcc-home-'));
 try {
  const env = {...process.env, HOME:dir, USERPROFILE:dir};
  const output = spawnSync(process.execPath, ['integration/claude-code/receive.js',account], {env, input:JSON.stringify({session_id:'session123',hook_event_name:'PermissionRequest',tool_input:{command:'secret-command'}}),encoding:'utf8'});
  assert.equal(output.status,0); assert.equal(output.stdout,'');
  const raw = await readFile(join(dir,'.rcc','claude-code-events.jsonl'),'utf8');
  assert.ok(!raw.includes('secret-command')); const event = JSON.parse(raw); assert.equal(event.accountId,account); assert.equal(event.sessionId,'session123');
 } finally { await rm(dir,{recursive:true,force:true}); }
});
