'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');

const TEST_PORT = 3201;
const BASE = `http://127.0.0.1:${TEST_PORT}`;
const PIN = 'testpin9999';

test('Weyala Road Dash & Abyssinia Mines HTTP API end-to-end flows', async (t) => {
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: {
      ...process.env,
      PORT: String(TEST_PORT),
      DATABASE_URL: '',
      BOT_TOKEN: '',
      ADMIN_PIN: PIN
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  t.after(() => {
    try { child.kill('SIGTERM'); } catch (_) {}
  });

  let ready = false;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${BASE}/api/ping`);
      if (r.ok) { ready = true; break; }
    } catch (_) {}
    await new Promise(r => setTimeout(r, 150));
  }
  assert.equal(ready, true, 'Ephemeral server did not boot in time');

  const hU = { 'Content-Type': 'application/json', 'x-telegram-init-data': 'demo_session' };
  const hA = { 'Content-Type': 'application/json', 'x-admin-token': PIN };
  const reqJson = async (p, opts = {}) => {
    const r = await fetch(`${BASE}${p}`, opts);
    return { status: r.status, body: await r.json() };
  };

  // Verify registry exposes 19 live modules including WeyalaRoad, AbyssiniaMines & SafariSimba
  const gamesReg = await reqJson('/api/games');
  assert.equal(gamesReg.status, 200);
  assert.equal(gamesReg.body.count, 19);
  assert.ok(gamesReg.body.games.some(g => g.name === 'WeyalaRoad' && g.slug === 'weyala-road'));
  assert.ok(gamesReg.body.games.some(g => g.name === 'AbyssiniaMines' && g.slug === 'abyssinia-mines'));
  assert.ok(gamesReg.body.games.some(g => g.name === 'SafariSimba' && g.slug === 'safari-simba'));

  // Init player & top up so plenty of rounds can be tested cleanly
  const init = await reqJson('/api/user/init', { headers: hU });
  assert.equal(init.status, 200);
  await reqJson('/api/admin/topup', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ userId: init.body.userId, amount: 1000 })
  });

  // ---- 1. Weyala Road Dash ----
  const wCfg = await reqJson('/api/games/weyala-road/config');
  assert.equal(wCfg.status, 200);
  assert.ok(Array.isArray(wCfg.body.tables?.Easy));

  const wStart = await reqJson('/api/games/weyala-road/start', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ betAmount: 10, difficulty: 'Easy' })
  });
  assert.equal(wStart.status, 200);
  assert.ok(wStart.body.betId);
  assert.equal(wStart.body.lanes, 12);

  // Active check resumes in-flight round
  const wActive = await reqJson('/api/games/weyala-road/active', { headers: hU });
  assert.equal(wActive.status, 200);
  assert.equal(wActive.body.active?.betId, wStart.body.betId);

  // Cannot cash out at step 0
  const wEarly = await reqJson('/api/games/weyala-road/cashout', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ betId: wStart.body.betId })
  });
  assert.equal(wEarly.status, 400);

  // Step 1
  const wStep = await reqJson('/api/games/weyala-road/step', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ betId: wStart.body.betId })
  });
  assert.equal(wStep.status, 200);
  assert.ok(['SAFE', 'HIT', 'GOAL'].includes(wStep.body.state));
  if (wStep.body.state === 'SAFE') {
    const wCash = await reqJson('/api/games/weyala-road/cashout', {
      method: 'POST', headers: hU,
      body: JSON.stringify({ betId: wStart.body.betId })
    });
    assert.equal(wCash.status, 200);
    assert.equal(wCash.body.state, 'WON');
    assert.ok(wCash.body.payout >= 10);
  }

  // ---- 2. Abyssinia Mines 5x5 ----
  const mCfg = await reqJson('/api/games/abyssinia-mines/config');
  assert.equal(mCfg.status, 200);
  assert.equal(mCfg.body.totalTiles, 25);
  assert.ok(Array.isArray(mCfg.body.ladders['3']));

  const mStart = await reqJson('/api/games/abyssinia-mines/start', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ betAmount: 20, mines: 3 })
  });
  assert.equal(mStart.status, 200);
  assert.ok(mStart.body.betId);
  assert.equal(mStart.body.gemsRemaining, 22);

  // Early cashout blocked
  const mEarly = await reqJson('/api/games/abyssinia-mines/cashout', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ betId: mStart.body.betId })
  });
  assert.equal(mEarly.status, 400);

  // Invalid tile rejected
  const mBadTile = await reqJson('/api/games/abyssinia-mines/pick', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ betId: mStart.body.betId, tileIdx: 99 })
  });
  assert.equal(mBadTile.status, 400);

  // Valid tile 12 pick
  const mPick = await reqJson('/api/games/abyssinia-mines/pick', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ betId: mStart.body.betId, tileIdx: 12 })
  });
  assert.equal(mPick.status, 200);
  assert.ok(['GEM', 'BOMB', 'CLEAR'].includes(mPick.body.state));

  if (mPick.body.state === 'GEM') {
    // Active round tracks revealed tile [12]
    const mAct = await reqJson('/api/games/abyssinia-mines/active', { headers: hU });
    assert.equal(mAct.status, 200);
    assert.deepEqual(mAct.body.active?.revealed, [12]);

    // Duplicate tile pick rejected
    const mDup = await reqJson('/api/games/abyssinia-mines/pick', {
      method: 'POST', headers: hU,
      body: JSON.stringify({ betId: mStart.body.betId, tileIdx: 12 })
    });
    assert.equal(mDup.status, 400);

    // Cashout pays exact step 1 payout & reveals 3 consistent bombs
    const mCash = await reqJson('/api/games/abyssinia-mines/cashout', {
      method: 'POST', headers: hU,
      body: JSON.stringify({ betId: mStart.body.betId })
    });
    assert.equal(mCash.status, 200);
    assert.equal(mCash.body.state, 'WON');
    assert.equal(mCash.body.mineIndices.length, 3);
    assert.ok(!mCash.body.mineIndices.includes(12));
  } else if (mPick.body.state === 'BOMB') {
    assert.equal(mPick.body.mineIndices.length, 3);
    assert.ok(mPick.body.mineIndices.includes(12));
  }

  // ---- 3. Safari Simba ----
  const sCfg = await reqJson('/api/games/safari-simba/config');
  assert.equal(sCfg.status, 200);
  assert.equal(sCfg.body.game, 'SafariSimba');
  assert.equal(sCfg.body.symbols.length, 9);
  assert.equal(sCfg.body.paylines.length, 5);

  const sSpin = await reqJson('/api/games/safari-simba/play', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ action: 'spin', betAmount: 5 })
  });
  assert.equal(sSpin.status, 200);
  assert.ok(sSpin.body.betId);
  assert.equal(sSpin.body.visualOutcome.grid.length, 3);
  assert.ok(sSpin.body.visualOutcome.reelMultiplier >= 1 && sSpin.body.visualOutcome.reelMultiplier <= 5);
  assert.ok(Array.isArray(sSpin.body.visualOutcome.expandedReels));

  if (sSpin.body.isWin && sSpin.body.visualOutcome.canGamble) {
    const sGamble = await reqJson('/api/games/safari-simba/play', {
      method: 'POST', headers: hU,
      body: JSON.stringify({ action: 'gamble', betId: sSpin.body.betId, choice: 'red' })
    });
    assert.equal(sGamble.status, 200);
    assert.ok(sGamble.body.visualOutcome.gambleCard);
  }
});
