'use strict';
const invoke = window.__TAURI__.core.invoke;
const error = document.getElementById('error');
async function refresh() {
  try { const data = await invoke('diagnostics'); document.getElementById('background').checked = data.background_enabled; document.getElementById('startup').checked = data.startup_enabled; document.getElementById('diagnostics').textContent = JSON.stringify(data, null, 2); error.textContent = ''; }
  catch(e) { error.textContent = String(e); }
}
for (const [id, command] of [['background','set_background'],['startup','set_startup']]) document.getElementById(id).addEventListener('change', async e => { try { await invoke(command, {enabled:e.target.checked}); await refresh(); } catch(err) { error.textContent = String(err); e.target.checked = !e.target.checked; } });
document.getElementById('refresh').addEventListener('click', refresh);
refresh();
