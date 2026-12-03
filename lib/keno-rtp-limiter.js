'use strict';

const crypto = require('crypto');

const KENO_GAMES = ['KenoFast', 'ClassicKeno'];
const DEFAULT_TARGET_RTP = 0.70;
const MIN_KENO_RTP = 0.20;
const MAX_KENO_RTP = 1.00;
const NATURAL_KENO_RTP = 0.90;
const HIGH_BALANCE_THRESHOLD = 150;
const SEVERE_BALANCE_THRESHOLD = 250;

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
    state.adjustedRounds = 0;
    state.lastScale = 1;
    state.resetAt = new Date().toISOString();
    return getSnapshot();
  }

  function combinedTotals() {
    const fk = state.games.KenoFast;
    const ck = state.games.ClassicKeno;
    const bets = fk.bets + ck.bets;
    const wagered = r2(fk.wagered + ck.wagered);
    const paid = r2(fk.paid + ck.paid);
    const liveRtp = wagered > 0 ? paid / wagered : 0;
    return { bets, wagered, paid, liveRtp };
  }

  /**
   * Win-probability gate for KenoFast & ClassicKeno.
   * NEVER reduces winning payout multipliers from KENO_PAYTABLE:
   * each winning hit either pays the full paytable payout (`basePayout`) OR loses (`0`).
   * - Calibrates win chance to track configured `targetRtp` (even down to 20%).
   * - Prevents low-stake (5-10 ETB) big-multiplier hits from pushing live RTP above target.
   * - Heavily suppresses wins for high-balance players (> 150 ETB balance).
   */
  function apply({ gameName, wager, basePayout, playerBalance, targetRtp }) {
    const g = KENO_GAMES.includes(gameName) ? gameName : 'KenoFast';
    const w = Math.max(0, Number(wager) || 0);
    const rawPay = Math.max(0, r2(basePayout));
    const target = normalizeKenoRtp(targetRtp) ?? state.targetRtp;
    state.targetRtp = target;

    const totals = combinedTotals();
    const projectedWagered = totals.wagered + w;
    const projectedLiveRtp = projectedWagered > 0 ? (totals.paid + rawPay) / projectedWagered : 0;
    const currentLiveRtp = totals.wagered > 0 ? totals.paid / totals.wagered : 0;
    const pb = (playerBalance !== undefined && playerBalance !== null && Number.isFinite(Number(playerBalance)))
      ? Number(playerBalance)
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

    // 1. High-balance suppression (> 150 ETB): never allow big wins, sharply eat balance down.
    if (pb !== null && pb > HIGH_BALANCE_THRESHOLD) {
      let hbKeep = 0;
      if (pb <= SEVERE_BALANCE_THRESHOLD && mult <= 2 && rawPay <= Math.max(w * 2, 20) && currentLiveRtp < target * 0.70) {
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

    // 2. Clear under-target headroom: full payout stays well under target RTP -> allow without blocking.
    if (totals.wagered > 0 && currentLiveRtp <= target * 0.85 && projectedLiveRtp <= target) {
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

    // 3. Win-probability gate calibrated to targetRtp without reducing payout size.
    let keepProb = Math.min(1, target / NATURAL_KENO_RTP);

    if (currentLiveRtp > target) {
      const overRatio = currentLiveRtp / Math.max(target, 0.05);
      if (overRatio >= 1.35) {
        // Severely over target -> deny net wins until live RTP drops back near target
        keepProb = mult <= 1.5 && projectedLiveRtp < currentLiveRtp ? 0.03 : 0;
      } else {
        keepProb *= Math.pow(target / currentLiveRtp, 2.5);
      }
    } else if (totals.wagered > 0 && currentLiveRtp < target * 0.85 && projectedLiveRtp <= target * 1.25) {
      keepProb = Math.min(0.95, keepProb * 1.15);
    }

    // Protect small bankroll / low-volume window from 5-10 ETB high-multiplier (50x/80x/150x+) spikes
    if (projectedLiveRtp > target * 1.20) {
      const cushion = Math.max(0, projectedWagered * (target * 1.15) - totals.paid);
      const spikeFactor = cushion / Math.max(1, rawPay);
      keepProb *= Math.min(1, Math.max(mult >= 10 ? 0.02 : 0.05, spikeFactor));
    }
    if (mult >= 15 && target < 0.85 && projectedLiveRtp > target) {
      keepProb = Math.min(keepProb, Math.max(0.01, (target / NATURAL_KENO_RTP) * (8 / mult)));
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
    const comb = combinedTotals();
    return {
      enabled: state.enabled,
      targetRtpPct: r2(state.targetRtp * 100),
      combined: {
        bets: comb.bets,
        wagered: comb.wagered,
        paid: comb.paid,
        rtpPct: r2(comb.liveRtp * 100),
        overTarget: state.enabled && comb.wagered > 0 && comb.liveRtp > state.targetRtp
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
    apply,
    recordRound,
    getSnapshot
  };
}

module.exports = {
  KENO_GAMES,
  MIN_KENO_RTP,
  MAX_KENO_RTP,
  HIGH_BALANCE_THRESHOLD,
  normalizeKenoRtp,
  createKenoRtpLimiter
};
