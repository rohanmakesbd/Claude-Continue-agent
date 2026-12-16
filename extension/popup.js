'use strict';
const $ = selector => document.querySelector(selector);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
async function loadProfile() {
  const stored = await chrome.storage.local.get(['profileId','accountName','accountId']);
  const profileId = stored.profileId || crypto.randomUUID();
  await chrome.storage.local.set({ profileId });
  $('#account-name').value = stored.accountName || '';
  $('#account-id').value = stored.accountId || '';
  $('#profile-status').textContent = stored.accountName ? `Selected locally: ${stored.accountName}` : 'No RCC account selected';
  $('#profile-id').textContent = `This Chrome profile ID: ${profileId}`;
}
$('#save-profile').addEventListener('click', async () => {
  const accountName = $('#account-name').value.trim();
  const accountId = $('#account-id').value.trim();
  if (accountId && !UUID.test(accountId)) { $('#profile-status').textContent = 'Invalid account ID; use a valid UUID or leave blank.'; return; }
  await chrome.storage.local.set({ accountName, accountId });
  $('#profile-status').textContent = accountName ? `Saved locally: ${accountName}` : 'Local account selection cleared';
});
$('#inspect').addEventListener('click', async () => {
  const result = $('#result');
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const url = new URL(tab.url);
    if (url.protocol !== 'https:' || url.hostname !== 'claude.ai') { result.textContent = 'Open https://claude.ai first.'; return; }
    const [{ result: observed }] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => {
      // Rendered text only. The value stays in this tab and is never transmitted.
      const text = document.body?.innerText || '';
      const possibleLimit = /(?:usage limit|message limit|rate limit|limit reached|out of (?:messages|usage))/i.test(text);
      const questionVisible = Boolean(document.querySelector('[role="dialog"] [role="radio"], [role="dialog"] button[aria-pressed], [data-testid*="question"]'));
      const waitingVisible = Boolean(document.querySelector('button[aria-label*="Stop" i], button[title*="Stop" i]'));
      return { possibleLimit, questionVisible, waitingVisible };
    } });
    const findings = [];
    findings.push(observed.possibleLimit ? 'Possible usage-limit text (unverified)' : 'No recognizable usage-limit text; quota state unknown');
    if (observed.questionVisible) findings.push('Question-like controls visible; verify manually');
    if (observed.waitingVisible) findings.push('Generation-control indicator found; activity is not confirmed');
    result.textContent = findings.join(' · ');
  } catch { result.textContent = 'Unable to inspect. Reload Claude and try again.'; }
});
loadProfile().catch(() => { $('#profile-status').textContent = 'Unable to load local extension storage.'; });
