// Shared RCC wire protocol between the local desktop agent and the RCC backend.
// Pure data + validators so it can be imported by the backend, the local agent,
// the browser extension bridge and the test-suite without side effects.
export const PROTOCOL_VERSION = 1;

export const AGENT_TO_SERVER = Object.freeze([
  'agent.hello',
  'agent.heartbeat',
  'event',
  'session.updated',
  'question.request',
  'permission.request',
  'request.cancelled',
  'usage.event',
  'notification',
  'command.result'
]);

export const SERVER_TO_AGENT = Object.freeze([
  'agent.welcome',
  'question.decision',
  'permission.decision',
  'request.expired',
  'command',
  'ping'
]);

export const COMMANDS = Object.freeze([
  'session.start',
  'session.prompt',
  'session.resume',
  'session.interrupt',
  'session.stop',
  'session.setModel',
  'session.setEffort',
  'session.setPermissionMode',
  'session.listModels',
  'diagnostics'
]);

export const SESSION_STATUSES = Object.freeze([
  'starting', 'running', 'waiting', 'limited', 'completed', 'failed', 'stopped', 'unknown'
]);

export const EFFORT_LEVELS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_ID_RE = /^[A-Za-z0-9_.:-]{1,200}$/;

export function isUuid(value) {
  return typeof value === 'string' && UUID_RE.test(value);
}

export function isSafeId(value, max = 200) {
  return typeof value === 'string' && value.length <= max && SAFE_ID_RE.test(value);
}

export function cleanString(value, max) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) return null;
  return trimmed;
}

export function optionalString(value, max) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length > max) return trimmed.slice(0, max);
  return trimmed;
}

export function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

// Normalises the questions Claude asks through AskUserQuestion into a bounded,
// display-safe structure. Nothing outside these fields is forwarded to phones.
export function sanitizeQuestions(input) {
  if (!Array.isArray(input)) return [];
  const out = [];
  for (const item of input.slice(0, 8)) {
    if (!item || typeof item !== 'object') continue;
    const question = cleanString(item.question, 1000);
    if (!question) continue;
    const options = [];
    if (Array.isArray(item.options)) {
      for (const option of item.options.slice(0, 12)) {
        if (!option || typeof option !== 'object') continue;
        const label = cleanString(option.label, 120);
        if (!label) continue;
        options.push({ label, description: optionalString(option.description, 400) || '' });
      }
    }
    out.push({
      question,
      header: optionalString(item.header, 80) || '',
      multiSelect: Boolean(item.multiSelect),
      options
    });
  }
  return out;
}

// Normalises flat MCP elicitation form fields (from requested_schema) into a
// bounded structure the mobile/desktop UI can render without arbitrary HTML.
export function sanitizeFields(schema) {
  const properties = schema && typeof schema === 'object' ? schema.properties : null;
  if (!properties || typeof properties !== 'object') return [];
  const required = new Set(Array.isArray(schema.required) ? schema.required.filter(v => typeof v === 'string') : []);
  const fields = [];
  for (const [name, raw] of Object.entries(properties).slice(0, 20)) {
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(name)) continue;
    const def = raw && typeof raw === 'object' ? raw : {};
    let type = 'string';
    if (def.type === 'boolean') type = 'boolean';
    else if (def.type === 'number' || def.type === 'integer') type = 'number';
    else if (Array.isArray(def.enum)) type = 'enum';
    const field = {
      name,
      title: typeof def.title === 'string' ? def.title.slice(0, 100) : name,
      description: typeof def.description === 'string' ? def.description.slice(0, 300) : '',
      type,
      required: required.has(name)
    };
    if (type === 'enum') field.enumValues = def.enum.filter(v => typeof v === 'string' || typeof v === 'number').slice(0, 20).map(String);
    fields.push(field);
  }
  return fields;
}

