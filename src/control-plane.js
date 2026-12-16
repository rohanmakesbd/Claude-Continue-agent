import { randomUUID } from 'node:crypto';
import { hashSecret, randomAccessToken } from './device-security.js';
import { isUuid, isSafeId, cleanString, clampInt } from '../shared/protocol.js';
import { evaluatePermissionRules, buildPermissionResult, neverAllowRule, classifyToolRisk, summarizeToolInput } from '../shared/risk.js';
import { jsonValue } from './db.js';

const SESSION_STATUS_MAP = {
  running: 'running', waiting: 'waiting', limited: 'limited', completed: 'completed', failed: 'failed', stopped: 'stopped', starting: 'starting', unknown: 'unknown'
};
const EVENT_STATUS = {
  SessionStart: 'running',
  PreToolUse: 'running',
  PostToolUse: 'running',
  Stop: 'completed',
  StopFailure: 'failed',
  SessionEnd: 'completed',
  PermissionRequest: 'waiting',
  UserPromptSubmit: 'running'
};

// Central state machine of the RCC backend: ingests agent messages, stores
// sessions/questions/permission requests/usage, applies risk rules, delivers
// decisions back to the agent and fans out realtime updates + push.
export class ControlPlane {
  constructor({ pool, config, pushService, push, relay, logger = () => {} }) {
    this.pool = pool;
    this.config = config;
    this.push = pushService || push || null;
    this.relay = relay;
    this.logger = logger;
    this.pendingCommands = new Map();
  }

  // ---- tickets for WebSocket auth -------------------------------------
  async issueTicket(role, deviceId = null) {
    const ticket = randomAccessToken();
    await this.pool.query('DELETE FROM rcc_ws_tickets WHERE expires_at<now() OR consumed_at IS NOT NULL');
    await this.pool.query(
      `INSERT INTO rcc_ws_tickets(ticket_hash, device_id, role, expires_at) VALUES($1,$2,$3,now()+interval '60 seconds')`,
      [hashSecret(ticket), deviceId, role]
    );
    return ticket;
  }

  broadcast(message) {
    this.relay?.broadcast(message);
  }

  // ---- agent connection lifecycle -------------------------------------
  async agentHello(deviceId, frame) {
    await this.pool.query(
      `INSERT INTO rcc_agent_state(device_id, version, platform, capabilities, online, last_seen_at, connected_at, stats)
       VALUES($1,$2,$3,$4,true,now(),now(),$5)
       ON CONFLICT(device_id) DO UPDATE SET version=excluded.version, platform=excluded.platform,
         capabilities=excluded.capabilities, online=true, last_seen_at=now(), connected_at=now(),
         stats=excluded.stats`,
      [
        deviceId,
        String(frame.version || '').slice(0, 60),
        String(frame.platform || '').slice(0, 60),
        JSON.stringify(frame.capabilities || {}),
        JSON.stringify(frame.stats || {})
      ]
    );
    if (Array.isArray(frame.sessions)) {
      for (const session of frame.sessions.slice(0, 200)) await this.upsertSession(deviceId, session, { silent: true });
    }
    this.broadcast({ type: 'agent.online', deviceId, online: true });
    // Re-send anything still pending so a reconnecting agent does not lose decisions.
    const [questions, permissions] = await Promise.all([
      this.pool.query("SELECT * FROM rcc_questions WHERE device_id=$1 AND status='pending' AND expires_at>now()", [deviceId]),
      this.pool.query("SELECT * FROM rcc_permission_requests WHERE device_id=$1 AND status='pending' AND expires_at>now()", [deviceId])
    ]);
    this.relay?.sendToAgent(deviceId, { type: 'agent.resync', questions: questions.rows.length, permissions: permissions.rows.length });
    return { questions: questions.rows.length, permissions: permissions.rows.length };
  }

  async agentHeartbeat(deviceId, frame) {
    await this.pool.query(
      'UPDATE rcc_agent_state SET online=true, last_seen_at=now(), stats=$2 WHERE device_id=$1',
      [deviceId, JSON.stringify(frame.stats || {})]
    ).catch(() => {});
  }

  async agentDisconnected(deviceId) {
    await this.pool.query('UPDATE rcc_agent_state SET online=false WHERE device_id=$1', [deviceId]).catch(() => {});
    this.broadcast({ type: 'agent.online', deviceId, online: false });
  }

  // ---- session upsert --------------------------------------------------
  async resolveAccountId(accountId) {
    if (!isUuid(accountId)) return null;
    const found = await this.pool.query('SELECT id FROM accounts WHERE id=$1', [accountId]);
    return found.rowCount ? accountId : null;
  }

