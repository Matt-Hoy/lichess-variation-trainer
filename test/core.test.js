'use strict';
const assert = require('node:assert');
const C = require('../core.js');

// Build a mock tree: 1.e4 e5 2.Nf3 Nc6 3.d4 { exd4 4.Nxd4 Nxd4 5.Qxd4 c5 6.Qe3
//   | d5 4.Nxe5 { dxe4 5.e5 | Qxd5 5.Qxd5 } }   // last line has a nested sub-variation
// Node ids are 2-char origin squares (like Lichess); ply counts moves.
function n(id, san, uci, ply, children = []) {
  return { id, san, uci, ply, children, gamebook: {} };
}
const leafMain = n('Qd', 'Qe3', 'd4e3', 11);
// Nested sub-variation under 3...d5: 4.Nxe5 { dxe4 5.e5 | Qxd5 5.Qxd5 }
const qxd5w = n('Qd', 'Qxd5', 'd1d5', 9);
const qxd5b = n('Qd', 'Qxd5', 'd8d5', 8, [qxd5w]);
const e5w = n('e4', 'e5', 'e4e5', 9);
const dxe4 = n('d5', 'dxe4', 'd5e4', 8, [e5w]);
const nxe5 = n('N4', 'Nxe5', 'd4e5', 7, [dxe4, qxd5b]);
const c5 = n('c7', 'c5', 'c7c5', 10, [leafMain]);
const qxd4 = n('Qd', 'Qxd4', 'd1d4', 9, [c5]);
const nxd4b = n('Nc', 'Nxd4', 'c6d4', 8, [qxd4]);
const nxd4w = n('Nf', 'Nxd4', 'f3d4', 7, [nxd4b]);
const d5 = n('d7', 'd5', 'd7d5', 6, [nxe5]);
const exd4 = n('e5', 'exd4', 'e5d4', 6, [nxd4w]);
const d4 = n('d2', 'd4', 'd2d4', 5, [exd4, d5]);
const nc6 = n('Nb', 'Nc6', 'b8c6', 4, [d4]);
const nf3 = n('Ng', 'Nf3', 'g1f3', 3, [nc6]);
const e5 = n('e7', 'e5', 'e7e5', 2, [nf3]);
const e4 = n('e2', 'e4', 'e2e4', 1, [e5]);
const root = { id: '', ply: 0, children: [e4], gamebook: {} };
// a temp (user-played) node that must be ignored:
nxd4w.children.push({ id: 'zz', san: 'zz', uci: 'a1a2', ply: 8, children: [] });

const fakeAnalysis = { visibleChildren: node => (node.children || []).filter(k => !k.comp) };

const lines = C.enumerateLeafLines(root, fakeAnalysis);
assert.strictEqual(lines.length, 3, 'three leaf lines');
const main = lines.find(l => l.nodes.at(-1).san === 'Qe3');
const dxLeaf = lines.find(l => l.nodes.at(-1).san === 'e5');
const varl = lines.find(l => l.nodes.at(-1).san === 'Qxd5' && l.nodes.length === 9);
assert.ok(main && varl && dxLeaf);
assert.strictEqual(main.divergenceDepth, 0, 'mainline leaf diverges never');
assert.strictEqual(main.lastDivergenceDepth, 0);
assert.strictEqual(varl.divergenceDepth, 5, 'variation diverges after 3.d4 (5 ply)');
assert.strictEqual(varl.lastDivergenceDepth, 7, 'nested leaf last diverges at 5...Qxd5 (depth 7)');
assert.strictEqual(dxLeaf.lastDivergenceDepth, 5, 'first-child sub-line last diverges at 3...d5');

assert.strictEqual(C.startPathFor(varl, 'full'), '');
assert.strictEqual(C.startPathFor(varl, 'branch'), varl.nodes.slice(0, 7).map(x => x.id).join(''), 'branch mode starts at LAST branch point');
assert.strictEqual(C.startPathFor(dxLeaf, 'branch'), dxLeaf.nodes.slice(0, 5).map(x => x.id).join(''));
assert.strictEqual(C.startPathFor(main, 'branch'), '');

