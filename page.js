/* Page-world script.
 * Hooks Lichess's own gamebook controller (window.site.analysis.gamebookPlay())
 * and replaces its mainline-only state machine with a target-line state
 * machine, so a study chapter's variations can be trained one shuffled line
 * at a time with per-move first-attempt scoring.
 * Storage goes through the content script (postMessage bridge). */
(() => {
  'use strict';
  if (window.__LTrainerBooted) return;
  window.__LTrainerBooted = true;

  const C = window.__LTrainerCore;
  const NS = 'lichess-variation-trainer';
  if (!C) return;

  /* ---------------- storage bridge ---------------- */
  let msgSeq = 0;
  const pending = new Map();
  window.addEventListener('message', ev => {
    if (ev.source !== window) return;
    const d = ev.data;
    if (!d || d.ns !== NS) return;
    if (d.kind === 'storage-result' && pending.has(d.id)) {
      const p = pending.get(d.id);
      pending.delete(d.id);
      if (d.error) p.reject(new Error(d.error)); else p.resolve(d.value);
    }
    if (d.kind === 'toggle-panel') togglePanel();
  });
  function storage(op, key, value) {
    const id = ++msgSeq;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      window.postMessage({ ns: NS, kind: 'storage', id, op, key, value }, '*');
      setTimeout(() => {
        if (pending.has(id)) { pending.delete(id); reject(new Error('storage timeout')); }
      }, 5000);
    });
  }
  const settingsKey = 'ltrainer.settings';
  const sessionKey = (studyId, chapterId) => `ltrainer.session.${studyId}.${chapterId}`;
  let settings = { mode: 'full', hidden: false };
  async function loadSettings() {
    try {
      const v = await storage('get', settingsKey);
      if (v) {
        if (v.mode === 'full' || v.mode === 'branch') settings.mode = v.mode;
        settings.hidden = !!v.hidden;
      }
    } catch (e) { /* keep defaults */ }
  }
  function saveSettings() { storage('set', settingsKey, settings).catch(() => {}); }

  /* ---------------- session state ---------------- */
  let session = null;      // core session object (plain JSON)
  let currentItem = null;
  let loadedForChapter = null; // "studyId/chapterId" session was loaded for
  let saveTimer = null;
  function saveSession() {
    if (!session) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      storage('set', sessionKey(session.studyId, session.chapterId), session).catch(() => {});
    }, 150);
  }

  /* ---------------- Lichess handles ---------------- */
  function getAnalysis() {
    return window.site && window.site.analysis ? window.site.analysis : null;
  }
  let analysis = null;
  let gp = null;
  let orig = null;
  let patchedGp = null;

  const askedSolution = new Set(); // position paths where solution was viewed
  let prevPath = '';
  let positioning = false;
  let awaitingAdvance = false;
  let autoTimer = null;

  function studyInfo(a) {
    const study = a.study;
    const chapter = study && typeof study.currentChapter === 'function' ? study.currentChapter() : null;
    return {
      studyId: study && study.data ? study.data.id : null,
      chapterId: chapter ? chapter.id : null,
      chapterName: chapter ? chapter.name : '(chapter)',
      orientation: a.data && a.data.orientation ? a.data.orientation : 'white',
      rootPly: a.tree && a.tree.root ? a.tree.root.ply : 0,
    };
  }

  function positionColor(node) {
    // colour to move at this node
    return node.ply % 2 === 0 ? 'white' : 'black';
  }

  function sessionActive() {
    return !!session && session.status === 'active' && !!currentItem;
  }

  /** Child of `node` that continues the current target line from `path`. */
  function acceptedChild(node, path) {
    if (!currentItem) return (node.children || []).find(C.isPermanent);
    const nextId = currentItem.path.slice(path.length, path.length + 2);
    if (!nextId) return undefined;
    return (node.children || []).find(c => c.id === nextId && C.isPermanent(c));
  }

  function patchGp() {
    const a = analysis;
    if (!a || typeof a.gamebookPlay !== 'function') return false;
    const g = a.gamebookPlay();
    if (!g) return false;
    gp = g;
    if (patchedGp === g) return true;
    orig = { makeState: g.makeState, next: g.next, retry: g.retry, solution: g.solution };
    g.makeState = () => ourMakeState();
    g.next = () => ourNext();
    g.retry = () => ourRetry();
    g.solution = () => ourSolution();
    patchedGp = g;
    return true;
  }

  function unpatchGp() {
    if (patchedGp && orig) {
      patchedGp.makeState = orig.makeState;
      patchedGp.next = orig.next;
      patchedGp.retry = orig.retry;
      patchedGp.solution = orig.solution;
    }
    patchedGp = null;
    orig = null;
  }

  /* ---------------- gamebook state machine ---------------- */
  function ourMakeState() {
    const a = analysis, g = gp;
    if (!a || !g) return;
    if (!sessionActive()) { if (orig && orig.makeState) orig.makeState(); return; }

    clearTimeout(autoTimer);
    const node = a.node;
    const nodeComment = (node.comments || [])[0];
    const state = {
      init: a.path === '',
      comment: nodeComment ? nodeComment.text : undefined,
      showHint: false,
      feedback: undefined,
    };
    const parPath = a.path.slice(0, -2);
    const parNode = a.tree.nodeAtPath(parPath);
    const navigateBack = prevPath.length > a.path.length && prevPath.startsWith(a.path);
    prevPath = a.path;
    g.path = a.path;

    if (state.init && awaitingAdvance && !positioning) {
      awaitingAdvance = false;
      g.state = state;
      // Defer: jumping inside makeState would re-enter Lichess's jump path.
      setTimeout(() => advanceToNext(), 0);
      return;
    }

    const onTarget = currentItem.path.startsWith(a.path);
    const acc = onTarget ? acceptedChild(node, a.path) : acceptedChild(parNode, parPath);

    // Transposition: played move reaches the accepted position via another
    // node; remap onto the target path without scoring yet.
    if (!onTarget && a.path !== '' && acc && samePosition(acc, node)) {
      a.userJump(parPath + acc.id);
      return;
    }

    const isBad = a.path !== '' && !onTarget;
    if (isBad) {
      state.feedback = 'bad';
      if (!state.comment) state.comment = (acc && acc.gamebook && acc.gamebook.deviation) || undefined;
    } else if (!acc) {
      state.feedback = 'end';
    } else if (g.isMyMove()) {
      state.feedback = 'play';
      state.hint = node.gamebook ? node.gamebook.hint : undefined;
    } else {
      state.feedback = 'good';
    }

    // ---- scoring (first attempt per user-move position only) ----
    if (!positioning && !navigateBack && currentItem && !currentItem.done) {
      const parWasMyMove = positionColor(parNode) === session.orientation;
      if (state.feedback === 'bad' && parWasMyMove) {
        if (C.recordResult(currentItem, parPath, false)) { saveSession(); refreshPanelStats(); }
      } else if (onTarget && parWasMyMove && a.path.length === parPath.length + 2) {
        const correct = !askedSolution.has(parPath);
        askedSolution.delete(parPath);
        if (C.recordResult(currentItem, parPath, correct)) { saveSession(); refreshPanelStats(); }
      }
    }

    g.state = state;

    // ---- line completion ----
    if (state.feedback === 'end' && onTarget && a.path === currentItem.path && !currentItem.done && !positioning) {
      C.finishItem(currentItem);
      awaitingAdvance = true;
      saveSession();
      refreshPanelStats();
      renderList();
    }

    // ---- auto-advance opponent moves / retry wrong moves ----
    if (!state.comment) {
      if (state.feedback === 'good') {
        autoTimer = setTimeout(() => { if (gp && gp.state === state) ourNext(); }, a.path ? 350 : 600);
      } else if (state.feedback === 'bad') {
        autoTimer = setTimeout(() => { if (gp && gp.state === state) ourRetry(); }, 900);
      }
    }
  }

  function samePosition(n1, n2) {
    if (!n1.fen || !n2.fen) return false;
    return n1.fen.split(' ').slice(0, 4).join(' ') === n2.fen.split(' ').slice(0, 4).join(' ');
  }

  function ourNext() {
    const a = analysis, g = gp;
    if (!a || !g) return;
    if (!sessionActive()) { if (orig && orig.next) orig.next(); return; }
    if (!g.isMyMove()) {
      const child = acceptedChild(a.node, a.path);
      if (child) a.userJump(a.path + child.id);
    }
    if (typeof g.redraw === 'function') g.redraw();
  }

  function ourRetry() {
    const a = analysis, g = gp;
    if (!a || !g) return;
    if (!sessionActive()) { if (orig && orig.retry) orig.retry(); return; }
    if (a.path === '') { ourMakeState(); }
    else a.userJump(a.path.slice(0, -2));
    if (typeof g.redraw === 'function') g.redraw();
  }

  function ourSolution() {
    const a = analysis, g = gp;
    if (!a || !g) return;
    if (!sessionActive()) { if (orig && orig.solution) orig.solution(); return; }
    askedSolution.add(a.path);
    const child = acceptedChild(a.node, a.path);
    if (child && child.uci && a.chessground) {
      a.chessground.setShapes([{
        orig: child.uci.slice(0, 2),
        dest: child.uci.slice(2, 4),
        brush: 'green',
      }]);
    }
    if (typeof g.redraw === 'function') g.redraw();
  }

  /* ---------------- session flow ---------------- */
  function collectLines() {
    return C.enumerateLeafLines(analysis.tree.root, analysis);
  }

  function startLine(index) {
    const item = session.items[index];
    if (!item) return;
    currentItem = item;
    session.currentIndex = index;
    askedSolution.clear();
    awaitingAdvance = false;
    positioning = true;
    prevPath = item.startPath || '';
    analysis.userJump(item.startPath || '');
    setTimeout(() => { positioning = false; }, 60);
    saveSession();
    renderList();
    refreshPanelStats();
  }

  function advanceToNext() {
    if (!session || session.status !== 'active') return;
    let nxt = -1;
    for (let i = session.currentIndex + 1; i < session.items.length; i++) {
      if (!session.items[i].done) { nxt = i; break; }
    }
    if (nxt === -1) {
      finishSession('finished');
      showReport();
      return;
    }
    startLine(nxt);
  }

  function finishSession(status) {
    if (!session) return;
    session.status = status;
    saveSession();
    unpatchGp();
    currentItem = null;
    renderControls();
    renderList();
    refreshPanelStats();
  }

  function startNewSession(onlyPaths) {
    if (!patchGp()) { setStatus('Open this chapter as an interactive lesson first (gamebook mode), then start.'); return; }
    const info = studyInfo(analysis);
    const lines = collectLines();
    if (!lines.length) { setStatus('No variation lines found in this chapter.'); return; }
    session = C.createSession({
      studyId: info.studyId, chapterId: info.chapterId, chapterName: info.chapterName,
      mode: settings.mode, orientation: info.orientation, rootPly: info.rootPly,
      lines, onlyPaths,
    });
    loadedForChapter = `${session.studyId}/${session.chapterId}`;
    if (!session.items.length) { setStatus('No lines with moves for your side (' + info.orientation + ') in this chapter.'); session = null; return; }
    saveSession();
    startLine(0);
    setStatus(`Session started: ${session.items.length} lines, shuffled.`);
    renderControls();
  }

  /** Sessions saved before labels existed have no per-item label; recompute
   *  them from the live chapter tree (matched by line path). */
  function backfillLabels(sess) {
    if (!sess || !analysis || !analysis.tree) return;
    const byPath = new Map(collectLines().map(l => [l.path, l]));
    let changed = false;
    for (const it of sess.items) {
      if (it.label) continue;
      const line = byPath.get(it.path);
      if (line) {
        it.label = C.labelFor(line, sess.mode, sess.orientation, analysis.tree.root.ply);
        changed = true;
      }
    }
    if (changed) saveSession();
  }

  async function loadSessionForChapter(info) {
    const key = `${info.studyId}/${info.chapterId}`;
    if (loadedForChapter === key) return;
    loadedForChapter = key;
    session = null;
    currentItem = null;
    if (!info.studyId || !info.chapterId) return;
    try {
      const saved = await storage('get', sessionKey(info.studyId, info.chapterId));
      if (saved && saved.version === 1 && Array.isArray(saved.items)) {
        session = saved;
        backfillLabels(session);
      }
    } catch (e) { /* fresh start */ }
    renderControls();
    renderList();
    refreshPanelStats();
    if (session && session.status === 'active') {
      setStatus('Saved session found — press Resume saved to continue it, or start a new one.');
    }
  }

  function resumeSession() {
    if (!session) return;
    if (!patchGp()) { setStatus('Open this chapter as an interactive lesson first.'); return; }
    session.status = 'active';
    let idx = session.items.findIndex((it, i) => i >= (session.currentIndex || 0) && !it.done);
    if (idx === -1) idx = session.items.findIndex(it => !it.done);
    if (idx === -1) { showReport(); return; }
    startLine(idx);
    setStatus('Session resumed at line ' + (idx + 1) + ' of ' + session.items.length + '.');
    renderControls();
  }

  /* ---------------- panel UI ---------------- */
  const host = document.createElement('div');
  host.id = 'ltrainer-host';
  host.style.cssText = 'position:fixed;top:64px;right:12px;z-index:2147483000;width:330px;max-width:92vw;';
  const shadow = host.attachShadow({ mode: 'open' });
  shadow.innerHTML = `
    <style>
      .panel { font: 13px/1.45 system-ui, sans-serif; background:#262421; color:#ededed;
        border:1px solid #4a4643; border-radius:10px; box-shadow:0 10px 36px rgba(0,0,0,.55);
        overflow:hidden; display:flex; flex-direction:column; max-height:calc(100vh - 76px); }
      #hideBtn { background:transparent; color:#cfc9c2; padding:2px 7px; font-weight:400; }
      #hideBtn:hover { background:#4d4a47; }
      .head { display:flex; align-items:center; gap:8px; padding:8px 10px; background:#322f2c;
        cursor:pointer; user-select:none; }
      .head b { flex:1; font-size:13px; letter-spacing:.02em; }
      .chev { transition: transform .15s; opacity:.75; }
      .collapsed .chev { transform: rotate(-90deg); }
      .body { padding:10px; overflow-y:auto; min-height:0; }
      .collapsed .body { display:none; }
      .row { display:flex; flex-wrap:wrap; gap:6px; margin:6px 0; align-items:center; }
      button { background:#3d9a50; color:#fff; border:0; border-radius:6px; padding:6px 10px;
        font:inherit; font-size:12px; font-weight:600; cursor:pointer; }
      button.secondary { background:#4d4a47; }
      button.danger { background:#8c3b34; }
      button:disabled { opacity:.45; cursor:default; }
      select { background:#3a3734; color:#ededed; border:1px solid #5b5753; border-radius:6px;
        padding:5px; font:inherit; font-size:12px; }
      .stats { font-size:12px; color:#cfc9c2; margin:6px 0; }
      .stats b { color:#fff; }
      .status { font-size:12px; color:#a8e6b0; min-height:16px; margin:4px 0; }
      ol.lines { margin:8px 0 2px; padding:0; list-style:none; max-height:36vh; overflow:auto; }
      .cnt { color:#9a958f; font-size:11px; white-space:nowrap; }
      ol.lines li { display:flex; gap:8px; padding:4px 6px; border-radius:6px; align-items:baseline; }
      ol.lines li:nth-child(odd) { background:rgba(255,255,255,.04); }
      ol.lines li.current { background:rgba(61,154,80,.28); outline:1px solid #3d9a50; }
      ol.lines li.done { opacity:.92; }
      ol.lines li.clickable { cursor:pointer; }
      .idx { color:#9a958f; font-size:11px; min-width:22px; text-align:right; }
      .lab { flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .pct { font-weight:700; min-width:52px; text-align:right; font-size:12px; }
      .g { color:#7fd488; } .y { color:#e3d97a; } .o { color:#f0a35e; } .r { color:#f08a7d; }
      .hint { font-size:11px; color:#9a958f; margin-top:6px; }
      .modalwrap { position:fixed; inset:0; background:rgba(0,0,0,.55); display:flex;
        align-items:center; justify-content:center; }
      .modal { width:min(720px,94vw); max-height:88vh; overflow:auto; background:#262421;
        border:1px solid #4a4643; border-radius:12px; padding:16px; }
      .modal pre { white-space:pre-wrap; font:12px/1.5 ui-monospace, monospace; background:#1c1a18;
        padding:12px; border-radius:8px; }
    </style>
    <div class="panel" id="panel">
      <div class="head" id="head"><b>♟ Variation Trainer</b><span class="chev">▾</span><button id="hideBtn" title="Hide panel entirely">✕</button></div>
      <div class="body">
        <div class="row">
          <label for="modeSel">Start lines:</label>
          <select id="modeSel">
            <option value="full">from move 1</option>
            <option value="branch">from branch point</option>
          </select>
        </div>
        <div class="row" id="controls"></div>
        <div class="stats" id="stats">Loading…</div>
        <div class="status" id="status"></div>
        <ol class="lines" id="list"></ol>
        <div class="hint">First attempt per move counts. “View the solution” = a miss for that move, then keep playing the line. Wrong moves retry automatically.</div>
      </div>
    </div>
    <div id="modal"></div>`;
  document.documentElement.appendChild(host);

  // Slim reopen tab, visible only while the panel is hidden entirely.
  const chip = document.createElement('button');
  chip.id = 'ltrainer-chip';
  chip.textContent = 'Trainer';
  chip.title = 'Show Variation Trainer panel';
  chip.style.cssText = 'position:fixed;right:0;top:38%;z-index:2147483000;writing-mode:vertical-rl;' +
    'background:#322f2c;color:#ededed;border:1px solid #4a4643;border-right:0;border-radius:8px 0 0 8px;' +
    'padding:12px 5px;cursor:pointer;font:600 12px system-ui,sans-serif;display:none;';
  chip.addEventListener('click', () => setHidden(false));
  document.documentElement.appendChild(chip);

  const $ = sel => shadow.querySelector(sel);
  const panelEl = $('#panel');
  $('#head').addEventListener('click', () => panelEl.classList.toggle('collapsed'));
  const modeSel = $('#modeSel');
  modeSel.addEventListener('change', () => {
    settings.mode = modeSel.value;
    saveSettings();
    setStatus('Start-at setting saved: ' + (settings.mode === 'branch' ? 'from branch point' : 'from move 1') + ' (applies to new sessions).');
  });

  function setHidden(h) {
    settings.hidden = !!h;
    host.style.display = h ? 'none' : '';
    chip.style.display = h ? '' : 'none';
    saveSettings();
    if (!h) positionPanel();
  }
  function togglePanel() { setHidden(!settings.hidden); }
  $('#hideBtn').addEventListener('click', ev => { ev.stopPropagation(); setHidden(true); });

  /**
   * Dock the panel in the gutter right of the board when there is room
   * (so it never covers the board or the feedback mascot below it);
   * otherwise fall back to a bounded overlay at the top-right.
   */
  function positionPanel() {
    if (!panelEl) return;
    const board = document.querySelector('.study__board, .main-board');
    if (board) {
      const r = board.getBoundingClientRect();
      if (window.innerWidth - r.right >= 330) {
        host.style.left = (r.right + 10) + 'px';
        host.style.right = 'auto';
        host.style.top = Math.max(8, r.top) + 'px';
        host.style.width = '320px';
        panelEl.style.maxHeight = r.height + 'px';
        return;
      }
    }
    host.style.left = 'auto';
    host.style.right = '10px';
    host.style.top = '64px';
    host.style.width = 'min(320px, 92vw)';
    panelEl.style.maxHeight = 'min(600px, 78vh)';
  }
  window.addEventListener('resize', positionPanel);
  function esc(s) {
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function setStatus(msg) { const el = $('#status'); if (el) el.textContent = msg; }

  function pctClass(p) { return p >= 90 ? 'g' : p >= 70 ? 'y' : p >= 50 ? 'o' : 'r'; }

  let controlsSignature = '';
  function renderControls(force) {
    const box = $('#controls');
    if (!box) return;
    const live = !!(session && session.status === 'active' && currentItem);
    const sig = session
      ? `${session.status}|${session.currentIndex}|${session.items.filter(i => i.done).length}|${live ? 'live' : 'idle'}`
      : 'none';
    if (!force && sig === controlsSignature) return;
    controlsSignature = sig;
    // A saved session with status 'active' is NOT live after a page reload
    // (currentItem is null) — it must offer Resume, not the live controls.
    const resumable = !!(session && session.items.some(i => !i.done));
    const hasSaved = !!(session && session.items.some(i => i.done || C.itemAttempted(i) > 0));
    let html = '';
    if (!live) {
      html += '<button id="btnStart">▶ Start shuffled session</button>';
      if (resumable || hasSaved) html += '<button id="btnResume" class="secondary">Resume saved</button>';
    } else {
      html += '<button id="btnNext" class="secondary">Next line ⟶</button>';
      html += '<button id="btnEnd" class="danger">End session early</button>';
    }
    if (session && session.items.length) html += '<button id="btnReport" class="secondary">Report</button>';
    box.innerHTML = html;
    const on = (id, fn) => { const el = box.querySelector('#' + id); if (el) el.addEventListener('click', fn); };
    on('btnStart', () => startNewSession(null));
    on('btnResume', () => resumeSession());
    on('btnNext', () => { finishCurrentIfAtEnd(); advanceToNext(); });
    on('btnEnd', () => {
      if (!session) return;
      if (!confirm('End this session early? You will get the report for lines attempted so far.')) return;
      finishSession('ended');
      showReport();
    });
    on('btnReport', () => showReport());
  }

  function finishCurrentIfAtEnd() {
    if (currentItem && !currentItem.done && analysis && analysis.path === currentItem.path) {
      C.finishItem(currentItem);
      saveSession();
    }
  }

  function refreshPanelStats() {
    const el = $('#stats');
    if (!el) return;
    if (!session) {
      el.textContent = 'Open an interactive-lesson (gamebook) study chapter to train its variations.';
      return;
    }
    const st = C.overallStats(session);
    let txt = `<b>${st.completedLines}/${st.totalLines}</b> lines done · weighted <b>${st.weighted}%</b> · mean <b>${st.mean}%</b>`;
    if (currentItem && !currentItem.done) {
      txt += `<br>Current line: ${C.itemCorrect(currentItem)}/${C.itemAttempted(currentItem)} so far (${C.itemPct(currentItem)}% of line)`;
    }
    el.innerHTML = txt;
  }

  function renderList() {
    const list = $('#list');
    if (!list) return;
    if (!session) { list.innerHTML = ''; return; }
    const curIdx = session.items.indexOf(currentItem);
    list.innerHTML = session.items.map((it, i) => {
      let right;
      if (it.done) right = `<span class="pct ${pctClass(it.pct)}">${it.pct}%</span>`;
      else if (i === curIdx) {
        const a = C.itemAttemptedPct(it);
        right = `<span class="pct ${a === null ? '' : pctClass(a)}">${a === null ? '▶ …' : a + '% ▶'}</span>`;
      } else if (C.itemAttempted(it) > 0) right = `<span class="pct ${pctClass(C.itemPct(it))}">${C.itemPct(it)}%</span>`;
      else right = '<span class="pct" style="color:#9a958f">—</span>';
      const label = esc(C.lineLabel(it));
      const moveCount = it.totalUserMoves || 0;
      const title = esc(`${C.lineLabel(it)} · ${moveCount} moves`);
      return `<li class="${it.done ? 'done' : ''} ${i === curIdx ? 'current' : ''}"><span class="idx">${i + 1}.</span><span class="lab" title="${title}">${label}</span><span class="cnt">${moveCount} moves</span>${right}</li>`;
    }).join('');
  }

  function showReport() {
    const modal = $('#modal');
    if (!modal || !session) return;
    const report = C.formatReport(session);
    const worstPaths = session.items.filter(i => i.done && i.pct < 100).map(i => i.path);
    modal.innerHTML = `
      <div class="modalwrap"><div class="modal">
        <h3 style="margin-top:0">Session report — ${esc(session.chapterName || '')}</h3>
        <pre id="repText">${esc(report)}</pre>
        <div class="row">
          <button id="repCopy">Copy report</button>
          <button id="repDownload" class="secondary">Download .txt</button>
          ${worstPaths.length ? '<button id="repRetrain" class="secondary">New session: lines below 100%</button>' : ''}
          <button id="repClose" class="secondary">Close</button>
        </div>
      </div></div>`;
    const close = () => { modal.innerHTML = ''; };
    modal.querySelector('#repClose').addEventListener('click', close);
    modal.querySelector('#repCopy').addEventListener('click', async () => {
      try { await navigator.clipboard.writeText(report); setStatus('Report copied to clipboard.'); }
      catch (e) { setStatus('Copy failed — select the report text manually.'); }
    });
    modal.querySelector('#repDownload').addEventListener('click', () => {
      const blob = new Blob([report], { type: 'text/plain' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'variation-trainer-report.txt';
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    });
    const retrain = modal.querySelector('#repRetrain');
    if (retrain) retrain.addEventListener('click', () => { close(); startNewSession(worstPaths); });
  }

  /* ---------------- boot / polling ---------------- */
  let lastChapterKey = null;
  async function poll() {
    const a = getAnalysis();
    if (!a || !a.study) return;
    analysis = a;
    const info = studyInfo(a);
    const key = `${info.studyId}/${info.chapterId}`;
    if (key !== lastChapterKey) {
      lastChapterKey = key;
      unpatchGp();
      session = null;
      currentItem = null;
      await loadSessionForChapter(info);
    }
    if (session && session.status === 'active' && currentItem) patchGp();
    else if (session) { /* keep panel state; do not patch */ }
    // If a session is active in memory for this chapter, ensure list reflects it.
    if (session && loadedForChapter === key) { renderControls(); }
    positionPanel();
  }

  (async () => {
    await loadSettings();
    modeSel.value = settings.mode;
    setHidden(!!settings.hidden);
    setInterval(poll, 600);
    poll();
  })();

  window.__LTrainer = {
    getSession: () => session,
    getAnalysis: () => analysis,
    startNewSession, resumeSession, showReport,
  };
})();
