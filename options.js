'use strict';
const KEY = 'ltrainer.settings';
const savedEl = document.getElementById('saved');

async function load() {
  const bag = await browser.storage.local.get(KEY);
  const s = bag[KEY] || {};
  const mode = s.mode || 'full';
  document.querySelectorAll('input[name="mode"]').forEach(r => { r.checked = r.value === mode; });
  const scopeVal = s.scope === 'study' ? 'study' : 'chapter';
  document.querySelectorAll('input[name="scope"]').forEach(r => { r.checked = r.value === scopeVal; });
  const so = s.statsOpen || {};
  [['statsWeak', 'weak'], ['statsStrong', 'strong'], ['statsMissed', 'missed']].forEach(([id, key]) => {
    const el = document.getElementById(id);
    if (el) el.open = !!so[key]; // collapsed by default
  });
}
async function save(patch) {
  const bag = await browser.storage.local.get(KEY);
  const cur = bag[KEY] || {};
  await browser.storage.local.set({ [KEY]: { ...cur, ...patch } });
  savedEl.textContent = 'Saved.';
  setTimeout(() => { savedEl.textContent = ''; }, 2000);
}
document.querySelectorAll('input[name="mode"]').forEach(r => {
  r.addEventListener('change', () => save({ mode: r.value }));
});
document.querySelectorAll('input[name="scope"]').forEach(r => {
  r.addEventListener('change', () => save({ scope: r.value }));
});
[['statsWeak', 'weak'], ['statsStrong', 'strong'], ['statsMissed', 'missed']].forEach(([id]) => {
  const el = document.getElementById(id);
  if (!el) return;
  el.addEventListener('toggle', () => {
    const cur = {};
    [['statsWeak', 'weak'], ['statsStrong', 'strong'], ['statsMissed', 'missed']].forEach(([i2, k2]) => {
      const e2 = document.getElementById(i2);
      cur[k2] = !!(e2 && e2.open);
    });
    save({ statsOpen: cur });
  });
});
function esc(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function loadCatalogList() {
  const el = document.getElementById('catalogList');
  const bag = await browser.storage.local.get(null);
  const cat = (bag && bag['ltrainer.catalog']) || {};
  const entries = Object.values(cat).filter(e => e && e.path);
  if (!entries.length) {
    el.textContent = 'No lines scheduled yet — complete a line in a training session and it will appear here.';
    return;
  }
  // Day-granular due dates: floor legacy timestamps to local midnight for
  // display, and persist the migration so storage catches up.
  const Core = window.__LTrainerCore;
  if (Core && Core.startOfDayMs) {
    let catalogDirty = false;
    for (const e of entries) {
      if (typeof e.dueAt === 'number') {
        const f = Core.startOfDayMs(e.dueAt);
        if (f !== e.dueAt) { e.dueAt = f; catalogDirty = true; }
      }
    }
    if (catalogDirty) browser.storage.local.set({ 'ltrainer.catalog': cat }).catch(() => {});
  }
  entries.sort((a, b) => (a.dueAt || 0) - (b.dueAt || 0));
  const now = Date.now();
  const metaAll = (bag && bag['ltrainer.studyMeta']) || {};
  const studies = new Map();
  for (const e of entries) {
    if (!studies.has(e.studyId)) studies.set(e.studyId, { id: e.studyId, chapters: new Map() });
    const st = studies.get(e.studyId);
    if (!st.chapters.has(e.chapterId)) {
      st.chapters.set(e.chapterId, { name: e.chapterName || e.chapterId, studyId: e.studyId, chapterId: e.chapterId, items: [], sample: e });
    }
    st.chapters.get(e.chapterId).items.push(e);
  }
  const studyTitle = st => {
    const meta = metaAll[st.id];
    if (meta && meta.name) return meta.name;
    for (const g of st.chapters.values()) if (g.sample && g.sample.studyName) return g.sample.studyName;
    return 'Study ' + st.id;
  };
  const chapterOrderKey = g => {
    const meta = metaAll[g.studyId];
    if (meta && Array.isArray(meta.chapters)) {
      const i = meta.chapters.findIndex(c => c.id === g.chapterId);
      if (i >= 0) return i;
    }
    if (g.sample && typeof g.sample.chapterIndex === 'number') return g.sample.chapterIndex;
    const m = String(g.name).match(/^\s*(\d+)\./);
    return m ? parseInt(m[1], 10) : 999;
  };
  let html = '';
  const studyList = [...studies.values()].sort((a, b) => studyTitle(a).localeCompare(studyTitle(b)));
  for (const st of studyList) {
    html += `<h3 class="studyHead"><a href="https://lichess.org/study/${esc(st.id)}" target="_blank" rel="noopener">${esc(studyTitle(st))}</a></h3>`;
    const chapList = [...st.chapters.values()].sort((a, b) => (chapterOrderKey(a) - chapterOrderKey(b)) || a.name.localeCompare(b.name));
    for (const g of chapList) {
      const gk = `${g.studyId}/${g.chapterId}`;
      html += `<details class="chapterGroup" data-group="${esc(gk)}"><summary><a href="https://lichess.org/study/${esc(g.studyId)}/${esc(g.chapterId)}" target="_blank" rel="noopener">${esc(g.name)}</a> ${deleteChapterBtn(g)}</summary><ul>`;
      for (const e of g.items) {
        const due = e.dueAt <= now ? '<b>Due now</b>' : new Date(e.dueAt).toLocaleDateString();
        html += `<li><b>${esc(e.label || 'Line')}</b> — last ${e.lastPct ?? '—'}%` +
          ` (best ${e.bestPct ?? '—'}%) · ${e.reps || 0} reps · ${e.lapses || 0} lapses · next: ${due}</li>`;
      }
      html += '</ul></details>';
    }
  }
  el.innerHTML = html;
  const openState = ((bag && bag['ltrainer.settings']) || {}).catalogOpen || {};
  el.querySelectorAll('details.chapterGroup').forEach(d => { d.open = !!openState[d.dataset.group]; });
  const missingMeta = [...studies.keys()].filter(id => !metaAll[id]);
  if (missingMeta.length) ensureStudyMeta(missingMeta);
}

const metaFetching = new Set();
async function ensureStudyMeta(ids) {
  const missing = ids.filter(id => !metaFetching.has(id));
  if (!missing.length) return;
  missing.forEach(id => metaFetching.add(id));
  try {
    const bag = await browser.storage.local.get('ltrainer.studyMeta');
    const meta = (bag && bag['ltrainer.studyMeta']) || {};
    let changed = false;
    await Promise.all(missing.map(async id => {
      try {
        const r = await fetch(`https://lichess.org/api/study/${id}.pgn`, { credentials: 'include' });
        if (!r.ok) return;
        const games = window.__LTrainerCore.parseStudyPgn(await r.text());
        if (games.length) {
          meta[id] = { name: games[0].headers.StudyName || null, chapters: games.map(g => ({ id: g.chapterId, name: g.chapterName })) };
          changed = true;
        }
      } catch (e) { /* offline/private study: fall back to entry data */ }
    }));
    if (changed) {
      await browser.storage.local.set({ 'ltrainer.studyMeta': meta });
      loadCatalogList();
    }
  } catch (e) { /* best-effort */ }
}

function deleteChapterBtn(g) {
  return `<button class="secondary del-chapter" data-delete-chapter data-study="${esc(g.studyId)}" data-chapter="${esc(g.chapterId)}" data-name="${esc(g.name)}">Delete chapter data</button>`;
}

async function deleteChapterData(studyId, chapterId, name) {
  if (!confirm(`Delete ALL training data for "${name}"?\n\nThis clears its review catalog entries, lifetime statistics, and any saved session for this chapter. This cannot be undone.`)) return;
  const bag = await browser.storage.local.get(null);
  const cat = { ...((bag && bag['ltrainer.catalog']) || {}) };
  const stats = { ...((bag && bag['ltrainer.stats']) || {}) };
  let nCat = 0, nStats = 0;
  for (const [k, e] of Object.entries(cat)) {
    if (e && e.studyId === studyId && e.chapterId === chapterId) { delete cat[k]; nCat++; }
  }
  for (const [k, e] of Object.entries(stats)) {
    if (e && e.studyId === studyId && e.chapterId === chapterId) { delete stats[k]; nStats++; }
  }
  const sessionKey = `ltrainer.session.${studyId}.${chapterId}`;
  const hadSession = !!(bag && bag[sessionKey]);
  await browser.storage.local.set({ 'ltrainer.catalog': cat, 'ltrainer.stats': stats });
  await browser.storage.local.remove(sessionKey);
  savedEl.textContent = `Deleted "${name}": ${nCat} catalog, ${nStats} stats${hadSession ? ', 1 saved session' : ''}.`;
  loadCatalogList();
  loadStatsList();
}

document.addEventListener('click', ev => {
  const b = ev.target.closest && ev.target.closest('[data-delete-chapter]');
  if (!b) return;
  ev.preventDefault(); // inside a <summary>: don't also toggle the group
  deleteChapterData(b.dataset.study, b.dataset.chapter, b.dataset.name || 'this chapter');
});

// Catalog chapter groups: persist open/closed state; chapter-title links
// open in a new tab without toggling the group.
const catalogListEl = document.getElementById('catalogList');
catalogListEl.addEventListener('toggle', ev => {
  const d = ev.target;
  if (!d || !d.classList || !d.classList.contains('chapterGroup')) return;
  const cur = {};
  document.querySelectorAll('details.chapterGroup').forEach(x => { cur[x.dataset.group] = !!x.open; });
  save({ catalogOpen: cur });
}, true);
catalogListEl.addEventListener('click', ev => {
  const a = ev.target.closest && ev.target.closest('summary a');
  if (!a) return;
  ev.preventDefault();
  ev.stopPropagation();
  window.open(a.href, '_blank', 'noopener');
}, true);

document.getElementById('clearCatalog').addEventListener('click', async () => {
  if (!confirm('Delete ALL training data from this browser?\n\nThis clears the entire review catalog, all lifetime statistics, and every saved session. This cannot be undone.')) return;
  const bag = await browser.storage.local.get(null);
  const sessionKeys = Object.keys(bag || {}).filter(k => k.startsWith('ltrainer.session.'));
  await browser.storage.local.remove(['ltrainer.catalog', 'ltrainer.stats', ...sessionKeys]);
  savedEl.textContent = 'All training data deleted.';
  loadCatalogList();
  loadStatsList();
});

async function loadStatsList() {
  const bag = await browser.storage.local.get(null);
  const entries = Object.values((bag && bag['ltrainer.stats']) || {}).filter(e => e && e.path);
  const acc = e => (e.totalMoves ? Math.round((e.correctMoves / e.totalMoves) * 1000) / 10 : null);
  const link = e => `https://lichess.org/study/${esc(e.studyId)}/${esc(e.chapterId)}`;
  const row = e => `<li><a href="${link(e)}" target="_blank" rel="noopener">${esc(e.label || 'Line')}</a>` +
    ` — ${acc(e)}% lifetime (${e.correctMoves}/${e.totalMoves} moves) · ${e.misses} missed · ` +
    `${e.perfects} perfect · ${e.completions} completion${e.completions === 1 ? '' : 's'} · last ${e.lastPct ?? '—'}%` +
    ` · <span>${esc(e.chapterName || '')}</span></li>`;
  if (!entries.length) {
    document.getElementById('statsSummary').textContent = 'No completed lines recorded yet.';
    document.getElementById('weakList').innerHTML = '<li>None yet</li>';
    document.getElementById('strongList').innerHTML = '<li>None yet</li>';
    document.getElementById('missedList').innerHTML = '<li>None yet</li>';
    return;
  }
  // Per-chapter summary
  const groups = new Map();
  for (const e of entries) {
    const gk = `${e.studyId}/${e.chapterId}`;
    if (!groups.has(gk)) groups.set(gk, { name: e.chapterName || e.chapterId, studyId: e.studyId, chapterId: e.chapterId, lines: 0, completions: 0, moves: 0, correct: 0, perfects: 0, lapses: 0 });
    const g = groups.get(gk);
    g.lines++; g.completions += e.completions; g.moves += e.totalMoves; g.correct += e.correctMoves;
    g.perfects += e.perfects; g.lapses += e.lapses;
  }
  document.getElementById('statsSummary').innerHTML = '<ul>' + [...groups.values()].map(g => {
    const a = g.moves ? Math.round((g.correct / g.moves) * 1000) / 10 : null;
    return `<li><a href="https://lichess.org/study/${esc(g.studyId)}/${esc(g.chapterId)}" target="_blank" rel="noopener"><b>${esc(g.name)}</b></a>` +
      ` — ${g.lines} lines · ${a}% lifetime (${g.correct}/${g.moves} moves) · ${g.perfects} perfect · ${g.lapses} lapses · ${g.completions} completions ${deleteChapterBtn(g)}</li>`;
  }).join('') + '</ul>';
  const withAcc = entries.filter(e => acc(e) !== null);
  const weakest = [...withAcc].sort((x, y) => (acc(x) - acc(y)) || (y.misses - x.misses));
  const strongest = [...withAcc].sort((x, y) => (acc(y) - acc(x)) || (y.completions - x.completions));
  const mostMissed = [...entries].filter(e => e.misses > 0).sort((x, y) => y.misses - x.misses);
  document.getElementById('weakList').innerHTML = weakest.length ? weakest.map(row).join('') : '<li>None yet</li>';
  document.getElementById('strongList').innerHTML = strongest.length ? strongest.map(row).join('') : '<li>None yet</li>';
  document.getElementById('missedList').innerHTML = mostMissed.length ? mostMissed.map(row).join('') : '<li>No missed moves recorded</li>';
}

// Live refresh: completions happen in Lichess tabs; without this the page
// would keep showing the snapshot from when it was loaded.
if (browser.storage && browser.storage.onChanged) {
  browser.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes['ltrainer.catalog'] || changes['ltrainer.stats']) {
      loadCatalogList();
      loadStatsList();
    }
  });
}
window.addEventListener('focus', () => { loadCatalogList(); loadStatsList(); });

