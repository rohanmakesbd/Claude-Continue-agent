// RCC Mobile PWA — the phone half of the decision system.
// Auth: device tokens from one-time pairing (Bearer) with refresh rotation;
// owner cookie login also works (polling-only mode).
// Live: WebSocket /ws with the same Bearer token; HTTP poll fallback.

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];

const store = {
  get device() { try { return JSON.parse(localStorage.getItem('rcc_device') || 'null'); } catch { return null; } },
  set device(v) { v ? localStorage.setItem('rcc_device', JSON.stringify(v)) : localStorage.removeItem('rcc_device'); },
  get owner() { return localStorage.getItem('rcc_owner') === '1'; },
  set owner(v) { v ? localStorage.setItem('rcc_owner', '1') : localStorage.removeItem('rcc_owner'); },
};

let ws = null;
let pollTimer = null;
let lastEvents = Date.now() - 60 * 60 * 1000;
const state = { accounts: [], sessions: [], questions: [], permissions: [], notifications: [], attempts: [], history: null, agent: null };

// ---------------- API ----------------
async function api(path, { method = 'GET', body } = {}) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  const d = store.device;
  if (d?.accessToken) headers['Authorization'] = `Bearer ${d.accessToken}`;
  const res = await fetch(path, { method, headers, body: body && JSON.stringify(body) });
  if (res.status === 401 && d?.refreshToken && !path.startsWith('/api/auth/')) {
    const ok = await refreshTokens();
    if (ok) return api(path, { method, body });
  }
  const j = await res.json().catch(() => ({}));
  return { status: res.status, j, ok: res.ok };
}

async function refreshTokens() {
  const d = store.device;
  if (!d?.refreshToken) return false;
  try {
    const res = await fetch('/api/auth/refresh', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: d.refreshToken }),
    });
    if (!res.ok) { store.device = null; showAuth(); return false; }
    const j = await res.json();
    store.device = { ...d, accessToken: j.accessToken, refreshToken: j.refreshToken, accessExpires: j.accessExpires };
    connectWS();
    return true;
  } catch { return false; }
}

// ---------------- auth screens ----------------
function showAuth() {
  $('#view-auth').hidden = false;
  $('#view-app').hidden = true;
  $('#tabbar').hidden = true;
  stopLive();
}
function showApp() {
  $('#view-auth').hidden = true;
  $('#view-app').hidden = false;
  $('#tabbar').hidden = false;
  go(location.hash.replace('#/', '') || 'home');
  startLive();
}

$('#btn-pair').onclick = async () => {
  const code = $('#in-code').value.trim().toUpperCase();
  const name = $('#in-devname').value.trim() || 'My Phone';
  const err = $('#auth-error');
  err.hidden = true;
  if (!code) { err.textContent = 'কোড দিন'; err.hidden = false; return; }
  $('#btn-pair').disabled = true;
  try {
    const res = await fetch('/api/auth/pair', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code, name, type: 'mobile', userAgent: navigator.userAgent }),
    });
    const j = await res.json();
    if (!res.ok) throw new Error(j.error || res.statusText);
    store.device = { deviceId: j.deviceId, accessToken: j.accessToken, refreshToken: j.refreshToken, name, type: 'mobile', pairedAt: Date.now() };
    store.owner = false;
    showApp();
  } catch (e) {
    err.textContent = 'Pairing ব্যর্থ: ' + e.message;
    err.hidden = false;
  } finally {
    $('#btn-pair').disabled = false;
  }
};

$('#btn-login').onclick = async () => {
  const res = await fetch('/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: $('#in-pass').value }),
  });
  if (res.ok) { store.owner = true; showApp(); }
  else { $('#auth-error').textContent = 'ভুল Password'; $('#auth-error').hidden = false; }
};

// ---------------- navigation ----------------
function go(tab) {
  const known = ['home', 'questions', 'permissions', 'auto', 'notif', 'model', 'history', 'devices', 'settings'];
  if (!known.includes(tab)) tab = 'home';
  $$('.screen').forEach((s) => { s.hidden = s.id !== `screen-${tab}`; });
  $$('#tabbar button').forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
  location.hash = `#/${tab}`;
  refresh(tab);
}
$$('#tabbar button').forEach((b) => { b.onclick = () => go(b.dataset.tab); });
window.addEventListener('hashchange', () => go(location.hash.replace('#/', '') || 'home'));

