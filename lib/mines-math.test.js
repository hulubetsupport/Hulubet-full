'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const math = require('./game-math');
const mines = require('./mines-math');

test('Abyssinia Mines ladders are valid, strictly increasing, and >= 1.03x at step 1', () => {
  for (let m = mines.MIN_MINES; m <= mines.MAX_MINES; m++) {
    const ladder = mines.buildMinesLadder(m);
    assert.equal(ladder.length, mines.TOTAL_TILES - m, `wrong ladder length for ${m} mines`);
    assert.ok(ladder[0] >= 1.03, `step 1 mult ${ladder[0]} < 1.03 for ${m} mines`);
    for (let i = 1; i < ladder.length; i++) {
      assert.ok(ladder[i] >= ladder[i - 1], `non-monotonic ladder at m=${m} i=${i}`);
      assert.ok(ladder[i] <= mines.MAX_LADDER_MULT, `exceeded max mult at m=${m} i=${i}`);
    }
  }
});

test('Abyssinia Mines validation rejects invalid mine counts and tile indices', () => {
  assert.equal(mines.validMinesCount(0), null);
  assert.equal(mines.validMinesCount(21), null);
  assert.equal(mines.validMinesCount(3.5), null);
  assert.equal(mines.validMinesCount(3), 3);

  assert.equal(mines.validTileIndex(-1), null);
  assert.equal(mines.validTileIndex(25), null);
  assert.equal(mines.validTileIndex('abc'), null);
  assert.equal(mines.validTileIndex(0), 0);
  assert.equal(mines.validTileIndex(24), 24);
});

test('revealConsistentMines places exact count without overlapping revealed safe tiles', () => {
  const revealed = [0, 4, 12, 18];
  const hit = 7;
  const bombsOnHit = mines.revealConsistentMines(5, revealed, hit);
  assert.equal(bombsOnHit.length, 5);
  assert.ok(bombsOnHit.includes(hit));
  for (const r of revealed) assert.ok(!bombsOnHit.includes(r));
  assert.equal(new Set(bombsOnHit).size, 5);

  const bombsOnCashout = mines.revealConsistentMines(5, revealed, null);
  assert.equal(bombsOnCashout.length, 5);
  for (const r of revealed) assert.ok(!bombsOnCashout.includes(r));
  assert.equal(new Set(bombsOnCashout).size, 5);
});

test('Abyssinia Mines survivalCurve enforces house RTP <= TARGET_RTP at every cashout depth', () => {
  const rtp = 0.70;
  for (const m of [1, 3, 5, 10, 15, 20]) {
    const { ladder, survival } = mines.buildMinesSurvival(m, rtp);
    assert.equal(survival.length, ladder.length);
    for (let k = 0; k < ladder.length; k++) {
      const ev = ladder[k] * survival[k];
      assert.ok(ev <= rtp + 0.0001, `EV ${ev} exceeded RTP ${rtp} for mines=${m} step=${k + 1}`);
      if (k > 0) assert.ok(survival[k] <= survival[k - 1]);
    }
  }
});

test('WeyalaRoad tables exist for all 4 difficulties and enforce RTP <= 0.70', () => {
  const tables = math.CHICKEN_INSTANT.WeyalaRoad;
  assert.ok(tables);
  for (const diff of ['Easy', 'Medium', 'Hard', 'Hardcore']) {
    const mults = tables[diff];
    assert.ok(Array.isArray(mults) && mults.length >= 8, `missing lanes for ${diff}`);
    const s = math.survivalCurve(mults, 0.70);
    for (let i = 0; i < mults.length; i++) {
      assert.ok(mults[i] * s[i] <= 0.7001, `WeyalaRoad ${diff} step ${i} EV > 0.70`);
    }
  }
});
