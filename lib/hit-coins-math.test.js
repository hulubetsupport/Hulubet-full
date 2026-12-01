'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const hc = require('./hit-coins-math');

function makePrng(seed = 123456789) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

test('Hit Coins 2 enforces 5 ETB minimum bet and 1000 ETB maximum bet', () => {
  assert.equal(hc.MIN_BET, 5);
  assert.throws(() => hc.resolveHitCoinsSpin({ wager: 0 }), /between 5 and 1000/);
  assert.throws(() => hc.resolveHitCoinsSpin({ wager: 2 }), /between 5 and 1000/);
  assert.throws(() => hc.resolveHitCoinsSpin({ wager: 4.99 }), /between 5 and 1000/);
  assert.throws(() => hc.resolveHitCoinsSpin({ wager: 1001 }), /between 5 and 1000/);

  const ok = hc.resolveHitCoinsSpin({ wager: 5, rng: makePrng(42) });
  assert.equal(ok.betAmount, 5);
  assert.equal(ok.visualOutcome.grid.length, 3);
  assert.equal(ok.visualOutcome.grid[0].length, 3);
});

test('Hit Coins 2 Hill of Gold and Bonus outcomes remain internally consistent', () => {
  const rng = makePrng(991122);
  let sawBonus = false;
  let sawHill = false;
  let sawLineWin = false;

  for (let i = 0; i < 600; i++) {
    const res = hc.resolveHitCoinsSpin({ wager: 10, rtp: 0.70, maxPayout: 20000, rng });
    const vo = res.visualOutcome;

    assert.equal(vo.grid.length, 3);
    for (let c = 0; c < 3; c++) {
      assert.equal(vo.grid[c].length, 3);
      for (let r = 0; r < 3; r++) {
        const cell = vo.grid[c][r];
        assert.ok(cell.kind === 'sym' || cell.kind === 'coin');
        if (cell.kind === 'coin' && c === 1) {
          assert.equal(cell.coinType, 'collect');
        }
      }
    }

    if (vo.hillOfGold.triggered) {
      sawHill = true;
      assert.ok(vo.hillOfGold.addedCoins.length >= 1);
      for (const ac of vo.hillOfGold.addedCoins) {
        assert.ok(ac.col >= 0 && ac.col <= 2);
        assert.ok(ac.row >= 0 && ac.row <= 2);
        assert.ok(typeof ac.prevSym === 'string' && ac.prevSym.length > 0);
        assert.equal(vo.grid[ac.col][ac.row].kind, 'coin');
      }
    }

    if (vo.winningLines.length > 0) {
      sawLineWin = true;
      for (const wl of vo.winningLines) {
        assert.ok(wl.lineIndex >= 0 && wl.lineIndex <= 4);
        assert.equal(wl.payout, Number((10 * wl.multiplier).toFixed(2)));
      }
    }

    if (vo.bonus.triggered) {
      sawBonus = true;
      assert.ok(vo.bonus.initialCollects.length >= 1, 'bonus always has at least one Collect coin on Reel 2');
      assert.ok(Array.isArray(vo.bonus.steps) && vo.bonus.steps.length >= 3);
      const lastStep = vo.bonus.steps[vo.bonus.steps.length - 1];
      const summed = lastStep.collectState.reduce((s, x) => s + x.totalMult, 0);
      assert.equal(vo.bonus.bonusMultiplier, Math.min(hc.MAX_WIN_MULT, summed));
    }

    const baseMult = vo.winningLines.reduce((s, l) => s + l.multiplier, 0);
    const expectedMult = Math.min(hc.MAX_WIN_MULT, baseMult + (vo.bonus.bonusMultiplier || 0));
    const expectedPayout = Math.min(20000, Number((10 * expectedMult).toFixed(2)));
    assert.equal(res.payout, expectedPayout);
    assert.equal(res.isWin, expectedPayout > 0);
  }

  assert.ok(sawLineWin, 'should observe payline wins');
  assert.ok(sawBonus, 'should observe Hold & Spin bonus triggers');
  assert.ok(sawHill, 'should observe Hill of Gold triggers');
});

test('Hit Coins 2 empirical Monte Carlo RTP calibrates close to 70% and scales with target RTP', () => {
  const runSim = (targetRtp, spins, seed) => {
    const rng = makePrng(seed);
    let wagered = 0;
    let won = 0;
    for (let i = 0; i < spins; i++) {
      const res = hc.resolveHitCoinsSpin({ wager: 5, rtp: targetRtp, maxPayout: 100000, rng });
      wagered += res.betAmount;
      won += res.payout;
    }
    return won / wagered;
  };

  const rtp70 = runSim(0.70, 80000, 707070);
  const rtp50 = runSim(0.50, 50000, 505050);
  const rtp85 = runSim(0.85, 50000, 858585);

  assert.ok(rtp70 >= 0.62 && rtp70 <= 0.78, `Expected ~0.70 RTP, got ${rtp70.toFixed(4)}`);
  assert.ok(rtp50 >= 0.43 && rtp50 <= 0.58, `Expected ~0.50 RTP, got ${rtp50.toFixed(4)}`);
  assert.ok(rtp85 >= 0.78 && rtp85 <= 0.92, `Expected ~0.85 RTP, got ${rtp85.toFixed(4)}`);
  assert.ok(rtp50 < rtp70 && rtp70 < rtp85, `Expected monotonic RTP: 50%=${rtp50.toFixed(4)} < 70%=${rtp70.toFixed(4)} < 85%=${rtp85.toFixed(4)}`);
});
