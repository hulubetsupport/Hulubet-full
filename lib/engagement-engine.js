'use strict';

const r2 = n => Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;

const EAT_OFFSET_MS = 3 * 60 * 60 * 1000;

function getEatDayKey(nowMs = Date.now()) {
  const d = new Date(nowMs + EAT_OFFSET_MS);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function getPrevEatDayKey(dayKey) {
  const [y, m, d] = String(dayKey || '').split('-').map(Number);
  if (!y || !m || !d) return '';
  const dt = new Date(Date.UTC(y, m - 1, d) - 24 * 3600 * 1000);
  return dt.toISOString().slice(0, 10);
}

// =========================================================================
// 1. GRAND WAGER TOURNAMENT + HAPPY HOUR 2x + DEPOSIT BOOST
// =========================================================================

function createDefaultTournamentConfig(nowMs = Date.now()) {
  return {
    id: 'T25K_1',
    title: '25K Grand Wager Tournament',
    enabled: true,
    prizePool: 10000,
    winnersCount: 15,
    minWagerToQualify: 100,
    startsAt: new Date(nowMs).toISOString(),
    endsAt: new Date(nowMs + 7 * 24 * 60 * 60 * 1000).toISOString(),
    happyHourEnabled: true,
    happyHourStartEat: 19,
    happyHourEndEat: 22,
    happyHourMult: 2,
    depositBoostEnabled: true,
    depositBoostMin: 300,
    depositBoostPoints: 150
  };
}

function normalizeTournamentConfig(raw, nowMs = Date.now()) {
  const def = createDefaultTournamentConfig(nowMs);
  if (!raw || typeof raw !== 'object') return def;
  const id = String(raw.id || def.id).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40) || def.id;
  const title = String(raw.title || def.title).replace(/[<>]/g, '').trim().slice(0, 80) || def.title;
  const enabled = raw.enabled === undefined ? def.enabled : Boolean(raw.enabled);
  const prizePool = Math.max(500, Math.min(500000, r2(raw.prizePool ?? def.prizePool) || def.prizePool));
  const winnersCount = Math.max(3, Math.min(20, Math.round(Number(raw.winnersCount ?? def.winnersCount) || def.winnersCount)));
  const minWagerToQualify = Math.max(0, Math.min(50000, r2(raw.minWagerToQualify ?? def.minWagerToQualify) || 0));

  const startsMs = Date.parse(raw.startsAt || '');
  const endsMs = Date.parse(raw.endsAt || '');
  const startsAt = Number.isFinite(startsMs) ? new Date(startsMs).toISOString() : def.startsAt;
  const endsAt = Number.isFinite(endsMs) && endsMs > Date.parse(startsAt)
    ? new Date(endsMs).toISOString()
    : new Date(Date.parse(startsAt) + 7 * 24 * 60 * 60 * 1000).toISOString();

  const happyHourEnabled = raw.happyHourEnabled === undefined ? def.happyHourEnabled : Boolean(raw.happyHourEnabled);
  const hhStartRaw = Math.round(Number(raw.happyHourStartEat ?? def.happyHourStartEat));
  const hhEndRaw = Math.round(Number(raw.happyHourEndEat ?? def.happyHourEndEat));
  const happyHourStartEat = Number.isFinite(hhStartRaw) ? ((hhStartRaw % 24) + 24) % 24 : def.happyHourStartEat;
  const happyHourEndEat = Number.isFinite(hhEndRaw) ? ((hhEndRaw % 24) + 24) % 24 : def.happyHourEndEat;
  const happyHourMult = Math.max(1.5, Math.min(5, r2(raw.happyHourMult ?? def.happyHourMult) || def.happyHourMult));

  const depositBoostEnabled = raw.depositBoostEnabled === undefined ? def.depositBoostEnabled : Boolean(raw.depositBoostEnabled);
  const depositBoostMin = Math.max(100, Math.min(50000, r2(raw.depositBoostMin ?? def.depositBoostMin) || def.depositBoostMin));
  const depositBoostPoints = Math.max(10, Math.min(5000, Math.round(Number(raw.depositBoostPoints ?? def.depositBoostPoints) || def.depositBoostPoints)));

  return {
    id,
    title,
    enabled,
    prizePool,
    winnersCount,
    minWagerToQualify,
    startsAt,
    endsAt,
    happyHourEnabled,
    happyHourStartEat,
    happyHourEndEat,
    happyHourMult,
    depositBoostEnabled,
    depositBoostMin,
    depositBoostPoints
  };
}

