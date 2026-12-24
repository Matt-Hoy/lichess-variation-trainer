'use strict';
const KEY = 'ltrainer.settings';
const savedEl = document.getElementById('saved');

async function load() {
  const bag = await browser.storage.local.get(KEY);
  const s = bag[KEY] || {};
  const mode = s.mode || 'full';
  document.querySelectorAll('input[name="mode"]').forEach(r => { r.checked = r.value === mode; });
  const sp = ['never', 'lapsed', 'always'].includes(s.schedulePerfect) ? s.schedulePerfect : 'never';
  document.querySelectorAll('input[name="schedulePerfect"]').forEach(r => { r.checked = r.value === sp; });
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
document.querySelectorAll('input[name="schedulePerfect"]').forEach(r => {
  r.addEventListener('change', () => save({ schedulePerfect: r.value }));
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
  entries.sort((a, b) => (a.dueAt || 0) - (b.dueAt || 0));
  const now = Date.now();
  const groups = new Map();
  for (const e of entries) {
    const gk = `${e.studyId}/${e.chapterId}`;
    if (!groups.has(gk)) groups.set(gk, { name: e.chapterName || e.chapterId, studyId: e.studyId, chapterId: e.chapterId, items: [] });
    groups.get(gk).items.push(e);
  }
  let html = '';
  for (const g of groups.values()) {
    html += `<h3><a href="https://lichess.org/study/${esc(g.studyId)}/${esc(g.chapterId)}" target="_blank" rel="noopener">${esc(g.name)}</a></h3><ul>`;
    for (const e of g.items) {
      const due = e.dueAt <= now ? '<b>Due now</b>' : new Date(e.dueAt).toLocaleDateString();
      html += `<li><b>${esc(e.label || 'Line')}</b> — last ${e.lastPct ?? '—'}%` +
        ` (best ${e.bestPct ?? '—'}%) · ${e.reps || 0} reps · ${e.lapses || 0} lapses · next: ${due}</li>`;
    }
    html += '</ul>';
  }
  el.innerHTML = html;
}

document.getElementById('clearCatalog').addEventListener('click', async () => {
  if (!confirm('Delete the entire spaced-repetition catalog? All scheduling history will be lost.')) return;
  await browser.storage.local.remove('ltrainer.catalog');
  loadCatalogList();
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
      ` — ${g.lines} lines · ${a}% lifetime (${g.correct}/${g.moves} moves) · ${g.perfects} perfect · ${g.lapses} lapses · ${g.completions} completions</li>`;
  }).join('') + '</ul>';
  const withAcc = entries.filter(e => acc(e) !== null);
  const weakest = [...withAcc].sort((x, y) => (acc(x) - acc(y)) || (y.misses - x.misses)).slice(0, 10);
  const strongest = [...withAcc].sort((x, y) => (acc(y) - acc(x)) || (y.completions - x.completions)).slice(0, 10);
  const mostMissed = [...entries].filter(e => e.misses > 0).sort((x, y) => y.misses - x.misses).slice(0, 10);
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

load();
loadCatalogList();
loadStatsList();