  async upsertSession(deviceId, session, { silent = false } = {}) {
    if (!session || typeof session !== 'object') return null;
    const claudeSessionId = isSafeId(session.claudeSessionId, 200) ? session.claudeSessionId : null;
    if (!claudeSessionId) return null;
    const accountId = await this.resolveAccountId(session.accountId);
    const status = SESSION_STATUS_MAP[session.status] || 'unknown';
    const title = typeof session.title === 'string' ? session.title.slice(0, 200) : '';
    const project = typeof session.project === 'string' ? session.project.slice(0, 200) : '';
    const cwd = typeof session.cwd === 'string' ? session.cwd.slice(0, 500) : '';
    const source = ['sdk', 'hook', 'manual'].includes(session.source) ? session.source : 'sdk';
    const model = typeof session.model === 'string' ? session.model.slice(0, 120) : '';
    const effort = typeof session.effort === 'string' ? session.effort.slice(0, 20) : '';
    const permissionMode = typeof session.permissionMode === 'string' ? session.permissionMode.slice(0, 30) : '';
    const lastError = typeof session.lastError === 'string' ? session.lastError.slice(0, 500) : '';
    const costUsd = Number.isFinite(Number(session.costUsd)) ? Math.max(0, Number(session.costUsd)) : 0;
    const numTurns = Number.isFinite(Number(session.numTurns)) ? clampInt(session.numTurns, 0, 1e6, 0) : 0;
    const meta = JSON.stringify(session.meta && typeof session.meta === 'object' ? session.meta : {});
    const result = await this.pool.query(
      `INSERT INTO rcc_claude_sessions(id, device_id, account_id, claude_session_id, title, project, cwd, source, status, model, effort, permission_mode, last_error, cost_usd, num_turns, meta, updated_at, last_event_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,now(),now())
       ON CONFLICT(device_id, claude_session_id) DO UPDATE SET
         account_id=COALESCE(excluded.account_id, rcc_claude_sessions.account_id),
         title=CASE WHEN excluded.title<>'' THEN excluded.title ELSE rcc_claude_sessions.title END,
         project=CASE WHEN excluded.project<>'' THEN excluded.project ELSE rcc_claude_sessions.project END,
         cwd=CASE WHEN excluded.cwd<>'' THEN excluded.cwd ELSE rcc_claude_sessions.cwd END,
         source=excluded.source, status=excluded.status,
         model=CASE WHEN excluded.model<>'' THEN excluded.model ELSE rcc_claude_sessions.model END,
         effort=CASE WHEN excluded.effort<>'' THEN excluded.effort ELSE rcc_claude_sessions.effort END,
         permission_mode=CASE WHEN excluded.permission_mode<>'' THEN excluded.permission_mode ELSE rcc_claude_sessions.permission_mode END,
         last_error=excluded.last_error, cost_usd=excluded.cost_usd, num_turns=excluded.num_turns,
         meta=excluded.meta, updated_at=now(), last_event_at=now()
       RETURNING *`,
      [randomUUID(), deviceId, accountId, claudeSessionId, title, project, cwd, source, status, model, effort, permissionMode, lastError, costUsd, numTurns, meta]
    );
    const row = result.rows[0];
    if (!silent) this.broadcast({ type: 'session.updated', session: this.presentSession(row) });
    return row;
  }

  presentSession(row) {
    if (!row) return null;
    const meta = jsonValue(row.meta, {});
    return {
      id: row.id,
      deviceId: row.device_id,
      accountId: row.account_id,
      claudeSessionId: row.claude_session_id,
      rccSessionId: typeof meta.rccSessionId === 'string' ? meta.rccSessionId : null,
      managed: Boolean(meta.managed),
      title: row.title,
      project: row.project,
      cwd: row.cwd,
      source: row.source,
      status: row.status,
      model: row.model,
      effort: row.effort,
      permissionMode: row.permission_mode,
      lastError: row.last_error,
      costUsd: row.cost_usd,
      numTurns: row.num_turns,
      updatedAt: row.updated_at,
      lastEventAt: row.last_event_at
    };
  }

  // ---- agent -> server messages ---------------------------------------
  async handleAgentMessage(deviceId, message, ws) {
    switch (message.type) {
      case 'session.updated':
        await this.upsertSession(deviceId, message.session || {});
        return;
      case 'event':
        await this.handleEvent(deviceId, message);
        return;
      case 'question.request':
        await this.handleQuestionRequest(deviceId, message);
        return;
      case 'permission.request':
        await this.handlePermissionRequest(deviceId, message);
        return;
      case 'request.cancelled':
        await this.handleRequestCancelled(deviceId, message);
        return;
      case 'usage.event':
        await this.handleUsageEvent(deviceId, message);
        return;
      case 'notification':
        await this.createNotification({
          deviceId,
          accountId: await this.resolveAccountId(message.accountId),
          kind: ['question', 'permission', 'usage', 'completed', 'failed', 'system', 'agent'].includes(message.kind) ? message.kind : 'agent',
          title: cleanString(message.title, 120) || 'RCC notification',
          body: (typeof message.body === 'string' ? message.body : '').slice(0, 400),
          data: message.data && typeof message.data === 'object' ? message.data : {}
        });
        return;
      case 'command.result':
        this.handleCommandResult(deviceId, message);
        return;
      default:
        this.logger(`Unhandled agent message ${message.type}`);
    }
  }

