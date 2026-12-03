'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  VIP_TIERS,
  parseClaimedTiers,
  serializeClaimedTiers,
  evaluateVipStatus,
  claimUnlockedVipRewards
} = require('./vip-engine');

test('VIP tiers progress from Bronze -> Silver -> Gold -> VIP based on totalWagered', () => {
  assert.equal(VIP_TIERS.length, 4);

  const bronze = evaluateVipStatus({ totalWagered: 1200, claimedTiers: '', baseCashbackPercent: 10 });
  assert.equal(bronze.tier, 'Bronze');
  assert.equal(bronze.cashbackPercent, 10);
  assert.equal(bronze.nextTier, 'Silver');
  assert.equal(bronze.remainingToNext, 3800);
  assert.equal(bronze.progressPct, 24);
  assert.equal(bronze.canClaimReward, false);

  const silver = evaluateVipStatus({ totalWagered: 5000, claimedTiers: '' });
  assert.equal(silver.tier, 'Silver');
  assert.equal(silver.cashbackPercent, 12);
  assert.equal(silver.nextTier, 'Gold');
  assert.equal(silver.totalClaimableBonus, 25);
  assert.equal(silver.canClaimReward, true);

  const gold = evaluateVipStatus({ totalWagered: 26000, claimedTiers: 'Silver' });
  assert.equal(gold.tier, 'Gold');
  assert.equal(gold.cashbackPercent, 14);
  assert.equal(gold.nextTier, 'VIP');
  assert.equal(gold.totalClaimableBonus, 100);
  assert.deepEqual(gold.claimableRewards.map(r => r.tier), ['Gold']);

  const vip = evaluateVipStatus({ totalWagered: 150000, claimedTiers: 'Silver,Gold' });
  assert.equal(vip.tier, 'VIP');
  assert.equal(vip.cashbackPercent, 16);
  assert.equal(vip.nextTier, null);
  assert.equal(vip.progressPct, 100);
  assert.equal(vip.totalClaimableBonus, 300);
});

test('claimUnlockedVipRewards unlocks cumulative rank bonuses once per tier', () => {
  const skippedSilver = claimUnlockedVipRewards({ totalWagered: 30000, claimedTiers: '' });
  assert.equal(skippedSilver.ok, true);
  assert.equal(skippedSilver.amount, 125); // Silver 25 + Gold 100
  assert.deepEqual(skippedSilver.newlyClaimedTiers, ['Silver', 'Gold']);
  assert.equal(skippedSilver.updatedClaimedCsv, 'Silver,Gold');

  const doubleClaim = claimUnlockedVipRewards({ totalWagered: 30000, claimedTiers: skippedSilver.updatedClaimedCsv });
  assert.equal(doubleClaim.ok, false);
  assert.equal(doubleClaim.amount, 0);

  const reachedVip = claimUnlockedVipRewards({ totalWagered: 100000, claimedTiers: skippedSilver.updatedClaimedCsv });
  assert.equal(reachedVip.ok, true);
  assert.equal(reachedVip.amount, 300);
  assert.equal(reachedVip.updatedClaimedCsv, 'Silver,Gold,VIP');
});

test('parseClaimedTiers and serializeClaimedTiers normalize duplicates and casing', () => {
  assert.deepEqual(parseClaimedTiers('silver, GOLD, silver, invalid'), ['Silver', 'Gold']);
  assert.equal(serializeClaimedTiers(['VIP', 'Silver', 'vip']), 'Silver,VIP');
});
