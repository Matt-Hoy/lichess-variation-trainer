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
      if (v.scope === 'chapter' || v.scope === 'study') settings.scope = v.scope;
      // NOTE: panel visibility is deliberately NOT synced from settings:
      // it is per-tab state (sessionStorage), so hiding the panel in one
      // tab never affects other tabs.
      if (typeof modeSel !== 'undefined' && modeSel) modeSel.value = settings.mode;
      if (typeof scopeSel !== 'undefined' && scopeSel) scopeSel.value = settings.scope;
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
  const pendingKey = 'ltrainer.pending'; // one-shot homework request from the toolbar popup
  const studyMetaKey = 'ltrainer.studyMeta'; // {studyId: {name, chapters:[{id,name}]}} for grouping in popup/options
  const sessionKey = (studyId, chapterId) => `ltrainer.session.${studyId}.${chapterId}`;
  const studySessionKey = studyId => `ltrainer.session.${studyId}.study`;
  function storageKeyForSession(s) {
    return s && s.scope === 'study' ? studySessionKey(s.studyId) : sessionKey(s.studyId, s.chapterId);
  }
  let settings = { mode: 'full', hidden: false, scope: 'chapter' };
  // Panel visibility is per-tab (survives reloads of this tab via
  // sessionStorage, never synced/persisted across tabs).
  const TAB_HIDDEN_KEY = 'ltrainer.panelHidden';
  function tabHiddenStored() {
    try { return window.sessionStorage.getItem(TAB_HIDDEN_KEY) === '1'; } catch (e) { return false; }
  }
  function storeTabHidden(h) {
    try { window.sessionStorage.setItem(TAB_HIDDEN_KEY, h ? '1' : '0'); } catch (e) { /* in-memory only */ }
  }
  async function loadSettings() {
    try {
      const v = await storage('get', settingsKey);
      if (v) {
        if (v.mode === 'full' || v.mode === 'branch') settings.mode = v.mode;
        if (v.scope === 'chapter' || v.scope === 'study') settings.scope = v.scope;
      }
    } catch (e) { /* keep defaults */ }
  }
  function saveSettings() {
    const { hidden, ...rest } = settings; // hidden is per-tab; never persist/sync it
    storage('set', settingsKey, rest).catch(() => {});
  }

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
    // Day-granular due dates: floor existing timestamps to local midnight
    // so everything due "today" becomes due from the start of the day.
    let catalogDirty = false;
    for (const e of Object.values(catalog)) {
      if (e && typeof e.dueAt === 'number') {
        const f = C.startOfDayMs(e.dueAt);
        if (f !== e.dueAt) { e.dueAt = f; catalogDirty = true; }
      }
    }
    // Backfill: lines with lifetime misses but no card (e.g. graduated
    // out of the old catalog by a 100%) re-enter the pool — ease
    // discounted per past lapse, reps reset so the relearning cap
    // applies until the line is proven again.
    try {
      const now = Date.now();
      let added = 0;
      for (const e of Object.values(lineStats)) {
        if (!e || !(e.misses > 0) || !e.studyId || !e.chapterId || !e.path) continue;
        const k = catalogKeyFor(e.studyId, e.chapterId, e.path);
        if (catalog[k]) continue;
        if (Object.values(catalog).some(x => C.entriesMatch(e, x))) continue;
        catalog[k] = {
          ...C.newCard(now),
          dueAt: C.startOfDayMs(now),
          ease: Math.max(1.3, Math.round((2.5 - 0.2 * (e.lapses || 0)) * 100) / 100),
          lapses: e.lapses || 0,
          reviews: e.completions || 0,
          lastPct: e.lastPct, bestPct: e.bestPct,
          studyId: e.studyId, chapterId: e.chapterId, chapterName: e.chapterName,
          path: e.path, label: e.label, sans: e.sans,
          sansKey: e.sansKey || (e.sans ? e.sans.join(' ') : undefined),
        };
        added++;
      }
      // Dedupe stale duplicates: entries whose SAN key is a prefix of
      // another entry's (same line recorded before/after a chapter edit)
      // are one line recorded twice — e.g. a truncated legacy card left
      // due forever next to the current entry. Keep the longer-key
      // entry (tie: higher score, then the later key in iteration order
      // loses via the score comparison below).
      const dedupe = (obj, scoreOf) => {
        const ks = Object.keys(obj);
        let droppedAny = false;
        for (let i = 0; i < ks.length; i++) {
          const a = obj[ks[i]];
          if (!a) continue;
          const ka = a.sansKey || (a.sans ? a.sans.join(' ') : null);
          if (!ka) continue;
          for (let j = i + 1; j < ks.length; j++) {
            const b = obj[ks[j]];
            if (!b || a.studyId !== b.studyId || a.chapterId !== b.chapterId) continue;
            const kb = b.sansKey || (b.sans ? b.sans.join(' ') : null);
            if (!kb) continue;
            if (!(ka === kb || ka.startsWith(kb + ' ') || kb.startsWith(ka + ' '))) continue;
            let dropKey;
            if (ka.length !== kb.length) dropKey = ka.length < kb.length ? ks[i] : ks[j];
            else if (scoreOf(a) !== scoreOf(b)) dropKey = scoreOf(a) < scoreOf(b) ? ks[i] : ks[j];
            else dropKey = ks[i];
            delete obj[dropKey];
            droppedAny = true;
            if (dropKey === ks[i]) break;
          }
        }
        return droppedAny;
      };
      if (dedupe(catalog, e => (e.reviews || 0) * 1e13 + (e.dueAt || 0))) catalogDirty = true;
      let statsDirty = false;
      try { statsDirty = dedupe(lineStats, e => (e.completions || 0) * 1e13 + (e.lastAt || 0)); } catch (e) { /* ignore */ }
      if (added || catalogDirty) {
        if (added) console.warn('[LTrainer] backfilled catalog cards from stats:', added);
        await storage('set', catalogKey, catalog).catch(() => {});
      }
      if (statsDirty) await storage('set', statsKey, lineStats).catch(() => {});
    } catch (e) { console.warn('[LTrainer] catalog backfill failed', e); }
  }
  function catalogKeyFor(studyId, chapterId, path) { return `${studyId}/${chapterId}/${path}`; }

  /**
   * Record a completed line: lifetime stats and a scheduling card,
   * always (cards are never deleted; intervals cap at 90d). Reads the
   * freshest catalog/stats from storage before writing — with
   * whole-object writes from a stale in-memory cache, another tab's
   * later write could clobber entries (observed in practice).
   * Fire-and-forget from the finish path.
   */
  async function scheduleLine(item) {
    if (!session || !item.done) return;
    const now = Date.now();
    const key = catalogKeyFor(session.studyId, item.chapterId || session.chapterId, item.path);
    let cat = catalog, stats = lineStats;
    try {
      const [c, s] = await Promise.all([storage('get', catalogKey), storage('get', statsKey)]);
      if (c && typeof c === 'object') cat = c;
      if (s && typeof s === 'object') stats = s;
    } catch (e) { console.warn('[LTrainer] catalog/stats read failed, using cache', e); }
    // Resolve storage keys leniently. Lichess tree node IDs (hence item.path)
    // are NOT stable across page loads for the final segment(s) — observed
    // in practice — so an exact key/path lookup can miss an existing entry
    // and read as "no card", silently resetting its history forever. Match by
    // SAN sequence first (stable), then by label + path prefix for entries
    // created before sans was stored. Found entries are re-keyed to today.
    const sansKey = (item.sans || []).join(' ');
    const matchesEntry = e => {
      if (!e || e.studyId !== session.studyId || e.chapterId !== (item.chapterId || session.chapterId)) return false;
      const entrySk = e.sansKey || (e.sans ? e.sans.join(' ') : null);
      return e.path === item.path ||
        // Prefix either way: entry recorded before this line was extended
        // (or shortened) in the chapter still refers to the same line.
        (!!entrySk && (entrySk === sansKey || entrySk.startsWith(sansKey + ' ') || sansKey.startsWith(entrySk + ' '))) ||
        (e.label === C.lineLabel(item) && e.path && e.path.length === item.path.length &&
          e.path.slice(0, -4) === item.path.slice(0, -4));
    };
    const resolveKey = obj => {
      if (obj[key]) return key;
      return Object.keys(obj).find(k => matchesEntry(obj[k])) || key;
    };
    const catKey = resolveKey(cat);
    const stKey = resolveKey(stats);
    if (catKey !== key) console.warn('[LTrainer] catalog key mismatch resolved', key, '->', catKey);
    const recordedStats = {
      ...C.recordLineStats(stats[stKey], item.pct, item.totalUserMoves, C.itemCorrect(item), now),
      studyId: session.studyId, chapterId: item.chapterId || session.chapterId,
      chapterName: item.chapterName || session.chapterName, path: item.path, label: C.lineLabel(item),
      sans: item.sans, sansKey,
    };
    if (stKey !== key) delete stats[stKey];
    stats[key] = recordedStats;
    const prev = cat[catKey];
    if (catKey !== key) delete cat[catKey];
    let studyName = null, chapterIndex = null;
    try {
      const st = analysis && analysis.study;
      studyName = (st && st.data && st.data.name) || null;
      const prevs = (st && st.chapters && st.chapters.list && typeof st.chapters.list.all === 'function')
        ? st.chapters.list.all() : [];
      const ix = prevs.findIndex(p => p.id === (item.chapterId || session.chapterId));
      chapterIndex = ix >= 0 ? ix : null;
    } catch (e) { /* metadata is best-effort */ }
    cat[key] = {
      ...C.scheduleReview(prev || C.newCard(now), item.pct, now),
      studyId: session.studyId, chapterId: item.chapterId || session.chapterId,
      chapterName: item.chapterName || session.chapterName, path: item.path, label: C.lineLabel(item),
      sans: item.sans, sansKey, studyName, chapterIndex,
    };
    // Drop any other entries referring to this same line (stale
    // truncated/drifted duplicates): they would otherwise stay due
    // forever next to the merged entry written above.
    for (const k of Object.keys(cat)) if (k !== key && matchesEntry(cat[k])) delete cat[k];
    for (const k of Object.keys(stats)) if (k !== key && matchesEntry(stats[k])) delete stats[k];
    try { await storage('set', statsKey, stats); } catch (e) { console.warn('[LTrainer] stats write failed', e); }
    try { await storage('set', catalogKey, cat); } catch (e) { console.warn('[LTrainer] catalog write failed', e); }
    catalog = cat;
    lineStats = stats;
    // Read back to prove the write landed in the storage settings reads.
    let verified = false;
    try {
      const check = await storage('get', catalogKey);
      const present = !!(check && Object.values(check).some(matchesEntry));
      verified = present;
      if (!verified) console.warn('[LTrainer] catalog verification failed', { catKey, present });
    } catch (e) { console.warn('[LTrainer] catalog verify read failed', e); }
    return { verified };
  }

  /** Raw catalog entries due now, scoped by the settings scope (whole
   *  study or just the current chapter). Path resolution against each
   *  chapter's current tree happens at session-creation time in
   *  startNewSession. */
  function dueEntriesForScope() {
    // Scope follows SETTINGS (what a new Review session would use), not
    // the loaded session's scope — otherwise the due count/button can
    // promise lines (in other chapters) that a chapter-scoped Review
    // session then cannot reach ("No due lines found").
    let sid = null, cid = null;
    if (session) sid = session.studyId;
    else if (analysis) sid = studyInfo(analysis).studyId;
    if (!sid) return [];
    if ((settings.scope || 'chapter') !== 'study') {
      cid = analysis ? studyInfo(analysis).chapterId : (session && session.chapterId);
    }
    const now = Date.now();
    const out = [];
    for (const e of Object.values(catalog)) {
      if (e && e.studyId === sid && (!cid || e.chapterId === cid) && C.isDue(e, now)) out.push(e);
    }
    return out;
  }

  /* ---------------- session state ---------------- */
  let session = null;      // core session object (plain JSON)
  let currentItem = null;
  let liveTreeSig = null;  // fingerprint of the chapter tree when the session went live
  let expectingChapterId = null; // target chapter of a programmatic switch in flight
  let loadedForChapter = null; // "studyId/chapterId" session was loaded for
  let saveTimer = null;
  function saveSession() {
    if (!session) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      storage('set', storageKeyForSession(session), session).catch(() => {});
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
      studyName: study && study.data ? (study.data.name || null) : null,
      chapterId: chapter ? chapter.id : null,
      chapterName: chapter ? chapter.name : '(chapter)',
      chapterOrientation: (study && study.data && study.data.chapter && study.data.chapter.setup)
        ? (study.data.chapter.setup.orientation || null) : null,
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

    const parWasMyMove = positionColor(parNode) === (currentItem.orientation || session.orientation);
    const isBad = a.path !== '' && !onTarget;
    if (isBad) {
      // Stale native auto-next race: a Lichess timer scheduled before our
      // patch (e.g. by the GamebookPlayCtrl constructor when the chapter
      // is first put in play mode) captures the NATIVE next, which plays
      // the mainline move for the opponent — off-target on a variation
      // line, flashing red "bad" feedback. Undo an opponent's off-target
      // move synchronously instead; the re-jump recomputes 'good' and our
      // auto-advance plays the accepted move. (The user's own wrong
      // moves have parWasMyMove true and keep the normal bad/retry flow.)
      if (!parWasMyMove && acc && currentItem.path.startsWith(parPath)) {
        a.userJump(parPath);
        return;
      }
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
      // Completing the final unfinished line ends the session right here:
      // there is no "Next line". Lichess's native end-of-chapter view is
      // restored (chapter scope: "Next chapter" + "Play again"; whole-study
      // scope keeps "Next chapter" suppressed — see relabelPlayAgain).
      const isLastLine = session.items.every(i => i.done);
      Promise.resolve(scheduleLine(doneItem)).then(res => {
        if (!res) return;
        // Suppress if the user has already moved on to another line;
        // when finishing, currentItem is null and the status belongs here.
        if (currentItem !== doneItem && currentItem !== null) return;
        setStatus(res.verified
          ? `Scored ${doneItem.pct}% — scheduled for review ✓`
          : `⚠ Scored ${doneItem.pct}%, but the catalog write could not be verified — see console (filter LTrainer)`);
        // The stats line above was rendered before this async write
        // landed (it would still show the just-completed line as due);
        // refresh now that the catalog actually reflects the new date.
        refreshPanelStats();
        renderControls(true);
      }).catch(e => { console.warn('[LTrainer] scheduleLine failed', e); refreshPanelStats(); });
      if (isLastLine) {
        finishSession('finished');
        showReport(); // auto-advance to the report on completion
      } else {
        awaitingAdvance = true;
        relabelPlayAgain();
        saveSession();
        refreshPanelStats();
        renderList();
      }
    }

    // ---- auto-advance opponent moves / retry wrong moves ----
    // Delays deliberately beat Lichess's native equivalents (good: 300ms
    // at root / 1000ms elsewhere; bad: 800ms): a native timer scheduled
    // before our patch captured the native next/retry and must not win
    // the race (it would play the mainline move — see the isBad guard).
    if (!state.comment) {
      if (state.feedback === 'good') {
        autoTimer = setTimeout(() => { if (gp && gp.state === state) ourNext(); }, a.path ? 250 : 150);
      } else if (state.feedback === 'bad') {
        autoTimer = setTimeout(() => { if (gp && gp.state === state) ourRetry(); }, 700);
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

  // All non-computer lines regardless of gamebook stamps. Fallback for
  // SAN matching when stamped enumeration misses lines (stamps not yet
  // applied on the live tree — e.g. owner's chapter not yet in play
  // mode — stamped enumeration then sees only the server-stamped
  // mainline and every variation looks deleted).
  function collectAllLines() {
    return C.enumerateLeafLines(analysis.tree.root, analysis, true);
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
    // Fallback: stamped enumeration may be incomplete (stamps not yet
    // applied); check the full tree before declaring lines gone.
    let bySansAll = null;
    let allLinesCache = null;
    const findLineAny = it => {
      const hit = findLine(it);
      if (hit) return hit;
      try {
        if (!bySansAll) {
          allLinesCache = collectAllLines();
          bySansAll = new Map(allLinesCache.map(l => [l.nodes.map(n => n.san).join(' '), l]));
        }
        return bySansAll.get((it.sans || []).join(' ')) ||
          findLineBySansPrefix(allLinesCache, (it.sans || []).join(' ')) || null;
      } catch (e) { return null; }
    };

    if (currentItem) {
      const curLine = findLineAny(currentItem);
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
    const curChapId = studyInfo(analysis).chapterId;
    for (const it of session.items) {
      if (it === currentItem) { kept.push(it); continue; }
      // Items from other chapters of a whole-study session are unaffected
      // by this chapter's edit; leave them as-is.
      if ((it.chapterId || session.chapterId) !== curChapId) { kept.push(it); continue; }
      const line = findLineAny(it);
      if (!line) { dropped++; continue; }
      if (!it.done) {
        it.path = line.path;
        it.startPath = C.startPathFor(line, session.mode);
        it.userPositions = C.userMovePositions(line, session.mode, it.orientation || session.orientation, analysis.tree.root.ply);
        it.totalUserMoves = it.userPositions.length;
        if (it.totalUserMoves === 0) { dropped++; continue; }
      }
      it.label = C.labelFor(line, session.mode, it.orientation || session.orientation, analysis.tree.root.ply);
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

  function sleepMs(ms) { return new Promise(r => setTimeout(r, ms)); }

  /** Clear engine/variation auto-shapes. A chapter that loads in analyse
   *  mode (owner's own) shows the server-eval best-move arrow until play
   *  mode engages (isCevalAllowed flips false) — clearing at that moment
   *  and at line start keeps the solution from flashing on screen. */
  function clearAutoShapes() {
    try {
      const cg = analysis && analysis.chessground;
      if (cg && typeof cg.setAutoShapes === 'function') cg.setAutoShapes([]);
    } catch (e) { /* best-effort */ }
  }

  function gpNowSafe() {
    try { return analysis && typeof analysis.gamebookPlay === 'function' ? analysis.gamebookPlay() : null; }
    catch (e) { return null; }
  }

  /** Server data for the loaded chapter, once Lichess has actually loaded
   *  `targetId` (vm.chapterId flips immediately on setChapter, long before
   *  the chapter data arrives). */
  function loadedChapterData(targetId) {
    const study = analysis && analysis.study;
    const ch = study && study.data && study.data.chapter;
    return ch && ch.id === targetId ? ch : null;
  }

  /**
   * Owners/contributors open their own gamebook chapters in analyse mode:
   * no GamebookPlayCtrl exists and the tree nodes never get their `gamebook`
   * stamp, so collectLines() finds nothing. Ask Lichess to play the chapter
   * instead (its own setGamebookOverride does the stamping/instantiation).
   * No-op for other users' chapters and wherever gp already exists.
   */
  function ensureGamebookPlay(targetId) {
    const study = analysis && analysis.study;
    if (!study) return false;
    const ch = loadedChapterData(targetId);
    if (!ch || !ch.gamebook) return false;
    if (gpNowSafe()) return true;
    if (typeof study.setGamebookOverride === 'function') {
      try { study.setGamebookOverride('play'); } catch (e) { console.warn('[LTrainer] setGamebookOverride failed', e); }
    }
    return !!gpNowSafe();
  }

  /** Switch the Lichess study chapter and wait until its data is loaded.
   *  Never blocks indefinitely: Lichess's reload is throttled, so the
   *  setChapter promise can lag well behind the actual chapter load — race
   *  it and poll for the loaded data instead. A chapter whose data says it
   *  isn't a gamebook lesson settles immediately (no controller will ever
   *  appear); callers just collect zero lines from it and move on. */
  async function switchChapter(targetId) {
    if (!analysis || !analysis.study) return false;
    const study = analysis.study;
    const vmMatches = studyInfo(analysis).chapterId === targetId;
    // vm.chapterId flips immediately on setChapter, long before the
    // chapter data/tree lands. Trust the fast path only once the target
    // chapter's data is actually loaded (or no data field exists);
    // otherwise fall through to the wait loop below (which re-issues
    // xhrReload if the data never arrives). Without this, startLine
    // would resolve items against the PREVIOUS chapter's tree and drop
    // them all.
    const dataLanded = !(study.data && study.data.chapter) || !!loadedChapterData(targetId);
    if (vmMatches && dataLanded) {
      ensureGamebookPlay(targetId);
      return true;
    }
    expectingChapterId = targetId;
    if (!vmMatches) {
      let p = null;
      try {
        if (typeof study.setChapter === 'function') p = study.setChapter(targetId);
        else if (study.chapterSelect && typeof study.chapterSelect.set === 'function') p = study.chapterSelect.set(targetId);
        else { expectingChapterId = null; return false; }
      } catch (e) { console.warn('[LTrainer] setChapter failed', e); }
      if (p && typeof p.then === 'function') {
        await Promise.race([p.catch(() => {}), sleepMs(3500)]);
      }
    }
    const t0 = Date.now();
    let forcedAt = 0;
    let reloadedAt = 0;
    while (Date.now() - t0 < 8000) {
      if (studyInfo(analysis).chapterId === targetId) {
        let n = 0;
        try { n = collectLines().length; } catch (e) { /* not ready */ }
        const g = gpNowSafe();
        const ch = loadedChapterData(targetId);
        const hasDataField = !!(study.data && study.data.chapter);
        if (hasDataField && !ch) {
          // vm.chapterId flips immediately on setChapter, but the loaded
          // data/tree/controller may still be the PREVIOUS chapter's —
          // lines+gp from them must not count as success. Lichess's
          // reload is throttled (only the last queued call survives), so
          // ours may have been dropped: re-ask once after 2s.
          if (!reloadedAt && Date.now() - t0 > 2000) {
            reloadedAt = Date.now();
            try { if (typeof study.xhrReload === 'function') study.xhrReload(); } catch (e) { /* best-effort */ }
          }
        } else if (ch) {
          // Chapter data has landed.
          if (n && g) { expectingChapterId = null; return true; }
          if (ch.gamebook === false) { expectingChapterId = null; return true; }
          if (ch.gamebook && !g) {
            ensureGamebookPlay(targetId);
            clearAutoShapes();
            if (!forcedAt) forcedAt = Date.now();
            else if (Date.now() - forcedAt > 2000) { expectingChapterId = null; return true; }
          } else if (ch.gamebook && g && !n && forcedAt && Date.now() - forcedAt > 2000) {
            expectingChapterId = null; return true; // loaded & playing, but no lines
          }
        } else {
          // Older Lichess/mock without chapter data: lines+gp is all we get.
          if (n && g) { expectingChapterId = null; return true; }
        }
      }
      await sleepMs(120);
    }
    expectingChapterId = null;
    // Deadline reached. If Lichess exposes chapter data, only report
    // success when the TARGET chapter's data actually landed; otherwise
    // startLine would proceed against the previous chapter's tree and
    // resolution would drop every item, ending the session. Returning
    // false keeps the session intact with a retryable status message.
    if (study.data && study.data.chapter) return !!loadedChapterData(targetId);
    return studyInfo(analysis).chapterId === targetId;
  }

  /**
   * Remap a chapter's session items onto the live tree now that we're on
   * that chapter. Items gathered from the study PGN carry synthetic paths;
   * saved-session items may carry paths drifted since the save. Matching
   * is by SAN sequence (stable). Items with no live counterpart are
   * dropped; when none match, the whole chapter's items are dropped
   * (not a lesson chapter, or edited beyond recognition).
   * Returns { dropped: [item...] } (items already removed from session).
   */
  function resolveChapterItems(chapterId) {
    const dropped = [];
    if (!session || !analysis || !analysis.tree) return { dropped };
    const items = session.items.filter(it => (it.chapterId || session.chapterId) === chapterId);
    if (!items.length) return { dropped };
    // Never resolve against a tree that isn't this chapter's loaded data
    // yet (vm id flips long before data lands): matching would drop
    // every item. Leave them; a later visit resolves once loaded.
    if (analysis.study && analysis.study.data && analysis.study.data.chapter &&
        !loadedChapterData(chapterId)) return { dropped };
    let lines;
    try { lines = collectLines(); } catch (e) { return { dropped }; }
    const liveRootPly = analysis.tree.root.ply;
    const bySans = new Map();
    for (const l of lines) bySans.set(l.nodes.map(n => n.san).join(' '), l);
    let matched = 0;
    const applyLine = (it, line) => {
      it.path = line.path;
      it.startPath = C.startPathFor(line, session.mode);
      it.nodes = line.nodes;
      it.lastDivergenceDepth = line.lastDivergenceDepth || 0;
      it.label = C.labelFor(line, session.mode, it.orientation || session.orientation, liveRootPly);
      if (!Object.keys(it.results || {}).length) {
        it.userPositions = C.userMovePositions(line, session.mode, it.orientation || session.orientation, liveRootPly);
        it.totalUserMoves = it.userPositions.length;
      }
    };
    for (const it of items) {
      const line = bySans.get((it.sans || []).join(' '));
      if (!line) { dropped.push(it); continue; }
      // Cheap identity check: already resolved onto this live path.
      if (it.path === line.path && it.startPath === C.startPathFor(line, session.mode)) { matched++; continue; }
      matched++;
      applyLine(it, line);
    }
    if (dropped.length) {
      // Stamped enumeration may be incomplete (gamebook stamps not yet
      // applied on this tree): retry the misses against all non-computer
      // lines before declaring them gone.
      try {
        const allLines = collectAllLines();
        const bySansAll = new Map(allLines.map(l => [l.nodes.map(n => n.san).join(' '), l]));
        for (let i = dropped.length - 1; i >= 0; i--) {
          const it = dropped[i];
          // Exact unstamped match first, then SAN-prefix extension
          // (item recorded before this line was extended/shortened).
          const line = bySansAll.get((it.sans || []).join(' ')) ||
            findLineBySansPrefix(allLines, (it.sans || []).join(' '));
          if (!line) continue;
          dropped.splice(i, 1);
          matched++;
          applyLine(it, line);
        }
        if (matched) console.warn('[LTrainer] resolve fallback matched unstamped lines on chapter', chapterId, 'matched', matched);
      } catch (e) { /* keep drops as-is */ }
    }
    if (dropped.length) {
      const dropSet = new Set(dropped);
      session.items = session.items.filter(it => !dropSet.has(it));
      session.order = session.items.map(i => session.scope === 'study' ? `${i.chapterId}|${i.path}` : i.path);
      if (session.currentIndex >= session.items.length || session.currentIndex < 0) {
        session.currentIndex = Math.max(0, session.items.length - 1);
      }
      saveSession();
      console.warn('[LTrainer] dropped unresolvable items on chapter', chapterId, dropped.length, 'matched', matched);
    }
    return { dropped };
  }

  async function startLine(index, opts) {
    const item = session.items[index];
    if (!item) return;
    const targetChapter = item.chapterId || session.chapterId;
    const prevChapter = currentItem ? (currentItem.chapterId || session.chapterId) : null;
    if (targetChapter && analysis) {
      const curInfo = studyInfo(analysis);
      // Switch (or wait for data) when the vm chapter differs OR when the
      // vm id already flipped but the target chapter's data/tree hasn't
      // landed yet — resolving against the previous chapter's tree would
      // drop this chapter's items as "not found".
      const dataPending = !!(analysis.study && analysis.study.data && analysis.study.data.chapter &&
        !loadedChapterData(targetChapter));
      if (curInfo.chapterId !== targetChapter || dataPending) {
        setStatus(`Switching to chapter ${item.chapterName || ''}…`);
        const ok = await switchChapter(targetChapter);
        if (!ok) { setStatus('Could not switch chapter — try clicking the line again.'); return; }
      }
    }
    ensureGamebookPlay(targetChapter);
    patchGp();
    // Remap this chapter's items onto the live tree before using any of
    // their paths (PGN-gathered items carry synthetic paths).
    const res = resolveChapterItems(targetChapter);
    if (res.dropped.includes(item)) {
      if (!session.items.length) {
        setStatus('No trainable lines remain in this session.');
        finishSession('ended');
        showReport();
        return;
      }
      let nxt = -1;
      for (let off = 0; off < session.items.length; off++) {
        const i = (index + off) % session.items.length;
        if (!session.items[i].done) { nxt = i; break; }
      }
      if (nxt === -1) { finishSession('finished'); showReport(); return; }
      setStatus(`Skipped ${res.dropped.length} line${res.dropped.length === 1 ? '' : 's'} no longer in “${item.chapterName || targetChapter}”.`);
      startLine(nxt);
      return;
    }
    index = session.items.indexOf(item);
    if (prevChapter !== targetChapter) refreshLiveTreeSig();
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
    clearAutoShapes(); // no engine best-move arrow flash at line start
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

  /** Resolve due catalog entries for one chapter onto today's line paths. */
  function resolveDuePathsForLines(entries, lines, orientation, rootPly) {
    const bySans = new Map(lines.map(l => [l.nodes.map(n => n.san).join(' '), l.path]));
    const byPath = new Map(lines.map(l => [l.path, l.path]));
    const out = [];
    for (const e of entries) {
      const sk = e.sansKey || (e.sans ? e.sans.join(' ') : null);
      let p = null;
      if (sk && bySans.has(sk)) p = bySans.get(sk);
      else if (byPath.has(e.path)) p = e.path;
      else {
        let cand = lines.find(l => e.path && l.path.length === e.path.length &&
          l.path.slice(0, -4) === e.path.slice(0, -4) &&
          (C.labelFor(l, 'full', orientation, rootPly) === e.label ||
           C.labelFor(l, 'branch', orientation, rootPly) === e.label));
        // SAN-prefix extension before path-prefix (see refreshDueSansKeys):
        // path-prefix alone can pick a sibling leaf at a branching node.
        if (!cand && sk) cand = findLineBySansPrefix(lines, sk);
        if (!cand && e.path) {
          const cands = lines.filter(l => l.path.length === e.path.length &&
            l.path.slice(0, -4) === e.path.slice(0, -4));
          if (cands.length === 1) cand = cands[0];
        }
        if (cand) p = cand.path;
      }
      if (p) out.push(p);
    }
    return out;
  }

  /**
   * Find the unique line whose SAN sequence equals `sk`, extends it
   * (the recorded line was later extended in the chapter), or is
   * extended by it (the chapter line was later shortened). Returns null
   * when nothing matches or the match is ambiguous. This handles due
   * entries recorded before the chapter was edited.
   */
  function findLineBySansPrefix(lines, sk) {
    if (!sk) return null;
    let hit = null;
    for (const l of lines) {
      const ls = l.nodes.map(n => n.san).join(' ');
      if (ls === sk || ls.startsWith(sk + ' ') || sk.startsWith(ls + ' ')) {
        if (hit) return null; // ambiguous
        hit = l;
      }
    }
    return hit;
  }

  /**
   * Refresh due entries' SAN keys against the CURRENT chapter's live tree
   * (exact path, then label+path-prefix under either start mode). Entries
   * recorded before SAN keys were stored — or with drifted path ids —
   * would otherwise never match PGN lines by SAN sequence and the due
   * session would come up empty ("No due lines found") despite the
   * panel counting them due. Best-effort: unresolvable entries pass
   * through unchanged.
   */
  function refreshDueSansKeys(entries) {
    try {
      if (!analysis || !analysis.tree || !analysis.study) return entries;
      const info = studyInfo(analysis);
      if (!entries.some(e => e.chapterId === info.chapterId)) return entries;
      // Use the UNSTAMPED enumeration: in analyse mode (owner's own
      // chapter not yet in play mode) stamped enumeration sees only the
      // mainline, so variation lines would be invisible to matching.
      const lines = collectAllLines();
      if (!lines.length) return entries;
      const bySans = new Map(lines.map(l => [l.nodes.map(n => n.san).join(' '), l]));
      const byPath = new Map(lines.map(l => [l.path, l]));
      const rootPly = analysis.tree.root.ply;
      return entries.map(e => {
        if (e.chapterId !== info.chapterId) return e;
        const sk = e.sansKey || (e.sans ? e.sans.join(' ') : null);
        let line = (sk && bySans.get(sk)) || byPath.get(e.path) || null;
        if (!line && e.path) {
          line = lines.find(l => l.path.length === e.path.length &&
            l.path.slice(0, -4) === e.path.slice(0, -4) &&
            (C.labelFor(l, 'full', info.orientation, rootPly) === e.label ||
             C.labelFor(l, 'branch', info.orientation, rootPly) === e.label)) || null;
        }
        // SAN-prefix extension before path-prefix: a recording truncated
        // at a branching node shares its path prefix with SIBLING leaves
        // too, and the path-prefix fallback would pick the wrong sibling
        // (e.g. Qxd6 sibling of an extended cxd6 line). The SAN sequence
        // extension is far more specific.
        if (!line && sk) line = findLineBySansPrefix(lines, sk);
        if (!line && e.path) {
          // Last resort: unique path-prefix match (ids drift only in the
          // final segment(s), and recorded labels may predate current
          // labeling logic). Require exactly one candidate.
          const cands = lines.filter(l => l.path.length === e.path.length &&
            l.path.slice(0, -4) === e.path.slice(0, -4));
          if (cands.length === 1) line = cands[0];
        }
        if (!line) return e;
        const sans = line.nodes.map(n => n.san);
        return { ...e, sans, sansKey: sans.join(' ') };
      });
    } catch (err) {
      return entries;
    }
  }

  /**
   * Fast collection: one request to Lichess's whole-study PGN export
   * yields every chapter's tree (with ChapterMode/Orientation/FEN tags).
   * Items carry synthetic paths and are remapped onto the live tree by
   * SAN sequence when their chapter is first visited (resolveChapterItems).
   * Returns null when the export can't be used (fetch failure, missing
   * chapters) so the caller can fall back to visiting chapters.
   */
  async function collectFromPgn(targets, dueEntries) {
    const info0 = studyInfo(analysis);
    const studyId = info0.studyId;
    let text;
    try {
      const r = await fetch(`https://lichess.org/api/study/${studyId}.pgn`, { credentials: 'same-origin' });
      if (!r.ok) return null;
      text = await r.text();
    } catch (e) { console.warn('[LTrainer] study PGN fetch failed', e); return null; }
    let games;
    try { games = C.parseStudyPgn(text); } catch (e) { console.warn('[LTrainer] study PGN parse failed', e); return null; }
    const byChapter = new Map();
    for (const g of games) if (g.chapterId) byChapter.set(g.chapterId, g);
    if (targets.some(p => !byChapter.has(p.id))) {
      console.warn('[LTrainer] study PGN missing chapters, falling back to visiting');
      return null;
    }
    const allItems = [], chapterMetas = [];
    let skippedNonLesson = 0;
    for (const preview of targets) {
      const g = byChapter.get(preview.id);
      if (g.mode && g.mode !== 'gamebook') { skippedNonLesson++; continue; }
      let lines = [];
      try { lines = C.enumerateLeafLines(g.root, null); } catch (e) { lines = []; }
      if (!lines.length || lines.every(l => !(l.nodes || []).length)) continue;
      const validColor = c => (c === 'white' || c === 'black') ? c : null;
      const orientation = validColor(g.orientation) || validColor(g.turn) || validColor(preview.orientation) || 'white';
      const chapterName = preview.name || g.chapterName || info0.chapterName;
      let onlyPaths;
      if (dueEntries) {
        const onlySet = new Set();
        for (const e of dueEntries) {
          if (e.chapterId !== preview.id) continue;
          const sk = e.sansKey || (e.sans ? e.sans.join(' ') : null);
          const line = findLineBySansPrefix(lines, sk);
          if (line) onlySet.add(line.path);
        }
        onlyPaths = [...onlySet];
        if (!onlyPaths.length) continue;
      }
      const sub = C.createSession({
        studyId, chapterId: preview.id, chapterName,
        mode: settings.mode, orientation, rootPly: g.rootPly, lines, onlyPaths,
      });
      if (sub.items.length) {
        chapterMetas.push({ chapterId: preview.id, chapterName, orientation, rootPly: g.rootPly });
        allItems.push(...sub.items);
      }
    }
    return { allItems, chapterMetas, skippedNonLesson, studyId };
  }

  /** Slow collection (fallback, and for targeted retrain sessions whose
   *  line paths are live-tree paths): visit each chapter and read its
   *  live tree. */
  async function collectByVisiting(targets, onlyByChapter, dueEntries, startInfo) {
    const allItems = [], chapterMetas = [];
    let skippedNonLesson = 0;
    let studyId = startInfo.studyId;
    let chapNo = 0;
    for (const preview of targets) {
      const chapId = preview.id;
      chapNo++;
      if (studyInfo(analysis).chapterId !== chapId) {
        setStatus(`Collecting lines (${chapNo}/${targets.length}) from “${preview.name || chapId}”…`);
        const okSw = await switchChapter(chapId);
        if (!okSw) continue;
      }
      ensureGamebookPlay(chapId);
      const info = studyInfo(analysis);
      studyId = info.studyId || studyId;
      let lines = [];
      try { lines = collectLines(); } catch (e) { lines = []; }
      if (!lines.length || lines.every(l => !(l.nodes || []).length)) {
        const ch = loadedChapterData(chapId);
        if (ch && ch.gamebook === false) skippedNonLesson++;
        continue;
      }
      const validColorV = c => (c === 'white' || c === 'black') ? c : null;
      const orientation = validColorV(info.chapterOrientation) || validColorV(preview.orientation) || validColorV(info.orientation) || 'white';
      const rootPly = analysis.tree.root.ply;
      const chapterName = preview.name || info.chapterName;
      let onlyPaths = onlyByChapter ? onlyByChapter.get(chapId) : undefined;
      if (dueEntries) {
        onlyPaths = resolveDuePathsForLines(dueEntries.filter(e => e.chapterId === chapId), lines, orientation, rootPly);
        if (!onlyPaths.length) continue;
      }
      const sub = C.createSession({
        studyId, chapterId: chapId, chapterName,
        mode: settings.mode, orientation, rootPly, lines, onlyPaths,
      });
      if (sub.items.length) {
        chapterMetas.push({ chapterId: chapId, chapterName, orientation, rootPly });
        allItems.push(...sub.items);
      }
    }
    return { allItems, chapterMetas, skippedNonLesson, studyId };
  }

  /**
   * Start a new session. Scope is settings.scope ('chapter' | 'study')
   * unless the argument forces it:
   *  - string[] paths: only those lines of the current chapter
   *  - {chapterId,path}[]: only those lines (scope by span)
   *  - {dueEntries}: only currently-due catalog entries, resolved per chapter
   * Lines are gathered from the whole-study PGN export in one request
   * (collectFromPgn); chapters are only switched to when one of their
   * lines is reached, and items are remapped onto the live tree then
   * (resolveChapterItems). PGN failures and targeted retrain sessions
   * fall back to visiting chapters (collectByVisiting). Catalog/stats
   * keys are chapter-scoped already, so scheduling is unaffected.
   */
  async function startNewSession(arg) {
    if (!analysis || !analysis.study) { setStatus('Open a study chapter first.'); return; }
    const startInfo = studyInfo(analysis);
    if (!startInfo.studyId) { setStatus('Open a study chapter first.'); return; }
    let onlyByChapter = null;
    let forcedScope = null;
    let dueEntries = null;
    if (Array.isArray(arg) && arg.length && typeof arg[0] === 'object') {
      onlyByChapter = new Map();
      for (const o of arg) {
        if (!o || !o.chapterId || !o.path) continue;
        if (!onlyByChapter.has(o.chapterId)) onlyByChapter.set(o.chapterId, []);
        onlyByChapter.get(o.chapterId).push(o.path);
      }
      forcedScope = onlyByChapter.size > 1 ? 'study' : 'chapter';
    } else if (Array.isArray(arg)) {
      onlyByChapter = new Map([[startInfo.chapterId, arg.slice()]]);
      forcedScope = 'chapter';
    } else if (arg && Array.isArray(arg.dueEntries)) {
      dueEntries = arg.dueEntries;
      if (arg.forceScope === 'study' || arg.forceScope === 'chapter') forcedScope = arg.forceScope;
      else {
        // Widen to whole-study when the dues live outside the current
        // chapter (or span chapters) so they are actually reachable.
        const chapSet = new Set(dueEntries.map(e => e.chapterId));
        if (chapSet.size > 1 || (chapSet.size === 1 && !chapSet.has(startInfo.chapterId))) forcedScope = 'study';
      }
    }
    const scope = forcedScope || settings.scope || 'chapter';
    const study = analysis.study;
    let previews = [];
    try {
      previews = (study.chapters && study.chapters.list && typeof study.chapters.list.all === 'function')
        ? study.chapters.list.all() : [];
    } catch (e) { previews = []; }
    if (!previews.length) previews = [study.currentChapter()];
    // Targeted retrain sessions name their chapters explicitly — those
    // chapters are the targets even when the user is viewing another one.
    const targets = onlyByChapter
      ? previews.filter(p => onlyByChapter.has(p.id))
      : scope === 'study' ? previews : previews.filter(p => p.id === startInfo.chapterId);
    if (!targets.length) { setStatus('No chapters found in this study.'); return; }

    // Gather lines: whole-study PGN export in one request when possible
    // (no visiting chapters — each chapter is only switched to when one of
    // its lines is reached, and items are remapped onto the live tree
    // then). Targeted retrain sessions and PGN failures use the visiting
    // collector.
    let built = null;
    if (!onlyByChapter) {
      if (dueEntries) dueEntries = refreshDueSansKeys(dueEntries);
      setStatus('Fetching study lines…');
      built = await collectFromPgn(targets, dueEntries);
    }
    if (!built) built = await collectByVisiting(targets, onlyByChapter, dueEntries, startInfo);
    const { allItems, chapterMetas, skippedNonLesson } = built;
    let studyId = built.studyId || startInfo.studyId;
    if (!allItems.length) {
      setStatus(dueEntries ? 'No due lines found.' :
        skippedNonLesson ? `No interactive-lesson (gamebook) chapters found here — ${skippedNonLesson} chapter${skippedNonLesson === 1 ? ' is' : 's are'} not in gamebook mode. In Lichess, edit the chapter${skippedNonLesson === 1 ? '' : 's'} and set the mode to Interactive lesson, then try again.` :
        scope === 'study' ? 'No trainable lines with moves for your side found in this study.' :
        'No variation lines found in this chapter.');
      session = null;
      return;
    }
    const items = C.fisherYates(allItems, Math.random);
    session = {
      version: 1,
      studyId,
      chapterId: targets[0].id,
      chapterName: targets[0].name || startInfo.chapterName,
      scope,
      chapters: chapterMetas,
      mode: settings.mode,
      orientation: items[0].orientation,
      rootPly: items[0].rootPly,
      startedAt: Date.now(),
      order: items.map(i => `${i.chapterId}|${i.path}`),
      items,
      currentIndex: 0,
      status: 'active',
    };
    loadedForChapter = `${studyId}/${scope === 'chapter' && onlyByChapter ? targets[0].id : startInfo.chapterId}`;
    remappedKey = loadedForChapter;
    // Collection may have switched chapters programmatically; sync the
    // poll's last-seen chapter so it doesn't read that switch as the
    // user navigating away and discard this session (see poll()).
    lastChapterKey = `${studyId}/${studyInfo(analysis).chapterId}`;
    saveSession();
    refreshLiveTreeSig();
    await startLine(0);
    setStatus((scope === 'study'
      ? `Session started: ${items.length} lines across ${chapterMetas.length} chapters, shuffled.`
      : `Session started: ${items.length} lines, shuffled.`) +
      (skippedNonLesson ? ` ${skippedNonLesson} non-lesson chapter${skippedNonLesson === 1 ? '' : 's'} skipped.` : ''));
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
    // Never remap against a tree whose chapter data hasn't landed yet
    // (vm chapter id flips first): items would all look deleted.
    if (analysis.study && analysis.study.data && analysis.study.data.chapter &&
        !loadedChapterData(studyInfo(analysis).chapterId)) return;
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
    let bySansAll = null;
    let allLinesCache = null;
    const kept = [];
    const curChapId = studyInfo(analysis).chapterId;
    for (const it of sess.items) {
      // Whole-study sessions: only remap items belonging to the loaded chapter;
      // other chapters' items are verified when those chapters are visited.
      if (sess.scope === 'study' && (it.chapterId || sess.chapterId) !== curChapId) { kept.push(it); continue; }
      const sk = (it.sans || []).join(' ');
      let line = byPath.get(it.path) || (sk ? bySans.get(sk) : null) ||
        byPrefix.get(`${it.path.length}|${it.path.slice(0, -4)}`) || null;
      if (!line && sk) {
        // Stamped enumeration may be incomplete (stamps not yet applied):
        // retry against all non-computer lines before dropping the item.
        try {
          if (!bySansAll) {
            allLinesCache = collectAllLines();
            bySansAll = new Map(allLinesCache.map(l => [l.nodes.map(n => n.san).join(' '), l]));
          }
          line = bySansAll.get(sk) || findLineBySansPrefix(allLinesCache, sk) || null;
        } catch (e) { /* fall through to drop */ }
      }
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
    let savedKey = sessionKey(info.studyId, info.chapterId);
    try {
      let saved = await storage('get', savedKey);
      if (!saved) {
        const sk = studySessionKey(info.studyId);
        const s2 = await storage('get', sk);
        if (s2 && s2.scope === 'study') { saved = s2; savedKey = sk; }
      }
      if (saved && saved.version === 1 && Array.isArray(saved.items)) {
        session = saved;
        backfillLabels(session);
      }
    } catch (e) { /* fresh start */ }
    // An empty saved session carries no progress (e.g. wiped by an older
    // bug): discard it and its storage key rather than showing a phantom
    // "press Resume" state with no Resume button.
    if (session && Array.isArray(session.items) && !session.items.length) {
      storage('remove', savedKey).catch(() => {});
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
      <div class="head" id="head"><b>♟ Variation Trainer <span class="build">· build 35</span></b><span class="chev">▾</span><button id="hideBtn" title="Hide panel entirely">✕</button></div>
      <div class="body" id="mainBody">
        <div class="row">
          <label for="modeSel">Start lines:</label>
          <select id="modeSel">
            <option value="full">from move 1</option>
            <option value="branch">from branch point</option>
          </select>
        </div>
        <div class="row">
          <label for="scopeSel">Session scope:</label>
          <select id="scopeSel">
            <option value="chapter">this chapter only</option>
            <option value="study">whole study (all chapters)</option>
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
  const scopeSel = $('#scopeSel');
  /**
   * Recompute start position / move counts for lines that have not been
   * started yet, when the start-mode setting changes mid-session. The
   * current line (if any) keeps its original terms so its scoring stays
   * consistent; completed lines keep their historical denominators.
   * Returns how many upcoming lines were recomputed.
   */
  function applyModeToUpcomingItems(mode) {
    if (!session) return 0;
    let linesByPath = null;
    const getLineLike = it => {
      if (it.nodes && it.nodes.length) {
        return { nodes: it.nodes, divergenceDepth: it.divergenceDepth, lastDivergenceDepth: it.lastDivergenceDepth };
      }
      // Legacy item without stored nodes: resolve on its own chapter if we're on it.
      if (analysis && analysis.tree) {
        const itemChap = it.chapterId || session.chapterId;
        if (studyInfo(analysis).chapterId === itemChap) {
          if (!linesByPath) linesByPath = new Map(collectLines().map(l => [l.path, l]));
          return linesByPath.get(it.path) || null;
        }
      }
      return null;
    };
    let changed = 0;
    const kept = [];
    for (const it of session.items) {
      const eligible = it !== currentItem && !it.done && Object.keys(it.results).length === 0;
      if (eligible) {
        const line = getLineLike(it);
        if (line) {
          it.startPath = C.startPathFor(line, mode);
          it.userPositions = C.userMovePositions(line, mode, it.orientation || session.orientation,
            it.rootPly !== undefined && it.rootPly !== null ? it.rootPly : (analysis && analysis.tree ? analysis.tree.root.ply : 0));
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

  scopeSel.addEventListener('change', () => {
    settings.scope = scopeSel.value;
    saveSettings();
    setStatus(settings.scope === 'study'
      ? 'Scope saved: whole study — applies to new sessions.'
      : 'Scope saved: this chapter only — applies to new sessions.');
  });

  function setHidden(h, save) {
    settings.hidden = !!h;
    host.style.display = h ? 'none' : '';
    chip.style.display = h ? '' : 'none';
    if (save !== false) storeTabHidden(!!h); // per-tab only; never synced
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
    // Lichess's native "Next chapter" button would jump to the next
    // chapter in study order, fighting the trainer's shuffled queue.
    // It only belongs in the native end-of-chapter view of a finished
    // chapter-scope session. Suppress it (a) while a session is live at
    // a line end — "Next line" is the only advance there — and (b) for
    // the whole-study scope always, where "next chapter in the study"
    // is meaningless. Restored otherwise (no session / finished
    // chapter-scope session).
    const nextBtn = document.querySelector('.gamebook .feedback.end button.next');
    if (nextBtn) {
      const suppressNextChapter = !!session && (session.scope === 'study' ||
        (sessionActive() && awaitingAdvance));
      if (suppressNextChapter) {
        if (nextBtn.style.display !== 'none') nextBtn.style.display = 'none';
      } else if (nextBtn.style.display === 'none') {
        nextBtn.style.display = '';
      }
    }
  }
  // The native end-of-line button (relabeled "Next line" during a session)
  // is hardwired by Lichess to jump to the root position first
  // (userJump('') + redraw); our deferred advance then jumps again —
  // flashing the start position, painfully slow-looking when the next
  // line is in another chapter. Intercept that click in the capture
  // phase while a trainer advance is pending and go straight to the
  // next line (advanceToNext/startLine jumps once, to the destination).
  document.addEventListener('click', ev => {
    if (!sessionActive() || !awaitingAdvance) return;
    const t = ev.target;
    const btn = t && typeof t.closest === 'function' &&
      t.closest('.gamebook .feedback.end button.retry');
    if (!btn) return;
    ev.preventDefault();
    ev.stopPropagation();
    awaitingAdvance = false; // consume now: guards against double-clicks mid-switch
    advanceToNext();
  }, true);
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
    const dueEntries = live ? [] : dueEntriesForScope();
    const sig = session
      ? `${session.status}|${session.currentIndex}|${session.items.filter(i => i.done).length}|${live ? 'live' : 'idle'}|due=${dueEntries.length}`
      : `none|due=${dueEntries.length}`;
    if (!force && sig === controlsSignature) return;
    controlsSignature = sig;
    // A saved session with status 'active' is NOT live after a page reload
    // (currentItem is null) — it must offer Resume, not the live controls.
    // Only sessions interrupted mid-flight (status still 'active' in
    // storage, e.g. tab reloaded) offer Resume. A session the user
    // deliberately ended ('ended') or finished must not bounce them
    // back in a Resume -> End loop; Report/Start remain available.
    const resumable = !!(session && session.status === 'active' && session.items.some(i => !i.done));
    let html = '';
    if (!live) {
      html += '<button id="btnStart">▶ Start shuffled session</button>';
      // Only offer Resume when unfinished lines remain; a completed
      // session gets the Report button (below) instead of a Resume
      // button that could only bounce to the report.
      if (resumable) html += '<button id="btnResume" class="secondary">Resume saved</button>';
      if (dueEntries.length) html += `<button id="btnReview" class="secondary">⏰ Review ${dueEntries.length} due</button>`;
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
    on('btnReview', () => startNewSession({ dueEntries: dueEntriesForScope() }));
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
    const due = dueEntriesForScope().length;
    if (due && !(session.status === 'active' && currentItem)) txt += `<br>⏰ <b>${due}</b> line${due === 1 ? '' : 's'} due for review <span style="color:#9a958f">(${settings.scope === 'study' ? 'whole study' : 'this chapter'})</span>`;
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
        const e = catalog[catalogKeyFor(session.studyId, it.chapterId || session.chapterId, it.path)];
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
    reviewPaths = below.map(i => ({ chapterId: i.chapterId || session.chapterId, path: i.path }));
    const titleEl = $('#revTitle');
    if (titleEl) titleEl.textContent = below.length ? `Retrain ${below.length} line${below.length === 1 ? '' : 's'} below 100%` : 'Retrain lines';
    const trainAll = $('#revTrainAll');
    if (trainAll) trainAll.style.display = below.length ? '' : 'none';
    if (!below.length) {
      box.innerHTML = '<p class="hint" style="margin:8px 0">Every completed line is at 100% — nothing to retrain from this session.</p>';
      return;
    }
    const rowFor = it => {
      const e = catalog[catalogKeyFor(session.studyId, it.chapterId || session.chapterId, it.path)];
      const due = e && e.dueAt <= now ? '<span class="cnt">due now</span>' : '';
      const title = `${C.lineLabel(it)} · ${it.totalUserMoves} moves · ${it.pct}% (${C.itemCorrect(it)}/${it.totalUserMoves}) — click to retrain`;
      return `<li class="clickable" data-path="${esc(it.path)}" data-chapter="${esc(it.chapterId || session.chapterId)}"><span class="pct ${pctClass(it.pct)}">${it.pct}%</span><span class="lab" title="${esc(title)}">${esc(C.lineLabel(it))}</span><span class="cnt">${it.totalUserMoves} moves</span>${due}</li>`;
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
        startNewSession([{ chapterId: el.dataset.chapter, path: el.dataset.path }]);
      });
    });
  }

  function showReport() { showReviewScreen(); }

  /* ---------------- boot / polling ---------------- */
  let lastChapterKey = null;
  let remappedKey = null; // chapter key whose saved session has been remapped onto today's tree
  const metaWrittenFor = new Set(); // studyIds whose metadata was cached this page load
  async function poll() {
    const a = getAnalysis();
    if (!a || !a.study) return;
    analysis = a;
    const info = studyInfo(a);
    const key = `${info.studyId}/${info.chapterId}`;
    if (key !== lastChapterKey) {
      lastChapterKey = key;
      const liveStudy = session && session.scope === 'study' && session.status === 'active';
      // A switch we initiated ourselves (collection visiting chapters,
      // startLine advancing into another chapter) must not be mistaken
      // for the user navigating away — otherwise the poll would null the
      // brand-new session mid-start (cross-chapter retrain sessions).
      const programmatic = !!expectingChapterId && info.chapterId === expectingChapterId;
      if (liveStudy || programmatic) {
        // Programmatic switch (or manual excursion) during a whole-study
        // session: keep the session; remap retry below handles this chapter.
        remappedKey = null;
      } else {
        unpatchGp();
        session = null;
        currentItem = null;
        relabelPlayAgain();
        remappedKey = null;
        await loadSessionForChapter(info);
      }
    }
    // Remap the saved session once the tree has actually loaded (the first
    // poll can race Lichess's chapter-data load with an empty tree).
    if (session && loadedForChapter === key && remappedKey !== key) {
      try {
        const dataPending = analysis.study && analysis.study.data && analysis.study.data.chapter &&
          !loadedChapterData(info.chapterId);
        if (!dataPending && collectLines().length) { backfillLabels(session); remappedKey = key; }
      } catch (e) { /* transient states during load */ }
    }
    // Cache this study's name + chapter order for grouping in the popup
    // and settings catalog (once per study per page load).
    if (info.studyId && !metaWrittenFor.has(info.studyId)) {
      metaWrittenFor.add(info.studyId);
      try {
        const prevs = (a.study.chapters && a.study.chapters.list && typeof a.study.chapters.list.all === 'function')
          ? a.study.chapters.list.all() : [];
        if (prevs.length) {
          const bag = await storage('get', studyMetaKey);
          const meta = (bag && typeof bag === 'object') ? bag : {};
          meta[info.studyId] = {
            name: (a.study.data && a.study.data.name) || null,
            chapters: prevs.map(p => ({ id: p.id, name: p.name })),
          };
          await storage('set', studyMetaKey, meta);
        }
      } catch (e) { /* metadata cache is best-effort */ }
    }
    // Homework request from the toolbar popup (due line / chapter due set /
    // whole-study due set): consume whenever no session is live in this
    // tab (also covers clicking the popup while already on this chapter).
    if (!sessionActive()) {
      try {
        const pend = await storage('get', pendingKey);
        if (pend && pend.studyId === info.studyId && Date.now() - (pend.at || 0) < 10 * 60 * 1000 &&
            (pend.kind === 'dueAll' || pend.chapterId === info.chapterId)) {
          await storage('remove', pendingKey);
          if (pend.kind === 'single') {
            let line = null;
            try { line = collectLines().find(l => l.nodes.map(n => n.san).join(' ') === pend.sansKey) || null; } catch (e) { /* not ready */ }
            if (line) {
              startNewSession([{ chapterId: pend.chapterId, path: line.path }]);
              setStatus('Homework loaded from the toolbar popup.');
            } else {
              setStatus('That due line no longer exists in this chapter.');
            }
          } else {
            const now = Date.now();
            const entries = Object.values(catalog).filter(e => e && e.studyId === pend.studyId &&
              (!pend.chapterId || e.chapterId === pend.chapterId) && typeof e.dueAt === 'number' && e.dueAt <= now);
            if (entries.length) {
              startNewSession(pend.kind === 'dueAll'
                ? { dueEntries: entries, forceScope: 'study' }
                : { dueEntries: entries });
              setStatus('Homework loaded from the toolbar popup.');
            } else {
              setStatus('No lines are due right now.');
            }
          }
        }
        // Stale or other-chapter requests are left in place for the tab
        // that owns that chapter to consume.
      } catch (e) { /* popup handoff is best-effort */ }
    }
    // Manual chapter switch during a whole-study session: follow the user
    // to the first unfinished line of this chapter (programmatic switches
    // are marked via expectingChapterId and handled by startLine).
    if (session && session.scope === 'study' && session.status === 'active' && currentItem &&
        expectingChapterId !== info.chapterId &&
        info.chapterId !== (currentItem.chapterId || session.chapterId)) {
      let idx = session.items.findIndex((it, ix) => ix !== session.currentIndex &&
        (it.chapterId || session.chapterId) === info.chapterId && !it.done);
      if (idx === -1) idx = session.items.findIndex(it => (it.chapterId || session.chapterId) === info.chapterId);
      if (idx >= 0) jumpToLine(idx);
    }
    const liveHere = session && session.status === 'active' && currentItem &&
      (currentItem.chapterId || session.chapterId) === info.chapterId;
    if (liveHere) patchGp();
    else if (session) { /* keep panel state; do not patch */ }
    // Live tree-change detection (chapter edited mid-session).
    if (liveHere) {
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
    scopeSel.value = settings.scope || 'chapter';
    setHidden(tabHiddenStored());
    setInterval(poll, 600);
    poll();
  })();

  window.__LTrainer = {
    getSession: () => session,
    getAnalysis: () => analysis,
    startNewSession, resumeSession, showReport,
    getCatalog: () => catalog, dueEntriesForScope, getStats: () => lineStats,
    getLiveTreeSig: () => liveTreeSig, treeSignatureNow: () => { try { return treeSignature(liveLines()); } catch (e) { return 'ERR ' + e; } },
    // Console diagnostic: __LTrainer.diagnose() — reports gamebook/stamp
    // state and stamped-vs-all live line SANs for the current chapter.
    diagnose: async () => {
      const a = analysis;
      const out = { hasAnalysis: !!a };
      try {
        const info = studyInfo(a);
        out.chapterId = info.chapterId;
        out.settingsScope = settings.scope;
        out.sessionScope = session ? (session.scope || null) : null;
        out.gpPresent = !!gpNowSafe();
        const ch = a.study && a.study.data && a.study.data.chapter;
        out.dataChapter = ch ? { id: ch.id, gamebook: ch.gamebook } : null;
        out.gamebookOverride = a.study && a.study.vm ? a.study.vm.gamebookOverride : '(n/a)';
        out.canSetGamebookOverride = a.study ? typeof a.study.setGamebookOverride : '(no study)';
        let tot = 0, stamped = 0;
        (function walk(n) { tot++; if (n.gamebook != null) stamped++; (n.children || []).forEach(walk); })(a.tree.root);
        out.stamps = stamped + '/' + tot;
        out.rootPly = a.tree && a.tree.root ? a.tree.root.ply : null;
        out.rootFen = a.tree && a.tree.root ? a.tree.root.fen : null;
        out.dataOrientation = a.data ? a.data.orientation : null;
        out.setupOrientation = (a.study && a.study.data && a.study.data.chapter && a.study.data.chapter.setup)
          ? a.study.data.chapter.setup.orientation : null;
        out.currentItemOrientation = (session && session.items[session.currentIndex])
          ? session.items[session.currentIndex].orientation : null;
        out.stampedLines = collectLines().map(l => l.nodes.map(n => n.san).join(' '));
        out.allLines = collectAllLines().map(l => l.nodes.map(n => n.san).join(' '));
        out.sessionItems = session ? session.items.length : null;
        out.sessionStatus = session ? session.status : null;
        out.dueEntries = dueEntriesForScope().map(e => ({
          chapterId: e.chapterId, path: e.path, label: e.label,
          sansKey: e.sansKey || null, sansLen: e.sans ? e.sans.length : null,
          dueAt: e.dueAt ? new Date(e.dueAt).toISOString() : null, lastPct: e.lastPct,
        }));
        const refreshedDue = refreshDueSansKeys(dueEntriesForScope().map(e => ({ ...e })));
        out.dueRefreshed = refreshedDue.map(e => ({ label: e.label, sansKey: e.sansKey || null }));
        try {
          const r = await fetch(`https://lichess.org/api/study/${info.studyId}.pgn`, { credentials: 'same-origin' });
          out.pgnFetchOk = r.ok;
          if (r.ok) {
            const games = C.parseStudyPgn(await r.text());
            out.pgnGames = games.map(g => g.chapterId);
            const g = games.find(x => x.chapterId === info.chapterId);
            if (g) {
              const pgnSans = new Set(C.enumerateLeafLines(g.root, null).map(l => l.nodes.map(n => n.san).join(' ')));
              out.pgnLeafCount = pgnSans.size;
              out.dueInPgn = refreshedDue.map(e => ({
                label: e.label,
                bySansKey: e.sansKey ? pgnSans.has(e.sansKey) : null,
              }));
            }
          }
        } catch (e) { out.pgnError = String(e); }
      } catch (e) { out.error = String(e); }
      return out;
    },
  };
})();