  async handleEvent(deviceId, message) {
    const event = message.event && typeof message.event === 'object' ? message.event : null;
    if (!event) return;
    const claudeSessionId = isSafeId(event.claudeSessionId, 200) ? event.claudeSessionId : '';
    const accountId = await this.resolveAccountId(event.accountId);
    const eventType = cleanString(event.event, 60) || 'unknown';
    const payload = JSON.stringify(message.payload && typeof message.payload === 'object' ? message.payload : {});
    await this.pool.query(
      `INSERT INTO rcc_events(id, event_id, device_id, account_id, claude_session_id, type, payload)
       VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(device_id, event_id) DO NOTHING`,
      [randomUUID(), isSafeId(message.eventId) ? message.eventId : randomUUID(), deviceId, accountId, claudeSessionId, eventType, payload]
    ).catch(() => {});
    if (claudeSessionId) {
      const status = EVENT_STATUS[eventType];
      if (status) {
        await this.pool.query(
          `UPDATE rcc_claude_sessions SET status=$3, updated_at=now(), last_event_at=now(),
             project=CASE WHEN $4<>'' THEN $4 ELSE project END
           WHERE device_id=$1 AND claude_session_id=$2`,
          [deviceId, claudeSessionId, status, typeof event.projectName === 'string' ? event.projectName.slice(0, 200) : '']
        );
      }
      // Native auto-resume protects against duplicate Continue prompts.
      if (eventType === 'Notification' && event.notificationType === 'quota_auto_resume_fired') {
        await this.pool.query(
          "UPDATE rcc_resume_jobs SET state='skipped', note='native-resume-observed', updated_at=now() WHERE device_id=$1 AND claude_session_id=$2 AND state='pending'",
          [deviceId, claudeSessionId]
        );
      }
      const updated = await this.pool.query(
        'SELECT * FROM rcc_claude_sessions WHERE device_id=$1 AND claude_session_id=$2',
        [deviceId, claudeSessionId]
      );
      if (updated.rowCount) this.broadcast({ type: 'session.updated', session: this.presentSession(updated.rows[0]) });
    }
    this.broadcast({ type: 'event', event: { deviceId, type: eventType, claudeSessionId, receivedAt: event.receivedAt || new Date().toISOString() } });
  }

  async handleQuestionRequest(deviceId, message) {
    const requestId = message.requestId;
    const accountId = await this.resolveAccountId(message.accountId);
    const expiresAt = new Date(Date.now() + message.timeoutSeconds * 1000);
    const kind = message.kind === 'elicitation' ? 'elicitation' : 'question';
    const content = kind === 'elicitation'
      ? { kind: 'elicitation', message: message.message || '', fields: message.fields || [], mode: message.mode || 'form', url: message.url || '', mcpServerName: message.mcpServerName || '' }
      : message.questions;
    const result = await this.pool.query(
      `INSERT INTO rcc_questions(id, request_id, device_id, account_id, claude_session_id, kind, tool_use_id, questions, status, requested_at, expires_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,'pending',now(),$9)
       ON CONFLICT(device_id, request_id) DO UPDATE SET questions=excluded.questions, status='pending', expires_at=excluded.expires_at
       RETURNING *`,
      [randomUUID(), requestId, deviceId, accountId, String(message.claudeSessionId || '').slice(0, 200), kind, String(message.toolUseId || '').slice(0, 200), JSON.stringify(content), expiresAt]
    );
    const row = result.rows[0];
    if (!row) return;
    if (this.relay?.sendToAgent(deviceId, { type: 'question.ack', requestId })) { /* ack is best effort */ }
    await this.pool.query('UPDATE rcc_claude_sessions SET status=$3, updated_at=now() WHERE device_id=$1 AND claude_session_id=$2', [deviceId, row.claude_session_id, 'waiting']).catch(() => {});
    this.broadcast({ type: 'question.pending', question: this.presentQuestion(row) });
    await this.notifyPending(row, 'question');
  }

  presentQuestion(row) {
    const content = jsonValue(row.questions, []);
    const elicitation = row.kind === 'elicitation' && content && !Array.isArray(content) ? content : null;
    return {
      id: row.id,
      requestId: row.request_id,
      deviceId: row.device_id,
      accountId: row.account_id,
      claudeSessionId: row.claude_session_id,
      kind: row.kind,
      questions: Array.isArray(content) ? content : (elicitation?.fields ? [] : []),
      elicitation: elicitation ? {
        message: elicitation.message || '', fields: elicitation.fields || [],
        mode: elicitation.mode || 'form', url: elicitation.url || '', mcpServerName: elicitation.mcpServerName || ''
      } : null,
      status: row.status,
      answers: jsonValue(row.answers, {}),
      response: row.response,
      requestedAt: row.requested_at,
      answeredAt: row.answered_at,
      expiresAt: row.expires_at
    };
  }

