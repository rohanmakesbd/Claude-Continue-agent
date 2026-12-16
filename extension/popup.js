// RCC extension popup: pair with backend, inspect the active Claude page,
// show pending decisions, link an account for website usage tracking.

const $ = (s) => document.querySelector(s);
const send = (msg) => chrome.runtime.sendMessage(msg);

async function render() {
  const st = await send({ type: 'state' });
  const paired = Boolean(st.accessToken);
  $('#pair-view').hidden = paired;
  $('#main-view').hidden = !paired;
  $('#url').value = st.rccUrl || 'http://localhost:3000';
  if (!paired) return;

  const sync = await send({ type: 'sync' });
  $('#st-agent').textContent = sync.agentOnline ? '🟢' : '🔴';
  $('#st-pending').textContent = String(sync.pending ?? 0);
  $('#st-sync').textContent = sync.lastSync ? new Date(sync.lastSync).toLocaleTimeString() : '—';
  $('#badge').className = 'dot on';

  // account select for website account link
  try {
    const res = await fetch(`${st.rccUrl}/api/state`, { headers: { Authorization: `Bearer ${st.accessToken}` } });
    if (res.ok) {
      const j = await res.json();
      const sel = $('#acc');
      const cur = st.accountId || '';
      sel.innerHTML = '<option value="">— none —</option>' + (j.accounts || [])
        .map((a) => `<option value="${a.id}" ${a.id === cur ? 'selected' : ''}>${a.name}</option>`).join('');
      sel.onchange = () => send({ type: 'save', data: { accountId: sel.value } });
    }
  } catch { /* backend offline */ }
}

$('#pair').onclick = async () => {
  $('#pair-err').hidden = true;
  const r = await send({
    type: 'pair',
    data: { rccUrl: $('#url').value.trim().replace(/\/$/, ''), code: $('#code').value.trim().toUpperCase(), name: $('#name').value.trim() },
  });
  if (!r.ok) { $('#pair-err').textContent = r.error || 'ব্যর্থ'; $('#pair-err').hidden = false; return; }
  render();
};

$('#inspect').onclick = async () => {
  $('#result').textContent = 'Inspecting…';
  const r = await send({ type: 'inspect' });
  if (!r.ok) { $('#result').textContent = `Claude tab পাওয়া যায়নি (${r.reason}) — claude.ai ট্যাবে খুলুন`; return; }
  const flags = [
    r.limit && '⏳ Usage limit সম্ভাব্য',
    r.waiting && '🟡 Waiting state',
    r.question && '❓ Question সম্ভাব্য',
    r.done && '✅ Completion সম্ভাব্য',
  ].filter(Boolean);
  $('#result').textContent = flags.length ? flags.join('\n') + '\n\n' + (r.snippet || '') : 'কোনো limit/question signal নেই — Status normal';
  if (r.limit || r.done || r.question) send({ type: 'sync' }).then(() => render());
};

$('#sync').onclick = async () => {
  const r = await send({ type: 'sync' });
  $('#st-sync').textContent = r.lastSync ? new Date(r.lastSync).toLocaleTimeString() : '—';
  $('#st-pending').textContent = String(r.pending ?? 0);
  $('#st-agent').textContent = r.agentOnline ? '🟢' : '🔴';
};

$('#unpair').onclick = async () => {
  if (!confirm('Pairing বাতিল করবেন?')) return;
  await send({ type: 'unpair' });
  render();
};

render();
