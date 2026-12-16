const $ = s => document.querySelector(s);
let language = 'bn';
$('#lang').onclick = () => { language = language === 'bn' ? 'en' : 'bn'; document.documentElement.lang = language; document.querySelectorAll('[data-bn]').forEach(el => { el.textContent = el.dataset[language]; }); $('#lang').textContent = language === 'bn' ? 'English' : 'বাংলা'; };
async function api(path, options = {}) { const res = await fetch('/api/' + path, { ...options, headers: { 'Content-Type': 'application/json' }, body: options.body && JSON.stringify(options.body) }); const data = await res.json(); if (!res.ok) throw new Error(data.error || 'Request failed'); return data; }
function error(e) { $('#error').textContent = e.message; }
function element(tag, text, cls) { const e = document.createElement(tag); e.textContent = text; if (cls) e.className = cls; return e; }
async function refresh() {
 const data = await api('state'); $('#login').hidden = true; $('#dashboard').hidden = false; $('#error').textContent = '';
 $('#accountCount').textContent = data.accounts.length; $('#sessionCount').textContent = data.sessions.length;
 const list = $('#accounts'), select = $('#accountSelect'); list.replaceChildren(); select.replaceChildren();
 if (!data.accounts.length) list.append(element('div', 'No accounts yet. Add one to get started.', 'empty'));
 for (const a of data.accounts) { const row = element('div', '', 'row'); const info = element('div', ''); info.append(element('strong', a.name), element('small', a.platform + ' · Manual profile')); row.append(info); const del = element('button', 'Delete', 'ghost'); del.onclick = async () => { if (confirm('Delete this account and its tracked sessions?')) try { await api('accounts/' + a.id, { method: 'DELETE' }); await refresh(); } catch(e) { error(e); } }; row.append(del); list.append(row); const opt = element('option', a.name); opt.value = a.id; select.append(opt); }
 const sl = $('#sessions'); sl.replaceChildren(); if (!data.sessions.length) sl.append(element('div', 'No sessions tracked yet.', 'empty'));
 for (const s of data.sessions) { const row = element('div', '', 'row'); const info = element('div', ''); const account = data.accounts.find(a => a.id === s.account_id); info.append(element('strong', s.name), element('small', `${account?.name || 'Unknown'} · ${s.project || 'No project'}`)); const status = document.createElement('select'); for (const value of ['unknown','running','waiting','limited','completed','failed']) { const o = element('option', value); o.value = value; o.selected = value === s.status; status.append(o); } status.setAttribute('aria-label', 'Session status'); status.onchange = async () => { try { await api('sessions/' + s.id, { method:'PATCH', body:{accountId:s.account_id,status:status.value} }); await refresh(); } catch(e) { error(e); } }; row.append(info,status); sl.append(row); }
}
$('#loginForm').onsubmit = async e => { e.preventDefault(); try { await api('login',{method:'POST',body:{password:$('#password').value}}); $('#password').value=''; await refresh(); } catch(err) { error(err); } };
$('#accountForm').onsubmit = async e => { e.preventDefault(); try { await api('accounts',{method:'POST',body:Object.fromEntries(new FormData(e.target))}); e.target.reset(); await refresh(); } catch(err) { error(err); } };
$('#sessionForm').onsubmit = async e => { e.preventDefault(); try { await api('sessions',{method:'POST',body:Object.fromEntries(new FormData(e.target))}); e.target.reset(); await refresh(); } catch(err) { error(err); } };
$('#logout').onclick = async () => { try { await api('logout',{method:'POST'}); $('#dashboard').hidden=true; $('#login').hidden=false; } catch(e) { error(e); } };
refresh().catch(() => {});

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
