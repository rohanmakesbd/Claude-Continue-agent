// RCC Desktop dashboard — full 18-screen navigation (Master Plan §6).
// Served same-origin from the backend at /desktop/ (owner cookie auth).
// Local Agent control goes through http://127.0.0.1:<port> (localhost only).

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const AGENT_BASE = () => `http://127.0.0.1:${localStorage.getItem('rcc_agent_port') || 39217}`;
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function api(path, { method = 'GET', body } = {}) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  const res = await fetch(path, { method, headers, body: body && JSON.stringify(body) });
  const j = await res.json().catch(() => ({}));
  if (res.status === 401 && !path.startsWith('/api/login')) { showLogin(); throw new Error('auth'); }
  return { status: res.status, j, ok: res.ok };
}
async function agentApi(path, { method = 'GET', body } = {}) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  const token = localStorage.getItem('rcc_local_token');
  if (token) headers['X-RCC-Token'] = token;
  try {
    const res = await fetch(AGENT_BASE() + path, { method, headers, body: body && JSON.stringify(body) });
    return { ok: res.ok, j: await res.json().catch(() => ({})) };
  } catch (e) {
    return { ok: false, j: { error: 'Local Agent offline (' + e.message + ')' } };
  }
}

// ---------- auth ----------
function showLogin() { $('#login').hidden = false; $('#app').hidden = true; }
function showApp() { $('#login').hidden = true; $('#app').hidden = false; go('dashboard'); }
$('#do-login').onclick = async () => {
  const r = await api('/api/login', { method: 'POST', body: { password: $('#pw').value } });
  if (r.ok) { $('#login-err').hidden = true; showApp(); }
  else { $('#login-err').textContent = r.j.error || 'ব্যর্থ'; $('#login-err').hidden = false; }
};
$('#pw').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#do-login').click(); });

// ---------- navigation ----------
function go(name) {
  $$('.screen').forEach((s) => { s.hidden = s.id !== `s-${name}`; });
  $$('#nav button').forEach((b) => b.classList.toggle('active', b.dataset.s === name));
  location.hash = `#/${name}`;
  refresh(name);
}
$$('#nav button').forEach((b) => { b.onclick = () => go(b.dataset.s); });

const cache = { accounts: [], sessions: [] };

async function refresh(name) {
  try {
    if (name === 'dashboard') return dash();
    if (name === 'accounts') return accounts();
    if (name === 'sessions') return sessions();
    if (name === 'agent') return agent();
    if (name === 'auto') return auto();
    if (name === 'questions') return questions();
    if (name === 'permissions') return permissions();
    if (name === 'devices') return devices();
    if (name === 'notifications') return notifs();
    if (name === 'model') return model();
    if (name === 'usage') return usage();
    if (name === 'integrations') return integ();
    if (name === 'history') return history();
    if (name === 'security') return security();
    if (name === 'updates') return updates();
    if (name === 'settings') return settings();
    if (name === 'diagnostics') return diagnostics();
  } catch (e) { if (e.message !== 'auth') console.error(e); }
}

async function loadState() {
  const r = await api('/api/state');
  if (r.ok) { cache.accounts = r.j.accounts; cache.sessions = r.j.sessions; cache.state = r.j; }
  return cache.state;
}
const statusEmoji = { running: '🟢', waiting: '🟡', limited: '⏳', completed: '✅', failed: '❌', paused: '⏸️', unknown: '⚪' };
function fillAccountSelects() {
  const opts = cache.accounts.map((a) => `<option value="${esc(a.id)}">${esc(a.name)}</option>`).join('');
  for (const id of ['sess-acc', 'ag-acc', 'auto-acc', 'rule-acc']) {
    const el = document.getElementById(id);
    if (el) el.innerHTML = opts;
  }
}

