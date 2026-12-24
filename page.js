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
    if (d.kind === 'settings-changed') {
      const v = d.value || {};
      if (v.mode === 'full' || v.mode === 'branch') settings.mode = v.mode;
      if (['never', 'lapsed', 'always'].includes(v.schedulePerfect)) settings.schedulePerfect = v.schedulePerfect;
      settings.hidden = !!v.hidden;
      if (typeof modeSel !== 'undefined' && modeSel) modeSel.value = settings.mode;
      setHidden(settings.hidden, false);
    }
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
  let settings = { mode: 'full', hidden: false, schedulePerfect: 'never' };
  async function loadSettings() {
    try {
      const v = await storage('get', settingsKey);
      if (v) {
        if (v.mode === 'full' || v.mode === 'branch') settings.mode = v.mode;
        settings.hidden = !!v.hidden;
        if (['never', 'lapsed', 'always'].includes(v.schedulePerfect)) settings.schedulePerfect = v.schedulePerfect;
      }
    } catch (e) { /* keep defaults */ }
  }
  function saveSettings() { storage('set', settingsKey, settings).catch(() => {}); }

  /* ---------------- spaced-repetition catalog ---------------- */
  const catalogKey = 'ltrainer.catalog';
  let catalog = {}; // key: studyId/chapterId/linePath -> scheduling entry
  const statsKey = 'ltrainer.stats';
  let lineStats = {}; // key: studyId/chapterId/linePath -> lifetime stats (all completions)
  async function loadCatalog() {
    try {
      const v = await storage('get', catalogKey);
      if (v && typeof v === 'object') catalog = v;
    } catch (e) { /* start empty */ }
    try {
      const sv = await storage('get', statsKey);
      if (sv && typeof sv === 'object') lineStats = sv;
    } catch (e) { /* start empty */ }
  }
  function catalogKeyFor(studyId, chapterId, path) { return `${studyId}/${chapterId}/${path}`; }

  /**
   * Record a completed line: lifetime stats always; scheduling per the
   * schedulePerfect decision. Reads the freshest catalog/stats from storage
   * before writing — with whole-object writes from a stale in-memory cache,
   * another tab's later write could resurrect graduated lines (observed
   * in practice). Fire-and-forget from the finish path.
   */
  async function scheduleLine(item) {
    if (!session || !item.done) return;
    const now = Date.now();
    const key = catalogKeyFor(session.studyId, session.chapterId, item.path);
    let cat = catalog, stats = lineStats;
    try {
      const [c, s] = await Promise.all([storage('get', catalogKey), storage('get', statsKey)]);
      if (c && typeof c === 'object') cat = c;
      if (s && typeof s === 'object') stats = s;
    } catch (e) { console.warn('[LTrainer] catalog/stats read failed, using cache', e); }
    // Resolve storage keys leniently. Lichess tree node IDs (hence item.path)
    // are NOT stable across page loads for the final segment(s) — observed
    // in practice — so an exact key/path lookup can miss an existing entry
    // and read as "no card", silently skipping graduation forever. Match by
    // SAN sequence first (stable), then by label + path prefix for entries
    // created before sans was stored. Found entries are re-keyed to today.
    const sansKey = (item.sans || []).join(' ');
    const matchesEntry = e => e && e.studyId === session.studyId && e.chapterId === session.chapterId && (
      e.path === item.path ||
      (e.sansKey && e.sansKey === sansKey) ||
      (e.sans && e.sans.join(' ') === sansKey) ||
      (e.label === C.lineLabel(item) && e.path && e.path.length === item.path.length &&
        e.path.slice(0, -4) === item.path.slice(0, -4))
    );
    const resolveKey = obj => {
      if (obj[key]) return key;
      return Object.keys(obj).find(k => matchesEntry(obj[k])) || key;
    };
    const catKey = resolveKey(cat);
    const stKey = resolveKey(stats);
    if (catKey !== key) console.warn('[LTrainer] catalog key mismatch resolved', key, '->', catKey);
    const recordedStats = {
      ...C.recordLineStats(stats[stKey], item.pct, item.totalUserMoves, C.itemCorrect(item), now),
      studyId: session.studyId, chapterId: session.chapterId,
      chapterName: session.chapterName, path: item.path, label: C.lineLabel(item),
      sans: item.sans, sansKey,
    };
    if (stKey !== key) delete stats[stKey];
    stats[key] = recordedStats;
    const decision = C.scheduleDecision(settings.schedulePerfect, item.pct, !!cat[catKey]);
    if (decision === 'graduate') {
      delete cat[catKey];
    } else if (decision === 'schedule') {
      const prev = cat[catKey];
      if (catKey !== key) delete cat[catKey];
      cat[key] = {
        ...C.scheduleReview(prev || C.newCard(now), item.pct, now),
        studyId: session.studyId, chapterId: session.chapterId,
        chapterName: session.chapterName, path: item.path, label: C.lineLabel(item),
        sans: item.sans, sansKey,
      };
    }
    try { await storage('set', statsKey, stats); } catch (e) { console.warn('[LTrainer] stats write failed', e); }
    if (decision !== 'skip') {
      try { await storage('set', catalogKey, cat); } catch (e) { console.warn('[LTrainer] catalog write failed', e); }
    }
    catalog = cat;
    lineStats = stats;
    // Read back to prove the write landed in the storage settings reads.
    let verified = decision === 'skip';
    try {
      const check = await storage('get', catalogKey);
      const present = !!(check && Object.values(check).some(matchesEntry));
      verified = decision === 'graduate' ? !present : decision === 'schedule' ? present : true;
      if (!verified) console.warn('[LTrainer] catalog verification failed', { decision, catKey, present });
    } catch (e) { console.warn('[LTrainer] catalog verify read failed', e); }
    return { decision, verified };
  }

  function duePathsForChapter() {
    let sid, cid;
    if (session) { sid = session.studyId; cid = session.chapterId; }
    else if (analysis) { const info = studyInfo(analysis); sid = info.studyId; cid = info.chapterId; }
    if (!sid || !cid) return [];
    const now = Date.now();
    // Resolve stored paths against today's tree: Lichess node IDs can drift
    // between page loads (see scheduleLine), so match by SAN sequence, then
    // label + path-prefix for legacy entries without sans stored.
    let lines = [];
    try { if (analysis && analysis.tree) lines = collectLines(); } catch (e) { /* use stored paths */ }
    const bySans = new Map(lines.map(l => [l.nodes.map(n => n.san).join(' '), l.path]));
    const byPath = new Map(lines.map(l => [l.path, l.path]));
    const orientation = session ? session.orientation : (analysis ? studyInfo(analysis).orientation : 'white');
    const rootPly = analysis && analysis.tree && analysis.tree.root ? analysis.tree.root.ply : 0;
    const modeNow = session ? session.mode : settings.mode;
    const resolve = e => {
      const sk = e.sansKey || (e.sans ? e.sans.join(' ') : null);
      if (sk && bySans.has(sk)) return bySans.get(sk);
      if (byPath.has(e.path)) return e.path;
      const cand = lines.find(l => e.path && l.path.length === e.path.length &&
        l.path.slice(0, -4) === e.path.slice(0, -4) &&
        C.labelFor(l, modeNow, orientation, rootPly) === e.label);
      return cand ? cand.path : null;
    };
    const out = [];
    for (const e of Object.values(catalog)) {
      if (e && e.studyId === sid && e.chapterId === cid && C.isDue(e, now)) {
        const p = resolve(e);
        if (p) out.push(p);
      }
    }
    return out;
  }

  /* ---------------- session state ---------------- */
  let session = null;      // core session object (plain JSON)
  let currentItem = null;
  let liveTreeSig = null;  // fingerprint of the chapter tree when the session went live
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
  let replaying = false; // true during an unscored replay pass of the current line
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
      state.feedback = 'end'; // interim until the deferred advance runs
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
    if (!positioning && !navigateBack && !replaying && currentItem && !currentItem.done) {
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
    if (state.feedback === 'end' && onTarget && a.path === currentItem.path && !positioning && replaying) {
      // Unscored practice pass finished: keep the recorded score untouched.
      awaitingAdvance = true;
      relabelPlayAgain();
      setStatus('Replay finished (unscored) — Next line when ready.');
      refreshPanelStats();
    } else if (state.feedback === 'end' && onTarget && a.path === currentItem.path && !currentItem.done && !positioning) {
      C.finishItem(currentItem);
      const doneItem = currentItem;
      Promise.resolve(scheduleLine(doneItem)).then(res => {
        if (currentItem !== doneItem || !res) return;
        if (res.decision === 'graduate') {
          setStatus(res.verified
            ? `${doneItem.pct}% — graduated from the review pool ✓`
            : `⚠ ${doneItem.pct}%, but the catalog still lists this line — see console (filter LTrainer)`);
        } else if (res.decision === 'schedule') {
          setStatus(res.verified
            ? `Scored ${doneItem.pct}% — scheduled for review ✓`
            : `⚠ Scored ${doneItem.pct}%, but the catalog write could not be verified — see console (filter LTrainer)`);
        } else if (res.decision === 'skip') {
          setStatus(`${doneItem.pct}% — perfect lines aren't scheduled ✓`);
        }
      }).catch(e => console.warn('[LTrainer] scheduleLine failed', e));
      awaitingAdvance = true;
      relabelPlayAgain();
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

  // Lines for fingerprinting/change-detection only: exclude computer lines,
  // whose visibility in Lichess depends on the current node and would make
  // the signature churn as you move.
  function liveLines() {
    return collectLines().filter(l => !l.nodes.some(n => n.comp));
  }

  function treeSignature(lines) {
    let h = 0, s = '';
    for (const l of lines) s += l.path + '|' + l.nodes.map(n => n.san).join(' ') + '\n';
    for (let i = 0; i < s.length; i++) h = (Math.imul(h, 31) + s.charCodeAt(i)) | 0;
    return s.length + ':' + h;
  }

  function refreshLiveTreeSig() {
    try { liveTreeSig = treeSignature(liveLines()); } catch (e) { /* keep old sig */ }
  }

  /**
   * The chapter tree changed while a session is live (e.g. the author edited
   * lines mid-session). Lines are matched by SAN sequence (stable) rather
   * than path IDs (which drift): unaffected lines are remapped in place,
   * changed/deleted upcoming lines are dropped, and if the CURRENT line
   * changed the session ends safely instead of scoring against a line that
   * no longer exists.
   */
  function handleTreeChange(sig, lines) {
    if (!session || session.status !== 'active') return;
    const bySans = new Map(lines.map(l => [l.nodes.map(n => n.san).join(' '), l]));
    const byPath = new Map(lines.map(l => [l.path, l]));
    const byPrefix = new Map();
    for (const l of lines) {
      const k = `${l.path.length}|${l.path.slice(0, -4)}`;
      byPrefix.set(k, byPrefix.has(k) ? null : l);
    }
    const findLine = it => byPath.get(it.path) ||
      bySans.get((it.sans || []).join(' ')) ||
      byPrefix.get(`${it.path.length}|${it.path.slice(0, -4)}`) || null;

    if (currentItem) {
      const curLine = findLine(currentItem);
      const sansNow = curLine ? curLine.nodes.map(n => n.san).join(' ') : null;
      if (!curLine || sansNow !== (currentItem.sans || []).join(' ')) {
        finishSession('ended');
        setStatus('Chapter changed during this session — session ended to avoid scoring the wrong lines. Start a new session to train the updated chapter.');
        showReport();
        return;
      }
      // Same line, possibly drifted IDs: refresh identity for on-target checks.
      currentItem.path = curLine.path;
      currentItem.label = C.labelFor(curLine, session.mode, session.orientation, analysis.tree.root.ply);
    }

    let dropped = 0;
    const kept = [];
    for (const it of session.items) {
      if (it === currentItem) { kept.push(it); continue; }
      const line = findLine(it);
      if (!line) { dropped++; continue; }
      if (!it.done) {
        it.path = line.path;
        it.startPath = C.startPathFor(line, session.mode);
        it.userPositions = C.userMovePositions(line, session.mode, session.orientation, analysis.tree.root.ply);
        it.totalUserMoves = it.userPositions.length;
        if (it.totalUserMoves === 0) { dropped++; continue; }
      }
      it.label = C.labelFor(line, session.mode, session.orientation, analysis.tree.root.ply);
      kept.push(it);
    }
    session.items = kept;
    const ci = kept.indexOf(currentItem);
    session.currentIndex = ci >= 0 ? ci : 0;
    session.order = kept.map(i => i.path);
    liveTreeSig = sig;
    saveSession();
    renderList();
    refreshPanelStats();
    if (dropped) setStatus(`Chapter updated — ${dropped} changed line${dropped === 1 ? '' : 's'} removed from this session.`);
  }

  function startLine(index, opts) {
    const item = session.items[index];
    if (!item) return;
    replaying = !!(opts && opts.replay);
    currentItem = item;
    session.currentIndex = index;
    askedSolution.clear();
    awaitingAdvance = false;
    positioning = true;
    prevPath = item.startPath || '';
    analysis.userJump(item.startPath || '');
    // Lichess skips onJump (hence makeState) when the jump path is unchanged
    // — e.g. starting a root line while already at the root — which would
    // leave stale/undefined feedback and a locked board. Force it; the
    // positioning flag suppresses scoring/finalization for this recompute.
    ourMakeState();
    if (gp && typeof gp.redraw === 'function') gp.redraw();
    // Re-sync the chessground config with the recomputed state: a same-path
    // jump to the root runs showGround with the pre-advance (locked) state,
    // and redraw alone doesn't necessarily re-apply movable settings.
    try { if (analysis.showGround) analysis.showGround(); } catch (e) { /* older Lichess builds */ }
    relabelPlayAgain(); // restore native wording once a line is underway again
    setTimeout(() => { positioning = false; }, 60);
    saveSession();
    renderList();
    refreshPanelStats();
  }

  function advanceToNext() {
    if (!session || session.status !== 'active') return;
    const n = session.items.length;
    // Wrap around: lines skipped earlier in the session come back before
    // the session is finished.
    let nxt = -1;
    for (let off = 1; off < n; off++) {
      const i = (session.currentIndex + off) % n;
      if (!session.items[i].done) { nxt = i; break; }
    }
    if (nxt === -1) {
      const cur = session.items[session.currentIndex];
      if (cur && !cur.done) { startLine(session.currentIndex); return; } // only the current line remains
      finishSession('finished');
      showReport();
      return;
    }
    startLine(nxt);
  }

  function jumpToLine(idx) {
    if (!session) return;
    const it = session.items[idx];
    if (!it) return;
    const live = session.status === 'active' && !!currentItem;
    if (!live) {
      // Saved session, not running: clicking a row resumes the session at
      // that line (and re-syncs the board to its start).
      if (!patchGp()) { setStatus('Open this chapter as an interactive lesson first.'); return; }
      session.status = 'active';
      refreshLiveTreeSig();
      if (it.done) {
        startLine(idx, { replay: true });
        setStatus(`Replaying line ${idx + 1} (unscored) — Next line when done.`);
      } else {
        startLine(idx);
        setStatus(`Resumed at line ${idx + 1} of ${session.items.length}.`);
      }
      renderControls(true);
      return;
    }
    if (idx === session.currentIndex) {
      if (it.done) replayCurrentLine(); // clicking the just-finished line replays it
      return;
    }
    if (!patchGp()) { setStatus('Open this chapter as an interactive lesson first.'); return; }
    if (it.done) {
      // Going back to a completed line: unscored replay, score preserved.
      startLine(idx, { replay: true });
      setStatus(`Replaying line ${idx + 1} (unscored) — Next line when done.`);
    } else {
      startLine(idx);
      setStatus(`Jumped to line ${idx + 1} of ${session.items.length}.`);
    }
  }

  /** Restart the current line as unscored practice: recorded results and
   *  any already-earned scheduling are preserved; moves in the replay do
   *  not count toward the line's score. */
  function replayCurrentLine() {
    if (!sessionActive()) return;
    if (!patchGp()) { setStatus('Open this chapter as an interactive lesson first.'); return; }
    startLine(session.currentIndex, { replay: true });
    setStatus('Replaying this line (unscored) — Next line when done.');
  }

  function finishSession(status) {
    if (!session) return;
    session.status = status;
    saveSession();
    unpatchGp();
    // Restore Lichess's native lesson state at the current position so the
    // board doesn't stay frozen in our last feedback state.
    try {
      const g = analysis && typeof analysis.gamebookPlay === 'function' ? analysis.gamebookPlay() : null;
      if (g) { if (g.makeState) g.makeState(); if (g.redraw) g.redraw(); }
    } catch (e) { /* native state refresh is best-effort */ }
    currentItem = null;
    relabelPlayAgain(); // restore Lichess's wording now that no session is live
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
    remappedKey = loadedForChapter;
    if (!session.items.length) { setStatus('No lines with moves for your side (' + info.orientation + ') in this chapter.'); session = null; return; }
    saveSession();
    refreshLiveTreeSig();
    startLine(0);
    setStatus(`Session started: ${session.items.length} lines, shuffled.`);
    renderControls();
  }

  /**
   * Remap a saved session's items onto today's tree. Lichess node IDs can
   * drift between page loads (final segment(s) differ), which would leave
   * stored paths/start positions pointing at wrong nodes after a reload.
   * Match by exact path, then SAN sequence, then unique path-prefix.
   * Completed items keep their recorded results; only path-derived
   * fields (path/start/userPositions/label) are refreshed.
   */
  function backfillLabels(sess) {
    if (!sess || !analysis || !analysis.tree || !Array.isArray(sess.items)) return;
    let lines;
    try { lines = collectLines(); } catch (e) { return; }
    // Empty enumeration = chapter tree not loaded yet (first poll can race
    // Lichess's data load). Never treat that as "all lines deleted".
    if (!lines.length) return;
    const rootPly = analysis.tree.root.ply;
    const byPath = new Map(lines.map(l => [l.path, l]));
    const bySans = new Map(lines.map(l => [l.nodes.map(n => n.san).join(' '), l]));
    const byPrefix = new Map();
    for (const l of lines) {
      const k = `${l.path.length}|${l.path.slice(0, -4)}`;
      byPrefix.set(k, byPrefix.has(k) ? null : l);
    }
    let changed = false;
    const kept = [];
    for (const it of sess.items) {
      const sk = (it.sans || []).join(' ');
      let line = byPath.get(it.path) || (sk ? bySans.get(sk) : null) ||
        byPrefix.get(`${it.path.length}|${it.path.slice(0, -4)}`) || null;
      if (!line) { changed = true; continue; } // line changed/deleted since save: drop it
      const newStart = C.startPathFor(line, sess.mode);
      const newLabel = C.labelFor(line, sess.mode, sess.orientation, rootPly);
      if (it.path !== line.path || it.startPath !== newStart || it.label !== newLabel) changed = true;
      it.path = line.path;
      it.startPath = newStart;
      it.lastDivergenceDepth = line.lastDivergenceDepth || 0;
      it.label = newLabel;
      if (!it.done) {
        // Preserve historical denominators for completed lines.
        it.userPositions = C.userMovePositions(line, sess.mode, sess.orientation, rootPly);
        it.totalUserMoves = it.userPositions.length;
      }
      kept.push(it);
    }
    sess.items = kept;
    sess.currentIndex = Math.min(sess.currentIndex || 0, Math.max(0, kept.length - 1));
    sess.order = kept.map(i => i.path);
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
    // An empty saved session carries no progress (e.g. wiped by an older
    // bug): discard it and its storage key rather than showing a phantom
    // "press Resume" state with no Resume button.
    if (session && Array.isArray(session.items) && !session.items.length) {
      storage('remove', sessionKey(info.studyId, info.chapterId)).catch(() => {});
      session = null;
    }
    renderControls();
    renderList();
    refreshPanelStats();
    if (session && session.items.length && session.status === 'active') {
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
    refreshLiveTreeSig();
    startLine(idx);
    setStatus('Session resumed at line ' + (idx + 1) + ' of ' + session.items.length + '.');
    renderControls();
  }

  /** Clear this session's progress and start it over with the same line
   *  set (including review-session subsets), reshuffled. Catalog entries
   *  already scheduled are kept. */
  function restartSession() {
    if (!session || session.status !== 'active') return;
    if (!patchGp()) { setStatus('Open this chapter as an interactive lesson first.'); return; }
    for (const it of session.items) {
      it.results = {};
      it.done = false;
      it.pct = null;
    }
    // Recompute start positions under the current settings (results are
    // cleared, so every line counts as not-yet-started), then reshuffle.
    currentItem = null;
    applyModeToUpcomingItems(settings.mode);
    refreshLiveTreeSig();
    session.items = C.fisherYates(session.items, Math.random);
    session.order = session.items.map(i => i.path);
    session.currentIndex = 0;
    session.startedAt = Date.now();
    saveSession();
    startLine(0);
    setStatus(`Session restarted: ${session.items.length} lines, reshuffled.`);
    renderControls(true);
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
      .build { color:#9a958f; font-weight:400; font-size:11px; }
      .chev { transition: transform .15s; opacity:.75; }
      .collapsed .chev { transform: rotate(-90deg); }
      .body { padding:10px; overflow-y:auto; min-height:0; }
      #reviewView { display:none; }
      .panel.reviewing #mainBody { display:none; }
      .panel.reviewing #reviewView { display:block; }
      .revHead { font-weight:700; margin:10px 0 2px; color:#cfc9c2; font-size:12px; }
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
      ol.lines li.clickable:hover { background:rgba(255,255,255,.09); }
      ol.lines li.skipped .lab { color:#d8c49a; }
      .idx { color:#9a958f; font-size:11px; min-width:22px; text-align:right; }
      .lab { flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .pct { font-weight:700; min-width:52px; text-align:right; font-size:12px; }
      .g { color:#7fd488; } .y { color:#e3d97a; } .o { color:#f0a35e; } .r { color:#f08a7d; }
      .hint { font-size:11px; color:#9a958f; margin-top:6px; }
    </style>
    <div class="panel" id="panel">
      <div class="head" id="head"><b>♟ Variation Trainer <span class="build">· build 2</span></b><span class="chev">▾</span><button id="hideBtn" title="Hide panel entirely">✕</button></div>
      <div class="body" id="mainBody">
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
      </div>
    <div class="body" id="reviewView">
      <div class="row"><button id="revBack" class="secondary">← Back</button><b id="revTitle">Retrain lines</b></div>
      <div id="revList"></div>
      <div class="row">
        <button id="revTrainAll">Train all below 100%</button>
        <button id="revCopy" class="secondary">Copy text report</button>
        <button id="revDownload" class="secondary">Download .txt</button>
      </div>
      <div class="hint">Click a line to retrain just that one. Lines below 50% are due now in spaced repetition.</div>
    </div>
    </div>`;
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
  /**
   * Recompute start position / move counts for lines that have not been
   * started yet, when the start-mode setting changes mid-session. The
   * current line (if any) keeps its original terms so its scoring stays
   * consistent; completed lines keep their historical denominators.
   * Returns how many upcoming lines were recomputed.
   */
  function applyModeToUpcomingItems(mode) {
    if (!session || !analysis || !analysis.tree) return 0;
    const linesByPath = new Map(collectLines().map(l => [l.path, l]));
    const rootPly = analysis.tree.root.ply;
    let changed = 0;
    const kept = [];
    for (const it of session.items) {
      const eligible = it !== currentItem && !it.done && Object.keys(it.results).length === 0;
      if (eligible) {
        const line = linesByPath.get(it.path);
        if (line) {
          it.startPath = C.startPathFor(line, mode);
          it.userPositions = C.userMovePositions(line, mode, session.orientation, rootPly);
          it.totalUserMoves = it.userPositions.length;
          changed++;
          if (it.totalUserMoves === 0) continue; // no moves for the user from here: drop the line
        }
      }
      kept.push(it);
    }
    session.items = kept;
    const curIdx = currentItem ? kept.indexOf(currentItem) : session.currentIndex;
    session.currentIndex = curIdx >= 0 ? curIdx : 0;
    session.order = kept.map(i => i.path);
    session.mode = mode;
    if (changed) {
      saveSession();
      renderList();
      refreshPanelStats();
      renderControls(true);
    }
    return changed;
  }

  modeSel.addEventListener('change', () => {
    settings.mode = modeSel.value;
    saveSettings();
    const changed = applyModeToUpcomingItems(settings.mode);
    const label = settings.mode === 'branch' ? 'from branch point' : 'from move 1';
    setStatus(changed
      ? `Start-at changed to ${label} — ${changed} upcoming line${changed === 1 ? '' : 's'} updated (current line unchanged).`
      : `Start-at setting saved: ${label}.`);
  });

  function setHidden(h, save) {
    settings.hidden = !!h;
    host.style.display = h ? 'none' : '';
    chip.style.display = h ? '' : 'none';
    if (save !== false) saveSettings();
    if (!h) positionPanel();
  }
  function togglePanel() { setHidden(!settings.hidden); }
  $('#hideBtn').addEventListener('click', ev => { ev.stopPropagation(); setHidden(true); });
  $('#revBack').addEventListener('click', () => hideReviewScreen());
  $('#revTrainAll').addEventListener('click', () => {
    hideReviewScreen();
    startNewSession(reviewPaths.slice());
  });
  $('#revCopy').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(buildReportText()); setStatus('Report copied to clipboard.'); }
    catch (e) { setStatus('Copy failed — clipboard unavailable.'); }
  });
  $('#revDownload').addEventListener('click', () => {
    const blob = new Blob([buildReportText()], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'variation-trainer-report.txt';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  });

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

  // Lichess's native end-of-line "Play again" button actually advances to
  // our next line (awaitingAdvance flow), so relabel it while a session is
  // at a line end; restore Lichess's wording when no session is live.
  let origPlayAgainText = null;
  let origBtnIcon = null;
  const ICON_PLAY_TRIANGLE = '\ue025'; // Lichess licon.PlayTriangle (right-pointing)
  function relabelPlayAgain() {
    const btn = document.querySelector('.gamebook .feedback.end button.retry');
    if (!btn) return;
    const target = btn.querySelector('span') || btn;
    if (!target) return;
    if (sessionActive() && awaitingAdvance) {
      if (origPlayAgainText === null) origPlayAgainText = target.textContent.trim();
      if (target.textContent.trim() !== 'Next line') target.textContent = 'Next line';
      // Swap Lichess's Reload glyph (data-icon on the button) for a
      // right-pointing triangle so it doesn't read as "replay".
      if (origBtnIcon === null) origBtnIcon = btn.dataset.icon || null;
      if (btn.dataset.icon !== ICON_PLAY_TRIANGLE) btn.dataset.icon = ICON_PLAY_TRIANGLE;
    } else {
      if (origPlayAgainText !== null && target.textContent.trim() === 'Next line') {
        target.textContent = origPlayAgainText;
      }
      if (origBtnIcon !== null && btn.dataset.icon !== origBtnIcon) btn.dataset.icon = origBtnIcon;
    }
  }
  let relabelQueued = false;
  const octoObserver = new MutationObserver(() => {
    if (relabelQueued) return;
    relabelQueued = true;
    setTimeout(() => { relabelQueued = false; relabelPlayAgain(); }, 50);
  });
  if (document.body) octoObserver.observe(document.body, { childList: true, subtree: true, characterData: true });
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
    const duePaths = live ? [] : duePathsForChapter();
    const sig = session
      ? `${session.status}|${session.currentIndex}|${session.items.filter(i => i.done).length}|${live ? 'live' : 'idle'}|due=${duePaths.length}`
      : `none|due=${duePaths.length}`;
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
      if (duePaths.length) html += `<button id="btnReview" class="secondary">⏰ Review ${duePaths.length} due</button>`;
    } else {
      html += '<button id="btnNext" class="secondary">Next line ⟶</button>';
      html += '<button id="btnReplay" class="secondary">↺ Replay line</button>';
      html += '<button id="btnRestart" class="secondary">↺ Restart</button>';
      html += '<button id="btnEnd" class="danger">End session early</button>';
    }
    if (session && session.items.length) html += '<button id="btnReport" class="secondary">Report</button>';
    box.innerHTML = html;
    const on = (id, fn) => { const el = box.querySelector('#' + id); if (el) el.addEventListener('click', fn); };
    on('btnStart', () => startNewSession(null));
    on('btnResume', () => resumeSession());
    on('btnReview', () => startNewSession(duePathsForChapter()));
    on('btnNext', () => { finishCurrentIfAtEnd(); advanceToNext(); });
    on('btnReplay', () => replayCurrentLine());
    on('btnRestart', () => {
      if (!confirm('Restart this session from the beginning? Session progress will be cleared and lines reshuffled. Spaced-repetition scheduling already earned is kept.')) return;
      restartSession();
    });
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
      scheduleLine(currentItem);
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
    const due = duePathsForChapter().length;
    if (due && !(session.status === 'active' && currentItem)) txt += `<br>⏰ <b>${due}</b> line${due === 1 ? '' : 's'} due for review`;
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
      const skipped = !it.done && curIdx >= 0 && i < curIdx;
      const clickable = it.done || i !== curIdx; // idle saved rows resume on click (see jumpToLine)
      let title = `${C.lineLabel(it)} · ${moveCount} moves`;
      if (it.done) title += ' · click to replay (unscored)';
      else if (skipped) title += ' · skipped — click to go back';
      else if (clickable) title += ' · click to jump here';
      return `<li data-idx="${i}" class="${it.done ? 'done' : ''} ${i === curIdx ? 'current' : ''} ${skipped ? 'skipped' : ''} ${clickable ? 'clickable' : ''}"><span class="idx">${i + 1}.</span><span class="lab" title="${esc(title)}">${label}</span><span class="cnt">${moveCount} moves</span>${right}</li>`;
    }).join('');
    list.querySelectorAll('li.clickable').forEach(el => {
      el.addEventListener('click', () => jumpToLine(+el.dataset.idx));
    });
  }

  function buildReportText() {
    if (!session) return '';
    const now = Date.now();
    const scheduleNotes = session.items
      .filter(i => i.done)
      .sort((a, b) => a.pct - b.pct)
      .map(it => {
        const e = catalog[catalogKeyFor(session.studyId, session.chapterId, it.path)];
        if (!e) return null;
        const when = e.dueAt <= now
          ? 'due now — back in your review pool'
          : `in ${Math.max(1, Math.ceil((e.dueAt - now) / C.DAY_MS))}d`;
        return `${C.lineLabel(it)}: ${it.pct}% — next review ${when}`;
      })
      .filter(Boolean);
    return C.formatReport(session, scheduleNotes);
  }

  /* -------- review screen (replaces the old text-report modal) -------- */
  let reviewPaths = [];
  function showReviewScreen() {
    if (!session) return;
    panelEl.classList.remove('collapsed');
    renderReviewList();
    panelEl.classList.add('reviewing');
  }
  function hideReviewScreen() { panelEl.classList.remove('reviewing'); }
  function renderReviewList() {
    const box = $('#revList');
    if (!box || !session) return;
    const now = Date.now();
    const below = session.items
      .filter(i => i.done && i.pct < 100)
      .sort((a, b) => (a.pct - b.pct) || (b.totalUserMoves - a.totalUserMoves));
    reviewPaths = below.map(i => i.path);
    const titleEl = $('#revTitle');
    if (titleEl) titleEl.textContent = below.length ? `Retrain ${below.length} line${below.length === 1 ? '' : 's'} below 100%` : 'Retrain lines';
    const trainAll = $('#revTrainAll');
    if (trainAll) trainAll.style.display = below.length ? '' : 'none';
    if (!below.length) {
      box.innerHTML = '<p class="hint" style="margin:8px 0">Every completed line is at 100% — nothing to retrain from this session.</p>';
      return;
    }
    const rowFor = it => {
      const e = catalog[catalogKeyFor(session.studyId, session.chapterId, it.path)];
      const due = e && e.dueAt <= now ? '<span class="cnt">due now</span>' : '';
      const title = `${C.lineLabel(it)} · ${it.totalUserMoves} moves · ${it.pct}% (${C.itemCorrect(it)}/${it.totalUserMoves}) — click to retrain`;
      return `<li class="clickable" data-path="${esc(it.path)}"><span class="pct ${pctClass(it.pct)}">${it.pct}%</span><span class="lab" title="${esc(title)}">${esc(C.lineLabel(it))}</span><span class="cnt">${it.totalUserMoves} moves</span>${due}</li>`;
    };
    const dueNow = below.filter(i => i.pct < 50);
    const rest = below.filter(i => i.pct >= 50);
    let html = '';
    if (dueNow.length) html += `<div class="revHead">Due now</div><ol class="lines">${dueNow.map(rowFor).join('')}</ol>`;
    if (rest.length) html += `<div class="revHead">Below 100%</div><ol class="lines">${rest.map(rowFor).join('')}</ol>`;
    box.innerHTML = html;
    box.querySelectorAll('li.clickable').forEach(el => {
      el.addEventListener('click', () => {
        hideReviewScreen();
        startNewSession([el.dataset.path]);
      });
    });
  }

  function showReport() { showReviewScreen(); }

  /* ---------------- boot / polling ---------------- */
  let lastChapterKey = null;
  let remappedKey = null; // chapter key whose saved session has been remapped onto today's tree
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
      relabelPlayAgain();
      remappedKey = null;
      await loadSessionForChapter(info);
    }
    // Remap the saved session once the tree has actually loaded (the first
    // poll can race Lichess's chapter-data load with an empty tree).
    if (session && loadedForChapter === key && remappedKey !== key) {
      try {
        if (collectLines().length) { backfillLabels(session); remappedKey = key; }
      } catch (e) { /* transient states during load */ }
    }
    if (session && session.status === 'active' && currentItem) patchGp();
    else if (session) { /* keep panel state; do not patch */ }
    // Live tree-change detection (chapter edited mid-session).
    if (session && session.status === 'active' && currentItem) {
      try {
        const linesNow = liveLines();
        const sigNow = treeSignature(linesNow);
        if (liveTreeSig && sigNow !== liveTreeSig) handleTreeChange(sigNow, linesNow);
      } catch (e) { console.warn('[LTrainer] tree-change check failed', e); }
    }
    // Idle (saved session not resumed, or none): ensure Lichess's own
    // gamebook state is initialized for the current path so the board is
    // playable in native lesson mode. A same-path jump to the root never
    // triggers makeState on its own, which can leave the board locked.
    if (!(session && session.status === 'active' && currentItem)) {
      const gNow = a && typeof a.gamebookPlay === 'function' ? a.gamebookPlay() : null;
      if (gNow && (!gNow.state || gNow.state.feedback === undefined)) {
        try { gNow.makeState(); } catch (e) { /* best-effort */ }
      }
    }
    // If a session is active in memory for this chapter, ensure list reflects it.
    if (session && loadedForChapter === key) { renderControls(); }
    positionPanel();
  }

  (async () => {
    await loadSettings();
    await loadCatalog();
    modeSel.value = settings.mode;
    setHidden(!!settings.hidden);
    setInterval(poll, 600);
    poll();
  })();

  window.__LTrainer = {
    getSession: () => session,
    getAnalysis: () => analysis,
    startNewSession, resumeSession, showReport,
    getCatalog: () => catalog, duePathsForChapter, getStats: () => lineStats,
    getLiveTreeSig: () => liveTreeSig, treeSignatureNow: () => { try { return treeSignature(liveLines()); } catch (e) { return 'ERR ' + e; } },
  };
})();
