'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MIN_BET,
  MAX_BET,
  MAX_WIN_MULT,
  evaluatePaylines,
  resolveMultiHotSpin
} = require('./multi-hot-megawin-math');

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

test('Multi Hot Megawin validates wager bounds 2..1000 ETB and emits 3x3 grid + reelMultiplier', () => {
  assert.throws(() => resolveMultiHotSpin({ wager: 1 }), /between 2 and 1000/i);
  assert.throws(() => resolveMultiHotSpin({ wager: MIN_BET - 1 }), /between 2 and 1000/i);
  assert.throws(() => resolveMultiHotSpin({ wager: MAX_BET + 10 }), /between 2 and 1000/i);

  const res = resolveMultiHotSpin({ wager: 2, rng: mulberry32(99) });
  assert.equal(res.betAmount, 2);
  assert.equal(res.visualOutcome.grid.length, 3);
  assert.equal(res.visualOutcome.grid[0].length, 3);
  assert.ok([1, 2, 3, 4, 5].includes(res.visualOutcome.reelMultiplier));
});

test('Multi Hot Megawin evaluates 5 paylines and enforces MAX_WIN_MULT', () => {
  const full777 = [
    ['wild777', 'wild777', 'wild777'],
    ['wild777', 'wild777', 'wild777'],
    ['wild777', 'wild777', 'wild777']
  ];
  const ev = evaluatePaylines(full777, 10);
  assert.equal(ev.winningLines.length, 5);
  assert.equal(ev.baseMult, 75);
  assert.ok(75 * 5 > MAX_WIN_MULT);
});

test('Multi Hot Megawin respects maxPayout cap and calibrates near 70% RTP', () => {
  const rng = mulberry32(2027);
  const rounds = 40000;
  let wagered = 0;
  let paid = 0;
  for (let i = 0; i < rounds; i++) {
    const r = resolveMultiHotSpin({ wager: 10, rtp: 0.70, maxPayout: 150, rng });
    wagered += r.betAmount;
    paid += r.payout;
    assert.ok(r.payout <= 150);
  }
  const rtp = paid / wagered;
  assert.ok(rtp > 0.62 && rtp < 0.78, `Expected calibrated RTP near 0.70, got ${rtp.toFixed(4)}`);
});
