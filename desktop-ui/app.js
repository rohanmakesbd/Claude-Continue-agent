'use strict';
const invoke = window.__TAURI__.core.invoke;
const error = document.getElementById('error');
let currentDiagnostics;
const labels = { version: 'Application version', startup_enabled: 'Run on Windows startup', background_enabled: 'Keep running in tray', storage: 'SQLite storage', integration: 'Claude integration', remote_relay: 'Remote relay', local_hook_events: 'Local hook events retained', latest_hook_event: 'Latest hook event time' };
function renderDiagnostics(data) {
  currentDiagnostics = data;
  document.getElementById('background').checked = data.background_enabled;
  document.getElementById('startup').checked = data.startup_enabled;
  document.getElementById('version').textContent = data.version;
  document.getElementById('about-version').textContent = `Version ${data.version}`;
  document.getElementById('adapter-status').textContent = data.integration;
  document.getElementById('adapter-detail').textContent = `${data.local_hook_events} locally recorded hook event(s); this does not verify an active session.`;
  document.getElementById('relay-status').textContent = data.remote_relay;
  document.getElementById('relay-detail').textContent = 'No remote relay client is configured.';
  document.getElementById('storage-status').textContent = data.storage;
  const list = document.getElementById('diagnostics-list'); list.replaceChildren();
  for (const [key, label] of Object.entries(labels)) {
    if (!(key in data)) continue;
    const dt = document.createElement('dt'); dt.textContent = label;
    const dd = document.createElement('dd'); dd.textContent = String(data[key]);
    list.append(dt, dd);
  }
  error.textContent = '';
}
function renderEvents(events) {
  const target = document.getElementById('hook-events'); target.replaceChildren();
  if (!events.length) { const empty = document.createElement('p'); empty.textContent = 'No local hook events have been recorded. Install the opt-in observer separately to collect local metadata.'; target.append(empty); return; }
  for (const event of events.slice().reverse()) {
    const row = document.createElement('article'); row.className = 'event-row';
    const title = document.createElement('strong'); title.textContent = String(event.event || 'Unknown event');
    const detail = document.createElement('small'); detail.textContent = `Account ${event.accountId || 'unknown'} · Session ${event.sessionId || 'unknown'}${event.projectName ? ` · Project ${event.projectName}` : ''}`;
    const time = document.createElement('small'); time.textContent = String(event.receivedAt || 'time unavailable');
    row.append(title, detail, time);
    if (event.notificationType) { const notice = document.createElement('small'); notice.textContent = `${event.notificationType}${event.action ? ` · ${event.action}` : ''}`; row.append(notice); }
    target.append(row);
  }
}
async function refreshAccounts() {
  const accounts = await invoke('list_accounts');
  const target = document.getElementById('local-accounts'); target.replaceChildren();
  if (!accounts.length) { const empty = document.createElement('p'); empty.textContent = 'No local account profiles yet. Add one above; it will not sign in to Claude.'; target.append(empty); return; }
  for (const account of accounts) {
    const row = document.createElement('article'); row.className = 'event-row';
    const title = document.createElement('strong'); title.textContent = `${account.name} · ${account.platform}`;
    const profile = document.createElement('small'); profile.textContent = `Profile label: ${account.profile || 'not set'}`;
    const id = document.createElement('small'); id.textContent = `Routing ID: ${account.id}`;
    const actions = document.createElement('div'); actions.className = 'account-actions';
    const copy = document.createElement('button'); copy.type = 'button'; copy.className = 'secondary'; copy.textContent = 'Copy routing ID';
    copy.addEventListener('click', async () => { try { await navigator.clipboard.writeText(account.id); error.textContent = 'Account routing ID copied.'; } catch { error.textContent = `Copy failed. Account ID: ${account.id}`; } });
    const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'secondary'; remove.textContent = 'Delete profile';
    remove.addEventListener('click', async () => { if (!confirm(`Delete local profile “${account.name}”? This does not sign out of Claude.`)) return; try { await invoke('delete_account', { id: account.id }); await refreshAccounts(); } catch (e) { error.textContent = `Delete failed: ${String(e)}`; } });
    actions.append(copy, remove); row.append(title, profile, id, actions); target.append(row);
  }
}
async function refreshEvents() {
  try { renderEvents(await invoke('recent_hook_events')); }
  catch (e) { error.textContent = `Local event log could not be read: ${String(e)}`; }
}
async function refresh() {
  try { renderDiagnostics(await invoke('diagnostics')); await Promise.all([refreshEvents(), refreshAccounts()]); }
  catch (e) { error.textContent = `Diagnostics failed: ${String(e)}`; }
}
document.getElementById('account-form').addEventListener('submit', async event => {
  event.preventDefault(); const form = event.currentTarget; const values = Object.fromEntries(new FormData(form));
  try { await invoke('create_account', values); form.reset(); await refreshAccounts(); error.textContent = 'Local account profile created. No Claude sign-in was performed.'; }
  catch (e) { error.textContent = `Account creation failed: ${String(e)}`; }
});
for (const [id, command] of [['background', 'set_background'], ['startup', 'set_startup']]) {
  document.getElementById(id).addEventListener('change', async event => {
    const prior = currentDiagnostics?.[id === 'background' ? 'background_enabled' : 'startup_enabled'];
    try { await invoke(command, { enabled: event.target.checked }); await refresh(); }
    catch (e) { error.textContent = `Setting was not changed: ${String(e)}`; event.target.checked = Boolean(prior); }
  });
}
for (const button of [document.getElementById('refresh'), document.getElementById('refresh-diagnostics')]) button.addEventListener('click', refresh);
document.getElementById('refresh-events').addEventListener('click', refreshEvents);
document.getElementById('emergency-stop').addEventListener('click', async () => {
  if (!confirm('Exit RCC now and disable its Windows startup registration? This does not stop Claude Code.')) return;
  try { await invoke('emergency_stop'); }
  catch (e) { error.textContent = `Emergency stop could not complete: ${String(e)}`; }
});
document.querySelectorAll('.nav').forEach(button => button.addEventListener('click', () => {
  document.querySelectorAll('.nav').forEach(item => item.classList.toggle('active', item === button));
  document.querySelectorAll('.page').forEach(page => page.hidden = page.id !== `page-${button.dataset.page}`);
  document.getElementById('page-title').textContent = button.textContent;
}));
refresh();
