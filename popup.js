'use strict';
const CATALOG_KEY = 'ltrainer.catalog';
const PENDING_KEY = 'ltrainer.pending';
const DAY_MS = 86400000;

function esc(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** Queue a homework request for the trainer panel (consumed once on the
 *  chapter page), then navigate this tab to the chapter. */
async function openChapter(studyId, chapterId, pending) {
  pending.at = Date.now();
  try { await browser.storage.local.set({ [PENDING_KEY]: pending }); } catch (e) { /* panel just won't auto-start */ }
  const url = `https://lichess.org/study/${studyId}/${chapterId}`;
  try {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    if (tab && tab.url && tab.url.startsWith('https://lichess.org/study/')) {
      await browser.tabs.update(tab.id, { url });
    } else {
      await browser.tabs.create({ url });
    }
  } catch (e) { /* popup closing anyway */ }
  window.close();
}

async function loadDue() {
  const box = document.getElementById('dueBox');
  let catalog = {};
  try {
    const bag = await browser.storage.local.get(CATALOG_KEY);
    catalog = bag[CATALOG_KEY] || {};
  } catch (e) { /* empty below */ }
  // Day-granular due dates: floor legacy timestamps to local midnight so
  // everything due "today" counts as due (persisted by panel/options).
  const Core = window.__LTrainerCore;
  if (Core && Core.startOfDayMs) {
    for (const e of Object.values(catalog)) {
      if (e && typeof e.dueAt === 'number') e.dueAt = Core.startOfDayMs(e.dueAt);
    }
  }
  const now = Date.now();
  const all = Object.values(catalog).filter(e => e && typeof e.dueAt === 'number' && e.studyId);
  const due = all.filter(e => e.dueAt <= now).sort((a, b) => a.dueAt - b.dueAt);
  if (!due.length) {
    const future = all.filter(e => e.dueAt > now).sort((a, b) => a.dueAt - b.dueAt);
    box.innerHTML = future.length
      ? `<div class="none">✓ Nothing due right now.<br><span class="cnt">Next review in ${Math.max(1, Math.ceil((future[0].dueAt - now) / DAY_MS))}d</span></div>`
      : '<div class="none">✓ Nothing due right now.<br><span class="cnt">Train a session and your lines will schedule here.</span></div>';
    return;
  }
  const groups = new Map();
  for (const e of due) {
    const k = e.studyId + '/' + e.chapterId;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(e);
  }
  const studies = new Set(due.map(e => e.studyId));
  let html = `<div class="dueHead">⏰ ${due.length} line${due.length === 1 ? '' : 's'} due</div>`;
  // The shortcut only earns its place when everything due is in ONE study
  // (it spans that study's chapters). With multiple studies involved the
  // per-chapter rows below already cover it — sessions are per-study.
  if (studies.size === 1) html += '<button id="reviewAll">▶ Review all due</button>';
  html += '<ol class="lines">';
  for (const entries of groups.values()) {
    const first = entries[0];
    html += `<li class="clickable dueRow" data-study="${esc(first.studyId)}" data-chapter="${esc(first.chapterId)}">`
      + `<span class="lab">♟ ${esc(first.chapterName || first.chapterId)}</span><span class="cnt">${entries.length} due</span></li>`;
  }
  html += '</ol>';
  box.innerHTML = html;
  const reviewAllBtn = document.getElementById('reviewAll');
  if (reviewAllBtn) {
    reviewAllBtn.addEventListener('click', () => {
      openChapter(due[0].studyId, due[0].chapterId, { kind: 'dueAll', studyId: due[0].studyId });
    });
  }
  box.querySelectorAll('li.dueRow').forEach(li => {
    li.addEventListener('click', () => {
      openChapter(li.dataset.study, li.dataset.chapter,
        { kind: 'due', studyId: li.dataset.study, chapterId: li.dataset.chapter });
    });
  });
}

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
loadDue();
