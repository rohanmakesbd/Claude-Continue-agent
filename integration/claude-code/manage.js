#!/usr/bin/env node
// Explicit, user-invoked settings modification; no managed settings are touched.
import { readFile, writeFile, rename, mkdir, lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { commandFor, installHooks, removeHooks } from './hooks.js';

const [action, accountId, ...options] = process.argv.slice(2);
const validAccount = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(accountId || '');
if (!['install', 'remove', 'diagnose'].includes(action) || !validAccount || (action !== 'diagnose' && !options.includes('--yes'))) {
  console.error('Usage: node integration/claude-code/manage.js diagnose ACCOUNT_UUID [--settings PATH]\n       node integration/claude-code/manage.js install|remove ACCOUNT_UUID --yes [--settings PATH]'); process.exit(1);
}
const index = options.indexOf('--settings');
if (index !== -1 && !options[index + 1]) throw new Error('Missing settings path');
const settingsPath = resolve(index === -1 ? join(homedir(), '.claude', 'settings.json') : options[index + 1]);
if (/managed-settings\.json$/i.test(settingsPath)) throw new Error('Managed settings must not be modified');
const command = commandFor(process.execPath, fileURLToPath(new URL('./receive.js', import.meta.url)), accountId);
if (action === 'diagnose') {
  let configuration = 'missing'; let settings = {};
  try { settings = JSON.parse(await readFile(settingsPath, 'utf8')); configuration = 'valid'; }
  catch (error) {
    if (error.code !== 'ENOENT') { configuration = 'invalid'; }
  }
  const managedSettingsPath = join(homedir(), '.claude', 'managed-settings.json');
  let organizationManagedSettings = false;
  try { await lstat(managedSettingsPath); organizationManagedSettings = true; } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const cli = spawnSync(process.platform === 'win32' ? 'claude.cmd' : 'claude', ['--version'], { encoding: 'utf8', timeout: 3000, shell: process.platform === 'win32' });
  let rccHookCount = 0;
  for (const event of Object.values(settings.hooks || {})) if (Array.isArray(event)) for (const group of event) if (Array.isArray(group?.hooks)) rccHookCount += group.hooks.filter(hook => hook?.type === 'command' && hook.command === command).length;
  console.log(JSON.stringify({
    settingsPath, configuration, rccHookCount, receiverExists: true,
    claudeCli: cli.status === 0 ? (cli.stdout || cli.stderr).trim() : 'not detected (or timed out)',
    organizationManagedSettings: organizationManagedSettings ? 'present — left untouched' : 'not found at the default per-user path',
    controlCapability: 'metadata observation only; no answer, permission decision, relay, or session control'
  }, null, 2));
  process.exit(configuration === 'invalid' ? 2 : 0);
}
await mkdir(resolve(settingsPath, '..'), { recursive: true });
let existing = '{}\n'; let exists = false;
try { const st = await lstat(settingsPath); if (!st.isFile() || st.isSymbolicLink()) throw new Error('Settings must be a regular file'); existing = await readFile(settingsPath, 'utf8'); exists = true; } catch (e) { if (e.code !== 'ENOENT') throw e; }
const settings = JSON.parse(existing);
const result = action === 'install' ? installHooks(settings, command) : removeHooks(settings, command);
if (exists) {
  const backup = `${settingsPath}.rcc-backup-${Date.now()}-${randomUUID()}`;
  await writeFile(backup, existing, { flag: 'wx', mode: 0o600 });
  console.log(`Backup: ${backup}`);
}
const temporary = `${settingsPath}.rcc-tmp-${randomUUID()}`;
try { await writeFile(temporary, JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 }); await rename(temporary, settingsPath); }
catch (error) { const { unlink } = await import('node:fs/promises'); await unlink(temporary).catch(() => {}); throw error; }
console.log(`${action === 'install' ? 'Installed' : 'Removed'} RCC hooks in ${settingsPath}. Claude Code may require a restart.`);
