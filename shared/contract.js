// RCC shared data contract — single source of truth for Desktop Agent,
// Backend Relay, Mobile PWA, Chrome Extension and Claude Code adapters.
// All modules MUST validate messages against this contract. No ad-hoc
// string types elsewhere. Versioned so old agents fail loudly, not silently.

export const CONTRACT_VERSION = '1.0.0';

// --- Enums (must match DB CHECK constraints in migrations/) ---
export const PLATFORMS = ['code', 'website', 'desktop'];
export const SESSION_STATUSES = [
  'unknown', 'running', 'waiting', 'limited', 'completed', 'failed', 'paused',
];
export const QUESTION_STATUSES = ['pending', 'answered', 'expired', 'cancelled'];
export const PERMISSION_DECISIONS = ['allow', 'deny', 'allow_once', 'allow_session'];
export const PERMISSION_STATUSES = ['pending', 'allowed', 'denied', 'expired', 'cancelled'];
export const DEVICE_TYPES = ['desktop', 'mobile', 'browser', 'extension'];
export const NOTIFICATION_TYPES = ['question', 'permission', 'limited', 'completed', 'failed', 'info'];
export const RISK_LEVELS = ['low', 'medium', 'high'];
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'max'];
export const MODELS = [
  'claude-opus-4-1', 'claude-opus-4-0', 'claude-sonnet-4-5', 'claude-sonnet-4-0',
  'claude-haiku-4-5', 'claude-haiku-3-5', 'default',
];

// --- Relay message types ---
// Agent -> Relay
export const MSG = {
  AGENT_HELLO: 'agent.hello',
  AGENT_EVENT: 'agent.event',
  AGENT_QUESTION: 'agent.question',
  AGENT_PERMISSION: 'agent.permission',
  AGENT_STATUS: 'agent.status',
  AGENT_RESUME_RESULT: 'agent.resume_result',
  AGENT_HEARTBEAT: 'agent.heartbeat',
  AGENT_ACK: 'agent.ack',
  // Relay -> Agent
  RELAY_WELCOME: 'relay.welcome',
  RELAY_QUESTION: 'relay.question',
  RELAY_PERMISSION: 'relay.permission',
  RELAY_COMMAND: 'relay.command',
  RELAY_RESUME: 'relay.resume',
  RELAY_PING: 'relay.ping',
  RELAY_ERROR: 'relay.error',
  // Mobile/Browser -> Relay (via HTTP or WS)
  MOBILE_ANSWER: 'mobile.answer',
  MOBILE_DECISION: 'mobile.decision',
  MOBILE_COMMAND: 'mobile.command',
  // Relay -> Mobile
  RELAY_NOTIFICATION: 'relay.notification',
  RELAY_SESSION_UPDATE: 'relay.session_update',
  RELAY_QUESTION_UPDATE: 'relay.question_update',
  RELAY_PERMISSION_UPDATE: 'relay.permission_update',
  RELAY_PONG: 'relay.pong',
};

export const AGENT_TO_RELAY = new Set([
  MSG.AGENT_HELLO, MSG.AGENT_EVENT, MSG.AGENT_QUESTION, MSG.AGENT_PERMISSION,
  MSG.AGENT_STATUS, MSG.AGENT_RESUME_RESULT, MSG.AGENT_HEARTBEAT, MSG.AGENT_ACK,
]);
export const RELAY_TO_AGENT = new Set([
  MSG.RELAY_WELCOME, MSG.RELAY_QUESTION, MSG.RELAY_PERMISSION, MSG.RELAY_COMMAND,
  MSG.RELAY_RESUME, MSG.RELAY_PING, MSG.RELAY_ERROR,
]);
export const MOBILE_TO_RELAY = new Set([MSG.MOBILE_ANSWER, MSG.MOBILE_DECISION, MSG.MOBILE_COMMAND]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export function isUuid(v) { return typeof v === 'string' && UUID_RE.test(v); }
export function isSessionId(v) { return typeof v === 'string' && SESSION_ID_RE.test(v); }
export function isPlatform(v) { return PLATFORMS.includes(v); }
export function isSessionStatus(v) { return SESSION_STATUSES.includes(v); }
export function isModel(v) { return MODELS.includes(v); }
export function isEffort(v) { return EFFORT_LEVELS.includes(v); }
export function isRisk(v) { return RISK_LEVELS.includes(v); }

/** Create a relay envelope. `payload` must be a plain object. */
export function envelope(type, payload = {}, meta = {}) {
  return {
    v: CONTRACT_VERSION,
    id: meta.id || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
    type,
    ts: new Date().toISOString(),
    accountId: meta.accountId || payload.accountId || null,
    sessionId: meta.sessionId || payload.sessionId || null,
    payload,
  };
}

/** Validate an incoming relay envelope. Returns {ok, error, msg}. */
export function validateEnvelope(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'Envelope must be an object' };
  if (raw.v !== CONTRACT_VERSION) return { ok: false, error: `Unsupported contract version: ${raw.v ?? 'missing'} (expected ${CONTRACT_VERSION})` };
  if (typeof raw.type !== 'string' || !raw.type) return { ok: false, error: 'Missing message type' };
  if (typeof raw.id !== 'string' || !raw.id) return { ok: false, error: 'Missing message id' };
  if (typeof raw.ts !== 'string' || Number.isNaN(Date.parse(raw.ts))) return { ok: false, error: 'Invalid timestamp' };
  if (raw.payload === undefined || raw.payload === null || typeof raw.payload !== 'object' || Array.isArray(raw.payload)) {
    return { ok: false, error: 'Payload must be an object' };
  }
  if (raw.accountId !== null && raw.accountId !== undefined && !isUuid(raw.accountId)) {
    return { ok: false, error: 'Invalid accountId' };
  }
  if (raw.sessionId !== null && raw.sessionId !== undefined && !isSessionId(raw.sessionId)) {
    return { ok: false, error: 'Invalid sessionId' };
  }
  return { ok: true, msg: raw };
}