// ---------------- live connection ----------------
function setConn(on, label) {
  const el = $('#conn');
  el.className = 'pill ' + (on ? 'on' : 'off');
  el.title = label || (on ? 'Live' : 'Offline');
}
function connectWS() {
  const d = store.device;
  if (!d?.accessToken) return;
  try { ws?.close(); } catch { /* ignore */ }
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  // Browser WS cannot set headers — the server accepts ?token= as the same Bearer secret.
  ws = new WebSocket(`${proto}//${location.host}/ws?token=${encodeURIComponent(d.accessToken)}`);
  ws.onopen = () => { setConn(true); stopPoll(); };
  ws.onmessage = (ev) => {
    let msg; try { msg = JSON.parse(ev.data); } catch { return; }
    handleRelay(msg);
  };
  ws.onclose = async (ev) => {
    setConn(false, `closed ${ev.code}`);
    if (ev.code === 4401 || ev.code === 1008) await refreshTokens();
    else { startPoll(); setTimeout(connectWS, 4000); }
  };
  ws.onerror = () => setConn(false);
}
function handleRelay(msg) {
  const p = msg.payload || {};
  switch (msg.type) {
    case 'relay.question_update':
      if (p.status === 'pending' && p.questionId) upsertQ({ id: p.questionId, accountId: p.accountId, sessionId: p.sessionId, question: p.question, options: p.options || [], multiSelect: p.multiSelect, status: 'pending', createdAt: new Date().toISOString() });
      else refresh('questions');
      break;
    case 'relay.permission_update':
      refresh('permissions');
      break;
    case 'relay.notification':
      state.notifications.unshift(p);
      bumpBell();
      refresh('notif');
      break;
    case 'relay.session_update':
      refresh('home');
      break;
    case 'relay.pong':
      break;
    default:
      break;
  }
}
function upsertQ(q) {
  const i = state.questions.findIndex((x) => x.id === q.id);
  if (i >= 0) state.questions[i] = { ...state.questions[i], ...q };
  else state.questions.unshift(q);
  bumpBell();
  refresh('questions');
}
function startLive() {
  connectWS();
  startPoll();
  $('#ver').textContent = '1.0.0';
}
function stopLive() {
  try { ws?.close(); } catch { /* ignore */ }
  stopPoll();
}
function startPoll() {
  stopPoll();
  pollTimer = setInterval(pollEvents, 30000);
}
function stopPoll() { clearInterval(pollTimer); pollTimer = null; }
async function pollEvents() {
  if (!store.device) return;
  const r = await api(`/api/device/events?since=${lastEvents}`);
  if (r.ok) {
    lastEvents = r.j.serverTime || Date.now();
    const newQ = (r.j.questions || []).filter((q) => q.status === 'pending');
    if (newQ.length) { newQ.forEach(upsertQ); }
    if ((r.j.permissions || []).some((p) => p.status === 'pending')) refresh('permissions');
    if ((r.j.notifications || []).length) { state.notifications = r.j.notifications.concat(state.notifications).slice(0, 100); bumpBell(); }
  }
}
function bumpBell() {
  const n = state.questions.filter((q) => q.status === 'pending').length
    + state.permissions.filter((p) => p.status === 'pending').length;
  const b = $('#bell-badge');
  b.hidden = n === 0;
  b.textContent = String(n);
  const tq = $('#tab-q'), tp = $('#tab-p');
  tq.hidden = !state.questions.some((q) => q.status === 'pending');
  tp.hidden = !state.permissions.some((p) => p.status === 'pending');
}
$('#btn-bell').onclick = () => go('notif');

