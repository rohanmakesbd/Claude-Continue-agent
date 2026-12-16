// RCC Claude Website Adapter — MV3 service worker.
// Watches active claude.ai tabs (only when the user enabled monitoring in the
// popup), classifies visible page state with the shared heuristics, and posts
// the classification to the user's configured RCC backend with the extension
// secret. No cookies, tokens, conversation content, or credentials are read.
// If the backend is unreachable, observations are dropped silently.
'use strict';

const ALARM = 'rcc-poll';
const POLL_MINUTES = 1;

async function getSettings() {
  const stored = await chrome.storage.local.get(['backendUrl', 'extensionSecret', 'accountId', 'profileId', 'monitoring']);
  if (!stored.profileId) {
    stored.profileId = crypto.randomUUID();
    await chrome.storage.local.set({ profileId: stored.profileId });
  }
  return { backendUrl: (stored.backendUrl || '').replace(/\/+$/, ''), extensionSecret: stored.extensionSecret || '', accountId: stored.accountId || '', profileId: stored.profileId, monitoring: stored.monitoring !== false };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SECRET = /^[A-Za-z0-9_-]{40,64}$/;

async function observeTab(tab) {
  if (!tab || !tab.id || !tab.url) return null;
  let url;
  try { url = new URL(tab.url); } catch { return null; }
  if (url.protocol !== 'https:' || url.hostname !== 'claude.ai') return null;
  const [{ result }] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: injectedClassifier });
  return result || null;
}

// This function is serialized and run inside the page; it must be self-contained.
function injectedClassifier() {
  const LIMIT_PATTERNS = [
    /you(?:'ve| have)? (?:reached|hit) (?:your |the )?(?:\w+ )?limit/i,
    /usage limit/i, /message limit/i, /rate limit/i, /limit reached/i, /out of (?:messages|usage|credits)/i,
    /try again (?:later|in \d+)/i, /resets? (?:at|in) \d/i, /limit will reset/i, /too many (?:messages|requests)/i,
    /upgrade to (?:claude )?pro to (?:send|continue)/i
  ];
  const QUESTION_PATTERNS = [/which (?:do you|would you) (?:prefer|like)/i, /do you want to (?:continue|proceed)/i, /choose an option/i, /select (?:one|all that apply)/i];
  const WORKING_PATTERNS = [/stop generating/i, /stop response/i, /thinking…?/i, /claude is (?:working|thinking|typing)/i];
  const AVAILABLE_PATTERNS = [/how can i help/i, /message claude/i, /start a new chat/i];
  const body = document.body;
  let text = body ? (typeof body.innerText === 'string' ? body.innerText : (body.textContent || '')) : '';
  if (text.length > 20000) text = text.slice(-20000);
  const lower = text.toLowerCase();
  let limitPattern = '';
  for (const re of LIMIT_PATTERNS) { const m = re.exec(text); if (m) { limitPattern = m[0].slice(0, 120); break; } }
  const questionVisible = Boolean(document.querySelector('[role="dialog"] [role="radio"], [role="dialog"] [role="checkbox"], [role="dialog"] button[aria-pressed], [data-testid*="question" i], [data-testid*="choice" i]'));
  const workingVisible = Boolean(document.querySelector('button[aria-label*="Stop" i], button[title*="Stop" i], [data-testid*="stop-button" i]'));
  const composerVisible = Boolean(document.querySelector('[contenteditable="true"], textarea[placeholder*="Message" i], [data-testid*="composer" i]'));
  let state = 'unknown'; let reason = 'no recognizable state';
  if (limitPattern) { state = 'possible-limit'; reason = 'limit phrase: ' + limitPattern; }
  else if (questionVisible || (QUESTION_PATTERNS.some(re => re.test(lower)) && composerVisible)) { state = 'question'; reason = questionVisible ? 'question controls visible' : 'question phrase in page text'; }
  else if (workingVisible || WORKING_PATTERNS.some(re => re.test(lower))) { state = 'working'; reason = workingVisible ? 'stop control visible' : 'working phrase in page text'; }
  else if (composerVisible || AVAILABLE_PATTERNS.some(re => re.test(lower))) { state = 'ok'; reason = composerVisible ? 'composer visible, no limit text' : 'available phrase in page text'; }
  return { state, reason, url: String(location.href).replace(/[?#].*$/, '').slice(0, 200) };
}

async function postObservation(settings, observation, force = false) {
  if (!settings.backendUrl || !SECRET.test(settings.extensionSecret) || !UUID.test(settings.accountId)) return { ok: false, error: 'Configure backend URL, account UUID and extension secret first.' };
  if (!settings.monitoring && !force) return { ok: false, error: 'Monitoring is disabled.' };
  try {
    const res = await fetch(`${settings.backendUrl}/api/extension/observe`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-rcc-extension-secret': settings.extensionSecret },
      body: JSON.stringify({ state: observation.state, profileId: settings.profileId, reason: observation.reason })
    });
    if (!res.ok) {
      let message = `HTTP ${res.status}`;
      try { const data = await res.json(); if (data?.error) message = data.error; } catch { /* ignore */ }
      return { ok: false, error: message };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, error: 'Backend unreachable' };
  }
}

const lastSent = new Map(); // tabId -> { state, at }

async function pollActiveTab(force = false) {
  const settings = await getSettings();
  if (!settings.monitoring && !force) return;
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) return;
  let observation;
  try { observation = await observeTab(tab); } catch { return; }
  if (!observation) return;
  const previous = lastSent.get(tab.id);
  const now = Date.now();
  // Only report on state change or every 5 minutes for the same state.
  if (!force && previous && previous.state === observation.state && now - previous.at < 5 * 60 * 1000) return;
  const result = await postObservation(settings, observation, force);
  if (result.ok) lastSent.set(tab.id, { state: observation.state, at: now });
  await chrome.storage.local.set({ lastObservation: { ...observation, sentAt: result.ok ? new Date().toISOString() : null, error: result.ok ? null : result.error } });
  return result;
}

chrome.runtime.onInstalled.addListener(async () => {
  await chrome.alarms.create(ALARM, { periodInMinutes: POLL_MINUTES });
});

chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === ALARM) pollActiveTab(false).catch(() => {}); });

chrome.tabs.onActivated.addListener(() => { setTimeout(() => pollActiveTab(false).catch(() => {}), 1500); });
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'complete' && tab.active) setTimeout(() => pollActiveTab(false).catch(() => {}), 2000);
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === 'rcc:observe-now') {
    pollActiveTab(true).then(result => sendResponse(result || { ok: false, error: 'No claude.ai tab is active.' })).catch(error => sendResponse({ ok: false, error: String(error.message || error) }));
    return true;
  }
  return false;
});
