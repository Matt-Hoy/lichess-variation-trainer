'use strict';
document.getElementById('toggle').addEventListener('click', async () => {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  if (tab) {
    try { await browser.tabs.sendMessage(tab.id, { type: 'toggle-panel' }); }
    catch (e) { /* not a lichess study tab */ }
  }
  window.close();
});
document.getElementById('openOptions').addEventListener('click', () => {
  browser.runtime.openOptionsPage();
  window.close();
});
