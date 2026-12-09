'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const math = require('./safari-simba-math');

function makeRng(seed = 421337) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

test('safari-simba-math expanding symbols only trigger when reel 1 is stacked with zebra/elephant/tiger', () => {
  // Reel 1 stacked tiger + Reel 2 stacked tiger + Reel 3 mixed => cols 0 & 1 expand
  const g1 = [
    ['tiger', 'tiger', 'tiger'],
    ['tiger', 'tiger', 'tiger'],
    ['A', 'tiger', 'K']
  ];
  assert.deepEqual(math.detectExpandingReels(g1), [
    { col: 0, symbolId: 'tiger' },
    { col: 1, symbolId: 'tiger' }
  ]);

  // Reel 2 stacked zebra without Reel 1 stacked zebra => NO expansion anywhere
  const g2 = [
    ['A', 'zebra', 'K'],
    ['zebra', 'zebra', 'zebra'],
    ['zebra', 'zebra', 'zebra']
  ];
  assert.deepEqual(math.detectExpandingReels(g2), []);

  // White lion or emerald stacked on col 0 => NOT expandable (only zebra/elephant/tiger expand)
  const g3 = [
    ['lion', 'lion', 'lion'],
    ['lion', 'lion', 'lion'],
    ['A', 'K', 'Q']
  ];
  assert.deepEqual(math.detectExpandingReels(g3), []);

  // All 3 reels stacked elephant => cols 0, 1, 2 all expand and all 5 lines win
  const g4 = [
    ['elephant', 'elephant', 'elephant'],
    ['elephant', 'elephant', 'elephant'],
    ['elephant', 'elephant', 'elephant']
  ];
  assert.equal(math.detectExpandingReels(g4).length, 3);
  const eval4 = math.evaluatePaylines(g4, 5);
  assert.equal(eval4.winningLines.length, 5);
  assert.equal(eval4.baseMult, 25); // 5 lines * 5x
});

test('safari-simba-math evaluates 5 paylines accurately against reference ETB paytable', () => {
  const grid = [
    ['emerald', 'J', 'K'],
    ['emerald', 'A', 'Q'],
    ['emerald', 'K', 'J']
  ];
  // Top row (line 1) has 3x emerald = 15x => 75 ETB at 5 ETB bet
  const { winningLines, baseMult } = math.evaluatePaylines(grid, 5);
  assert.equal(winningLines.length, 1);
  assert.equal(baseMult, 15);
  assert.equal(winningLines[0].payout, 75);
});

test('safari-simba-math spin resolver keeps RTP near configured TARGET_RTP and enforces maxPayout', () => {
  const rng = makeRng(987654321);
  const N = 6000;
  let totalWager = 0;
  let totalPayout = 0;
  let wins = 0;
  let expansions = 0;

  for (let i = 0; i < N; i++) {
    const res = math.resolveSafariSimbaSpin({ wager: 10, rtp: 0.70, maxPayout: 500, rng });
    totalWager += res.betAmount;
    totalPayout += res.payout;
    if (res.isWin) wins++;
    if (res.visualOutcome.expandedReels.length > 0) expansions++;
    assert.ok(res.payout <= 500);
    assert.ok(res.visualOutcome.reelMultiplier >= 1 && res.visualOutcome.reelMultiplier <= 5);
    assert.equal(res.visualOutcome.grid.length, 3);
  }

  const rtp = totalPayout / totalWager;
  assert.ok(rtp > 0.35 && rtp <= 0.78, `Expected empirical RTP near <=0.75 at 0.70 target, got ${rtp.toFixed(4)}`);
  assert.ok(wins > 100 && expansions > 20, `Expected wins=${wins} and expansions=${expansions}`);
});
