// RCC Claude Website Adapter popup.
import { buildObservation, HEURISTIC_VERSION } from './heuristics.js';

const $ = selector => document.querySelector(selector);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SECRET = /^[A-Za-z0-9_-]{40,64}$/;

async function load() {
  const stored = await chrome.storage.local.get(['backendUrl', 'accountId', 'extensionSecret', 'monitoring', 'lastObservation']);
  $('#backend-url').value = stored.backendUrl || '';
  $('#account-id').value = stored.accountId || '';
  $('#extension-secret').value = stored.extensionSecret || '';
  $('#monitoring').checked = stored.monitoring !== false;
  if (stored.lastObservation) {
    const o = stored.lastObservation;
    $('#result').textContent = `Last classification: ${o.state} (${o.reason || 'no detail'})${o.sentAt ? ` · sent ${new Date(o.sentAt).toLocaleTimeString()}` : o.error ? ` · not sent: ${o.error}` : ''}`;
  }
  $('#status').textContent = 'Settings loaded locally. Nothing is sent until you configure a backend and secret.';
}

$('#save').addEventListener('click', async () => {
  const backendUrl = $('#backend-url').value.trim().replace(/\/+$/, '');
  const accountId = $('#account-id').value.trim();
  const extensionSecret = $('#extension-secret').value.trim();
  const monitoring = $('#monitoring').checked;
  if (backendUrl && !/^https?:\/\//.test(backendUrl)) { $('#status').textContent = 'Backend URL must start with http:// or https://'; return; }
  if (accountId && !UUID.test(accountId)) { $('#status').textContent = 'Account ID must be a valid UUID or empty.'; return; }
  if (extensionSecret && !SECRET.test(extensionSecret)) { $('#status').textContent = 'Extension secret looks invalid (expected 40–64 URL-safe characters).'; return; }
  await chrome.storage.local.set({ backendUrl, accountId, extensionSecret, monitoring });
  $('#status').textContent = 'Saved. ' + (backendUrl && accountId && extensionSecret ? (monitoring ? 'Monitoring is active.' : 'Monitoring is off — use the button below to send a single observation.') : 'Complete all three fields to enable sending.');
});

$('#observe').addEventListener('click', async () => {
  const result = $('#result');
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  let url;
  try { url = new URL(tab.url); } catch { result.textContent = 'Open https://claude.ai first.'; return; }
  if (url.protocol !== 'https:' || url.hostname !== 'claude.ai') { result.textContent = 'This tab is not claude.ai — open Claude and try again.'; return; }
  result.textContent = 'Classifying…';
  try {
    const response = await chrome.runtime.sendMessage({ type: 'rcc:observe-now' });
    if (!response) { result.textContent = 'No response from the background worker.'; return; }
    if (response.ok) result.textContent = 'Observation sent to your RCC backend.';
    else result.textContent = `Not sent: ${response.error || 'unknown error'}`;
    const stored = await chrome.storage.local.get(['lastObservation']);
    if (stored.lastObservation) result.textContent += ` (${stored.lastObservation.state}: ${stored.lastObservation.reason})`;
  } catch (error) { result.textContent = `Failed: ${String(error.message || error)}`; }
});

load();