function getHappyHourState(cfg, nowMs = Date.now()) {
  const c = normalizeTournamentConfig(cfg, nowMs);
  const eatDate = new Date(nowMs + EAT_OFFSET_MS);
  const eatHour = eatDate.getUTCHours();
  let active = false;
  if (c.enabled && c.happyHourEnabled) {
    if (c.happyHourStartEat === c.happyHourEndEat) {
      active = true;
    } else if (c.happyHourStartEat < c.happyHourEndEat) {
      active = eatHour >= c.happyHourStartEat && eatHour < c.happyHourEndEat;
    } else {
      active = eatHour >= c.happyHourStartEat || eatHour < c.happyHourEndEat;
    }
  }
  const pad = h => String(h).padStart(2, '0') + ':00';
  return {
    enabled: c.happyHourEnabled,
    active,
    multiplier: active ? c.happyHourMult : 1,
    configuredMultiplier: c.happyHourMult,
    currentEatHour: eatHour,
    startEat: c.happyHourStartEat,
    endEat: c.happyHourEndEat,
    windowLabel: `${pad(c.happyHourStartEat)} - ${pad(c.happyHourEndEat)} EAT`
  };
}

function computeTournamentPointsForBet(wager, cfg, nowMs = Date.now()) {
  const w = r2(wager);
  if (!(w > 0)) return { points: 0, multiplier: 1, isHappyHour: false };
  const c = normalizeTournamentConfig(cfg, nowMs);
  if (!c.enabled) return { points: 0, multiplier: 1, isHappyHour: false };
  const hh = getHappyHourState(c, nowMs);
  const mult = hh.active ? hh.multiplier : 1;
  return {
    points: r2(w * mult),
    multiplier: mult,
    isHappyHour: hh.active
  };
}

function computeTournamentPrizeShares(prizePool, winnersCount = 15) {
  const pool = Math.max(0, r2(prizePool));
  const count = Math.max(1, Math.min(20, Math.round(Number(winnersCount) || 15)));
  const rawWeights = [];
  for (let i = 0; i < count; i++) {
    if (i === 0) rawWeights.push(30);
    else if (i === 1) rawWeights.push(18);
    else if (i === 2) rawWeights.push(12);
    else if (i < 5) rawWeights.push(7);
    else if (i < 10) rawWeights.push(3.2);
    else rawWeights.push(2);
  }
  const sumW = rawWeights.reduce((a, b) => a + b, 0);
  const shares = rawWeights.map(w => r2((pool * w) / sumW));
  const allocated = r2(shares.reduce((a, b) => a + b, 0));
  if (shares.length && allocated !== pool) {
    shares[0] = r2(shares[0] + (pool - allocated));
  }
  return shares;
}

// =========================================================================
// 2. PAID VIP MYSTERY BOX / GOLD SPIN
// =========================================================================

const VIP_BOX_TIERS = {
  25: {
    cost: 25,
    name: 'Silver 25K Box',
    slices: [
      { label: 'Try Again', mult: 0, payout: 0, color: '#334155' },
      { label: '10 ETB', mult: 0.4, payout: 10, color: '#0284c7' },
      { label: '20 ETB', mult: 0.8, payout: 20, color: '#0ea5e9' },
      { label: '40 ETB', mult: 1.6, payout: 40, color: '#10b981' },
      { label: '100 ETB', mult: 4.0, payout: 100, color: '#8b5cf6' },
      { label: '500 JACKPOT', mult: 20.0, payout: 500, color: '#f59e0b' }
    ]
  },
  50: {
    cost: 50,
    name: 'Gold 25K Box',
    slices: [
      { label: 'Try Again', mult: 0, payout: 0, color: '#334155' },
      { label: '20 ETB', mult: 0.4, payout: 20, color: '#0284c7' },
      { label: '40 ETB', mult: 0.8, payout: 40, color: '#0ea5e9' },
      { label: '80 ETB', mult: 1.6, payout: 80, color: '#10b981' },
      { label: '200 ETB', mult: 4.0, payout: 200, color: '#8b5cf6' },
      { label: '1,000 JACKPOT', mult: 20.0, payout: 1000, color: '#f59e0b' }
    ]
  },
  100: {
    cost: 100,
    name: 'Royal 25K Box',
    slices: [
      { label: 'Try Again', mult: 0, payout: 0, color: '#334155' },
      { label: '35 ETB', mult: 0.35, payout: 35, color: '#0284c7' },
      { label: '80 ETB', mult: 0.8, payout: 80, color: '#0ea5e9' },
      { label: '180 ETB', mult: 1.8, payout: 180, color: '#10b981' },
      { label: '500 ETB', mult: 5.0, payout: 500, color: '#8b5cf6' },
      { label: '2,500 JACKPOT', mult: 25.0, payout: 2500, color: '#f59e0b' }
    ]
  }
};