const rng = () => 0; // deterministic shuffle (always j=0)
const sFull = C.createSession({
  studyId: 'S', chapterId: 'C', chapterName: 'Test', mode: 'full',
  orientation: 'white', rootPly: 0, lines, rng,
});
assert.strictEqual(sFull.items.length, 3);
const varItem = sFull.items.find(i => i.path === varl.path);
const mainItem = sFull.items.find(i => i.path === main.path);
const dxItem = sFull.items.find(i => i.path === dxLeaf.path);
assert.strictEqual(varItem.label, '4...Qxd5', 'nested variation labelled by last defining opponent move');
assert.strictEqual(dxItem.label, '3...d5', 'sibling sub-line keeps first-divergence label');
assert.strictEqual(mainItem.label, 'Initial Position', 'mainline labelled Initial Position');
assert.strictEqual(C.lineLabel(varItem), '4...Qxd5');
assert.strictEqual(varItem.totalUserMoves, 5, 'white moves: e4 Nf3 d4 Nxe5 Qxd5');
assert.strictEqual(mainItem.totalUserMoves, 6, 'white moves: e4 Nf3 d4 Nxd4 Qxd4 Qe3');

const sBranch = C.createSession({
  studyId: 'S', chapterId: 'C', chapterName: 'Test', mode: 'branch',
  orientation: 'white', rootPly: 0, lines, rng,
});
const varBranch = sBranch.items.find(i => i.path === varl.path);
assert.strictEqual(varBranch.totalUserMoves, 1, 'branch mode nested line: only Qxd5 to find');
assert.strictEqual(varBranch.startPath.length, 14, 'starts at last branch point (after 7 ply)');
const dxBranch = sBranch.items.find(i => i.path === dxLeaf.path);
assert.strictEqual(dxBranch.totalUserMoves, 2, 'branch mode sibling line: Nxe5 and e5');
assert.strictEqual(dxBranch.startPath.length, 10, 'sibling starts at first branch point (after 5 ply)');

// Scoring: first attempt only; view-solution-then-correct recorded as miss by caller.
assert.strictEqual(C.recordResult(varItem, varItem.userPositions[0], true), true);
assert.strictEqual(C.recordResult(varItem, varItem.userPositions[0], false), false, 'second attempt ignored');
assert.strictEqual(C.recordResult(varItem, 'bogus', true), false, 'unknown position ignored');
assert.strictEqual(C.recordResult(varItem, varItem.userPositions[1], false), true);
C.recordResult(varItem, varItem.userPositions[2], true);
C.recordResult(varItem, varItem.userPositions[3], true);
C.recordResult(varItem, varItem.userPositions[4], true);
C.finishItem(varItem);
assert.strictEqual(varItem.pct, 80);
C.finishItem(mainItem); // 0%
const stats = C.overallStats(sFull);
assert.strictEqual(stats.weighted, 36.4); // 4 correct / 11 moves in started lines
assert.strictEqual(stats.mean, 40); // (80+0)/2 over completed lines
assert.strictEqual(stats.completedLines, 2);

const report = C.formatReport(sFull);
assert.match(report, /36\.4% weighted/);
assert.ok(report.indexOf('0% (0/6)') < report.indexOf('80% (4/5)'), 'worst first');

/* ---- spaced repetition scheduling ---- */
assert.strictEqual(C.gradeForPct(95), 'easy');
assert.strictEqual(C.gradeForPct(90), 'easy');
assert.strictEqual(C.gradeForPct(89), 'good');
assert.strictEqual(C.gradeForPct(70), 'good');
assert.strictEqual(C.gradeForPct(69), 'hard');
assert.strictEqual(C.gradeForPct(50), 'hard');
assert.strictEqual(C.gradeForPct(49), 'again');

