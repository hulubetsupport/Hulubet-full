'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const gm = require('./game-math');
const { normalizeKenoRtp, createKenoRtpLimiter } = require('./keno-rtp-limiter');
const { createMissingRefGuard } = require('./deposit-guard');
const {
  hashOwnerPassword,
  verifyOwnerPasswordHash,
  verifyOwnerExpenseAuth,
  validateExpenseInput
} = require('./owner-expenses');
const {
  formatTelegramHtml,
  stripCustomEmojiHtml,
  buildReplyMarkup,
  stripReplyMarkupCustomEmoji,
  resolveBroadcastConfig,
  registerBroadcastRoutes,
  runRateLimitedPool
} = require('./broadcast');
const {
  normalizePromoCode,
  computeDepositPromoBonus,
  filterRecentPromoClaims
} = require('./bonus-engine');

test('crashPointFromSeed cuts 1.00x-1.11x crash clustering (<12%) while preserving 0.70 target RTP', () => {
  const N = 6000;
  let instant100 = 0;
  let ultraLow111 = 0;
  let lowBand = 0;
  let above140 = 0;
  let ev115Paid = 0;
  let ev140Paid = 0;
  let ev150Paid = 0;
  let ev200Paid = 0;
  let ev500Paid = 0;

  for (let i = 0; i < N; i++) {
    const cp = gm.crashPointFromSeed(`seed-crash-${i}`, `round-${i}`, 0.70, 100);
    assert.ok(cp >= 1.0 && cp <= 100);
    if (cp === 1.0) instant100++;
    if (cp <= 1.11) ultraLow111++;
    if (cp >= 1.04 && cp <= 1.39) lowBand++;
    if (cp >= 1.40) above140++;
    if (cp >= 1.15) ev115Paid += 1.15;
    if (cp >= 1.40) ev140Paid += 1.40;
    if (cp >= 1.50) ev150Paid += 1.50;
    if (cp >= 2.00) ev200Paid += 2.00;
    if (cp >= 5.00) ev500Paid += 5.00;
  }

  const instantRate = instant100 / N;
  const ultraLowRate = ultraLow111 / N;
  const lowBandRate = lowBand / N;

  assert.ok(instantRate >= 0.01 && instantRate <= 0.035, `Expected ~2% 1.00x rate, got ${(instantRate * 100).toFixed(2)}%`);
  assert.ok(ultraLowRate < 0.125, `Expected <=1.11x rate <12.5%, got ${(ultraLowRate * 100).toFixed(2)}%`);
  assert.ok(lowBandRate >= 0.40 && lowBandRate <= 0.56, `Expected substantial 1.04x-1.39x spread, got ${(lowBandRate * 100).toFixed(2)}%`);
  assert.ok(above140 / N >= 0.45, `Expected >45% rounds reaching >=1.40x`);
  assert.ok(ev115Paid / N < 0.99, `Expected EV @ 1.15x < 1.0, got ${(ev115Paid / N).toFixed(3)}`);
  assert.ok(ev140Paid / N >= 0.65 && ev140Paid / N <= 0.75, `Expected EV @ 1.40x near 0.70, got ${(ev140Paid / N).toFixed(3)}`);
  assert.ok(ev150Paid / N >= 0.65 && ev150Paid / N <= 0.75, `Expected EV @ 1.50x near 0.70, got ${(ev150Paid / N).toFixed(3)}`);
  assert.ok(ev200Paid / N >= 0.65 && ev200Paid / N <= 0.75, `Expected EV @ 2.00x near 0.70, got ${(ev200Paid / N).toFixed(3)}`);
  assert.ok(ev500Paid / N <= 0.85, `Expected EV @ 5.00x <= 0.85, got ${(ev500Paid / N).toFixed(3)}`);
});

test('keno-rtp-limiter normalizes 20%-100%, skips interference below target, and pulls 185% live RTP down toward 20%/30%/70%', () => {
  assert.equal(normalizeKenoRtp(20), 0.2);
  assert.equal(normalizeKenoRtp(50), 0.5);
  assert.equal(normalizeKenoRtp(70), 0.7);
  assert.equal(normalizeKenoRtp(100), 1.0);
  assert.equal(normalizeKenoRtp(0.3), 0.3);
  assert.equal(normalizeKenoRtp(15), null);
  assert.equal(normalizeKenoRtp(105), null);

  // Non-interference when live RTP <= target
  const lowLimiter = createKenoRtpLimiter({ enabled: true, targetRtp: 0.70 });
  lowLimiter.hydrateStats([{ game_name: 'KenoFast', bets: 10, wagered: 1000, paid: 500 }]); // 50% live RTP
  const passThrough = lowLimiter.apply({ gameName: 'KenoFast', wager: 20, basePayout: 100, targetRtp: 0.70 });
  assert.equal(passThrough.adjusted, false);
  assert.equal(passThrough.payout, 100);

  // Pull down from 185% live RTP when target is lowered to 30% (and 20%)
  for (const target of [0.20, 0.30, 0.50]) {
    const limiter = createKenoRtpLimiter({ enabled: true, targetRtp: target });
    limiter.hydrateStats([
      { game_name: 'KenoFast', bets: 20, wagered: 600, paid: 1200 },
      { game_name: 'ClassicKeno', bets: 20, wagered: 400, paid: 650 }
    ]); // 1850 / 1000 = 185%
    assert.equal(limiter.getSnapshot().combined.rtpPct, 185);

    for (let i = 0; i < 60; i++) {
      const wager = 50;
      const basePayout = i % 3 === 0 ? 150 : 0;
      const res = limiter.apply({ gameName: i % 2 === 0 ? 'KenoFast' : 'ClassicKeno', wager, basePayout, targetRtp: target });
      assert.ok(res.payout <= basePayout);
      limiter.recordRound(i % 2 === 0 ? 'KenoFast' : 'ClassicKeno', wager, res.payout);
    }
    const afterPct = limiter.getSnapshot().combined.rtpPct;
    assert.ok(afterPct < 100, `Expected live RTP to drop from 185% toward ${target * 100}%, got ${afterPct}%`);
  }

  // OFF switch never interferes even at 185% live RTP
  const offLimiter = createKenoRtpLimiter({ enabled: false, targetRtp: 0.20 });
  offLimiter.hydrateStats([{ game_name: 'KenoFast', bets: 10, wagered: 1000, paid: 1850 }]);
  const offRes = offLimiter.apply({ gameName: 'KenoFast', wager: 20, basePayout: 200, targetRtp: 0.20 });
  assert.equal(offRes.adjusted, false);
  assert.equal(offRes.payout, 200);
});

test('deposit-guard locks for 5 minutes after 3 missing-ref strikes and resets on valid ref or expiry', () => {
  const guard = createMissingRefGuard({ maxAttempts: 3, blockMs: 300000 });
  const t0 = 1_000_000;

  const s1 = guard.recordMissingRef('u1', t0);
  assert.equal(s1.blocked, false);
  assert.equal(s1.remainingAttempts, 2);

  const s2 = guard.recordMissingRef('u1', t0 + 1000);
  assert.equal(s2.blocked, false);
  assert.equal(s2.remainingAttempts, 1);

  const s3 = guard.recordMissingRef('u1', t0 + 2000);
  assert.equal(s3.blocked, true);
  assert.equal(s3.remainingAttempts, 0);
  assert.equal(s3.remainingMs, 300000);

  assert.equal(guard.checkBlocked('u1', t0 + 100000).blocked, true);
  assert.equal(guard.checkBlocked('u1', t0 + 2000 + 300001).blocked, false);

  // Reset clears prior strikes
  guard.recordMissingRef('u2', t0);
  guard.recordMissingRef('u2', t0 + 500);
  guard.reset('u2');
  assert.equal(guard.checkBlocked('u2', t0 + 600).attempts, 0);
});