  async handlePermissionRequest(deviceId, message) {
    const requestId = message.requestId;
    const accountId = await this.resolveAccountId(message.accountId);
    const toolName = message.toolName;
    const toolInput = message.toolInput && typeof message.toolInput === 'object' ? message.toolInput : {};
    const risk = classifyToolRisk(toolName);
    const summary = message.summary || summarizeToolInput(toolName, toolInput);
    const suggestions = Array.isArray(message.suggestions) ? message.suggestions.slice(0, 20) : [];

    // Standing rules (account-scoped first, then global). Never universal.
    const ruleRows = accountId
      ? await this.pool.query('SELECT * FROM rcc_permission_rules WHERE account_id=$1 OR account_id IS NULL ORDER BY (account_id IS NULL), created_at', [accountId])
      : await this.pool.query('SELECT * FROM rcc_permission_rules WHERE account_id IS NULL ORDER BY created_at');
    const verdict = evaluatePermissionRules(ruleRows.rows.map(r => ({ toolName: r.tool_name, pattern: r.pattern, behavior: r.behavior, risk: r.risk })), toolName, toolInput);
    const expiresAt = new Date(Date.now() + message.timeoutSeconds * 1000);

    if (verdict === 'allow' || verdict === 'deny') {
      const decision = verdict === 'allow' ? { behavior: 'allow' } : { behavior: 'deny', message: 'Denied by standing RCC rule' };
      const status = verdict === 'allow' ? 'auto_allowed' : 'auto_denied';
      const result = await this.pool.query(
        `INSERT INTO rcc_permission_requests(id, request_id, device_id, account_id, claude_session_id, tool_use_id, tool_name, summary, risk, suggestions, status, decision, reason, requested_at, decided_at, expires_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,now(),now(),$14)
         ON CONFLICT(device_id, request_id) DO UPDATE SET status=excluded.status, decision=excluded.decision, decided_at=now()
         RETURNING *`,
        [randomUUID(), requestId, deviceId, accountId, String(message.claudeSessionId || '').slice(0, 200), String(message.toolUseId || '').slice(0, 200), toolName, summary, risk, JSON.stringify(suggestions), status, JSON.stringify(decision), 'standing rule', expiresAt]
      );
      this.relay?.sendToAgent(deviceId, { type: 'permission.decision', ...decision, requestId, scope: 'once', automatic: true });
      this.broadcast({ type: 'permission.resolved', permission: this.presentPermission(result.rows[0]) });
      await this.createNotification({
        deviceId, accountId, kind: 'permission',
        title: verdict === 'allow' ? 'Auto-allowed by rule' : 'Auto-denied by rule',
        body: `${toolName}${summary ? `: ${summary.slice(0, 120)}` : ''}`,
        data: { permissionId: result.rows[0].id, auto: true }
      });
      return;
    }

    const result = await this.pool.query(
      `INSERT INTO rcc_permission_requests(id, request_id, device_id, account_id, claude_session_id, tool_use_id, tool_name, summary, risk, suggestions, status, requested_at, expires_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'pending',now(),$11)
       ON CONFLICT(device_id, request_id) DO UPDATE SET summary=excluded.summary, status='pending', requested_at=now(), expires_at=excluded.expires_at
       RETURNING *`,
      [randomUUID(), requestId, deviceId, accountId, String(message.claudeSessionId || '').slice(0, 200), String(message.toolUseId || '').slice(0, 200), toolName, summary, risk, JSON.stringify(suggestions), expiresAt]
    );
    const row = result.rows[0];
    this.broadcast({ type: 'permission.pending', permission: this.presentPermission(row) });
    await this.notifyPending(row, 'permission');
  }

  presentPermission(row) {
    return {
      id: row.id,
      requestId: row.request_id,
      deviceId: row.device_id,
      accountId: row.account_id,
      claudeSessionId: row.claude_session_id,
      toolUseId: row.tool_use_id,
      toolName: row.tool_name,
      summary: row.summary,
      risk: row.risk,
      suggestions: jsonValue(row.suggestions, []),
      status: row.status,
      decision: jsonValue(row.decision, {}),
      reason: row.reason,
      requestedAt: row.requested_at,
      decidedAt: row.decided_at,
      expiresAt: row.expires_at
    };
  }