const t0 = 1700000000000;
let card = C.newCard(t0);
card = C.scheduleReview(card, 95, t0); // easy, first rep
assert.strictEqual(card.reps, 1);
assert.strictEqual(card.intervalDays, 2);
assert.strictEqual(card.ease, 2.6);
assert.strictEqual(card.dueAt, C.startOfDayMs(t0) + 2 * C.DAY_MS, 'due dates are day-granular (local midnight)');
assert.strictEqual(C.startOfDayMs(card.dueAt), card.dueAt, 'dueAt is exactly midnight');
const dstNext = new Date(C.addDaysMs(new Date(2024, 2, 9).getTime(), 1)); // US DST spring-forward
assert.strictEqual(dstNext.getDate(), 10);
assert.strictEqual(dstNext.getHours(), 0, 'addDaysMs stays at local midnight across DST');
assert.strictEqual(card.bestPct, 95);
assert.ok(!C.isDue(card, t0));

card = C.scheduleReview(card, 80, t0 + 2 * C.DAY_MS); // good, second rep -> 3d
assert.strictEqual(card.intervalDays, 3);
assert.strictEqual(card.lastPct, 80);
assert.strictEqual(card.bestPct, 95);

card = C.scheduleReview(card, 75, t0 + 5 * C.DAY_MS); // good, third rep -> round(3*2.6)=8, ±15% fuzz
assert.ok(card.intervalDays >= 7 && card.intervalDays <= 9, 'third-rep interval ~8d fuzzed, got ' + card.intervalDays);

card = C.scheduleReview(card, 40, t0 + 13 * C.DAY_MS); // again -> lapse, due now
assert.strictEqual(card.lapses, 1);
assert.strictEqual(card.reps, 0);
assert.strictEqual(card.intervalDays, 0);
assert.strictEqual(card.ease, 2.4);
assert.ok(C.isDue(card, t0 + 13 * C.DAY_MS));

card = C.scheduleReview(card, 60, t0 + 13 * C.DAY_MS); // hard after lapse -> 1d, ease 2.25
assert.strictEqual(card.intervalDays, 1);
assert.strictEqual(card.ease, 2.25);

// First-ever perfect: gentle ~7d start, ease untouched, still tracked.
const pc = C.scheduleReview(C.newCard(t0), 100, t0);
assert.strictEqual(pc.reps, 1);
assert.strictEqual(pc.ease, 2.5);
assert.ok(pc.intervalDays >= 6 && pc.intervalDays <= 8, 'first perfect interval ~7d, got ' + pc.intervalDays);
assert.strictEqual(pc.dueAt, C.startOfDayMs(t0) + pc.intervalDays * C.DAY_MS);

// Relearning cap: after lapses, easy is capped to good until two
// consecutive successes since the lapse (reps reset on lapse).
let rc = { ease: 1.5, intervalDays: 0, reps: 0, lapses: 2, dueAt: t0, lastPct: 40, bestPct: 80, reviews: 9 };
rc = C.scheduleReview(rc, 95, t0); // capped good -> 1d, ease unchanged
assert.strictEqual(rc.intervalDays, 1);
assert.strictEqual(rc.ease, 1.5);
assert.strictEqual(rc.reps, 1);
rc = C.scheduleReview(rc, 95, t0 + C.DAY_MS); // second success -> 3d, still capped
assert.strictEqual(rc.intervalDays, 3);
assert.strictEqual(rc.reps, 2);
rc = C.scheduleReview(rc, 95, t0 + 4 * C.DAY_MS); // proven: easy allowed again
assert.ok(rc.intervalDays >= 5 && rc.intervalDays <= 7, 'post-relearning easy interval ~6d, got ' + rc.intervalDays);
assert.strictEqual(rc.ease, 1.6);