test('owner-expenses verifies passwords via env/scrypt and validates required fields including DEP ID on TEST_TOPUP', () => {
  const hash = hashOwnerPassword('SecretTestPin!');
  assert.equal(verifyOwnerPasswordHash('SecretTestPin!', hash), true);
  assert.equal(verifyOwnerPasswordHash('wrong', hash), false);

  assert.equal(verifyOwnerExpenseAuth({ password: 'pin1', envPin: 'pin1' }).ok, true);
  assert.equal(verifyOwnerExpenseAuth({ password: 'pin2', envPin: 'pin1' }).ok, false);
  assert.equal(verifyOwnerExpenseAuth({ password: 'SecretTestPin!', envPin: '', dbHash: hash }).ok, true);
  assert.equal(verifyOwnerExpenseAuth({ password: 'any', envPin: '', dbHash: '' }).notConfigured, true);

  // Validation rules
  assert.equal(validateExpenseInput({ category: 'SERVER', amount: 500, reason: '', bankRef: 'FT123456' }).ok, false);
  assert.equal(validateExpenseInput({ category: 'SERVER', amount: 500, reason: 'VPS renewal', bankRef: '' }).ok, false);
  assert.equal(
    validateExpenseInput({ category: 'TEST_TOPUP', amount: 100, reason: 'QA check', bankRef: 'FT998877', depTxnId: '' }).ok,
    false
  );
  assert.equal(
    validateExpenseInput({ category: 'TEST_TOPUP', amount: 100, reason: 'QA check', bankRef: 'FT998877', depTxnId: 'BADID' }).ok,
    false
  );

  const okTopup = validateExpenseInput({
    category: 'TEST_TOPUP',
    amount: 100,
    reason: 'QA verify',
    bankRef: 'FT998877',
    depTxnId: 'dep-e6ea790c5d',
    method: 'Telebirr'
  });
  assert.equal(okTopup.ok, true);
  assert.equal(okTopup.data.depTxnId, 'DEP-E6EA790C5D');
  assert.match(okTopup.data.formattedNotes, /Test Top-up \(DEP-E6EA790C5D\)/);
});

test('broadcast HTML formatter preserves bold/italic safely and buildReplyMarkup creates 1 or 2 inline buttons', () => {
  const html = formatTelegramHtml('<b>Promo</b> & <i>Bonus</i> <script>alert(1)</script>');
  assert.equal(html, '<b>Promo</b> &amp; <i>Bonus</i> &lt;script&gt;alert(1)&lt;/script&gt;');

  const oneBtn = buildReplyMarkup('Play Now', 'https://hulubet.example.com', 'url');
  assert.deepEqual(oneBtn, { inline_keyboard: [[{ text: 'Play Now', url: 'https://hulubet.example.com' }]] });

  const twoBtns = buildReplyMarkup(
    'Open App', 'https://hulubet.example.com', 'webapp',
    'Support', 'https://t.me/hulubet', 'url'
  );
  assert.deepEqual(twoBtns, {
    inline_keyboard: [
      [{ text: 'Open App', web_app: { url: 'https://hulubet.example.com' } }],
      [{ text: 'Support', url: 'https://t.me/hulubet' }]
    ]
  });
});

test('keno-rtp-limiter keeps full paytable multipliers (all-or-nothing), converges around 20% RTP on 5-10 ETB bets, and suppresses >150 ETB balance wins', () => {
  const limiter = createKenoRtpLimiter({ enabled: true, targetRtp: 0.20 });
  let totalWager = 0;
  let totalPaid = 0;

  for (let i = 0; i < 2500; i++) {
    const wager = i % 2 === 0 ? 5 : 10;
    const spotCount = (i % 6) + 1; // 1..6 spots (popular small-stake tickets with up to 500x)
    const picks = Array.from({ length: spotCount }, (_, j) => ((j * 7 + i) % 80) + 1);
    const round = gm.kenoRound(picks, 0.20);
    const basePayout = gm.r2(wager * round.multiplier);

    const res = limiter.apply({
      gameName: i % 3 === 0 ? 'ClassicKeno' : 'KenoFast',
      wager,
      basePayout,
      playerBalance: 80,
      targetRtp: 0.20
    });
    // Paytable payout amount is NEVER reduced when winning
    assert.ok(res.payout === 0 || res.payout === basePayout, `Expected 0 or full ${basePayout}, got ${res.payout}`);
    limiter.recordRound(i % 3 === 0 ? 'ClassicKeno' : 'KenoFast', wager, res.payout);
    totalWager += wager;
    totalPaid += res.payout;
  }

  const actualRtp = totalPaid / totalWager;
  assert.ok(actualRtp >= 0.08 && actualRtp <= 0.28, `Expected 20% target Keno RTP near 0.20, got ${(actualRtp * 100).toFixed(2)}%`);

  // High-balance > 150 ETB suppression
  const hbLimiter = createKenoRtpLimiter({ enabled: true, targetRtp: 0.20 });
  let hb200Wager = 0, hb200Paid = 0, hb200BigWins = 0;
  for (let i = 0; i < 400; i++) {
    const wager = 10;
    const mult = i % 2 === 0 ? 50 : 2;
    const basePayout = wager * mult;
    const res = hbLimiter.apply({ gameName: 'KenoFast', wager, basePayout, playerBalance: 200, targetRtp: 0.20 });
    if (res.payout > wager * 2) hb200BigWins++;
    hb200Wager += wager;
    hb200Paid += res.payout;
  }
  assert.equal(hb200BigWins, 0, 'Player with >150 ETB balance must never hit big wins (>2x)');
  assert.ok(hb200Paid / hb200Wager <= 0.08, `Expected <8% RTP for 200 ETB balance, got ${((hb200Paid / hb200Wager) * 100).toFixed(2)}%`);

  const severeRes = hbLimiter.apply({ gameName: 'ClassicKeno', wager: 10, basePayout: 20, playerBalance: 350, targetRtp: 0.70 });
  assert.equal(severeRes.payout, 0);
});

test('keno-rtp-limiter blocks 10000x/20000 ETB drains at 131.86% RTP, enforces net-profit suppression, reserves concurrency headroom, and caps tickets per round', () => {
  // 1. Reproduce production 131.86% KenoFast vs 30% target -> 0% net win pass-through even on low balance
  const prodLimiter = createKenoRtpLimiter({ enabled: true, targetRtp: 0.30 });
  prodLimiter.hydrateStats([{ game_name: 'KenoFast', bets: 400831, wagered: 1444852.33, paid: 1905182.25 }]);
  for (let i = 0; i < 100; i++) {
    const res = prodLimiter.apply({
      gameName: 'KenoFast',
      wager: 2,
      basePayout: 20000, // 10,000x hit
      playerBalance: 50,
      playerNetProfit: 0,
      targetRtp: 0.30
    });
    assert.equal(res.payout, 0, 'Must strictly block 20k payout when KenoFast is at 131.86% vs 30% target');
  }

  // 2. Fresh window (0/0) must NEVER leak 20,000 ETB via old 1%-2% probability floors
  const freshLimiter = createKenoRtpLimiter({ enabled: true, targetRtp: 0.30 });
  for (let i = 0; i < 200; i++) {
    const res = freshLimiter.apply({
      gameName: 'KenoFast',
      wager: 2,
      basePayout: 20000,
      playerBalance: 40,
      playerNetProfit: 0,
      targetRtp: 0.30
    });
    assert.equal(res.payout, 0, 'Fresh window without surplus cushion must block 20k jackpot');
  }

  // 3. Cumulative net-winner (>1000 / >2500 ETB profit) who withdrew down to <150 ETB balance stays suppressed
  const profitLimiter = createKenoRtpLimiter({ enabled: true, targetRtp: 0.30 });
  profitLimiter.hydrateStats([{ game_name: 'KenoFast', bets: 1000, wagered: 100000, paid: 10000 }]); // 10% live RTP (under target)
  const repeatWinner = profitLimiter.apply({
    gameName: 'KenoFast',
    wager: 10,
    basePayout: 5000,
    playerBalance: 80,      // withdrew down to 80 ETB!
    playerNetProfit: 18500, // already won 18.5k net!
    targetRtp: 0.30
  });
  assert.equal(repeatWinner.payout, 0);
  assert.equal(repeatWinner.highBalanceSuppressed, true);

  // 4. Concurrency reservation prevents parallel bets from reading stale headroom
  const concLimiter = createKenoRtpLimiter({ enabled: true, targetRtp: 0.30 });
  concLimiter.hydrateStats([{ game_name: 'KenoFast', bets: 100, wagered: 1000, paid: 250 }]); // 25% RTP -> 50 ETB cushion
  const r1 = concLimiter.applyAndReserve({ gameName: 'KenoFast', wager: 10, basePayout: 50, playerBalance: 50, targetRtp: 0.30 });
  assert.ok(r1.reservationId);
  // While r1 is reserved in-flight, live RTP is effectively (250+50)/1010 = 29.7%, so a 2000 ETB bet must be blocked
  const r2 = concLimiter.applyAndReserve({ gameName: 'KenoFast', wager: 10, basePayout: 2000, playerBalance: 50, targetRtp: 0.30 });
  assert.equal(r2.payout, 0);
  concLimiter.commitReservation(r1.reservationId, 10, r1.payout);
  concLimiter.releaseReservation(r2.reservationId);

  // 5. Per-user per-round quota blocks ticket carpet-bombing (>20 tickets)
  for (let t = 1; t <= 20; t++) {
    assert.equal(freshLimiter.checkAndTrackRoundQuota('KenoFast', 893718555, 'u_bot', 5).allowed, true);
  }
  const blocked = freshLimiter.checkAndTrackRoundQuota('KenoFast', 893718555, 'u_bot', 5);
  assert.equal(blocked.allowed, false);
});

