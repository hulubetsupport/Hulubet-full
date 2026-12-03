'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  CHAT_RETENTION_MS,
  MIN_RAIN_WINNERS,
  MAX_RAIN_WINNERS,
  validateRainInput,
  hourlyRainSlotKey,
  formatRainDrop
} = require('./chat-rain');

test('CHAT_RETENTION_MS is 10 minutes and winner bounds are 10..20', () => {
  assert.equal(CHAT_RETENTION_MS, 600000);
  assert.equal(MIN_RAIN_WINNERS, 10);
  assert.equal(MAX_RAIN_WINNERS, 20);
});

test('validateRainInput enforces 1..500 ETB and 10..20 max winners', () => {
  assert.equal(validateRainInput({ amountPerWinner: 0.5, maxWinners: 15 }).ok, false);
  assert.equal(validateRainInput({ amountPerWinner: 501, maxWinners: 15 }).ok, false);
  assert.equal(validateRainInput({ amountPerWinner: 10, maxWinners: 9 }).ok, false);
  assert.equal(validateRainInput({ amountPerWinner: 10, maxWinners: 21 }).ok, false);

  const valid = validateRainInput({
    amountPerWinner: 10,
    maxWinners: 15,
    durationMinutes: 12,
    note: 'Hourly Promo Rain\nGood luck!'
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.data.amountPerWinner, 10);
  assert.equal(valid.data.maxWinners, 15);
  assert.equal(valid.data.durationMinutes, 12);
  assert.equal(valid.data.note, 'Hourly Promo Rain Good luck!');
});

test('hourlyRainSlotKey computes Africa/Addis_Ababa UTC+3 hourly slot', () => {
  // 2026-12-03T21:15:00Z -> 2026-12-04 00:15 EAT
  const slot = hourlyRainSlotKey(new Date('2026-12-03T21:15:00.000Z'));
  assert.equal(slot, '2026-12-04-00');
});

test('formatRainDrop calculates remainingSlots, expiry, and canClaim accurately', () => {
  const now = Date.parse('2026-12-03T12:00:00.000Z');
  const active = formatRainDrop({
    rain_id: 'RAIN-1',
    amount_per_winner: 5,
    max_winners: 15,
    claimed_count: 6,
    status: 'ACTIVE',
    expires_at: new Date(now + 300000).toISOString()
  }, { userClaimed: false, nowMs: now });

  assert.equal(active.remainingSlots, 9);
  assert.equal(active.isActive, true);
  assert.equal(active.canClaim, true);

  const claimed = formatRainDrop({
    rain_id: 'RAIN-1',
    amount_per_winner: 5,
    max_winners: 15,
    claimed_count: 6,
    status: 'ACTIVE',
    expires_at: new Date(now + 300000).toISOString()
  }, { userClaimed: true, nowMs: now });
  assert.equal(claimed.isActive, true);
  assert.equal(claimed.canClaim, false);

  const full = formatRainDrop({
    rain_id: 'RAIN-2',
    amount_per_winner: 5,
    max_winners: 10,
    claimed_count: 10,
    status: 'ACTIVE',
    expires_at: new Date(now + 300000).toISOString()
  }, { userClaimed: false, nowMs: now });
  assert.equal(full.isFull, true);
  assert.equal(full.isActive, false);
  assert.equal(full.canClaim, false);
});