// ---------------- data loading ----------------
async function refresh(tab) {
  if (!store.device && !store.owner) return;
  try {
    if (tab === 'home') {
      const r = await api('/api/state');
      if (r.ok) {
        state.accounts = r.j.accounts || [];
        state.sessions = r.j.sessions || [];
        state.agent = r.j.agent;
        renderHome();
      }
    } else if (tab === 'questions') {
      const [pend, done] = await Promise.all([api('/api/questions?status=pending'), api('/api/questions?status=answered')]);
      state.questions = [...(pend.j.questions || []), ...(done.j.questions || [])].slice(0, 100);
      renderQuestions();
    } else if (tab === 'permissions') {
      const [pend, allowed, denied] = await Promise.all([
        api('/api/permissions?status=pending'),
        api('/api/permissions?status=allowed'),
        api('/api/permissions?status=denied'),
      ]);
      state.permissions = [...(pend.j.permissions || []), ...(allowed.j.permissions || []), ...(denied.j.permissions || [])].slice(0, 100);
      renderPermissions();
    } else if (tab === 'auto') {
      const r = await api('/api/resume');
      state.attempts = r.j.attempts || [];
      renderAuto();
    } else if (tab === 'notif') {
      const r = await api('/api/notifications');
      state.notifications = r.j.notifications || [];
      renderNotif();
    } else if (tab === 'model') {
      const r = await api('/api/state');
      state.accounts = r.j.accounts || [];
      renderModel();
    } else if (tab === 'history') {
      const r = await api('/api/history?limit=80');
      state.history = r.j;
      renderHistory();
    } else if (tab === 'devices') {
      const r = await api('/api/devices');
      renderDevices(r.j.devices || []);
    } else if (tab === 'settings') {
      renderSettings();
    }
    bumpBell();
  } catch (e) {
    console.warn('refresh failed', e);
  }
}

// ---------------- renderers ----------------
const statusEmoji = { running: '🟢', waiting: '🟡', limited: '⏳', completed: '✅', failed: '❌', paused: '⏸️', unknown: '⚪' };
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function renderHome() {
  $('#home-cards').innerHTML = state.accounts.map((a) => {
    const sess = state.sessions.filter((s) => s.accountId === a.id);
    const running = sess.find((s) => ['running', 'waiting', 'limited'].includes(s.status));
    return `<article class="card">
      <div class="card-head"><strong>${esc(a.name)}</strong><span class="tag">${esc(a.platform)}</span></div>
      <div class="rowline"><span>Usage</span><b>${esc(a.usageStatus || 'unknown')}</b></div>
      <div class="rowline"><span>Sessions</span><b>${sess.length}</b></div>
      <div class="rowline"><span>Now</span><b>${running ? `${statusEmoji[running.status] || ''} ${esc(running.title || running.name)}` : '—'}</b></div>
      ${a.model ? `<div class="rowline"><span>Model</span><b>${esc(a.model)} · ${esc(a.effort || '')}</b></div>` : ''}
    </article>`;
  }).join('') || '<div class="empty">কোনো Account নেই — Desktop অ্যাপ থেকে যোগ করুন</div>';

  $('#home-sessions').innerHTML = state.sessions.slice(0, 20).map((s) => {
    const acc = state.accounts.find((a) => a.id === s.accountId);
    return `<div class="row"><div><b>${statusEmoji[s.status] || ''} ${esc(s.title || s.name)}</b>
      <small>${esc(acc?.name || 'account')} · ${esc(s.status)}${s.waitingReason ? ' · ' + esc(s.waitingReason) : ''}</small></div></div>`;
  }).join('') || '<div class="empty">কোনো Session নেই</div>';

  $('#home-agent').innerHTML = state.agent?.online
    ? `✅ Local Agent অনলাইন (${state.agent.connectedDeviceIds.length} সংযুক্ত)`
    : '⚠️ Local Agent অফলাইন — ফোন থেকে সিদ্ধান্ত অপেক্ষা করবে যখন PC চালু থাকবে';
}