  async notifyPending(row, kind) {
    if (kind === 'question') {
      const content = jsonValue(row.questions, []);
      const first = Array.isArray(content) ? content[0] : null;
      const body = row.kind === 'elicitation'
        ? (content?.message || 'An MCP server requested input')
        : (first?.question || 'Claude asked a question');
      await this.createNotification({
        deviceId: row.device_id,
        accountId: row.account_id,
        kind: 'question',
        title: row.kind === 'elicitation' ? 'Input requested' : 'Claude needs your decision',
        body: String(body).slice(0, 200),
        data: { questionId: row.id, questionRequestId: row.request_id, url: '/#questions' }
      });
    } else {
      await this.createNotification({
        deviceId: row.device_id,
        accountId: row.account_id,
        kind: 'permission',
        title: 'Permission required',
        body: `${row.tool_name}${row.summary ? `: ${row.summary}` : ''}`.slice(0, 200),
        data: { permissionId: row.id, permissionRequestId: row.request_id, url: '/#permissions' }
      });
    }
  }

  async handleRequestCancelled(deviceId, message) {
    if (!isSafeId(message.requestId)) return;
    const q = await this.pool.query(
      "UPDATE rcc_questions SET status='cancelled' WHERE device_id=$1 AND request_id=$2 AND status='pending' RETURNING *",
      [deviceId, message.requestId]
    );
    if (q.rowCount) this.broadcast({ type: 'question.resolved', question: this.presentQuestion(q.rows[0]) });
    const p = await this.pool.query(
      "UPDATE rcc_permission_requests SET status='cancelled', decided_at=now() WHERE device_id=$1 AND request_id=$2 AND status='pending' RETURNING *",
      [deviceId, message.requestId]
    );
    if (p.rowCount) this.broadcast({ type: 'permission.resolved', permission: this.presentPermission(p.rows[0]) });
  }

