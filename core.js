/* Lichess Variation Trainer - pure core logic.
 * No DOM / browser APIs here so this file can be unit-tested in Node.
 * Loaded in the page world before page.js; also require()-able in Node. */
(() => {
  'use strict';

  /** A tree node belongs to the saved chapter (vs. a temporary node the user
   *  just played) when Lichess has stamped a `gamebook` object on it. */
  function isPermanent(node) {
    return !!node && node.gamebook !== undefined && node.gamebook !== null;
  }

  /** Children Lichess shows in the move list (excludes computer lines).
   *  With allChildren, skip the permanence (gamebook-stamp) filter: used
   *  as a fallback when matching known SAN sequences onto a live tree
   *  whose stamps have not been applied yet (e.g. owner's chapter not
   *  yet put in play mode), where stamped enumeration sees only the
   *  server-stamped mainline. */
  function visibleChildrenOf(analysis, node, allChildren) {
    if (analysis && typeof analysis.visibleChildren === 'function') {
      return analysis.visibleChildren(node).filter(n => allChildren ? !n.comp : isPermanent(n));
    }
    return (node.children || []).filter(n => allChildren ? !n.comp : (isPermanent(n) && !n.comp));
  }

  function plyColor(ply) {
    return ply % 2 === 0 ? 'white' : 'black';
  }

  /** Colour that made the move leading to `node`. */
  function moverColor(node, rootPly) {
    return plyColor(node.ply - 1);
  }

  /**
   * Enumerate every leaf line of the chapter tree.
   * Each line: { path, nodes:[{id,san,uci,ply}], divergenceDepth }
   * divergenceDepth = number of leading moves that follow the chapter
   * mainline (raw children[0] chain) before the line first leaves it;
   * 0 for a pure mainline leaf. The branch point of a line is the
   * position after `divergenceDepth` moves.
   */
  function enumerateLeafLines(root, analysis, allChildren) {
    const lines = [];
    (function walk(node, path, nodes, mainlineDepth, stillMainline, lastDevDepth) {
      const kids = visibleChildrenOf(analysis, node, allChildren);
      if (!kids.length) {
        if (nodes.length) {
          lines.push({
            path,
            nodes: nodes.slice(),
            // Depth of the first branch point: moves before the line first
            // leaves the chapter mainline. Pure mainline leaf -> 0 (root).
            divergenceDepth: stillMainline ? 0 : mainlineDepth,
            // Depth of the LAST branch point: moves before the last move
            // along the line that departs from its parent's first-child
            // continuation (deepest sub-variation). 0 = never departs.
            lastDivergenceDepth: lastDevDepth,
          });
        }
        return;
      }
      const rawMainlineChild = (node.children || [])[0];
      for (const child of kids) {
        const isMain = stillMainline && child === rawMainlineChild;
        const childLastDev = child === kids[0] ? lastDevDepth : nodes.length;
        walk(
          child,
          path + child.id,
          nodes.concat([{ id: child.id, san: child.san || child.id, uci: child.uci || child.id, ply: child.ply, comp: !!child.comp }]),
          isMain ? mainlineDepth + 1 : mainlineDepth,
          isMain,
          childLastDev,
        );
      }
    })(root, '', [], 0, true, 0);
    return lines;
  }

  /** Start path (position the user is placed at) for a line.
   *  mode 'full'   -> '' (move 1)
   *  mode 'branch' -> path of the branch point: the position just before
   *                   the LAST move where the line departs from its
   *                   parent's first-child continuation (the deepest
   *                   sub-variation). Shared prefixes before that point
   *                   are still trained by the sibling line that takes
   *                   the first-child continuation there. Falls back to
   *                   the first divergence for lines without the field. */
  function startPathFor(line, mode) {
    if (mode !== 'branch') return '';
    const rawDepth = line.lastDivergenceDepth !== undefined ? line.lastDivergenceDepth : line.divergenceDepth;
    const depth = Math.min(rawDepth || 0, line.nodes.length);
    return line.nodes.slice(0, depth).map(n => n.id).join('');
  }

  /** Positions (path before the move) at which the user must move in this line,
   *  given mode + orientation ('white'|'black'). */
  function userMovePositions(line, mode, orientation, rootPly) {
    const start = startPathFor(line, mode);
    const startDepth = start.length / 2;
    const positions = [];
    let prefix = '';
    line.nodes.forEach((node, i) => {
      const before = prefix;
      prefix += node.id;
      if (i >= startDepth && moverColor(node, rootPly) === orientation) {
        positions.push(before);
      }
    });
    return positions;
  }

  function fisherYates(arr, rng) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  /** "4...d5" / "3.d4" style label for a single node. */
  function moveLabel(node) {
    const num = Math.floor((node.ply - 1) / 2) + 1;
    return node.ply % 2 === 0 ? `${num}...${node.san}` : `${num}.${node.san}`;
  }

  /**
   * Non-spoiling label for a line: the opponent move that defines the
   * variation — the last move where the line departs from its parent's
   * first-child continuation (usually also the branch-mode start move).
   * Lines whose first trained move is the user's from the open board are
   * "Initial Position"; lines whose defining move is the user's are
   * labelled by the preceding (already visible) move instead of giving
   * the user's move away.
   */
  function labelFor(line, mode, orientation, rootPly) {
    const startDepth = startPathFor(line, mode).length / 2;
    const firstSeg = line.nodes[startDepth];
    if (!firstSeg) return 'Initial Position';
    const devDepth = line.lastDivergenceDepth !== undefined ? line.lastDivergenceDepth : line.divergenceDepth;
    if (!devDepth) {
      return moverColor(firstSeg, rootPly) !== orientation ? moveLabel(firstSeg) : 'Initial Position';
    }
    const divNode = line.nodes[devDepth];
    if (divNode && moverColor(divNode, rootPly) !== orientation) return moveLabel(divNode);
    const prev = line.nodes[devDepth - 1];
    return prev ? `After ${moveLabel(prev)}` : 'Initial Position';
  }

  /**
   * Build a session object from enumerated lines.
   * lines: output of enumerateLeafLines. rng: () -> [0,1)
   */
  function createSession({ studyId, chapterId, chapterName, mode, orientation, rootPly, lines, rng, onlyPaths }) {
    let pool = lines;
    if (onlyPaths) {
      const keep = new Set(onlyPaths);
      pool = lines.filter(l => keep.has(l.path));
    }
    const order = fisherYates(pool.map(l => l.path), rng || Math.random);
    const byPath = new Map(pool.map(l => [l.path, l]));
    const items = order.map(path => {
      const line = byPath.get(path);
      const userPositions = userMovePositions(line, mode, orientation, rootPly);
      return {
        path,
        chapterId,
        nodes: line.nodes,
        orientation,
        rootPly,
        startPath: startPathFor(line, mode),
        sans: line.nodes.map(n => n.san),
        divergenceDepth: line.divergenceDepth,
        lastDivergenceDepth: line.lastDivergenceDepth || 0,
        label: labelFor(line, mode, orientation, rootPly),
        totalUserMoves: userPositions.length,
        userPositions,            // position paths where user must move
        results: {},              // positionPath -> true (correct) | false (miss)
        done: false,
        pct: null,
      };
    }).filter(it => it.totalUserMoves > 0);
    return {
      version: 1,
      studyId, chapterId, chapterName, mode, orientation,
      startedAt: Date.now(),
      order: items.map(i => i.path),
      items,
      currentIndex: 0,
      status: 'active', // 'active' | 'finished' | 'ended'
    };
  }

  /** Record first-attempt result for a user-move position. Returns true if recorded. */
  function recordResult(item, positionPath, correct) {
    if (item.done) return false;
    if (!item.userPositions.includes(positionPath)) return false;
    if (positionPath in item.results) return false;
    item.results[positionPath] = !!correct;
    return true;
  }

  function itemCorrect(item) {
    return Object.values(item.results).filter(Boolean).length;
  }

  function itemAttempted(item) {
    return Object.keys(item.results).length;
  }

  /** Percentage of the full line (0-100, 1 decimal). For unfinished items
   *  this counts not-yet-attempted moves as not correct. */
  function itemPct(item) {
    if (!item.totalUserMoves) return 0;
    return Math.round((itemCorrect(item) / item.totalUserMoves) * 1000) / 10;
  }

  /** Percentage of attempted moves so far (for in-progress item). */
  function itemAttemptedPct(item) {
    const a = itemAttempted(item);
    if (!a) return null;
    return Math.round((itemCorrect(item) / a) * 1000) / 10;
  }

  function finishItem(item) {
    item.done = true;
    item.pct = itemPct(item);
  }

  /* -------- spaced repetition (SM-2-lite) -------- */
  const DAY_MS = 86400000;

  function gradeForPct(pct) {
    if (pct >= 90) return 'easy';
    if (pct >= 70) return 'good';
    if (pct >= 50) return 'hard';
    return 'again';
  }

  function newCard(now) {
    return {
      ease: 2.5, intervalDays: 0, reps: 0, lapses: 0,
      dueAt: now, lastPct: null, bestPct: null, reviews: 0,
    };
  }

  const MAX_INTERVAL_DAYS = 90;

  /**
   * Update a scheduling card after completing a line with score pct (0-100).
   * Returns a new card object (input not mutated). Cards are never
   * deleted: well-known lines are maintained at long intervals (capped
   * at MAX_INTERVAL_DAYS, ±15% fuzz) instead of graduating out.
   *  first-ever perfect: gentle 7d start
   *  again (<50): lapse — reps reset, ease down (permanent leech
   *    penalty), due immediately (pool)
   *  hard  (50-69): slow growth, ease down a little
   *  good  (70-89): intervals 1d, 3d, then *ease
   *  easy  (>=90): faster growth from 2d, ease up — but after a lapse,
   *    easy is capped to good until two consecutive successes since the
   *    lapse (a lucky pass after repeated failures is not mastery)
   */
  /** Local-midnight floor: due dates are whole days, not timestamps —
   *  a line due on a given day is due from the moment that day starts. */
  function startOfDayMs(ts) {
    const d = new Date(ts);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }

  /** Add whole calendar days (DST-safe: stays at local midnight, unlike
   *  fixed 24h*days millisecond addition which drifts an hour). */
  function addDaysMs(ts, days) {
    const d = new Date(ts);
    d.setDate(d.getDate() + days);
    return d.getTime();
  }

  function scheduleReview(card, pct, now) {
    const c = { ...(card || newCard(now)) };
    const baseDay = startOfDayMs(now);
    const firstReview = !(c.reviews > 0);
    const prevDueAt = firstReview ? null : c.dueAt;
    const prevReps = c.reps || 0;
    const prevLapses = c.lapses || 0;
    let grade = gradeForPct(pct);
    c.lastPct = Math.round(pct * 10) / 10;
    c.bestPct = c.bestPct === null || c.bestPct === undefined ? c.lastPct : Math.max(c.bestPct, c.lastPct);
    c.reviews = (c.reviews || 0) + 1;
    if (pct >= 100 && firstReview) {
      c.reps = 1;
      c.intervalDays = 7;
    } else if (grade === 'again') {
      c.lapses = prevLapses + 1;
      c.reps = 0;
      c.ease = Math.max(1.3, c.ease - 0.2);
      c.intervalDays = 0;
      c.dueAt = baseDay; // straight back into today's review pool
    } else {
      if (grade === 'easy' && prevLapses > 0 && prevReps < 2) grade = 'good'; // relearning cap
      if (grade === 'hard') {
        c.ease = Math.max(1.3, c.ease - 0.15);
        c.reps = prevReps + 1;
        c.intervalDays = c.reps <= 1 ? 1 : Math.max(1, Math.round(c.intervalDays * 1.2));
      } else if (grade === 'good') {
        c.reps = prevReps + 1;
        c.intervalDays = c.reps === 1 ? 1 : c.reps === 2 ? 3 : Math.max(c.intervalDays + 1, Math.round(c.intervalDays * c.ease));
      } else { // easy
        c.reps = prevReps + 1;
        c.intervalDays = c.reps === 1 ? 2 : Math.max(c.intervalDays + 1, Math.round(c.intervalDays * c.ease * 1.3));
        c.ease = Math.min(2.8, c.ease + 0.1);
      }
    }
    if ((c.intervalDays || 0) > 0) {
      const fuzzed = Math.round(c.intervalDays * (0.85 + Math.random() * 0.3));
      c.intervalDays = Math.max(1, Math.min(MAX_INTERVAL_DAYS, fuzzed));
      c.dueAt = addDaysMs(baseDay, c.intervalDays);
    }
    // Nearest date wins for early extra practice (e.g. retraining from
    // the report before the scheduled date): it must not push the next
    // review later than already scheduled. Only when the previous due
    // date is still in the future — an on-time/overdue pass always
    // schedules afresh into the future (never leaves it due today).
    if (grade !== 'again' && typeof prevDueAt === 'number' && prevDueAt > baseDay) {
      c.dueAt = Math.max(Math.min(prevDueAt, c.dueAt), addDaysMs(baseDay, 1));
    }
    c.ease = Math.round(c.ease * 100) / 100;
    return c;
  }

  function isDue(card, now) {
    return !!card && typeof card.dueAt === 'number' && card.dueAt <= now;
  }

  /* -------- lifetime per-line statistics (independent of scheduling) -------- */
  function newLineStats() {
    return {
      completions: 0, totalMoves: 0, correctMoves: 0, misses: 0,
      perfects: 0, lapses: 0, lastPct: null, bestPct: null, lastAt: 0,
    };
  }

  /** Fold one completed line (pct, denominator, correct count) into its
   *  lifetime stats entry. Returns a new entry (input not mutated). */
  function recordLineStats(entry, pct, totalMoves, correctMoves, now) {
    const s = { ...(entry || newLineStats()) };
    s.completions++;
    s.totalMoves += totalMoves;
    s.correctMoves += correctMoves;
    s.misses += Math.max(0, totalMoves - correctMoves);
    if (pct >= 100) s.perfects++;
    if (pct < 50) s.lapses++;
    s.lastPct = Math.round(pct * 10) / 10;
    s.bestPct = s.bestPct === null || s.bestPct === undefined ? s.lastPct : Math.max(s.bestPct, s.lastPct);
    s.lastAt = now;
    return s;
  }

  /** Lifetime accuracy % (correct / total user moves), or null if none. */
  function accuracyOf(s) {
    if (!s || !s.totalMoves) return null;
    return Math.round((s.correctMoves / s.totalMoves) * 1000) / 10;
  }

  function overallStats(session) {
    const started = session.items.filter(it => it.done || itemAttempted(it) > 0);
    const doneItems = session.items.filter(it => it.done);
    let correct = 0, total = 0;
    for (const it of started) {
      correct += itemCorrect(it);
      total += it.totalUserMoves;
    }
    const weighted = total ? Math.round((correct / total) * 1000) / 10 : 0;
    let mean = 0;
    if (doneItems.length) {
      mean = doneItems.reduce((s, it) => s + (it.pct || 0), 0) / doneItems.length;
      mean = Math.round(mean * 10) / 10;
    }
    return {
      weighted,
      mean,
      correctMoves: correct,
      totalMovesStartedLines: total,
      completedLines: doneItems.length,
      totalLines: session.items.length,
      linesStarted: started.length,
    };
  }

  /**
   * Display label for a line. Must never reveal moves the user is meant
   * to find, so it is just the defining opponent move (or "Initial
   * Position" / "After <last visible move>"). Full SAN is only used in
   * the post-session report.
   */
  function lineLabel(item) {
    if (item.label) return item.label;
    // Fallback for sessions saved by older versions (no label stored):
    // reconstruct conservatively from stored SANs + divergence depth.
    const sans = item.sans || [];
    if (!item.divergenceDepth) return 'Initial Position';
    // sans[divergenceDepth] is the diverging move; only show it when it
    // cannot be the user's based on ply parity is unavailable here, so
    // fall back to the preceding move reference.
    const prev = sans[item.divergenceDepth - 1];
    return prev ? `After ${prev}` : 'Initial Position';
  }

  function formatReport(session, scheduleNotes) {
    const stats = overallStats(session);
    const lines = [];
    lines.push(`Lichess Variation Trainer report`);
    lines.push(`Chapter: ${session.chapterName || session.chapterId}`);
    lines.push(`Mode: ${session.mode === 'branch' ? 'from branch point' : 'from move 1'} · Started ${new Date(session.startedAt).toLocaleString()}`);
    lines.push(`Overall: ${stats.weighted}% weighted (${stats.correctMoves}/${stats.totalMovesStartedLines} moves) · ${stats.mean}% mean per line`);
    lines.push(`Lines completed: ${stats.completedLines}/${stats.totalLines} · Status: ${session.status}`);
    lines.push('');
    const done = session.items.filter(i => i.done).sort((a, b) => (a.pct - b.pct) || (b.totalUserMoves - a.totalUserMoves));
    const partial = session.items.filter(i => !i.done && itemAttempted(i) > 0);
    const untouched = session.items.filter(i => !i.done && itemAttempted(i) === 0);
    if (done.length) {
      lines.push('## Lines by score (worst first) — review these');
      for (const it of done) {
        lines.push(`- ${it.pct}% (${itemCorrect(it)}/${it.totalUserMoves}) — ${it.sans.join(' ')}`);
      }
      lines.push('');
    }
    if (partial.length) {
      lines.push('## In progress when session ended');
      for (const it of partial) {
        lines.push(`- ${itemCorrect(it)}/${itemAttempted(it)} attempted (${itemPct(it)}% of full line) — ${it.sans.join(' ')}`);
      }
      lines.push('');
    }
    if (untouched.length) {
      lines.push(`## Not attempted (${untouched.length})`);
      for (const it of untouched) lines.push(`- ${it.sans.join(' ')}`);
      lines.push('');
    }
    if (scheduleNotes && scheduleNotes.length) {
      lines.push('## Spaced repetition — next review');
      for (const note of scheduleNotes) lines.push(`- ${note}`);
      lines.push('');
    }
    return lines.join('\n');
  }

  /* -------- export/import merging -------- */
  function entrySansKey(e) {
    if (!e) return null;
    return e.sansKey || (e.sans ? e.sans.join(' ') : null);
  }

  function entriesMatch(a, b) {
    if (!a || !b || a.studyId !== b.studyId || a.chapterId !== b.chapterId) return false;
    const ka = entrySansKey(a), kb = entrySansKey(b);
    // Prefix either way: the same line recorded before/after the chapter
    // was extended or shortened at its end.
    if (ka && kb) return ka === kb || ka.startsWith(kb + ' ') || kb.startsWith(ka + ' ');
    if (a.path && b.path && a.path === b.path) return true;
    return !!(a.label && a.label === b.label && a.path && b.path &&
      a.path.length === b.path.length && a.path.slice(0, -4) === b.path.slice(0, -4));
  }

  function mergeEntryMaps(existing, imported, winner) {
    const out = { ...(existing || {}) };
    for (const [k, e] of Object.entries(imported || {})) {
      if (!e || typeof e !== 'object') continue;
      let targetKey = out[k] ? k : null;
      if (!targetKey) {
        const found = Object.keys(out).find(ok => entriesMatch(out[ok], e));
        if (found) targetKey = found;
      }
      out[targetKey || k] = targetKey ? winner(out[targetKey], e) : e;
    }
    return out;
  }

  function mergeCatalogs(existing, imported) {
    return mergeEntryMaps(existing, imported, (x, y) => {
      const rx = x.reviews || 0, ry = y.reviews || 0;
      if (ry !== rx) return ry > rx ? y : x;
      return (y.dueAt || 0) > (x.dueAt || 0) ? y : x;
    });
  }

  function mergeStats(existing, imported) {
    return mergeEntryMaps(existing, imported, (x, y) => {
      const cx = x.completions || 0, cy = y.completions || 0;
      if (cy !== cx) return cy > cx ? y : x;
      return (y.lastAt || 0) > (x.lastAt || 0) ? y : x;
    });
  }

  function mergeSessions(existing, imported) {
    const out = { ...(existing || {}) };
    const doneCount = s => (s && Array.isArray(s.items) ? s.items.filter(i => i.done).length : 0);
    for (const [k, s] of Object.entries(imported || {})) {
      if (!s || typeof s !== 'object') continue;
      const ex = out[k];
      if (!ex) { out[k] = s; continue; }
      const dIn = doneCount(s), dEx = doneCount(ex);
      if (dIn > dEx || (dIn === dEx && (s.startedAt || 0) > (ex.startedAt || 0))) out[k] = s;
    }
    return out;
  }

  /** Ply of a FEN's root position (white to move at move 1 -> 0). */
  function rootPlyFromFen(fen) {
    if (!fen) return 0;
    const parts = String(fen).trim().split(/\s+/);
    const full = parseInt(parts[5] || '1', 10);
    const m = Number.isFinite(full) && full > 0 ? full : 1;
    return (m - 1) * 2 + (parts[1] === 'b' ? 1 : 0);
  }

  /**
   * Parse a Lichess whole-study PGN export into per-chapter synthetic
   * trees compatible with enumerateLeafLines (every node stamped
   * `gamebook: {}` so isPermanent passes; ids are synthetic and are
   * remapped onto the live tree by SAN sequence when the chapter is
   * visited). Lichess tags each game with ChapterURL (embeds the chapter
   * id), ChapterName, ChapterMode, Orientation and, for FEN chapters,
   * SetUp/FEN. Returns [{headers, chapterId, chapterName, mode,
   * orientation, fen, rootPly, root}].
   */
  function parseStudyPgn(text) {
    const gamesRaw = [];
    let headers = null, moveLines = [], started = false;
    const flush = () => {
      if (headers) gamesRaw.push({ headers, movetext: moveLines.join('\n') });
      headers = null; moveLines = []; started = false;
    };
    for (const line of String(text || '').split(/\r?\n/)) {
      const hm = line.match(/^\[([A-Za-z0-9_]+)\s+"(.*)"\]\s*$/);
      if (hm && started) flush();
      if (hm) { if (!headers) headers = {}; headers[hm[1]] = hm[2]; }
      else if (headers) { started = true; moveLines.push(line); }
    }
    flush();

    const IDCH = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    return gamesRaw.map(({ headers: h, movetext }) => {
      const fen = h.FEN || '';
      const fenParts = fen ? fen.trim().split(/\s+/) : [];
      let turn = fenParts[1] === 'b' ? 'black' : fenParts[1] === 'w' ? 'white' : null;
      let rootPly = rootPlyFromFen(fen);
      // Tokenize movetext: parens are structural; comments/NAGs/move
      // numbers/results carry no moves.
      const tokens = [];
      let firstNumPly = null;
      let i = 0;
      while (i < movetext.length) {
        const c = movetext[i];
        if (c === '{') { const j = movetext.indexOf('}', i); i = j === -1 ? movetext.length : j + 1; continue; }
        if (c === ';') { const j = movetext.indexOf('\n', i); i = j === -1 ? movetext.length : j + 1; continue; }
        if (/\s/.test(c)) { i++; continue; }
        if (c === '(' || c === ')') { tokens.push(c); i++; continue; }
        let j = i;
        while (j < movetext.length && !/[\s(){};]/.test(movetext[j])) j++;
        let tok = movetext.slice(i, j);
        i = j;
        if (tok.startsWith('$')) continue;                       // NAG
        if (/^(1-0|0-1|1\/2-1\/2|\*)$/.test(tok)) continue;      // result
        if (firstNumPly === null) {
          const nm = tok.match(/^(\d+)(\.\.\.|\.)/);
          if (nm) firstNumPly = (parseInt(nm[1], 10) - 1) * 2 + (nm[2].length > 1 ? 1 : 0);
        }
        tok = tok.replace(/^\d+\.+/, '');                        // "3." / "3..." prefix
        if (!tok || tok === '...') continue;
        tokens.push(tok);
      }
      // No FEN header: derive the root ply from the first move number
      // ("23..." = black to move at move 23) so mover parity is right.
      if (!fen && firstNumPly !== null) rootPly = firstNumPly;
      if (!turn && firstNumPly !== null) turn = firstNumPly % 2 === 1 ? 'black' : 'white';
      const root = { id: '', san: '', ply: rootPly, uci: '', children: [], gamebook: {} };
      let counter = 0;
      const nextId = () => IDCH[counter % 62] + IDCH[Math.floor(counter++ / 62) % 62];
      const parentOf = new Map();
      let p = 0;
      // Recursive descent: a sequence's moves chain from `startNode`.
      // Lichess writes a variation AFTER the move it replaces, so a
      // parenthesized sequence is an alternative to the last move of the
      // enclosing sequence: it starts from that move's parent, as a
      // sibling subtree. (Attaching it after the last move instead would
      // splice the replaced move into every variation line.)
      // The first move inside a variation appends (it's an alternative);
      // mainline-continuation moves insert at children[0] so the parsed
      // tree keeps Lichess's mainline-first child order.
      const parseSeq = (startNode, isVariation) => {
        let cur = startNode;
        let first = true;
        let lastMove = null;
        while (p < tokens.length) {
          const tok = tokens[p];
          if (tok === ')') { p++; return; }
          if (tok === '(') {
            p++;
            const base = lastMove ? parentOf.get(lastMove) : cur;
            parseSeq(base, true);
            continue;
          }
          const node = { id: nextId(), san: tok, ply: cur.ply + 1, uci: '', children: [], gamebook: {} };
          if (first && isVariation) cur.children.push(node);
          else cur.children.unshift(node);
          parentOf.set(node, cur);
          lastMove = node;
          cur = node;
          first = false;
          p++;
        }
      };
      parseSeq(root, false);
      const urlMatch = (h.ChapterURL || '').match(/\/study\/[^/]+\/([^/\s]+)/);
      return {
        headers: h,
        chapterId: urlMatch ? urlMatch[1] : null,
        chapterName: h.ChapterName || null,
        mode: h.ChapterMode || null,
        orientation: h.Orientation || null,
        fen, rootPly, turn, root,
      };
    });
  }

  const api = {
    isPermanent, visibleChildrenOf, plyColor, moverColor,
    enumerateLeafLines, startPathFor, userMovePositions,
    fisherYates, createSession, recordResult, moveLabel, labelFor,
    itemCorrect, itemAttempted, itemPct, itemAttemptedPct, finishItem,
    DAY_MS, gradeForPct, newCard, scheduleReview, isDue, MAX_INTERVAL_DAYS, startOfDayMs, addDaysMs,
    newLineStats, recordLineStats, accuracyOf,
    entrySansKey, entriesMatch, mergeCatalogs, mergeStats, mergeSessions,
    overallStats, lineLabel, formatReport,
    rootPlyFromFen, parseStudyPgn,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') window.__LTrainerCore = api;
})();
