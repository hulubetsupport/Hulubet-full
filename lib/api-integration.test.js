'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');

const TEST_PORT = 3199;
const BASE = `http://127.0.0.1:${TEST_PORT}`;
const PIN = 'testpin1234';

test('Full end-to-end API workflow: Bonuses, Keno/Game Server, RTP Settings, Chat & Sportsbook Settlement', async (t) => {
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: {
      ...process.env,
      PORT: String(TEST_PORT),
      DATABASE_URL: '',
      BOT_TOKEN: '',
      ADMIN_PIN: PIN,
      CASHBACK_PERCENT: '10%'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  t.after(() => {
    try { child.kill('SIGTERM'); } catch (_) {}
  });

  // Wait for server health check
  let ready = false;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${BASE}/api/ping`);
      if (r.ok) { ready = true; break; }
    } catch (_) {}
    await new Promise(r => setTimeout(r, 150));
  }
  assert.equal(ready, true, 'Ephemeral test server did not start in time');

  const hU = { 'Content-Type': 'application/json', 'x-telegram-init-data': 'demo_session' };
  const hA = { 'Content-Type': 'application/json', 'x-admin-token': PIN };
  const reqJson = async (p, opts = {}) => {
    const r = await fetch(`${BASE}${p}`, opts);
    return { status: r.status, body: await r.json() };
  };

  // 1. Public config handles '10%' env var safely & exposes 50x / 20% first deposit defaults
  const cfg = await reqJson('/api/public/config');
  assert.equal(cfg.status, 200);
  assert.equal(cfg.body.cashbackPercent, 10);
  assert.equal(cfg.body.welcomeBonus, 20);
  assert.equal(cfg.body.referralBonus, 10);
  assert.equal(cfg.body.wagerReqMult, 50);
  assert.equal(cfg.body.firstDepBonusMin, 300);
  assert.equal(cfg.body.firstDepBonusPct, 20);

  // 2. User init (20 ETB welcome bonus @ 50x = 1000 wager) + First Deposit 500 ETB (>=300 -> +20% = 100 ETB @ 50x = +5000 wager)
  const init = await reqJson('/api/user/init', { headers: hU });
  assert.equal(init.status, 200);
  assert.equal(init.body.balance, 20);
  assert.equal(init.body.wagerRequirementLeft, 1000);

  const top = await reqJson('/api/admin/topup', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ userId: init.body.userId, amount: 500 })
  });
  assert.equal(top.status, 200);
  assert.equal(top.body.bonusAwarded, 100);
  assert.equal(top.body.newBalance, 620);

  // Depositor under 5-odd requirement is gated by 5 odds (NOT 50x)
  const wdLocked = await reqJson('/api/cashier/withdraw', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ amount: 100, accountNumber: '0911223344', method: 'Telebirr', firstName: 'Abebe' })
  });
  assert.equal(wdLocked.status, 400);
  assert.match(wdLocked.body.message, /5 odds/i);

  // 3. Lucky Spin + 24h cooldown enforcement
  const bStat = await reqJson('/api/bonus/status', { headers: hU });
  assert.equal(bStat.status, 200);
  assert.equal(bStat.body.spin.canSpin, true);
  assert.equal(bStat.body.spin.slices.length, 8);
  assert.equal(bStat.body.lockedBonusBalance, 120);
  assert.equal(bStat.body.withdrawableBalance, 500);
  assert.equal(bStat.body.depositOddReq, 5);
  assert.equal(bStat.body.depositOddsLeft, 5);

  const sp1 = await reqJson('/api/bonus/lucky-spin', { method: 'POST', headers: hU, body: '{}' });
  assert.equal(sp1.status, 200);
  assert.equal(sp1.body.success, true);
  assert.ok(sp1.body.sliceIndex >= 0 && sp1.body.sliceIndex < 8);

  const sp2 = await reqJson('/api/bonus/lucky-spin', { method: 'POST', headers: hU, body: '{}' });
  assert.equal(sp2.status, 429);

  // 4. Synced Keno round endpoints, shared round draw, & /api/user/history?maxAgeHours=12
  let kCur = await reqJson('/api/keno/round/current');
  assert.equal(kCur.status, 200);
  assert.equal(kCur.body.success, true);
  assert.ok(Number.isInteger(kCur.body.roundId));
  let kIsDrawing = kCur.body.phase === 'DRAWING' || Boolean(kCur.body.isDrawing);
  if (!kIsDrawing && Number(kCur.body.remainingSec ?? kCur.body.secondsLeft ?? kCur.body.timeLeft ?? 99) <= 3) {
    await new Promise(r => setTimeout(r, 3200));
    kCur = await reqJson('/api/keno/round/current');
    kIsDrawing = kCur.body.phase === 'DRAWING' || Boolean(kCur.body.isDrawing);
  }

  const ckCur = await reqJson('/api/classic-keno/round/current');
  assert.equal(ckCur.status, 200);
  assert.equal(ckCur.body.success, true);

  const testRoundId = kCur.body.roundId;
  if (!kIsDrawing) {
    const kPlay = await reqJson('/api/bet/play', {
      method: 'POST', headers: hU,
      body: JSON.stringify({ gameName: 'KenoFast', betAmount: 10, clientData: { picks: [4, 18, 29, 77], roundId: testRoundId }, idempotencyKey: 'k_open_1' })
    });
    assert.equal(kPlay.status, 200);
    assert.equal(kPlay.body.visualOutcome.pending, true);
    assert.equal(kPlay.body.visualOutcome.drawnNumbers, undefined, 'Must never leak drawnNumbers during open BETTING window');

    // Duplicate idempotencyKey must return cached reply without charging again
    const kDup = await reqJson('/api/bet/play', {
      method: 'POST', headers: hU,
      body: JSON.stringify({ gameName: 'KenoFast', betAmount: 10, clientData: { picks: [4, 18, 29, 77], roundId: testRoundId }, idempotencyKey: 'k_open_1' })
    });
    assert.equal(kDup.status, 200);
    assert.equal(kDup.body.betId, kPlay.body.betId);

    const histActive = await reqJson('/api/user/history?maxAgeHours=12', { headers: hU });
    assert.equal(histActive.status, 200);
    assert.equal(histActive.body.history.some(h => h.game === 'KenoFast' && Number(h.roundId) === Number(testRoundId)), false);

    const kRes = await reqJson('/api/keno/results');
    assert.equal(kRes.status, 200);
    assert.equal(kRes.body.results.some(r => Number(r.round) === Number(testRoundId)), false);
  } else {
    // During DRAWING phase, drawnNumbers are already public -> betting on current round MUST be rejected
    const kDrawingReject = await reqJson('/api/bet/play', {
      method: 'POST', headers: hU,
      body: JSON.stringify({ gameName: 'KenoFast', betAmount: 10, clientData: { picks: [4, 18, 29, 77], roundId: testRoundId } })
    });
    assert.equal(kDrawingReject.status, 400);
  }

  // Past/settled roundId replay attack MUST ALWAYS be rejected (400)
  const settledRid = testRoundId - 1;
  const kSettled = await reqJson('/api/bet/play', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ gameName: 'KenoFast', betAmount: 5, clientData: { picks: [1, 2, 3], roundId: settledRid } })
  });
  assert.equal(kSettled.status, 400);

  // Instant Keno bet without roundId uses fresh crypto draw and appears in history
  const kInstant = await reqJson('/api/bet/play', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ gameName: 'KenoFast', betAmount: 5, clientData: { picks: [1, 2, 3] } })
  });
  assert.equal(kInstant.status, 200);
  assert.equal(kInstant.body.visualOutcome.drawnNumbers.length, 20);

  const hist = await reqJson('/api/user/history?maxAgeHours=12', { headers: hU });
  assert.equal(hist.status, 200);
  const kRow = hist.body.history.find(h => h.betId === kInstant.body.betId);
  assert.ok(kRow);
  assert.deepEqual(kRow.picks, [1, 2, 3]);
  assert.equal(kRow.drawnNumbers.length, 20);

  // 4b. Slot777 payline + colMult + /api/slot/gamble verification
  let slotWinBetId = null;
  for (let i = 0; i < 30; i++) {
    const sp = await reqJson('/api/bet/play', {
      method: 'POST', headers: hU,
      body: JSON.stringify({ gameName: 'Slot777', betAmount: 2, clientData: {} })
    });
    assert.equal(sp.status, 200);
    assert.ok([1, 2, 3, 4, 5].includes(sp.body.visualOutcome.colMult));
    assert.ok(
      sp.body.isWin
        ? ['TOP', 'CENTER', 'BOTTOM', 'DIAG1', 'DIAG2'].includes(sp.body.visualOutcome.payline)
        : ['NONE', 'TOP', 'CENTER', 'BOTTOM', 'DIAG1', 'DIAG2'].includes(sp.body.visualOutcome.payline)
    );
    if (sp.body.isWin && sp.body.payout > 0) {
      slotWinBetId = sp.body.betId;
      break;
    }
  }
  assert.ok(slotWinBetId, 'Expected at least one winning Slot777 spin within 30 tries');
  const gambleRes = await reqJson('/api/slot/gamble', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ betId: slotWinBetId, choice: 'RED' })
  });
  assert.equal(gambleRes.status, 200);
  assert.equal(gambleRes.body.success, true);
  assert.ok(['RED', 'BLACK'].includes(gambleRes.body.drawnColor));

  // 5. Promo create -> toggle off (reject) -> toggle on -> redeem
  const cp = await reqJson('/api/admin/create-promo', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ code: 'VIP25', bonusAmount: 25, maxUses: 10 })
  });
  assert.equal(cp.status, 200);

  const tg1 = await reqJson('/api/admin/toggle-promo', { method: 'POST', headers: hA, body: JSON.stringify({ code: 'VIP25' }) });
  assert.equal(tg1.body.isActive, false);

  const prFail = await reqJson('/api/promo/redeem', { method: 'POST', headers: hU, body: JSON.stringify({ code: 'VIP25' }) });
  assert.equal(prFail.status, 404);

  const tg2 = await reqJson('/api/admin/toggle-promo', { method: 'POST', headers: hA, body: JSON.stringify({ code: 'VIP25' }) });
  assert.equal(tg2.body.isActive, true);

  const prOk = await reqJson('/api/promo/redeem', { method: 'POST', headers: hU, body: JSON.stringify({ code: 'vip25' }) });
  assert.equal(prOk.status, 200);
  assert.equal(prOk.body.awarded, 25);

  // Re-creating existing promo code upserts cleanly without 409 conflict
  const cpUpsert = await reqJson('/api/admin/create-promo', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ code: 'VIP25', bonusAmount: 35, maxUses: 20 })
  });
  assert.equal(cpUpsert.status, 200);

  // 5b. Hit Coins 2: config, 5 ETB minimum validation, and 5 ETB play
  const hcCfg = await reqJson('/api/games/hit-coins-2/config');
  assert.equal(hcCfg.status, 200);
  assert.equal(hcCfg.body.minBet, 5);

  const hcLow = await reqJson('/api/games/hit-coins-2/play', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ amount: 2 })
  });
  assert.equal(hcLow.status, 400);

  const hcPlay = await reqJson('/api/games/hit-coins-2/play', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ amount: 5 })
  });
  assert.equal(hcPlay.status, 200);
  assert.equal(hcPlay.body.success, true);
  assert.equal(hcPlay.body.visualOutcome.grid.length, 3);
  assert.equal(typeof hcPlay.body.newBalance, 'number');

  // 5c. Winning Clover 5 & Multi Hot Megawin: config, 2 ETB minBet validation, and valid spins
  const wcCfg = await reqJson('/api/games/winning-clover-5/config');
  assert.equal(wcCfg.status, 200);
  assert.equal(wcCfg.body.minBet, 2);

  const wcLow = await reqJson('/api/games/winning-clover-5/play', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ amount: 1 })
  });
  assert.equal(wcLow.status, 400);

  const wcPlay = await reqJson('/api/games/winning-clover-5/play', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ amount: 2 })
  });
  assert.equal(wcPlay.status, 200);
  assert.equal(wcPlay.body.success, true);
  assert.equal(wcPlay.body.visualOutcome.grid.length, 5);
  assert.equal(wcPlay.body.visualOutcome.grid[0].length, 3);

  const mhmCfg = await reqJson('/api/games/multi-hot-megawin/config');
  assert.equal(mhmCfg.status, 200);
  assert.equal(mhmCfg.body.minBet, 2);

  const mhmLow = await reqJson('/api/games/multi-hot-megawin/play', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ amount: 1 })
  });
  assert.equal(mhmLow.status, 400);

  const mhmPlay = await reqJson('/api/games/multi-hot-megawin/play', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ amount: 2 })
  });
  assert.equal(mhmPlay.status, 200);
  assert.equal(mhmPlay.body.success, true);
  assert.equal(mhmPlay.body.visualOutcome.grid.length, 3);
  assert.ok([1, 2, 3, 4, 5].includes(mhmPlay.body.visualOutcome.reelMultiplier));

  // 6. Sportsbook create/bet/cashout/settle FT credit
  const mNew = await reqJson('/api/admin/sports/create', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ sport: 'Soccer', league: 'EPL', home: 'Saint George', away: 'Fasil Kenema' })
  });
  assert.equal(mNew.status, 200);
  const match = mNew.body.match;
  assert.equal(match.markets.length, 5); // 1, X, 2, O2.5, U2.5

  const sBetWin = await reqJson('/api/sports/bet', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ matchId: match.id, market: match.markets[0].label, stake: 50 })
  });
  assert.equal(sBetWin.status, 200);

  const sBetCash = await reqJson('/api/sports/bet', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ matchId: match.id, market: match.markets[1].label, stake: 30 })
  });
  assert.equal(sBetCash.status, 200);

  const cashOut = await reqJson('/api/sports/cashout', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ ticketId: sBetCash.body.ticket.id })
  });
  assert.equal(cashOut.status, 200);
  assert.ok(cashOut.body.payout > 0);
  const balBeforeSettle = cashOut.body.newBalance;

  const settle = await reqJson('/api/admin/sports/settle', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ matchId: match.id, homeScore: 3, awayScore: 1 })
  });
  assert.equal(settle.status, 200);
  assert.equal(settle.body.wonCount, 1);
  assert.equal(settle.body.settledCount, 1);
  assert.ok(settle.body.totalPayout > 50);

  const initAfter = await reqJson('/api/user/init', { headers: hU });
  assert.ok(Math.abs(initAfter.body.balance - (balBeforeSettle + settle.body.totalPayout)) < 0.02);

  // 7. Initial default 70% RTP across all casino games + Admin RTP & Bonus settings + cumulative gameStats
  const dash0 = await reqJson('/api/admin/master-dashboard', { headers: hA });
  assert.equal(dash0.status, 200);
  assert.equal(dash0.body.settings.targetRtp, 70);
  assert.equal(dash0.body.settings.kenoRtp, 70);
  assert.equal(dash0.body.settings.buffaloRtp, 70);
  const kPt = await reqJson('/api/keno/paytable');
  assert.equal(kPt.status, 200);
  assert.deepEqual(kPt.body.paytable['1'], [0, 3.5]);
  assert.deepEqual(kPt.body.paytable['2'], [0, 1, 10]);
  assert.deepEqual(kPt.body.paytable['3'], [0, 0, 2, 50]);

  const upSet = await reqJson('/api/admin/update-settings', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ targetRtp: 0.88, kenoRtp: 0.74, agentCommission: 0.03, welcomeBonus: 30, referralBonus: 75, cashbackPercent: 15, firstDepBonusPct: 20, firstDepBonusMin: 300, wagerReqMult: 50 })
  });
  assert.equal(upSet.status, 200);

  const dash = await reqJson('/api/admin/master-dashboard', { headers: hA });
  assert.equal(dash.status, 200);
  assert.equal(dash.body.settings.kenoRtp, 74);
  assert.equal(dash.body.settings.welcomeBonus, 30);
  assert.equal(dash.body.settings.referralBonus, 75);
  assert.equal(dash.body.settings.cashbackPercent, 15);
  assert.equal(dash.body.settings.firstDepBonusPct, 20);
  assert.equal(dash.body.settings.wagerReqMult, 50);
  const spStat = dash.body.gameStats.find(g => g.game === 'Sportsbook');
  assert.ok(spStat && spStat.bets >= 2 && spStat.targetRtp === 92);

  // 8. Chat send & read
  const cSend = await reqJson('/api/chat/send', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ message: 'Selam <img src=x onerror=alert(1)>' })
  });
  assert.equal(cSend.status, 200);
  const cList = await reqJson('/api/chat/messages');
  assert.equal(cList.status, 200);
  assert.ok(cList.body.messages.some(m => m.id === cSend.body.msg.id));

  // 9. Admin dashboard cache immediately reflects mutations without waiting TTL
  const top2 = await reqJson('/api/admin/topup', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ userId: init.body.userId, amount: 100 })
  });
  assert.equal(top2.status, 200);
  assert.equal(top2.body.bonusAwarded, 0); // not first deposit
  const dash2 = await reqJson('/api/admin/master-dashboard', { headers: hA });
  assert.equal(dash2.status, 200);
  const uAfter = dash2.body.users.find(u => u.id === init.body.userId);
  assert.ok(uAfter && uAfter.balance > dash.body.users.find(u => u.id === init.body.userId).balance);

  // 10. Withdrawal Agent PIN setup, login isolation & strictly withdrawal-only permissions
  const AGENT_PIN = 'agent7788';
  const pinSt0 = await reqJson('/api/agent/pin-status');
  assert.equal(pinSt0.status, 200);
  assert.equal(pinSt0.body.configured, false);

  const setupRes = await reqJson('/api/agent/setup-pin', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: AGENT_PIN })
  });
  assert.equal(setupRes.status, 200);

  const setupAgain = await reqJson('/api/agent/setup-pin', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: 'another99' })
  });
  assert.equal(setupAgain.status, 409);

  const agentLogin = await reqJson('/api/auth/admin-login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: AGENT_PIN, mode: 'agent', actor: 'Cashier1' })
  });
  assert.equal(agentLogin.status, 200);
  assert.equal(agentLogin.body.role, 'agent');

  const hAg = { 'Content-Type': 'application/json', 'x-agent-token': AGENT_PIN };

  // Reset launch DB + welcomeBonus=0 to verify end-to-end withdrawal approve & reject by Agent
  const rst = await reqJson('/api/admin/reset-launch-db', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ confirm: 'RESET 200K', vaultBalance: 200000 })
  });
  assert.equal(rst.status, 200);

  await reqJson('/api/admin/update-settings', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ welcomeBonus: 0 })
  });
  const uClean = await reqJson('/api/user/init', { headers: hU });
  assert.equal(uClean.body.balance, 0);

  // Deposit 250 (< 300 -> 0 bonus & 0 wager requirement), satisfy 5x deposit turnover (1250 ETB) via Sportsbook
  const topClean = await reqJson('/api/admin/topup', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ userId: uClean.body.userId, amount: 250 })
  });
  assert.equal(topClean.status, 200);
  assert.equal(topClean.body.bonusAwarded, 0);

  const m2 = await reqJson('/api/admin/sports/create', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ sport: 'Soccer', league: 'EPL', home: 'Adama', away: 'Bahir Dar' })
  });
  const sbClean = await reqJson('/api/sports/bet', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ matchId: m2.body.match.id, market: m2.body.match.markets[0].label, stake: 250 })
  });
  assert.equal(sbClean.status, 200);
  // Settle m2 win so balance grows above 500 ETB, then place 4 x 250 ETB bets + cashouts to exceed 1250 ETB (5x) turnover
  const m2Settle = await reqJson('/api/admin/sports/settle', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ matchId: m2.body.match.id, homeScore: 3, awayScore: 1 })
  });
  assert.equal(m2Settle.status, 200);
  const m3 = await reqJson('/api/admin/sports/create', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ sport: 'Soccer', league: 'EPL', home: 'Hawassa', away: 'Mekelle' })
  });
  let lastCleanBal = 0;
  for (let i = 0; i < 4; i++) {
    const sbStep = await reqJson('/api/sports/bet', {
      method: 'POST', headers: hU,
      body: JSON.stringify({ matchId: m3.body.match.id, market: m3.body.match.markets[0].label, stake: 250 })
    });
    assert.equal(sbStep.status, 200);
    const coClean = await reqJson('/api/sports/cashout', {
      method: 'POST', headers: hU,
      body: JSON.stringify({ ticketId: sbStep.body.ticket.id })
    });
    assert.equal(coClean.status, 200);
    lastCleanBal = coClean.body.newBalance;
  }
  assert.ok(lastCleanBal >= 250);

  const wd1 = await reqJson('/api/cashier/withdraw', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ amount: 100, accountNumber: '0911223344', method: 'Telebirr', firstName: 'Abebe' })
  });
  assert.equal(wd1.status, 200);
  assert.equal(wd1.body.recipientName, 'Abebe');

  const wdBlockedPending = await reqJson('/api/cashier/withdraw', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ amount: 100, accountNumber: '1000562339427', method: 'CBE', firstName: 'Abebe' })
  });
  assert.equal(wdBlockedPending.status, 400);
  assert.equal(wdBlockedPending.body.code, 'PENDING_WITHDRAWAL_EXISTS');

  const agQueue = await reqJson('/api/agent/withdrawals', { headers: hAg });
  assert.equal(agQueue.status, 200);
  assert.equal(agQueue.body.role, 'agent');
  assert.equal(agQueue.body.pendingWithdrawals.length, 1);
  assert.ok(agQueue.body.pendingWithdrawals.some(w => w.recipient_name === 'Abebe'));

  const agApprove = await reqJson('/api/agent/approve-withdrawal', {
    method: 'POST', headers: hAg,
    body: JSON.stringify({ txnId: wd1.body.txnId })
  });
  assert.equal(agApprove.status, 200);

  const wdLockedNameFail = await reqJson('/api/cashier/withdraw', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ amount: 100, accountNumber: '1000562339427', method: 'CBE', firstName: 'Kebede' })
  });
  assert.equal(wdLockedNameFail.status, 400);

  const wd2 = await reqJson('/api/cashier/withdraw', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ amount: 100, accountNumber: '1000562339427', method: 'CBE', firstName: 'Abebe' })
  });
  assert.equal(wd2.status, 200);

  const agReject = await reqJson('/api/agent/reject-withdrawal', {
    method: 'POST', headers: hAg,
    body: JSON.stringify({ txnId: wd2.body.txnId, reason: 'Invalid CBE account' })
  });
  assert.equal(agReject.status, 200);

  const uFinal = await reqJson('/api/user/init', { headers: hU });
  assert.ok(Math.abs(uFinal.body.balance - (lastCleanBal - 100)) < 0.02);

  // 11. Regression guard: cashback, lucky spin, adjustment & FDB inserts must populate net_amount
  const adjRes = await reqJson('/api/admin/adjust-balance', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ userId: uClean.body.userId, amount: 300, action: 'ADD', reason: 'net_amount check' })
  });
  assert.equal(adjRes.status, 200);

  const mLoss = await reqJson('/api/admin/sports/create', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ sport: 'Soccer', league: 'EPL', home: 'Hawassa', away: 'Dire Dawa' })
  });
  assert.equal(mLoss.status, 200);
  const sbLoss = await reqJson('/api/sports/bet', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ matchId: mLoss.body.match.id, market: mLoss.body.match.markets[0].label, stake: 350 })
  });
  assert.equal(sbLoss.status, 200);
  const settleLoss = await reqJson('/api/admin/sports/settle', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ matchId: mLoss.body.match.id, homeScore: 0, awayScore: 2 })
  });
  assert.equal(settleLoss.status, 200);

  const cbRes = await reqJson('/api/admin/distribute-cashback', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ percentage: 10, minLoss: 50 })
  });
  assert.equal(cbRes.status, 200);

  const dashFinal = await reqJson('/api/admin/master-dashboard', { headers: hA });
  assert.equal(dashFinal.status, 200);
  const cbTx = dashFinal.body.recentTransactions.find(t => t.type === 'BONUS' && t.method === 'Cashback');
  const adjTx = dashFinal.body.recentTransactions.find(t => t.type === 'ADJUSTMENT');
  assert.ok(cbTx && Number(cbTx.net_amount) === Number(cbTx.amount), 'Cashback transaction must populate net_amount');
  assert.ok(adjTx && Number(adjTx.net_amount) === 300, 'Adjustment transaction must populate net_amount');

  const serverSrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'server.js'), 'utf8');
  const inserts = [...serverSrc.matchAll(/INSERT INTO transactions\s*\(([^)]+)\)/gi)];
  assert.ok(inserts.length >= 9);
  for (const m of inserts) {
    assert.ok(/\bnet_amount\b/i.test(m[1]), `INSERT INTO transactions must include net_amount: ${m[0]}`);
  }

  for (const forbidden of [
    ['/api/admin/master-dashboard', 'GET'],
    ['/api/admin/users', 'GET'],
    ['/api/admin/approve-deposit', 'POST'],
    ['/api/admin/update-settings', 'POST'],
    ['/api/admin/reset-launch-db', 'POST']
  ]) {
    const blocked = await reqJson(forbidden[0], { method: forbidden[1], headers: { 'Content-Type': 'application/json', 'x-admin-token': AGENT_PIN }, body: forbidden[1] === 'POST' ? '{}' : undefined });
    assert.equal(blocked.status, 403, `Agent PIN must be denied access to ${forbidden[0]}`);
  }
});

test('HTTP integration: bonus-only requires 50x while depositor eats bonus first and clears 5 odds', async (t) => {
  const port = 3211;
  const base = `http://127.0.0.1:${port}`;
  const pin = 'testpin1234';
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(port), DATABASE_URL: '', BOT_TOKEN: '', ADMIN_PIN: pin },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  t.after(() => { try { child.kill('SIGTERM'); } catch (_) {} });

  let ready = false;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${base}/api/ping`);
      if (r.ok) { ready = true; break; }
    } catch (_) {}
    await new Promise(r => setTimeout(r, 150));
  }
  assert.equal(ready, true);

  const hU = { 'Content-Type': 'application/json', 'x-telegram-init-data': 'demo_session' };
  const hA = { 'Content-Type': 'application/json', 'x-admin-token': pin };
  const reqJson = async (p, opts = {}) => {
    const r = await fetch(`${base}${p}`, opts);
    return { status: r.status, body: await r.json() };
  };

  await reqJson('/api/user/init', { headers: hU });
  await reqJson('/api/admin/create-promo', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ code: 'BONUSTEST', bonusAmount: 150, maxUses: 5 })
  });
  await reqJson('/api/promo/redeem', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ code: 'BONUSTEST' })
  });

  // Bonus-only user (total_deposited = 0) MUST complete a first deposit before withdrawal
  const wdBonusOnly = await reqJson('/api/cashier/withdraw', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ amount: 100, accountNumber: '0911223344', method: 'Telebirr', firstName: 'Abebe' })
  });
  assert.equal(wdBonusOnly.status, 400);
  assert.equal(wdBonusOnly.body.code, 'FIRST_DEPOSIT_REQUIRED');
  assert.match(wdBonusOnly.body.message, /First deposit required/i);

  // Exact scenario: reset DB so demo_session starts fresh with 20 ETB welcome bonus, then deposits 100 ETB (120 ETB total, depositOddsLeft = 5)
  const rst2 = await reqJson('/api/admin/reset-launch-db', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ confirm: 'RESET 200K', vaultBalance: 200000 })
  });
  assert.equal(rst2.status, 200);

  const u2 = await reqJson('/api/user/init', { headers: hU });
  assert.equal(u2.body.balance, 20);
  const top2 = await reqJson('/api/admin/topup', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ userId: u2.body.userId, amount: 100 })
  });
  assert.equal(top2.status, 200);
  assert.equal(top2.body.newBalance, 120);

  // Before playing 5 odds: blocked by 5-odd rule
  const wdBefore = await reqJson('/api/cashier/withdraw', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ amount: 100, accountNumber: '0911223344', method: 'Telebirr', firstName: 'Abebe' })
  });
  assert.equal(wdBefore.status, 400);
  assert.match(wdBefore.body.message, /5 odds/i);

  // Play 5 rounds x 4 ETB = 20 ETB total (consumes all 20 ETB bonus FIRST & clears 5 odds without needing 500 ETB turnover)
  for (let i = 0; i < 5; i++) {
    const spin = await reqJson('/api/games/plinko/play', {
      method: 'POST', headers: hU,
      body: JSON.stringify({ betAmount: 4, clientData: { risk: 'low', ballCount: 1 } })
    });
    assert.equal(spin.status, 200);
  }
  const st2 = await reqJson('/api/bonus/status', { headers: hU });
  assert.equal(st2.body.bonusBalance, 0);
  assert.equal(st2.body.lockedBonusBalance, 0);
  assert.equal(st2.body.depositOddsLeft, 0);
  assert.ok(st2.body.withdrawableBalance >= 100);

  const wdAfter = await reqJson('/api/cashier/withdraw', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ amount: 100, accountNumber: '0911223344', method: 'Telebirr', firstName: 'Abebe' })
  });
  assert.equal(wdAfter.status, 200);
  assert.equal(wdAfter.body.success, true);
});

test('HTTP integration: VIP ranks & rewards, Chat Rain drops/claims, ClassicKeno feed dedup, and canonical Net Held finance report', async (t) => {
  const port = 3212;
  const base = `http://127.0.0.1:${port}`;
  const pin = 'testpin1234';
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(port), DATABASE_URL: '', BOT_TOKEN: '', ADMIN_PIN: pin, CHAT_RAIN_AUTO: '0' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  t.after(() => { try { child.kill('SIGTERM'); } catch (_) {} });

  let ready = false;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${base}/api/ping`);
      if (r.ok) { ready = true; break; }
    } catch (_) {}
    await new Promise(r => setTimeout(r, 150));
  }
  assert.equal(ready, true);

  const hU = { 'Content-Type': 'application/json', 'x-telegram-init-data': 'demo_session' };
  const hA = { 'Content-Type': 'application/json', 'x-admin-token': pin };
  const reqJson = async (p, opts = {}) => {
    const r = await fetch(`${base}${p}`, opts);
    return { status: r.status, body: await r.json() };
  };

  // 1. VIP Rank status (Bronze initially -> Silver after 5,000+ wagered -> Claim +25 ETB rank reward once)
  const uInit = await reqJson('/api/user/init', { headers: hU });
  assert.equal(uInit.status, 200);
  assert.equal(uInit.body.vip.tier, 'Bronze');
  assert.equal(uInit.body.vip.cashbackPercent, 10);

  await reqJson('/api/admin/topup', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ userId: uInit.body.userId, amount: 6000 })
  });
  for (let i = 0; i < 6; i++) {
    const bet = await reqJson('/api/bet/play', {
      method: 'POST', headers: hU,
      body: JSON.stringify({ gameName: 'PlinkoX', betAmount: 1000, clientData: { risk: 'low', ballCount: 1 } })
    });
    assert.equal(bet.status, 200);
  }

  const bonusAfter = await reqJson('/api/bonus/status', { headers: hU });
  assert.equal(bonusAfter.status, 200);
  assert.equal(bonusAfter.body.vip.tier, 'Silver');
  assert.equal(bonusAfter.body.vip.cashbackPercent, 12);
  assert.equal(bonusAfter.body.vip.canClaimReward, true);
  assert.equal(bonusAfter.body.vip.totalClaimableBonus, 25);

  const vipClaim1 = await reqJson('/api/bonus/claim-vip-reward', { method: 'POST', headers: hU, body: '{}' });
  assert.equal(vipClaim1.status, 200);
  assert.equal(vipClaim1.body.amount, 25);
  assert.deepEqual(vipClaim1.body.newlyClaimedTiers, ['Silver']);

  const vipClaim2 = await reqJson('/api/bonus/claim-vip-reward', { method: 'POST', headers: hU, body: '{}' });
  assert.equal(vipClaim2.status, 400);

  // 2. Chat Rain validation (reject <10 or >20 winners), launch drop, claim free bet, prevent duplicate claim
  const badRain = await reqJson('/api/admin/chat/rain', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ amountPerWinner: 10, maxWinners: 5, note: 'Too few winners' })
  });
  assert.equal(badRain.status, 400);

  const okRain = await reqJson('/api/admin/chat/rain', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ amountPerWinner: 15, maxWinners: 12, durationMinutes: 10, note: 'Evening Rain' })
  });
  assert.equal(okRain.status, 200);
  const rainId = okRain.body.rain.rainId;

  const chatList = await reqJson('/api/chat/messages', { headers: hU });
  assert.equal(chatList.status, 200);
  assert.equal(chatList.body.activeRains.length, 1);
  assert.equal(chatList.body.activeRains[0].canClaim, true);

  const rainClaim1 = await reqJson('/api/chat/rain/claim', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ rainId })
  });
  assert.equal(rainClaim1.status, 200);
  assert.equal(rainClaim1.body.amount, 15);
  assert.equal(rainClaim1.body.rain.claimedCount, 1);
  assert.equal(rainClaim1.body.rain.remainingSlots, 11);

  const rainClaimDup = await reqJson('/api/chat/rain/claim', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ rainId })
  });
  assert.equal(rainClaimDup.status, 409);

  // 3. ClassicKeno public feed returns at most 1 entry per player (no stacked duplicate rows)
  const feedCk = await reqJson('/api/public/feed?game=ClassicKeno');
  assert.equal(feedCk.status, 200);
  const handles = feedCk.body.wins.map(w => w.user);
  assert.equal(handles.length, new Set(handles).size, 'Public feed must not stack multiple rows for the same player');

  // 4. Finance report returns systemSummary + Owner deposit reconciliation without truncation
  const fin = await reqJson('/api/admin/finance-report', { headers: hA });
  assert.equal(fin.status, 200);
  assert.ok(fin.body.systemSummary);
  assert.equal(fin.body.systemSummary.totalDepositsAmount, 6000);
  assert.equal(fin.body.systemSummary.netSystemCash, 6000);
  const ownerRow = fin.body.agentSummary.find(a => a.agent === 'Owner');
  assert.ok(ownerRow);
  assert.equal(ownerRow.depositsAmount, 6000);
  assert.equal(ownerRow.netCashHeld, 6000);

  // 5. One-time withdrawal profile lock (Full Name + Telebirr + CBE) enforced on server
  const profSave = await reqJson('/api/cashier/withdraw-profile', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ method: 'Telebirr', fullName: 'Abebe Bikila', accountNumber: '+251911223344' })
  });
  assert.equal(profSave.status, 200);
  assert.equal(profSave.body.withdrawFullName, 'Abebe Bikila');
  assert.equal(profSave.body.withdrawTelebirr, '0911223344');

  const uInitLocked = await reqJson('/api/user/init', { headers: hU });
  assert.equal(uInitLocked.body.withdrawFullName, 'Abebe Bikila');
  assert.equal(uInitLocked.body.withdrawTelebirr, '0911223344');

  // Cannot edit Full Name or Telebirr via withdraw
  const wdEditName = await reqJson('/api/cashier/withdraw', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ amount: 100, method: 'Telebirr', fullName: 'Different Name', accountNumber: '0911223344' })
  });
  assert.equal(wdEditName.status, 400);
  assert.equal(wdEditName.body.code, 'FULL_NAME_LOCKED');

  const wdEditAcc = await reqJson('/api/cashier/withdraw', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ amount: 100, method: 'Telebirr', fullName: 'Abebe Bikila', accountNumber: '0999887766' })
  });
  assert.equal(wdEditAcc.status, 400);
  assert.equal(wdEditAcc.body.code, 'WITHDRAW_ACCOUNT_LOCKED');

  // Valid withdrawal using saved default succeeds
  const wdOkDefault = await reqJson('/api/cashier/withdraw', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ amount: 100, method: 'Telebirr', fullName: 'Abebe Bikila', accountNumber: '0911223344' })
  });
  assert.equal(wdOkDefault.status, 200);
  assert.equal(wdOkDefault.body.recipientName, 'Abebe Bikila');

  // Adding CBE default once succeeds, then changing CBE fails
  const profCbe = await reqJson('/api/cashier/withdraw-profile', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ method: 'CBE', fullName: 'Abebe Bikila', accountNumber: '1000562339427' })
  });
  assert.equal(profCbe.status, 200);
  assert.equal(profCbe.body.withdrawCbe, '1000562339427');

  const profCbeEdit = await reqJson('/api/cashier/withdraw-profile', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ method: 'CBE', fullName: 'Abebe Bikila', accountNumber: '1000999888777' })
  });
  assert.equal(profCbeEdit.status, 400);
  assert.equal(profCbeEdit.body.code, 'WITHDRAW_ACCOUNT_LOCKED');

  // 6. Keno 20% RTP setting + >150 ETB high-balance account suppression via HTTP
  const set20 = await reqJson('/api/admin/update-settings', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ kenoRtp: 0.20, kenoLimiterEnabled: true })
  });
  assert.equal(set20.status, 200);
  for (let i = 0; i < 12; i++) {
    const kb = await reqJson('/api/bet/play', {
      method: 'POST', headers: hU,
      body: JSON.stringify({ gameName: 'KenoFast', betAmount: 10, clientData: { picks: [2, 14, 29, 55] } })
    });
    assert.equal(kb.status, 200);
    // uInitLocked balance is > 250 ETB -> high-balance rule guarantees no big payouts
    assert.equal(kb.body.payout, 0);
  }

  // 7. Admin Live Chat Open/Close Toggle + Multi-Name Messenger + Presets + Clear
  const closeChat = await reqJson('/api/admin/chat/toggle', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ enabled: false })
  });
  assert.equal(closeChat.status, 200);
  assert.equal(closeChat.body.chatEnabled, false);

  const pubCfgClosed = await reqJson('/api/public/config');
  assert.equal(pubCfgClosed.status, 200);
  assert.equal(pubCfgClosed.body.chatEnabled, false);

  const playerBlockedChat = await reqJson('/api/chat/send', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ message: 'Should fail while closed' })
  });
  assert.equal(playerBlockedChat.status, 403);

  // Admin can write under multiple switched names even when player chat is paused
  const admMsg1 = await reqJson('/api/admin/chat/send', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ senderName: 'HuluBet Official', message: 'Maintenance notice' })
  });
  assert.equal(admMsg1.status, 200);
  assert.equal(admMsg1.body.msg.username, 'HuluBet Official');
  assert.ok(String(admMsg1.body.msg.userId).startsWith('adm_'));

  const admMsg2 = await reqJson('/api/admin/chat/send', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ senderName: 'Dawit K.', message: 'Excited for next round!' })
  });
  assert.equal(admMsg2.status, 200);
  assert.equal(admMsg2.body.msg.username, 'Dawit K.');
  assert.notEqual(admMsg2.body.msg.userId, admMsg1.body.msg.userId);

  const savePresets = await reqJson('/api/admin/chat/presets', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ presets: ['HuluBet Official', 'Dawit K.', 'Tigist M.'] })
  });
  assert.equal(savePresets.status, 200);
  assert.deepEqual(savePresets.body.presets, ['HuluBet Official', 'Dawit K.', 'Tigist M.']);

  const admFeed = await reqJson('/api/admin/chat/messages', { headers: hA });
  assert.equal(admFeed.status, 200);
  assert.equal(admFeed.body.chatEnabled, false);
  assert.deepEqual(admFeed.body.presets, ['HuluBet Official', 'Dawit K.', 'Tigist M.']);
  assert.ok(admFeed.body.messages.some(m => m.username === 'Dawit K.' && m.message === 'Excited for next round!'));

  // Re-open chat via update-settings & verify player can send again
  const openViaSettings = await reqJson('/api/admin/update-settings', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ chatEnabled: true })
  });
  assert.equal(openViaSettings.status, 200);

  const playerOpenChat = await reqJson('/api/chat/send', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ message: 'Chat is back open!' })
  });
  assert.equal(playerOpenChat.status, 200);

  const clearChat = await reqJson('/api/admin/chat/clear', {
    method: 'POST', headers: hA,
    body: JSON.stringify({})
  });
  assert.equal(clearChat.status, 200);

  const afterClearFeed = await reqJson('/api/chat/messages');
  assert.equal(afterClearFeed.status, 200);
  assert.equal(afterClearFeed.body.chatEnabled, true);
  assert.equal(afterClearFeed.body.messages.length, 0);

  // 8. Tournament & Daily Missions removed (410), Auto Rain disabled (Admin-only), VIP Mystery Box remains active
  const cfg8 = await reqJson('/api/public/config');
  assert.equal(cfg8.status, 200);
  assert.equal(cfg8.body.tournament, undefined);
  assert.equal(typeof cfg8.body.vipBoxRtp, 'number');

  const dash8 = await reqJson('/api/admin/master-dashboard', { headers: hA });
  assert.equal(dash8.status, 200);
  assert.equal(dash8.body.tournament, undefined);

  // Admin adjusts VIP Mystery Box RTP (rejects out of 50-85% bounds, accepts 75%)
  const badVboxRtp = await reqJson('/api/admin/update-settings', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ vipBoxRtp: 0.95 })
  });
  assert.equal(badVboxRtp.status, 400);
  const okVboxRtp = await reqJson('/api/admin/update-settings', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ vipBoxRtp: 0.75 })
  });
  assert.equal(okVboxRtp.status, 200);

  // Removed Tournament & Daily Missions endpoints all return HTTP 410
  const [tState, mStatus, mClaim, admTGet, admTCfg, admTSettle] = await Promise.all([
    reqJson('/api/tournament/state', { headers: hU }),
    reqJson('/api/missions/status', { headers: hU }),
    reqJson('/api/missions/claim', { method: 'POST', headers: hU, body: JSON.stringify({ missionId: 'deposit_today' }) }),
    reqJson('/api/admin/tournament', { headers: hA }),
    reqJson('/api/admin/tournament/config', { method: 'POST', headers: hA, body: JSON.stringify({ prizePool: 5000 }) }),
    reqJson('/api/admin/tournament/settle', { method: 'POST', headers: hA, body: JSON.stringify({}) })
  ]);
  for (const resp of [tState, mStatus, mClaim, admTGet, admTCfg, admTSettle]) {
    assert.equal(resp.status, 410);
    assert.equal(resp.body.success, false);
  }

  // Ensure no automatic hourly Chat Rain drops were created without explicit CHAT_RAIN_AUTO=1
  const admRains = await reqJson('/api/admin/chat/rain', { headers: hA });
  assert.equal(admRains.status, 200);
  assert.ok(Array.isArray(admRains.body.rains));
  assert.equal(admRains.body.rains.some(r => r.createdBy === 'Hourly Auto'), false);

  // VIP Mystery Box (25 ETB) & Slot777 round (100 ETB) continue to work normally
  const vboxRes = await reqJson('/api/bonus/vip-box', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ tierCost: 25 })
  });
  assert.equal(vboxRes.status, 200);
  assert.equal(vboxRes.body.tierCost, 25);

  const slotBet = await reqJson('/api/bet/play', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ gameName: 'Slot777', betAmount: 100 })
  });
  assert.equal(slotBet.status, 200);

  // 9. Zero-terminal DB Migration admin endpoints: auth gate, masked status, mode/env validation
  const migUnauth = await reqJson('/api/admin/db-migration/status');
  assert.equal(migUnauth.status, 403);

  const migStatus = await reqJson('/api/admin/db-migration/status', { headers: hA });
  assert.equal(migStatus.status, 200);
  assert.equal(migStatus.body.success, true);
  assert.equal(typeof migStatus.body.canRun, 'boolean');
  assert.equal(migStatus.body.canRun, false); // SOURCE_DATABASE_URL & DATABASE_URL unset in mock server
  assert.equal(migStatus.body.source.configured, false);

  const migBadMode = await reqJson('/api/admin/db-migration/run', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ mode: 'drop_all' })
  });
  assert.equal(migBadMode.status, 400);

  const migNoEnv = await reqJson('/api/admin/db-migration/run', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ mode: 'full' })
  });
  assert.equal(migNoEnv.status, 400);
  assert.match(String(migNoEnv.body.message || ''), /SOURCE_DATABASE_URL/i);
});
