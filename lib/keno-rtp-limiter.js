'use strict';

const crypto = require('crypto');

const KENO_GAMES = ['KenoFast', 'ClassicKeno'];
const DEFAULT_TARGET_RTP = 0.70;
const MIN_KENO_RTP = 0.20;
const MAX_KENO_RTP = 1.00;
const NATURAL_KENO_RTP = 0.90;
const HIGH_BALANCE_THRESHOLD = 150;
const SEVERE_BALANCE_THRESHOLD = 250;
const HIGH_PROFIT_THRESHOLD = 1000;
const SEVERE_PROFIT_THRESHOLD = 2500;
const DEFAULT_MAX_TICKETS_PER_ROUND = 20;
const DEFAULT_MAX_STAKE_PER_ROUND = 2000;

function r2(n) {
  return Math.round(Number(n) * 100) / 100;
}

function normalizeKenoRtp(raw) {
  const x = parseFloat(raw);
  if (!Number.isFinite(x)) return null;
  const ratio = x > 1 ? x / 100 : x;
  if (ratio < MIN_KENO_RTP || ratio > MAX_KENO_RTP) return null;
  return Math.round(ratio * 1000) / 1000;
}

function createKenoRtpLimiter({ enabled = true, targetRtp = DEFAULT_TARGET_RTP } = {}) {
  const state = {
    enabled: Boolean(enabled),
    targetRtp: normalizeKenoRtp(targetRtp) ?? DEFAULT_TARGET_RTP,
    games: {
      KenoFast: { bets: 0, wagered: 0, paid: 0 },
      ClassicKeno: { bets: 0, wagered: 0, paid: 0 }
    },
    reservations: new Map(), // id -> { game, wager, payout, createdAt }
    roundUsage: new Map(),   // `${game}:${roundId}:${userId}` -> { count, stake, ts }
    nextResId: 1,
    adjustedRounds: 0,
    lastScale: 1,
    resetAt: null
  };

  function setConfig({ enabled: en, targetRtp: rtp } = {}) {
    if (typeof en === 'boolean') state.enabled = en;
    if (rtp !== undefined) {
      const norm = normalizeKenoRtp(rtp);
      if (norm !== null) state.targetRtp = norm;
    }
    return getSnapshot();
  }

  function hydrateStats(rows) {
    state.games.KenoFast = { bets: 0, wagered: 0, paid: 0 };
    state.games.ClassicKeno = { bets: 0, wagered: 0, paid: 0 };
    state.reservations.clear();
    if (!Array.isArray(rows)) return getSnapshot();
    for (const row of rows) {
      const g = row?.game_name || row?.game;
      if (!KENO_GAMES.includes(g)) continue;
      state.games[g].bets += Number(row.bets || 0) || 0;
      state.games[g].wagered = r2(state.games[g].wagered + (Number(row.wagered || 0) || 0));
      state.games[g].paid = r2(state.games[g].paid + (Number(row.paid || 0) || 0));
    }
    return getSnapshot();
  }

  function resetStats() {
    state.games.KenoFast = { bets: 0, wagered: 0, paid: 0 };
    state.games.ClassicKeno = { bets: 0, wagered: 0, paid: 0 };
    state.reservations.clear();
    state.roundUsage.clear();
    state.adjustedRounds = 0;
    state.lastScale = 1;
    state.resetAt = new Date().toISOString();
    return getSnapshot();
  }

  function pruneStaleState(now = Date.now()) {
    for (const [id, r] of state.reservations) {
      if (now - r.createdAt > 120000) state.reservations.delete(id);
    }
    for (const [k, v] of state.roundUsage) {
      if (now - v.ts > 300000) state.roundUsage.delete(k);
    }
  }

  function effectiveTotals(gameName) {
    const fk = { ...state.games.KenoFast };
    const ck = { ...state.games.ClassicKeno };
    for (const r of state.reservations.values()) {
      const t = r.game === 'ClassicKeno' ? ck : fk;
      t.bets += 1;
      t.wagered = r2(t.wagered + r.wager);
      t.paid = r2(t.paid + r.payout);
    }
    const gTotals = gameName === 'ClassicKeno' ? ck : fk;
    const combBets = fk.bets + ck.bets;
    const combWagered = r2(fk.wagered + ck.wagered);
    const combPaid = r2(fk.paid + ck.paid);
    return {
      game: {
        bets: gTotals.bets,
        wagered: gTotals.wagered,
        paid: gTotals.paid,
        liveRtp: gTotals.wagered > 0 ? gTotals.paid / gTotals.wagered : 0
      },
      combined: {
        bets: combBets,
        wagered: combWagered,
        paid: combPaid,
        liveRtp: combWagered > 0 ? combPaid / combWagered : 0
      }
    };
  }

  function checkAndTrackRoundQuota(gameName, roundId, userId, wager, opts = {}) {
    if (!userId || roundId === undefined || roundId === null) return { allowed: true };
    const maxTickets = Number.isFinite(Number(opts.maxTickets)) ? Number(opts.maxTickets) : DEFAULT_MAX_TICKETS_PER_ROUND;
    const maxStake = Number.isFinite(Number(opts.maxStakePerRound)) ? Number(opts.maxStakePerRound) : DEFAULT_MAX_STAKE_PER_ROUND;
    const now = Date.now();
    if (state.roundUsage.size > 500) pruneStaleState(now);
    const key = `${gameName}:${roundId}:${userId}`;
    const cur = state.roundUsage.get(key) || { count: 0, stake: 0, ts: now };
    if (cur.count >= maxTickets) {
      return { allowed: false, reason: `Maximum ${maxTickets} Keno tickets allowed per round` };
    }
    if (r2(cur.stake + (Number(wager) || 0)) > maxStake) {
      return { allowed: false, reason: `Maximum ${maxStake} ETB total stake allowed per round` };
    }
    state.roundUsage.set(key, { count: cur.count + 1, stake: r2(cur.stake + (Number(wager) || 0)), ts: now });
    return { allowed: true, count: cur.count + 1, stake: r2(cur.stake + (Number(wager) || 0)) };
  }

  /**
   * Win-probability gate for KenoFast & ClassicKeno.
   * NEVER shrinks winning payout multipliers from KENO_PAYTABLE:
   * each winning hit either pays the full paytable payout (`basePayout`) OR loses (`0`).
   * - Tracks BOTH per-game and combined live RTP (so KenoFast cannot burn ClassicKeno surplus).
   * - Removes probability floors when over target or exceeding remaining RTP budget.
   * - Suppresses wins for high-balance (>150 ETB) AND cumulative net-winner (>1000 ETB profit) accounts.
   */
  function evaluate({ gameName, wager, basePayout, playerBalance, playerNetProfit, targetRtp }) {
    const g = KENO_GAMES.includes(gameName) ? gameName : 'KenoFast';
    const w = Math.max(0, Number(wager) || 0);
    const rawPay = Math.max(0, r2(basePayout));
    const target = normalizeKenoRtp(targetRtp) ?? state.targetRtp;
    state.targetRtp = target;

    const eff = effectiveTotals(g);
    const gTotals = eff.game;
    const cTotals = eff.combined;
    const projectedGameWagered = gTotals.wagered + w;
    const projectedCombWagered = cTotals.wagered + w;
    const projectedGameRtp = projectedGameWagered > 0 ? (gTotals.paid + rawPay) / projectedGameWagered : 0;
    const projectedCombRtp = projectedCombWagered > 0 ? (cTotals.paid + rawPay) / projectedCombWagered : 0;
    const currentLiveRtp = Math.max(gTotals.liveRtp, cTotals.liveRtp);
    const projectedLiveRtp = Math.max(projectedGameRtp, projectedCombRtp);

    const pb = (playerBalance !== undefined && playerBalance !== null && Number.isFinite(Number(playerBalance)))
      ? Number(playerBalance)
      : null;
    const pnp = (playerNetProfit !== undefined && playerNetProfit !== null && Number.isFinite(Number(playerNetProfit)))
      ? Number(playerNetProfit)
      : null;

    if (!state.enabled || !(rawPay > 0)) {
      state.lastScale = 1;
      return {
        payout: rawPay,
        adjusted: false,
        highBalanceSuppressed: false,
        scale: 1,
        liveRtpPct: r2(currentLiveRtp * 100),
        targetRtpPct: r2(target * 100),
        game: g
      };
    }

    const mult = w > 0 ? rawPay / w : 0;

    // 1. High-balance (> 150 ETB) OR cumulative net-winner (> 1000 ETB profit) suppression
    const isSevereAccount = (pb !== null && pb > SEVERE_BALANCE_THRESHOLD) || (pnp !== null && pnp > SEVERE_PROFIT_THRESHOLD);
    const isHighAccount = (pb !== null && pb > HIGH_BALANCE_THRESHOLD) || (pnp !== null && pnp > HIGH_PROFIT_THRESHOLD);
    if (isHighAccount) {
      let hbKeep = 0;
      if (!isSevereAccount && mult <= 2 && rawPay <= Math.max(w * 2, 20) && currentLiveRtp < target * 0.70 && projectedLiveRtp <= target * 0.85) {
        hbKeep = Math.min(0.04, target * 0.10);
      }
      const roll = crypto.randomInt(0, 1e6) / 1e6;
      const finalPayout = roll < hbKeep ? rawPay : 0;
      const adjusted = finalPayout < rawPay;
      if (adjusted) state.adjustedRounds += 1;
      state.lastScale = finalPayout > 0 ? 1 : 0;
      return {
        payout: finalPayout,
        adjusted,
        highBalanceSuppressed: true,
        scale: state.lastScale,
        liveRtpPct: r2(currentLiveRtp * 100),
        targetRtpPct: r2(target * 100),
        game: g
      };
    }

    // 2. Modest-win fast-path only when strictly under target with real volume and safe payout size
    if (
      gTotals.wagered >= 500 &&
      rawPay <= 300 &&
      mult <= 15 &&
      currentLiveRtp <= target * 0.85 &&
      projectedLiveRtp <= target
    ) {
      state.lastScale = 1;
      return {
        payout: rawPay,
        adjusted: false,
        highBalanceSuppressed: false,
        scale: 1,
        liveRtpPct: r2(currentLiveRtp * 100),
        targetRtpPct: r2(target * 100),
        game: g
      };
    }

    // 3. Strict win-probability gate calibrated to targetRtp (NO positive floor bypasses when over target!)
    let keepProb = Math.min(1, target / NATURAL_KENO_RTP);

    if (currentLiveRtp > target) {
      const overRatio = currentLiveRtp / Math.max(target, 0.05);
      if (overRatio >= 1.15) {
        // Over target by >=15% (e.g. 34.5%+ on 30% target, or 131.86%) -> block ALL net wins until recovered
        keepProb = (overRatio < 1.30 && mult <= 1 && projectedLiveRtp < currentLiveRtp) ? 0.02 : 0;
      } else if (rawPay > 1000 || mult >= 20 || projectedLiveRtp > target * 1.15) {
        keepProb = 0;
      } else {
        keepProb *= Math.pow(target / currentLiveRtp, 3);
      }
    } else if (gTotals.wagered > 0 && currentLiveRtp < target * 0.85 && projectedLiveRtp <= target) {
      keepProb = Math.min(0.95, keepProb * 1.10);
    }

    // Strict RTP budget guard: never allow big payouts to breach target RTP
    const gameCushion = Math.max(0, projectedGameWagered * target - gTotals.paid);
    const combCushion = Math.max(0, projectedCombWagered * target - cTotals.paid);
    const strictCushion = Math.min(gameCushion, combCushion);

    if (projectedLiveRtp > target) {
      if (rawPay >= 500 || mult >= 20 || projectedLiveRtp > target * 1.15) {
        keepProb = 0;
      } else {
        // Small payouts (<= 500 ETB, < 20x) only allowed if tiny surplus cushion exists near startup
        const softCushion = Math.max(0, projectedGameWagered * (target * 1.05) - gTotals.paid);
        const factor = softCushion / Math.max(1, rawPay);
        keepProb *= Math.min(1, Math.max(0, factor));
      }
    } else if (rawPay > 1000 || mult >= 20) {
      // Even under target, big wins are gated strictly by real surplus cushion and multiplier odds
      if (rawPay > strictCushion) {
        keepProb = 0;
      } else {
        const multDamp = Math.min(1, 10 / Math.max(1, mult));
        keepProb = Math.min(keepProb, (target / NATURAL_KENO_RTP) * multDamp * Math.min(1, strictCushion / Math.max(1, rawPay)));
      }
    }

    keepProb = Math.max(0, Math.min(1, keepProb));
    const roll = crypto.randomInt(0, 1e6) / 1e6;
    const finalPayout = roll < keepProb ? rawPay : 0;
    const adjusted = finalPayout < rawPay;
    if (adjusted) state.adjustedRounds += 1;
    state.lastScale = finalPayout > 0 ? 1 : 0;

    return {
      payout: finalPayout,
      adjusted,
      highBalanceSuppressed: false,
      scale: state.lastScale,
      liveRtpPct: r2(currentLiveRtp * 100),
      targetRtpPct: r2(target * 100),
      game: g
    };
  }

  function apply(params) {
    return evaluate(params);
  }

  function applyAndReserve(params) {
    const res = evaluate(params);
    const id = state.nextResId++;
    state.reservations.set(id, {
      game: res.game,
      wager: Math.max(0, Number(params?.wager) || 0),
      payout: res.payout,
      createdAt: Date.now()
    });
    return { ...res, reservationId: id };
  }

  function commitReservation(reservationId, wager, finalPayout) {
    const r = state.reservations.get(reservationId);
    if (r) {
      state.reservations.delete(reservationId);
      recordRound(r.game, wager, finalPayout);
    }
    return getSnapshot();
  }

  function releaseReservation(reservationId) {
    state.reservations.delete(reservationId);
  }

  function recordRound(gameName, wager, finalPayout) {
    const g = KENO_GAMES.includes(gameName) ? gameName : 'KenoFast';
    const w = Math.max(0, Number(wager) || 0);
    const p = Math.max(0, Number(finalPayout) || 0);
    state.games[g].bets += 1;
    state.games[g].wagered = r2(state.games[g].wagered + w);
    state.games[g].paid = r2(state.games[g].paid + p);
    return getSnapshot();
  }

  function getSnapshot() {
    const fk = state.games.KenoFast;
    const ck = state.games.ClassicKeno;
    const bets = fk.bets + ck.bets;
    const wagered = r2(fk.wagered + ck.wagered);
    const paid = r2(fk.paid + ck.paid);
    const liveRtp = wagered > 0 ? paid / wagered : 0;
    return {
      enabled: state.enabled,
      targetRtpPct: r2(state.targetRtp * 100),
      combined: {
        bets,
        wagered,
        paid,
        rtpPct: r2(liveRtp * 100),
        overTarget: state.enabled && wagered > 0 && liveRtp > state.targetRtp
      },
      games: {
        KenoFast: {
          bets: fk.bets,
          wagered: fk.wagered,
          paid: fk.paid,
          rtpPct: fk.wagered > 0 ? r2((fk.paid / fk.wagered) * 100) : 0
        },
        ClassicKeno: {
          bets: ck.bets,
          wagered: ck.wagered,
          paid: ck.paid,
          rtpPct: ck.wagered > 0 ? r2((ck.paid / ck.wagered) * 100) : 0
        }
      },
      adjustedRounds: state.adjustedRounds,
      lastScale: state.lastScale,
      resetAt: state.resetAt
    };
  }

  return {
    setConfig,
    hydrateStats,
    resetStats,
    checkAndTrackRoundQuota,
    apply,
    applyAndReserve,
    commitReservation,
    releaseReservation,
    recordRound,
    getSnapshot
  };
}

module.exports = {
  KENO_GAMES,
  MIN_KENO_RTP,
  MAX_KENO_RTP,
  HIGH_BALANCE_THRESHOLD,
  HIGH_PROFIT_THRESHOLD,
  normalizeKenoRtp,
  createKenoRtpLimiter
};
