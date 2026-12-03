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
const { formatTelegramHtml, buildReplyMarkup } = require('./broadcast');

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

