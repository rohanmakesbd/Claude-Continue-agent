#!/usr/bin/env node
// Explicit, user-invoked settings modification; no managed settings are touched.
import { readFile, writeFile, rename, mkdir, lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { commandFor, installHooks, removeHooks } from './hooks.js';

const [action, accountId, ...options] = process.argv.slice(2);
if (!['install', 'remove'].includes(action) || !accountId || !options.includes('--yes')) {
  console.error('Usage: node integration/claude-code/manage.js install|remove ACCOUNT_UUID --yes [--settings PATH]'); process.exit(1);
}
const index = options.indexOf('--settings');
if (index !== -1 && !options[index + 1]) throw new Error('Missing settings path');
const settingsPath = resolve(index === -1 ? join(homedir(), '.claude', 'settings.json') : options[index + 1]);
if (/managed-settings\.json$/i.test(settingsPath)) throw new Error('Managed settings must not be modified');
const command = commandFor(process.execPath, fileURLToPath(new URL('./receive.js', import.meta.url)), accountId);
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