  async handleUsageEvent(deviceId, message) {
    const accountId = await this.resolveAccountId(message.accountId);
    const claudeSessionId = isSafeId(message.claudeSessionId, 200) ? message.claudeSessionId : '';
    const kind = cleanString(message.kind, 60) || 'usage';
    let resetsAt = null;
    const rawReset = Number(message.resetsAt);
    if (Number.isFinite(rawReset) && rawReset > 0) {
      // Accept epoch seconds or milliseconds.
      resetsAt = new Date(rawReset > 1e12 ? rawReset : rawReset * 1000);
    }
    const utilization = Number.isFinite(Number(message.utilization)) ? Number(message.utilization) : null;
    const row = (await this.pool.query(
      `INSERT INTO rcc_usage_events(id, device_id, account_id, claude_session_id, kind, resets_at, utilization, rate_limit_type, details)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [randomUUID(), deviceId, accountId, claudeSessionId, kind, resetsAt, utilization, String(message.rateLimitType || '').slice(0, 40), JSON.stringify(message.details && typeof message.details === 'object' ? message.details : {})]
    )).rows[0];
    this.broadcast({ type: 'usage.event', usage: this.presentUsage(row) });

    const limited = kind === 'limit' || message.status === 'rejected';
    if (limited && claudeSessionId) {
      await this.pool.query(
        "UPDATE rcc_claude_sessions SET status='limited', updated_at=now() WHERE device_id=$1 AND claude_session_id=$2",
        [deviceId, claudeSessionId]
      );
      const updated = await this.pool.query('SELECT * FROM rcc_claude_sessions WHERE device_id=$1 AND claude_session_id=$2', [deviceId, claudeSessionId]);
      if (updated.rowCount) this.broadcast({ type: 'session.updated', session: this.presentSession(updated.rows[0]) });
      if (resetsAt) {
        const settings = await this.autoContinueSettings();
        if (settings.enabled !== false && resetsAt.getTime() > Date.now() - 60000) {
          const { resumeDedupeKey } = await import('../shared/protocol.js');
          const scheduledFor = new Date(resetsAt.getTime() + settings.leadSeconds * 1000);
          const dedupeKey = resumeDedupeKey(deviceId, claudeSessionId, resetsAt.getTime());
          const inserted = await this.pool.query(
            `INSERT INTO rcc_resume_jobs(id, dedupe_key, device_id, account_id, claude_session_id, scheduled_for, state, note)
             VALUES($1,$2,$3,$4,$5,$6,'pending','usage-limit-reset') ON CONFLICT(dedupe_key) DO NOTHING RETURNING *`,
            [randomUUID(), dedupeKey, deviceId, accountId, claudeSessionId, scheduledFor.toISOString()]
          );
          if (inserted.rowCount) {
            await this.createNotification({
              deviceId, accountId, kind: 'usage',
              title: 'Usage limit reached',
              body: settings.enabled ? `Auto-continue scheduled for ${scheduledFor.toISOString()}` : 'Waiting for reset; auto-continue is disabled',
              data: { url: '/#auto-continue', sessionId: claudeSessionId }
            });
          }
        } else if (!settings.enabled) {
          await this.createNotification({
            deviceId, accountId, kind: 'usage',
            title: 'Usage limit reached',
            body: 'Waiting for reset; auto-continue is disabled',
            data: { url: '/#auto-continue' }
          });
        }
      } else {
        await this.createNotification({
          deviceId, accountId, kind: 'usage',
          title: 'Usage limit reached',
          body: 'Reset time unknown; auto-continue will not retry blindly',
          data: { url: '/#auto-continue' }
        });
      }
    }
  }

  presentUsage(row) {
    return {
      id: row.id, deviceId: row.device_id, accountId: row.account_id, claudeSessionId: row.claude_session_id,
      kind: row.kind, resetsAt: row.resets_at, utilization: row.utilization, rateLimitType: row.rate_limit_type, createdAt: row.created_at
    };
  }

  // ---- decisions from phone / web -------------------------------------
  async answerQuestion(questionId, decision, actor) {
    if (!isUuid(questionId)) return { ok: false, status: 400, error: 'Invalid question ID' };
    const found = await this.pool.query("SELECT * FROM rcc_questions WHERE id=$1 AND status='pending' AND expires_at>now()", [questionId]);
    if (!found.rowCount) return { ok: false, status: 404, error: 'Pending question not found or already expired' };
    const row = found.rows[0];
    if (!this.relay?.agentOnline(row.device_id)) {
      return { ok: false, status: 409, error: 'Desktop agent is offline; cannot deliver the answer' };
    }
    const updated = await this.pool.query(
      `UPDATE rcc_questions SET status='answered', answers=$2, response=$3, answered_at=now(), answered_by_device_id=$4
       WHERE id=$1 AND status='pending' RETURNING *`,
      [questionId, JSON.stringify(decision.answers || {}), decision.response || '', actor.deviceId || null]
    );
    if (!updated.rowCount) return { ok: false, status: 409, error: 'Question was already answered' };
    const delivered = this.relay.sendToAgent(row.device_id, {
      type: 'question.decision',
      requestId: row.request_id,
      answers: decision.answers || {},
      response: decision.response || '',
      action: decision.action || ''
    });
    if (!delivered) return { ok: false, status: 409, error: 'Agent connection dropped before delivery' };
    await this.pool.query('UPDATE rcc_claude_sessions SET status=$3, updated_at=now() WHERE device_id=$1 AND claude_session_id=$2', [row.device_id, row.claude_session_id, 'running']).catch(() => {});
    const presented = this.presentQuestion(updated.rows[0]);
    this.broadcast({ type: 'question.resolved', question: presented });
    this.broadcast({ type: 'audit', action: 'question.answered', actor: actor.role, questionId });
    return { ok: true, question: presented };
  }

  async decidePermission(permissionId, decision, actor) {
    if (!isUuid(permissionId)) return { ok: false, status: 400, error: 'Invalid permission ID' };
    const found = await this.pool.query("SELECT * FROM rcc_permission_requests WHERE id=$1 AND status='pending' AND expires_at>now()", [permissionId]);
    if (!found.rowCount) return { ok: false, status: 404, error: 'Pending permission request not found or already expired' };
    const row = found.rows[0];
    if (!this.relay?.agentOnline(row.device_id)) {
      return { ok: false, status: 409, error: 'Desktop agent is offline; cannot deliver the decision' };
    }
    const suggestions = jsonValue(row.suggestions, []);
    const result = buildPermissionResult(decision, suggestions);
    const status = decision.behavior === 'allow' ? 'allowed' : 'denied';
    const updated = await this.pool.query(
      `UPDATE rcc_permission_requests SET status=$2, decision=$3, reason=$4, decided_at=now(), decided_by_device_id=$5
       WHERE id=$1 AND status='pending' RETURNING *`,
      [permissionId, status, JSON.stringify(result), decision.message || '', actor.deviceId || null]
    );
    if (!updated.rowCount) return { ok: false, status: 409, error: 'Permission was already decided' };
    if (decision.scope === 'never') {
      const rule = neverAllowRule(row.tool_name);
      await this.pool.query(
        'INSERT INTO rcc_permission_rules(id, account_id, tool_name, pattern, behavior, risk, note) VALUES($1,$2,$3,$4,$5,$6,$7)',
        [randomUUID(), row.account_id, rule.toolName, rule.pattern, rule.behavior, rule.risk, 'created by Never allow decision']
      );
    }
    const delivered = this.relay.sendToAgent(row.device_id, {
      type: 'permission.decision',
      requestId: row.request_id,
      behavior: result.behavior,
      scope: decision.scope,
      message: decision.message || '',
      updatedPermissions: result.updatedPermissions
    });
    if (!delivered) return { ok: false, status: 409, error: 'Agent connection dropped before delivery' };
    await this.pool.query('UPDATE rcc_claude_sessions SET status=$3, updated_at=now() WHERE device_id=$1 AND claude_session_id=$2', [row.device_id, row.claude_session_id, 'running']).catch(() => {});
    const presented = this.presentPermission(updated.rows[0]);
    this.broadcast({ type: 'permission.resolved', permission: presented });
    this.broadcast({ type: 'audit', action: 'permission.decided', actor: actor.role, permissionId, behavior: decision.behavior });
    return { ok: true, permission: presented };
  }

  // ---- commands from web / mobile to agent ----------------------------
  async sendCommand(deviceId, command, payload = {}, { timeoutMs = this.config.commandTimeoutMs } = {}) {
    if (!isUuid(deviceId)) return { ok: false, error: 'Invalid device ID' };
    if (!this.relay?.agentOnline(deviceId)) return { ok: false, error: 'Desktop agent is offline' };
    const commandId = randomUUID();
    const promise = new Promise(resolve => {
      const timer = setTimeout(() => {
        this.pendingCommands.delete(commandId);
        resolve({ ok: false, error: 'Agent did not respond in time' });
      }, timeoutMs);
      timer.unref?.();
      this.pendingCommands.set(commandId, { resolve, timer, deviceId });
    });
    const sent = this.relay.sendToAgent(deviceId, { type: 'command', commandId, command, payload });
    if (!sent) {
      const entry = this.pendingCommands.get(commandId);
      if (entry) { clearTimeout(entry.timer); this.pendingCommands.delete(commandId); }
      return { ok: false, error: 'Desktop agent connection unavailable' };
    }
    return promise;
  }

  handleCommandResult(deviceId, message) {
    const entry = this.pendingCommands.get(message.commandId);
    if (!entry || entry.deviceId !== deviceId) return;
    clearTimeout(entry.timer);
    this.pendingCommands.delete(message.commandId);
    entry.resolve({ ok: Boolean(message.ok), result: message.result, error: message.error });
  }

  // ---- notifications ---------------------------------------------------
  async createNotification({ deviceId, accountId = null, kind = 'system', title, body = '', data = {}, push = true }) {
    const row = (await this.pool.query(
      `INSERT INTO rcc_notifications(id, device_id, account_id, kind, title, body, data) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [randomUUID(), deviceId || null, accountId, kind, title, body, JSON.stringify(data)]
    )).rows[0];
    const notification = {
      id: row.id, deviceId: row.device_id, accountId: row.account_id, kind: row.kind,
      title: row.title, body: row.body, data: jsonValue(row.data, {}), readAt: row.read_at, createdAt: row.created_at
    };
    this.broadcast({ type: 'notification', notification });
    if (push && this.push) {
      this.push.sendToAll({ ...notification, data: notification.data }).catch(error => this.logger(`Push error: ${error.message}`));
    }
    return notification;
  }

