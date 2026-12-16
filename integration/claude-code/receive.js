#!/usr/bin/env node
// Metadata-only, fail-open Claude Code observer. It never emits a hook decision,
// so it cannot approve tools, answer a question, or resume a session.
import { mkdir, appendFile, readFile, rename, unlink, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { sanitizeEvent } from './hooks.js';

const MAX_STDIN = 65536;
const MAX_LOG_BYTES = 2 * 1024 * 1024;

// Runs the observer once with stdin from the current process. Exported so the
// bundled SEA agent can act as the hook entry point (`rcc-agent hook-observer`).
export async function runObserverCli(argv = process.argv.slice(2)) {
  try {
    const accountId = argv[0];
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(accountId || '')) process.exit(0);
  let input = ''; let oversized = false;
  for await (const chunk of process.stdin) {
    input += chunk;
    if (Buffer.byteLength(input) > MAX_STDIN) { oversized = true; break; }
  }
  if (!oversized) {
    const record = sanitizeEvent(JSON.parse(input), accountId);
    if (record) {
      record.eventId = randomUUID();
      const dir = join(homedir(), '.rcc');
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const log = join(dir, 'claude-code-events.jsonl');
      await appendFile(log, JSON.stringify(record) + '\n', { mode: 0o600 });
      const size = await stat(log).then(value => value.size).catch(() => 0);
      if (size > MAX_LOG_BYTES) {
        const existing = await readFile(log, 'utf8');
        const tail = existing.slice(-MAX_LOG_BYTES);
        const firstNewline = tail.indexOf('\n');
        const bounded = firstNewline < 0 ? tail : tail.slice(firstNewline + 1);
        const temporary = `${log}.${record.eventId}.tmp`;
        await writeFile(temporary, bounded, { flag: 'wx', mode: 0o600 });
        try { await unlink(log); await rename(temporary, log); }
        catch (error) { await unlink(temporary).catch(() => {}); throw error; }
      }
    }
  }
  } catch { /* Observation failures must not affect Claude's decisions or output. */ }
}

const isDirectRun = process.argv[1] && /receive\.js$/.test(process.argv[1]);
if (isDirectRun) {
  runObserverCli(process.argv.slice(2)).finally(() => { process.exitCode = 0; });
}
