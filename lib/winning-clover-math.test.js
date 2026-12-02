'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MIN_BET,
  MAX_BET,
  evaluateGrid,
  resolveWinningCloverSpin
} = require('./winning-clover-math');

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('Winning Clover 5 validates wager bounds 2..1000 ETB', () => {
  assert.throws(() => resolveWinningCloverSpin({ wager: 1 }), /between 2 and 1000/i);
  assert.throws(() => resolveWinningCloverSpin({ wager: MIN_BET - 0.5 }), /between 2 and 1000/i);
  assert.throws(() => resolveWinningCloverSpin({ wager: MAX_BET + 1 }), /between 2 and 1000/i);
  const ok = resolveWinningCloverSpin({ wager: 2, rng: mulberry32(42) });
  assert.equal(ok.betAmount, 2);
  assert.equal(ok.visualOutcome.grid.length, 5);
  assert.equal(ok.visualOutcome.grid[0].length, 3);
});

test('Winning Clover 5 expands wildClover across reels 2-4 only and pays line + scatter wins', () => {
  const grid = [
    ['lemon', 'plum2', 'orange'],
    ['plum2', 'plum2', 'wildClover'],
    ['watermelon', 'wildClover', 'grapes'],
    ['orange', 'lemon', 'wildClover'],
    ['lemon', 'orange', 'mango']
  ];
  const res = evaluateGrid(grid, 10);
  assert.deepEqual(res.expandedWildCols, [1, 2, 3]);
  // Middle line (row 1): plum2 + wild + wild + wild + orange -> 4 of a kind plum2 (3x)
  assert.ok(res.winningLines.some(w => w.lineIndex === 0 && w.symbolId === 'plum2' && w.count === 4 && w.multiplier === 3));
  // Top line (row 0): lemon + wild + wild + wild + lemon -> 5 of a kind lemon (10x)
  assert.ok(res.winningLines.some(w => w.lineIndex === 1 && w.symbolId === 'lemon' && w.count === 5 && w.multiplier === 10));

  const scatterGrid = [
    ['scatterRed', 'lemon', 'plum2'],
    ['scatterBlue', 'orange', 'lemon'],
    ['scatterRed', 'grapes', 'scatterBlue'],
    ['plum2', 'scatterBlue', 'orange'],
    ['scatterRed', 'lemon', 'plum2']
  ];
  const sc = evaluateGrid(scatterGrid, 10);
  assert.equal(sc.scatterWins.length, 2);
  assert.equal(sc.payout, 115); // 10x + 1.5x = 11.5x * 10 = 115
});

test('Winning Clover 5 respects maxPayout cap and achieves ~70% calibrated RTP', () => {
  const rng = mulberry32(1337);
  const rounds = 40000;
  let wagered = 0;
  let paid = 0;
  for (let i = 0; i < rounds; i++) {
    const r = resolveWinningCloverSpin({ wager: 10, rtp: 0.70, maxPayout: 200, rng });
    wagered += r.betAmount;
    paid += r.payout;
    assert.ok(r.payout <= 200);
  }
  const rtp = paid / wagered;
  assert.ok(rtp > 0.62 && rtp < 0.78, `Expected calibrated RTP near 0.70, got ${rtp.toFixed(4)}`);
});