  // ---- settings --------------------------------------------------------
  async autoContinueSettings() {
    const row = await this.pool.query("SELECT value FROM rcc_settings WHERE key='auto_continue'");
    const stored = row.rowCount ? jsonValue(row.rows[0].value, {}) : {};
    return { ...this.config.autoContinue, ...stored };
  }

  async saveAutoContinueSettings(partial) {
    const current = await this.autoContinueSettings();
    const next = { ...current };
    if (typeof partial.enabled === 'boolean') next.enabled = partial.enabled;
    if (typeof partial.prompt === 'string') {
      const prompt = partial.prompt.trim();
      if (!prompt || prompt.length > 500) return { ok: false, error: 'Prompt must be 1–500 characters' };
      next.prompt = prompt;
    }
    if (partial.leadSeconds !== undefined) next.leadSeconds = clampInt(partial.leadSeconds, 0, 600, 15);
    if (partial.maxAttempts !== undefined) next.maxAttempts = clampInt(partial.maxAttempts, 1, 10, 3);
    if (partial.staleRetrySeconds !== undefined) next.staleRetrySeconds = clampInt(partial.staleRetrySeconds, 30, 3600, 600);
    await this.pool.query(
      "INSERT INTO rcc_settings(key,value) VALUES('auto_continue',$1) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=now()",
      [JSON.stringify(next)]
    );
    this.broadcast({ type: 'settings.updated', autoContinue: next });
    return { ok: true, autoContinue: next };
  }

