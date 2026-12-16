// Tool risk classification and standing-rule evaluation shared by the backend
// (authoritative decision) and the local agent (preview + summary only).
// Policy: no universal allow-all. Low-risk read-only tools may be auto-allowed
// by an explicit low-risk rule. Everything else waits for a human decision.

const LOW_RISK_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'TodoWrite', 'ListMcpResourcesTool']);
const MEDIUM_RISK_TOOLS = new Set(['Write', 'Edit', 'NotebookEdit', 'ExitPlanMode', 'WebFetch', 'WebSearch', 'WriteFile']);
// Bash/PowerShell/Agent and any MCP tool are high risk and always need explicit approval.

const SAFE_COMMAND_PREFIX = /^[A-Za-z0-9._/@:=+, -]+$/;
const SHELL_META = /[;&|`$<>(){}\n\r\t\\]/;

export function classifyToolRisk(toolName) {
  if (typeof toolName !== 'string' || !toolName) return 'high';
  if (LOW_RISK_TOOLS.has(toolName)) return 'low';
  if (MEDIUM_RISK_TOOLS.has(toolName)) return 'medium';
  return 'high';
}

export function isReadOnlyTool(toolName) {
  return classifyToolRisk(toolName) === 'low';
}

// A short, display-safe description of what the tool is about to do. Secrets
// are never copied into summaries beyond the command/path the human is
// actually approving (which the approval dialog would show them anyway).
export function summarizeToolInput(toolName, input) {
  if (!input || typeof input !== 'object') return '';
  const pick = (key, max) => (typeof input[key] === 'string' ? input[key].slice(0, max) : '');
  switch (toolName) {
    case 'Bash':
    case 'PowerShell': {
      const command = pick('command', 400);
      const description = pick('description', 200);
      return description ? `${command}\n${description}`.trim().slice(0, 600) : command;
    }
    case 'Write':
    case 'Edit':
    case 'NotebookEdit':
    case 'WriteFile':
    case 'Read': {
      const file = pick('file_path', 300) || pick('notebook_path', 300);
      const size = typeof input.content === 'string' ? ` (${input.content.length} chars)` : '';
      return `${file}${size}`.slice(0, 600);
    }
    case 'WebFetch':
      return pick('url', 400);
    case 'WebSearch':
      return pick('query', 400);
    case 'Agent':
      return (pick('description', 200) || pick('subagent_type', 100)).slice(0, 600);
    default: {
      try {
        const json = JSON.stringify(input);
        return typeof json === 'string' ? json.slice(0, 400) : '';
      } catch {
        return '';
      }
    }
  }
}

// Standing rules are deliberately constrained: they cannot be universal.
export function validateRuleInput(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: 'Invalid rule' };
  const toolName = typeof body.toolName === 'string' ? body.toolName.trim() : '';
  const pattern = typeof body.pattern === 'string' ? body.pattern.trim() : '';
  const behavior = body.behavior;
  if (!toolName || toolName.length > 120 || toolName === '*' || toolName.includes('*')) {
    return { ok: false, error: 'A specific tool name is required; universal rules are not allowed' };
  }
  if (pattern.length > 300 || /[\u0000-\u001f]/.test(pattern)) return { ok: false, error: 'Invalid pattern' };
  if (!['allow', 'deny'].includes(behavior)) return { ok: false, error: 'behavior must be allow or deny' };
  if (behavior === 'allow') {
    const risk = classifyToolRisk(toolName);
    if (risk === 'low' && !pattern) return { ok: true, rule: { toolName, pattern, behavior, risk: 'low' } };
    if (!pattern) {
      // Medium/high risk tools require a narrow pattern; bash-like needs a literal prefix.
      return { ok: false, error: 'Allow rules for non read-only tools need a specific pattern (for example a command prefix or path)' };
    }
    if (['Bash', 'PowerShell'].includes(toolName)) {
      if (!SAFE_COMMAND_PREFIX.test(pattern)) return { ok: false, error: 'Command allow patterns must be a literal prefix without shell operators' };
    } else if (pattern.includes('*') || pattern.includes('..') || pattern.length < 3) {
      return { ok: false, error: 'Path allow patterns must be a concrete path prefix (no wildcards or ..)' };
    }
  }
  const risk = classifyToolRisk(toolName);
  if (behavior === 'deny' && pattern === '*' && risk !== 'high') {
    // Deny with '*' is permitted only per tool, never across tools.
  }
  return { ok: true, rule: { toolName, pattern, behavior, risk: risk === 'low' ? 'low' : risk } };
}

function matchRule(rule, toolName, input) {
  if (!rule || rule.toolName !== toolName) return false;
  if (!rule.pattern) return rule.risk === 'low' || toolName === 'Read';
  if (['Bash', 'PowerShell'].includes(toolName)) {
    const command = input && typeof input.command === 'string' ? input.command.trim() : '';
    if (!command || !command.startsWith(rule.pattern)) return false;
    const rest = command.slice(rule.pattern.length);
    return !SHELL_META.test(rest);
  }
  const filePath = input && (typeof input.file_path === 'string' ? input.file_path : typeof input.notebook_path === 'string' ? input.notebook_path : '');
  if (filePath) {
    if (filePath.includes('..')) return false;
    return filePath.startsWith(rule.pattern);
  }
  const target = input && (typeof input.url === 'string' ? input.url : typeof input.query === 'string' ? input.query : '');
  return Boolean(target) && target.startsWith(rule.pattern);
}

// Evaluates standing rules for a permission request. Returns 'allow', 'deny'
// or null (ask a human). Rules are evaluated in order; deny always wins.
export function evaluatePermissionRules(rules, toolName, input) {
  if (toolName === 'AskUserQuestion') return null; // questions always go to a human
  let allowed = false;
  for (const rule of rules || []) {
    if (!matchRule(rule, toolName, input)) continue;
    if (rule.behavior === 'deny') return 'deny';
    if (rule.behavior === 'allow') allowed = true;
  }
  return allowed ? 'allow' : null;
}

// Maps an owner decision (behavior + scope) into the PermissionResult shape
// the Claude Agent SDK / PermissionRequest hook expects.
export function buildPermissionResult(decision, suggestions) {
  const scope = decision.scope || 'once';
  if (decision.behavior === 'deny') {
    return {
      behavior: 'deny',
      message: decision.message || (scope === 'never' ? 'Denied by user (always deny for this tool)' : 'Denied by user')
    };
  }
  const result = { behavior: 'allow' };
  if ((scope === 'session' || scope === 'always') && Array.isArray(suggestions) && suggestions.length) {
    result.updatedPermissions = suggestions;
  }
  return result;
}

// Rule generated from a "never allow again" decision.
export function neverAllowRule(toolName) {
  const risk = classifyToolRisk(toolName);
  return { toolName, pattern: '', behavior: 'deny', risk };
}