/** Validate a question payload (agent -> relay). */
export function validateQuestionPayload(p) {
  if (!p || typeof p !== 'object') return { ok: false, error: 'Question payload required' };
  if (!isUuid(p.accountId)) return { ok: false, error: 'Invalid accountId' };
  if (!isSessionId(p.sessionId)) return { ok: false, error: 'Invalid sessionId' };
  if (typeof p.question !== 'string' || !p.question.trim() || p.question.length > 4000) {
    return { ok: false, error: 'Question text required (max 4000 chars)' };
  }
  if (p.options !== undefined) {
    if (!Array.isArray(p.options) || p.options.length > 10) return { ok: false, error: 'Options must be an array of max 10' };
    for (const o of p.options) {
      if (!o || typeof o !== 'object' || typeof o.label !== 'string' || !o.label.trim() || o.label.length > 500) {
        return { ok: false, error: 'Each option needs a label (max 500 chars)' };
      }
    }
  }
  if (p.multiSelect !== undefined && typeof p.multiSelect !== 'boolean') return { ok: false, error: 'multiSelect must be boolean' };
  if (p.questionId !== undefined && p.questionId !== null && !isUuid(p.questionId)) return { ok: false, error: 'Invalid questionId' };
  return { ok: true };
}

/** Validate a permission payload (agent -> relay). */
export function validatePermissionPayload(p) {
  if (!p || typeof p !== 'object') return { ok: false, error: 'Permission payload required' };
  if (!isUuid(p.accountId)) return { ok: false, error: 'Invalid accountId' };
  if (!isSessionId(p.sessionId)) return { ok: false, error: 'Invalid sessionId' };
  if (typeof p.toolName !== 'string' || !p.toolName.trim() || p.toolName.length > 200) {
    return { ok: false, error: 'toolName required (max 200 chars)' };
  }
  if (p.toolInput !== undefined && (typeof p.toolInput !== 'object' || p.toolInput === null)) {
    return { ok: false, error: 'toolInput must be an object' };
  }
  if (p.risk !== undefined && !isRisk(p.risk)) return { ok: false, error: 'Invalid risk level' };
  if (p.permissionId !== undefined && p.permissionId !== null && !isUuid(p.permissionId)) return { ok: false, error: 'Invalid permissionId' };
  return { ok: true };
}

/** Validate a mobile answer (question response). */
export function validateAnswerPayload(p) {
  if (!p || typeof p !== 'object') return { ok: false, error: 'Answer payload required' };
  if (!isUuid(p.questionId)) return { ok: false, error: 'Invalid questionId' };
  if (p.selectedOptions !== undefined && !Array.isArray(p.selectedOptions)) return { ok: false, error: 'selectedOptions must be an array' };
  if (p.freeText !== undefined && (typeof p.freeText !== 'string' || p.freeText.length > 4000)) return { ok: false, error: 'freeText max 4000 chars' };
  if (p.selectedOptions === undefined && p.freeText === undefined) return { ok: false, error: 'Provide selectedOptions or freeText' };
  return { ok: true };
}

/** Validate a mobile decision (permission response). */
export function validateDecisionPayload(p) {
  if (!p || typeof p !== 'object') return { ok: false, error: 'Decision payload required' };
  if (!isUuid(p.permissionId)) return { ok: false, error: 'Invalid permissionId' };
  if (!PERMISSION_DECISIONS.includes(p.decision)) return { ok: false, error: 'Invalid decision' };
  return { ok: true };
}

/** Validate a session status update. */
export function validateStatusPayload(p) {
  if (!p || typeof p !== 'object') return { ok: false, error: 'Status payload required' };
  if (!isUuid(p.accountId)) return { ok: false, error: 'Invalid accountId' };
  if (!isSessionId(p.sessionId)) return { ok: false, error: 'Invalid sessionId' };
  if (!isSessionStatus(p.status)) return { ok: false, error: 'Invalid status' };
  return { ok: true };
}

/** Validate a resume request. */
export function validateResumePayload(p) {
  if (!p || typeof p !== 'object') return { ok: false, error: 'Resume payload required' };
  if (!isUuid(p.accountId)) return { ok: false, error: 'Invalid accountId' };
  if (!isSessionId(p.sessionId)) return { ok: false, error: 'Invalid sessionId' };
  if (typeof p.idempotencyKey !== 'string' || !p.idempotencyKey.trim() || p.idempotencyKey.length > 200) {
    return { ok: false, error: 'idempotencyKey required (max 200 chars)' };
  }
  return { ok: true };
}

/** Build an idempotency key for auto-continue: one resume per limit event. */
export function resumeKey(accountId, sessionId, limitEventId) {
  return `${accountId}:${sessionId}:${limitEventId}`;
}

/** Sanitize a tool input for display: redact likely secrets, cap size. */
export function sanitizeToolInput(input, maxChars = 2000) {
  if (input === undefined || input === null) return {};
  let text;
  try { text = JSON.stringify(input); } catch { return { _unserializable: true }; }
  if (text.length > maxChars) text = text.slice(0, maxChars) + '…';
  // Redact obvious secret fields (best-effort display hygiene, not a security boundary).
  text = text.replace(/"(password|token|secret|api[_-]?key|authorization|cookie)"\s*:\s*"[^"]*"/gi, '"$1":"[redacted]"');
  try { return JSON.parse(text); } catch { return { _truncated: text }; }
}