function renderQuestions() {
  const pend = state.questions.filter((q) => q.status === 'pending');
  const done = state.questions.filter((q) => q.status !== 'pending');
  $('#q-pending').innerHTML = pend.map((q) => {
    const acc = state.accounts.find((a) => a.id === q.accountId);
    const opts = (q.options || []).map((o, i) =>
      `<label class="opt"><input type="${q.multiSelect ? 'checkbox' : 'radio'}" name="q-${esc(q.id)}" value="${esc(o.label)}" data-i="${i}"><span><b>${esc(o.label)}</b>${o.description ? `<small>${esc(o.description)}</small>` : ''}</span></label>`).join('');
    return `<div class="panel qcard" data-q="${esc(q.id)}">
      <div class="card-head"><span class="tag warn">প্রশ্ন</span><small>${esc(acc?.name || '')} · ${esc(q.sessionId)}</small></div>
      <p class="qtext">${esc(q.question)}</p>
      ${opts}
      <label class="opt free"><input type="checkbox" class="freetoggle"> নিজের উত্তর লিখুন</label>
      <textarea class="freetext" hidden placeholder="উত্তর…"></textarea>
      <button class="primary full answer-btn">উত্তর পাঠান</button>
    </div>`;
  }).join('') || '<div class="empty">এখন কোনো অপেক্ষমাণ প্রশ্ন নেই 🎉</div>';

  $$('.qcard .freetoggle').forEach((t) => {
    t.onchange = () => { t.closest('.qcard').querySelector('.freetext').hidden = !t.checked; };
  });
  $$('.answer-btn').forEach((b) => {
    b.onclick = async () => {
      const card = b.closest('.qcard');
      const id = card.dataset.q;
      const selected = [...card.querySelectorAll('input[type=radio]:checked, input[type=checkbox]:checked')].map((x) => x.value);
      const free = card.querySelector('.freetext').value.trim();
      if (!selected.length && !free) { alert('একটি অপশন বা উত্তর লিখুন'); return; }
      b.disabled = true;
      const r = await api(`/api/questions/${id}/answer`, { method: 'POST', body: { selectedOptions: selected, freeText: free } });
      if (!r.ok) { alert(r.j.error || 'ব্যর্থ'); b.disabled = false; }
      else refresh('questions');
    };
  });

  $('#q-done').innerHTML = done.slice(0, 30).map((q) => {
    const ans = q.answer ? (q.answer.selectedOptions || []).join(', ') || q.answer.freeText : '';
    return `<div class="row"><div><b>${esc(q.question.slice(0, 80))}</b><small>${esc(q.status)} · ${esc(ans)}</small></div></div>`;
  }).join('') || '<div class="empty">নেই</div>';
}

function renderPermissions() {
  const pend = state.permissions.filter((p) => p.status === 'pending');
  const done = state.permissions.filter((p) => p.status !== 'pending');
  $('#p-pending').innerHTML = pend.map((p) => {
    const acc = state.accounts.find((a) => a.id === p.accountId);
    const input = JSON.stringify(p.toolInput || {}).slice(0, 400);
    return `<div class="panel pcard" data-p="${esc(p.id)}">
      <div class="card-head"><span class="tag ${p.risk === 'high' ? 'bad' : p.risk === 'medium' ? 'warn' : 'ok'}">${esc(p.risk)} risk</span>
        <small>${esc(acc?.name || '')}</small></div>
      <p class="qtext"><b>${esc(p.toolName)}</b> ব্যবহার করতে চায়</p>
      <pre class="code">${esc(input)}</pre>
      <div class="btnrow">
        <button class="ok dec" data-d="allow_once">একবার Allow</button>
        <button class="ghost dec" data-d="allow_session">Session Allow</button>
        <button class="danger dec" data-d="deny">Deny</button>
      </div>
    </div>`;
  }).join('') || '<div class="empty">কোনো অনুমতি অপেক্ষায় নেই 🎉</div>';

  $$('.pcard .dec').forEach((b) => {
    b.onclick = async () => {
      if (b.dataset.d === 'deny' && !confirm('Deny করবেন?')) return;
      b.disabled = true;
      const r = await api(`/api/permissions/${b.closest('.pcard').dataset.p}/decide`, { method: 'POST', body: { decision: b.dataset.d } });
      if (!r.ok) { alert(r.j.error || 'ব্যর্থ'); b.disabled = false; }
      else refresh('permissions');
    };
  });

  $('#p-done').innerHTML = done.slice(0, 30).map((p) =>
    `<div class="row"><div><b>${esc(p.toolName)}</b><small>${esc(p.status)} · ${esc(p.decision || '')} · ${esc(p.risk)}</small></div></div>`).join('') || '<div class="empty">নেই</div>';
}