// Validates an incoming agent->server frame. Returns {ok:true, message} or
// {ok:false, error}. Never throws on hostile input.
export function validateAgentMessage(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'Frame must be an object' };
  if (typeof raw.type !== 'string' || !AGENT_TO_SERVER.includes(raw.type)) {
    return { ok: false, error: 'Unknown message type' };
  }
  if (raw.type === 'question.request') {
    if (!isSafeId(raw.requestId)) return { ok: false, error: 'requestId required' };
    const kind = raw.kind === 'elicitation' ? 'elicitation' : 'question';
    if (kind === 'elicitation') {
      const fields = sanitizeFields(raw.requestedSchema || raw.schema || {});
      const message = optionalString(raw.message, 1000) || '';
      if (!fields.length && !message) return { ok: false, error: 'Elicitation message or fields required' };
      return {
        ok: true,
        message: {
          ...raw, kind, fields, message,
          mode: raw.mode === 'url' ? 'url' : 'form',
          url: optionalString(raw.url, 2000) || '',
          mcpServerName: optionalString(raw.mcpServerName, 120) || '',
          timeoutSeconds: clampInt(raw.timeoutSeconds, 15, 900, 300)
        }
      };
    }
    const questions = sanitizeQuestions(raw.questions);
    if (!questions.length) return { ok: false, error: 'questions required' };
    return { ok: true, message: { ...raw, kind: 'question', questions, timeoutSeconds: clampInt(raw.timeoutSeconds, 15, 900, 300) } };
  }
  if (raw.type === 'permission.request') {
    if (!isSafeId(raw.requestId)) return { ok: false, error: 'requestId required' };
    const toolName = cleanString(raw.toolName, 120);
    if (!toolName) return { ok: false, error: 'toolName required' };
    return {
      ok: true,
      message: {
        ...raw,
        toolName,
        summary: optionalString(raw.summary, 600) || '',
        risk: ['low', 'medium', 'high'].includes(raw.risk) ? raw.risk : 'high',
        timeoutSeconds: clampInt(raw.timeoutSeconds, 15, 900, 300)
      }
    };
  }
  return { ok: true, message: raw };
}

// Validates a decision the server sends to an agent before it answers Claude.
export function validatePermissionDecision(raw) {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'Invalid decision' };
  if (!isSafeId(raw.requestId)) return { ok: false, error: 'requestId required' };
  if (!['allow', 'deny'].includes(raw.behavior)) return { ok: false, error: 'behavior must be allow or deny' };
  const scope = ['once', 'session', 'always', 'never'].includes(raw.scope) ? raw.scope : 'once';
  return {
    ok: true,
    decision: {
      requestId: raw.requestId,
      behavior: raw.behavior,
      scope,
      message: optionalString(raw.message, 500) || '',
      updatedPermissions: Array.isArray(raw.updatedPermissions) ? raw.updatedPermissions.slice(0, 20) : undefined
    }
  };
}

export function validateQuestionDecision(raw) {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'Invalid answer' };
  if (!isSafeId(raw.requestId)) return { ok: false, error: 'requestId required' };
  const answers = {};
  if (raw.answers && typeof raw.answers === 'object' && !Array.isArray(raw.answers)) {
    for (const [key, value] of Object.entries(raw.answers).slice(0, 20)) {
      if (typeof key !== 'string' || key.length > 1000) continue;
      if (typeof value === 'string') answers[key] = value.slice(0, 1000);
      else if (typeof value === 'number' || typeof value === 'boolean') answers[key] = value;
      else if (Array.isArray(value)) answers[key] = value.filter(v => typeof v === 'string').slice(0, 12).map(v => v.slice(0, 200));
    }
  }
  const response = optionalString(raw.response, 2000);
  const action = ['accept', 'decline', 'cancel'].includes(raw.action) ? raw.action : undefined;
  if (!Object.keys(answers).length && !response && !action) return { ok: false, error: 'An answer is required' };
  return { ok: true, decision: { requestId: raw.requestId, answers, response: response || undefined, action } };
}

// Builds the AskUserQuestion updatedInput object expected by the Agent SDK.
export function buildAskUserQuestionInput(originalQuestions, decision) {
  const questions = Array.isArray(originalQuestions) ? originalQuestions : [];
  const updated = { questions };
  if (decision.response) updated.response = decision.response;
  else updated.answers = decision.answers || {};
  return updated;
}

// Deduplication key for auto-continue: one resume attempt per session per reset.
export function resumeDedupeKey(deviceId, claudeSessionId, resetsAtMs) {
  const bucket = Math.floor(Number(resetsAtMs) / 60000);
  return `${deviceId}:${claudeSessionId}:${bucket}`;
}
