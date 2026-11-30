'use strict';

const crypto = require('crypto');

const KENO_GAMES = ['KenoFast', 'ClassicKeno'];
const DEFAULT_TARGET_RTP = 0.70;
const MIN_KENO_RTP = 0.20;
const MAX_KENO_RTP = 1.00;
const MIN_DAMP_SCALE = 0.05;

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
   * Computes adjusted payout when Keno RTP Limiter is ON and live cumulative RTP
   * is above the configured target (20%–100%). Never interferes when live RTP <= target.
   */
  function apply({ gameName, wager, basePayout, targetRtp }) {
    const g = KENO_GAMES.includes(gameName) ? gameName : 'KenoFast';
    const w = Math.max(0, Number(wager) || 0);
    const rawPay = Math.max(0, r2(basePayout));
    const target = normalizeKenoRtp(targetRtp) ?? state.targetRtp;
    state.targetRtp = target;

    const totals = combinedTotals();
    const projectedWagered = totals.wagered + w;
    const projectedLiveRtp = projectedWagered > 0 ? (totals.paid + rawPay) / projectedWagered : 0;
    const currentLiveRtp = totals.wagered > 0 ? totals.paid / totals.wagered : 0;

    if (!state.enabled || !(rawPay > 0)) {
      state.lastScale = 1;
      return {
        payout: rawPay,
        adjusted: false,
        scale: 1,
        liveRtpPct: r2(currentLiveRtp * 100),
        targetRtpPct: r2(target * 100)
      };
    }

    // Do NOT interfere if both current and projected live RTP are at or below target
    if (currentLiveRtp <= target && projectedLiveRtp <= target) {
      state.lastScale = 1;
      return {
        payout: rawPay,
        adjusted: false,
        scale: 1,
        liveRtpPct: r2(currentLiveRtp * 100),
        targetRtpPct: r2(target * 100)
      };
    }

    // How far over target are we? Use the larger of current or projected RTP.
    const effectiveLive = Math.max(currentLiveRtp, projectedLiveRtp);
    const ratio = target / Math.max(target, effectiveLive);

    // Hard surplus budget check: don't let a single huge payout push live RTP further up when already over target.
    const budgetAllow = Math.max(0, r2(projectedWagered * target - totals.paid));
    let scale = Math.min(1, Math.max(MIN_DAMP_SCALE, Math.pow(ratio, 1.5)));
    if (target < 0.72 && currentLiveRtp > target) {
      // Base hypergeometric Keno paytable averages ~75–95% RTP naturally, so add gentle pressure below 72%
      scale = Math.min(scale, Math.max(MIN_DAMP_SCALE, target / 0.85));
    }

    let finalPayout = r2(rawPay * scale);
    if (currentLiveRtp > target * 1.15) {
      // If severely above target (e.g. 185% vs 30%), cap single-round payout to target ratio of wager or reduced amount,
      // and probabilistically suppress marginal wins cleanly so live RTP trends quickly to target.
      const keepProb = Math.max(0.15, Math.min(1, target / currentLiveRtp));
      const roll = crypto.randomInt(0, 1e6) / 1e6;
      if (roll >= keepProb && rawPay <= w * 5) {
        finalPayout = 0;
      } else {
        finalPayout = Math.min(finalPayout, Math.max(budgetAllow, r2(w * target)));
      }
    }

    finalPayout = Math.max(0, Math.min(rawPay, r2(finalPayout)));
    const adjusted = finalPayout < rawPay;
    if (adjusted) state.adjustedRounds += 1;
    state.lastScale = rawPay > 0 ? r2(finalPayout / rawPay) : 1;

    return {
      payout: finalPayout,
      adjusted,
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
  normalizeKenoRtp,
  createKenoRtpLimiter
};
