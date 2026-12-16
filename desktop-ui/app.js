'use strict';
// RCC Desktop UI — static front-end served by LocalApiServer (http://127.0.0.1:47631/)
// or embedded in the Tauri shell. Uses the injectable fetchImpl from LocalApiServer:
// it injects the loopback token into every same-origin API call via a page-level
// fetch shim installed by the shell (window.__RCC_LOCAL_TOKEN__) or falls back to
// a token prompt. The server requires `x-rcc-local-token` when a token is set.
(() => {
  const state = { status: null, accounts: [], page: 'dashboard', pending: [], token: (document.querySelector('meta[name="rcc-local-token"]')?.content) || window.__RCC_LOCAL_TOKEN__ || localStorage.getItem('rcc_local_token') || '', drafts: {}, hookDiag: {}, hookResult: {} };

  const $ = sel => document.querySelector(sel);
  const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const when = iso => {
    if (!iso) return '—';
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return String(iso);
    const diff = (Date.now() - date.getTime()) / 1000;
    if (diff >= 0 && diff < 60) return `${Math.max(0, Math.round(diff))}s ago`;
    if (diff >= 60 && diff < 3600) return `${Math.round(diff / 60)}m ago`;
    return date.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  };
  const badge = (text, tone = 'muted') => `<span class="badge ${tone}">${esc(text)}</span>`;

  // ---------- local token handling ----------
  // The LocalApiServer binds to loopback and requires a token on /api/* and /local/*.
  // The Tauri shell injects __RCC_LOCAL_TOKEN__; in a plain browser we ask for it
  // once (printed by the local agent at startup / stored in agent state).
  function tokenPromptIfNeeded() {
    if (state.token) return true;
    const entered = prompt('RCC local API token (set by the desktop agent as RCC_LOCAL_TOKEN):');
    if (!entered) return false;
    state.token = entered.trim();
    localStorage.setItem('rcc_local_token', state.token);
    return true;
  }

  const tauriInvoke = window.__TAURI__?.core?.invoke || window.__TAURI_INTERNALS__?.invoke || null;
  const inTauri = typeof tauriInvoke === 'function';

  async function localApi(path, options = {}) {
    const method = options.method || 'POST';
    if (inTauri) {
      // Inside the desktop shell: Rust injects the loopback token and talks to
      // 127.0.0.1:<bridge port> so the webview needs no network scope.
      let response;
      try {
        response = await tauriInvoke('local_request', { method, path, body: options.body !== undefined ? JSON.stringify(options.body) : null });
      } catch (error) {
        throw new Error(typeof error === 'string' ? error : (error?.message || 'Local agent is not running'));
      }
      const data = response?.body;
      if (response?.status === 401) throw new Error('Local token rejected — restart the desktop app or check RCC_LOCAL_TOKEN.');
      if (response?.status >= 400) throw new Error((data && data.error) || `Request failed (${response.status})`);
      return data ?? {};
    }
    if (!tokenPromptIfNeeded()) throw new Error('Local token required');
    const init = { method, headers: { 'Content-Type': 'application/json', 'x-rcc-local-token': state.token } };
    if (options.body !== undefined) init.body = JSON.stringify(options.body);
    const res = await fetch(path, init);
    let data = null;
    try { data = await res.json(); } catch { data = null; }
    if (res.status === 401) { state.token = ''; localStorage.removeItem('rcc_local_token'); throw new Error('Local token rejected — ask the desktop agent for the current RCC_LOCAL_TOKEN.'); }
    if (!res.ok) throw new Error((data && data.error) || `Request failed (${res.status})`);
    return data ?? {};
  }
  async function getStatus() { return localApi('/api/local/status', { method: 'GET' }); }

  function toast(message, tone = 'info', ms = 3400) {
    const box = $('#toasts');
    if (!box) return;
    const node = document.createElement('div');
    node.className = `toast ${tone === 'error' ? 'error' : tone === 'success' ? 'success' : ''}`;
    node.textContent = message;
    box.append(node);
    setTimeout(() => node.remove(), ms);
  }
  function showError(error) {
    const box = $('#error');
    if (!error) { box.hidden = true; box.textContent = ''; return; }
    box.hidden = false; box.textContent = String(error.message || error);
  }
  function openModal(html) {
    $('#modal-root').innerHTML = `<div class="modal-backdrop" data-bg><div class="modal" role="dialog" aria-modal="true">${html}</div></div>`;
    $('#modal-root').querySelector('[data-bg]').addEventListener('click', event => { if (event.target.hasAttribute('data-bg')) closeModal(); });
  }
  function closeModal() { $('#modal-root').innerHTML = ''; }

  // ---------- data refresh ----------
  async function refresh(silent = false) {
    try {
      const [status, accounts] = await Promise.all([getStatus(), localApi('/api/accounts', { method: 'GET' }).catch(() => ({ accounts: [] }))]);
      state.status = status;
      state.accounts = accounts.accounts || [];
      showError(null);
      render();
      if (!silent) toast('Updated', 'info', 1100);
    } catch (error) {
      showError(error);
      setConn(false, 'Local API offline');
    }
  }

  function setConn(on, label) {
    const dot = $('#conn-dot');
    if (dot) dot.classList.toggle('on', on);
    const text = $('#conn-label');
    if (text) text.textContent = label || (on ? 'Connected to backend' : 'Backend offline');
  }

  // ---------- navigation ----------
  const PAGES = {
    dashboard: ['LOCAL WORKSPACE', 'Dashboard'],
    pending: ['DECISIONS', 'Pending requests'],
    accounts: ['LOCAL CONFIG', 'Accounts'],
    hooks: ['CLAUDE CODE', 'Claude Code hooks'],
    pairing: ['CONNECTION', 'Connection & pairing'],
    settings: ['LOCAL CONFIG', 'Settings & emergency']
  };
  document.querySelectorAll('.nav').forEach(button => button.addEventListener('click', () => { state.page = button.dataset.page; render(); }));
  $('#refresh').addEventListener('click', () => refresh(false));

  function render() {
    const s = state.status;
    if (!s) return;
    document.querySelectorAll('.nav').forEach(b => b.classList.toggle('active', b.dataset.page === state.page));
    $('#page-eyebrow').textContent = PAGES[state.page][0];
    $('#page-title').textContent = PAGES[state.page][1];
    $('#version-label').textContent = `v${s.version || '1.0.0'}`;
    const pendingCount = (s.pendingQuestions?.length || 0) + (s.pendingPermissions?.length || 0) + (s.pendingBridge || 0);
    const counter = $('#pending-count');
    counter.hidden = !pendingCount; counter.textContent = pendingCount;
    setConn(s.connected, s.connected ? `Connected · ${s.backendUrl}` : `Backend offline · ${s.backendUrl || 'not set'}`);

    const views = { dashboard: viewDashboard, pending: viewPending, accounts: viewAccounts, hooks: viewHooks, pairing: viewPairing, settings: viewSettings };
    try { $('#page').innerHTML = (views[state.page] || viewDashboard)(s); }
    catch (error) { $('#page').innerHTML = `<div class="notice danger">${esc(error.message)}</div>`; }
  }

  // ---------- views ----------
  function banner(s) {
    if (!s.paired) return `<div class="notice warn"><div><strong>This PC is not paired yet.</strong> Create a desktop pairing code in the web dashboard (Devices → Create pairing code → Desktop agent) and paste it in <button class="link" data-action="go" data-page="pairing">Connection &amp; pairing</button>.</div></div>`;
    if (!s.connected) return `<div class="notice warn"><div><strong>Not connected to the RCC backend.</strong> The local agent keeps retrying and the Claude Code bridge stays fail-open while disconnected.</div></div>`;
    if (!s.sdkAvailable) return `<div class="notice info"><div><strong>Claude Agent SDK not detected.</strong> Managed sessions need <span class="mono">@anthropic-ai/claude-agent-sdk</span> installed next to the agent; hook-bridge observation and phone approvals still work.</div></div>`;
    return '';
  }

  function viewDashboard(s) {
    let html = banner(s);
    html += `<div class="grid cols-3">
      <div class="card stat ${s.connected ? 'ok' : 'alert'}"><span class="label">Backend link</span><span class="value">${s.connected ? 'Online' : 'Offline'}</span><span class="sub">${esc(s.backendUrl || 'not configured')}</span></div>
      <div class="card stat ${pendingCount(s) ? 'alert' : ''}"><span class="label">Pending decisions</span><span class="value">${pendingCount(s)}</span><span class="sub">${s.pendingBridge || 0} hook request(s) waiting</span></div>
      <div class="card stat"><span class="label">Managed sessions</span><span class="value">${(s.sessions || []).length}</span><span class="sub">SDK ${s.sdkAvailable ? 'available' : 'not installed'} · store ${esc(s.store || '—')}</span></div>
    </div>`;
    html += `<div class="section-title"><h2>Agent</h2></div><div class="card"><dl class="kv">
      <dt>Device name</dt><dd>${esc(s.name || 'RCC local agent')}</dd>
      <dt>Paired device ID</dt><dd class="mono">${esc(s.deviceId || 'not paired')}</dd>
      <dt>Account routing</dt><dd class="mono">${esc(s.accountId || 'none')}</dd>
      <dt>Bridge port</dt><dd class="mono">127.0.0.1:${esc(s.bridgePort || '—')}</dd>
      <dt>Hook log</dt><dd class="mono">${esc(s.hooksLog || '—')}</dd>
      <dt>Stats</dt><dd>${esc(Object.entries(s.stats || {}).map(([k, v]) => `${k}: ${v}`).join(' · '))}</dd>
    </dl></div>`;
    if ((s.sessions || []).length) {
      html += `<div class="section-title"><h2>Managed sessions</h2></div><div class="list">${s.sessions.map(session => `<div class="item">
        <div class="item-head"><span class="item-title">${esc(session.title || session.cwd || 'Session')}</span>${badge(session.status || 'unknown', session.status === 'running' ? 'ok' : session.status === 'limited' ? 'danger' : session.status === 'waiting' ? 'warn' : 'muted')}</div>
        <div class="item-meta">${esc(session.cwd || '')} · model ${esc(session.model || 'default')} · effort ${esc(session.effort || 'default')} · session ${esc(session.claudeSessionId || session.id || '')}</div>
        <div class="item-actions">
          <button class="small ghost" data-action="session-interrupt" data-id="${esc(session.id)}">Interrupt</button>
          <button class="small ghost" data-action="session-prompt" data-id="${esc(session.id)}">Send prompt</button>
          <button class="small danger ghost" data-action="session-stop" data-id="${esc(session.id)}">Stop</button>
        </div></div>`).join('')}</div>`;
    } else {
      html += `<div class="section-title"><h2>Managed sessions</h2></div><div class="empty">No managed session running. Start one from the web dashboard (Sessions → Start a managed session) on an online desktop agent.</div>`;
    }
    return html;
  }

  const pendingCount = s => (s.pendingQuestions?.length || 0) + (s.pendingPermissions?.length || 0) + (s.pendingBridge || 0);

  function viewPending(s) {
    const questions = s.pendingQuestions || [];
    const permissions = s.pendingPermissions || [];
    const bridge = s.pendingBridge || 0;
    let html = `<div class="notice info"><div>Requests coming from Claude Code (via the interactive hook bridge) and managed sessions appear here and on your phone. If you answer here first, the phone request is resolved automatically. If nobody answers before the timeout, Claude falls back to its own terminal prompt (fail-open).</div></div>`;
    if (!questions.length && !permissions.length && !bridge) return html + `<div class="empty">No pending requests. This page refreshes every few seconds.</div>`;
    if (questions.length) html += `<div class="section-title"><h2>Managed session questions (${questions.length})</h2></div><div class="list">${questions.map(q => `<div class="item pending"><div class="item-head"><span class="item-title">${esc(q.requestId)}</span>${badge('session', 'violet')}</div><div class="item-meta">Session ${esc(q.sessionId || '—')} · answer it on your phone or in the web dashboard.</div></div>`).join('')}</div>`;
    if (permissions.length) html += `<div class="section-title"><h2>Managed session permissions (${permissions.length})</h2></div><div class="list">${permissions.map(p => `<div class="item pending"><div class="item-head"><span class="item-title">${esc(p.toolName || 'Tool')}</span>${badge('session', 'violet')}</div><div class="item-meta">Request ${esc(p.requestId)} · session ${esc(p.sessionId || '—')} · answer on your phone or in the web dashboard.</div></div>`).join('')}</div>`;
    if (bridge) {
      html += `<div class="section-title"><h2>Claude Code hook bridge (${bridge})</h2></div>`;
      html += `<div class="card"><h3>Terminal requests waiting for a remote answer</h3><p class="small">Open the RCC web dashboard → Questions / Permissions to answer them (or answer on your phone). The local API does not expose bridge prompts inline because the tool input can contain sensitive data; the dashboard shows the sanitized summary.</p>
        <div class="row"><button class="small ghost" data-action="open-dashboard">Open web dashboard</button></div></div>`;
    }
    return html;
  }

  function viewAccounts() {
    let html = `<div class="notice info"><div>These are RCC account identifiers used to route Claude Code hook secrets and sessions. They are <strong>not</strong> Claude sign-ins — authenticate only inside the official Claude apps. Never enter a password, cookie or token here.</div></div>`;
    html += `<div class="card"><h2>Add local account</h2><form id="account-form" class="inline-form" onsubmit="return false">
      <input name="name" placeholder="Account name (e.g. Claude A — work)" maxlength="100" required>
      <select name="platform"><option value="code">Claude Code</option><option value="website">Claude Website</option><option value="desktop">Claude Desktop</option></select>
      <input name="profile" placeholder="Profile label (optional)" maxlength="150">
      <button type="submit">Add</button></form></div>`;
    html += state.accounts.length ? `<div class="list">${state.accounts.map(a => `<div class="item">
      <div class="item-head"><span class="item-title">${esc(a.name)}</span>${badge(a.platform, 'info')}</div>
      <div class="item-meta mono">${esc(a.id)}</div>
      <div class="item-meta">Profile: ${esc(a.profile || 'not set')} · created ${esc(when(a.createdAt))}</div>
      <div class="item-actions">
        <button class="small ghost" data-action="copy" data-text="${esc(a.id)}">Copy UUID</button>
        <button class="small ghost" data-action="account-hooks" data-id="${esc(a.id)}">Hook hooks…</button>
        <button class="small danger ghost" data-action="account-delete" data-id="${esc(a.id)}">Delete</button>
      </div></div>`).join('')}</div>` : `<div class="empty">No accounts yet. Add one to target Claude Code hooks at it.</div>`;
    return html;
  }

  function viewHooks() {
    const accounts = state.accounts;
    if (!accounts.length) return `<div class="card"><h2>Claude Code hooks</h2><p>Add an account first — hooks are bound to an account UUID so events route to the right RCC account.</p><button data-action="go" data-page="accounts">Add account</button></div>`;
    const selected = state.selectedHookAccount || accounts[0].id;
    const diag = state.hookDiag[selected];
    let html = `<div class="notice warn"><div><strong>What hook installation does.</strong> Writes RCC entries to your per-user Claude Code settings file (<span class="mono">~/.claude/settings.json</span> from the agent process). It preserves your other settings, creates a timestamped backup first, never touches <span class="mono">managed-settings.json</span>, and never uses wildcards or universal Allow All rules. The observer only records metadata; the interactive bridge forwards PermissionRequest / Elicitation / PreToolUse / pre-prompt events to the RCC dashboard and returns your decision, fail-open.</div></div>`;
    html += `<div class="card"><h2>Account &amp; settings file</h2>
      <div class="form-grid" style="margin-top:8px">
        <label class="field">Account UUID<select id="hook-account">${accounts.map(a => `<option value="${esc(a.id)}" ${a.id === selected ? 'selected' : ''}>${esc(a.name)} — ${esc(a.id.slice(0, 8))}</option>`).join('')}</select></label>
        <label class="field">Custom settings path (optional)<span class="hint">Leave blank for ~/.claude/settings.json. managed-settings.json is rejected.</span><input id="hook-settings-path" placeholder="e.g. C:\\Users\\me\\.claude\\settings.json"></label>
      </div>
      <div class="row" style="margin-top:12px">
        <button data-action="hook-diagnose">1. Diagnose (read-only)</button>
        <button class="ghost" data-action="hook-install" data-mode="observe">2a. Install observer only</button>
        <button class="ghost" data-action="hook-install" data-mode="bridge">2b. Install observer + interactive bridge</button>
        <button class="danger ghost" data-action="hook-remove">3. Remove RCC hooks</button>
      </div>
      ${diag ? hookDiagHtml(diag) : ''}
      ${state.hookResult.message ? `<div class="notice ${state.hookResult.tone || 'ok'}" style="margin-top:12px"><div>${esc(state.hookResult.message)}</div></div>` : ''}
    </div>`;
    html += `<div class="card"><h2>How the interactive bridge works</h2>
      <p class="small">When Claude Code asks for a tool permission, an AskUserQuestion answer, or an MCP elicitation in a terminal session, RCC's bridge hook posts the request to this local agent (127.0.0.1:${esc(state.status?.bridgePort || '47631')}) with a short-lived local token. The agent forwards it over the relay to your paired phone and the web dashboard. Your Allow / Deny / answer comes back and the hook prints the official Claude Code hook response. If the backend is unreachable or the request times out, the hook prints nothing and Claude shows its normal terminal prompt — RCC never blocks Claude.</p>
      <p class="small">Android / iPhone: install the PWA from the RCC web dashboard over HTTPS, pair the phone (Devices → Create pairing code → Mobile), then enable push notifications in Security.</p>
    </div>`;
    return html;
  }

  function hookDiagHtml(diag) {
    if (diag.error) return `<div class="notice danger" style="margin-top:12px"><div>${esc(diag.error)}</div></div>`;
    return `<div class="card" style="margin-top:12px;background:#060b15"><h3>Diagnostics</h3><dl class="kv">
      <dt>Settings path</dt><dd class="mono">${esc(diag.settingsPath)}</dd>
      <dt>Configuration</dt><dd>${badge(diag.configuration, diag.configuration === 'valid' ? 'ok' : diag.configuration === 'missing' ? 'muted' : 'danger')}</dd>
      <dt>Observer hooks installed</dt><dd>${esc(diag.rccHookCount)}</dd>
      <dt>Bridge hooks installed</dt><dd>${esc(diag.rccBridgeHookCount)}</dd>
      <dt>Claude CLI</dt><dd>${esc(diag.claudeCli)}</dd>
      <dt>Organization managed settings</dt><dd>${esc(diag.organizationManagedSettings)}</dd>
      <dt>Capability</dt><dd>${esc(diag.controlCapability)}</dd>
      <dt>Observer events</dt><dd class="mono">${esc((diag.observerEvents || []).join(', '))}</dd>
      <dt>Bridge events</dt><dd class="mono">${esc((diag.bridgeEvents || []).join(', '))}</dd>
    </dl></div>`;
  }

  function viewPairing(s) {
    let html = `<div class="card"><h2>Backend &amp; pairing</h2>
      <form id="config-form" class="form-grid" style="margin-top:8px">
        <label class="field full">Backend URL<span class="hint">The RCC control-plane server (https:// recommended for phones).</span><input name="backendUrl" value="${esc(s.backendUrl || '')}" placeholder="https://rcc.example.com" required></label>
        <label class="field">Device name<input name="name" value="${esc(s.name || '')}" maxlength="100" placeholder="My Windows PC"></label>
        <label class="field">Pairing code (one-time, 5 min)<span class="hint">Create it in the web dashboard: Devices → Create pairing code → Desktop agent.</span><input name="pairCode" placeholder="ABCD-EFGH" maxlength="12"></label>
        <label class="field full">Default account UUID for hooks/events (optional)<input name="accountId" value="${esc(s.accountId || '')}" placeholder="UUID"></label>
        <div class="form-actions full"><button type="submit">Save &amp; connect</button></div>
      </form>
    </div>`;
    html += `<div class="card"><h2>Connection status</h2><dl class="kv">
      <dt>Paired</dt><dd>${s.paired ? badge('paired', 'ok') : badge('not paired', 'warn')}</dd>
      <dt>Device ID</dt><dd class="mono">${esc(s.deviceId || '—')}</dd>
      <dt>Backend reachable</dt><dd>${s.connected ? badge('connected', 'ok') : badge('offline', 'danger')}</dd>
      <dt>Bridge API (loopback)</dt><dd class="mono">http://127.0.0.1:${esc(s.bridgePort)} — protected by RCC_LOCAL_TOKEN</dd>
    </dl></div>`;
    html += `<div class="card"><h2>How to pair</h2>
      <ol class="small" style="line-height:1.8;padding-left:18px">
        <li>Sign in to the RCC web dashboard as owner.</li>
        <li>Open <strong>Devices &amp; Pairing</strong> → choose <strong>Desktop agent</strong> → <strong>Create pairing code</strong>.</li>
        <li>Paste the 8-character code above and click <strong>Save &amp; connect</strong>.</li>
        <li>The agent stores its device token locally (mode 0600 in the agent state store) and keeps it refreshed automatically (15-minute access tokens, rotating refresh tokens).</li>
        <li>Revoke the PC anytime from the web dashboard (Devices → Revoke).</li>
      </ol></div>`;
    return html;
  }

  function viewSettings(s) {
    const ac = s.autoContinue || {};
    return `<div class="card"><h2>Local auto-continue defaults</h2>
      <p class="small">The web dashboard is authoritative once connected; these are applied locally as defaults.</p>
      <form id="auto-form" class="form-grid" style="margin-top:8px">
        <label class="field">Enabled<select name="enabled"><option value="true" ${ac.enabled ? 'selected' : ''}>Enabled</option><option value="false" ${!ac.enabled ? 'selected' : ''}>Disabled</option></select></label>
        <label class="field">Resume prompt<input name="prompt" value="${esc(ac.prompt || 'Continue')}" maxlength="500"></label>
        <label class="field">Lead seconds<input name="leadSeconds" type="number" min="0" max="600" value="${esc(ac.leadSeconds ?? 15)}"></label>
        <label class="field">Max attempts<input name="maxAttempts" type="number" min="1" max="10" value="${esc(ac.maxAttempts ?? 3)}"></label>
        <div class="full"><button type="submit">Save local defaults</button></div>
      </form></div>
    <div class="card"><h2>Emergency stop</h2>
      <p class="small">Stops every managed Claude Agent SDK session on this PC, disconnects from the backend, stops the loopback bridge API and exits the agent process (if the desktop shell is running a supervised agent). Use this if a session behaves unexpectedly.</p>
      <div class="row"><button class="danger" data-action="emergency-stop">Emergency stop</button></div>
    </div>
    <div class="card"><h2>About</h2>
      <p class="small">Rohan Claude Control Center desktop agent v${esc(s.version || '1.0.0')} — Node ${esc(s.platform || '')} local agent. Managed sessions use the official <span class="mono">@anthropic-ai/claude-agent-sdk</span> if installed; RCC is not affiliated with Anthropic.</p>
    </div>`;
  }

  // ---------- action handlers ----------
  const actions = {
    'go': el => { state.page = el.dataset.page; render(); },
    'open-dashboard': () => { const url = state.status?.backendUrl; if (url) window.open(url, '_blank', 'noopener'); },
    'copy': async el => { try { await navigator.clipboard.writeText(el.dataset.text); toast('Copied', 'success'); } catch { toast(el.dataset.text, 'info', 8000); } },
    'account-hooks': el => { state.selectedHookAccount = el.dataset.id; state.page = 'hooks'; render(); },
    'account-delete': async el => {
      if (!confirm('Delete this local account identifier? Sessions/events already routed under it are not deleted.')) return;
      try { await localApi(`/api/accounts/${el.dataset.id}`, { method: 'DELETE' }); await refresh(true); toast('Account deleted', 'success'); }
      catch (error) { toast(error.message, 'error'); }
    },
    'hook-diagnose': async () => {
      const accountId = $('#hook-account')?.value;
      try {
        const diag = await localApi('/api/hooks/diagnose', { body: { accountId } });
        state.hookDiag[accountId] = diag; render();
      } catch (error) { state.hookDiag[accountId] = { error: error.message }; render(); }
    },
    'hook-install': async el => {
      const accountId = $('#hook-account')?.value;
      const settingsPath = $('#hook-settings-path')?.value?.trim() || undefined;
      const mode = el.dataset.mode;
      if (!confirm(`Install RCC ${mode === 'bridge' ? 'observer + interactive bridge' : 'observer'} hooks for this account into ${settingsPath || '~/.claude/settings.json'}? A backup is written first and your other settings are preserved.`)) return;
      try {
        const result = await localApi('/api/hooks/install', { body: { accountId, mode, settingsPath } });
        state.hookResult = { tone: 'ok', message: `Installed (${mode}) in ${result.settingsPath}${result.backup ? ` — backup: ${result.backup}` : ''}. Restart Claude Code to load the hooks.` };
        const diag = await localApi('/api/hooks/diagnose', { body: { accountId } }).catch(() => null);
        if (diag) state.hookDiag[accountId] = diag;
        render();
      } catch (error) { state.hookResult = { tone: 'danger', message: `Install failed: ${error.message}` }; render(); }
    },
    'hook-remove': async () => {
      const accountId = $('#hook-account')?.value;
      const settingsPath = $('#hook-settings-path')?.value?.trim() || undefined;
      if (!confirm('Remove RCC observer and bridge hooks from the settings file? Your other hooks and settings remain; a backup is written first.')) return;
      try {
        const result = await localApi('/api/hooks/remove', { body: { accountId, settingsPath, mode: 'all' } });
        state.hookResult = { tone: 'ok', message: result.changed ? `Removed RCC hooks from ${result.settingsPath}${result.backup ? ` — backup: ${result.backup}` : ''}.` : `No RCC hooks were present in ${result.settingsPath}.` };
        const diag = await localApi('/api/hooks/diagnose', { body: { accountId } }).catch(() => null);
        if (diag) state.hookDiag[accountId] = diag;
        render();
      } catch (error) { state.hookResult = { tone: 'danger', message: `Remove failed: ${error.message}` }; render(); }
    },
    'session-interrupt': async el => {
      try { await localApi('/api/agent/command', { body: { command: 'session.interrupt', payload: { sessionId: el.dataset.id } } }); toast('Interrupt sent', 'success'); await refresh(true); }
      catch (error) { toast(error.message, 'error'); }
    },
    'session-prompt': async el => {
      const text = prompt('Send prompt to this session:');
      if (!text || !text.trim()) return;
      try { await localApi('/api/agent/command', { body: { command: 'session.prompt', payload: { sessionId: el.dataset.id, text: text.trim() } } }); toast('Prompt sent', 'success'); }
      catch (error) { toast(error.message, 'error'); }
    },
    'session-stop': async el => {
      if (!confirm('Stop this managed session? The Claude Agent SDK session is closed.')) return;
      try { await localApi('/api/agent/command', { body: { command: 'session.stop', payload: { sessionId: el.dataset.id } } }); toast('Stopped', 'success'); await refresh(true); }
      catch (error) { toast(error.message, 'error'); }
    },
    'emergency-stop': async () => {
      if (!confirm('Emergency stop: interrupt and close ALL managed Claude sessions, disconnect from the backend and stop the local agent? This cannot be undone from the UI.')) return;
      try { await localApi('/api/emergency-stop', { body: {} }); toast('Emergency stop requested — agent is shutting down', 'success'); setConn(false, 'Stopped'); }
      catch (error) { toast(error.message, 'error'); }
    },
    'close-modal': () => closeModal()
  };

  document.addEventListener('click', async event => {
    const el = event.target.closest('[data-action]');
    if (!el) return;
    const handler = actions[el.dataset.action];
    if (!handler) return;
    event.preventDefault();
    try { await handler(el, event); } catch (error) { toast(error.message || String(error), 'error'); }
  });

  document.addEventListener('change', event => {
    if (event.target.id === 'hook-account') { state.selectedHookAccount = event.target.value; render(); }
  });

  document.addEventListener('submit', async event => {
    const form = event.target;
    event.preventDefault();
    if (form.id === 'account-form') {
      const data = new FormData(form);
      try {
        await localApi('/api/accounts', { body: { name: String(data.get('name') || '').trim(), platform: String(data.get('platform') || 'code'), profile: String(data.get('profile') || '').trim() } });
        form.reset(); await refresh(true); toast('Account added', 'success');
      } catch (error) { toast(error.message, 'error'); }
    }
    if (form.id === 'config-form') {
      const data = new FormData(form);
      const body = { backendUrl: String(data.get('backendUrl') || '').trim(), name: String(data.get('name') || '').trim(), accountId: String(data.get('accountId') || '').trim() || null };
      const pairCode = String(data.get('pairCode') || '').trim();
      if (pairCode) body.pairCode = pairCode;
      try {
        const result = await localApi('/api/local/config', { body });
        state.status = result.status || state.status;
        render(); toast(pairCode ? 'Paired and reconnecting…' : 'Saved', 'success');
        await refresh(true);
      } catch (error) { toast(error.message, 'error'); }
    }
    if (form.id === 'auto-form') {
      const data = new FormData(form);
      try {
        await localApi('/api/auto-continue', { method: 'PUT', body: {
          enabled: String(data.get('enabled')) === 'true', prompt: String(data.get('prompt') || '').trim(),
          leadSeconds: Number(data.get('leadSeconds')), maxAttempts: Number(data.get('maxAttempts'))
        } });
        await refresh(true); toast('Saved', 'success');
      } catch (error) { toast(error.message, 'error'); }
    }
  });

  // Refresh every 4s while the page is visible.
  setInterval(() => { if (!document.hidden) refresh(true).catch(() => {}); }, 4000);

  refresh(true);
})();
