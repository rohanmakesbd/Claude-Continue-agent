const $ = s => document.querySelector(s);
let language = 'bn';
let currentRole = 'owner';
const scannedPairCode = new URLSearchParams(location.search).get('pair');
if (scannedPairCode) $('#claimDevice').elements.code.value = scannedPairCode;
$('#lang').onclick = () => { language = language === 'bn' ? 'en' : 'bn'; document.documentElement.lang = language; document.querySelectorAll('[data-bn]').forEach(el => { el.textContent = el.dataset[language]; }); $('#lang').textContent = language === 'bn' ? 'English' : 'বাংলা'; };
async function api(path, options = {}, retried = false) {
 const request = () => fetch('/api/' + path, { ...options, credentials:'same-origin', headers:{'Content-Type':'application/json'}, body:options.body && JSON.stringify(options.body) });
 let res = await request();
 if (res.status === 401 && !retried && path !== 'device/refresh' && localStorage.getItem('rcc_device_id')) {
  const renewed = await fetch('/api/device/refresh',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify({deviceId:localStorage.getItem('rcc_device_id')})});
  if (renewed.ok) return api(path,options,true);
 }
 const data = await res.json(); if (!res.ok) throw new Error(data.error || 'Request failed'); return data;
}
function error(e) { $('#error').textContent = e.message; }
function element(tag, text, cls) { const e = document.createElement(tag); e.textContent = text; if (cls) e.className = cls; return e; }
async function refresh() {
 const data = await api('state'); $('#login').hidden = true; $('#dashboard').hidden = false; $('#error').textContent = '';
 currentRole = data.role || 'owner';
 const pairedReadOnly = currentRole === 'device';
 $('#accountForm').hidden = pairedReadOnly; $('#sessionForm').hidden = pairedReadOnly; $('#newPairing').hidden = pairedReadOnly; $('#claimDevice').hidden = pairedReadOnly;
 document.querySelector('.notice').textContent = pairedReadOnly ? 'Paired-device view is read-only. Revoke this device from an owner session.' : 'Manual tracking only: Claude connections and remote control are not available.';
 $('#accountCount').textContent = data.accounts.length; $('#sessionCount').textContent = data.sessions.length;
 const list = $('#accounts'), select = $('#accountSelect'); list.replaceChildren(); select.replaceChildren();
 if (!data.accounts.length) list.append(element('div', 'No accounts yet. Add one to get started.', 'empty'));
 for (const a of data.accounts) { const row = element('div', '', 'row'); const info = element('div', ''); info.append(element('strong', a.name), element('small', a.platform + ' · Manual profile')); row.append(info); if (!pairedReadOnly) { const del = element('button', 'Delete', 'ghost'); del.onclick = async () => { if (confirm('Delete this account and its tracked sessions?')) try { await api('accounts/' + a.id, { method: 'DELETE' }); await refresh(); } catch(e) { error(e); } }; row.append(del); } list.append(row); const opt = element('option', a.name); opt.value = a.id; select.append(opt); }
 const sl = $('#sessions'); sl.replaceChildren(); if (!data.sessions.length) sl.append(element('div', 'No sessions tracked yet.', 'empty'));
 for (const s of data.sessions) { const row = element('div', '', 'row'); const info = element('div', ''); const account = data.accounts.find(a => a.id === s.account_id); info.append(element('strong', s.name), element('small', `${account?.name || 'Unknown'} · ${s.project || 'No project'}`)); if (pairedReadOnly) row.append(info,element('span',s.status)); else { const status = document.createElement('select'); for (const value of ['unknown','running','waiting','limited','completed','failed']) { const o = element('option', value); o.value = value; o.selected = value === s.status; status.append(o); } status.setAttribute('aria-label', 'Session status'); status.onchange = async () => { try { await api('sessions/' + s.id, { method:'PATCH', body:{accountId:s.account_id,status:status.value} }); await refresh(); } catch(e) { error(e); } }; row.append(info,status); } sl.append(row); }
}
$('#loginForm').onsubmit = async e => { e.preventDefault(); try { await api('login',{method:'POST',body:{password:$('#password').value}}); $('#password').value=''; await refresh(); } catch(err) { error(err); } };
$('#accountForm').onsubmit = async e => { e.preventDefault(); try { await api('accounts',{method:'POST',body:Object.fromEntries(new FormData(e.target))}); e.target.reset(); await refresh(); } catch(err) { error(err); } };
$('#sessionForm').onsubmit = async e => { e.preventDefault(); try { await api('sessions',{method:'POST',body:Object.fromEntries(new FormData(e.target))}); e.target.reset(); await refresh(); } catch(err) { error(err); } };
async function refreshDevices() {
 const { devices } = await api('devices'); const list = $('#devices'); list.replaceChildren();
 if (!devices.length) { list.append(element('div','No paired devices yet.','empty')); return; }
 for (const device of devices) { const row = element('div','','row'); const info = element('div',''); info.append(element('strong',device.name),element('small',`${device.kind} · ${device.revoked_at ? 'Revoked' : 'Active'} · Last seen ${device.last_seen_at || 'never'}`)); row.append(info); if (!device.revoked_at && currentRole === 'owner') { const revoke = element('button','Revoke','ghost'); revoke.onclick = async () => { if (!confirm(`Revoke ${device.name}?`)) return; try { await api(`devices/${device.id}`,{method:'DELETE'}); await refreshDevices(); } catch(e) { error(e); } }; row.append(revoke); } list.append(row); }
}
$('#newPairing').onclick = async () => { try { const data = await api('device-pairings',{method:'POST'}); $('#pairingCode').textContent = `Pair code: ${data.code} · expires in 5 minutes`; const qr=$('#pairingQr'); qr.src=data.qrDataUrl; qr.hidden=false; } catch(e) { error(e); } };
$('#claimDevice').onsubmit = async e => { e.preventDefault(); try { const device = await api('device-pairings/claim',{method:'POST',body:Object.fromEntries(new FormData(e.target))}); localStorage.setItem('rcc_device_id',device.deviceId); e.target.reset(); $('#pairingQr').hidden=true; history.replaceState(null,'',location.pathname); $('#pairingCode').textContent='Device paired. Its device credential is held in HttpOnly cookies.'; await refresh(); await refreshDevices(); } catch(err) { error(err); } };
$('#logout').onclick = async () => { try { if (currentRole === 'device') { await api('device/logout',{method:'POST'}); localStorage.removeItem('rcc_device_id'); } else await api('logout',{method:'POST'}); $('#dashboard').hidden=true; $('#login').hidden=false; } catch(e) { error(e); } };
refresh().then(refreshDevices).catch(() => {});

if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