// Interval ceiling: never exceeds MAX_INTERVAL_DAYS, even on easy growth.
const big = C.scheduleReview(
  { ease: 2.8, intervalDays: 80, reps: 6, lapses: 0, dueAt: t0, lastPct: 95, bestPct: 100, reviews: 20 },
  100, t0 + 200 * C.DAY_MS);
assert.strictEqual(big.intervalDays, C.MAX_INTERVAL_DAYS);

// Nearest date wins: early extra practice (retrain before the scheduled
// date) must not push the next review later than already scheduled.
const sod = C.startOfDayMs(t0);
let ec = { ease: 2.5, intervalDays: 30, reps: 4, lapses: 0, dueAt: sod + 30 * C.DAY_MS, lastPct: 95, bestPct: 100, reviews: 5 };
ec = C.scheduleReview(ec, 100, t0); // computed interval would be ~90d, but due date stays at +30d
assert.strictEqual(ec.dueAt, sod + 30 * C.DAY_MS, 'early practice keeps the sooner scheduled date');
// ...and a due-today pass always schedules into the future (never stuck due today).
let dc = { ease: 2.5, intervalDays: 7, reps: 3, lapses: 0, dueAt: sod, lastPct: 80, bestPct: 100, reviews: 4 };
dc = C.scheduleReview(dc, 100, t0);
assert.ok(dc.dueAt > sod, 'due-today pass schedules a future date, got ' + new Date(dc.dueAt).toISOString());
assert.ok(dc.intervalDays >= 20, 'due-today easy interval grows from previous, got ' + dc.intervalDays);

/* ---- lifetime line statistics ---- */
let ls = C.recordLineStats(null, 66.7, 6, 4, t0);
assert.strictEqual(ls.completions, 1);
assert.strictEqual(ls.correctMoves, 4);
assert.strictEqual(ls.misses, 2);
assert.strictEqual(ls.perfects, 0);
assert.strictEqual(ls.lapses, 0);
assert.strictEqual(C.accuracyOf(ls), 66.7);
ls = C.recordLineStats(ls, 100, 6, 6, t0 + C.DAY_MS);
assert.strictEqual(ls.perfects, 1);
assert.strictEqual(C.accuracyOf(ls), 83.3); // 10/12 lifetime
assert.strictEqual(ls.bestPct, 100);
ls = C.recordLineStats(ls, 0, 2, 0, t0 + 2 * C.DAY_MS);
assert.strictEqual(ls.lapses, 1);
assert.strictEqual(ls.misses, 4);
assert.strictEqual(C.accuracyOf(null), null);

// input card is not mutated
const before = C.newCard(t0);
C.scheduleReview(before, 100, t0);
assert.strictEqual(before.reps, 0);

/* ---- export/import merging ---- */
const catA = {
  'S/C/p1': { studyId: 'S', chapterId: 'C', path: 'p1', label: '4...Bc5', sans: ['e4', 'Bc5'], sansKey: 'e4 Bc5', reviews: 2, dueAt: 100 },
  'S/C/p2': { studyId: 'S', chapterId: 'C', path: 'p2', label: '3...d5', reviews: 1, dueAt: 50 },
};
const catB = {
  // same line as p1 but drifted key/path; sansKey matches -> must merge, not duplicate
  'S/C/p1drift': { studyId: 'S', chapterId: 'C', path: 'p1drift', label: '4...Bc5', sans: ['e4', 'Bc5'], sansKey: 'e4 Bc5', reviews: 5, dueAt: 999 },
  'S/C/p2': { studyId: 'S', chapterId: 'C', path: 'p2', label: '3...d5', reviews: 1, dueAt: 50 },
  'S/C/p3': { studyId: 'S', chapterId: 'C', path: 'p3', label: '5...Qf6', reviews: 1, dueAt: 10 },
};
const mergedCat = C.mergeCatalogs(catA, catB);
assert.strictEqual(Object.keys(mergedCat).length, 3, 'drifted duplicate merged, not duplicated');
assert.strictEqual(mergedCat['S/C/p1'].reviews, 5, 'higher-reviews entry wins');
assert.strictEqual(mergedCat['S/C/p2'].reviews, 1);
assert.ok(mergedCat['S/C/p3'], 'new imported entry added');
const mergedCat2 = C.mergeCatalogs(mergedCat, catB); // idempotent re-import
assert.strictEqual(mergedCat2['S/C/p1'].reviews, 5);
// Prefix-related SAN keys match (line extended/shortened since recording).
assert.ok(C.entriesMatch(
  { studyId: 'S', chapterId: 'C', sansKey: 'e4 e5 Nf3' },
  { studyId: 'S', chapterId: 'C', sansKey: 'e4 e5 Nf3 Nc6 d4' }), 'extended line entries match by prefix');
