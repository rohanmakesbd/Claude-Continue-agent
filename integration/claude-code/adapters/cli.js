// Claude Code CLI adapter — external session support: resume/probe/monitor.
// Interactive questions & permissions are NOT available through plain CLI
// print mode; the SDK adapter is the managed path for those (Master Plan §4B).
// This adapter powers: external session observation, resume after verified
// reset, and availability probes.

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const LIMIT_RE = /usage limit|rate.?limit|too many requests|\b429\b|quota exceeded/i;

export class CliAdapter {
  constructor({ manager }) {
    this.manager = manager;
    this.kind = 'cli';
    this.children = new Map(); // sessionId -> child
    this.states = new Map();   // sessionId -> {alive, model, effort}
  }

  _spawn(args, env = {}) {
    return new Promise((resolve, reject) => {
      const child = spawn('claude', args, {
        env: { ...process.env, ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => { out += d.toString(); });
      child.stderr.on('data', (d) => { err += d.toString(); });
      child.on('error', (e) => reject(new Error(`claude CLI not available: ${e.message}`)));
      child.on('close', (code) => resolve({ code, out, err }));
    });
  }

  async start({ prompt, model, effort, cwd, env }) {
    const args = ['-p', prompt, '--output-format', 'stream-json', '--verbose'];
    if (model && model !== 'default') args.push('--model', model);
    if (cwd) args.push('--cwd', cwd);
    const localId = `cli-${randomUUID().slice(0, 8)}`;
    // Run in background; parse init for the real session id.
    const child = spawn('claude', args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    this.children.set(localId, child);
    this.states.set(localId, { alive: true, model, effort, sdkSessionId: null });
    let buf = '';
    const sessionId = await new Promise((resolve, reject) => {
      const t = setTimeout(() => resolve(localId), 5_000); // fallback if no init
      t.unref?.();
      child.stdout.on('data', (d) => {
        buf += d.toString();
        for (const line of buf.split('\n')) {
          if (!line.trim()) continue;
          try {
            const msg = JSON.parse(line);
            if (msg.session_id) {
              clearTimeout(t);
              this.states.set(localId, { alive: true, model, effort, sdkSessionId: msg.session_id });
              resolve(msg.session_id);
            }
          } catch { /* partial line */ }
        }
      });
      child.on('error', (e) => { clearTimeout(t); reject(e); });
    });
    const record = this.manager.get(sessionId);
    child.on('close', (code) => {
      this.children.delete(localId);
      this.states.set(localId, { alive: false, model, effort, sdkSessionId: sessionId });
      const rec = this.manager.get(sessionId);
      if (!rec) return;
      if (LIMIT_RE.test(buf)) this.manager.handleLimit(rec, { limitEventId: `cli-${Date.now()}` });
      else if (code === 0) this.manager.handleCompleted(rec, { summary: buf.slice(-400) });
      else this.manager.handleFailed(rec, { error: `exit ${code}: ${buf.slice(-300) || 'unknown'}` });
    });
    void record;
    return { sessionId };
  }

  async resume({ sessionId, prompt = 'Continue.', model, effort, env }) {
    const args = ['--resume', sessionId, '-p', prompt, '--output-format', 'stream-json', '--verbose'];
    if (model && model !== 'default') args.push('--model', model);
    const child = spawn('claude', args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    this.children.set(sessionId, child);
    this.states.set(sessionId, { alive: true, model, effort, sdkSessionId: sessionId });
    let buf = '';
    child.stdout.on('data', (d) => { buf += d.toString(); });
    child.on('close', (code) => {
      this.children.delete(sessionId);
      this.states.set(sessionId, { alive: false, model, effort, sdkSessionId: sessionId });
      const rec = this.manager.get(sessionId);
      if (!rec) return;
      if (LIMIT_RE.test(buf)) this.manager.handleLimit(rec, { limitEventId: `cli-${Date.now()}` });
      else if (code === 0) this.manager.handleCompleted(rec, { summary: buf.slice(-400) });
      else this.manager.handleFailed(rec, { error: `exit ${code}` });
    });
    return { sessionId };
  }

  async sendAnswer() { return { unsupported: 'cli_print_mode' }; }
  async decide() { return { unsupported: 'cli_print_mode' }; }

  async applyModelEffort({ model, effort }) {
    // Applied on next resume/start via --model flag.
    return { applied: true, reason: 'applied_on_resume', model, effort };
  }

  async probeAvailability() {
    try {
      const { code, out, err } = await this._spawn(
        ['-p', 'Reply with the single word OK.', '--model', 'claude-haiku-4-5', '--max-turns', '1'],
      );
      const text = `${out} ${err}`;
      if (LIMIT_RE.test(text)) return { available: false, detail: text.slice(0, 200) };
      if (code === 0) return { available: true, detail: 'probe ok' };
      return { available: true, detail: `probe exit ${code} (non-limit)` };
    } catch (e) {
      return { available: false, detail: e.message.slice(0, 200) };
    }
  }

  async detectNativeResume(sessionId) {
    const s = this.states.get(sessionId);
    return Boolean(s?.alive);
  }

  async isActive(sessionId) {
    return Boolean(this.states.get(sessionId)?.alive || this.children.get(sessionId));
  }

  stop(sessionId, reason) {
    const child = this.children.get(sessionId);
    if (child) { try { child.kill('SIGTERM'); } catch { /* ignore */ } }
    this.children.delete(sessionId);
    this.states.set(sessionId, { alive: false, stopReason: reason });
  }
}