// ---------- screens ----------
async function dash() {
  const s = await loadState();
  $('#dash-cards').innerHTML = (s?.accounts || []).map((a) => {
    const sess = s.sessions.filter((x) => x.accountId === a.id);
    const active = sess.find((x) => ['running', 'waiting', 'limited'].includes(x.status));
    return `<article class="card">
      <div class="card-head"><strong>${esc(a.name)}</strong><span class="tag">${esc(a.platform)}</span></div>
      <div class="rowline"><span>Usage</span><b>${esc(a.usageStatus || 'unknown')}</b></div>
      <div class="rowline"><span>Connection</span><b>${s.agent?.online ? '🟢 Connected' : '🔴 Agent offline'}</b></div>
      <div class="rowline"><span>Active</span><b>${active ? `${statusEmoji[active.status] || ''} ${esc(active.title || active.name)}` : '—'}</b></div>
      <div class="rowline"><span>Sessions / Pending Q / P</span><b>${sess.length} / ${s.pendingQuestions} / ${s.pendingPermissions}</b></div>
    </article>`;
  }).join('') || '<div class="empty">কোনো Account নেই — Accounts থেকে যোগ করুন</div>';
  $('#dash-activity').innerHTML = (s?.activity || []).slice(0, 8).map((x) =>
    `<div class="row"><div><b>${esc(x.message)}</b><small>${new Date(x.created_at || x.createdAt).toLocaleString()}</small></div></div>`).join('') || '<div class="empty">নেই</div>';
  setAgentPill(s?.agent);
}
function setAgentPill(a) {
  const p = $('#agent-pill');
  p.className = 'pill ' + (a?.online ? 'on' : 'off');
  p.textContent = a?.online ? `Agent 🟢 ${a.connectedDeviceIds.length}` : 'Agent 🔴';
}

async function accounts() {
  await loadState();
  fillAccountSelects();
  $('#acc-list').innerHTML = cache.accounts.map((a) => `
    <div class="row"><div><b>${esc(a.name)}</b><small>${esc(a.platform)} · usage ${esc(a.usageStatus)} · ${a.model ? esc(a.model) + ' · ' + esc(a.effort || '') : 'default model'}</small></div>
    <button class="danger acc-del" data-id="${esc(a.id)}">মুছুন</button></div>`).join('') || '<div class="empty">নেই</div>';
  $$('.acc-del').forEach((b) => {
    b.onclick = async () => {
      if (!confirm('Account মুছবেন? এর সব Session/Question মুছে যাবে।')) return;
      const r = await api(`/api/accounts/${b.dataset.id}`, { method: 'DELETE' });
      if (!r.ok) alert(r.j.error || 'ব্যর্থ');
      accounts();
    };
  });
}
$('#acc-add').onclick = async () => {
  const r = await api('/api/accounts', { method: 'POST', body: { name: $('#acc-name').value, platform: $('#acc-platform').value } });
  if (!r.ok) return alert(r.j.error || 'ব্যর্থ');
  $('#acc-name').value = '';
  accounts();
};

async function sessions() {
  const s = await loadState();
  fillAccountSelects();
  $('#sess-list').innerHTML = s.sessions.map((x) => {
    const acc = cache.accounts.find((a) => a.id === x.accountId);
    return `<div class="row"><div><b>${statusEmoji[x.status] || ''} ${esc(x.title || x.name)}</b>
      <small>${esc(acc?.name || '')} · ${esc(x.status)}${x.externalKey ? ' · ' + esc(x.externalKey) : ''}${x.waitingReason ? ' · ' + esc(x.waitingReason) : ''}</small></div>
      <div class="mini">
        ${x.externalKey ? `<button class="ghost cmd" data-c="pause" data-a="${esc(x.accountId)}" data-s="${esc(x.externalKey)}">Pause</button>` : ''}
        ${x.externalKey ? `<button class="ghost cmd" data-c="stop" data-a="${esc(x.accountId)}" data-s="${esc(x.externalKey)}">Stop</button>` : ''}
      </div></div>`;
  }).join('') || '<div class="empty">কোনো Session নেই</div>';
  $$('.cmd').forEach((b) => {
    b.onclick = async () => {
      const r = await api(`/api/sessions/${encodeURIComponent(b.dataset.s)}/command`, { method: 'POST', body: { command: b.dataset.c, accountId: b.dataset.a } });
      if (!r.ok) alert(r.j.error || 'ব্যর্থ');
      sessions();
    };
  });
}
$('#sess-add').onclick = async () => {
  const r = await api('/api/sessions', {
    method: 'POST',
    body: { accountId: $('#sess-acc').value, name: $('#sess-name').value, project: $('#sess-project').value, status: $('#sess-status').value },
  });
  if (!r.ok) return alert(r.j.error || 'ব্যর্থ');
  $('#sess-name').value = '';
  sessions();
};

