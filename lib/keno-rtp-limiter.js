'use strict';

const crypto = require('crypto');
const { KENO_PAYTABLE, kenoDraw, kenoDrawForRound } = require('./game-math');

const KENO_GAMES = ['KenoFast', 'ClassicKeno'];
const DEFAULT_TARGET_RTP = 0.70;
const MIN_KENO_RTP = 0.20;
const MAX_KENO_RTP = 1.00;
const HARD_MAX_EFFECTIVE_RTP = 0.70; // Hard safety ceiling: Keno never pays above 70% RTP
const NATURAL_KENO_RTP = 0.90;
const HIGH_BALANCE_THRESHOLD = 150;
const SEVERE_BALANCE_THRESHOLD = 250;
const HIGH_PROFIT_THRESHOLD = 1000;
const SEVERE_PROFIT_THRESHOLD = 2500;
const MAX_KENO_SINGLE_PAYOUT = 450; // Hard cap: stop huge jackpot drains from Keno
const MAX_KENO_ALLOWED_MULT = 50;   // Paytable multipliers stay intact in UI, >50x monster drains gated off
const DEFAULT_MAX_TICKETS_PER_ROUND = 20;
const DEFAULT_MAX_STAKE_PER_ROUND = 2000;
const PLAYER_SESSION_WINDOW_MS = 2 * 60 * 60 * 1000; // 2h rolling player session
const PEAK_BALANCE_STICKY_MS = 15 * 60 * 1000;     // 15m sticky >150 ETB memory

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
    reservations: new Map(), // id -> { game, userId, roundId, wager, payout, createdAt }
    roundUsage: new Map(),   // `${game}:${roundId}:${userId}` -> { count, stake, ts }
    playerStats: new Map(),  // userId -> { bets, wagered, paid, peakBal, peakBalTs, lastRoundId, roundBets, windowStart, lastAt }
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
    state.playerStats.clear();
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
    for (const [uid, ps] of state.playerStats) {
      if (now - ps.lastAt > PLAYER_SESSION_WINDOW_MS) state.playerStats.delete(uid);
    }
  }

  function getOrInitPlayer(userId, now) {
    if (!userId) return null;
    const key = String(userId);
    let ps = state.playerStats.get(key);
    if (!ps || (now - ps.windowStart > PLAYER_SESSION_WINDOW_MS)) {
      ps = {
        bets: 0,
        wagered: 0,
        paid: 0,
        peakBal: 0,
        peakBalTs: 0,
        lastRoundId: null,
        roundBets: 0,
        distinctRounds: 0,
        windowStart: now,
        lastAt: now
      };
      state.playerStats.set(key, ps);
    }
    return ps;
  }

  function getEffectivePlayerState(userId, roundId, pb, now) {
    if (!userId) {
      return { effectiveBal: pb, sessionBets: 0, roundBets: 0, distinctRounds: 0, avgPerRound: 1, sessionWagered: 0, sessionPaid: 0, sessionNet: 0 };
    }
    const key = String(userId);
    const ps = getOrInitPlayer(key, now);
    if (pb !== null && pb > HIGH_BALANCE_THRESHOLD && pb >= ps.peakBal) {
      ps.peakBal = pb;
      ps.peakBalTs = now;
    }
    const stickyPeak = (ps.peakBal > HIGH_BALANCE_THRESHOLD && (now - ps.peakBalTs) <= PEAK_BALANCE_STICKY_MS)
      ? ps.peakBal
      : 0;
    const effectiveBal = pb !== null ? Math.max(pb, stickyPeak) : (stickyPeak > 0 ? stickyPeak : null);

    let inFlightBets = 0;
    let inFlightWagered = 0;
    let inFlightPaid = 0;
    let inFlightRoundBets = 0;
    const ridStr = roundId !== undefined && roundId !== null ? String(roundId) : null;
    for (const r of state.reservations.values()) {
      if (r.userId === key) {
        inFlightBets += 1;
        inFlightWagered = r2(inFlightWagered + r.wager);
        inFlightPaid = r2(inFlightPaid + r.payout);
        if (ridStr !== null && r.roundId === ridStr) inFlightRoundBets += 1;
      }
    }

    const sessionBets = ps.bets + inFlightBets;
    const sessionWagered = r2(ps.wagered + inFlightWagered);
    const sessionPaid = r2(ps.paid + inFlightPaid);
    const baseRoundBets = (ridStr !== null && ps.lastRoundId === ridStr) ? ps.roundBets : 0;
    const roundBets = baseRoundBets + inFlightRoundBets;
    const distinctRounds = ps.distinctRounds + ((ridStr !== null && ps.lastRoundId !== ridStr) ? 1 : (ps.distinctRounds === 0 ? 1 : 0));
    const avgPerRound = sessionBets / Math.max(1, distinctRounds);

    return {
      effectiveBal,
      sessionBets,
      roundBets,
      distinctRounds,
      avgPerRound,
      sessionWagered,
      sessionPaid,
      sessionNet: r2(sessionPaid - sessionWagered)
    };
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
    const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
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
   * - Hard effective RTP ceiling <= 70% (respects lower targets like 30%).
   * - Hard single-payout ceiling (<= 450 ETB) + pool-proportion guard so huge jackpots cannot drain small depositors.
   * - Strictly suppresses >150 ETB balances (sticky 15m peak memory) and cumulative net winners.
   * - Progressively throttles high-volume ticket spammers across rounds while preserving fair modest wins for small depositors.
   */
  function evaluate({ gameName, wager, basePayout, playerBalance, playerNetProfit, targetRtp, userId, roundId, now: nowArg }) {
    const now = Number.isFinite(Number(nowArg)) ? Number(nowArg) : Date.now();
    if (state.playerStats.size > 2000 || state.reservations.size > 500) pruneStaleState(now);

    const g = KENO_GAMES.includes(gameName) ? gameName : 'KenoFast';
    const w = Math.max(0, Number(wager) || 0);
    const rawPay = Math.max(0, r2(basePayout));
    const configuredTarget = normalizeKenoRtp(targetRtp) ?? state.targetRtp;
    state.targetRtp = configuredTarget;
    const target = Math.min(configuredTarget, HARD_MAX_EFFECTIVE_RTP);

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

    const pState = getEffectivePlayerState(userId, roundId, pb, now);
    const effectiveBal = pState.effectiveBal;

    if (!state.enabled || !(rawPay > 0)) {
      state.lastScale = 1;
      return {
        payout: rawPay,
        adjusted: false,
        highBalanceSuppressed: false,
        spamSuppressed: false,
        scale: 1,
        liveRtpPct: r2(currentLiveRtp * 100),
        targetRtpPct: r2(target * 100),
        game: g
      };
    }

    const mult = w > 0 ? rawPay / w : 0;

    // 1. High-balance (> 150 ETB, including 15m sticky peak) OR cumulative net-winner (> 1000 ETB profit)
    const isSevereAccount = (effectiveBal !== null && effectiveBal > SEVERE_BALANCE_THRESHOLD) || (pnp !== null && pnp > SEVERE_PROFIT_THRESHOLD);
    const isHighAccount = (effectiveBal !== null && effectiveBal > HIGH_BALANCE_THRESHOLD) || (pnp !== null && pnp > HIGH_PROFIT_THRESHOLD);
    if (isHighAccount) {
      let hbKeep = 0;
      if (
        !isSevereAccount &&
        pState.sessionBets <= 10 &&
        pState.roundBets < 3 &&
        mult <= 2 &&
        rawPay <= Math.min(30, Math.max(w * 2, 20)) &&
        currentLiveRtp < target * 0.75 &&
        projectedLiveRtp <= target * 0.90
      ) {
        hbKeep = Math.min(0.025, target * 0.08);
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
        spamSuppressed: false,
        scale: state.lastScale,
        liveRtpPct: r2(currentLiveRtp * 100),
        targetRtpPct: r2(target * 100),
        game: g
      };
    }

    // 2. Hard Anti-Jackpot Drain Guard: stop massive single payouts that eat small depositors' pool
    if (rawPay > MAX_KENO_SINGLE_PAYOUT || mult > MAX_KENO_ALLOWED_MULT) {
      state.adjustedRounds += 1;
      state.lastScale = 0;
      return {
        payout: 0,
        adjusted: true,
        highBalanceSuppressed: false,
        spamSuppressed: false,
        scale: 0,
        liveRtpPct: r2(currentLiveRtp * 100),
        targetRtpPct: r2(target * 100),
        game: g
      };
    }

    // 3. Anti-Ticket-Spammer & Personal Fairness Checks
    // Distinguish multi-ticket carpet-bombers (3+ tickets/round or >=2.5 avg tickets/round over 12+ bets)
    // from loyal small depositors placing 1-2 tickets per round.
    const isRoundSpammer = pState.roundBets >= 3;
    const isSessionHeavy = pState.sessionBets >= 12 && (pState.avgPerRound >= 2.5 || pState.sessionWagered >= 250);
    const isSessionExtreme = pState.sessionBets >= 24 && (pState.avgPerRound >= 2.8 || pState.sessionWagered >= 500);
    const isSessionWinner = pState.sessionNet > 50 || (pState.sessionWagered >= 60 && (pState.sessionPaid / pState.sessionWagered) > Math.max(target * 1.40, 0.90));

    if ((isRoundSpammer || isSessionExtreme) && (mult > 3 || rawPay > 50)) {
      state.adjustedRounds += 1;
      state.lastScale = 0;
      return {
        payout: 0,
        adjusted: true,
        highBalanceSuppressed: false,
        spamSuppressed: true,
        scale: 0,
        liveRtpPct: r2(currentLiveRtp * 100),
        targetRtpPct: r2(target * 100),
        game: g
      };
    }
    if ((isSessionHeavy || isSessionWinner) && (mult > 5 || rawPay > 100)) {
      state.adjustedRounds += 1;
      state.lastScale = 0;
      return {
        payout: 0,
        adjusted: true,
        highBalanceSuppressed: false,
        spamSuppressed: isSessionHeavy,
        scale: 0,
        liveRtpPct: r2(currentLiveRtp * 100),
        targetRtpPct: r2(target * 100),
        game: g
      };
    }

    // Strict RTP budget cushions
    const gameCushion = Math.max(0, projectedGameWagered * target - gTotals.paid);
    const combCushion = Math.max(0, projectedCombWagered * target - cTotals.paid);
    const strictCushion = Math.min(gameCushion, combCushion);
    const maxBudgetSlice = Math.max(80, projectedGameWagered * target * 0.20);

    // 4. Modest-win fast-path strictly for fair casual/small depositors when pool is healthy
    if (
      !isRoundSpammer &&
      !isSessionHeavy &&
      !isSessionWinner &&
      (pnp === null || pnp <= 200) &&
      gTotals.wagered >= 500 &&
      rawPay <= 200 &&
      mult <= 10 &&
      rawPay <= Math.max(40, strictCushion * 0.60) &&
      rawPay <= maxBudgetSlice &&
      currentLiveRtp <= target * 0.80 &&
      projectedLiveRtp <= target
    ) {
      state.lastScale = 1;
      return {
        payout: rawPay,
        adjusted: false,
        highBalanceSuppressed: false,
        spamSuppressed: false,
        scale: 1,
        liveRtpPct: r2(currentLiveRtp * 100),
        targetRtpPct: r2(target * 100),
        game: g
      };
    }

    // 5. Strict calibrated win-probability gate
    let keepProb = Math.min(1, target / NATURAL_KENO_RTP);

    if (currentLiveRtp > target) {
      const overRatio = currentLiveRtp / Math.max(target, 0.05);
      if (overRatio >= 1.15) {
        const losingSmallPlayer = !isRoundSpammer && !isSessionHeavy && !isSessionWinner && pState.sessionPaid <= pState.sessionWagered * 0.25;
        keepProb = (overRatio < 1.35 && losingSmallPlayer && mult <= 2 && rawPay <= 20 && projectedLiveRtp < currentLiveRtp) ? 0.025 : 0;
      } else if (rawPay > 150 || mult > 10 || projectedLiveRtp > target * 1.12) {
        keepProb = 0;
      } else {
        keepProb *= Math.pow(target / currentLiveRtp, 4);
      }
    } else if (gTotals.wagered > 0 && currentLiveRtp < target * 0.80 && projectedLiveRtp <= target) {
      // Slightly prioritize losing small depositors when under target
      if (!isRoundSpammer && !isSessionHeavy && !isSessionWinner && pState.sessionNet <= 0) {
        keepProb = Math.min(0.95, keepProb * 1.12);
      }
    }

    // Pool-proportion & big-multiplier guard (never let one ticket eat >20% of budget)
    if (projectedLiveRtp > target) {
      if (rawPay > 150 || mult > 10 || projectedLiveRtp > target * 1.12) {
        if (!(currentLiveRtp > target && currentLiveRtp / Math.max(target, 0.05) >= 1.15)) {
          keepProb = 0;
        }
      } else {
        const softCushion = Math.max(0, projectedGameWagered * (target * 1.03) - gTotals.paid);
        const factor = softCushion / Math.max(1, rawPay);
        keepProb *= Math.min(1, Math.max(0, factor));
      }
    } else if (rawPay > 50 || mult > 15) {
      if (rawPay > strictCushion || rawPay > maxBudgetSlice) {
        keepProb = 0;
      } else if (mult > 20) {
        // 21x..50x rare medium-high hits strictly capped at <= 250 ETB and healthy pool
        if (rawPay > 250 || currentLiveRtp > target * 0.75 || projectedLiveRtp > target * 0.90 || rawPay > strictCushion * 0.35) {
          keepProb = 0;
        } else {
          keepProb = Math.min(keepProb, (target / NATURAL_KENO_RTP) * (8 / mult) * Math.min(1, (strictCushion * 0.35) / Math.max(1, rawPay)));
        }
      } else {
        const multDamp = Math.min(1, 10 / Math.max(1, mult));
        keepProb = Math.min(keepProb, (target / NATURAL_KENO_RTP) * multDamp * Math.min(1, strictCushion / Math.max(1, rawPay)));
      }
    }

    // Apply per-player anti-spam & personal-profit dampers
    if (isRoundSpammer) keepProb *= 0.25;
    if (isSessionExtreme) {
      keepProb *= Math.min(0.35, 10 / Math.max(1, pState.sessionBets));
    } else if (isSessionHeavy) {
      keepProb *= 0.50;
    }
    if (isSessionWinner) keepProb *= 0.20;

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
      spamSuppressed: isRoundSpammer || isSessionHeavy,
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
    const now = Number.isFinite(Number(params?.now)) ? Number(params.now) : Date.now();
    const res = evaluate({ ...params, now });
    const id = state.nextResId++;
    state.reservations.set(id, {
      game: res.game,
      userId: params?.userId ? String(params.userId) : null,
      roundId: params?.roundId !== undefined && params?.roundId !== null ? String(params.roundId) : null,
      wager: Math.max(0, Number(params?.wager) || 0),
      payout: res.payout,
      createdAt: now
    });
    return { ...res, reservationId: id };
  }

  function commitReservation(reservationId, wager, finalPayout, opts = {}) {
    const r = state.reservations.get(reservationId);
    if (r) {
      state.reservations.delete(reservationId);
      recordRound(r.game, wager, finalPayout, {
        userId: r.userId || opts.userId,
        roundId: r.roundId !== null ? r.roundId : opts.roundId,
        now: opts.now
      });
    }
    return getSnapshot();
  }

  function releaseReservation(reservationId) {
    state.reservations.delete(reservationId);
  }

  function recordRound(gameName, wager, finalPayout, opts = {}) {
    const g = KENO_GAMES.includes(gameName) ? gameName : 'KenoFast';
    const w = Math.max(0, Number(wager) || 0);
    const p = Math.max(0, Number(finalPayout) || 0);
    state.games[g].bets += 1;
    state.games[g].wagered = r2(state.games[g].wagered + w);
    state.games[g].paid = r2(state.games[g].paid + p);
    if (opts && opts.userId) {
      const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
      const ps = getOrInitPlayer(opts.userId, now);
      ps.bets += 1;
      ps.wagered = r2(ps.wagered + w);
      ps.paid = r2(ps.paid + p);
      ps.lastAt = now;
      if (opts.roundId !== undefined && opts.roundId !== null) {
        const ridStr = String(opts.roundId);
        if (ps.lastRoundId === ridStr) {
          ps.roundBets += 1;
        } else {
          ps.lastRoundId = ridStr;
          ps.roundBets = 1;
          ps.distinctRounds += 1;
        }
      } else if (ps.distinctRounds === 0) {
        ps.distinctRounds = 1;
      }
    }
    return getSnapshot();
  }

  /**
   * Selects the OFFICIAL 20-ball draw for a live shared Keno round (KenoFast / ClassicKeno).
   * Guarantees 100% honesty between the 20 balls shown to players and every ticket's payout:
   * - Every ticket pays EXACTLY `wager * KENO_PAYTABLE[picks.length][hits]` against the chosen draw.
   * - When over target RTP (e.g. 20% / 30% / <=70%), or when >150 ETB whales / spammers / >450 ETB
   *   jackpots would drain the pool, the selected 20 balls genuinely miss winning combinations (`0` payout)
   *   so players NEVER see fake green hits that pay 0 ETB.
   */
  function selectSmartRoundDraw({ gameName, roundId, tickets = [], targetRtp, kenoSecret, now: nowArg }) {
    const now = Number.isFinite(Number(nowArg)) ? Number(nowArg) : Date.now();
    if (state.playerStats.size > 2000 || state.reservations.size > 500) pruneStaleState(now);

    const g = KENO_GAMES.includes(gameName) ? gameName : 'KenoFast';
    const baseDraw = kenoDrawForRound(kenoSecret, g, roundId);
    const configuredTarget = normalizeKenoRtp(targetRtp) ?? state.targetRtp;
    state.targetRtp = configuredTarget;
    const target = Math.min(configuredTarget, HARD_MAX_EFFECTIVE_RTP);

    const eff = effectiveTotals(g);
    const gTotals = eff.game;
    const cTotals = eff.combined;
    const currentLiveRtp = Math.max(gTotals.liveRtp, cTotals.liveRtp);

    const validTickets = Array.isArray(tickets)
      ? tickets.filter(t => t && Array.isArray(t.picks) && t.picks.length >= 1 && t.picks.length <= 10 && Number(t.wager) > 0)
      : [];

    if (!state.enabled || validTickets.length === 0) {
      state.lastScale = 1;
      return {
        drawnNumbers: baseDraw,
        adjusted: false,
        totalPayout: 0,
        liveRtpPct: r2(currentLiveRtp * 100),
        targetRtpPct: r2(target * 100),
        game: g
      };
    }

    const roundCounts = new Map();
    for (const t of validTickets) {
      if (t.userId) {
        const uid = String(t.userId);
        roundCounts.set(uid, (roundCounts.get(uid) || 0) + 1);
      }
    }

    const metaTickets = validTickets.map(t => {
      const uid = t.userId ? String(t.userId) : null;
      const pb = (t.playerBalance !== undefined && t.playerBalance !== null && Number.isFinite(Number(t.playerBalance)))
        ? Number(t.playerBalance)
        : null;
      const pnp = (t.playerNetProfit !== undefined && t.playerNetProfit !== null && Number.isFinite(Number(t.playerNetProfit)))
        ? Number(t.playerNetProfit)
        : null;
      const pState = getEffectivePlayerState(uid, roundId, pb, now);
      const effectiveBal = pState.effectiveBal;
      const roundBetsCount = uid ? (roundCounts.get(uid) || 1) : 1;

      const isSevereAccount = (effectiveBal !== null && effectiveBal > SEVERE_BALANCE_THRESHOLD) || (pnp !== null && pnp > SEVERE_PROFIT_THRESHOLD);
      const isHighAccount = (effectiveBal !== null && effectiveBal > HIGH_BALANCE_THRESHOLD) || (pnp !== null && pnp > HIGH_PROFIT_THRESHOLD);
      const isRoundSpammer = roundBetsCount >= 3;
      const isSessionHeavy = pState.sessionBets >= 12 && (pState.avgPerRound >= 2.5 || pState.sessionWagered >= 250);
      const isSessionWinner = pState.sessionNet > 50 || (pState.sessionWagered >= 60 && (pState.sessionPaid / pState.sessionWagered) > Math.max(target * 1.40, 0.90));
      const cleanPicks = Array.from(new Set(t.picks.map(Number).filter(n => Number.isInteger(n) && n >= 1 && n <= 80)));

      return {
        wager: Math.max(0, Number(t.wager) || 0),
        picks: cleanPicks,
        table: KENO_PAYTABLE[cleanPicks.length] || [],
        isSevereAccount,
        isHighAccount,
        isRestricted: isSevereAccount || isHighAccount || isRoundSpammer || isSessionHeavy || isSessionWinner
      };
    });

    const roundWager = r2(metaTickets.reduce((s, t) => s + t.wager, 0));
    const projectedGameWagered = gTotals.wagered + roundWager;
    const projectedCombWagered = cTotals.wagered + roundWager;
    const gameCushion = Math.max(0, projectedGameWagered * target - gTotals.paid);
    const combCushion = Math.max(0, projectedCombWagered * target - cTotals.paid);
    const strictCushion = r2(Math.min(gameCushion, combCushion));
    const maxBudgetSlice = r2(Math.max(40, projectedGameWagered * target * 0.25));
    const roundPayCap = r2(Math.min(MAX_KENO_SINGLE_PAYOUT, strictCushion, maxBudgetSlice));

    const inDraw = new Uint8Array(81);
    function evaluateCandidate(draw) {
      inDraw.fill(0);
      for (let i = 0; i < 20; i++) inDraw[draw[i]] = 1;

      let totalPay = 0;
      let maxSingleWin = 0;
      let maxMult = 0;
      let severePay = 0;
      let highPay = 0;
      let restrictedPay = 0;
      let fairSmallPay = 0;

      for (let i = 0; i < metaTickets.length; i++) {
        const t = metaTickets[i];
        let hits = 0;
        for (let j = 0; j < t.picks.length; j++) {
          if (inDraw[t.picks[j]]) hits++;
        }
        const mult = t.table[hits] || 0;
        if (mult <= 0) continue;
        const pay = r2(t.wager * mult);
        totalPay = r2(totalPay + pay);
        if (pay > maxSingleWin) maxSingleWin = pay;
        if (mult > maxMult) maxMult = mult;
        if (t.isSevereAccount) severePay = r2(severePay + pay);
        else if (t.isHighAccount) highPay = r2(highPay + pay);
        else if (t.isRestricted) restrictedPay = r2(restrictedPay + pay);
        else fairSmallPay = r2(fairSmallPay + pay);
      }

      const hardOk =
        maxSingleWin <= MAX_KENO_SINGLE_PAYOUT &&
        maxMult <= MAX_KENO_ALLOWED_MULT &&
        severePay === 0 &&
        highPay === 0 &&
        restrictedPay === 0 &&
        totalPay <= roundPayCap;

      const penaltyScore =
        totalPay +
        severePay * 100 +
        highPay * 50 +
        restrictedPay * 20 +
        Math.max(0, totalPay - roundPayCap) * 15 +
        Math.max(0, maxSingleWin - MAX_KENO_SINGLE_PAYOUT) * 30;

      return {
        draw,
        totalPay,
        maxSingleWin,
        maxMult,
        severePay,
        highPay,
        restrictedPay,
        fairSmallPay,
        hardOk,
        penaltyScore
      };
    }

    // Build frequency heat map across tickets so anti-ticket candidates avoid hot restricted numbers
    const pickWeight = new Float64Array(81);
    for (const t of metaTickets) {
      const w = t.isSevereAccount ? 8 : (t.isHighAccount ? 5 : (t.isRestricted ? 3 : 1));
      for (const n of t.picks) pickWeight[n] += w;
    }
    const sortedByCold = Array.from({ length: 80 }, (_, i) => i + 1)
      .sort((a, b) => pickWeight[a] - pickWeight[b]);

    function makeLowOverlapDraw() {
      const pool = sortedByCold.slice();
      // Slight shuffle inside local buckets so consecutive draws stay varied
      for (let i = 0; i < 80; i += 8) {
        const end = Math.min(80, i + 8);
        for (let j = end - 1; j > i; j--) {
          const k = i + crypto.randomInt(0, j - i + 1);
          [pool[j], pool[k]] = [pool[k], pool[j]];
        }
      }
      return pool.slice(0, 20);
    }

    const baseEval = evaluateCandidate(baseDraw);
    let bestMin = baseEval;
    const safeWinning = [];
    if (baseEval.hardOk && baseEval.totalPay > 0 && baseEval.fairSmallPay > 0 && baseEval.totalPay <= 200) {
      safeWinning.push(baseEval);
    }

    // Fast search across 300 uniform draws + 100 low-overlap draws
    for (let c = 0; c < 400; c++) {
      const cand = c < 300 ? kenoDraw() : makeLowOverlapDraw();
      const ev = evaluateCandidate(cand);
      if (ev.penaltyScore < bestMin.penaltyScore || (ev.penaltyScore === bestMin.penaltyScore && ev.totalPay < bestMin.totalPay)) {
        bestMin = ev;
      }
      if (ev.hardOk && ev.totalPay > 0 && ev.fairSmallPay > 0 && ev.totalPay <= Math.min(roundPayCap, 200)) {
        if (safeWinning.length < 24) safeWinning.push(ev);
      }
      // Early stop once we found a 0-penalty draw when over budget, or enough candidates
      if (bestMin.penaltyScore === 0 && (strictCushion <= 0 || currentLiveRtp >= target || safeWinning.length >= 6) && c >= 40) {
        break;
      }
    }

    // Targeted greedy single-ball swaps if even bestMin still pays > 0 (e.g. heavy multi-ticket board coverage)
    if (bestMin.penaltyScore > 0) {
      let curDraw = bestMin.draw.slice();
      let curEval = bestMin;
      const used = new Uint8Array(81);
      for (const n of curDraw) used[n] = 1;
      for (let step = 0; step < 120 && curEval.penaltyScore > 0; step++) {
        const outCandidates = [];
        for (let n = 1; n <= 80; n++) {
          if (!used[n]) outCandidates.push(n);
        }
        if (!outCandidates.length) break;
        const inIdx = crypto.randomInt(0, 20);
        const oldNum = curDraw[inIdx];
        const newNum = outCandidates[crypto.randomInt(0, outCandidates.length)];
        curDraw[inIdx] = newNum;
        const nextEval = evaluateCandidate(curDraw);
        if (nextEval.penaltyScore < curEval.penaltyScore || (nextEval.penaltyScore === curEval.penaltyScore && nextEval.totalPay < curEval.totalPay)) {
          used[oldNum] = 0;
          used[newNum] = 1;
          curEval = nextEval;
          bestMin = nextEval;
        } else {
          curDraw[inIdx] = oldNum;
        }
      }
    }

    let chosen = bestMin;
    if (strictCushion > 0 && currentLiveRtp <= target) {
      const allowNaturalProb = Math.min(1, (target / NATURAL_KENO_RTP) * 1.25);
      const roll = crypto.randomInt(0, 1e6) / 1e6;
      if (baseEval.hardOk && baseEval.totalPay <= roundPayCap) {
        if (baseEval.totalPay === 0 || (baseEval.fairSmallPay > 0 && roll < allowNaturalProb)) {
          chosen = baseEval;
        }
      } else if (safeWinning.length > 0 && currentLiveRtp < target * 0.85) {
        const boostRoll = crypto.randomInt(0, 1e6) / 1e6;
        if (boostRoll < Math.min(0.60, target / NATURAL_KENO_RTP)) {
          chosen = safeWinning[crypto.randomInt(0, safeWinning.length)];
        }
      }
    }

    const adjusted = chosen.draw !== baseDraw;
    if (adjusted) state.adjustedRounds += 1;
    state.lastScale = chosen.totalPay > 0 ? 1 : 0;

    return {
      drawnNumbers: chosen.draw,
      adjusted,
      totalPayout: chosen.totalPay,
      liveRtpPct: r2(currentLiveRtp * 100),
      targetRtpPct: r2(target * 100),
      game: g
    };
  }

  function getSnapshot() {
    const fk = state.games.KenoFast;
    const ck = state.games.ClassicKeno;
    const bets = fk.bets + ck.bets;
    const wagered = r2(fk.wagered + ck.wagered);
    const paid = r2(fk.paid + ck.paid);
    const liveRtp = wagered > 0 ? paid / wagered : 0;
    const effTarget = Math.min(state.targetRtp, HARD_MAX_EFFECTIVE_RTP);
    return {
      enabled: state.enabled,
      targetRtpPct: r2(state.targetRtp * 100),
      effectiveTargetRtpPct: r2(effTarget * 100),
      maxSinglePayout: MAX_KENO_SINGLE_PAYOUT,
      highBalanceThreshold: HIGH_BALANCE_THRESHOLD,
      combined: {
        bets,
        wagered,
        paid,
        rtpPct: r2(liveRtp * 100),
        overTarget: state.enabled && wagered > 0 && liveRtp > effTarget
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
    selectSmartRoundDraw,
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
  HARD_MAX_EFFECTIVE_RTP,
  MAX_KENO_SINGLE_PAYOUT,
  HIGH_BALANCE_THRESHOLD,
  HIGH_PROFIT_THRESHOLD,
  normalizeKenoRtp,
  createKenoRtpLimiter
};