assert.ok(!C.entriesMatch(
  { studyId: 'S', chapterId: 'C', sansKey: 'e4 e5 Nf3 Nc6' },
  { studyId: 'S', chapterId: 'C', sansKey: 'e4 e5 Nf3 d5' }), 'diverging lines do not match');

const stA = { 'S/C/p1': { studyId: 'S', chapterId: 'C', path: 'p1', sansKey: 'e4 Bc5', completions: 2, correctMoves: 9, totalMoves: 12, lastPct: 75, lastAt: 5 } };
const stB = { 'S/C/p1x': { studyId: 'S', chapterId: 'C', path: 'p1x', sansKey: 'e4 Bc5', completions: 4, correctMoves: 23, totalMoves: 24, lastPct: 100, lastAt: 9 } };
const mergedSt = C.mergeStats(stA, stB);
assert.strictEqual(Object.keys(mergedSt).length, 1, 'stats drifted entry merged by sans');
assert.strictEqual(mergedSt['S/C/p1'].completions, 4);

const sessA = { 'ltrainer.session.S/C1': { startedAt: 10, items: [{ done: true }, { done: false }] } };
const sessB = { 'ltrainer.session.S/C1': { startedAt: 5, items: [{ done: true }, { done: true }, { done: false }] } };
const mergedSess = C.mergeSessions(sessA, sessB);
assert.strictEqual(mergedSess['ltrainer.session.S/C1'].items.filter(i => i.done).length, 2, 'session with more completed lines wins');