async function agent() {
  const [st, hs] = await Promise.all([api('/api/agent/status'), agentApi('/status')]);
  setAgentPill(st.j);
  $('#agent-status').innerHTML = `
    <h2>Relay-এ সংযুক্ত Desktop Agents</h2>
    ${(st.j.desktopAgents || []).map((d) => `<div class="rowline"><span>${esc(d.name)}</span><b>${d.last_seen ? new Date(d.last_seen).toLocaleString() : 'never'}</b></div>`).join('') || '<p class="fine">কোনো agent সংযুক্ত নয় — <code>node local-agent/pair.js</code> চালান</p>'}
    <h2>Local Agent (127.0.0.1)</h2>
    ${hs.ok ? `
      <div class="rowline"><span>Relay</span><b>${esc(hs.j.relay)}</b></div>
      <div class="rowline"><span>Managed Sessions</span><b>${hs.j.sessions}</b></div>
      <div class="rowline"><span>Offline queue</span><b>${hs.j.queue}</b></div>` : `<p class="error">${esc(hs.j.error)}</p>`}`;
  fillAccountSelects();
}
$('#ag-start').onclick = async () => {
  const btn = $('#ag-start');
  btn.disabled = true;
  const r = await agentApi('/session/start', {
    method: 'POST',
    body: { accountId: $('#ag-acc').value, title: $('#ag-title').value, prompt: $('#ag-prompt').value, cwd: $('#ag-cwd').value || undefined },
  });
  $('#ag-msg').textContent = r.ok ? `✅ Session শুরু: ${r.j.sessionId}` : `❌ ${r.j.error || 'ব্যর্থ'}`;
  btn.disabled = false;
  if (r.ok) { $('#ag-prompt').value = ''; agent(); }
};
$('#ag-stop-all').onclick = async () => {
  if (!confirm('সব RCC-managed Session থামাবেন?')) return;
  const r = await api('/api/agent/emergency-stop', { method: 'POST', body: {} });
  alert(r.j.note || (r.ok ? 'পাঠানো হয়েছে' : 'ব্যর্থ'));
  agent();
};

async function auto() {
  const r = await api('/api/resume');
  const label = { queued: '⏳ queued', verified: '✅ verified', resuming: '🔁 resuming', resumed: '🎉 resumed', skipped_native_resume: '🚫 native resume — skipped', failed: '❌ failed' };
  $('#auto-list').innerHTML = (r.j.attempts || []).map((a) => `
    <div class="row"><div><b>${label[a.status] || esc(a.status)}</b>
      <small>${esc(a.sessionId)}<br>key: ${esc(a.idempotencyKey)}${a.detail?.reason ? ' · ' + esc(a.detail.reason) : ''}</small></div>
    <small>${new Date(a.createdAt).toLocaleString()}</small></div>`).join('') || '<div class="empty">কোনো Resume attempt নেই</div>';
  fillAccountSelects();
}
$('#auto-go').onclick = async () => {
  const r = await api('/api/resume', { method: 'POST', body: { accountId: $('#auto-acc').value, sessionId: $('#auto-sess').value } });
  alert(r.ok ? (r.j.duplicate ? 'এই চেষ্টা আগে থেকেই আছে (duplicate — দ্বিতীয় Continue যাবে না)' : `Queued: ${r.j.attempt?.status}`) : (r.j.error || 'ব্যর্থ'));
  auto();
};

