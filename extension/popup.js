'use strict';
document.getElementById('inspect').addEventListener('click', async () => {
  const result = document.getElementById('result');
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const url = new URL(tab.url);
    if (url.protocol !== 'https:' || url.hostname !== 'claude.ai') { result.textContent = 'Open https://claude.ai first.'; return; }
    const [{ result: observed }] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => {
      // Use rendered text only; never transmit or retain page text.
      const text = document.body?.innerText || '';
      const possibleLimit = /(?:usage limit|message limit|rate limit|limit reached|out of (?:messages|usage))/i.test(text);
      return { possibleLimit };
    } });
    result.textContent = observed.possibleLimit ? 'Possible usage-limit text visible. Verify in Claude; this is not a confirmed state.' : 'No recognizable usage-limit text found. Session state is unknown.';
  } catch { result.textContent = 'Unable to inspect this page. Reload Claude and try again.'; }
});
