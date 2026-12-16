// RCC extension service worker: periodic status poll of the active Claude tab
// + RCC backend sync (pending question/permission badges, usage reporting).

const DEFAULTS = { rccUrl: 'http://localhost:3000', accessToken: '', refreshToken: '', deviceId: '', accountId: '' };

async function cfg() {
  const c = await chrome.storage.local.get(Object.keys(DEFAULTS));
  return { ...DEFAULTS, ...c };
}

async function refreshTokens(c) {
  if (!c.refreshToken) return null;
  try {
    const res = await fetch(`${c.rccUrl}/api/auth/refresh`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: c.refreshToken }),
    });
    if (!res.ok) return null;
    const j = await res.json();
    await chrome.storage.local.set({ accessToken: j.accessToken, refreshToken: j.refreshToken });
    return j.accessToken;
  } catch { return null; }
}

async function rccFetch(path, options = {}, retry = true) {
  const c = await cfg();
  if (!c.accessToken) return null;
  const res = await fetch(`${c.rccUrl}${path}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${c.accessToken}`, ...(options.headers || {}) },
  }).catch(() => null);
  if (!res) return null;
  if (res.status === 401 && retry) {
    const t = await refreshTokens(c);
    if (t) return rccFetch(path, options, false);
  }
  return res;
}

// Inspect the active claude.ai tab for limit / waiting / completion signals.
async function inspectActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !tab.url || !/claude\.ai/.test(tab.url)) return { ok: false, reason: 'not_claude_tab' };
  try {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        const text = (document.body?.innerText || '').slice(0, 20000);
        const limit = /usage limit|hit.*limit|limit reached|try again at|resets? at/i.test(text);
        const waiting = /waiting for (your )?(response|answer|approval)|needs your (input|decision)/i.test(text);
        const done = /task (completed|finished)|i'?ve (completed|finished)/i.test(text);
        const question = /would you like|which (one|option)|do you (want|prefer)/i.test(text);
        return { limit, waiting, done, question, snippet: limit || waiting || done || question ? text.slice(0, 400) : '' };
      },
    });
    return { ok: true, ...(result || {}) };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}

async function sync() {
  const c = await cfg();
  if (!c.accessToken) return;
  const insp = await inspectActiveTab();
  if (insp.ok) {
    let kind = 'website_status';
    if (insp.limit) kind = 'limit_reached';
    else if (insp.done) kind = 'completed_seen';
    else if (insp.question || insp.waiting) kind = 'question_seen';
    await rccFetch('/api/device/event', {
      method: 'POST',
      body: JSON.stringify({ kind, detail: { note: insp.snippet ? insp.snippet.slice(0, 200) : 'ok', accountId: c.accountId || null } }),
    });
  }
  // Pull pending counts for the badge
  const res = await rccFetch('/api/state');
  if (res?.ok) {
    const j = await res.json();
    const n = (j.pendingQuestions || 0) + (j.pendingPermissions || 0);
    chrome.action.setBadgeText({ text: n ? String(n) : '' });
    chrome.action.setBadgeBackgroundColor({ color: '#e5484d' });
    await chrome.storage.local.set({ lastSync: Date.now(), pending: n, agentOnline: j.agent?.online || false });
  }
}

chrome.runtime.onInstalled.addListener(() => { sync(); });
chrome.runtime.onStartup.addListener(() => { sync(); });
chrome.alarms?.create('rcc-sync', { periodInMinutes: 1 });
chrome.alarms?.onAlarm.addListener((a) => { if (a.name === 'rcc-sync') sync(); });
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'complete' && tab.url && /claude\.ai/.test(tab.url)) sync();
});

// Messages from the popup
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    if (msg?.type === 'inspect') sendResponse(await inspectActiveTab());
    else if (msg?.type === 'sync') { await sync(); sendResponse({ ok: true, ...(await chrome.storage.local.get(['lastSync', 'pending', 'agentOnline'])) }); }
    else if (msg?.type === 'state') sendResponse(await chrome.storage.local.get(Object.keys(DEFAULTS)));
    else if (msg?.type === 'save') { await chrome.storage.local.set(msg.data); sendResponse({ ok: true }); }
    else if (msg?.type === 'pair') {
      try {
        const res = await fetch(`${msg.data.rccUrl}/api/auth/pair`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: msg.data.code, name: msg.data.name || 'Browser', type: 'extension', userAgent: navigator.userAgent }),
        });
        const j = await res.json();
        if (!res.ok) { sendResponse({ ok: false, error: j.error || res.statusText }); return; }
        await chrome.storage.local.set({
          rccUrl: msg.data.rccUrl, accessToken: j.accessToken, refreshToken: j.refreshToken, deviceId: j.deviceId,
        });
        await sync();
        sendResponse({ ok: true, deviceId: j.deviceId });
      } catch (e) { sendResponse({ ok: false, error: e.message }); }
    } else if (msg?.type === 'unpair') {
      await rccFetch('/api/auth/revoke', { method: 'POST', body: '{}' });
      await chrome.storage.local.remove(['accessToken', 'refreshToken', 'deviceId']);
      sendResponse({ ok: true });
    }
  })();
  return true; // async response
});
