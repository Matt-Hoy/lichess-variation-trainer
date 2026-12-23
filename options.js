'use strict';
const KEY = 'ltrainer.settings';
const savedEl = document.getElementById('saved');

async function load() {
  const bag = await browser.storage.local.get(KEY);
  const mode = (bag[KEY] && bag[KEY].mode) || 'full';
  document.querySelectorAll('input[name="mode"]').forEach(r => { r.checked = r.value === mode; });
}
async function save(mode) {
  await browser.storage.local.set({ [KEY]: { mode } });
  savedEl.textContent = 'Saved.';
  setTimeout(() => { savedEl.textContent = ''; }, 2000);
}
document.querySelectorAll('input[name="mode"]').forEach(r => {
  r.addEventListener('change', () => save(r.value));
});
load();