/* ---- study PGN parsing (whole-study fast collection) ---- */
const pgnText = [
  '[Event "My Repertoire With White: 1. Scotch Game"]',
  '[ChapterName "1. Scotch Game"]',
  '[ChapterURL "https://lichess.org/study/9UL2R3ZA/nZA20p4j"]',
  '[Orientation "white"]',
  '[ChapterMode "gamebook"]',
  '',
  '1. e4 e5 2. Nf3 Nc6 3. d4 exd4 (3... d5 4. Nxe5 dxe4 {a comment (with parens)} 5. e5) 4. Nxd4 Nxd4 5. Qxd4 *',
  '',
  '[Event "Tactics: mate"]',
  '[ChapterName "mate in 2"]',
  '[ChapterURL "https://lichess.org/study/9UL2R3ZA/aaaaBBBB"]',
  '[Orientation "black"]',
  '[ChapterMode "gamebook"]',
  '[SetUp "1"]',
  '[FEN "r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 3 3"]',
  '',
  '3... Nf6 (3... d6) 4. Bb5 *',
].join('\n');
const games = C.parseStudyPgn(pgnText);
assert.strictEqual(games.length, 2, 'two PGN games parsed');
assert.strictEqual(games[0].chapterId, 'nZA20p4j', 'chapter id from ChapterURL');
assert.strictEqual(games[0].mode, 'gamebook');
assert.strictEqual(games[1].orientation, 'black');
assert.strictEqual(games[1].rootPly, 5, 'FEN root ply: move 3, black to move');
assert.strictEqual(C.rootPlyFromFen('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1'), 1);
const pgnLines = C.enumerateLeafLines(games[0].root, null);
assert.strictEqual(pgnLines.length, 2, 'PGN tree yields mainline + variation leaves');
assert.deepStrictEqual(pgnLines.map(l => l.nodes.map(n => n.san).join(' ')).sort(), [
  'e4 e5 Nf3 Nc6 d4 d5 Nxe5 dxe4 e5',
  'e4 e5 Nf3 Nc6 d4 exd4 Nxd4 Nxd4 Qxd4',
], 'PGN leaf SAN sequences');
const mainPgn = pgnLines.find(l => l.nodes.map(n => n.san).includes('exd4'));
assert.strictEqual(mainPgn.divergenceDepth, 0, 'mainline leaf divergence 0 (mainline child kept first despite variation appearing first)');
const varPgn = pgnLines.find(l => l.nodes.map(n => n.san).includes('d5'));
assert.strictEqual(varPgn.lastDivergenceDepth, 5, 'variation diverges after 3.d4');
assert.strictEqual(C.labelFor(varPgn, 'full', 'white', 0), '3...d5');
assert.strictEqual(C.userMovePositions(varPgn, 'full', 'white', 0).length, 5, 'white moves in variation from move 1');
const fenSub = C.createSession({
  studyId: '9UL2R3ZA', chapterId: 'aaaaBBBB', chapterName: 'mate in 2', mode: 'full',
  orientation: 'black', rootPly: games[1].rootPly,
  lines: C.enumerateLeafLines(games[1].root, null),
});
assert.strictEqual(fenSub.items.length, 2, 'FEN chapter: both leaves trainable for black');
assert.ok(fenSub.items.every(i => i.totalUserMoves >= 1), 'FEN chapter user moves counted');
// No FEN header: root ply/turn derived from the first move number.
const noFen = C.parseStudyPgn('[ChapterURL "https://lichess.org/study/S/C"]\n\n23... Bd5 24. Qxd5 *');
assert.strictEqual(noFen[0].rootPly, 45, 'rootPly derived from first move number (black to move at 23)');
assert.strictEqual(noFen[0].turn, 'black');
const noFenLines = C.enumerateLeafLines(noFen[0].root, null);
assert.strictEqual(C.userMovePositions(noFenLines[0], 'full', 'black', noFen[0].rootPly).length, 1,
  'black user move counted with derived parity');

/* Lichess writes a variation AFTER the move it replaces: (4...Be7) is an
 * alternative to 4...Ngf6, not a continuation after it. (Regression: the
 * Philidor chapter lost 19/20 lines to this misparse.) */
const phil = C.parseStudyPgn('[ChapterURL "https://lichess.org/study/S/C"]\n\n2... d6 3. d4 exd4 (3... Nd7 4. Bc4 Ngf6 (4... Be7 5. dxe5 dxe5 6. Qd5) 5. dxe5) 4. Nxd4 *');
assert.deepStrictEqual(
  C.enumerateLeafLines(phil[0].root, null).map(l => l.nodes.map(n => n.san).join(' ')).sort(),
  [
    'd6 d4 Nd7 Bc4 Be7 dxe5 dxe5 Qd5',
    'd6 d4 Nd7 Bc4 Ngf6 dxe5',
    'd6 d4 exd4 Nxd4',
  ].sort(),
  'variation attaches as alternative to preceding move (Lichess placement)');

/* ---- enumeration fallback when gamebook stamps are missing ---- */
(function unstampD5(n) {
  if (n.san === 'd5') { n.gamebook = undefined; }
  (n.children || []).forEach(c => { if (n.san === 'd5') c.gamebook = undefined; unstampD5(c); });
})(games[0].root);
assert.strictEqual(C.enumerateLeafLines(games[0].root, null).length, 1,
  'stamped enumeration sees only mainline when variation is unstamped');
assert.strictEqual(C.enumerateLeafLines(games[0].root, null, true).length, 2,
  'allChildren enumeration still finds the unstamped variation');

console.log('core.test.js: all assertions passed');
console.log('--- sample report ---');
console.log(report);