async function questions() {
  const [p, d] = await Promise.all([api('/api/questions?status=pending'), api('/api/questions?status=answered')]);
  $('#q-pending').innerHTML = (p.j.questions || []).map((q) => `
    <div class="panel qcard" data-q="${esc(q.id)}">
      <div class="card-head"><span class="tag warn">প্রশ্ন</span><small>${esc(q.sessionId)}</small></div>
      <p class="qtext">${esc(q.question)}</p>
      ${(q.options || []).map((o) => `<label class="opt"><input type="${q.multiSelect ? 'checkbox' : 'radio'}" name="q-${esc(q.id)}" value="${esc(o.label)}"><span>${esc(o.label)}</span></label>`).join('')}
      <label>অথবা টাইপ করুন <input class="qfree" placeholder="নিজের উত্তর"></label>
      <button class="primary qans">উত্তর পাঠান</button>
    </div>`).join('') || '<div class="empty">কোনো pending প্রশ্ন নেই</div>';
  $$('.qans').forEach((b) => {
    b.onclick = async () => {
      const card = b.closest('.qcard');
      const selected = [...card.querySelectorAll('input:checked')].map((x) => x.value);
      const freeText = card.querySelector('.qfree').value;
      const r = await api(`/api/questions/${card.dataset.q}/answer`, { method: 'POST', body: { selectedOptions: selected, freeText } });
      if (!r.ok) alert(r.j.error || 'ব্যর্থ');
      questions();
    };
  });
  $('#q-done').innerHTML = (d.j.questions || []).slice(0, 30).map((q) => `
    <div class="row"><div><b>${esc(q.question.slice(0, 90))}</b><small>${esc(q.status)} · ${esc((q.answer?.selectedOptions || []).join(', ') || q.answer?.freeText || '')}</small></div></div>`).join('') || '<div class="empty">নেই</div>';
}

async function permissions() {
  const [p, a, dn, rules] = await Promise.all([
    api('/api/permissions?status=pending'), api('/api/permissions?status=allowed'),
    api('/api/permissions?status=denied'), api(`/api/permission-rules?accountId=${$('#rule-acc').value || ''}`),
  ]);
  $('#p-pending').innerHTML = (p.j.permissions || []).map((x) => `
    <div class="panel pcard" data-p="${esc(x.id)}">
      <div class="card-head"><span class="tag ${x.risk === 'high' ? 'bad' : x.risk === 'medium' ? 'warn' : 'ok'}">${esc(x.risk)} risk</span><small>${esc(x.sessionId)}</small></div>
      <p class="qtext"><b>${esc(x.toolName)}</b></p>
      <pre class="code">${esc(JSON.stringify(x.toolInput || {}).slice(0, 500))}</pre>
      <div class="btnrow">
        <button class="ok dec" data-d="allow_once">Allow Once</button>
        <button class="ghost dec" data-d="allow_session">Allow Session</button>
        <button class="danger dec" data-d="deny">Deny</button>
      </div>
    </div>`).join('') || '<div class="empty">কোনো pending অনুমতি নেই</div>';
  $$('.dec').forEach((b) => {
    b.onclick = async () => {
      const r = await api(`/api/permissions/${b.closest('.pcard').dataset.p}/decide`, { method: 'POST', body: { decision: b.dataset.d } });
      if (!r.ok) alert(r.j.error || 'ব্যর্থ');
      permissions();
    };
  });
  const all = [...(a.j.permissions || []), ...(dn.j.permissions || [])];
  $('#p-done').innerHTML = all.slice(0, 30).map((x) =>
    `<div class="row"><div><b>${esc(x.toolName)}</b><small>${esc(x.status)} · ${esc(x.decision || '')} · ${esc(x.risk)}</small></div></div>`).join('') || '<div class="empty">নেই</div>';
  $('#rule-list').innerHTML = (rules.j.rules || []).map((r) =>
    `<div class="row"><div><b>${esc(r.toolPattern)}</b><small>${esc(r.risk)} → ${esc(r.decision)}</small></div>
     <button class="danger rule-del" data-id="${esc(r.id)}">×</button></div>`).join('') || '';
  $$('.rule-del').forEach((b) => {
    b.onclick = async () => { await api(`/api/permission-rules/${b.dataset.id}`, { method: 'DELETE' }); permissions(); };
  });
}
$('#rule-add').onclick = async () => {
  const r = await api('/api/permission-rules', {
    method: 'POST',
    body: { accountId: $('#rule-acc').value, toolPattern: $('#rule-pattern').value, risk: $('#rule-risk').value, decision: $('#rule-dec').value },
  });
  $('#rule-msg').textContent = r.ok ? '✅ Rule যোগ হয়েছে' : (r.j.error || 'ব্যর্থ');
  permissions();
};