function renderAuto() {
  const label = { queued: '⏳ অপেক্ষা', verified: '✅ Reset যাচাই হয়েছে', resuming: '🔁 Resume হচ্ছে', resumed: '🎉 Resume সফল', skipped_native_resume: '🚫 Native resume চালু — RCC বিরত', failed: '❌ ব্যর্থ' };
  $('#auto-list').innerHTML = state.attempts.map((a) => {
    const acc = state.accounts.find((x) => x.id === a.accountId);
    return `<div class="row"><div><b>${label[a.status] || esc(a.status)}</b>
      <small>${esc(acc?.name || '')} · ${esc(a.sessionId)}<br>${esc(a.idempotencyKey)}</small></div>
      <small>${new Date(a.createdAt).toLocaleString()}</small></div>`;
  }).join('') || '<div class="empty">এখনো কোনো Resume attempt নেই</div>';
}

function renderNotif() {
  const icon = { question: '❓', permission: '🔐', limited: '⏳', completed: '✅', failed: '❌', info: 'ℹ️' };
  $('#notif-list').innerHTML = state.notifications.map((n) =>
    `<div class="row"><div><b>${icon[n.type] || ''} ${esc(n.title)}</b><small>${esc(n.body || '')}</small></div>
     <small>${new Date(n.createdAt).toLocaleTimeString()}</small></div>`).join('') || '<div class="empty">কোনো notification নেই</div>';
}

function renderModel() {
  const models = ['default', 'claude-opus-4-1', 'claude-opus-4-0', 'claude-sonnet-4-5', 'claude-sonnet-4-0', 'claude-haiku-4-5'];
  const efforts = ['low', 'medium', 'high', 'max'];
  $('#model-list').innerHTML = state.accounts.map((a) => `
    <div class="panel" data-a="${esc(a.id)}">
      <div class="card-head"><strong>${esc(a.name)}</strong></div>
      <label>Model
        <select class="msel">${models.map((m) => `<option value="${m}" ${a.model === m || (!a.model && m === 'default') ? 'selected' : ''}>${m}</option>`).join('')}</select>
      </label>
      <label>Effort
        <select class="esel">${efforts.map((e) => `<option value="${e}" ${a.effort === e ? 'selected' : ''}>${e}</option>`).join('')}</select>
      </label>
      <button class="primary full msave">লাগু করুন</button>
    </div>`).join('') || '<div class="empty">কোনো Account নেই</div>';

  $$('.msave').forEach((b) => {
    b.onclick = async () => {
      const panel = b.closest('.panel');
      b.disabled = true;
      const r = await api(`/api/accounts/${panel.dataset.a}/model-effort`, {
        method: 'PUT', body: { model: panel.querySelector('.msel').value, effort: panel.querySelector('.esel').value },
      });
      b.textContent = r.ok ? '✅ পাঠানো হয়েছে (সেশনে পরবর্তী Turn-এ প্রযোজ্য)' : (r.j.error || 'ব্যর্থ');
      setTimeout(() => { b.textContent = 'লাগু করুন'; b.disabled = false; }, 2500);
    };
  });
}

function renderHistory() {
  const h = state.history || {};
  const rows = [
    ...(h.audit || []).map((a) => ({ t: a.createdAt, text: `${a.action} ${a.targetType || ''} ${a.targetId ? String(a.targetId).slice(0, 8) : ''}`, who: a.actorType })),
    ...(h.questions || []).map((q) => ({ t: q.createdAt, text: `Q: ${q.question.slice(0, 60)} (${q.status})`, who: 'question' })),
    ...(h.permissions || []).map((p) => ({ t: p.createdAt, text: `Perm: ${p.toolName} → ${p.decision || p.status}`, who: 'permission' })),
  ].sort((a, b) => new Date(b.t) - new Date(a.t)).slice(0, 60);
  $('#hist-list').innerHTML = rows.map((r) =>
    `<div class="row"><div><b>${esc(r.text)}</b><small>${esc(r.who)}</small></div><small>${r.t ? new Date(r.t).toLocaleString() : ''}</small></div>`).join('') || '<div class="empty">নেই</div>';
}