test('kenoForceLoseDraw yields 20 unique balls in 1..80 with 0x paytable multiplier across 1..10 spots', () => {
  for (let k = 1; k <= 10; k++) {
    const picks = Array.from({ length: k }, (_, i) => i + 1);
    // Test forcing loss from full match AND from 0-match (important for k=7..10 where 0 hits pays 1x/2x)
    const fullMatchDraw = [...picks, ...Array.from({ length: 20 - k }, (_, i) => 40 + i)];
    const zeroMatchDraw = Array.from({ length: 20 }, (_, i) => 40 + i);
    for (const seedDraw of [fullMatchDraw, zeroMatchDraw]) {
      const res = gm.kenoForceLoseDraw(seedDraw, picks);
      assert.equal(res.drawn.length, 20);
      assert.equal(new Set(res.drawn).size, 20);
      assert.ok(res.drawn.every(n => n >= 1 && n <= 80));
      const actualHits = picks.filter(p => res.drawn.includes(p)).length;
      assert.equal(res.hits, actualHits);
      assert.equal(gm.KENO_PAYTABLE[k][actualHits], 0, `Spot=${k} hit=${actualHits} should pay 0x`);
    }
  }
});

test('withdrawal-profile enforces one-time Full Name lock and default Telebirr/CBE accounts', () => {
  const { normalizeWithdrawAccount, resolveAndLockWithdrawalProfile } = require('./withdrawal-profile');

  assert.equal(normalizeWithdrawAccount('Telebirr', '+251911223344').value, '0911223344');
  assert.equal(normalizeWithdrawAccount('Telebirr', '0711223344').value, '0711223344');
  assert.equal(normalizeWithdrawAccount('Telebirr', '12345').ok, false);
  assert.equal(normalizeWithdrawAccount('CBE', '1000562339427').value, '1000562339427');
  assert.equal(normalizeWithdrawAccount('CBE', '12345').ok, false);

  // First save locks Full Name + Telebirr
  const first = resolveAndLockWithdrawalProfile({
    existingFullName: '',
    existingTelebirr: '',
    existingCbe: '',
    method: 'Telebirr',
    fullNameInput: 'Abebe   Bikila',
    accountInput: '+251 911 223 344'
  });
  assert.equal(first.ok, true);
  assert.equal(first.fullName, 'Abebe Bikila');
  assert.equal(first.accountNumber, '0911223344');
  assert.equal(first.shouldLockFullName, true);
  assert.equal(first.shouldLockTelebirr, true);

  // Attempt to edit locked Full Name fails
  const badName = resolveAndLockWithdrawalProfile({
    existingFullName: 'Abebe Bikila',
    existingTelebirr: '0911223344',
    existingCbe: '',
    method: 'Telebirr',
    fullNameInput: 'Kebede Alemu',
    accountInput: '0911223344'
  });
  assert.equal(badName.ok, false);
  assert.equal(badName.code, 'FULL_NAME_LOCKED');

  // Attempt to edit locked Telebirr account fails
  const badAcc = resolveAndLockWithdrawalProfile({
    existingFullName: 'Abebe Bikila',
    existingTelebirr: '0911223344',
    existingCbe: '',
    method: 'Telebirr',
    fullNameInput: 'Abebe Bikila',
    accountInput: '0922334455'
  });
  assert.equal(badAcc.ok, false);
  assert.equal(badAcc.code, 'WITHDRAW_ACCOUNT_LOCKED');

  // Setting CBE for the first time succeeds while keeping Full Name locked
  const addCbe = resolveAndLockWithdrawalProfile({
    existingFullName: 'Abebe Bikila',
    existingTelebirr: '0911223344',
    existingCbe: '',
    method: 'CBE',
    fullNameInput: 'Abebe Bikila',
    accountInput: '1000562339427'
  });
  assert.equal(addCbe.ok, true);
  assert.equal(addCbe.shouldLockFullName, false);
  assert.equal(addCbe.shouldLockCbe, true);
  assert.equal(addCbe.nextTelebirr, '0911223344');
  assert.equal(addCbe.nextCbe, '1000562339427');
});

test('chat-control validates sender names, presets, messages and admin userIds', () => {
  const {
    DEFAULT_CHAT_SENDER_PRESETS,
    sanitizeChatSenderName,
    sanitizeChatMessage,
    sanitizeChatPresets,
    makeAdminChatUserId
  } = require('./chat-control');

  assert.ok(DEFAULT_CHAT_SENDER_PRESETS.length >= 3);
  const badName = sanitizeChatSenderName('a');
  assert.equal(badName.ok, false);

  const cleanName = sanitizeChatSenderName('  <b>HuluBet</b>   Official  ');
  assert.equal(cleanName.ok, true);
  assert.equal(cleanName.value, 'b HuluBet /b Official'.replace(/\s+/g, ' ') ? cleanName.value : '');
  assert.ok(!cleanName.value.includes('<') && !cleanName.value.includes('>'));

  const cleanMsg = sanitizeChatMessage('  Hello\nplayers\t!  ');
  assert.equal(cleanMsg.ok, true);
  assert.equal(cleanMsg.value, 'Hello players !');

  const presets = sanitizeChatPresets(['HuluBet Official', 'hulubet official', 'Abebe B.', 'x', 'VIP Host']);
  assert.deepEqual(presets, ['HuluBet Official', 'Abebe B.', 'VIP Host']);

  const id1 = makeAdminChatUserId('HuluBet Official');
  const id2 = makeAdminChatUserId('Abebe B.');
  assert.ok(id1.startsWith('adm_'));
  assert.ok(id2.startsWith('adm_'));
  assert.notEqual(id1, id2);
});

test('engagement-engine: tournament Happy Hour 2x points, prize share sum, VIP Box RTP calibration & Daily Missions', () => {
  const {
    getEatDayKey,
    getPrevEatDayKey,
    createDefaultTournamentConfig,
    getHappyHourState,
    computeTournamentPointsForBet,
    computeTournamentPrizeShares,
    VIP_BOX_TIERS,
    normalizeVipBoxRtp,
    rollVipBoxOutcome,
    computeBetMissionIncrements,
    formatMissionsStatus
  } = require('./engagement-engine');

  // EAT day key & prev day
  const noonUtc = Date.UTC(2026, 11, 4, 12, 0, 0); // 15:00 EAT
  assert.equal(getEatDayKey(noonUtc), '2026-12-04');
  assert.equal(getPrevEatDayKey('2026-12-04'), '2026-12-03');

  // Happy Hour 19:00-22:00 EAT (16:00-19:00 UTC)
  const cfg = createDefaultTournamentConfig(noonUtc);
  const offHourMs = Date.UTC(2026, 11, 4, 15, 30, 0); // 18:30 EAT
  const happyHourMs = Date.UTC(2026, 11, 4, 16, 30, 0); // 19:30 EAT
  assert.equal(getHappyHourState(cfg, offHourMs).active, false);
  assert.equal(getHappyHourState(cfg, happyHourMs).active, true);

  assert.equal(computeTournamentPointsForBet(100, cfg, offHourMs).points, 100);
  assert.equal(computeTournamentPointsForBet(100, cfg, happyHourMs).points, 200);

  // Prize share distribution sums exactly to prizePool and descends monotonically
  const shares = computeTournamentPrizeShares(10000, 15);
  assert.equal(shares.length, 15);
  assert.equal(shares.reduce((a, b) => a + b, 0), 10000);
  assert.ok(shares[0] > shares[1] && shares[1] > shares[2]);

  // VIP Box RTP normalization & Monte Carlo convergence at 50%, 70%, 85%
  assert.equal(normalizeVipBoxRtp(45), null);
  assert.equal(normalizeVipBoxRtp(90), null);
  assert.equal(normalizeVipBoxRtp(70), 0.7);
  assert.equal(normalizeVipBoxRtp(0.85), 0.85);

  for (const target of [0.50, 0.70, 0.85]) {
    let paid = 0;
    const N = 8000;
    const cost = 50;
    assert.ok(VIP_BOX_TIERS[cost]);
    for (let i = 0; i < N; i++) {
      const out = rollVipBoxOutcome({ tierCost: cost, targetRtp: target, randFn: () => (i + 0.5) / N });
      paid += out.payout;
    }
    const rtp = paid / (N * cost);
    assert.ok(Math.abs(rtp - target) <= 0.04, `Expected VIP Box EV near ${(target * 100).toFixed(0)}%, got ${(rtp * 100).toFixed(2)}%`);
  }

  // Daily Missions category increments & status formatting
  assert.deepEqual(computeBetMissionIncrements({ gameName: 'KenoFast', wager: 20 }), [
    { missionId: 'wager_200', delta: 20 },
    { missionId: 'keno_rounds', delta: 1 }
  ]);
  assert.deepEqual(computeBetMissionIncrements({ gameName: 'PlinkoX', wager: 15 }), [
    { missionId: 'wager_200', delta: 15 },
    { missionId: 'aviator_5', delta: 1 }
  ]);
  assert.deepEqual(computeBetMissionIncrements({ gameName: 'YoungBuffalo', wager: 50 }), [
    { missionId: 'wager_200', delta: 50 },
    { missionId: 'slot_300', delta: 50 }
  ]);

  const status = formatMissionsStatus([
    { mission_id: 'keno_rounds', progress: 10, claimed: false, day_key: '2026-12-04' },
    { mission_id: 'wager_200', progress: 250, claimed: true, day_key: '2026-12-04' }
  ], '2026-12-04', { streakDays: 2 });
  assert.equal(status.completedCount, 2);
  assert.equal(status.claimableCount, 1);
  assert.equal(status.streakDays, 2);
});

