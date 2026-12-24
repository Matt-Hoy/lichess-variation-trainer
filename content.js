/* Content script (isolated world).
 * 1. Injects core.js + page.js into the page world (needed to reach
 *    window.site.analysis, Lichess's own controller graph).
 * 2. Bridges storage requests from page.js via postMessage. */
(() => {
  'use strict';
  const NS = 'lichess-variation-trainer';

  function inject(file, async) {
    const s = document.createElement('script');
    s.src = browser.runtime.getURL(file);
    s.async = !!async;
    (document.head || document.documentElement).appendChild(s);
    return s;
  }
  // async=false keeps execution order: core before page.
  inject('core.js', false);
  inject('page.js', false);

  window.addEventListener('message', async ev => {
    if (ev.source !== window) return;
    const d = ev.data;
    if (!d || d.ns !== NS || d.kind !== 'storage') return;
    const { id, op, key, value } = d;
    try {
      let result;
      if (op === 'get') {
        const bag = await browser.storage.local.get(key);
        result = bag ? bag[key] : undefined;
      } else if (op === 'set') {
        await browser.storage.local.set({ [key]: value });
        result = true;
      } else if (op === 'remove') {
        await browser.storage.local.remove(key);
        result = true;
      }
      window.postMessage({ ns: NS, kind: 'storage-result', id, value: result }, '*');
    } catch (e) {
      window.postMessage({ ns: NS, kind: 'storage-result', id, error: String(e) }, '*');
    }
  });

  // Forward settings changes (e.g. made in the options tab) to the panel page.
  if (browser.storage && browser.storage.onChanged) {
    browser.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      const ch = changes['ltrainer.settings'];
      if (ch) {
        window.postMessage({ ns: NS, kind: 'settings-changed', value: ch.newValue }, '*');
      }
    });
  }

  // Toolbar popup -> toggle panel
  browser.runtime.onMessage.addListener(msg => {
    if (msg && msg.type === 'toggle-panel') {
      window.postMessage({ ns: NS, kind: 'toggle-panel' }, '*');
    }
  });

})();