async function devices() {
  const r = await api('/api/devices');
  $('#dev-list').innerHTML = (r.j.devices || []).map((d) => `
    <div class="row"><div><b>${esc(d.name)}</b><small>${esc(d.type)} · ${d.revoked ? 'REVOKED' : 'active'} · last seen ${d.last_seen ? new Date(d.last_seen).toLocaleString() : '—'}</small></div>
    ${d.revoked ? '' : `<button class="danger dev-rev" data-id="${esc(d.id)}">Revoke</button>`}</div>`).join('') || '<div class="empty">নেই</div>';
  $$('.dev-rev').forEach((b) => {
    b.onclick = async () => {
      if (!confirm('Device revoke করবেন?')) return;
      await api(`/api/devices/${b.dataset.id}`, { method: 'DELETE' });
      devices();
    };
  });
}
$('#pair-go').onclick = async () => {
  const r = await api('/api/pairing', { method: 'POST', body: { scope: $('#pair-scope').value, label: $('#pair-label').value } });
  const out = $('#pair-out');
  out.hidden = false;
  out.textContent = r.ok ? `${r.j.code}   ·   ${r.j.pairUrl}` : (r.j.error || 'ব্যর্থ');
};

async function notifs() {
  const r = await api('/api/notifications');
  const icon = { question: '❓', permission: '🔐', limited: '⏳', completed: '✅', failed: '❌', info: 'ℹ️' };
  $('#notif-list').innerHTML = (r.j.notifications || []).map((n) => `
    <div class="row"><div><b>${icon[n.type] || ''} ${esc(n.title)}</b><small>${esc(n.body || '')}</small></div>
    <small>${new Date(n.createdAt).toLocaleString()}</small></div>`).join('') || '<div class="empty">নেই</div>';
}

async function model() {
  await loadState();
  const models = ['default', 'claude-opus-4-1', 'claude-opus-4-0', 'claude-sonnet-4-5', 'claude-sonnet-4-0', 'claude-haiku-4-5'];
  const efforts = ['low', 'medium', 'high', 'max'];
  $('#model-list').innerHTML = cache.accounts.map((a) => `
    <div class="panel" data-a="${esc(a.id)}">
      <div class="card-head"><strong>${esc(a.name)}</strong><span class="tag">${esc(a.platform)}</span></div>
      <label>Model <select class="msel">${models.map((m) => `<option ${a.model === m || (!a.model && m === 'default') ? 'selected' : ''}>${m}</option>`).join('')}</select></label>
      <label>Effort <select class="esel">${efforts.map((e) => `<option ${a.effort === e ? 'selected' : ''}>${e}</option>`).join('')}</select></label>
      <label>Session (ঐচ্ছিক — নির্দিষ্ট session-এ এখনই প্রয়োগ) <input class="msess" placeholder="session id খালি রাখলে account default"></label>
      <button class="primary msave">প্রয়োগ</button>
    </div>`).join('') || '<div class="empty">নেই</div>';
  $$('.msave').forEach((b) => {
    b.onclick = async () => {
      const p = b.closest('.panel');
      const body = { model: p.querySelector('.msel').value, effort: p.querySelector('.esel').value };
      const sess = p.querySelector('.msess').value.trim();
      if (sess) body.sessionId = sess;
      const r = await api(`/api/accounts/${p.dataset.a}/model-effort`, { method: 'PUT', body });
      b.textContent = r.ok ? `✅ ${r.j.model} · ${r.j.effort}${r.j.routed ? ' (session-এ পাঠানো)' : ' (account default)'}` : `❌ ${r.j.error}`;
      setTimeout(() => { b.textContent = 'প্রয়োগ'; }, 2500);
    };
  });
}

