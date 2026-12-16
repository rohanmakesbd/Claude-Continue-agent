// Adapts the Claude Agent SDK (loaded dynamically so the agent still runs
// without it installed) into RCC's managed-session contract. Every method is
// defensive: the SDK surface is treated as an external contract.
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { buildAskUserQuestionInput, sanitizeQuestions } from '../shared/protocol.js';

// Loads @anthropic-ai/claude-agent-sdk from the regular node_modules or the
// bundled path used by the Windows agent distribution. Returns null when the
// SDK is not installed; callers report availability honestly.
export async function loadAgentSdk({ roots = [] } = {}) {
  // Also look next to the running executable/agent bundle: a desktop install may
  // ship the SDK in a sibling node_modules (packaged app) rather than in the CWD.
  try {
    const exeDir = dirname(process.execPath);
    for (const candidate of [join(exeDir, 'node_modules'), join(exeDir, '..', 'node_modules'), join(exeDir, '..', 'resources', 'node_modules')]) roots = [...roots, candidate];
  } catch { /* ignore */ }
  const candidates = ['@anthropic-ai/claude-agent-sdk', ...roots.map(root => join(root, 'node_modules', '@anthropic-ai', 'claude-agent-sdk'))];
  for (const candidate of candidates) {
    if (candidate.startsWith('/') || /^[A-Za-z]:/.test(candidate)) {
      if (!existsSync(join(candidate, 'package.json')) && !existsSync(join(candidate, 'package.json'.replace('package.json', 'sdk.mjs')))) {
        if (!existsSync(candidate)) continue;
      }
    }
    try {
      const sdk = await import(candidate);
      if (typeof sdk.query === 'function') return sdk;
    } catch { /* try next */ }
  }
  return null;
}

// Extracts the display-safe text of an assistant message.
export function assistantText(message) {
  const content = message?.message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('');
}

export function normalizeRateLimitInfo(info) {
  if (!info || typeof info !== 'object') return null;
  const status = ['allowed', 'allowed_warning', 'rejected'].includes(info.status) ? info.status : null;
  if (!status) return null;
  return {
    status,
    resetsAt: Number.isFinite(Number(info.resetsAt)) ? Number(info.resetsAt) : null,
    rateLimitType: typeof info.rateLimitType === 'string' ? info.rateLimitType.slice(0, 40) : '',
    utilization: Number.isFinite(Number(info.utilization)) ? Number(info.utilization) : null
  };
}

// Normalises an SDK message stream into RCC domain events. Pure, so it can be
// unit tested against recorded SDK frames.
export function* translateSdkMessage(message, sessionId) {
  if (!message || typeof message !== 'object') return;
  switch (message.type) {
    case 'system':
      if (message.subtype === 'init') {
        yield {
          kind: 'init',
          sessionId: message.session_id || sessionId,
          model: typeof message.model === 'string' ? message.model : '',
          cwd: typeof message.cwd === 'string' ? message.cwd : '',
          tools: Array.isArray(message.tools) ? message.tools.slice(0, 200) : [],
          permissionMode: typeof message.permissionMode === 'string' ? message.permissionMode : '',
          claudeCodeVersion: message.claude_code_version || ''
        };
      }
      return;
    case 'assistant': {
      const text = assistantText(message);
      if (text) yield { kind: 'assistant', text: text.slice(0, 8000), sessionId: message.session_id || sessionId };
      return;
    }
    case 'result': {
      const isSuccess = message.subtype === 'success';
      yield {
        kind: 'result',
        success: isSuccess,
        subtype: message.subtype || (isSuccess ? 'success' : 'error_during_execution'),
        result: typeof message.result === 'string' ? message.result.slice(0, 4000) : '',
        costUsd: Number.isFinite(Number(message.total_cost_usd)) ? Number(message.total_cost_usd) : 0,
        numTurns: Number.isFinite(Number(message.num_turns)) ? Number(message.num_turns) : 0,
        stopReason: message.stop_reason || '',
        errors: Array.isArray(message.errors) ? message.errors.slice(0, 5).map(String) : [],
        sessionId: message.session_id || sessionId
      };
      return;
    }
    case 'rate_limit_event': {
      const info = normalizeRateLimitInfo(message.rate_limit_info);
      if (info) yield { kind: 'rate_limit', ...info, sessionId: message.session_id || sessionId };
      return;
    }
    case 'stream_event':
      // Token-level deltas are forwarded only for assistant text content.
      if (message.event?.type === 'content_block_delta' && typeof message.event.delta?.text === 'string') {
        yield { kind: 'delta', text: message.event.delta.text.slice(0, 2000), sessionId: message.session_id || sessionId };
      }
      return;
    default:
      return;
  }
}

// Builds the AskUserQuestion updatedInput for the canUseTool allow result.
export function askUserQuestionUpdatedInput(originalInput, answers, response) {
  const questions = sanitizeQuestions(originalInput?.questions);
  return buildAskUserQuestionInput(questions, { answers: answers || {}, response: response || undefined });
}

// Maps an RCC question decision to the canUseTool return value. Denial happens
// through the explicit deny branch; question answers are returned as allow
// with updatedInput carrying the answers map (per Agent SDK docs).
export function questionDecisionToPermissionResult(decision) {
  if (!decision) return { behavior: 'deny', message: 'Question was cancelled or expired' };
  return {
    behavior: 'allow',
    updatedInput: buildAskUserQuestionInput(decision.questions || [], {
      answers: decision.answers || {},
      response: decision.response || undefined
    })
  };
}
