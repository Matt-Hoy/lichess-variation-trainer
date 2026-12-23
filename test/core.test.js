'use strict';
const assert = require('node:assert');
const C = require('../core.js');

// Build a mock tree: 1.e4 e5 2.Nf3 Nc6 3.d4 { exd4 4.Nxd4 Nxd4 5.Qxd4 c5 6.Qe3 | d5 4.Nxe5 }
// Node ids are 2-char origin squares (like Lichess); ply counts moves.
function n(id, san, uci, ply, children = []) {
  return { id, san, uci, ply, children, gamebook: {} };
}
const leafMain = n('Qd', 'Qe3', 'd4e3', 11);
const leafVar = n('N4', 'Nxe5', 'd4e5', 9);
const c5 = n('c7', 'c5', 'c7c5', 10, [leafMain]);
const qxd4 = n('Qd', 'Qxd4', 'd1d4', 9, [c5]);
const nxd4b = n('Nc', 'Nxd4', 'c6d4', 8, [qxd4]);
const nxd4w = n('Nf', 'Nxd4', 'f3d4', 7, [nxd4b]);
const d5 = n('d7', 'd5', 'd7d5', 6, [leafVar]);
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
assert.strictEqual(lines.length, 2, 'two leaf lines');
const main = lines.find(l => l.sans === undefined && l.nodes.at(-1).san === 'Qe3');
const varl = lines.find(l => l.nodes.at(-1).san === 'Nxe5');
assert.ok(main && varl);
assert.strictEqual(main.divergenceDepth, 0, 'mainline leaf diverges never');
assert.strictEqual(varl.divergenceDepth, 5, 'variation diverges after 3.d4 (5 ply)');

assert.strictEqual(C.startPathFor(varl, 'full'), '');
assert.strictEqual(C.startPathFor(varl, 'branch'), varl.nodes.slice(0, 5).map(x => x.id).join(''));
assert.strictEqual(C.startPathFor(main, 'branch'), '');

const rng = () => 0; // deterministic shuffle (always j=0)
const sFull = C.createSession({
  studyId: 'S', chapterId: 'C', chapterName: 'Test', mode: 'full',
  orientation: 'white', rootPly: 0, lines, rng,
});
assert.strictEqual(sFull.items.length, 2);
const varItem = sFull.items.find(i => i.path === varl.path);
const mainItem = sFull.items.find(i => i.path === main.path);
assert.strictEqual(varItem.label, '3...d5', 'variation labelled by defining opponent move');
assert.strictEqual(mainItem.label, 'Initial Position', 'mainline labelled Initial Position');
assert.strictEqual(C.lineLabel(varItem), '3...d5');
assert.strictEqual(varItem.totalUserMoves, 4, 'white moves: e4 Nf3 d4 Nxe5');
assert.strictEqual(mainItem.totalUserMoves, 6, 'white moves: e4 Nf3 d4 Nxd4 Qxd4 Qe3');

const sBranch = C.createSession({
  studyId: 'S', chapterId: 'C', chapterName: 'Test', mode: 'branch',
  orientation: 'white', rootPly: 0, lines, rng,
});
const varBranch = sBranch.items.find(i => i.path === varl.path);
assert.strictEqual(varBranch.totalUserMoves, 1, 'branch mode var line: only Nxe5');
assert.strictEqual(varBranch.startPath.length, 10, 'starts after 5 ply');

// Scoring: first attempt only; view-solution-then-correct recorded as miss by caller.
assert.strictEqual(C.recordResult(varItem, varItem.userPositions[0], true), true);
assert.strictEqual(C.recordResult(varItem, varItem.userPositions[0], false), false, 'second attempt ignored');
assert.strictEqual(C.recordResult(varItem, 'bogus', true), false, 'unknown position ignored');
assert.strictEqual(C.recordResult(varItem, varItem.userPositions[1], false), true);
C.recordResult(varItem, varItem.userPositions[2], true);
C.recordResult(varItem, varItem.userPositions[3], true);
C.finishItem(varItem);
assert.strictEqual(varItem.pct, 75);
C.finishItem(mainItem); // 0%
const stats = C.overallStats(sFull);
assert.strictEqual(stats.weighted, 30); // 3 correct / 10 moves
assert.strictEqual(stats.mean, 37.5); // (75+0)/2
assert.strictEqual(stats.completedLines, 2);

const report = C.formatReport(sFull);
assert.match(report, /30% weighted/);
assert.ok(report.indexOf('0% (0/6)') < report.indexOf('75% (3/4)'), 'worst first');

console.log('core.test.js: all assertions passed');
console.log('--- sample report ---');
console.log(report);
