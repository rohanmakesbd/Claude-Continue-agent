// Programmatic Claude Code hook management used by both the CLI (manage.js)
// and the RCC local agent. Everything here is explicit: no managed settings
// are touched, existing hooks are preserved, and every change is backed up.
import { readFile, writeFile, rename, mkdir, lstat, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { commandFor, installHooks, removeHooks, installBridgeHooks, removeBridgeHooks, EVENTS, BRIDGE_EVENTS } from './hooks.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function defaultSettingsPath() {
  return join(homedir(), '.claude', 'settings.json');
}

// In the bundled single-executable agent (`rcc-agent.exe`, SEA build) the hook
// entry points are subcommands of the same executable instead of node scripts.
function bundledAgentPath() {
  if (process.env.RCC_BUNDLED_AGENT && /^[\w:./\\ -]{1,400}$/.test(process.env.RCC_BUNDLED_AGENT)) return process.env.RCC_BUNDLED_AGENT;
  try {
    if (process.pkg) return process.execPath;
  } catch { /* ignore */ }
  return null;
}

export function observerCommand(accountId, { nodePath = process.execPath, bundled = null } = {}) {
  if (!UUID_RE.test(accountId || '')) throw new Error('A valid account UUID is required');
  const bundledPath = bundled || bundledAgentPath();
  if (bundledPath) return commandFor(bundledPath, bundledPath, accountId, 'hook-observer');
  return commandFor(nodePath, fileURLToPath(new URL('./receive.js', import.meta.url)), accountId);
}

export function bridgeCommand(accountId, { nodePath = process.execPath, bundled = null } = {}) {
  if (!UUID_RE.test(accountId || '')) throw new Error('A valid account UUID is required');
  const bundledPath = bundled || bundledAgentPath();
  if (bundledPath) return commandFor(bundledPath, bundledPath, accountId, 'hook-bridge');
  return commandFor(nodePath, fileURLToPath(new URL('./receiver-bridge.js', import.meta.url)), accountId);
}

async function readSettings(settingsPath) {
  let exists = false;
  let raw = '{}\n';
  try {
    const st = await lstat(settingsPath);
    if (!st.isFile() || st.isSymbolicLink()) throw new Error('Settings must be a regular file');
    exists = true;
    raw = await readFile(settingsPath, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  let parsed;
  try { parsed = JSON.parse(raw); } catch { throw new Error('Settings file is not valid JSON'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Settings must be a JSON object');
  return { exists, raw, settings: parsed };
}

// Read-only diagnostics: never creates or modifies settings.
export async function diagnoseHooks({ accountId, settingsPath = defaultSettingsPath(), runCli = true } = {}) {
  if (!UUID_RE.test(accountId || '')) throw new Error('A valid account UUID is required');
  const resolved = resolve(settingsPath);
  let configuration = 'missing'; let settings = {};
  try {
    const raw = await readFile(resolved, 'utf8');
    settings = JSON.parse(raw);
    configuration = 'valid';
  } catch (error) {
    if (error.code !== 'ENOENT') configuration = 'invalid';
  }
  const managedSettingsPath = join(homedir(), '.claude', 'managed-settings.json');
  let organizationManagedSettings = false;
  try { await lstat(managedSettingsPath); organizationManagedSettings = true; } catch (error) { if (error.code !== 'ENOENT') throw error; }
  let claudeCli = 'not checked';
  if (runCli) {
    const cli = spawnSync(process.platform === 'win32' ? 'claude.cmd' : 'claude', ['--version'], {
      encoding: 'utf8', timeout: 3000, shell: process.platform === 'win32'
    });
    claudeCli = cli.status === 0 ? (cli.stdout || cli.stderr).trim() : 'not detected (or timed out)';
  }
  const observer = observerCommand(accountId);
  let bridge = null;
  try { bridge = bridgeCommand(accountId); } catch { /* ignore */ }
  const count = command => {
    let total = 0;
    for (const event of Object.values(settings.hooks || {})) {
      if (!Array.isArray(event)) continue;
      for (const group of event) if (Array.isArray(group?.hooks)) total += group.hooks.filter(hook => hook?.type === 'command' && hook.command === command).length;
    }
    return total;
  };
  return {
    settingsPath: resolved,
    configuration,
    rccHookCount: count(observer),
    rccBridgeHookCount: bridge ? count(bridge) : 0,
    receiverExists: true,
    claudeCli,
    organizationManagedSettings: organizationManagedSettings ? 'present — left untouched' : 'not found at the default per-user path',
    observerEvents: EVENTS,
    bridgeEvents: BRIDGE_EVENTS,
    controlCapability: bridge && count(bridge) > 0
      ? 'observer + interactive bridge installed: remote Allow/Deny and question answers are delivered through the RCC local agent when it is running'
      : 'metadata observation only; no answer, permission decision, relay, or session control'
  };
}

// Installs observer hooks (and optionally the interactive bridge hooks) for an
// account. Writes a timestamped backup before changing any existing file and
// writes atomically through a temp file.
export async function installHooksForAccount({ accountId, settingsPath = defaultSettingsPath(), mode = 'observe', nodePath = process.execPath, bridge = false } = {}) {
  if (!UUID_RE.test(accountId || '')) throw new Error('A valid account UUID is required');
  const resolved = resolve(settingsPath);
  if (/managed-settings\.json$/i.test(resolved)) throw new Error('Managed settings must not be modified');
  await mkdir(resolve(resolved, '..'), { recursive: true });
  const { exists, raw, settings } = await readSettings(resolved);
  let next = installHooks(settings, observerCommand(accountId, { nodePath }));
  let bridgeInstalled = false;
  if (mode === 'bridge' || bridge) {
    next = installBridgeHooks(next, bridgeCommand(accountId, { nodePath }));
    bridgeInstalled = true;
  }
  let backup = null;
  if (exists) {
    backup = `${resolved}.rcc-backup-${Date.now()}-${randomUUID()}`;
    await writeFile(backup, raw, { flag: 'wx', mode: 0o600 });
  }
  const temporary = `${resolved}.rcc-tmp-${randomUUID()}`;
  try {
    await writeFile(temporary, JSON.stringify(next, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await rename(temporary, resolved);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
  return { settingsPath: resolved, backup, bridgeInstalled, observerInstalled: true };
}

export async function removeHooksForAccount({ accountId, settingsPath = defaultSettingsPath(), mode = 'all', nodePath = process.execPath } = {}) {
  if (!UUID_RE.test(accountId || '')) throw new Error('A valid account UUID is required');
  const resolved = resolve(settingsPath);
  const { exists, raw, settings } = await readSettings(resolved);
  if (!exists) return { settingsPath: resolved, backup: null, changed: false };
  let next = settings;
  if (mode === 'all' || mode === 'observe') next = removeHooks(next, observerCommand(accountId, { nodePath }));
  if (mode === 'all' || mode === 'bridge') next = removeBridgeHooks(next, bridgeCommand(accountId, { nodePath }));
  const changed = JSON.stringify(next) !== JSON.stringify(settings);
  if (!changed) return { settingsPath: resolved, backup: null, changed: false };
  const backup = `${resolved}.rcc-backup-${Date.now()}-${randomUUID()}`;
  await writeFile(backup, raw, { flag: 'wx', mode: 0o600 });
  const temporary = `${resolved}.rcc-tmp-${randomUUID()}`;
  try {
    await writeFile(temporary, JSON.stringify(next, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await rename(temporary, resolved);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
  return { settingsPath: resolved, backup, changed: true };
}