const C = window.__LTrainerCore;

async function exportData() {
  const bag = await browser.storage.local.get(null);
  const sessions = {};
  for (const [k, v] of Object.entries(bag || {})) {
    if (k.startsWith('ltrainer.session.')) sessions[k] = v;
  }
  const payload = {
    format: 'lichess-variation-trainer',
    version: 1,
    exportedAt: new Date().toISOString(),
    catalog: bag['ltrainer.catalog'] || {},
    stats: bag['ltrainer.stats'] || {},
    sessions,
  };
  const blob = new Blob([JSON.stringify(payload, null, 1)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `lichess-variation-trainer-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  savedEl.textContent = `Exported ${Object.keys(payload.catalog).length} catalog lines, ${Object.keys(payload.stats).length} stat lines, ${Object.keys(sessions).length} sessions.`;
}

async function importData(file) {
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (!data || typeof data !== 'object' || (!data.catalog && !data.stats && !data.sessions)) {
      throw new Error('not a Variation Trainer export');
    }
    if (data.version && data.version > 1) throw new Error(`export version ${data.version} is newer than this extension understands`);
    if (!confirm('Merge this training data into this browser? Entries with more progress are kept on conflicts.')) return;
    const bag = await browser.storage.local.get(null);
    const existingSessions = {};
    for (const [k, v] of Object.entries(bag || {})) {
      if (k.startsWith('ltrainer.session.')) existingSessions[k] = v;
    }
    const mergedCatalog = C.mergeCatalogs(bag['ltrainer.catalog'] || {}, data.catalog || {});
    const mergedStats = C.mergeStats(bag['ltrainer.stats'] || {}, data.stats || {});
    const mergedSessions = C.mergeSessions(existingSessions, data.sessions || {});
    await browser.storage.local.set({
      'ltrainer.catalog': mergedCatalog,
      'ltrainer.stats': mergedStats,
      ...mergedSessions,
    });
    savedEl.textContent = `Imported ✓ (${Object.keys(data.catalog || {}).length} catalog, ${Object.keys(data.stats || {}).length} stats, ${Object.keys(data.sessions || {}).length} sessions merged)`;
    loadCatalogList();
    loadStatsList();
  } catch (e) {
    savedEl.textContent = 'Import failed: ' + (e && e.message ? e.message : e);
  }
}

document.getElementById('exportBtn').addEventListener('click', exportData);
const importFileEl = document.getElementById('importFile');
document.getElementById('importBtn').addEventListener('click', () => importFileEl.click());
importFileEl.addEventListener('change', () => {
  importData(importFileEl.files && importFileEl.files[0]);
  importFileEl.value = '';
});

load();
loadCatalogList();
loadStatsList();