async function usage() {
  const r = await api('/api/usage');
  $('#usage-cards').innerHTML = (r.j.accounts || []).map((a) => `
    <article class="card">
      <div class="card-head"><strong>${esc(a.name)}</strong><span class="tag ${a.usageStatus === 'limited' ? 'bad' : a.usageStatus === 'available' ? 'ok' : 'warn'}">${esc(a.usageStatus)}</span></div>
      <div class="rowline"><span>Checked</span><b>${a.checkedAt ? new Date(a.checkedAt).toLocaleString() : '—'}</b></div>
      <div class="rowline"><span>Model</span><b>${esc(a.model || 'default')} · ${esc(a.effort || '—')}</b></div>
    </article>`).join('') || '<div class="empty">নেই</div>';
  $('#usage-events').innerHTML = (r.j.events || []).map((e) => `
    <div class="row"><div><b>${esc(e.kind)}</b><small>${esc(e.sessionId || '')} ${new Date(e.createdAt).toLocaleString()}</small></div></div>`).join('') || '<div class="empty">কোনো event নেই</div>';
}

async function integ() {
  const r = await api('/api/integrations');
  const c = r.j.claudeCode || {};
  $('#integ').innerHTML = `
    <div class="row"><div><b>Claude Code (CLI/VS Code/Desktop Code Tab)</b>
      <small>Hook observer: ${c.hooksInstalled ? '✅ installed' : '⚠️ not detected'} · events → ${esc(c.eventsFile || '')}<br>Managed Session: Agent SDK (canUseTool + AskUserQuestion) · ${esc(c.note || '')}</small></div></div>
    <div class="row"><div><b>Claude Website</b><small>${esc(r.j.website?.extension || '')} Pair করলে status ও limit detection। সর্বজনীন Chat API নেই — Monitoring + সীমিত।</small></div></div>
    <div class="row"><div><b>Claude Desktop</b><small>${esc(r.j.desktop?.shell || '')}</small></div></div>
    <div class="row"><div><b>Anthropic Native Remote Control</b><small>সমর্থিত — PC + claude process চালু থাকতে হবে; RCC এর সঙ্গে সামঞ্জস্য রাখে (একই Session id)।</small></div></div>`;
}

async function history() {
  const [h, ana] = await Promise.all([api('/api/history?limit=100'), api('/api/analytics')]);
  const pack = (o) => Object.entries(o || {}).map(([k, v]) => `<div class="row"><div><b>${esc(k)}</b></div><b>${v}</b></div>`).join('');
  $('#ana-cards').innerHTML = `
    <article class="card"><div class="card-head"><strong>Questions</strong></div>${pack(ana.j.questions)}</article>
    <article class="card"><div class="card-head"><strong>Permissions</strong></div>${pack(ana.j.permissions)}</article>
    <article class="card"><div class="card-head"><strong>Resumes</strong></div>${pack(ana.j.resumes)}</article>
    <article class="card"><div class="card-head"><strong>Sessions</strong></div>${pack(ana.j.sessions)}</article>`;
  const rows = (h.j.audit || []).map((a) => ({
    t: a.createdAt, text: `${a.action} · ${a.targetType || ''} ${a.targetId ? String(a.targetId).slice(0, 10) : ''}`, who: a.actorType,
  })).sort((x, y) => new Date(y.t) - new Date(x.t)).slice(0, 60);
  $('#hist-list').innerHTML = rows.map((r) =>
    `<div class="row"><div><b>${esc(r.text)}</b><small>${esc(r.who)}</small></div><small>${r.t ? new Date(r.t).toLocaleString() : ''}</small></div>`).join('') || '<div class="empty">নেই</div>';
}

