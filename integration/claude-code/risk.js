// Tool risk classification (shared by agent-side pre-check and display).
// Mirrors the server's classifier so a phone sees the same risk level.
// NO universal allow-all: only 'low' can ever be pre-approved by rules.

const HIGH_PATTERNS = [
  'bash', 'shell', 'exec', 'run_command', 'write', 'edit', 'delete', 'remove',
  'powershell', 'git push', 'rm ', 'curl', 'wget', 'sudo', 'mv ', 'chmod',
  'send', 'publish', 'deploy', 'drop', 'truncate',
];
const LOW_EXACT = ['read', 'grep', 'glob', 'list', 'ls', 'search', 'webfetch', 'web_search', 'websearch', 'todo', 'tasklist'];

export function classifyRisk(toolName) {
  const name = String(toolName || '').toLowerCase();
  if (LOW_EXACT.includes(name)) return 'low';
  if (HIGH_PATTERNS.some((p) => name.includes(p))) return 'high';
  return 'medium';
}

/** Glob-ish rule match: exact or trailing-* prefix. */
export function matchToolPattern(pattern, toolName) {
  const p = String(pattern || '').trim();
  if (!p) return false;
  if (p.endsWith('*')) return String(toolName).startsWith(p.slice(0, -1));
  return p === toolName;
}

/**
 * Local rule pre-check (offline fast path). Rules mirror server rules.
 * 'allow' is only ever valid for low risk — enforced here too.
 */
export function evaluateLocalRules(rules, toolName, risk) {
  for (const rule of rules || []) {
    if (!matchToolPattern(rule.tool_pattern ?? rule.toolPattern, toolName)) continue;
    if (rule.decision === 'allow' && (rule.risk ?? risk) === 'low') return { decision: 'allow', rule };
    if (rule.decision === 'deny') return { decision: 'deny', rule };
    // allow on medium/high is invalid — never honored (no allow-all escape).
  }
  return null;
}