  // ---- snapshot for dashboards ----------------------------------------
  async snapshot({ role, deviceId }) {
    // RCC is a single-owner system: every paired device (phone, browser, agent)
    // belongs to the same owner and sees the same overview so a phone can
    // answer any pending question or permission request. `role` tells the UI
    // what it may change.
    void deviceId;
    const scoped = false;
    const [accounts, sessions, agents, questions, permissions, notifications, usage, jobs, devices, rules, settings, websiteRows] = await Promise.all([
      this.pool.query('SELECT * FROM accounts ORDER BY created_at'),
      this.pool.query('SELECT * FROM rcc_claude_sessions ORDER BY updated_at DESC'),
      this.pool.query('SELECT * FROM rcc_agent_state ORDER BY last_seen_at DESC NULLS LAST'),
      this.pool.query("SELECT * FROM rcc_questions WHERE status='pending' OR requested_at > now() - interval '1 hour' ORDER BY requested_at DESC LIMIT 100"),
      this.pool.query("SELECT * FROM rcc_permission_requests WHERE status='pending' OR requested_at > now() - interval '1 hour' ORDER BY requested_at DESC LIMIT 100"),
      this.pool.query('SELECT * FROM rcc_notifications ORDER BY created_at DESC LIMIT 50'),
      this.pool.query('SELECT * FROM rcc_usage_events ORDER BY created_at DESC LIMIT 30'),
      this.pool.query('SELECT * FROM rcc_resume_jobs ORDER BY created_at DESC LIMIT 50'),
      this.pool.query('SELECT id,name,kind,agent,created_at,last_seen_at,revoked_at FROM rcc_devices ORDER BY created_at DESC'),
      this.pool.query('SELECT * FROM rcc_permission_rules ORDER BY created_at'),
      this.autoContinueSettings(),
      this.pool.query('SELECT * FROM rcc_website_observations ORDER BY created_at DESC LIMIT 20').catch(() => ({ rows: [] }))
    ]);
    void scoped;
    return {
      role,
      accounts: accounts.rows,
      sessions: sessions.rows.map(row => this.presentSession(row)),
      agents: agents.rows.map(row => ({
        deviceId: row.device_id, version: row.version, platform: row.platform, capabilities: jsonValue(row.capabilities, {}),
        online: Boolean(row.online) && Boolean(this.relay?.agentOnline(row.device_id)), lastSeenAt: row.last_seen_at, connectedAt: row.connected_at, stats: jsonValue(row.stats, {})
      })),
      questions: questions.rows.map(row => this.presentQuestion(row)),
      permissions: permissions.rows.map(row => this.presentPermission(row)),
      notifications: notifications.rows.map(row => ({
        id: row.id, deviceId: row.device_id, accountId: row.account_id, kind: row.kind, title: row.title, body: row.body,
        data: jsonValue(row.data, {}), readAt: row.read_at, createdAt: row.created_at
      })),
      usage: usage.rows.map(row => this.presentUsage(row)),
      resumeJobs: jobs.rows.map(row => ({
        id: row.id, deviceId: row.device_id, accountId: row.account_id, claudeSessionId: row.claude_session_id,
        scheduledFor: row.scheduled_for, state: row.state, attempts: row.attempts, note: row.note, updatedAt: row.updated_at
      })),
      devices: devices.rows.map(row => ({
        id: row.id, name: row.name, kind: row.kind, agent: Boolean(row.agent), createdAt: row.created_at,
        lastSeenAt: row.last_seen_at, revokedAt: row.revoked_at, online: Boolean(this.relay?.agentOnline(row.id))
      })),
      rules: rules.rows.map(row => ({
        id: row.id, accountId: row.account_id, toolName: row.tool_name, pattern: row.pattern,
        behavior: row.behavior, risk: row.risk, note: row.note, createdAt: row.created_at
      })),
      autoContinue: settings,
      pushPublicKey: this.push?.publicKey() || '',
      websiteObservations: (websiteRows?.rows || []).map(row => ({
        id: row.id, accountId: row.account_id, profileId: row.profile_id, state: row.state, createdAt: row.created_at
      }))
    };
  }

  // ---- history ---------------------------------------------------------
  async history({ limit = 100, kind = 'all' } = {}) {
    const max = clampInt(limit, 1, 500, 100);
    const [events, questions, permissions, notifications, usage, jobs] = await Promise.all([
      this.pool.query('SELECT * FROM rcc_events ORDER BY created_at DESC LIMIT $1', [max]),
      this.pool.query('SELECT * FROM rcc_questions ORDER BY requested_at DESC LIMIT $1', [max]),
      this.pool.query('SELECT * FROM rcc_permission_requests ORDER BY requested_at DESC LIMIT $1', [max]),
      this.pool.query('SELECT * FROM rcc_notifications ORDER BY created_at DESC LIMIT $1', [max]),
      this.pool.query('SELECT * FROM rcc_usage_events ORDER BY created_at DESC LIMIT $1', [max]),
      this.pool.query('SELECT * FROM rcc_resume_jobs ORDER BY created_at DESC LIMIT $1', [max])
    ]);
    const pick = rows => rows.map(row => ({ ...row, id: row.id }));
    return {
      limit: max, kind,
      events: pick(events.rows),
      questions: questions.rows.map(row => this.presentQuestion(row)),
      permissions: permissions.rows.map(row => this.presentPermission(row)),
      notifications: pick(notifications.rows),
      usage: usage.rows.map(row => this.presentUsage(row)),
      resumeJobs: jobs.rows
    };
  }
}