async function security() {
  const h = await api('/api/history?limit=50');
  $('#sec-audit').innerHTML = (h.j.audit || []).map((a) => `
    <div class="row"><div><b>${esc(a.action)}</b><small>${esc(a.actorType)} ${esc(a.actorId || '')} · ${esc(a.detail?.note ? String(a.detail.note).slice(0, 120) : '')}</small></div>
    <small>${new Date(a.createdAt).toLocaleString()}</small></div>`).join('') || '<div class="empty">নেই</div>';
}

async function updates() {
  const h = await api('/health');
  $('#upd-info').innerHTML = `
    <h2>Current build</h2>
    <div class="rowline"><span>Version</span><b>1.0.0-dev</b></div>
    <div class="rowline"><span>Contract</span><b>${esc(h.j.contract || '1.0.0')}</b></div>
    <div class="rowline"><span>Backend</span><b>${esc(h.j.db || '?')} · push ${h.j.push ? 'vapid ✅' : 'off'}</b></div>
    <p class="fine">Signed auto-update: GitHub Actions <b>release.yml</b> stable ট্যাগে NSIS build + Tauri updater manifest (<code>latest.json</code>) তৈরি করে। Public key অ্যাপে, Private key শুধু GitHub Secrets-এ — Signature verification কখনো বন্ধ হয় না।</p>`;
}

function settings() {
  $('#set-backend').innerHTML = `
    <div class="rowline"><span>Origin</span><b>${esc(location.origin)}</b></div>
    <div class="rowline"><span>Local agent port</span><b>${esc(AGENT_BASE())}</b></div>
    <label>Agent port বদলান <input id="set-port" type="number" value="${esc(localStorage.getItem('rcc_agent_port') || '39217')}"></label>
    <button id="set-port-save" class="ghost">Save</button>`;
  $('#set-port-save').onclick = () => {
    localStorage.setItem('rcc_agent_port', $('#set-port').value);
    settings();
  };
}
$('#set-logout').onclick = async () => { await api('/api/logout', { method: 'POST', body: {} }); showLogin(); };

async function diagnostics() {
  try {
    const h = await fetch('/health').then((r) => r.json());
    $('#diag-health').textContent = JSON.stringify(h, null, 2);
    const st = await api('/api/agent/status');
    $('#diag-relay').textContent = JSON.stringify(st.j, null, 2);
  } catch (e) { $('#diag-health').textContent = String(e); }
  const a = await agentApi('/status');
  $('#diag-agent').textContent = JSON.stringify(a.j, null, 2);
}
$('#diag-refresh').onclick = diagnostics;

// ---------- boot ----------
(async function boot() {
  // Inside the Tauri shell there is no backend on this origin — move to the
  // backend-hosted same-origin dashboard (owner cookie works there).
  const inTauri = Boolean(window.__TAURI__) || location.protocol.startsWith('tauri');
  if (inTauri) {
    const backend = localStorage.getItem('rcc_backend_url') || 'http://127.0.0.1:3000';
    location.replace(`${backend}/desktop/`);
    return;
  }
  try {
    const h = await fetch('/health');
    if (h.ok) { showApp(); return; }
  } catch { /* fall through to login */ }
  showLogin();
})();
