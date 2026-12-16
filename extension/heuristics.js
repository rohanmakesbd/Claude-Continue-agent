// Pure, shared heuristics for the RCC Claude Website Adapter.
// Everything here is best-effort: it classifies visible page text, never reads
// cookies, tokens, or the conversation body, and never sends raw page text.
'use strict';

export const HEURISTIC_VERSION = 1;

const LIMIT_PATTERNS = [
  /you(?:'ve| have)? (?:reached|hit) (?:your |the )?(?:\w+ )?limit/i,
  /usage limit/i, /message limit/i, /rate limit/i, /limit reached/i, /out of (?:messages|usage|credits)/i,
  /try again (?:later|in \d+)/i, /resets? (?:at|in) \d/i, /limit will reset/i, /too many (?:messages|requests)/i,
  /upgrade to (?:claude )?pro to (?:send|continue)/i
];
const QUESTION_PATTERNS = [
  /which (?:do you|would you) (?:prefer|like)/i, /do you want to (?:continue|proceed)/i,
  /choose an option/i, /select (?:one|all that apply)/i
];
const WORKING_PATTERNS = [/stop generating/i, /stop response/i, /thinking…?/i, /claude is (?:working|thinking|typing)/i];
const AVAILABLE_PATTERNS = [/how can i help/i, /message claude/i, /start a new chat/i, /^new chat$/im];

export function extractVisibleText(document) {
  const body = document.body;
  if (!body) return '';
  const text = typeof body.innerText === 'string' ? body.innerText : (body.textContent || '');
  // Keep only the tail of very long pages — limit banners appear near the composer.
  return text.length > 20000 ? text.slice(-20000) : text;
}

export function detectLimitText(text) {
  const source = String(text || '');
  for (const re of LIMIT_PATTERNS) {
    const match = re.exec(source);
    if (match) return { matched: true, pattern: match[0].slice(0, 120) };
  }
  return { matched: false, pattern: '' };
}

export function hasQuestionControls(root) {
  const selector = '[role="dialog"] [role="radio"], [role="dialog"] [role="checkbox"], [role="dialog"] button[aria-pressed], [data-testid*="question" i], [data-testid*="choice" i]';
  try { return Boolean(root.querySelector(selector)); } catch { return false; }
}

export function hasWorkingControls(root) {
  const selector = 'button[aria-label*="Stop" i], button[title*="Stop" i], [data-testid*="stop-button" i]';
  try { return Boolean(root.querySelector(selector)); } catch { return false; }
}

export function hasComposer(root) {
  const selector = '[contenteditable="true"], textarea[placeholder*="Message" i], [data-testid*="composer" i]';
  try { return Boolean(root.querySelector(selector)); } catch { return false; }
}

// Classifies the page into one of: possible-limit | question | working | ok | unknown.
// Precedence: limit > question > working > ok (composer visible, no limit text) > unknown.
export function classifyPage({ text = '', questionVisible = false, workingVisible = false, composerVisible = false } = {}) {
  const limit = detectLimitText(text);
  const lower = String(text || '').toLowerCase();
  const sawQuestionText = QUESTION_PATTERNS.some(re => re.test(lower));
  const sawAvailable = AVAILABLE_PATTERNS.some(re => re.test(lower));
  const sawWorking = WORKING_PATTERNS.some(re => re.test(lower));
  let state = 'unknown';
  let reason = 'no recognizable state';
  if (limit.matched) { state = 'possible-limit'; reason = `limit phrase: ${limit.pattern}`; }
  else if (questionVisible || (sawQuestionText && composerVisible)) { state = 'question'; reason = questionVisible ? 'question controls visible' : 'question phrase in page text'; }
  else if (workingVisible || sawWorking) { state = 'working'; reason = workingVisible ? 'stop control visible' : 'working phrase in page text'; }
  else if (composerVisible || sawAvailable) { state = 'ok'; reason = composerVisible ? 'composer visible, no limit text' : 'available phrase in page text'; }
  return { state, reason, heuristicVersion: HEURISTIC_VERSION };
}

export function buildObservation(state, reason, profileId, url) {
  return {
    state, reason, profileId,
    url: typeof url === 'string' ? url.replace(/[?#].*$/, '').slice(0, 200) : '',
    observedAt: new Date().toISOString(),
    heuristicVersion: HEURISTIC_VERSION
  };
}