function renderDevices(devices) {
  const d = store.device;
  $('#dev-list').innerHTML = devices.map((x) => `
    <div class="row"><div><b>${esc(x.name)} ${x.id === d?.deviceId ? '(এই ডিভাইস)' : ''}</b>
      <small>${esc(x.type)} · last seen ${x.last_seen ? new Date(x.last_seen).toLocaleString() : '—'}${x.revoked ? ' · REVOKED' : ''}</small></div>
      ${x.id !== d?.deviceId && !x.revoked ? `<button class="danger rev" data-id="${x.id}">Revoke</button>` : ''}</div>`).join('') || '<div class="empty">কোনো ডিভাইস নেই</div>';
  $$('.rev').forEach((b) => {
    b.onclick = async () => {
      if (!confirm('এই ডিভাইস বিচ্ছিন্ন করবেন?')) return;
      const r = await api(`/api/devices/${b.dataset.id}`, { method: 'DELETE' });
      if (!r.ok) alert(r.j.error || 'ব্যর্থ');
      refresh('devices');
    };
  });
}
$('#btn-newcode').onclick = async () => {
  const r = await api('/api/pairing', { method: 'POST', body: { scope: 'desktop', label: 'Desktop from phone' } });
  const box = $('#newcode-box');
  box.hidden = false;
  box.innerHTML = r.ok
    ? `<b>${esc(r.j.code)}</b><p class="fine">Desktop RCC অ্যাপে এই কোড দিন · ${esc(r.j.pairUrl || '')}</p>`
    : `<p class="error">${esc(r.j.error || 'ব্যর্থ')}</p>`;
};

function renderSettings() {
  const d = store.device;
  $('#dev-info').textContent = d ? `${d.name || 'Phone'} · ${d.deviceId} · paired ${new Date(d.pairedAt).toLocaleDateString()}` : 'Owner mode (cookie)';
  checkPush();
}
$('#btn-heartbeat').onclick = async () => {
  const r = await api('/api/device/heartbeat', { method: 'POST', body: {} });
  alert(r.ok ? `OK · server ${r.j.serverTime}${r.j.connected ? ' · WS connected' : ''}` : 'ব্যর্থ');
};
$('#btn-unpair').onclick = async () => {
  if (!confirm('এই ডিভাইস Unpair করবেন?')) return;
  await api('/api/auth/revoke', { method: 'POST', body: {} });
  store.device = null;
  showAuth();
};

// ---------------- Web Push ----------------
function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
}
async function checkPush() {
  const el = $('#push-state');
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
    el.textContent = 'এই ব্রাউজারে Push সমর্থিত নয়। Settings → App থেকে Install করুন।';
    $('#btn-push').disabled = true;
    return;
  }
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription();
  el.textContent = sub ? `Push চালু আছে · ${sub.endpoint.slice(0, 60)}…` : 'Push বন্ধ আছে (নিচে চালু করুন)';
}
$('#btn-push').onclick = async () => {
  const btn = $('#btn-push');
  btn.disabled = true;
  try {
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') { alert('Notification permission দেওয়া হয়নি'); return; }
    const keyRes = await api('/api/push/vapid-public-key');
    if (!keyRes.j.publicKey) { alert('Server-এ VAPID key নেই'); return; }
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(keyRes.j.publicKey),
    });
    const json = sub.toJSON();
    const r = await api('/api/push/subscribe', {
      method: 'POST',
      body: { endpoint: json.endpoint, keys: { p256dh: json.keys.p256dh, auth: json.keys.auth } },
    });
    alert(r.ok ? '✅ ফোনে Push চালু!' : (r.j.error || 'ব্যর্থ'));
    checkPush();
  } catch (e) {
    alert('Push error: ' + e.message);
  } finally {
    btn.disabled = false;
  }
};

// ---------------- boot ----------------
async function boot() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  const pairCode = new URLSearchParams(location.search).get('pair');
  if (pairCode) $('#in-code').value = pairCode;
  if (store.device || store.owner) showApp();
  else showAuth();
}
boot();