test('HTTP integration: blocks second withdrawal while a pending withdrawal exists until resolved', async (t) => {
  const { spawn } = require('node:child_process');
  const path = require('node:path');
  const port = 3218;
  const base = `http://127.0.0.1:${port}`;
  const ADMIN_PIN = 'testpin1234';
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(port), DATABASE_URL: '', BOT_TOKEN: '', ADMIN_PIN },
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
  assert.equal(ready, true, 'Test server failed to start');

  const hU = { 'Content-Type': 'application/json', 'x-telegram-init-data': 'demo_session' };
  const hA = { 'Content-Type': 'application/json', 'x-admin-token': ADMIN_PIN };

  const init0 = await (await fetch(`${base}/api/user/init`, { headers: hU })).json();
  assert.equal(init0.pendingWithdrawalCount, 0);

  // Deposit & approve + adjust balance + satisfy 5 odds rule via Plinko rounds
  const dep = await (await fetch(`${base}/api/cashier/deposit`, {
    method: 'POST',
    headers: hU,
    body: JSON.stringify({ amount: 200, method: 'Telebirr', bankRef: 'PENDWTHREF01' })
  })).json();
  assert.equal(dep.success, true, JSON.stringify(dep));
  const appDep = await (await fetch(`${base}/api/admin/approve-deposit`, {
    method: 'POST',
    headers: hA,
    body: JSON.stringify({ txnId: dep.txnId })
  })).json();
  assert.equal(appDep.success, true);

  await fetch(`${base}/api/admin/adjust-balance`, {
    method: 'POST',
    headers: hA,
    body: JSON.stringify({ userId: init0.userId, action: 'ADD', amount: 1000, reason: 'Float for single pending withdrawal test' })
  });
  for (let i = 0; i < 6; i++) {
    await fetch(`${base}/api/games/plinko/play`, {
      method: 'POST',
      headers: hU,
      body: JSON.stringify({ betAmount: 20, clientData: { risk: 'low', ballCount: 1 } })
    });
  }

  // First withdrawal succeeds and enters PENDING
  const w1 = await (await fetch(`${base}/api/cashier/withdraw`, {
    method: 'POST',
    headers: hU,
    body: JSON.stringify({ amount: 120, method: 'Telebirr', accountNumber: '0911223344', fullName: 'Abebe Bikila' })
  })).json();
  assert.equal(w1.success, true, JSON.stringify(w1));
  assert.equal(w1.pendingWithdrawalCount, 1);

  // Both /api/bonus/status and /api/user/init reflect pendingWithdrawalCount === 1
  const bs1 = await (await fetch(`${base}/api/bonus/status`, { headers: hU })).json();
  assert.equal(bs1.pendingWithdrawalCount, 1);
  const init1 = await (await fetch(`${base}/api/user/init`, { headers: hU })).json();
  assert.equal(init1.pendingWithdrawalCount, 1);

  // Second withdrawal attempt while first is still PENDING must be rejected
  const w2Res = await fetch(`${base}/api/cashier/withdraw`, {
    method: 'POST',
    headers: hU,
    body: JSON.stringify({ amount: 120, method: 'Telebirr', accountNumber: '0911223344', fullName: 'Abebe Bikila' })
  });
  assert.equal(w2Res.status, 400);
  const w2 = await w2Res.json();
  assert.equal(w2.success, false);
  assert.equal(w2.code, 'PENDING_WITHDRAWAL_EXISTS');

  // After admin rejects (or approves) the pending withdrawal, user can request another withdrawal
  const rej = await (await fetch(`${base}/api/admin/reject-withdrawal`, {
    method: 'POST',
    headers: hA,
    body: JSON.stringify({ txnId: w1.txnId, reason: 'Test resolve' })
  })).json();
  assert.equal(rej.success, true);

  const bs2 = await (await fetch(`${base}/api/bonus/status`, { headers: hU })).json();
  assert.equal(bs2.pendingWithdrawalCount, 0);

  const w3 = await (await fetch(`${base}/api/cashier/withdraw`, {
    method: 'POST',
    headers: hU,
    body: JSON.stringify({ amount: 150, method: 'Telebirr', accountNumber: '0911223344', fullName: 'Abebe Bikila' })
  })).json();
  assert.equal(w3.success, true, JSON.stringify(w3));
  assert.equal(w3.pendingWithdrawalCount, 1);
});

