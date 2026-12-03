'use strict';

const VIP_TIERS = [
  { name: 'Bronze', minWagered: 0, cashbackPct: 10, rankBonus: 0, icon: '🥉', color: '#cd7f32' },
  { name: 'Silver', minWagered: 5000, cashbackPct: 12, rankBonus: 25, icon: '🥈', color: '#cbd5e1' },
  { name: 'Gold', minWagered: 25000, cashbackPct: 14, rankBonus: 100, icon: '🥇', color: '#fbbf24' },
  { name: 'VIP', minWagered: 100000, cashbackPct: 16, rankBonus: 300, icon: '👑', color: '#a855f7' }
];

const TIER_BY_KEY = new Map(VIP_TIERS.map(t => [t.name.toLowerCase(), t]));

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function parseClaimedTiers(raw) {
  if (!raw) return [];
  const items = Array.isArray(raw) ? raw : String(raw).split(',');
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const t = TIER_BY_KEY.get(String(item || '').trim().toLowerCase());
    if (t && !seen.has(t.name)) {
      seen.add(t.name);
      out.push(t.name);
    }
  }
  return out;
}

function serializeClaimedTiers(list) {
  const set = new Set(parseClaimedTiers(list));
  return VIP_TIERS.filter(t => set.has(t.name)).map(t => t.name).join(',');
}

function evaluateVipStatus({ totalWagered = 0, claimedTiers = '', baseCashbackPercent = 10 } = {}) {
  const wagered = Math.max(0, round2(totalWagered));
  const claimed = new Set(parseClaimedTiers(claimedTiers));
  const baseCb = Math.max(1, Math.min(50, Number(baseCashbackPercent) || 10));

  let tierIdx = 0;
  for (let i = VIP_TIERS.length - 1; i >= 0; i--) {
    if (wagered >= VIP_TIERS[i].minWagered) {
      tierIdx = i;
      break;
    }
  }

  const current = VIP_TIERS[tierIdx];
  const next = tierIdx < VIP_TIERS.length - 1 ? VIP_TIERS[tierIdx + 1] : null;
  const remainingToNext = next ? round2(Math.max(0, next.minWagered - wagered)) : 0;

  let progressPct = 100;
  if (next) {
    const span = Math.max(1, next.minWagered - current.minWagered);
    progressPct = Math.max(0, Math.min(100, round2(((wagered - current.minWagered) / span) * 100)));
  }

  const claimableRewards = [];
  let totalClaimableBonus = 0;
  for (let i = 0; i <= tierIdx; i++) {
    const t = VIP_TIERS[i];
    if (t.rankBonus > 0 && !claimed.has(t.name)) {
      claimableRewards.push({ tier: t.name, amount: t.rankBonus, icon: t.icon });
      totalClaimableBonus = round2(totalClaimableBonus + t.rankBonus);
    }
  }

  return {
    tier: current.name,
    tierIndex: tierIdx,
    icon: current.icon,
    color: current.color,
    minWagered: current.minWagered,
    totalWagered: wagered,
    cashbackPercent: Math.max(baseCb, current.cashbackPct),
    tierCashbackPercent: current.cashbackPct,
    nextTier: next ? next.name : null,
    nextTierMinWagered: next ? next.minWagered : null,
    nextTierBonus: next ? next.rankBonus : 0,
    nextTierCashbackPercent: next ? next.cashbackPct : current.cashbackPct,
    remainingToNext,
    progressPct,
    claimedTiers: [...claimed],
    claimableRewards,
    totalClaimableBonus,
    canClaimReward: totalClaimableBonus > 0,
    tiers: VIP_TIERS.map((t, idx) => ({
      name: t.name,
      icon: t.icon,
      color: t.color,
      minWagered: t.minWagered,
      cashbackPercent: Math.max(baseCb, t.cashbackPct),
      rankBonus: t.rankBonus,
      unlocked: idx <= tierIdx,
      claimed: claimed.has(t.name)
    }))
  };
}

function claimUnlockedVipRewards({ totalWagered = 0, claimedTiers = '' } = {}) {
  const status = evaluateVipStatus({ totalWagered, claimedTiers });
  if (!status.canClaimReward || status.totalClaimableBonus <= 0) {
    return {
      ok: false,
      amount: 0,
      newlyClaimedTiers: [],
      updatedClaimedCsv: serializeClaimedTiers(status.claimedTiers),
      status,
      reason: status.nextTier
        ? `Wager ${status.remainingToNext.toLocaleString('en-US')} more ETB to reach ${status.nextTier} and unlock +${status.nextTierBonus} ETB bonus.`
        : 'All VIP rank bonuses have already been claimed.'
    };
  }
  const newlyClaimedTiers = status.claimableRewards.map(r => r.tier);
  const updatedClaimedCsv = serializeClaimedTiers([...status.claimedTiers, ...newlyClaimedTiers]);
  const updatedStatus = evaluateVipStatus({ totalWagered, claimedTiers: updatedClaimedCsv });
  return {
    ok: true,
    amount: status.totalClaimableBonus,
    newlyClaimedTiers,
    updatedClaimedCsv,
    status: updatedStatus
  };
}

module.exports = {
  VIP_TIERS,
  parseClaimedTiers,
  serializeClaimedTiers,
  evaluateVipStatus,
  claimUnlockedVipRewards
};