function normalizeVipBoxRtp(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  let v = Number(raw);
  if (!Number.isFinite(v)) return null;
  if (v > 1) v /= 100;
  if (!(v >= 0.50 && v <= 0.85)) return null;
  return Math.round(v * 1000) / 1000;
}

function getVipBoxWeights(tier, targetRtp = 0.70) {
  const rtp = normalizeVipBoxRtp(targetRtp) ?? 0.70;
  const s = tier.slices;
  // Excitement tail probabilities (keep jackpots rare & thrilling)
  const p5 = tier.cost === 100 ? 0.004 : 0.005; // Jackpot (20x or 25x)
  const p4 = tier.cost === 100 ? 0.025 : 0.032; // Big win (4x or 5x)
  const evTail = p5 * s[5].mult + p4 * s[4].mult;
  const remEv = Math.max(0.05, rtp - evTail);
  const remMass = 1 - p5 - p4;

  // Distribute remaining EV cleanly across slices 1, 2, 3 while keeping slice 0 positive
  let p3 = Math.min(remMass * 0.35, (remEv * 0.52) / s[3].mult);
  let p2 = Math.min(remMass * 0.40, (remEv * 0.30) / s[2].mult);
  let p1 = Math.max(0, (remEv - p3 * s[3].mult - p2 * s[2].mult) / s[1].mult);

  if (p1 + p2 + p3 > remMass) {
    // Rebalance slightly upward into s[3] / s[2] so probabilities fit inside remMass
    p3 = Math.min(remMass * 0.45, remEv / s[3].mult);
    const leftAfter3 = Math.max(0, remEv - p3 * s[3].mult);
    p2 = Math.min(remMass - p3, leftAfter3 / s[2].mult);
    p1 = Math.max(0, (leftAfter3 - p2 * s[2].mult) / s[1].mult);
  }
  const p0 = Math.max(0, 1 - (p1 + p2 + p3 + p4 + p5));
  return [p0, p1, p2, p3, p4, p5];
}

function rollVipBoxOutcome({ tierCost = 25, targetRtp = 0.70, randFn = Math.random } = {}) {
  const costKey = Number(tierCost);
  const tier = VIP_BOX_TIERS[costKey];
  if (!tier) return null;
  const weights = getVipBoxWeights(tier, targetRtp);
  const r = Math.min(0.999999999, Math.max(0, Number(randFn())));
  let acc = 0;
  let idx = 0;
  for (let i = 0; i < weights.length; i++) {
    acc += weights[i];
    if (r < acc || i === weights.length - 1) {
      idx = i;
      break;
    }
  }
  const slice = tier.slices[idx];
  return {
    tierCost: tier.cost,
    tierName: tier.name,
    sliceIndex: idx,
    label: slice.label,
    multiplier: slice.mult,
    payout: r2(slice.payout),
    slices: tier.slices,
    weights
  };
}

// =========================================================================
// 3. DAILY MISSIONS & STREAK SYSTEM
// =========================================================================

