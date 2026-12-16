'use strict';
// ROHAN CLAUDE CONTROL CENTER — web dashboard / installable PWA client.
// Talks only to the same-origin RCC backend (REST + WebSocket relay).

(() => {
  const state = {
    data: null,
    role: null,
    view: 'dashboard',
    ws: null,
    wsTicket: null,
    wsRetry: 0,
    wsTimer: null,
    refreshedAt: null,
    filters: { sessionStatus: 'all', historyKind: 'all', notifUnread: false },
    drafts: {},
    modal: null,
    pushSupported: false,
    pushEnabled: false
    ,pendingPair: null
  };

  const $ = sel => document.querySelector(sel);
  const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const when = iso => {
    if (!iso) return '—';
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return String(iso);
    const diff = (Date.now() - date.getTime()) / 1000;
    if (diff >= 0 && diff < 60) return `${Math.max(0, Math.round(diff))}s ago`;
    if (diff >= 60 && diff < 3600) return `${Math.round(diff / 60)}m ago`;
    if (diff >= 3600 && diff < 86400) return `${Math.round(diff / 3600)}h ago`;
    return date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  };
  const until = iso => {
    if (!iso) return '';
    const date = new Date(iso);
    const diff = (date.getTime() - Date.now()) / 1000;
    if (!Number.isFinite(diff)) return '';
    if (diff <= 0) return 'expired';
    if (diff < 60) return `${Math.round(diff)}s left`;
    if (diff < 3600) return `${Math.round(diff / 60)}m left`;
    return `${date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`;
  };
  const badge = (text, tone = 'muted') => `<span class="badge ${tone}">${esc(text)}</span>`;
  const statusTone = status => ({ running: 'ok', starting: 'info', waiting: 'warn', limited: 'danger', failed: 'danger', completed: 'info', stopped: 'muted', unknown: 'muted' }[status] || 'muted');
  const riskTone = risk => risk === 'high' ? 'danger' : risk === 'medium' ? 'warn' : 'ok';
  const fmtMoney = n => (typeof n === 'number' && Number.isFinite(n)) ? `$${n.toFixed(n < 0.01 && n > 0 ? 4 : 2)}` : '—';
  const shortId = id => (typeof id === 'string' && id.length > 12) ? `${id.slice(0, 8)}…` : (id || '—');

  // ---------- API helper ----------
  async function api(path, options = {}, retried = false) {
    const init = { method: options.method || 'GET', credentials: 'same-origin', headers: { Accept: 'application/json' } };
    if (options.body !== undefined) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(options.body); }
    const res = await fetch('/api/' + path, init);
    if (res.status === 401 && !retried) {
      const renewed = await tryRefresh();
      if (renewed) return api(path, options, true);
    }
    let data = null;
    try { data = await res.json(); } catch { data = null; }
    if (!res.ok) {
      const error = new Error((data && data.error) || `Request failed (${res.status})`);
      error.status = res.status;
      throw error;
    }
    return data ?? {};
  }

  async function tryRefresh() {
    const deviceId = localStorage.getItem('rcc_device_id');
    if (!deviceId) return false;
    try {
      const res = await fetch('/api/device/refresh', {
        method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ deviceId })
      });
      return res.ok;
    } catch { return false; }
  }

  // ---------- Toasts / modal ----------
  function toast(message, tone = 'info', ms = 3600) {
    const container = $('#toasts');
    if (!container) return;
    const node = document.createElement('div');
    node.className = `toast ${tone === 'error' ? 'error' : tone === 'success' ? 'success' : ''}`;
    node.textContent = message;
    container.append(node);
    setTimeout(() => node.remove(), ms);
  }
  function openModal(html) {
    const root = $('#modal-root');
    root.innerHTML = `<div class="modal-backdrop" data-modal-close><div class="modal" role="dialog" aria-modal="true">${html}</div></div>`;
    root.querySelector('[data-modal-close]').addEventListener('click', event => { if (event.target.dataset.modalClose !== undefined) closeModal(); });
  }
  function closeModal() { $('#modal-root').innerHTML = ''; }
  window.addEventListener('keydown', event => { if (event.key === 'Escape') { closeModal(); $('#sidebar').classList.remove('open'); $('#sidebar-scrim').hidden = true; } });

  // ---------- Auth flow ----------
  function showAuth(which, message = '') {
    $('#app').hidden = true;
    $('#auth-view').hidden = false;
    for (const id of ['auth-login', 'auth-pair', 'auth-device-pending']) $('#' + id).hidden = id !== `auth-${which}`;
    const err = $('#auth-error');
    if (message) { err.textContent = message; err.hidden = false; } else { err.hidden = true; }
  }

  async function enterApp() {
    $('#auth-view').hidden = true;
    $('#app').hidden = false;
    const params = new URLSearchParams(location.search);
    const requested = params.get('view');
    if (requested && VIEWS[requested]) state.view = requested;
    if (params.get('pair')) state.pendingPair = params.get('pair');
    await refresh();
    connectRealtime();
  }

  $('#login-form').addEventListener('submit', async event => {
    event.preventDefault();
    const button = $('#login-submit');
    button.disabled = true;
    try {
      await api('login', { method: 'POST', body: { password: $('#login-password').value } });
      $('#login-password').value = '';
      localStorage.removeItem('rcc_device_id');
      await enterApp();
    } catch (error) {
      showAuth('login', error.message);
    } finally { button.disabled = false; }
  });

  $('#pair-form').addEventListener('submit', async event => {
    event.preventDefault();
    const button = $('#pair-submit');
    button.disabled = true;
    try {
      const result = await api('device-pairings/claim', {
        method: 'POST',
        body: { code: $('#pair-code').value.trim(), name: $('#pair-name').value.trim(), kind: $('#pair-kind').value }
      });
      if (result.deviceId) localStorage.setItem('rcc_device_id', result.deviceId);
      history.replaceState({}, '', '/');
      await enterApp();
      toast('Device paired. You can now approve requests from this device.', 'success');
    } catch (error) {
      showAuth('pair', error.message);
    } finally { button.disabled = false; }
  });

  $('#refresh-device-btn').addEventListener('click', async () => {
    const ok = await tryRefresh();
    if (ok) await enterApp();
    else showAuth('login', 'Device session expired. Sign in with the owner password and pair again.');
  });

  $('#logout-btn').addEventListener('click', async () => {
    try { await api('logout', { method: 'POST', body: {} }); } catch { /* ignore */ }
    await fetch('/api/device/logout', { method: 'POST', credentials: 'same-origin' }).catch(() => {});
    localStorage.removeItem('rcc_device_id');
    if (state.ws) { try { state.ws.close(); } catch { /* ignore */ } state.ws = null; }
    location.href = '/';
  });

  // ---------- Bootstrap ----------
  async function boot() {
    const params = new URLSearchParams(location.search);
    const scanned = params.get('pair');
    if (scanned) $('#pair-code').value = scanned;
    const deviceId = localStorage.getItem('rcc_device_id');
    const hasDeviceSession = Boolean(document.cookie && /rcc_device_access=/.test(document.cookie));
    void hasDeviceSession;
    try {
      const me = await fetch('/api/state', { credentials: 'same-origin' });
      if (me.ok) { await enterApp(); return; }
    } catch { /* offline */ }
    // Not signed in as owner/device: if arrival was a QR link, show pairing;
    // otherwise show login.
    if (deviceId && await tryRefresh()) { try { const me2 = await fetch('/api/state', { credentials: 'same-origin' }); if (me2.ok) { await enterApp(); return; } } catch { /* ignore */ } }
    if (scanned) {
      $('#pair-name').value = params.get('kind') === 'agent' ? 'Desktop agent' : 'My phone';
      showAuth('pair');
    } else {
      showAuth('login');
    }
    registerServiceWorker();
  }

  async function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    try {
      const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
      state.swReg = reg;
      state.pushSupported = 'PushManager' in window && 'Notification' in window;
      if (state.pushSupported && Notification.permission === 'granted' && localStorage.getItem('rcc_push_on') === '1') {
        await ensurePushSubscription(reg, true);
      }
    } catch (error) { console.warn('SW registration failed', error); }
  }

  // ---------- Realtime ----------
  async function connectRealtime() {
    if (state.ws && (state.ws.readyState === 0 || state.ws.readyState === 1)) return;
    if (state.wsTimer) { clearTimeout(state.wsTimer); state.wsTimer = null; }
    let ticket;
    try { ticket = await api('ws-ticket', { method: 'POST', body: {} }); }
    catch (error) { setConn(false, 'Offline'); scheduleReconnect(); return; }
    state.wsTicket = ticket.role;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}/ws?ticket=${encodeURIComponent(ticket.ticket)}`);
    state.ws = ws;
    setConn(false, 'Connecting…');
    ws.onopen = () => { state.wsRetry = 0; setConn(true, 'Live'); };
    ws.onclose = () => { if (state.ws === ws) { state.ws = null; setConn(false, 'Reconnecting…'); scheduleReconnect(); } };
    ws.onerror = () => { /* onclose handles */ };
    ws.onmessage = event => {
      let frame;
      try { frame = JSON.parse(event.data); } catch { return; }
      handleFrame(frame);
    };
  }

  function scheduleReconnect() {
    if (state.wsTimer) return;
    state.wsRetry = Math.min(state.wsRetry + 1, 6);
    const delay = Math.min(15000, 800 * Math.pow(1.6, state.wsRetry));
    state.wsTimer = setTimeout(() => { state.wsTimer = null; if (!$('#app').hidden) connectRealtime(); }, delay);
  }

  function setConn(online, label) {
    const dot = $('#conn-dot'); if (!dot) return;
    dot.classList.toggle('on', online);
    $('#conn-label').textContent = online ? (label || 'Live') : (label || 'Offline');
  }

  function handleFrame(frame) {
    if (!frame || typeof frame !== 'object') return;
    if (frame.type === 'ping' || frame.type === 'pong') return;
    if (frame.type === 'agent.online') {
      if (state.data) { const agent = state.data.agents.find(a => a.deviceId === frame.deviceId); if (agent) agent.online = Boolean(frame.online); }
      render(); return;
    }
    if (frame.type === 'question.pending' || frame.type === 'question.resolved') {
      if (frame.question) {
        mergeInto('questions', frame.question);
        if (frame.type === 'question.pending') {
          toast(frame.question.kind === 'elicitation' ? 'Claude needs input (MCP elicitation)' : 'Claude asked a question', 'info');
        }
      }
      render(); return;
    }
    if (frame.type === 'permission.pending' || frame.type === 'permission.resolved') {
      if (frame.permission) {
        mergeInto('permissions', frame.permission);
        if (frame.type === 'permission.pending') toast(`Permission requested: ${frame.permission.toolName}`, frame.permission.risk === 'high' ? 'error' : 'info');
      }
      render(); return;
    }
    if (frame.type === 'settings.updated' && frame.autoContinue) {
      if (state.data) state.data.autoContinue = frame.autoContinue;
      render(); return;
    }
    if (frame.type === 'notification' && frame.notification) {
      if (state.data) { state.data.notifications = [frame.notification, ...state.data.notifications.filter(n => n.id !== frame.notification.id)].slice(0, 50); }
      render(); return;
    }
    if (frame.type === 'agent.disconnected' || frame.type === 'device.revoked') { softRefresh(); return; }
    // Any other mutation: pull a fresh snapshot soon (debounced).
    softRefresh();
  }

  function mergeInto(listName, item) {
    if (!state.data || !item || !item.id) return;
    const list = state.data[listName];
    const index = list.findIndex(existing => existing.id === item.id);
    if (index >= 0) list[index] = item; else list.unshift(item);
  }

  let softTimer = null;
  function softRefresh() {
    if (softTimer) return;
    softTimer = setTimeout(() => { softTimer = null; refresh(true).catch(() => {}); }, 400);
  }

  async function refresh(silent = false) {
    const data = await api('state');
    state.data = data;
    state.role = data.role || 'owner';
    state.refreshedAt = new Date().toISOString();
    if ($('#app').hidden) return enterApp();
    render();
    if (!silent) toast('Updated', 'info', 1200);
  }

  // ---------- Navigation ----------
  const NAV = {
    dashboard: ['Overview', 'Dashboard', 'Everything happening across your Claude accounts.'],
    agents: ['Overview', 'Agents', 'Desktop agents connected to this control plane.'],
    accounts: ['Overview', 'Accounts', 'Separate Claude accounts (A/B) — sign in only in the original Claude app.'],
    sessions: ['Overview', 'Sessions', 'Managed and hook-observed Claude Code sessions.'],
    usage: ['Overview', 'Usage Monitor', 'Detected rate limits, reset windows and recent resume jobs.'],
    questions: ['Decisions', 'Questions', 'Pending questions and MCP elicitations waiting for your answer.'],
    permissions: ['Decisions', 'Permissions', 'Pending tool permission requests and standing rules.'],
    'auto-continue': ['Decisions', 'Auto Continue', 'Safe, verified resume after a usage limit resets.'],
    notifications: ['Decisions', 'Notifications', 'Everything the control plane wants to tell you.'],
    'model-effort': ['Control', 'Model & Effort', 'Change model, effort level and permission mode for a running session.'],
    devices: ['Control', 'Devices & Pairing', 'Pair phones/browsers/agents with one-time codes and QR links.'],
    integrations: ['Control', 'Integrations', 'Claude Code hooks, Chrome extension and the hook secret.'],
    history: ['Control', 'History', 'Activity log of events, decisions, usage and resume jobs.'],
    security: ['Control', 'Security', 'Sessions, token rotation, revocation and push notifications.'],
    settings: ['Control', 'Settings', 'Preferences, emergency controls and about.']
  };

  document.querySelectorAll('.nav').forEach(button => {
    button.addEventListener('click', () => { state.view = button.dataset.nav; closeSidebar(); render(); });
  });
  function closeSidebar() { $('#sidebar').classList.remove('open'); $('#sidebar-scrim').hidden = true; }
  $('#hamburger').addEventListener('click', () => { $('#sidebar').classList.add('open'); $('#sidebar-scrim').hidden = false; });
  $('#sidebar-scrim').addEventListener('click', closeSidebar);
  $('#refresh-btn').addEventListener('click', () => refresh(false).catch(error => toast(error.message, 'error')));

  // ---------- Render dispatcher ----------
  function render() {
    const data = state.data;
    if (!data) return;
    document.querySelectorAll('.nav').forEach(button => button.classList.toggle('active', button.dataset.nav === state.view));
    const meta = NAV[state.view] || NAV.dashboard;
    $('#page-eyebrow').textContent = meta[0].toUpperCase();
    $('#page-title').textContent = meta[1];
    $('#page-subtitle').textContent = meta[2];
    const owner = state.role === 'owner';
    const roleBadge = $('#role-badge');
    roleBadge.textContent = owner ? 'owner' : state.role || 'device';
    roleBadge.className = `badge ${owner ? 'info' : 'violet'}`;
    $('#role-label').textContent = `Role: ${state.role || '—'}`;
    $('#version-label').textContent = `v${data.version || '1.0.0'}`;

    const pendingQuestions = data.questions.filter(q => q.status === 'pending');
    const pendingPermissions = data.permissions.filter(p => p.status === 'pending');
    const qCount = $('#nav-questions-count'); qCount.hidden = !pendingQuestions.length; qCount.textContent = pendingQuestions.length; qCount.className = `count ${pendingQuestions.length ? 'alert' : ''}`;
    const pCount = $('#nav-permissions-count'); pCount.hidden = !pendingPermissions.length; pCount.textContent = pendingPermissions.length; pCount.className = `count ${pendingPermissions.length ? 'alert' : ''}`;

    const views = {
      dashboard: viewDashboard, agents: viewAgents, accounts: viewAccounts, sessions: viewSessions, usage: viewUsage,
      questions: viewQuestions, permissions: viewPermissions, 'auto-continue': viewAutoContinue, notifications: viewNotifications,
      'model-effort': viewModelEffort, devices: viewDevices, integrations: viewIntegrations, history: viewHistory,
      security: viewSecurity, settings: viewSettings
    };
    let html = '';
    try { html = (views[state.view] || viewDashboard)(data); }
    catch (error) { html = `<div class="notice danger">Render error: ${esc(error.message)}</div>`; }
    const page = $('#page');
    page.innerHTML = html;
    updateTitle(pendingQuestions.length + pendingPermissions.length);
  }

  function updateTitle(pending) {
    document.title = pending ? `(${pending}) Rohan Claude Control Center` : 'Rohan Claude Control Center';
  }

  // ---------- Shared fragments ----------
  const accountName = (data, id) => data.accounts.find(a => a.id === id)?.name || 'No account';
  const deviceName = (data, id) => data.devices.find(d => d.id === id)?.name || 'Unknown device';
  const empty = text => `<div class="empty">${esc(text)}</div>`;

  // ---------- Dashboard ----------
  function viewDashboard(data) {
    const pendingQ = data.questions.filter(q => q.status === 'pending');
    const pendingP = data.permissions.filter(p => p.status === 'pending');
    const onlineAgents = data.agents.filter(a => a.online);
    const running = data.sessions.filter(s => s.status === 'running' || s.status === 'starting');
    const limited = data.sessions.filter(s => s.status === 'limited');
    const unread = data.notifications.filter(n => !n.readAt);
    const cost = data.sessions.reduce((sum, s) => sum + (Number(s.costUsd) || 0), 0);

    let html = '';
    if (!onlineAgents.length) {
      html += `<div class="notice warn"><div><strong>No desktop agent is online.</strong> Remote control and answering requests needs the RCC local agent running on your PC. Pair a desktop agent in <button class="link" data-action="go" data-view="devices">Devices &amp; Pairing</button>.</div></div>`;
    }
    html += `<div class="grid cols-4">
      <div class="card stat ${pendingQ.length ? 'alert' : ''}"><span class="label">Pending questions</span><span class="value">${pendingQ.length}</span><span class="sub">${pendingQ.length ? 'Waiting for your answer' : 'Nothing to answer'}</span></div>
      <div class="card stat ${pendingP.length ? 'alert' : ''}"><span class="label">Permission requests</span><span class="value">${pendingP.length}</span><span class="sub">${pendingP.length ? 'Waiting for allow/deny' : 'Nothing to approve'}</span></div>
      <div class="card stat ${onlineAgents.length ? 'ok' : ''}"><span class="label">Agents online</span><span class="value">${onlineAgents.length}<span class="sub" style="font-size:14px"> / ${data.agents.length}</span></span><span class="sub">${running.length} running · ${limited.length} limited</span></div>
      <div class="card stat"><span class="label">Session spend tracked</span><span class="value">${fmtMoney(cost)}</span><span class="sub">${data.sessions.length} sessions · ${unread.length} unread notices</span></div>
    </div>`;

    if (pendingQ.length) html += `<div class="section-title"><h2>Questions waiting</h2><button class="ghost small" data-action="go" data-view="questions">Open all</button></div><div class="list">${pendingQ.slice(0, 3).map(q => questionCard(q, data, true)).join('')}</div>`;
    if (pendingP.length) html += `<div class="section-title"><h2>Permissions waiting</h2><button class="ghost small" data-action="go" data-view="permissions">Open all</button></div><div class="list">${pendingP.slice(0, 3).map(p => permissionCard(p, data, true)).join('')}</div>`;

    html += `<div class="section-title"><h2>Auto-continue</h2><button class="ghost small" data-action="go" data-view="auto-continue">Settings</button></div>
      <div class="card"><div class="row between"><div><strong>${data.autoContinue?.enabled ? 'Enabled' : 'Disabled'}</strong><p class="small" style="margin-top:3px">Prompt: “${esc(data.autoContinue?.prompt || 'Continue')}” · lead ${data.autoContinue?.leadSeconds ?? 15}s · max ${data.autoContinue?.maxAttempts ?? 3} attempts</p></div>
      ${badge(data.autoContinue?.enabled ? 'Auto-resume ON' : 'Auto-resume OFF', data.autoContinue?.enabled ? 'ok' : 'muted')}</div></div>`;

    html += `<div class="section-title"><h2>Active sessions</h2><button class="ghost small" data-action="go" data-view="sessions">All sessions</button></div>`;
    const active = data.sessions.slice(0, 5);
    html += active.length ? `<div class="list">${active.map(s => sessionRow(s, data)).join('')}</div>` : empty('No sessions yet. Start a managed session from the local desktop app or use the Claude Code bridge hooks.');

    html += `<div class="section-title"><h2>Recent notifications</h2><button class="ghost small" data-action="go" data-view="notifications">All</button></div>`;
    html += data.notifications.length ? `<div class="list">${data.notifications.slice(0, 6).map(n => notificationRow(n)).join('')}</div>` : empty('No notifications yet.');
    return html;
  }

  function sessionRow(s, data) {
    const actions = [];
    const isManaged = s.managed;
    if (isManaged) {
      actions.push(`<button class="small ghost" data-action="session-interrupt" data-id="${esc(s.id)}">Interrupt</button>`);
      actions.push(`<button class="small ghost" data-action="go" data-view="model-effort">Model</button>`);
      actions.push(`<button class="small ghost" data-action="session-history" data-id="${esc(s.id)}">History</button>`);
    }
    if (s.status === 'completed' || s.status === 'failed' || s.status === 'limited') {
      actions.push(`<button class="small ghost" data-action="session-resume" data-claude="${esc(s.claudeSessionId)}" data-device="${esc(s.deviceId)}" data-account="${esc(s.accountId || '')}">Resume</button>`);
    }
    return `<div class="item">
      <div class="item-head">
        <span class="item-title">${esc(s.title || s.project || 'Claude Code session')}</span>
        ${badge(s.status, statusTone(s.status))}
        ${isManaged ? badge('managed', 'violet') : badge(s.source || 'hook', 'muted')}
      </div>
      <div class="item-meta">${esc(s.project || 'No project')} · ${esc(accountName(data, s.accountId))} · ${esc(s.model || 'default model')}${s.effort ? ` · effort ${esc(s.effort)}` : ''} · ${esc(deviceName(data, s.deviceId))} · updated ${esc(when(s.updatedAt || s.lastEventAt))}</div>
      ${s.lastError ? `<div class="item-meta risk-high">${esc(String(s.lastError).slice(0, 240))}</div>` : ''}
      <div class="item-meta mono">${esc(s.claudeSessionId)}</div>
      ${actions.length ? `<div class="item-actions">${actions.join('')}</div>` : ''}
    </div>`;
  }

  // ---------- Agents ----------
  function viewAgents(data) {
    if (!data.agents.length) return `<div class="card"><h2>No agents registered</h2><p>Pair a desktop agent using a desktop pairing code. On your PC run the RCC local agent with that code; it connects here over WebSocket and can start, control and resume Claude Code sessions.</p><button data-action="go" data-view="devices">Open pairing</button></div>`;
    return `<div class="list">${data.agents.map(a => {
      const device = data.devices.find(d => d.id === a.deviceId);
      const stats = a.stats || {};
      return `<div class="item ${a.online ? '' : 'resolved'}">
        <div class="item-head"><span class="item-title">${esc(device?.name || 'Desktop agent')}</span>${badge(a.online ? 'online' : 'offline', a.online ? 'ok' : 'muted')}${a.online ? '<span class="badge ok"><span class="pulse"></span>connected</span>' : ''}</div>
        <div class="item-meta">v${esc(a.version || '?')} · ${esc(a.platform || 'unknown platform')} · last seen ${esc(when(a.lastSeenAt))} · connected ${esc(when(a.connectedAt))}</div>
        <div class="item-meta">Sessions: ${esc(stats.sessions ?? '—')} · Events: ${esc(stats.events ?? '—')} · Questions: ${esc(stats.questions ?? '—')} · Permissions: ${esc(stats.permissions ?? '—')}</div>
        <div class="item-meta mono">${esc(a.deviceId)}</div>
        <div class="item-actions">
          <button class="small ghost" data-action="agent-command" data-device="${esc(a.deviceId)}" data-command="diagnostics">Diagnostics</button>
        </div>
      </div>`;
    }).join('')}</div>`;
  }

  // ---------- Accounts ----------
  function viewAccounts(data) {
    const owner = state.role === 'owner';
    let html = `<div class="notice info"><div><strong>Account isolation.</strong> RCC keeps accounts (A/B) separate for sessions, rules and secrets. Sign in to Claude only inside the official Claude app — never enter passwords, cookies or OAuth tokens here.</div></div>`;
    if (owner) html += `<div class="card"><h2>Add Claude account</h2><form id="account-form" class="inline-form" onsubmit="return false">
      <input name="name" placeholder="Account name (e.g. Claude A — personal)" maxlength="100" required>
      <select name="platform"><option value="code">Claude Code</option><option value="website">Claude Website</option><option value="desktop">Claude Desktop</option></select>
      <button type="submit">Add account</button></form></div>`;
    html += data.accounts.length ? `<div class="list">${data.accounts.map(a => `<div class="item">
        <div class="item-head"><span class="item-title">${esc(a.name)}</span>${badge(a.platform, 'info')}</div>
        <div class="item-meta mono">${esc(a.id)}</div>
        <div class="item-meta">${data.sessions.filter(s => s.accountId === a.id).length} session(s) · created ${esc(when(a.created_at || a.createdAt))}</div>
        ${owner ? `<div class="item-actions">
          <button class="small ghost" data-action="account-secret" data-id="${esc(a.id)}" data-kind="hook">Generate hook secret</button>
          <button class="small ghost" data-action="account-secret" data-id="${esc(a.id)}" data-kind="extension">Generate extension secret</button>
          ${a.platform === 'website' ? `<button class="small ghost" data-action="go" data-view="integrations">Website adapter</button>` : ''}
          <button class="small danger ghost" data-action="account-delete" data-id="${esc(a.id)}">Delete</button>
        </div>` : ''}
      </div>`).join('')}</div>` : empty('No accounts yet. Add one to route sessions, rules and hook secrets.');
    return html;
  }

  // ---------- Sessions ----------
  function viewSessions(data) {
    const filter = state.filters.sessionStatus;
    const statuses = ['all', 'running', 'starting', 'waiting', 'limited', 'completed', 'failed', 'stopped', 'unknown'];
    const list = data.sessions.filter(s => filter === 'all' || s.status === filter);
    let html = `<div class="card">
      <div class="row between"><div><h2>Start a managed session</h2><p class="small">Only desktop agents with the Claude Agent SDK can run managed sessions. External Claude Code sessions (via hooks) can be observed and answered but not injected.</p></div></div>
      ${state.role === 'owner' ? startSessionForm(data) : `<p class="small">Starting new sessions requires owner sign-in.</p>`}
    </div>`;
    html += `<div class="tabs">${statuses.map(s => `<button class="tab ${s === filter ? 'active' : ''}" data-action="filter-sessions" data-status="${s}">${s} (${s === 'all' ? data.sessions.length : data.sessions.filter(x => x.status === s).length})</button>`).join('')}</div>`;
    html += list.length ? `<div class="list">${list.map(s => sessionRow(s, data)).join('')}</div>` : empty('No sessions match this filter.');
    return html;
  }

  function startSessionForm(data) {
    const agents = data.agents.filter(a => a.online);
    if (!agents.length) return `<p class="small">No agent online — pair and start the desktop agent first.</p>`;
    const models = [];
    return `<form id="session-form" class="form-grid" style="margin-top:12px">
      <label class="field">Account<select name="accountId">${data.accounts.map(a => `<option value="${esc(a.id)}">${esc(a.name)}</option>`).join('')}<option value="">No account</option></select></label>
      <label class="field">Desktop agent<select name="deviceId">${agents.map(a => `<option value="${esc(a.deviceId)}">${esc(deviceName(data, a.deviceId))}</option>`).join('')}</select></label>
      <label class="field full">Prompt<textarea name="prompt" required placeholder="What should Claude do? (first message)"></textarea></label>
      <label class="field">Title (optional)<input name="title" maxlength="150" placeholder="Short label"></label>
      <label class="field">Working directory (optional)<input name="cwd" placeholder="e.g. C:\\Projects\\app or /home/me/app"></label>
      <label class="field">Model (optional)<input name="model" placeholder="e.g. claude-sonnet-4-5 or claude-opus-4-6"></label>
      <label class="field">Effort<select name="effort"><option value="">default</option><option>low</option><option>medium</option><option>high</option><option>xhigh</option><option>max</option></select></label>
      <label class="field">Permission mode<select name="permissionMode"><option value="">default</option><option value="default">default</option><option value="acceptEdits">acceptEdits</option><option value="plan">plan</option></select></label>
      <div class="full"><button type="submit">Start session</button> <span class="small">Bypass-permissions mode is intentionally not offered.</span></div>
    </form>`;
  }

  // ---------- Usage ----------
  function viewUsage(data) {
    let html = `<div class="notice info"><div><strong>Usage-limit detection.</strong> Limit events come from the Claude Agent SDK rate-limit stream, hook events and the optional website adapter. RCC never bypasses a limit — it only resumes after the reset time is verified.</div></div>`;
    html += `<div class="section-title"><h2>Recent limit events</h2></div>`;
    html += data.usage.length ? `<div class="list">${data.usage.map(u => `<div class="item pending">
        <div class="item-head"><span class="item-title">${esc(u.kind || 'usage')}</span>${badge(u.rateLimitType || 'limit', 'warn')}${u.utilization !== null && u.utilization !== undefined ? badge(`${Math.round(Number(u.utilization) * (Number(u.utilization) <= 1 ? 100 : 1))}% used`, 'info') : ''}</div>
        <div class="item-meta">Session ${esc(u.claudeSessionId || '—')} · ${esc(accountName(data, u.accountId))} · detected ${esc(when(u.createdAt))}${u.resetsAt ? ` · resets ${esc(until(u.resetsAt))} (${esc(new Date(u.resetsAt).toLocaleString())})` : ''}</div>
      </div>`).join('')}</div>` : empty('No usage-limit events recorded yet.');
    html += `<div class="section-title"><h2>Resume jobs</h2></div>`;
    html += data.resumeJobs.length ? `<div class="list">${data.resumeJobs.map(j => `<div class="item">
        <div class="item-head"><span class="item-title">Job ${esc(shortId(j.id))}</span>${badge(j.state, j.state === 'verified' || j.state === 'sent' ? 'ok' : j.state === 'failed' ? 'danger' : j.state === 'scheduled' ? 'warn' : 'muted')}${badge(`attempts ${j.attempts}`, 'muted')}</div>
        <div class="item-meta">Session ${esc(j.claudeSessionId)} · ${esc(accountName(data, j.accountId))} · scheduled ${esc(when(j.scheduledFor))} · updated ${esc(when(j.updatedAt))}</div>
        ${j.note ? `<div class="item-meta">${esc(j.note)}</div>` : ''}
      </div>`).join('')}</div>` : empty('No auto-continue jobs yet.');
    return html;
  }

  // ---------- Questions ----------
  function questionCard(q, data, compact = false) {
    const pending = q.status === 'pending';
    const draft = state.drafts[q.id] || {};
    let body = '';
    if (q.kind === 'elicitation') {
      const e = q.elicitation || {};
      body += `<div class="item-meta">MCP server: <strong>${esc(e.mcpServerName || 'unknown')}</strong> · ${esc(e.mode || 'form')}</div>`;
      body += `<div class="q-question">${esc(e.message || 'The MCP server requests information.')}</div>`;
      if (e.mode === 'url' && e.url) body += `<div class="item-meta">Approve this URL: <span class="mono">${esc(e.url)}</span></div>`;
      if (e.mode !== 'url' && Array.isArray(e.fields) && e.fields.length) {
        body += `<div class="q-form">${e.fields.map(f => {
          const value = draft.fields?.[f.name];
          const inputId = `f-${q.id}-${f.name}`;
          if (f.type === 'boolean') return `<label class="field">${esc(f.label || f.name)}<select data-q-field="${esc(f.name)}" data-q-id="${esc(q.id)}" id="${esc(inputId)}"><option value="">— choose —</option><option value="true" ${value === 'true' ? 'selected' : ''}>true</option><option value="false" ${value === 'false' ? 'selected' : ''}>false</option></select></label>`;
          if (f.type === 'enum') return `<label class="field">${esc(f.label || f.name)}<select data-q-field="${esc(f.name)}" data-q-id="${esc(q.id)}" id="${esc(inputId)}"><option value="">— choose —</option>${(f.enumValues || []).map(v => `<option ${value === v ? 'selected' : ''}>${esc(v)}</option>`).join('')}</select></label>`;
          if (f.type === 'number') return `<label class="field">${esc(f.label || f.name)}<input type="number" data-q-field="${esc(f.name)}" data-q-id="${esc(q.id)}" value="${esc(value ?? '')}" placeholder="${esc(f.description || '')}"></label>`;
          return `<label class="field">${esc(f.label || f.name)}<input type="text" data-q-field="${esc(f.name)}" data-q-id="${esc(q.id)}" value="${esc(value ?? '')}" placeholder="${esc(f.description || '')}"></label>`;
        }).join('')}</div>`;
      }
    } else {
      body += `<div class="q-form">${(q.questions || []).map((question, index) => {
        const key = question.question;
        const selected = draft.answers?.[key];
        const options = (question.options || []).map(option => {
          const checked = Array.isArray(selected) ? selected.includes(option.label) : selected === option.label;
          return `<label class="q-option"><input type="${question.multiSelect ? 'checkbox' : 'radio'}" name="q-${esc(q.id)}-${index}" data-q-option data-q-id="${esc(q.id)}" data-q-question="${esc(key)}" data-multi="${question.multiSelect ? '1' : '0'}" value="${esc(option.label)}" ${checked ? 'checked' : ''}><span><strong>${esc(option.label)}</strong>${option.description ? `<small>${esc(option.description)}</small>` : ''}</span></label>`;
        }).join('');
        return `<div><div class="eyebrow">${esc(question.header || `Question ${index + 1}`)}${question.multiSelect ? ' · select all that apply' : ''}</div><div class="q-question">${esc(key)}</div><div class="q-options">${options}</div></div>`;
      }).join('')}</div>`;
      body += `<label class="field">Custom answer / extra context (optional)<textarea data-q-response data-q-id="${esc(q.id)}" placeholder="Type a free-form answer. Leave empty to use the selected option(s).">${esc(draft.response || '')}</textarea></label>`;
    }

    const actions = pending ? `<div class="item-actions">
        ${q.kind === 'elicitation'
          ? `<button class="small ok" data-action="question-answer" data-id="${esc(q.id)}" data-decision="accept">Accept</button>
             <button class="small ghost" data-action="question-answer" data-id="${esc(q.id)}" data-decision="decline">Decline</button>
             <button class="small ghost" data-action="question-answer" data-id="${esc(q.id)}" data-decision="cancel">Cancel</button>`
          : `<button class="small ok" data-action="question-answer" data-id="${esc(q.id)}" data-decision="submit">Send answer</button>
             <button class="small danger ghost" data-action="question-answer" data-id="${esc(q.id)}" data-decision="deny">Decline</button>`}
        ${compact ? '' : `<button class="small ghost" data-action="question-ignore" data-id="${esc(q.id)}">Dismiss</button>`}
      </div>` : `<div class="item-meta">${q.status === 'answered' ? `Answered ${esc(when(q.answeredAt))}${q.response ? ` · “${esc(q.response)}”` : ''}${Object.keys(q.answers || {}).length ? ` · ${esc(JSON.stringify(q.answers).slice(0, 200))}` : ''}` : `Status: ${esc(q.status)}${q.expiresAt && pending ? ` · ${esc(until(q.expiresAt))}` : ''}`}</div>`;

    if (!pending && state.drafts[q.id]?.hidden) return '';
    return `<div class="item q-card ${pending ? 'pending' : 'resolved'}" data-qcard="${esc(q.id)}">
      <div class="item-head">
        <span class="item-title">${q.kind === 'elicitation' ? 'MCP elicitation' : 'Claude question'}</span>
        ${badge(q.status, pending ? 'warn' : q.status === 'answered' ? 'ok' : 'muted')}
        ${pending && q.expiresAt ? badge(until(q.expiresAt), 'muted') : ''}
        <span class="spacer"></span>
        <span class="item-meta">${esc(when(q.requestedAt))}</span>
      </div>
      <div class="item-meta">Session ${esc(q.claudeSessionId || '—')} · ${esc(deviceName(data, q.deviceId))} · ${esc(accountName(data, q.accountId))}</div>
      ${body}
      ${actions}
    </div>`;
  }

  function viewQuestions(data) {
    const pending = data.questions.filter(q => q.status === 'pending');
    const recent = data.questions.filter(q => q.status !== 'pending');
    let html = `<div class="notice info"><div>Answer here and RCC delivers the decision to Claude through the desktop agent (managed sessions) or the Claude Code hook bridge (terminal sessions). The desktop agent must be online.</div></div>`;
    html += `<div class="section-title"><h2>Pending (${pending.length})</h2></div>`;
    html += pending.length ? `<div class="list">${pending.map(q => questionCard(q, data)).join('')}</div>` : empty('No pending questions or elicitations.');
    if (recent.length) {
      html += `<div class="section-title"><h2>Recent</h2></div><div class="list">${recent.slice(0, 30).map(q => questionCard(q, data)).join('')}</div>`;
    }
    return html;
  }

  // ---------- Permissions ----------
  function permissionCard(p, data, compact = false) {
    const pending = p.status === 'pending';
    const high = p.risk === 'high';
    const suggestions = Array.isArray(p.suggestions) ? p.suggestions : [];
    const draft = state.drafts[p.id] || {};
    const allowButtons = pending ? `
      <div class="item-actions">
        <button class="small ok" data-action="permission-decide" data-id="${esc(p.id)}" data-behavior="allow" data-scope="once">Allow once</button>
        <button class="small ghost" data-action="permission-decide" data-id="${esc(p.id)}" data-behavior="allow" data-scope="session">Allow for session</button>
        ${suggestions.length ? `<button class="small ghost" data-action="permission-decide" data-id="${esc(p.id)}" data-behavior="allow" data-scope="always">Always allow this tool pattern</button>` : ''}
        <button class="small danger ghost" data-action="permission-decide" data-id="${esc(p.id)}" data-behavior="deny" data-scope="once">Deny</button>
        <button class="small danger" data-action="permission-decide" data-id="${esc(p.id)}" data-behavior="deny" data-scope="never">Never allow this tool</button>
      </div>
      ${high ? `<div class="notice danger" style="margin:8px 0 0"><div><strong>High-risk tool.</strong> Review the exact input below before allowing. There is no universal Allow All.</div></div>` : ''}
      <details><summary>Override message / deny reason (optional)</summary>
        <label class="field">Message sent to Claude on deny<input data-p-msg data-id="${esc(p.id)}" value="${esc(draft.message || '')}" maxlength="500" placeholder="e.g. Use npm ci instead of npm install"></label>
      </details>` : `<div class="item-meta">${p.status === 'pending' ? '' : `Decided ${esc(when(p.decidedAt))} · ${esc(p.status)}${p.reason ? ` · ${esc(p.reason)}` : ''}`}</div>`;

    return `<div class="item ${pending ? 'pending' : 'resolved'} ${high && pending ? 'attention' : ''}">
      <div class="item-head">
        <span class="item-title">${esc(p.toolName)}</span>
        ${badge(`${p.risk || 'unknown'} risk`, riskTone(p.risk))}
        ${badge(p.status, pending ? 'warn' : p.status === 'allowed' || p.status === 'auto_allowed' ? 'ok' : p.status === 'denied' || p.status === 'auto_denied' ? 'danger' : 'muted')}
        ${pending && p.expiresAt ? badge(until(p.expiresAt), 'muted') : ''}
        <span class="spacer"></span>
        <span class="item-meta">${esc(when(p.requestedAt))}</span>
      </div>
      <div class="item-meta">Session ${esc(p.claudeSessionId || '—')} · ${esc(deviceName(data, p.deviceId))} · ${esc(accountName(data, p.accountId))}</div>
      ${p.summary ? `<div class="summary-box">${esc(p.summary)}</div>` : ''}
      ${suggestions.length && pending ? `<details><summary>${suggestions.length} permission suggestion(s) from Claude — used by “Always allow”</summary><pre class="code">${esc(JSON.stringify(suggestions, null, 2))}</pre></details>` : ''}
      ${compact && pending ? `<div class="item-actions"><button class="small ok" data-action="permission-decide" data-id="${esc(p.id)}" data-behavior="allow" data-scope="once">Allow once</button><button class="small danger ghost" data-action="permission-decide" data-id="${esc(p.id)}" data-behavior="deny" data-scope="once">Deny</button><button class="small ghost" data-action="go" data-view="permissions">Review</button></div>` : allowButtons}
    </div>`;
  }

  function viewPermissions(data) {
    const pending = data.permissions.filter(p => p.status === 'pending');
    const recent = data.permissions.filter(p => p.status !== 'pending');
    const owner = state.role === 'owner';
    let html = `<div class="notice warn"><div><strong>No universal Allow All.</strong> Every request is decided individually. “Allow for session” adds a session-scoped permission for the current Claude session; “Always allow” returns Claude's own suggestion to its local settings; “Never allow” blocks that whole tool account-wide.</div></div>`;
    html += `<div class="section-title"><h2>Pending (${pending.length})</h2></div>`;
    html += pending.length ? `<div class="list">${pending.map(p => permissionCard(p, data)).join('')}</div>` : empty('No pending permission requests.');
    if (recent.length) html += `<div class="section-title"><h2>Recent decisions</h2></div><div class="list">${recent.slice(0, 30).map(p => permissionCard(p, data)).join('')}</div>`;

    html += `<div class="section-title"><h2>Standing rules</h2></div>`;
    html += `<div class="card"><p class="small">Standing rules automatically answer matching permission requests. Rules are per-account or global, cannot use a wildcard tool pattern, and never apply to AskUserQuestion. Deny always wins over allow.</p>`;
    if (owner) html += `<form id="rule-form" class="form-grid" style="margin-top:10px">
        <label class="field">Tool name<input name="toolName" required placeholder="e.g. Bash, Edit, Write, Read, WebFetch"></label>
        <label class="field">Pattern (optional, exact prefix match — no “*”)<input name="pattern" maxlength="200" placeholder="e.g. npm test"></label>
        <label class="field">Behavior<select name="behavior"><option value="allow">Allow</option><option value="deny">Deny</option></select></label>
        <label class="field">Account<select name="accountId"><option value="">All accounts (global)</option>${data.accounts.map(a => `<option value="${esc(a.id)}">${esc(a.name)}</option>`).join('')}</select></label>
        <label class="field full">Note (optional)<input name="note" maxlength="200" placeholder="Why this rule exists"></label>
        <div class="full"><button type="submit">Add rule</button></div>
      </form>`;
    html += data.rules.length ? `<div class="list" style="margin-top:12px">${data.rules.map(r => `<div class="item">
        <div class="item-head"><span class="item-title mono">${esc(r.toolName)}${r.pattern ? ` → ${esc(r.pattern)}` : ''}</span>${badge(r.behavior, r.behavior === 'allow' ? 'ok' : 'danger')}${badge(`${r.risk || 'unknown'} risk`, riskTone(r.risk))}${badge(r.accountId ? accountName(data, r.accountId) : 'global', 'muted')}</div>
        ${r.note ? `<div class="item-meta">${esc(r.note)}</div>` : ''}
        ${owner ? `<div class="item-actions"><button class="small danger ghost" data-action="rule-delete" data-id="${esc(r.id)}">Delete rule</button></div>` : ''}
      </div>`).join('')}</div>` : empty('No standing rules defined.');
    html += `</div>`;
    return html;
  }

  // ---------- Auto continue ----------
  function viewAutoContinue(data) {
    const cfg = data.autoContinue || {};
    const canEdit = ['owner', 'device'].includes(state.role);
    return `<div class="notice info"><div><strong>How safe auto-continue works.</strong> When Claude reports a usage limit, RCC schedules one resume for the reset time (+ small lead). Before sending, it verifies the reset passed, deduplicates per session per reset window, never retries more than the configured attempts, and never bypasses the limit — if the session is still limited the job is marked failed and you are notified.</div></div>
      <div class="card"><h2>Resume policy</h2>
      <form id="auto-form" class="form-grid" style="margin-top:12px">
        <label class="field full">Enabled<select name="enabled" ${canEdit ? '' : 'disabled'}><option value="true" ${cfg.enabled ? 'selected' : ''}>Enabled</option><option value="false" ${!cfg.enabled ? 'selected' : ''}>Disabled</option></select></label>
        <label class="field full">Resume prompt<span class="hint">Sent as the continuation message after the reset. Keep it simple.</span><input name="prompt" value="${esc(cfg.prompt || 'Continue')}" maxlength="500" ${canEdit ? '' : 'disabled'}></label>
        <label class="field">Lead time before reset (seconds)<input name="leadSeconds" type="number" min="0" max="600" value="${esc(cfg.leadSeconds ?? 15)}" ${canEdit ? '' : 'disabled'}></label>
        <label class="field">Max attempts per reset window<input name="maxAttempts" type="number" min="1" max="10" value="${esc(cfg.maxAttempts ?? 3)}" ${canEdit ? '' : 'disabled'}></label>
        <label class="field">Stale retry window (seconds)<input name="staleRetrySeconds" type="number" min="30" max="3600" value="${esc(cfg.staleRetrySeconds ?? 600)}" ${canEdit ? '' : 'disabled'}></label>
        <div class="full">${canEdit ? '<button type="submit">Save policy</button>' : '<span class="small">Editing requires owner sign-in or a paired device.</span>'}</div>
      </form></div>
      <div class="section-title"><h2>Resume jobs</h2></div>
      ${data.resumeJobs.length ? `<div class="list">${data.resumeJobs.map(j => `<div class="item">
        <div class="item-head"><span class="item-title">${esc(shortId(j.id))}</span>${badge(j.state, j.state === 'verified' || j.state === 'sent' ? 'ok' : j.state === 'failed' ? 'danger' : 'warn')}${badge(`attempts ${j.attempts}`, 'muted')}</div>
        <div class="item-meta">Session ${esc(j.claudeSessionId)} · ${esc(accountName(data, j.accountId))} · scheduled ${esc(when(j.scheduledFor))}${j.note ? ` · ${esc(j.note)}` : ''}</div>
      </div>`).join('')}</div>` : empty('No resume jobs yet.')}`;
  }

  // ---------- Notifications ----------
  function notificationRow(n) {
    const tone = ({ question: 'warn', permission: 'warn', usage: 'danger', failed: 'danger', completed: 'ok', agent: 'info', system: 'muted' })[n.kind] || 'muted';
    return `<div class="item ${n.readAt ? 'resolved' : ''}">
      <div class="item-head"><span class="item-title">${esc(n.title)}</span>${badge(n.kind || 'system', tone)}${n.readAt ? '' : badge('new', 'info')}<span class="spacer"></span><span class="item-meta">${esc(when(n.createdAt || n.created_at))}</span></div>
      ${n.body ? `<div class="item-meta">${esc(n.body)}</div>` : ''}
      ${n.data && n.data.url ? `<div class="item-actions"><button class="small ghost" data-action="open-url" data-url="${esc(n.data.url)}">Open</button></div>` : ''}
      ${!n.readAt ? `<div class="item-actions"><button class="small ghost" data-action="notif-read" data-id="${esc(n.id)}">Mark read</button></div>` : ''}
    </div>`;
  }

  function viewNotifications(data) {
    const unread = data.notifications.filter(n => !n.readAt);
    let html = `<div class="section-title"><div class="row"><h2>Notifications (${data.notifications.length})</h2>${unread.length ? badge(`${unread.length} unread`, 'info') : ''}</div>
      <div class="row">${unread.length ? '<button class="ghost small" data-action="notif-read-all">Mark all read</button>' : ''}<button class="ghost small" data-action="notif-refresh">Reload</button></div></div>`;
    html += data.notifications.length ? `<div class="list">${data.notifications.map(n => notificationRow(n)).join('')}</div>` : empty('No notifications yet.');
    return html;
  }

  // ---------- Model & effort ----------
  function viewModelEffort(data) {
    const managed = data.sessions.filter(s => s.managed);
    let html = `<div class="notice info"><div>Change model, effort and permission mode for a managed session. These call the Claude Agent SDK live (setModel / applyFlagSettings / setPermissionMode). Permission mode “bypassPermissions” is never offered.</div></div>`;
    if (!managed.length) return html + `<div class="card"><h2>No managed sessions</h2><p>Managed sessions are started from <button class="link" data-action="go" data-view="sessions">Sessions</button> on an online desktop agent with the Claude Agent SDK.</p></div>`;
    html += `<div class="list">${managed.map(s => `<div class="item">
      <div class="item-head"><span class="item-title">${esc(s.title || s.project || 'Managed session')}</span>${badge(s.status, statusTone(s.status))}${badge('managed', 'violet')}</div>
      <div class="item-meta">${esc(accountName(data, s.accountId))} · ${esc(deviceName(data, s.deviceId))} · current model ${esc(s.model || 'default')} · effort ${esc(s.effort || 'default')} · mode ${esc(s.permissionMode || 'default')}</div>
      <div class="item-actions">
        <button class="small ghost" data-action="session-set-model" data-id="${esc(s.id)}" data-device="${esc(s.deviceId)}" data-claude="${esc(s.claudeSessionId)}">Change model</button>
        <button class="small ghost" data-action="session-set-effort" data-id="${esc(s.id)}" data-device="${esc(s.deviceId)}" data-claude="${esc(s.claudeSessionId)}">Change effort</button>
        <button class="small ghost" data-action="session-set-mode" data-id="${esc(s.id)}" data-device="${esc(s.deviceId)}" data-claude="${esc(s.claudeSessionId)}">Change permission mode</button>
        <button class="small ghost" data-action="session-models" data-id="${esc(s.id)}" data-device="${esc(s.deviceId)}" data-claude="${esc(s.claudeSessionId)}">List supported models</button>
        <button class="small ghost" data-action="session-prompt" data-id="${esc(s.id)}" data-device="${esc(s.deviceId)}" data-claude="${esc(s.claudeSessionId)}">Send prompt</button>
        <button class="small ghost" data-action="session-interrupt" data-id="${esc(s.id)}">Interrupt</button>
        <button class="small danger ghost" data-action="session-stop" data-id="${esc(s.id)}">Stop session</button>
      </div>
    </div>`).join('')}</div>`;
    return html;
  }

  // ---------- Devices & pairing ----------
  function viewDevices(data) {
    const owner = state.role === 'owner';
    let html = '';
    if (owner) {
      html += `<div class="card"><h2>Create a pairing code</h2>
        <p class="small">One-time code, valid 5 minutes. A phone/browser redeems it while signed in as owner (or from the QR link). A desktop agent redeems it with mode “agent”.</p>
        <div class="inline-form" style="margin-top:10px">
          <select id="pair-kind"><option value="mobile">Mobile device</option><option value="browser">Browser (PWA)</option><option value="desktop">Desktop agent</option></select>
          <button id="create-pairing" data-action="create-pairing">Create pairing code</button>
        </div>
        <div id="pairing-result" style="margin-top:14px"></div>
      </div>`;
    }
    html += `<div class="section-title"><h2>Paired devices</h2><button class="ghost small" data-action="devices-refresh">Refresh</button></div>`;
    html += data.devices.length ? `<div class="list">${data.devices.map(d => `<div class="item ${d.revokedAt ? 'resolved' : ''}">
        <div class="item-head"><span class="item-title">${esc(d.name)}</span>${badge(d.kind, 'info')}${d.agent ? badge('agent', 'violet') : ''}${d.revokedAt ? badge('revoked', 'danger') : d.online ? '<span class="badge ok"><span class="pulse"></span>online</span>' : badge('offline', 'muted')}</div>
        <div class="item-meta">Paired ${esc(when(d.createdAt))} · last seen ${esc(when(d.lastSeenAt))}${d.revokedAt ? ` · revoked ${esc(when(d.revokedAt))}` : ''}</div>
        <div class="item-meta mono">${esc(d.id)}</div>
        ${owner && !d.revokedAt ? `<div class="item-actions"><button class="small danger ghost" data-action="device-revoke" data-id="${esc(d.id)}" data-name="${esc(d.name)}">Revoke</button></div>` : ''}
      </div>`).join('')}</div>` : empty('No paired devices yet.');
    return html;
  }

  // ---------- Integrations ----------
  function viewIntegrations(data) {
    const owner = state.role === 'owner';
    return `<div class="notice warn"><div><strong>Interactive Claude Code bridge (beta).</strong> In a normal terminal Claude Code session, RCC uses its own hooks (observer + PermissionRequest/Elicitation bridge) to forward questions and tool permission requests to your phone and return your decision. It is fail-open: if the local agent is offline or you do not answer in time, Claude falls back to its own terminal prompt. Hooks are written only to your per-user settings file after a backup; managed settings are never touched.</div></div>
      <div class="card"><h2>Account hook setup</h2>
        <p class="small">Select an account, copy its hook secret, and run the CLI commands shown below on your PC (in the RCC checkout folder). The hook manager diagnoses, installs and removes hooks idempotently and restores your original settings.</p>
        <div class="form-grid" style="margin-top:10px">
          <label class="field">Account<select id="int-account">${data.accounts.map(a => `<option value="${esc(a.id)}">${esc(a.name)}</option>`).join('')}</select></label>
          <div class="field"><button data-action="integration-diagnose">Show CLI commands</button></div>
        </div>
        <div id="int-output" style="margin-top:12px"></div>
      </div>
      <div class="card"><h2>Chrome extension — Website adapter</h2>
        <p class="small">Load the <span class="mono">extension/</span> folder unpacked in Chrome (Developer mode → Load unpacked). It reads only visible page text on claude.ai to heuristically detect usage-limit screens, and sends the observation with the extension secret. Nothing is sent unless a secret is configured in the extension. Heuristics can be wrong.</p>
        ${owner && data.accounts.length ? `<div class="inline-form" style="margin-top:10px"><select id="ext-account">${data.accounts.map(a => `<option value="${esc(a.id)}">${esc(a.name)}</option>`).join('')}</select><button data-action="integration-extension-secret">Generate extension secret</button></div><div id="ext-output" style="margin-top:10px"></div>` : ''}
        <h3>Recent website observations</h3>
        ${data.websiteObservations?.length ? `<div class="list">${data.websiteObservations.map(o => `<div class="item"><div class="item-head"><span class="item-title">${esc(o.state)}</span><span class="item-meta">${esc(accountName(data, o.accountId))} · profile ${esc(o.profileId || '—')} · ${esc(when(o.createdAt))}</span></div></div>`).join('')}</div>` : empty('No website observations received yet.')}
      </div>
      <div class="card"><h2>Local agent quick start</h2>
        <pre class="code"># On your PC, in the RCC checkout (Node 22+):
${esc(`npm install
# Pair the desktop agent:
node local-agent/main.js --pair <PAIRING_CODE> --backend ${esc(location.origin)}

# Or keep running it in the background (it opens a loopback bridge API on 127.0.0.1:47631):
RCC_BRIDGE_PORT=47631 node local-agent/main.js`)}</pre>
        <p class="small">The local agent connects to this backend over WebSocket, runs managed sessions with the Claude Agent SDK (if installed), and serves the loopback bridge used by Claude Code hooks and the desktop UI.</p>
      </div>`;
  }

  // ---------- History ----------
  function viewHistory(data) {
    const kinds = ['all', 'events', 'questions', 'permissions', 'usage'];
    const kind = state.filters.historyKind;
    let html = `<div class="tabs">${kinds.map(k => `<button class="tab ${k === kind ? 'active' : ''}" data-action="filter-history" data-kind="${k}">${k}</button>`).join('')}<button class="tab" data-action="history-load">Load from server</button></div>`;
    html += `<div id="history-container">${historyHtml(data)}</div>`;
    return html;
  }

  function historyHtml(data) {
    const kind = state.filters.historyKind;
    const source = state.history || {
      events: [], questions: data.questions, permissions: data.permissions, usage: data.usage, resumeJobs: data.resumeJobs
    };
    let out = '';
    if (kind === 'all' || kind === 'events') {
      const events = source.events || [];
      out += `<div class="section-title"><h2>Events (${events.length})</h2></div>`;
      out += events.length ? `<div class="list">${events.slice(0, 80).map(e => `<div class="item"><div class="item-head"><span class="item-title">${esc(e.type)}</span><span class="spacer"></span><span class="item-meta">${esc(when(e.created_at || e.createdAt))}</span></div><div class="item-meta">Session ${esc(e.claude_session_id || e.claudeSessionId || '—')} · device ${esc(shortId(e.device_id || e.deviceId))}</div></div>`).join('')}</div>` : empty('No events recorded.');
    }
    if (kind === 'all' || kind === 'questions') {
      out += `<div class="section-title"><h2>Questions (${(data.questions || []).length})</h2></div>`;
      out += (data.questions || []).length ? `<div class="list">${data.questions.slice(0, 40).map(q => questionCard(q, data, true)).join('')}</div>` : empty('No questions recorded.');
    }
    if (kind === 'all' || kind === 'permissions') {
      out += `<div class="section-title"><h2>Permissions (${(data.permissions || []).length})</h2></div>`;
      out += (data.permissions || []).length ? `<div class="list">${data.permissions.slice(0, 40).map(p => permissionCard(p, data, true)).join('')}</div>` : empty('No permission requests recorded.');
    }
    if (kind === 'all' || kind === 'usage') {
      out += `<div class="section-title"><h2>Usage events (${(data.usage || []).length})</h2></div>`;
      out += (data.usage || []).length ? `<div class="list">${data.usage.slice(0, 40).map(u => `<div class="item"><div class="item-head"><span class="item-title">${esc(u.kind)}</span>${badge(u.rateLimitType || 'limit', 'warn')}<span class="spacer"></span><span class="item-meta">${esc(when(u.createdAt))}</span></div><div class="item-meta">Session ${esc(u.claudeSessionId || '—')}${u.resetsAt ? ` · resets ${esc(new Date(u.resetsAt).toLocaleString())}` : ''}</div></div>`).join('')}</div>` : empty('No usage events recorded.');
    }
    return out;
  }

  // ---------- Security ----------
  function viewSecurity(data) {
    const owner = state.role === 'owner';
    const pushReady = Boolean(data.pushPublicKey);
    return `<div class="grid cols-2">
      <div class="card"><h2>Session &amp; token policy</h2>
        <dl class="kv">
          <dt>Owner session</dt><dd>HttpOnly cookie, 8 hours, hashed in DB</dd>
          <dt>Device access token</dt><dd>15 minutes, rotated on refresh</dd>
          <dt>Refresh token</dt><dd>30 days, single-use rotation</dd>
          <dt>WebSocket auth</dt><dd>Single-use 60s ticket</dd>
          <dt>Your role</dt><dd>${esc(state.role || '—')}</dd>
          <dt>Current device</dt><dd class="mono">${esc(localStorage.getItem('rcc_device_id') || 'owner session')}</dd>
        </dl>
        <div class="row" style="margin-top:12px">
          <button class="ghost small" data-action="rotate-tickets">Reconnect realtime (new ticket)</button>
          ${owner ? '<button class="danger ghost small" data-action="revoke-others">Revoke all paired devices</button>' : ''}
        </div>
      </div>
      <div class="card"><h2>Push notifications</h2>
        <p class="small">Server Web Push (VAPID): ${pushReady ? 'configured — push payloads are signed and delivered to your subscriptions.' : 'not configured on the server (VAPID keys missing).'}</p>
        <div class="row" style="margin-top:8px">
          <span class="badge ${state.pushEnabled ? 'ok' : 'muted'}">${state.pushEnabled ? 'This device is subscribed' : 'This device is not subscribed'}</span>
        </div>
        <div class="row" style="margin-top:12px">
          <button class="small" data-action="push-enable" ${state.pushSupported ? '' : 'disabled'}>Enable push on this device</button>
          <button class="small ghost" data-action="push-disable">Disable on this device</button>
          <button class="small ghost" data-action="push-test">Send test notification</button>
        </div>
        <p class="small" style="margin-top:10px">${state.pushSupported ? 'Push requires HTTPS (or localhost) and browser permission.' : 'This browser does not expose Web Push, or the page is not in a secure context.'}</p>
      </div>
    </div>
    <div class="card"><h2>Audit &amp; access</h2>
      <p class="small">Every pairing, refresh rotation, revocation, question answer and permission decision is recorded (device audit + events + notifications). Sensitive secrets (hook and extension secrets) are shown once on generation and stored only as hashes.</p>
    </div>`;
  }

  // ---------- Settings ----------
  function viewSettings() {
    return `<div class="card"><h2>Appearance &amp; behaviour</h2>
      <form id="settings-form" class="form-grid">
        <label class="field">Default landing view<select name="landingView">${Object.entries(NAV).map(([key, meta]) => `<option value="${key}" ${(localStorage.getItem('rcc_landing') || 'dashboard') === key ? 'selected' : ''}>${esc(meta[1])}</option>`).join('')}</select></label>
        <label class="field">Notifications sound cues<select name="cues"><option value="1" ${localStorage.getItem('rcc_cues') !== '0' ? 'selected' : ''}>On</option><option value="0" ${localStorage.getItem('rcc_cues') === '0' ? 'selected' : ''}>Off</option></select></label>
        <div class="full"><button type="submit">Save local preferences</button></div>
      </form>
    </div>
    <div class="card"><h2>Emergency controls</h2>
      <p class="small">“Stop all Claude sessions” tells every online desktop agent to interrupt and stop its managed sessions. It does not cancel your Claude subscription or bypass limits.</p>
      <div class="row" style="margin-top:8px">
        <button class="danger" data-action="emergency-stop">Stop all sessions on all agents</button>
        <button class="ghost small" data-action="go" data-view="devices">Manage devices</button>
      </div>
    </div>
    <div class="card"><h2>About</h2>
      <p class="small">Rohan Claude Control Center v${esc(state.data?.version || '1.0.0')} — local desktop agent + control-plane backend + installable PWA.</p>
      <p class="small">Open-source personal project. Claude Code and the Claude Agent SDK are Anthropic products; RCC is not affiliated with Anthropic.</p>
    </div>`;
  }

  // ---------- Web Push ----------
  function urlBase64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - base64String.length % 4) % 4);
    const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    const raw = atob(base64);
    const output = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) output[i] = raw.charCodeAt(i);
    return output;
  }

  async function ensurePushSubscription(reg, silent = false) {
    const keyData = await api('push/key').catch(() => null);
    if (!keyData || !keyData.publicKey || !keyData.enabled) {
      if (!silent) toast('Push is not configured on the server (VAPID unavailable).', 'error');
      return false;
    }
    const permission = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission();
    if (permission !== 'granted') { if (!silent) toast('Notification permission denied.', 'error'); return false; }
    const sub = await reg.pushManager.getSubscription() || await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(keyData.publicKey)
    });
    const json = sub.toJSON();
    let deviceId = localStorage.getItem('rcc_device_id');
    if (!deviceId) {
      const devices = await api('devices').catch(() => null);
      const owned = devices?.devices?.find(d => d.kind === 'browser' && !d.revoked_at && !d.agent);
      deviceId = owned?.id || null;
    }
    if (!deviceId) {
      if (!silent) toast('Push requires a paired device. Pair this browser from Devices & Pairing, then retry.', 'error');
      return false;
    }
    await api('push/subscribe', { method: 'POST', body: { deviceId, subscription: json } });
    state.pushEnabled = true;
    localStorage.setItem('rcc_push_on', '1');
    if (!silent) toast('Push notifications enabled on this device.', 'success');
    return true;
  }

  async function disablePush() {
    const reg = state.swReg;
    if (reg) {
      const sub = await reg.pushManager.getSubscription();
      if (sub) {
        await api('push/unsubscribe', { method: 'POST', body: { endpoint: sub.endpoint } }).catch(() => {});
        await sub.unsubscribe().catch(() => {});
      }
    }
    state.pushEnabled = false;
    localStorage.removeItem('rcc_push_on');
    toast('Push notifications disabled on this device.', 'success');
  }

  // ---------- Draft helpers ----------
  function setDraft(id, patch) {
    state.drafts[id] = { ...(state.drafts[id] || {}), ...patch };
  }

  function collectQuestionAnswers(id) {
    const card = document.querySelector(`[data-qcard="${CSS.escape(id)}"]`);
    const draft = { answers: {} };
    if (!card) return draft;
    const radios = card.querySelectorAll('[data-q-option]');
    const grouped = new Map();
    for (const input of radios) {
      const question = input.dataset.qQuestion;
      const multi = input.dataset.multi === '1';
      if (multi) {
        const existing = draft.answers[question] || [];
        if (input.checked) existing.push(input.value);
        draft.answers[question] = existing;
      } else if (input.checked) {
        draft.answers[question] = input.value;
      }
      grouped.set(question, true);
    }
    for (const [question] of grouped) {
      const value = draft.answers[question];
      if (Array.isArray(value) && !value.length) delete draft.answers[question];
    }
    const response = card.querySelector('[data-q-response]')?.value?.trim() || '';
    if (response) draft.response = response;
    return draft;
  }

  function collectElicitationFields(id, question) {
    const card = document.querySelector(`[data-qcard="${CSS.escape(id)}"]`);
    const fields = {};
    const schemaFields = question.elicitation?.fields || [];
    if (!card) return fields;
    for (const field of schemaFields) {
      const el = card.querySelector(`[data-q-field="${CSS.escape(field.name)}"]`);
      if (!el) continue;
      const raw = el.value;
      if (raw === '') continue;
      if (field.type === 'boolean') fields[field.name] = raw === 'true';
      else if (field.type === 'number') { const num = Number(raw); if (Number.isFinite(num)) fields[field.name] = num; }
      else fields[field.name] = raw;
    }
    return fields;
  }

  // ---------- Action handlers ----------
  const actions = {
    async go(el) { state.view = el.dataset.view; closeModal(); closeSidebar(); render(); window.scrollTo({ top: 0 }); },
    async 'open-url'(el) { const url = el.dataset.url; if (/^(\/(?!\/)|https:\/\/)/.test(url || '')) location.href = url; },
    async 'filter-sessions'(el) { state.filters.sessionStatus = el.dataset.status; render(); },
    async 'filter-history'(el) { state.filters.historyKind = el.dataset.kind; if (el.dataset.kind !== 'all') await loadHistory(); render(); },
    async 'history-load'() { await loadHistory(); render(); },
    async 'devices-refresh'() { await refresh(true); },

    async 'account-secret'(el) {
      const kind = el.dataset.kind;
      if (!confirm(`Generate a new ${kind} secret for this account? The previous secret stops working immediately.`)) return;
      try {
        const result = await api(`accounts/${el.dataset.id}/secrets`, { method: 'POST', body: { kind } });
        openModal(`<h2>${esc(kind)} secret generated</h2><p class="small">Copy this now — it is stored only as a hash and will never be shown again.</p>
          <pre class="code">${esc(result.secret)}</pre>
          <div class="modal-actions"><button data-action="close-modal">Done</button></div>`);
      } catch (error) { toast(error.message, 'error'); }
    },
    async 'account-delete'(el) {
      if (!confirm('Delete this account? Its sessions, rules and secrets routing are removed from the dashboard.')) return;
      try { await api(`accounts/${el.dataset.id}`, { method: 'DELETE' }); await refresh(true); toast('Account deleted', 'success'); }
      catch (error) { toast(error.message, 'error'); }
    },

    async 'question-answer'(el) {
      const id = el.dataset.id;
      const decision = el.dataset.decision;
      const question = state.data.questions.find(q => q.id === id);
      if (!question) return;
      let body = {};
      if (question.kind === 'elicitation') {
        if (decision === 'accept') {
          const content = collectElicitationFields(id, question);
          if (question.elicitation?.mode !== 'url' && Array.isArray(question.elicitation?.fields) && question.elicitation.fields.some(f => f.required) && !Object.keys(content).length) {
            toast('This elicitation has required fields — fill them before accepting.', 'error');
            return;
          }
          body = { action: 'accept', ...(Object.keys(content).length ? { answers: content } : {}) };
        } else body = { action: decision };
      } else if (decision === 'deny') {
        const card = document.querySelector(`[data-qcard="${CSS.escape(id)}"]`);
        const reason = card?.querySelector('[data-q-response]')?.value?.trim() || 'Declined by user from RCC';
        body = { action: 'decline', response: reason };
      } else {
        const collected = collectQuestionAnswers(id);
        if (!Object.keys(collected.answers).length && !collected.response) { toast('Select an option or type an answer first.', 'error'); return; }
        body = { answers: collected.answers, ...(collected.response ? { response: collected.response } : {}) };
      }
      el.disabled = true;
      try {
        await api(`questions/${id}/answer`, { method: 'POST', body });
        delete state.drafts[id];
        toast('Answer delivered', 'success');
        await refresh(true);
      } catch (error) { el.disabled = false; toast(error.message, 'error'); }
    },

    async 'question-ignore'(el) {
      const id = el.dataset.id;
      setDraft(id, { hidden: true });
      render();
    },

    async 'permission-decide'(el) {
      const id = el.dataset.id;
      const behavior = el.dataset.behavior;
      const scope = el.dataset.scope;
      const permission = state.data.permissions.find(p => p.id === id);
      if (!permission) return;
      if (behavior === 'allow' && scope === 'once' && permission.risk === 'high' && !confirm(`Allow high-risk tool “${permission.toolName}” once?\n\n${(permission.summary || '').slice(0, 400)}`)) return;
      if (scope === 'never' && !confirm(`Never allow “${permission.toolName}” on this account? This creates a standing deny rule for the entire tool.`)) return;
      if (scope === 'always' && !confirm(`Always allow “${permission.toolName}” using Claude's suggested rule?`)) return;
      const card = el.closest('.item');
      const message = card?.querySelector('[data-p-msg]')?.value?.trim() || '';
      const body = { behavior, scope, ...(message ? { message } : {}) };
      const buttons = card ? card.querySelectorAll('button') : [el];
      buttons.forEach(b => { b.disabled = true; });
      try {
        await api(`permissions/${id}/decide`, { method: 'POST', body });
        toast(behavior === 'allow' ? 'Allowed' : 'Denied', 'success');
        await refresh(true);
      } catch (error) { buttons.forEach(b => { b.disabled = false; }); toast(error.message, 'error'); }
    },

    async 'rule-delete'(el) {
      if (!confirm('Delete this standing rule?')) return;
      try { await api(`rules/${el.dataset.id}`, { method: 'DELETE' }); await refresh(true); toast('Rule deleted', 'success'); }
      catch (error) { toast(error.message, 'error'); }
    },

    async 'notif-read'(el) { try { await api('notifications/read', { method: 'POST', body: { ids: [el.dataset.id] } }); await refresh(true); } catch (error) { toast(error.message, 'error'); } },
    async 'notif-read-all'() { try { await api('notifications/read', { method: 'POST', body: { all: true } }); await refresh(true); } catch (error) { toast(error.message, 'error'); } },
    async 'notif-refresh'() { await refresh(true); },

    'create-pairing': async () => {
      const kind = $('#pair-kind')?.value || 'mobile';
      try {
        const result = await api('device-pairings', { method: 'POST', body: { kind } });
        const box = $('#pairing-result');
        if (box) {
          box.innerHTML = `<div class="qr-box"><img src="${esc(result.qrDataUrl)}" alt="Pairing QR code"><div>
            <div class="eyebrow">${esc(kind)} pairing code · expires in ${Math.round(result.expiresInSeconds / 60)} min</div>
            <div class="pair-code">${esc(result.code)}</div>
            <p class="small">${kind === 'desktop'
              ? `On your PC run:<br><span class="mono">node local-agent/main.js --pair ${esc(result.code)} --backend ${esc(location.origin)}</span>`
              : `Scan the QR or open <span class="mono">${esc(result.pairUrl)}</span> while signed in as owner on the device you want to pair.`}</p>
          </div></div>`;
        }
      } catch (error) { toast(error.message, 'error'); }
    },

    async 'device-revoke'(el) {
      if (!confirm(`Revoke “${el.dataset.name}”? Its tokens stop working immediately.`)) return;
      try { await api(`devices/${el.dataset.id}`, { method: 'DELETE' }); await refresh(true); toast('Device revoked', 'success'); }
      catch (error) { toast(error.message, 'error'); }
    },

    'revoke-others': async () => {
      if (!confirm('Revoke ALL paired devices (phones, browsers, agents)? You will need to pair them again.')) return;
      const targets = state.data.devices.filter(d => !d.revokedAt && !(d.agent && d.online));
      for (const d of targets) { try { await api(`devices/${d.id}`, { method: 'DELETE' }); } catch { /* continue */ } }
      await refresh(true); toast('Devices revoked', 'success');
    },

    'rotate-tickets': async () => {
      if (state.ws) { try { state.ws.close(); } catch { /* ignore */ } state.ws = null; }
      connectRealtime();
      toast('Reconnecting with a fresh ticket', 'info');
    },

    async 'integration-diagnose'() {
      const accountId = $('#int-account')?.value;
      const out = $('#int-output');
      if (!out) return;
      out.innerHTML = `<pre class="code"># 1. Diagnostics (read-only)
node integration/claude-code/manage.js diagnose ${esc(accountId)}

# 2. Install observer hooks only (metadata events)
node integration/claude-code/manage.js install ${esc(accountId)} --yes

# 3. Install observer + interactive bridge (phone answers questions \& permissions)
node integration/claude-code/manage.js install ${esc(accountId)} --yes --mode bridge

# 4. Remove only RCC hooks (restores your other settings)
node integration/claude-code/manage.js remove ${esc(accountId)} --yes

# Make sure the local agent is running so the bridge can reach this backend:
node local-agent/main.js --backend ${esc(location.origin)}</pre>
      <p class="small">Run these in a terminal on the PC where Claude Code runs. Every install writes a timestamped backup next to your settings file (~/.claude/settings.json).</p>`;
      if (accountId) {
        try {
          const result = await api(`accounts/${accountId}/secrets`, { method: 'POST', body: { kind: 'hook' } });
          out.insertAdjacentHTML('beforeend', `<p class="small">A fresh hook secret was generated for this account (stored hashed; shown once). Put it in the local agent's environment as <span class="mono">RCC_HOOK_SECRET</span> if you use the legacy HTTP observer:</p><pre class="code">${esc(result.secret)}</pre>`);
        } catch { /* hook secret optional for the bridge path */ }
      }
      toast('Commands ready — copy them to your PC', 'success');
    },

    async 'integration-extension-secret'() {
      const accountId = $('#ext-account')?.value;
      if (!accountId) return;
      try {
        const result = await api(`accounts/${accountId}/secrets`, { method: 'POST', body: { kind: 'extension' } });
        const out = $('#ext-output');
        if (out) out.innerHTML = `<p class="small">Copy this into the extension popup's “Extension secret” field and the backend URL below. It is shown once.</p><pre class="code">${esc(result.secret)}
Backend URL: ${esc(location.origin)}</pre>`;
        await refresh(true);
      } catch (error) { toast(error.message, 'error'); }
    },

    async 'agent-command'(el) {
      const deviceId = el.dataset.device; const command = el.dataset.command;
      try {
        const result = await api('commands', { method: 'POST', body: { deviceId, command, payload: {} } });
        openModal(`<h2>${esc(command)} result</h2><pre class="code">${esc(JSON.stringify(result.result?.result ?? result.result ?? result, null, 2))}</pre><div class="modal-actions"><button data-action="close-modal">Done</button></div>`);
      } catch (error) { toast(error.message, 'error'); }
    },

    async 'session-interrupt'(el) {
      const session = state.data.sessions.find(s => s.id === el.dataset.id);
      if (!session) return;
      try {
        await api('commands', { method: 'POST', body: { deviceId: session.deviceId, command: 'session.interrupt', payload: { sessionId: session.id, claudeSessionId: session.claudeSessionId } } });
        toast('Interrupt sent', 'success');
      } catch (error) { toast(error.message, 'error'); }
    },
    async 'session-stop'(el) {
      const session = state.data.sessions.find(s => s.id === el.dataset.id);
      if (!session || !confirm('Stop this managed session? The Claude Agent SDK session is closed.')) return;
      try {
        await api('commands', { method: 'POST', body: { deviceId: session.deviceId, command: 'session.stop', payload: { sessionId: session.id, claudeSessionId: session.claudeSessionId } } });
        toast('Stop requested', 'success'); await refresh(true);
      } catch (error) { toast(error.message, 'error'); }
    },
    async 'session-resume'(el) {
      const deviceId = el.dataset.device;
      const claudeSessionId = el.dataset.claude;
      const accountId = el.dataset.account || null;
      if (!confirm(`Resume session ${claudeSessionId} with prompt “Continue”?`)) return;
      try {
        const result = await api('commands', { method: 'POST', body: { deviceId, command: 'session.resume', payload: { claudeSessionId, prompt: 'Continue', accountId } } });
        toast(result.result?.staged ? 'Resume prompt staged for the next prompt of this external session' : 'Resume sent', 'success');
        await refresh(true);
      } catch (error) { toast(error.message, 'error'); }
    },
    async 'session-history'(el) {
      try {
        const result = await api(`sessions/${el.dataset.id}/history`);
        const rows = (result.events || []).map(e => `${when(e.created_at)} · ${e.type}`).join('\n') || 'No events recorded for this session.';
        openModal(`<h2>Session history</h2><p class="small">${esc(result.session?.title || result.session?.project || 'Session')}</p><pre class="code">${esc(rows)}</pre><div class="modal-actions"><button data-action="close-modal">Close</button></div>`);
      } catch (error) { toast(error.message, 'error'); }
    },
    async 'session-set-model'(el) {
      const session = state.data.sessions.find(s => s.id === el.dataset.id);
      const model = prompt('New model id for this session (empty = SDK default):', session?.model || '');
      if (model === null) return;
      try {
        await api('commands', { method: 'POST', body: { deviceId: session.deviceId, command: 'session.setModel', payload: { claudeSessionId: session.claudeSessionId, sessionId: session.id, model: model.trim() } } });
        toast('Model updated', 'success'); await refresh(true);
      } catch (error) { toast(error.message, 'error'); }
    },
    async 'session-set-effort'(el) {
      const session = state.data.sessions.find(s => s.id === el.dataset.id);
      const effort = prompt('Effort level (low, medium, high, xhigh, max — empty = default):', session?.effort || '');
      if (effort === null) return;
      try {
        await api('commands', { method: 'POST', body: { deviceId: session.deviceId, command: 'session.setEffort', payload: { claudeSessionId: session.claudeSessionId, sessionId: session.id, effort: effort.trim() } } });
        toast('Effort updated', 'success'); await refresh(true);
      } catch (error) { toast(error.message, 'error'); }
    },
    async 'session-set-mode'(el) {
      const session = state.data.sessions.find(s => s.id === el.dataset.id);
      const mode = prompt('Permission mode (default, acceptEdits, plan):', 'default');
      if (mode === null) return;
      try {
        await api('commands', { method: 'POST', body: { deviceId: session.deviceId, command: 'session.setPermissionMode', payload: { claudeSessionId: session.claudeSessionId, sessionId: session.id, mode: mode.trim() } } });
        toast('Permission mode updated', 'success'); await refresh(true);
      } catch (error) { toast(error.message, 'error'); }
    },
    async 'session-models'(el) {
      const session = state.data.sessions.find(s => s.id === el.dataset.id);
      try {
        const result = await api('commands', { method: 'POST', body: { deviceId: session.deviceId, command: 'session.listModels', payload: { claudeSessionId: session.claudeSessionId, sessionId: session.id } } });
        openModal(`<h2>Supported models</h2><pre class="code">${esc(JSON.stringify(result.result?.result?.models ?? result.result, null, 2))}</pre><div class="modal-actions"><button data-action="close-modal">Close</button></div>`);
      } catch (error) { toast(error.message, 'error'); }
    },
    async 'session-prompt'(el) {
      const session = state.data.sessions.find(s => s.id === el.dataset.id);
      const text = prompt('Send a prompt to this managed session:');
      if (!text || !text.trim()) return;
      try {
        await api('commands', { method: 'POST', body: { deviceId: session.deviceId, command: 'session.prompt', payload: { claudeSessionId: session.claudeSessionId, sessionId: session.id, text: text.trim() } } });
        toast('Prompt sent', 'success');
      } catch (error) { toast(error.message, 'error'); }
    },

    async 'emergency-stop'() {
      if (!confirm('Interrupt and stop ALL managed sessions on every online desktop agent?')) return;
      const targets = state.data.agents.filter(a => a.online);
      let ok = 0;
      for (const agent of targets) {
        try {
          await api('commands', { method: 'POST', body: { deviceId: agent.deviceId, command: 'session.interrupt', payload: {} } });
          ok += 1;
        } catch { /* next */ }
      }
      toast(ok ? `Interrupt sent to ${ok} agent(s)` : 'No online agents responded', ok ? 'success' : 'error');
    },

    async 'push-enable'() {
      if (!state.swReg) { await registerServiceWorker(); }
      if (!state.swReg) { toast('Service worker unavailable', 'error'); return; }
      await ensurePushSubscription(state.swReg);
      render();
    },
    async 'push-disable'() { await disablePush(); await refresh(true); },
    async 'push-test'() {
      try {
        await api('notifications/read', { method: 'POST', body: { test: true } }).catch(() => {});
        toast('Test notification requested', 'info');
      } catch { /* ignore */ }
    },
    async 'close-modal'() { closeModal(); }
  };

  // ---------- Global listeners ----------
  document.addEventListener('click', async event => {
    const el = event.target.closest('[data-action]');
    if (!el) return;
    const handler = actions[el.dataset.action];
    if (!handler) return;
    event.preventDefault();
    try { await handler(el, event); } catch (error) { toast(error.message || String(error), 'error'); }
  });

  document.addEventListener('input', event => {
    const el = event.target;
    if (el.matches('[data-p-msg]')) setDraft(el.dataset.id, { message: el.value });
    if (el.matches('[data-q-response]')) setDraft(el.dataset.qId, { response: el.value });
  });

  document.addEventListener('change', event => {
    const el = event.target;
    if (el.matches('[data-q-option]')) {
      const id = el.dataset.qId;
      const question = el.dataset.qQuestion;
      if (el.dataset.multi !== '1') setDraft(id, { answers: { ...(state.drafts[id]?.answers || {}), [question]: el.value } });
    }
  });

  document.addEventListener('submit', async event => {
    const form = event.target;
    event.preventDefault();
    if (form.id === 'account-form') {
      const data = new FormData(form);
      try {
        await api('accounts', { method: 'POST', body: { name: String(data.get('name') || '').trim(), platform: String(data.get('platform') || 'code') } });
        form.reset(); await refresh(true); toast('Account added', 'success');
      } catch (error) { toast(error.message, 'error'); }
    }
    if (form.id === 'session-form') {
      const data = new FormData(form);
      const payload = {
        accountId: String(data.get('accountId') || '') || null,
        prompt: String(data.get('prompt') || '').trim(),
        title: String(data.get('title') || '').trim() || undefined,
        cwd: String(data.get('cwd') || '').trim() || undefined,
        model: String(data.get('model') || '').trim() || undefined,
        effort: String(data.get('effort') || '').trim() || undefined,
        permissionMode: String(data.get('permissionMode') || '').trim() || undefined
      };
      const button = form.querySelector('button[type="submit"]');
      if (button) button.disabled = true;
      try {
        await api('commands', { method: 'POST', body: { deviceId: String(data.get('deviceId')), command: 'session.start', payload } });
        form.reset(); toast('Session starting…', 'success'); await refresh(true);
      } catch (error) { toast(error.message, 'error'); }
      finally { if (button) button.disabled = false; }
    }
    if (form.id === 'rule-form') {
      const data = new FormData(form);
      try {
        await api('rules', { method: 'POST', body: {
          toolName: String(data.get('toolName') || '').trim(), pattern: String(data.get('pattern') || '').trim(),
          behavior: String(data.get('behavior') || 'allow'), accountId: String(data.get('accountId') || '') || null,
          note: String(data.get('note') || '').trim()
        } });
        form.reset(); await refresh(true); toast('Rule added', 'success');
      } catch (error) { toast(error.message, 'error'); }
    }
    if (form.id === 'auto-form') {
      const data = new FormData(form);
      try {
        await api('auto-continue', { method: 'PUT', body: {
          enabled: String(data.get('enabled')) === 'true',
          prompt: String(data.get('prompt') || '').trim(),
          leadSeconds: Number(data.get('leadSeconds')),
          maxAttempts: Number(data.get('maxAttempts')),
          staleRetrySeconds: Number(data.get('staleRetrySeconds'))
        } });
        await refresh(true); toast('Auto-continue policy saved', 'success');
      } catch (error) { toast(error.message, 'error'); }
    }
    if (form.id === 'settings-form') {
      const data = new FormData(form);
      localStorage.setItem('rcc_landing', String(data.get('landingView') || 'dashboard'));
      localStorage.setItem('rcc_cues', String(data.get('cues') || '1'));
      toast('Preferences saved', 'success');
    }
  });

  async function loadHistory() {
    try { state.history = await api('history?limit=200'); }
    catch (error) { toast(error.message, 'error'); }
  }

  // Refresh periodically as a safety net when the WebSocket is unavailable.
  setInterval(() => { if (!$('#app').hidden && (!state.ws || state.ws.readyState !== 1)) refresh(true).catch(() => {}); }, 20000);

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
