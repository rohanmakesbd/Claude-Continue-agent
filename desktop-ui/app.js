'use strict';
const invoke = window.__TAURI__.core.invoke;
const error = document.getElementById('error');
let currentDiagnostics;
const labels = { version: 'Application version', startup_enabled: 'Run on Windows startup', background_enabled: 'Keep running in tray', storage: 'SQLite storage', integration: 'Claude integration', remote_relay: 'Remote relay' };
function renderDiagnostics(data) {
  currentDiagnostics = data;
  document.getElementById('background').checked = data.background_enabled;
  document.getElementById('startup').checked = data.startup_enabled;
  document.getElementById('version').textContent = data.version;
  document.getElementById('about-version').textContent = `Version ${data.version}`;
  document.getElementById('adapter-status').textContent = data.integration;
  document.getElementById('adapter-detail').textContent = 'No Claude Code event listener/relay is configured in this build.';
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
async function refresh() {
  try { renderDiagnostics(await invoke('diagnostics')); }
  catch (e) { error.textContent = `Diagnostics failed: ${String(e)}`; }
}
for (const [id, command] of [['background', 'set_background'], ['startup', 'set_startup']]) {
  document.getElementById(id).addEventListener('change', async event => {
    const prior = currentDiagnostics?.[id === 'background' ? 'background_enabled' : 'startup_enabled'];
    try { await invoke(command, { enabled: event.target.checked }); await refresh(); }
    catch (e) { error.textContent = `Setting was not changed: ${String(e)}`; event.target.checked = Boolean(prior); }
  });
}
for (const button of [document.getElementById('refresh'), document.getElementById('refresh-diagnostics')]) button.addEventListener('click', refresh);
document.querySelectorAll('.nav').forEach(button => button.addEventListener('click', () => {
  document.querySelectorAll('.nav').forEach(item => item.classList.toggle('active', item === button));
  document.querySelectorAll('.page').forEach(page => page.hidden = page.id !== `page-${button.dataset.page}`);
  document.getElementById('page-title').textContent = button.textContent;
}));
refresh();