const DAILY_MISSIONS = [
  {
    id: 'keno_rounds',
    title: 'Keno Fever',
    amTitle: 'Keno 10 ዙር ተጫወት',
    desc: 'Play 10 rounds of Fast Keno or Classic Keno today',
    target: 10,
    unit: 'rounds',
    reward: 10,
    category: 'keno'
  },
  {
    id: 'aviator_5',
    title: 'Crash & Arcade Dash',
    amTitle: 'Crash / Arcade 5 ዙር ተጫወት',
    desc: 'Play 5 rounds on Aviator, Jet-X, Chicken or Plinko today',
    target: 5,
    unit: 'rounds',
    reward: 10,
    category: 'crash'
  },
  {
    id: 'slot_300',
    title: 'Slot Spinner',
    amTitle: 'Slots ላይ 300 ብር ተጫወት',
    desc: 'Wager 300 ETB on any Slot game today',
    target: 300,
    unit: 'ETB',
    reward: 20,
    category: 'slots'
  },
  {
    id: 'wager_200',
    title: 'Daily Volume Pro',
    amTitle: 'በድምሩ 200 ብር Wager አድርግ',
    desc: 'Wager 200 ETB total across any games today',
    target: 200,
    unit: 'ETB',
    reward: 15,
    category: 'wager'
  },
  {
    id: 'deposit_today',
    title: '25K Power Deposit',
    amTitle: '300+ ብር Deposit አድርግ',
    desc: 'Complete a 300+ ETB deposit today (+150 Tourney Pts too)',
    target: 300,
    unit: 'ETB',
    reward: 25,
    category: 'deposit'
  }
];

const KENO_SET = new Set(['KenoFast', 'ClassicKeno']);
const ARCADE_CRASH_SET = new Set([
  'Aviator', 'JetX', 'ChickenRoad2', 'LuckyChicken',
  'RoastedChicken', 'WeyalaRoad', 'AbyssiniaMines', 'AviaMasters', 'Plinko', 'PlinkoX', 'MegaBlock', 'Roulette'
]);
const SLOTS_SET = new Set([
  'Slot777', 'Buffalo', 'YoungBuffalo', 'HitCoins2', 'WinningClover5', 'MultiHotMegawin', 'SafariSimba'
]);

function computeBetMissionIncrements({ gameName, wager, betsCount = 1 }) {
  const w = r2(wager);
  const cnt = Math.max(1, Math.round(Number(betsCount) || 1));
  if (!(w > 0)) return [];
  const deltas = [{ missionId: 'wager_200', delta: w }];
  if (KENO_SET.has(gameName)) {
    deltas.push({ missionId: 'keno_rounds', delta: cnt });
  } else if (ARCADE_CRASH_SET.has(gameName)) {
    deltas.push({ missionId: 'aviator_5', delta: cnt });
  } else if (SLOTS_SET.has(gameName)) {
    deltas.push({ missionId: 'slot_300', delta: w });
  }
  return deltas;
}

function formatMissionsStatus(rows = [], dayKey = getEatDayKey(), streakInfo = null) {
  const byId = new Map();
  for (const row of rows) {
    if (!row || (row.day_key && row.day_key !== dayKey)) continue;
    byId.set(String(row.mission_id), {
      progress: r2(row.progress || 0),
      claimed: Boolean(row.claimed)
    });
  }
  const missions = DAILY_MISSIONS.map(m => {
    const cur = byId.get(m.id) || { progress: 0, claimed: false };
    const clamped = Math.min(m.target, r2(cur.progress));
    const pct = Math.min(100, Math.round((clamped / m.target) * 100));
    const completed = cur.progress >= m.target;
    return {
      ...m,
      progress: clamped,
      rawProgress: r2(cur.progress),
      pct,
      completed,
      claimed: cur.claimed,
      canClaim: completed && !cur.claimed
    };
  });
  return {
    dayKey,
    missions,
    completedCount: missions.filter(m => m.completed).length,
    claimableCount: missions.filter(m => m.canClaim).length,
    streakDays: Number(streakInfo?.streakDays || 0),
    streakNextBonus: Number(streakInfo?.streakDays || 0) >= 3 ? 75 : 25,
    streakNextTarget: Number(streakInfo?.streakDays || 0) >= 3 ? 7 : 3
  };
}

module.exports = {
  getEatDayKey,
  getPrevEatDayKey,
  createDefaultTournamentConfig,
  normalizeTournamentConfig,
  getHappyHourState,
  computeTournamentPointsForBet,
  computeTournamentPrizeShares,
  VIP_BOX_TIERS,
  normalizeVipBoxRtp,
  getVipBoxWeights,
  rollVipBoxOutcome,
  DAILY_MISSIONS,
  computeBetMissionIncrements,
  formatMissionsStatus
};