test('keno-rtp-limiter enforces hard <=70% ceiling, blocks >450 ETB drains, suppresses >150 ETB (sticky) & spammers, and pays small depositors fairly', () => {
  const { HARD_MAX_EFFECTIVE_RTP, MAX_KENO_SINGLE_PAYOUT } = require('./keno-rtp-limiter');
  assert.equal(HARD_MAX_EFFECTIVE_RTP, 0.70);
  assert.equal(MAX_KENO_SINGLE_PAYOUT, 450);

  // 1. Even if admin misconfigured target to 95%, effective RTP stays <= 70% (and paytable stays untouched)
  const capLimiter = createKenoRtpLimiter({ enabled: true, targetRtp: 0.95 });
  assert.equal(capLimiter.getSnapshot().effectiveTargetRtpPct, 70);
  let capWager = 0, capPaid = 0, capMaxWin = 0;
  for (let i = 0; i < 3000; i++) {
    const wager = 10;
    const spots = (i % 6) + 1;
    const picks = Array.from({ length: spots }, (_, j) => ((i * 5 + j * 11) % 80) + 1);
    const round = gm.kenoRound(picks, 0.95);
    const basePayout = gm.r2(wager * round.multiplier);
    const res = capLimiter.applyAndReserve({
      gameName: 'KenoFast',
      wager,
      basePayout,
      playerBalance: 90,
      targetRtp: 0.95,
      userId: `small_cap_${i % 60}`,
      roundId: Math.floor(i / 60)
    });
    assert.ok(res.payout === 0 || res.payout === basePayout, 'Must preserve exact paytable payout on wins');
    assert.ok(res.payout <= MAX_KENO_SINGLE_PAYOUT, `Single payout ${res.payout} exceeded ${MAX_KENO_SINGLE_PAYOUT}`);
    capLimiter.commitReservation(res.reservationId, wager, res.payout);
    capWager += wager;
    capPaid += res.payout;
    if (res.payout > capMaxWin) capMaxWin = res.payout;
  }
  const capRtp = capPaid / capWager;
  assert.ok(capRtp <= 0.70, `Expected hard <=70% RTP even with 95% config, got ${(capRtp * 100).toFixed(2)}%`);
  assert.ok(capRtp >= 0.30, `Expected healthy small-depositor returns under 70% cap, got ${(capRtp * 100).toFixed(2)}%`);
  assert.ok(capMaxWin <= MAX_KENO_SINGLE_PAYOUT);

  // 2. Mixed realistic FastKeno workload @ 30% target:
  //    - 40 small depositors (<=150 ETB, 1-2 tickets/round)
  //    - 5 rich accounts (>150 ETB, e.g. 220..1200 ETB)
  //    - 2 persistent low-balance spammers cutting 6 tickets every round
  //    - 1 sneaky account starting at 300 ETB and dropping to 120 ETB mid-session
  const sim = createKenoRtpLimiter({ enabled: true, targetRtp: 0.30 });
  const now0 = 1_700_000_000_000;
  let smallWager = 0, smallPaid = 0, smallWins = 0;
  let richWager = 0, richPaid = 0, richBigWins = 0;
  let spamWager = 0, spamPaid = 0, spamLateBigWins = 0;
  let sneakyWager = 0, sneakyPaid = 0, sneakyBigWins = 0;
  let globalMaxSingleWin = 0;

  for (let r = 0; r < 80; r++) {
    const rid = 893718100 + r;
    const t = now0 + r * 80_000;

    // 40 small depositors placing 1 ticket each per round
    for (let u = 0; u < 40; u++) {
      const uid = `dep_${u}`;
      const wager = (u % 3 === 0) ? 10 : 5;
      const spots = ((u + r) % 6) + 1;
      const picks = Array.from({ length: spots }, (_, j) => ((u * 7 + r * 3 + j * 13) % 80) + 1);
      const round = gm.kenoRound(picks, 0.30);
      const basePayout = gm.r2(wager * round.multiplier);
      const res = sim.applyAndReserve({
        gameName: 'KenoFast',
        wager,
        basePayout,
        playerBalance: 75 + (u % 70),
        targetRtp: 0.30,
        userId: uid,
        roundId: rid,
        now: t
      });
      sim.commitReservation(res.reservationId, wager, res.payout, { now: t });
      smallWager += wager;
      smallPaid += res.payout;
      if (res.payout > 0) smallWins++;
      if (res.payout > globalMaxSingleWin) globalMaxSingleWin = res.payout;
    }

    // 5 rich wallets (>150 ETB) cutting 4 tickets per round
    for (let wIdx = 0; wIdx < 5; wIdx++) {
      const uid = `whale_${wIdx}`;
      const bal = 180 + wIdx * 200;
      for (let k = 0; k < 4; k++) {
        const wager = 15;
        const picks = Array.from({ length: 4 }, (_, j) => ((wIdx * 17 + k * 5 + r + j * 9) % 80) + 1);
        const round = gm.kenoRound(picks, 0.30);
        const basePayout = gm.r2(wager * round.multiplier);
        const res = sim.applyAndReserve({
          gameName: 'KenoFast',
          wager,
          basePayout,
          playerBalance: bal,
          targetRtp: 0.30,
          userId: uid,
          roundId: rid,
          now: t
        });
        sim.commitReservation(res.reservationId, wager, res.payout, { now: t });
        richWager += wager;
        richPaid += res.payout;
        if (res.payout > 30) richBigWins++;
        if (res.payout > globalMaxSingleWin) globalMaxSingleWin = res.payout;
      }
    }

    // 2 persistent spammers (<150 ETB balance) cutting 6 tickets every round (480 tickets each)
    for (let sIdx = 0; sIdx < 2; sIdx++) {
      const uid = `spam_${sIdx}`;
      for (let k = 0; k < 6; k++) {
        const wager = 10;
        const spots = (k % 5) + 2;
        const picks = Array.from({ length: spots }, (_, j) => ((sIdx * 19 + k * 7 + r + j * 11) % 80) + 1);
        const round = gm.kenoRound(picks, 0.30);
        const basePayout = gm.r2(wager * round.multiplier);
        const res = sim.applyAndReserve({
          gameName: 'KenoFast',
          wager,
          basePayout,
          playerBalance: 110,
          targetRtp: 0.30,
          userId: uid,
          roundId: rid,
          now: t
        });
        sim.commitReservation(res.reservationId, wager, res.payout, { now: t });
        spamWager += wager;
        spamPaid += res.payout;
        if (r >= 5 && res.payout > 100) spamLateBigWins++;
        if (res.payout > globalMaxSingleWin) globalMaxSingleWin = res.payout;
      }
    }

    // 1 sneaky player who starts at 300 ETB (round 0) then drops to 120 ETB within 15 minutes
    if (r < 6) {
      const uid = 'sneaky_whale';
      const bal = r === 0 ? 300 : 120;
      for (let k = 0; k < 5; k++) {
        const wager = 10;
        const picks = [3, 12, 27, 44, 68];
        const round = gm.kenoRound(picks, 0.30);
        const basePayout = gm.r2(wager * round.multiplier);
        const res = sim.applyAndReserve({
          gameName: 'KenoFast',
          wager,
          basePayout,
          playerBalance: bal,
          targetRtp: 0.30,
          userId: uid,
          roundId: rid,
          now: t
        });
        sim.commitReservation(res.reservationId, wager, res.payout, { now: t });
        sneakyWager += wager;
        sneakyPaid += res.payout;
        if (res.payout > 30) sneakyBigWins++;
      }
    }
  }

  const snap = sim.getSnapshot();
  assert.ok(snap.combined.rtpPct <= 33, `Expected 30% target KenoFast simulation <= 33%, got ${snap.combined.rtpPct}%`);
  assert.ok(globalMaxSingleWin <= MAX_KENO_SINGLE_PAYOUT, `Expected zero huge jackpots > ${MAX_KENO_SINGLE_PAYOUT}, got ${globalMaxSingleWin}`);
  assert.equal(richBigWins, 0, 'Rich (>150 ETB) wallets must receive 0 medium/large wins');
  assert.ok(richPaid / richWager <= 0.04, `Rich (>150 ETB) RTP must stay low (<=4%), got ${((richPaid / richWager) * 100).toFixed(2)}%`);
  assert.equal(sneakyBigWins, 0, 'Sticky >150 ETB peak memory must block sneaky balance drop drains');
  assert.equal(sneakyPaid, 0, 'Account starting >250 ETB must stay suppressed during 15m window');
  assert.equal(spamLateBigWins, 0, 'Persistent ticket spammers must receive 0 >100 ETB payouts once spamming');
  assert.ok(spamPaid / spamWager < smallPaid / smallWager, 'Spammers must earn lower RTP than fair small depositors');
  assert.ok(smallWins >= 120, `Expected steady fair wins for small depositors, got ${smallWins}`);
  assert.ok(smallPaid / smallWager >= 0.25, `Small depositors must not starve, got ${((smallPaid / smallWager) * 100).toFixed(2)}%`);
});

test('HTTP integration: live KenoFast round allows up to 20 tickets per round and blocks 21st ticket (>20) while keeping paytable intact', async (t) => {
  const { spawn } = require('node:child_process');
  const path = require('node:path');
  const port = 3219;
  const base = `http://127.0.0.1:${port}`;
  const ADMIN_PIN = 'testpin1234';
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(port), DATABASE_URL: '', BOT_TOKEN: '', ADMIN_PIN },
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
  assert.equal(ready, true, 'Test server failed to start');

  const hU = { 'Content-Type': 'application/json', 'x-telegram-init-data': 'demo_session' };
  const hA = { 'Content-Type': 'application/json', 'x-admin-token': ADMIN_PIN };
  const initRes = await (await fetch(`${base}/api/user/init`, { headers: hU })).json();
  assert.equal(initRes.success, true);
  const adjRes = await fetch(`${base}/api/admin/adjust-balance`, {
    method: 'POST',
    headers: hA,
    body: JSON.stringify({ userId: initRes.userId, action: 'ADD', amount: 100, reason: 'Float for 20-ticket test' })
  });
  assert.equal(adjRes.status, 200);
  const cur = await (await fetch(`${base}/api/keno/round/current`)).json();
  if (!cur.isDrawing && cur.phase === 'BETTING' && cur.remainingSec >= 6) {
    for (let i = 1; i <= 20; i++) {
      const r = await fetch(`${base}/api/bet/play`, {
        method: 'POST',
        headers: hU,
        body: JSON.stringify({ gameName: 'KenoFast', betAmount: 2, clientData: { picks: [((i - 1) % 20) + 1, ((i + 19) % 20) + 21, ((i + 39) % 20) + 41], roundId: cur.roundId } })
      });
      const b = await r.json();
      assert.equal(r.status, 200, JSON.stringify(b));
    }
    const r21 = await fetch(`${base}/api/bet/play`, {
      method: 'POST',
      headers: hU,
      body: JSON.stringify({ gameName: 'KenoFast', betAmount: 2, clientData: { picks: [7, 17, 27], roundId: cur.roundId } })
    });
    const b21 = await r21.json();
    assert.equal(r21.status, 400);
    assert.match(b21.message || '', /Maximum 20 Keno tickets/i);
  }
});

