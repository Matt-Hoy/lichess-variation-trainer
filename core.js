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

  /** Children Lichess shows in the move list (excludes computer lines). */
  function visibleChildrenOf(analysis, node) {
    if (analysis && typeof analysis.visibleChildren === 'function') {
      return analysis.visibleChildren(node).filter(isPermanent);
    }
    return (node.children || []).filter(n => isPermanent(n) && !n.comp);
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
  function enumerateLeafLines(root, analysis) {
    const lines = [];
    (function walk(node, path, nodes, mainlineDepth, stillMainline) {
      const kids = visibleChildrenOf(analysis, node);
      if (!kids.length) {
        if (nodes.length) {
          lines.push({
            path,
            nodes: nodes.slice(),
            // Depth of the branch point: moves before the line first leaves
            // the mainline. A pure mainline leaf never diverges -> 0 (root).
            divergenceDepth: stillMainline ? 0 : mainlineDepth,
          });
        }
        return;
      }
      const rawMainlineChild = (node.children || [])[0];
      for (const child of kids) {
        const isMain = stillMainline && child === rawMainlineChild;
        walk(
          child,
          path + child.id,
          nodes.concat([{ id: child.id, san: child.san || child.id, uci: child.uci || child.id, ply: child.ply }]),
          isMain ? mainlineDepth + 1 : mainlineDepth,
          isMain,
        );
      }
    })(root, '', [], 0, true);
    return lines;
  }

  /** Start path (position the user is placed at) for a line.
   *  mode 'full'   -> '' (move 1)
   *  mode 'branch' -> path of the branch point: the position just before
   *                   the first move where the line leaves the mainline. */
  function startPathFor(line, mode) {
    if (mode !== 'branch') return '';
    const depth = Math.min(line.divergenceDepth, line.nodes.length);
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
   * variation (the first move where the line leaves the mainline, when
   * that move is the opponent's). Lines whose first trained move is the
   * user's from the open board are "Initial Position"; lines diverging
   * with a user move are labelled by the preceding (already visible)
   * move instead of giving the user's move away.
   */
  function labelFor(line, mode, orientation, rootPly) {
    const startDepth = startPathFor(line, mode).length / 2;
    const firstSeg = line.nodes[startDepth];
    if (!firstSeg) return 'Initial Position';
    if (line.divergenceDepth === 0) {
      return moverColor(firstSeg, rootPly) !== orientation ? moveLabel(firstSeg) : 'Initial Position';
    }
    const divNode = line.nodes[line.divergenceDepth];
    if (divNode && moverColor(divNode, rootPly) !== orientation) return moveLabel(divNode);
    const prev = line.nodes[line.divergenceDepth - 1];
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
        startPath: startPathFor(line, mode),
        sans: line.nodes.map(n => n.san),
        divergenceDepth: line.divergenceDepth,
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

  function formatReport(session) {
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
    return lines.join('\n');
  }

  const api = {
    isPermanent, visibleChildrenOf, plyColor, moverColor,
    enumerateLeafLines, startPathFor, userMovePositions,
    fisherYates, createSession, recordResult, moveLabel, labelFor,
    itemCorrect, itemAttempted, itemPct, itemAttemptedPct, finishItem,
    overallStats, lineLabel, formatReport,
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') window.__LTrainerCore = api;
})();
