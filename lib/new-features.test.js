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