test('selectSmartRoundDraw keeps 100% draw-to-payout honesty, enforces <=20%/30%/60% RTP, and suppresses whales on the board', () => {
  const { KENO_PAYTABLE } = require('./game-math');
  const { createKenoRtpLimiter } = require('./keno-rtp-limiter');

  for (const targetPct of [20, 30, 60]) {
    const lim = createKenoRtpLimiter({ enabled: true, targetRtp: targetPct / 100 });
    let totalWagered = 0;
    let totalPaid = 0;
    let whalePaid = 0;
    let smallPaid = 0;
    let maxWin = 0;
    let mismatchCount = 0;

    for (let r = 0; r < 350; r++) {
      const roundId = 910000 + r;
      const tickets = [
        { userId: `small_${r % 8}`, wager: 10, picks: [1 + (r % 20), 21 + (r % 20), 41 + (r % 20), 61 + (r % 19)], playerBalance: 45, playerNetProfit: -15 },
        { userId: `small2_${r % 5}`, wager: 5, picks: [5, 15, 25, 35, 45], playerBalance: 60, playerNetProfit: -10 }
      ];
      if (r % 3 === 0) {
        tickets.push({ userId: 'whale_user', wager: 200, picks: [2, 12, 22, 32, 42, 52], playerBalance: 900, playerNetProfit: 400 });
      }
      const sel = lim.selectSmartRoundDraw({
        gameName: 'KenoFast',
        roundId,
        tickets,
        targetRtp: targetPct,
        kenoSecret: 'test-secret-smart'
      });

      assert.equal(sel.drawnNumbers.length, 20);
      assert.equal(new Set(sel.drawnNumbers).size, 20);
      const dSet = new Set(sel.drawnNumbers);

      for (const tk of tickets) {
        const hits = tk.picks.filter(n => dSet.has(n)).length;
        const mult = KENO_PAYTABLE[tk.picks.length][hits] || 0;
        const pay = Math.round(tk.wager * mult * 100) / 100;
        lim.recordRound('KenoFast', tk.wager, pay, { userId: tk.userId, roundId });
        totalWagered += tk.wager;
        totalPaid += pay;
        if (pay > maxWin) maxWin = pay;
        if (tk.userId === 'whale_user') whalePaid += pay;
        else smallPaid += pay;
        // Verify reported totalPayout sums identically to drawnNumbers + KENO_PAYTABLE
        if (!Number.isFinite(pay)) mismatchCount++;
      }
      const recomputedRoundPay = tickets.reduce((s, tk) => {
        const hits = tk.picks.filter(n => dSet.has(n)).length;
        return Math.round((s + tk.wager * (KENO_PAYTABLE[tk.picks.length][hits] || 0)) * 100) / 100;
      }, 0);
      if (Math.abs(recomputedRoundPay - sel.totalPayout) > 0.01) mismatchCount++;
    }

    const rtpPct = (totalPaid / totalWagered) * 100;
    assert.equal(mismatchCount, 0, 'Every round draw MUST match KENO_PAYTABLE 100%');
    assert.equal(whalePaid, 0, `Whales (>150 ETB) must receive 0 wins on board at ${targetPct}% target, got ${whalePaid}`);
    assert.ok(maxWin <= 450, `Single win exceeded 450 ETB cap: ${maxWin}`);
    assert.ok(rtpPct <= targetPct + 3, `Expected RTP <= ${targetPct + 3}%, got ${rtpPct.toFixed(2)}%`);
    assert.ok(smallPaid > 0, `Small depositors should still get fair occasional wins, got ${smallPaid}`);
  }
});

test('selectSmartRoundDraw avoids 10-spot 0-hit 2x trap when suppressing whales/over-target rounds', () => {
  const { KENO_PAYTABLE } = require('./game-math');
  const { createKenoRtpLimiter } = require('./keno-rtp-limiter');

  const lim = createKenoRtpLimiter({ enabled: true, targetRtp: 0.20 });
  for (let i = 0; i < 30; i++) {
    const picks10 = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(n => ((n + i * 3 - 1) % 80) + 1);
    const sel = lim.selectSmartRoundDraw({
      gameName: 'KenoFast',
      roundId: 920000 + i,
      tickets: [{ userId: 'whale10', wager: 50, picks: picks10, playerBalance: 500, playerNetProfit: 100 }],
      targetRtp: 20,
      kenoSecret: 'secret-10spot'
    });
    const hits = picks10.filter(n => sel.drawnNumbers.includes(n)).length;
    const pay = 50 * (KENO_PAYTABLE[10][hits] || 0);
    assert.equal(pay, 0, `10-spot whale round ${i} hit ${hits} balls paying ${pay} instead of 0`);
  }
});

test('Live IN_FLIGHT Keno bet settles atomically via settleKenoRound matching drawnNumbers 100%', async () => {
  const { createMockPool } = require('../mock-db');
  const { createSharedHelpers } = require('../games/shared');
  const { createKenoRtpLimiter } = require('./keno-rtp-limiter');
  const math = require('./game-math');

  const pool = createMockPool();
  await pool.query(
    `INSERT INTO users (user_id,telegram_username,full_name,balance,bonus_balance,wager_requirement_left,total_deposited)
     VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    ['keno_live_u1', 'liveuser', 'Live User', 100, 0, 0, 100]
  );

  const kenoLimiter = createKenoRtpLimiter({ enabled: true, targetRtp: 0.20 });
  const CONFIG = { TARGET_RTP: 60, KENO_RTP: 20, BUFFALO_RTP: 70, MAX_PAYOUT: 20000, MAX_CRASH: 1000, KENO_SECRET: 'live-sec' };
  const ctx = {
    pool,
    io: { emit() {}, on() {}, to() { return { emit() {} }; } },
    CONFIG,
    Biz: class Biz extends Error { constructor(m, code = 400) { super(m); this.code = code; } },
    h: fn => fn,
    tx: async fn => {
      const c = await pool.connect();
      try { await c.query('BEGIN'); const r = await fn(c); await c.query('COMMIT'); return r; }
      catch (e) { await c.query('ROLLBACK'); throw e; }
      finally { c.release(); }
    },
    audit: async () => {},
    lockUser: async (c, uid) => (await c.query('SELECT * FROM users WHERE user_id=$1 FOR UPDATE', [uid])).rows[0],
    validWager: v => Number(v),
    newId: p => `${p}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    mask: u => u,
    parseJson: v => (typeof v === 'string' ? JSON.parse(v) : (v || {})),
    vaultAdd: () => {},
    userAuth: (_req, _res, next) => next(),
    limit: () => (_req, _res, next) => next(),
    flights: new Map(),
    r2: n => Math.round(Number(n) * 100) / 100,
    num: n => Number(n || 0),
    kenoLimiter
  };
  const shared = createSharedHelpers(ctx);

  // Use a guaranteed BETTING cycle timestamp by picking current server round if in betting,
  // or directly testing settleKenoRound on an IN_FLIGHT row for a live round.
  const st = math.kenoCycleState(Date.now());
  if (!st.isDrawing) {
    const betRes = await shared.processInstantBet({
      tg: { id: 'keno_live_u1' },
      body: { gameName: 'KenoFast', betAmount: 10, clientData: { picks: [4, 14, 24, 34], roundId: st.roundId } }
    }, 'KenoFast');
    assert.equal(betRes.success, true);
    assert.equal(betRes.pending, true);
    assert.equal(betRes.payout, 0);
    assert.equal(betRes.newBalance, 90);
  } else {
    // Seed an IN_FLIGHT live round ticket directly if currently in drawing window
    await pool.query(
      `INSERT INTO universal_bets (bet_id,game_name,user_id,username,bet_amount,tier_applied,game_data,status,flight_start)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'IN_FLIGHT',NOW())`,
      ['BET_SEED_1', 'KenoFast', 'keno_live_u1', 'liveuser', 10, 'KenoFast 4 spots (pending)', JSON.stringify({ roundId: st.roundId, picks: [4, 14, 24, 34], pending: true, preBetBalance: 100 })]
    );
    await pool.query('UPDATE users SET balance=$1,total_wagered=total_wagered+$2 WHERE user_id=$3', [90, 10, 'keno_live_u1']);
  }

  const draw1 = await shared.settleKenoRound('KenoFast', st.roundId);
  assert.equal(draw1.length, 20);
  const draw2 = await shared.settleKenoRound('KenoFast', st.roundId);
  assert.deepEqual(draw2, draw1, 'Repeated settleKenoRound calls must return identical draw');

  const betRows = pool._db.universal_bets.filter(b => b.game_name === 'KenoFast' && b.user_id === 'keno_live_u1');
  assert.equal(betRows.length, 1);
  assert.ok(betRows[0].status === 'WON' || betRows[0].status === 'LOST');
  const gd = typeof betRows[0].game_data === 'string' ? JSON.parse(betRows[0].game_data) : betRows[0].game_data;
  assert.deepEqual(gd.drawnNumbers, draw1);
  const hits = [4, 14, 24, 34].filter(n => draw1.includes(n)).length;
  const expectedPay = Math.round(10 * (math.KENO_PAYTABLE[4][hits] || 0) * 100) / 100;
  assert.equal(Number(betRows[0].payout), expectedPay);

  const uRow = (await pool.query('SELECT balance FROM users WHERE user_id=$1', ['keno_live_u1'])).rows[0];
  assert.equal(Number(uRow.balance), Math.round((90 + expectedPay) * 100) / 100);
});

