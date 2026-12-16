#!/usr/bin/env node
// Never block Claude or output a decision. Only a small allowlist of metadata is stored.
import { mkdir, appendFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { sanitizeEvent } from './hooks.js';
try {
  const accountId = process.argv[2];
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(accountId || '')) process.exit(0);
  let input = ''; let oversized = false;
  for await (const chunk of process.stdin) { input += chunk; if (input.length > 65536) { oversized = true; break; } }
  if (!oversized) {
    const record = sanitizeEvent(JSON.parse(input), accountId);
    if (record) {
      const dir = join(homedir(), '.rcc'); await mkdir(dir, { recursive: true, mode: 0o700 });
      await appendFile(join(dir, 'claude-code-events.jsonl'), JSON.stringify(record) + '\n', { mode: 0o600 });
    }
  }
} catch { /* Observation failures must not affect Claude's permission decisions. */ }

// Forward to the RCC local agent when it is running (best effort, 500ms).
// The JSONL file above remains the durable local record either way.
try {
  const agentPort = process.env.RCC_AGENT_PORT || '39217';
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), 500);
  await fetch(`http://127.0.0.1:${agentPort}/event`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(process.env.RCC_AGENT_TOKEN ? { 'X-RCC-Token': process.env.RCC_AGENT_TOKEN } : {}) },
    body: JSON.stringify({ accountId: account, sessionId: session, event, receivedAt: new Date().toISOString() }),
    signal: controller.signal,
  }).catch(() => {});
  clearTimeout(t);
} catch { /* agent not running — JSONL already written */ }
