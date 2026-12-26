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

let metaUpgradeAttempted = false;
/** Fetch study name + chapter order from the study PGN headers for
 *  studies missing from the metadata cache; persists and re-renders. */
async function ensureStudyMeta(ids) {
  try {
    const bag = await browser.storage.local.get('ltrainer.studyMeta');
    const meta = (bag && bag['ltrainer.studyMeta']) || {};
    let changed = false;
    await Promise.all(ids.map(async id => {
      try {
        const r = await fetch(`https://lichess.org/api/study/${id}.pgn`, { credentials: 'include' });
        if (!r.ok) return;
        const games = window.__LTrainerCore.parseStudyPgn(await r.text());
        if (games.length) {
          meta[id] = { name: games[0].headers.StudyName || null, chapters: games.map(g => ({ id: g.chapterId, name: g.chapterName })) };
          changed = true;
        }
      } catch (e) { /* offline/private study: keep fallback titles */ }
    }));
    if (changed) await browser.storage.local.set({ 'ltrainer.studyMeta': meta });
    return changed;
  } catch (e) { return false; }
}

async function loadDue() {
  const box = document.getElementById('dueBox');
  let catalog = {};
  try {
    const bag = await browser.storage.local.get(CATALOG_KEY);
    catalog = bag[CATALOG_KEY] || {};
  } catch (e) { /* empty below */ }
  let metaAll = {};
  try {
    const mb = await browser.storage.local.get('ltrainer.studyMeta');
    metaAll = (mb && mb['ltrainer.studyMeta']) || {};
  } catch (e) { /* fall back to entry data */ }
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
  const studies = new Map();
  for (const e of due) {
    if (!studies.has(e.studyId)) studies.set(e.studyId, { id: e.studyId, chapters: new Map() });
    const st = studies.get(e.studyId);
    if (!st.chapters.has(e.chapterId)) {
      st.chapters.set(e.chapterId, { name: e.chapterName || e.chapterId, chapterId: e.chapterId, count: 0, sample: e });
    }
    st.chapters.get(e.chapterId).count++;
  }
  const studyTitle = st => {
    const meta = metaAll[st.id];
    if (meta && meta.name) return meta.name;
    for (const g of st.chapters.values()) if (g.sample && g.sample.studyName) return g.sample.studyName;
    return 'Study ' + st.id;
  };
  const chapterOrderKey = g => {
    const meta = metaAll[g.sample.studyId];
    if (meta && Array.isArray(meta.chapters)) {
      const i = meta.chapters.findIndex(c => c.id === g.chapterId);
      if (i >= 0) return i;
    }
    if (typeof g.sample.chapterIndex === 'number') return g.sample.chapterIndex;
    const m = String(g.name).match(/^\s*(\d+)\./);
    return m ? parseInt(m[1], 10) : 999;
  };
  let html = `<div class="dueHead">⏰ ${due.length} line${due.length === 1 ? '' : 's'} due</div>`;
  // The shortcut only earns its place when everything due is in ONE study
  // (it spans that study's chapters). With multiple studies involved the
  // per-chapter rows below already cover it — sessions are per-study.
  if (studies.size === 1) html += '<button id="reviewAll">▶ Review all due</button>';
  const studyList = [...studies.values()].sort((a, b) => studyTitle(a).localeCompare(studyTitle(b)));
  for (const st of studyList) {
    html += `<div class="group studyHead">♟ ${esc(studyTitle(st))}</div><ol class="lines">`;
    const chapList = [...st.chapters.values()].sort((a, b) => (chapterOrderKey(a) - chapterOrderKey(b)) || a.name.localeCompare(b.name));
    for (const g of chapList) {
      html += `<li class="clickable dueRow" data-study="${esc(st.id)}" data-chapter="${esc(g.chapterId)}">`
        + `<span class="lab">${esc(g.name)}</span><span class="cnt">${g.count} due</span></li>`;
    }
    html += '</ol>';
  }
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
  const missingMeta = [...studies.keys()].filter(id => !metaAll[id]);
  if (missingMeta.length && !metaUpgradeAttempted) {
    metaUpgradeAttempted = true;
    ensureStudyMeta(missingMeta).then(changed => { if (changed) loadDue(); });
  }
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