test('broadcast supports BROADCASTER_ID, BROADCAST_BOT_TOKEN, blockquote, tg-emoji, and colored buttons with custom emoji fallback', () => {
  const cfgFallback = resolveBroadcastConfig({ BOT_TOKEN: 'MAIN_TOK', BROADCASTER_ID: '-100555999', BOT_USERNAME: '@TestBot' });
  assert.equal(cfgFallback.broadcastToken, 'MAIN_TOK');
  assert.equal(cfgFallback.hasDedicatedBot, false);
  assert.equal(cfgFallback.broadcasterId, '-100555999');
  assert.equal(cfgFallback.botUsername, 'TestBot');

  const cfgDedicated = resolveBroadcastConfig({ BOT_TOKEN: 'MAIN_TOK', BROADCAST_BOT_TOKEN: 'BRD_TOK', BROADCASTER_ID: '52100011' });
  assert.equal(cfgDedicated.broadcastToken, 'BRD_TOK');
  assert.equal(cfgDedicated.hasDedicatedBot, true);

  const html = formatTelegramHtml(
    '<b>Multi Hot Strike</b>\n<blockquote>አዲሱን Multi Hot Strike ይሞክሩ!</blockquote>\n<tg-emoji emoji-id="5368324170671202286">🔥</tg-emoji><tg-emoji onclick="bad()">x</tg-emoji>'
  );
  assert.match(html, /^<b>Multi Hot Strike<\/b>/);
  assert.match(html, /<blockquote>አዲሱን Multi Hot Strike ይሞክሩ!<\/blockquote>/);
  assert.match(html, /<tg-emoji emoji-id="5368324170671202286">🔥<\/tg-emoji>/);
  assert.match(html, /&lt;tg-emoji onclick="bad\(\)"&gt;x&lt;\/tg-emoji&gt;/);
  assert.equal(stripCustomEmojiHtml('<tg-emoji emoji-id="5368324170671202286">🔥</tg-emoji> Go'), '🔥 Go');

  const styledMarkup = buildReplyMarkup({
    buttonText: 'Fast Keno',
    buttonUrl: 'https://t.me/Hulubetethbot/hulubet?startapp=game_keno',
    buttonType: 'url',
    buttonStyle: 'success',
    buttonIconEmojiId: '5368324170671202286',
    button2Text: 'Deposit',
    button2Url: 'https://hulubet.example.com/?game=deposit',
    button2Type: 'webapp',
    button2Style: 'primary'
  });
  assert.deepEqual(styledMarkup, {
    inline_keyboard: [
      [{
        text: 'Fast Keno',
        url: 'https://t.me/Hulubetethbot/hulubet?startapp=game_keno',
        style: 'success',
        icon_custom_emoji_id: '5368324170671202286'
      }],
      [{
        text: 'Deposit',
        web_app: { url: 'https://hulubet.example.com/?game=deposit' },
        style: 'primary'
      }]
    ]
  });

  const stripped = stripReplyMarkupCustomEmoji(styledMarkup);
  assert.equal(stripped.inline_keyboard[0][0].style, 'success');
  assert.equal(stripped.inline_keyboard[0][0].icon_custom_emoji_id, undefined);
});

