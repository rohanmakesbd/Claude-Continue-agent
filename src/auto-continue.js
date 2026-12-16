// Auto-continue engine. It never bypasses a usage limit: it only resumes a
// session after the reset time reported by Claude has passed, and only once
// per reset window (deduplicated by rcc_resume_jobs.dedupe_key). Native Claude
// auto-resume always wins — when observed, the pending job is skipped.

export function jobPhase(job, nowMs) {
  if (!job) return 'none';
  if (job.state !== 'pending') return job.state;
  const due = new Date(job.scheduled_for).getTime();
  if (!Number.isFinite(due)) return 'invalid';
  return nowMs >= due ? 'due' : 'scheduled';
}

// Runs one scheduler tick: expires stale questions/permissions, then sends due
// resume jobs to their (online) agents. Injectable for deterministic tests.
export class AutoContinueEngine {
  constructor({ pool, controlPlane, logger = () => {}, now = () => Date.now() }) {
    this.pool = pool;
    this.controlPlane = controlPlane;
    this.logger = logger;
    this.now = now;
    this.busy = false;
    this.timer = null;
  }

  start(intervalMs = 5000) {
    if (this.timer) return;
    this.timer = setInterval(() => { this.tick().catch(error => this.logger(`Auto-continue tick failed: ${error.message}`)); }, intervalMs);
    this.timer.unref?.();
  }

  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }

  async tick() {
    if (this.busy) return { skipped: true };
    this.busy = true;
    try {
      const expired = await this.expirePending();
      const jobs = await this.runDueJobs();
      return { expired, ...jobs };
    } finally {
      this.busy = false;
    }
  }

  async expirePending() {
    const [q, p] = await Promise.all([
      this.pool.query("UPDATE rcc_questions SET status='expired' WHERE status='pending' AND expires_at<=now() RETURNING id, device_id"),
      this.pool.query("UPDATE rcc_permission_requests SET status='expired', decided_at=now() WHERE status='pending' AND expires_at<=now() RETURNING id, device_id")
    ]);
    for (const row of q.rows) this.controlPlane?.relay?.sendToAgent(row.device_id, { type: 'request.expired', requestId: row.id });
    for (const row of p.rows) this.controlPlane?.relay?.sendToAgent(row.device_id, { type: 'request.expired', requestId: row.id });
    return q.rowCount + p.rowCount;
  }

  async runDueJobs() {
    const settings = await this.controlPlane.autoContinueSettings();
    if (settings.enabled === false) return { sent: 0, skippedDisabled: true };
    const due = await this.pool.query(
      "SELECT * FROM rcc_resume_jobs WHERE state='pending' AND scheduled_for<=now() ORDER BY scheduled_for LIMIT 20"
    );
    let sent = 0; let failed = 0; let skipped = 0;
    for (const job of due.rows) {
      if (job.attempts >= settings.maxAttempts) {
        await this.pool.query("UPDATE rcc_resume_jobs SET state='failed', note='max attempts reached', updated_at=now() WHERE id=$1", [job.id]);
        failed += 1;
        continue;
      }
      const sessionRow = await this.pool.query(
        'SELECT * FROM rcc_claude_sessions WHERE device_id=$1 AND claude_session_id=$2',
        [job.device_id, job.claude_session_id]
      );
      if (!sessionRow.rowCount) {
        await this.pool.query("UPDATE rcc_resume_jobs SET state='failed', note='session not found', updated_at=now() WHERE id=$1", [job.id]);
        failed += 1;
        continue;
      }
      const session = sessionRow.rows[0];
      // Only resume a session that Claude itself reported as usage-limited.
      if (session.status !== 'limited') {
        await this.pool.query("UPDATE rcc_resume_jobs SET state='skipped', note=$2, updated_at=now() WHERE id=$1", [job.id, `session status is ${session.status}`]);
        skipped += 1;
        continue;
      }
      const response = await this.controlPlane.sendCommand(job.device_id, 'session.resume', {
        claudeSessionId: job.claude_session_id,
        prompt: settings.prompt,
        autoContinue: true,
        jobId: job.id
      }, { timeoutMs: 30000 });
      if (response.ok) {
        await this.pool.query("UPDATE rcc_resume_jobs SET state='sent', attempts=attempts+1, note='resume delivered', updated_at=now() WHERE id=$1", [job.id]);
        await this.pool.query("UPDATE rcc_claude_sessions SET status='running', updated_at=now() WHERE device_id=$1 AND claude_session_id=$2", [job.device_id, job.claude_session_id]);
        await this.controlPlane.createNotification({
          deviceId: job.device_id, accountId: job.account_id, kind: 'usage',
          title: 'Auto-continued session', body: 'Reset time passed; RCC resumed the session.', data: { jobId: job.id }
        });
        sent += 1;
      } else {
        const attempts = job.attempts + 1;
        const nextState = attempts >= settings.maxAttempts ? 'failed' : 'pending';
        const retryAt = new Date(this.now() + settings.staleRetrySeconds * 1000).toISOString();
        await this.pool.query(
          'UPDATE rcc_resume_jobs SET state=$2, attempts=$3, note=$4, scheduled_for=$5, updated_at=now() WHERE id=$1',
          [job.id, nextState, attempts, String(response.error || 'resume failed').slice(0, 200), retryAt]
        );
        failed += 1;
      }
    }
    return { sent, failed, skipped };
  }
}