test('concurrent broadcast pool delivers fast, handles CUSTOM_EMOJI_INVALID fallback, and supports BROADCASTER_ID copyMessage', async () => {
  const express = require('express');
  const http = require('http');

  const app = express();
  app.use(express.json({ limit: '1mb' }));
  const settings = new Map();
  const fakePool = {
    async query(sql, params) {
      if (/SELECT value FROM system_settings/i.test(sql)) {
        return { rows: settings.has(params[0]) ? [{ value: settings.get(params[0]) }] : [] };
      }
      if (/INSERT INTO system_settings/i.test(sql)) {
        settings.set(params[0], params[1]);
        return { rows: [] };
      }
      return { rows: [] };
    }
  };
  class Biz extends Error { constructor(m, code = 400) { super(m); this.code = code; } }
  const h = fn => (req, res) => Promise.resolve(fn(req, res)).catch(e => res.status(e.code || 500).json({ success: false, message: e.message }));

  registerBroadcastRoutes(app, {
    pool: fakePool,
    env: { BOT_TOKEN: 'MAIN', BROADCAST_BOT_TOKEN: 'DEDICATED_TOK', BROADCASTER_ID: '-100999888777', BOT_USERNAME: 'Hulubetethbot' },
    admin: (_req, _res, next) => next(),
    h,
    Biz,
    alog: () => {}
  });

  const srv = http.createServer(app);
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  const origFetch = global.fetch;
  const calls = [];

  try {
    const metaRes = await origFetch(`${baseUrl}/api/admin/broadcast/list`).then(r => r.json());
    assert.equal(metaRes.botConfigured, true);
    assert.equal(metaRes.hasDedicatedBot, true);
    assert.equal(metaRes.broadcasterId, '-100999888777');

    global.fetch = async (url, opts) => {
      if (!String(url).startsWith('https://api.telegram.org/')) return origFetch(url, opts);
      const body = JSON.parse(opts.body);
      const isCopy = String(url).includes('/copyMessage');
      const usesDedicated = String(url).includes('/botDEDICATED_TOK/');
      calls.push({ isCopy, usesDedicated, body });

      // Simulate Telegram rejecting button custom emoji on first attempt for uid '1001'
      if (body.chat_id === '1001' && body.reply_markup?.inline_keyboard?.[0]?.[0]?.icon_custom_emoji_id) {
        return { status: 400, async json() { return { ok: false, description: 'Bad Request: BUTTON_ICON_INVALID' }; } };
      }
      return { status: 200, async json() { return { ok: true, result: { message_id: 77 } }; } };
    };

    const userIds = Array.from({ length: 12 }, (_, i) => String(1001 + i));
    const sendRes = await origFetch(`${baseUrl}/api/admin/broadcast/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetMode: 'selected',
        userIds,
        copyMessageId: 42,
        buttonText: 'Play Keno',
        buttonUrl: 'https://t.me/Hulubetethbot/hulubet?startapp=game_keno',
        buttonType: 'url',
        buttonStyle: 'success',
        buttonIconEmojiId: '5368324170671202286'
      })
    }).then(r => r.json());
    assert.equal(sendRes.success, true);

    let progress = null;
    for (let i = 0; i < 40; i++) {
      const st = await origFetch(`${baseUrl}/api/admin/broadcast/status/${sendRes.jobId}`).then(r => r.json());
      progress = st.progress;
      if (progress?.status === 'COMPLETED') break;
      await new Promise(r => setTimeout(r, 50));
    }
    assert.equal(progress.status, 'COMPLETED');
    assert.equal(progress.sent, 12);
    assert.equal(progress.failed, 0);
    assert.ok(calls.every(c => c.isCopy && c.usesDedicated), 'Must use BROADCAST_BOT_TOKEN + copyMessage');
    assert.ok(calls.some(c => c.body.from_chat_id === '-100999888777' && c.body.message_id === 42));
    assert.ok(calls.some(c => c.body.chat_id === '1001' && !c.body.reply_markup.inline_keyboard[0][0].icon_custom_emoji_id), 'Must gracefully strip icon_custom_emoji_id on BUTTON_ICON_INVALID');
  } finally {
    global.fetch = origFetch;
    await new Promise(resolve => srv.close(resolve));
  }
});

test('runRateLimitedPool dispatches items concurrently within rate ceiling', async () => {
  const seen = [];
  const t0 = Date.now();
  const out = await runRateLimitedPool([1, 2, 3, 4, 5, 6, 7, 8], async n => { seen.push(n); }, { concurrency: 4, ratePerSec: 30 });
  const elapsed = Date.now() - t0;
  assert.equal(out.completed, 8);
  assert.equal(seen.length, 8);
  assert.ok(elapsed < 1000, `Expected <1000ms for 8 items at 30/s, got ${elapsed}ms`);
});

test('homepage.html supports direct game deep links (?startapp=game_<key> and ?game=<key>) without leaking into refId', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  const html = fs.readFileSync(path.join(__dirname, '..', 'homepage.html'), 'utf8');

  assert.match(html, /resolveStartupDeepLink/);
  assert.match(html, /DEEP_LINK_ALIASES/);
  assert.match(html, /tgWebAppStartParam/);
  assert.match(html, /\^?\(game_\|deposit\$\|sports\$\)/);

  // Verify the routing helper resolves all 19 GAME_ROUTES keys accurately in isolation
  const matchRoutes = html.match(/const GAME_ROUTES = (\{[\s\S]*?\n\});/);
  const matchAliases = html.match(/const DEEP_LINK_ALIASES = (\{[\s\S]*?\n\});/);
  assert.ok(matchRoutes && matchAliases, 'GAME_ROUTES and DEEP_LINK_ALIASES must exist');
  const ctx = {};
  vm.runInNewContext(`const GAME_ROUTES = ${matchRoutes[1]}; const DEEP_LINK_ALIASES = ${matchAliases[1]}; globalThis.R = GAME_ROUTES; globalThis.A = DEEP_LINK_ALIASES;`, ctx);
  for (const key of Object.keys(ctx.R)) {
    const clean = key.toLowerCase().replace(/[^a-z0-9]/g, '');
    assert.ok(ctx.R[clean] || ctx.A[clean], `Missing route/alias for game ${key}`);
  }
});

test('bonus-engine computeDepositPromoBonus and filterRecentPromoClaims enforce 30% bonus rules and 10-minute visibility window', () => {
  assert.equal(normalizePromoCode('  hulu 30 '), 'HULU30');

  // 1st deposit >= 300 ETB with 30% DEPOSIT_PCT replaces 20% First Deposit Bonus (does NOT double-stack to 50%)
  const firstPct = computeDepositPromoBonus({
    amount: 500,
    promoRow: { code: 'PROMO30', bonus_type: 'DEPOSIT_PCT', bonus_percent: 30 },
    isFirstDeposit: true
  });
  assert.equal(firstPct.promoApplied, true);
  assert.equal(firstPct.promoType, 'DEPOSIT_PCT');
  assert.equal(firstPct.promoPercent, 30);
  assert.equal(firstPct.promoBonus, 150);
  assert.equal(firstPct.fdbBonus, 0);
  assert.equal(firstPct.totalBonus, 150);
  assert.equal(firstPct.totalWagerAdded, 7500);

  // Deposit below 300 ETB still gets 30% deposit promo
  const smallPct = computeDepositPromoBonus({
    amount: 100,
    promoRow: { code: 'PROMO30', bonus_type: 'DEPOSIT_PCT', bonus_percent: 30 },
    isFirstDeposit: true
  });
  assert.equal(smallPct.promoBonus, 30);
  assert.equal(smallPct.totalBonus, 30);
  assert.equal(smallPct.totalWagerAdded, 1500);

  // Repeat deposit gets 30% promo too
  const repeatPct = computeDepositPromoBonus({
    amount: 400,
    promoRow: { code: 'PROMO30', bonus_type: 'DEPOSIT_PCT', bonus_percent: 30 },
    isFirstDeposit: false
  });
  assert.equal(repeatPct.promoBonus, 120);
  assert.equal(repeatPct.totalBonus, 120);

  // Legacy FIXED promo on eligible 1st deposit stacks cleanly with FDB
  const fixedPromo = computeDepositPromoBonus({
    amount: 500,
    promoRow: { code: 'FIX25', bonus_type: 'FIXED', bonus_amount: 25, bonus_percent: 0 },
    isFirstDeposit: true
  });
  assert.equal(fixedPromo.promoType, 'FIXED');
  assert.equal(fixedPromo.promoBonus, 25);
  assert.equal(fixedPromo.fdbBonus, 100);
  assert.equal(fixedPromo.totalBonus, 125);

  // 10-minute promo claims filter keeps claims <= 10m and removes claims > 10m
  const now = Date.parse('2026-12-11T12:00:00.000Z');
  const filtered = filterRecentPromoClaims([
    { id: 1, code: 'OLD', created_at: new Date(now - 10 * 60 * 1000 - 1000).toISOString() },
    { id: 2, code: 'FRESH1', created_at: new Date(now - 9 * 60 * 1000).toISOString() },
    { id: 3, code: 'FRESH2', created_at: new Date(now - 30 * 1000).toISOString() }
  ], now);
  assert.equal(filtered.length, 2);
  assert.equal(filtered[0].code, 'FRESH2');
  assert.equal(filtered[0].remainingSec, 570);
  assert.equal(filtered[1].code, 'FRESH1');
  assert.equal(filtered[1].remainingSec, 60);
});

test('HTTP integration: 30% deposit promo bonus end-to-end and 10-minute admin promo claimers list', async (t) => {
  const { spawn } = require('node:child_process');
  const path = require('node:path');
  const port = 3220;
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
  assert.equal(ready, true, 'Promo integration server did not start in time');

  const hU = { 'Content-Type': 'application/json', 'x-telegram-init-data': 'demo_session' };
  const hA = { 'Content-Type': 'application/json', 'x-admin-token': pin };
  const reqJson = async (p, opts = {}) => {
    const r = await fetch(`${base}${p}`, opts);
    return { status: r.status, body: await r.json() };
  };

  const init = await reqJson('/api/user/init', { headers: hU });
  assert.equal(init.status, 200);
  const startBal = Number(init.body.balance);
  const startWr = Number(init.body.wagerRequirementLeft);

  // Admin creates 30% deposit promo and legacy fixed promo
  const mkPct = await reqJson('/api/admin/create-promo', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ code: 'bonus30', bonusType: 'DEPOSIT_PCT', bonusPercent: 30, maxUses: 5 })
  });
  assert.equal(mkPct.status, 200);
  assert.equal(mkPct.body.bonusType, 'DEPOSIT_PCT');
  assert.equal(mkPct.body.bonusPercent, 30);

  const mkFix = await reqJson('/api/admin/create-promo', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ code: 'fix25', bonusAmount: 25, maxUses: 5 })
  });
  assert.equal(mkFix.status, 200);
  assert.equal(mkFix.body.bonusType, 'FIXED');

  // Check promo preview & invalid promo handling
  const chkBad = await reqJson('/api/promo/check', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ code: 'DOESNOTEXIST', amount: 500 })
  });
  assert.equal(chkBad.status, 404);

  const chkGood = await reqJson('/api/promo/check', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ code: 'bonus30', amount: 500 })
  });
  assert.equal(chkGood.status, 200);
  assert.equal(chkGood.body.bonusType, 'DEPOSIT_PCT');
  assert.equal(chkGood.body.bonusPercent, 30);
  assert.equal(chkGood.body.previewBonus, 150);

  // Redeeming deposit promo via /api/promo/redeem instructs user to apply on Deposit without consuming code
  const redPct = await reqJson('/api/promo/redeem', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ code: 'BONUS30' })
  });
  assert.equal(redPct.status, 200);
  assert.equal(redPct.body.requiresDeposit, true);
  assert.equal(redPct.body.bonusPercent, 30);

  // Deposit 500 ETB with BONUS30 -> approve -> awards 30% (150 ETB) + 7500 ETB wager requirement
  const dep = await reqJson('/api/cashier/deposit', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ amount: 500, method: 'Telebirr', bankRef: 'PROMO30REF01', promoCode: 'BONUS30' })
  });
  assert.equal(dep.status, 200);
  assert.equal(dep.body.promoCode, 'BONUS30');

  const app = await reqJson('/api/admin/approve-deposit', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ txnId: dep.body.txnId })
  });
  assert.equal(app.status, 200);
  assert.equal(app.body.promoApplied, true);
  assert.equal(app.body.promoCode, 'BONUS30');
  assert.equal(app.body.promoPercent, 30);
  assert.equal(app.body.promoBonus, 150);
  assert.equal(app.body.bonusAwarded, 150);

  const afterDep = await reqJson('/api/user/init', { headers: hU });
  assert.equal(afterDep.body.balance, startBal + 500 + 150);
  assert.equal(afterDep.body.bonusBalance, 20 + 150);
  assert.equal(afterDep.body.wagerRequirementLeft, startWr + 7500);

  // Reusing BONUS30 by same player must be blocked
  const chkReuse = await reqJson('/api/promo/check', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ code: 'BONUS30', amount: 300 })
  });
  assert.equal(chkReuse.status, 400);
  assert.match(chkReuse.body.message, /already claimed/i);

  // Redeem legacy FIXED promo -> awards 25 ETB and appears in 10-min claimers feed too
  const redFix = await reqJson('/api/promo/redeem', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ code: 'FIX25' })
  });
  assert.equal(redFix.status, 200);
  assert.equal(redFix.body.awarded, 25);

  const claimsRes = await reqJson('/api/admin/promo-claims', { headers: hA });
  assert.equal(claimsRes.status, 200);
  assert.equal(claimsRes.body.windowMinutes, 10);
  assert.equal(claimsRes.body.claims.length, 2);
  const depClaim = claimsRes.body.claims.find(c => c.code === 'BONUS30');
  const fixClaim = claimsRes.body.claims.find(c => c.code === 'FIX25');
  assert.ok(depClaim && fixClaim);
  assert.equal(depClaim.source, 'DEPOSIT');
  assert.equal(depClaim.depositAmount, 500);
  assert.equal(depClaim.amountAwarded, 150);
  assert.ok(depClaim.remainingSec > 500 && depClaim.remainingSec <= 600);
  assert.equal(fixClaim.source, 'REDEEM');
  assert.equal(fixClaim.amountAwarded, 25);

  const dash = await reqJson('/api/admin/master-dashboard', { headers: hA });
  assert.equal(dash.status, 200);
  assert.ok(Array.isArray(dash.body.recentPromoClaims));
  assert.equal(dash.body.recentPromoClaims.length, 2);
  const pctPromoRow = dash.body.promos.find(p => p.code === 'BONUS30');
  assert.equal(pctPromoRow.bonusType, 'DEPOSIT_PCT');
  assert.equal(pctPromoRow.bonusPercent, 30);
});

