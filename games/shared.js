'use strict';
const express = require('express');
const crypto = require('crypto');
const math = require('../lib/game-math');
const { computeBetProgress, computeSettlementOdds } = require('../lib/bonus-engine');

const { createCrashEngine } = require('./crash-engine');

/**
 * Shared transaction & crash settlement processors used by individual game modules.
 */
function createSharedHelpers(ctx) {
  const {
    pool, io, CONFIG, Biz, tx, audit, lockUser,
    validWager, newId, mask, parseJson, vaultAdd, flights, r2, num, cache, cacheInvalidate
  } = ctx;

  const crashEngine = createCrashEngine(ctx);

  const gameRtp = g => {
    if (g === 'KenoFast' || g === 'ClassicKeno') return CONFIG.KENO_RTP;
    if (g === 'YoungBuffalo') return CONFIG.BUFFALO_RTP;
    return CONFIG.TARGET_RTP;
  };

  async function creditWin(c, uid, payout, betId, vd, auditTag = 'CHICKEN_WIN', mult = 0) {
    if (!(payout > 0)) return num((await c.query('SELECT balance FROM users WHERE user_id=$1', [uid])).rows[0].balance);
    const uRow = (await c.query('SELECT balance,total_deposited,first_deposit_completed,deposit_odds_left FROM users WHERE user_id=$1 FOR UPDATE', [uid])).rows[0];
    const before = num(uRow.balance);
    const after = r2(before + payout);
    const nextOddsLeft = computeSettlementOdds({
      totalDeposited: uRow.total_deposited,
      firstDepositCompleted: uRow.first_deposit_completed,
      depositOddsLeft: uRow.deposit_odds_left,
      oddDelta: num(mult) >= 1.20 ? num(mult) : 0
    });
    await c.query('UPDATE users SET balance=$1,total_won=total_won+$2,deposit_odds_left=$3 WHERE user_id=$4', [after, payout, nextOddsLeft, uid]);
    vd.push({ bal: -payout, payouts: payout, profit: -payout });
    await audit(c, uid, auditTag, payout, before, after, betId);
    return after;
  }

  async function balanceOf(c, uid) {
    return num((await c.query('SELECT balance FROM users WHERE user_id=$1', [uid])).rows[0].balance);
  }

  const recentIdemp = new Map(); // `${uid}:${key}` -> { ts, res }

  async function processInstantBet(req, gameName) {
    const { clientData, idempotencyKey } = req.body || {};
    const wager = validWager(req.body?.betAmount);
    const uid = req.tg.id;
    const isKeno = gameName === 'KenoFast' || gameName === 'ClassicKeno';

    const cleanIdemp = typeof idempotencyKey === 'string' && idempotencyKey.trim()
      ? idempotencyKey.trim().slice(0, 120)
      : '';
    if (cleanIdemp) {
      const nowMs = Date.now();
      if (recentIdemp.size > 4000) {
        for (const [k, v] of recentIdemp) {
          if (nowMs - v.ts > 120000) recentIdemp.delete(k);
        }
      }
      const cached = recentIdemp.get(`${uid}:${cleanIdemp}`);
      if (cached && (nowMs - cached.ts) < 120000) {
        return cached.res;
      }
    }

    let kenoState = null;
    let hasRoundId = false;
    if (isKeno) {
      kenoState = math.kenoCycleState(Date.now());
      const rawRid = clientData?.roundId;
      if (rawRid !== undefined && rawRid !== null && rawRid !== '') {
        if (!Number.isInteger(Number(rawRid))) throw new Biz('Invalid roundId', 400);
        hasRoundId = true;
        const reqRoundId = Number(rawRid);
        if (kenoState.isDrawing || reqRoundId !== kenoState.roundId) {
          throw new Biz('Betting closed for this round. Please bet on the next round.', 400);
        }
      }
      // Validate picks before tracking quota
      const p = clientData?.picks;
      if (!Array.isArray(p) || p.length < 1 || p.length > 10) throw new Biz('Pick 1 to 10 numbers', 400);
      const pn = p.map(Number), ps = new Set(pn);
      if (ps.size !== pn.length || pn.some(x => !Number.isInteger(x) || x < 1 || x > 80)) throw new Biz('Invalid number picks', 400);

      if (ctx.kenoLimiter && typeof ctx.kenoLimiter.checkAndTrackRoundQuota === 'function') {
        const quotaRound = hasRoundId ? kenoState.roundId : `instant_${kenoState.roundId}`;
        const quotaOpts = hasRoundId ? { maxTickets: 20, maxStakePerRound: 2000 } : {};
        const qRes = ctx.kenoLimiter.checkAndTrackRoundQuota(gameName, quotaRound, uid, wager, quotaOpts);
        if (!qRes.allowed) throw new Biz(qRes.reason || 'Round bet limit reached', 400);
      }
    }

    // Live shared Keno round (Fast Keno / Classic Keno): hold ticket IN_FLIGHT during BETTING (0..59s)
    // and settle atomically at DRAWING start (60s) against ONE official RTP-controlled 20-ball draw.
    if (isKeno && hasRoundId) {
      const picks = clientData.picks.map(Number).sort((a, b) => a - b);
      const roundId = kenoState.roundId;
      const pendingVisual = { roundId, picks, pending: true };
      const out = await tx(async c => {
        const user = await lockUser(c, uid);
        const bal = num(user.balance);
        if (bal < wager) throw new Biz('Insufficient balance');

        const newBal = r2(bal - wager);
        const betId = newId('BET');
        const prog = computeBetProgress({
          bonusBalance: user.bonus_balance,
          wagerRequirementLeft: user.wager_requirement_left,
          totalDeposited: user.total_deposited,
          firstDepositCompleted: user.first_deposit_completed,
          depositOddsLeft: user.deposit_odds_left,
          wager,
          oddDelta: 1
        });
        await c.query(
          `UPDATE users SET balance=$1,total_wagered=total_wagered+$2,total_won=total_won+$3,
           bonus_balance=$4,wager_requirement_left=$5,deposit_odds_left=$6,last_active_at=NOW() WHERE user_id=$7`,
          [newBal, wager, 0, prog.newBonusBalance, prog.newWagerRequirementLeft, prog.newDepositOddsLeft, uid]
        );
        const gdStr = JSON.stringify({ roundId, picks, pending: true, preBetBalance: bal });
        await c.query(
          `INSERT INTO universal_bets (bet_id,game_name,user_id,username,bet_amount,tier_applied,game_data,status,flight_start)
           VALUES ($1,$2,$3,$4,$5,$6,$7,'IN_FLIGHT',NOW())`,
          [betId, gameName, uid, user.telegram_username, wager, `${gameName} ${picks.length} spots (pending)`, gdStr]
        );
        await audit(c, uid, 'BET', wager, bal, newBal, betId);
        return { betId, newBal, uname: user.telegram_username };
      });

      vaultAdd({ bal: wager, wagered: wager, payouts: 0, profit: wager });
      if (ctx.onBetActivity) {
        Promise.resolve(ctx.onBetActivity({ userId: uid, username: out.uname, gameName, wager, betsCount: 1 })).catch(() => {});
      }
      if (cacheInvalidate) cacheInvalidate(`userhist:${uid}:`);

      const responsePayload = {
        success: true,
        betId: out.betId,
        pending: true,
        multiplier: 0,
        payout: 0,
        isWin: false,
        newBalance: out.newBal,
        visualOutcome: pendingVisual
      };
      if (cleanIdemp) recentIdemp.set(`${uid}:${cleanIdemp}`, { ts: Date.now(), res: responsePayload });
      return responsePayload;
    }

    let g;
    try {
      const kenoSecret = CONFIG.KENO_SECRET || process.env.ADMIN_PIN || 'hulu-keno-secret';
      g = math.resolveInstant(gameName, wager, clientData || {}, gameRtp(gameName), CONFIG.MAX_PAYOUT, { kenoSecret });
    } catch (e) {
      if (e instanceof math.Bad) throw new Biz(e.message);
      throw e;
    }

    let reservationId = null;
    let out;
    try {
      out = await tx(async c => {
        const user = await lockUser(c, uid);
        const bal = num(user.balance);
        if (bal < wager) throw new Biz('Insufficient balance');

        const visual = g.visual;
        let finalTier = g.tier;
        let finalRoll = g.roll;
        let payout = Math.min(r2(g.payout), CONFIG.MAX_PAYOUT);
        if (isKeno && ctx.kenoLimiter) {
          const playerNetProfit = r2(num(user.total_won) - num(user.total_wagered));
          const limParams = {
            gameName,
            wager,
            basePayout: payout,
            playerBalance: bal,
            playerNetProfit,
            targetRtp: CONFIG.KENO_RTP,
            userId: uid,
            roundId: kenoState ? kenoState.roundId : null
          };
          const limRes = typeof ctx.kenoLimiter.applyAndReserve === 'function'
            ? ctx.kenoLimiter.applyAndReserve(limParams)
            : ctx.kenoLimiter.apply(limParams);
          if (limRes.reservationId) reservationId = limRes.reservationId;
          payout = Math.min(r2(limRes.payout), CONFIG.MAX_PAYOUT);
          if (limRes.adjusted && visual && typeof visual === 'object') {
            visual.rtpAdjusted = true;
            if (payout === 0 && Array.isArray(visual.drawnNumbers) && Array.isArray(visual.picks)) {
              const losingDraw = math.kenoForceLoseDraw(visual.drawnNumbers, visual.picks);
              visual.drawnNumbers = losingDraw.drawn;
              visual.hits = losingDraw.hits;
              finalTier = `${gameName} ${visual.picks.length} spots, ${losingDraw.hits} hits`;
              finalRoll = losingDraw.hits;
            }
          }
        }
        const multiplier = r2(payout / wager);
        const isWin = payout > 0;
        const profit = r2(wager - payout);
        const newBal = r2(bal - wager + payout);
        const betId = newId('BET');
        const prog = computeBetProgress({
          bonusBalance: user.bonus_balance,
          wagerRequirementLeft: user.wager_requirement_left,
          totalDeposited: user.total_deposited,
          firstDepositCompleted: user.first_deposit_completed,
          depositOddsLeft: user.deposit_odds_left,
          wager,
          oddDelta: Math.max(1, multiplier)
        });

        await c.query(
          `UPDATE users SET balance=$1,total_wagered=total_wagered+$2,total_won=total_won+$3,
           bonus_balance=$4,wager_requirement_left=$5,deposit_odds_left=$6,last_active_at=NOW() WHERE user_id=$7`,
          [newBal, wager, payout, prog.newBonusBalance, prog.newWagerRequirementLeft, prog.newDepositOddsLeft, uid]
        );
        await c.query(
          `INSERT INTO universal_bets (bet_id,game_name,user_id,username,bet_amount,rng_roll,tier_applied,multiplier,payout,house_profit,status,game_data)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
          [betId, gameName, uid, user.telegram_username, wager, finalRoll, finalTier, multiplier, payout, profit, isWin ? 'WON' : 'LOST', JSON.stringify(visual)]
        );
        await audit(c, uid, isWin ? 'WIN' : 'BET_LOSS', isWin ? payout : wager, bal, newBal, betId);
        return { betId, multiplier, payout, isWin, newBal, visual, profit, wager, uname: user.telegram_username };
      });
    } catch (e) {
      if (reservationId && ctx.kenoLimiter && typeof ctx.kenoLimiter.releaseReservation === 'function') {
        ctx.kenoLimiter.releaseReservation(reservationId);
      }
      throw e;
    }

    if (isKeno && ctx.kenoLimiter) {
      if (reservationId && typeof ctx.kenoLimiter.commitReservation === 'function') {
        ctx.kenoLimiter.commitReservation(reservationId, out.wager, out.payout);
      } else {
        ctx.kenoLimiter.recordRound(gameName, out.wager, out.payout);
      }
    }
    vaultAdd({ bal: out.profit, wagered: out.wager, payouts: out.payout, profit: out.profit });
    if (ctx.onBetActivity) {
      Promise.resolve(ctx.onBetActivity({ userId: uid, username: out.uname, gameName, wager: out.wager, betsCount: 1 })).catch(() => {});
    }
    if (cacheInvalidate) {
      cacheInvalidate(`userhist:${uid}:`);
      if (out.payout >= 100) cacheInvalidate('feed:');
      if (gameName === 'KenoFast') cacheInvalidate('keno_results:');
      if (gameName === 'ClassicKeno') cacheInvalidate('classic_keno_results:');
    }
    if (out.payout >= 500) io.emit('live_win', { user: mask(out.uname), game: gameName, win: out.payout });

    const responsePayload = {
      success: true,
      betId: out.betId,
      multiplier: out.multiplier,
      payout: out.payout,
      isWin: out.isWin,
      newBalance: out.newBal,
      visualOutcome: out.visual
    };
    if (cleanIdemp) recentIdemp.set(`${uid}:${cleanIdemp}`, { ts: Date.now(), res: responsePayload });
    return responsePayload;
  }

  const CRASH_GAMES = ['Aviator', 'JetX'];

  async function placeCrashBets(req, gameName) {
    const { bets } = req.body || {};
    if (!CRASH_GAMES.includes(gameName)) throw new Biz('Invalid game');
    if (!Array.isArray(bets) || bets.length < 1 || bets.length > 2) throw new Biz('Send 1 or 2 bets');

    const items = bets.map(b => {
      const auto = b.auto ? r2(b.auto) : null;
      if (auto !== null && !(auto >= 1.01 && auto <= CONFIG.MAX_CRASH)) throw new Biz('Invalid auto-cashout value');
      return { wager: validWager(b.amount), auto };
    });
    const total = r2(items.reduce((a, b) => a + b.wager, 0));
    const uid = req.tg.id;

    const out = await tx(async c => {
      const user = await lockUser(c, uid);
      const bal = num(user.balance);
      if (bal < total) throw new Biz('Insufficient balance');
      const open = await c.query(
        `SELECT COUNT(*) n FROM universal_bets WHERE user_id=$1 AND status='IN_FLIGHT' AND flight_start > NOW() - INTERVAL '6 minutes'`,
        [uid]
      );
      if (Number(open.rows[0].n) >= 4) throw new Biz('Finish your open rounds first');

      const roundId = newId('RND');
      const seed = crypto.randomBytes(32).toString('hex');
      const commit = crypto.createHash('sha256').update(seed).digest('hex');
      const cp = math.crashPointFromSeed(seed, roundId, CONFIG.TARGET_RTP, CONFIG.MAX_CRASH);
      const newBal = r2(bal - total);
      const prog = computeBetProgress({
        bonusBalance: user.bonus_balance,
        wagerRequirementLeft: user.wager_requirement_left,
        totalDeposited: user.total_deposited,
        firstDepositCompleted: user.first_deposit_completed,
        depositOddsLeft: user.deposit_odds_left,
        wager: total,
        oddDelta: 0
      });

      await c.query(
        `UPDATE users SET balance=$1,total_wagered=total_wagered+$2,
         bonus_balance=$3,wager_requirement_left=$4,deposit_odds_left=$5,last_active_at=NOW() WHERE user_id=$6`,
        [newBal, total, prog.newBonusBalance, prog.newWagerRequirementLeft, prog.newDepositOddsLeft, uid]
      );

      const ids = [];
      const t0 = new Date();
      for (const it of items) {
        const betId = newId('BET');
        ids.push(betId);
        await c.query(
          `INSERT INTO universal_bets (bet_id,game_name,user_id,username,bet_amount,rng_roll,tier_applied,multiplier,payout,house_profit,status,game_data,flight_start)
           VALUES ($1,$2,$3,$4,$5,0,'Crash',0,0,0,'IN_FLIGHT',$6,$7)`,
          [betId, gameName, uid, user.telegram_username, it.wager, JSON.stringify({ seed, commit, crashPoint: cp, auto: it.auto, roundId }), t0]
        );
      }
      await audit(c, uid, 'BET_TAKEOFF', total, bal, newBal, roundId);
      return { roundId, commit, ids, newBal, cp, t0: t0.getTime(), uname: user.telegram_username };
    });

    vaultAdd({ bal: total, wagered: total, profit: total });
    if (ctx.onBetActivity) {
      Promise.resolve(ctx.onBetActivity({ userId: uid, username: out.uname, gameName, wager: total, betsCount: items.length })).catch(() => {});
    }
    out.ids.forEach((id, i) => flights.set(id, { uid, cp: out.cp, auto: items[i].auto, start: out.t0 }));

    return {
      success: true,
      roundId: out.roundId,
      commit: out.commit,
      betIds: out.ids,
      newBalance: out.newBal,
      growth: { a: math.CRASH_A, b: math.CRASH_B, c: math.CRASH_C }
    };
  }

  async function resolveCrash(c, betId, uid, opts = {}) {
    if (!opts.locked) {
      const head = await c.query(`SELECT game_data FROM universal_bets WHERE bet_id=$1 AND user_id=$2 AND game_name=ANY($3)`, [betId, uid, CRASH_GAMES]);
      if (!head.rows.length) throw new Biz('Bet not found', 404);
      await c.query(
        `SELECT bet_id FROM universal_bets WHERE user_id=$1 AND game_name=ANY($3) AND (CASE WHEN game_name=ANY($3) THEN game_data::jsonb->>'roundId' END)=$2 ORDER BY bet_id FOR UPDATE`,
        [uid, parseJson(head.rows[0].game_data).roundId || null, CRASH_GAMES]
      );
    }
    const r = await c.query(`SELECT * FROM universal_bets WHERE bet_id=$1 AND user_id=$2 AND game_name=ANY($3)`, [betId, uid, CRASH_GAMES]);
    if (!r.rows.length) throw new Biz('Bet not found', 404);
    const b = r.rows[0], gd = parseJson(b.game_data), wager = num(b.bet_amount);
    const start = b.flight_start ? new Date(b.flight_start).getTime() : 0;
    const bal = async () => num((await c.query('SELECT balance FROM users WHERE user_id=$1', [uid])).rows[0].balance);

    const reveal = async () => {
      const s = await c.query(
        `SELECT 1 FROM universal_bets WHERE status='IN_FLIGHT' AND bet_id<>$1 AND user_id=$2 AND game_name=ANY($4)
         AND (CASE WHEN game_name=ANY($4) THEN game_data::jsonb->>'roundId' END)=$3 LIMIT 1`,
        [betId, uid, gd.roundId || null, CRASH_GAMES]
      );
      return s.rows.length ? {} : { crashPoint: gd.crashPoint, serverSeed: gd.seed, commit: gd.commit };
    };

    if (b.status !== 'IN_FLIGHT') {
      flights.delete(betId);
      return { state: b.status === 'WON' ? 'WON' : 'CRASHED', multiplier: num(b.multiplier), payout: num(b.payout), newBalance: await bal(), ...(await reveal()) };
    }

    const d = math.decideCrash({
      cp: gd.crashPoint,
      auto: gd.auto,
      el: start ? (Date.now() - start) / 1000 : 1e6,
      cashout: !!opts.cashout,
      clientMult: opts.clientMult
    });

    if (d.state === 'FLYING') {
      flights.set(betId, { uid, cp: gd.crashPoint, auto: gd.auto, start });
      return { state: 'FLYING' };
    }
    if (d.state === 'EARLY') throw new Biz('Too early to cash out');

    let payout = 0, mult = 0;
    if (d.state === 'WON') {
      mult = d.mult;
      payout = Math.min(r2(wager * mult), CONFIG.MAX_PAYOUT);
      const uRow = (await c.query('SELECT balance,total_deposited,first_deposit_completed,deposit_odds_left FROM users WHERE user_id=$1 FOR UPDATE', [uid])).rows[0];
      const before = num(uRow.balance);
      const after = r2(before + payout);
      const nextOddsLeft = computeSettlementOdds({
        totalDeposited: uRow.total_deposited,
        firstDepositCompleted: uRow.first_deposit_completed,
        depositOddsLeft: uRow.deposit_odds_left,
        oddDelta: mult >= 1.20 ? mult : 0
      });
      await c.query('UPDATE users SET balance=$1,total_won=total_won+$2,deposit_odds_left=$3 WHERE user_id=$4', [after, payout, nextOddsLeft, uid]);
      if (opts.vd) opts.vd.push({ bal: -payout, payouts: payout, profit: -payout });
      await audit(c, uid, 'CASHOUT_WIN', payout, before, after, betId);
    } else if (d.state === 'CRASHED') {
      const uRow = (await c.query('SELECT total_deposited,first_deposit_completed,deposit_odds_left FROM users WHERE user_id=$1 FOR UPDATE', [uid])).rows[0];
      if (uRow) {
        const nextOddsLeft = computeSettlementOdds({
          totalDeposited: uRow.total_deposited,
          firstDepositCompleted: uRow.first_deposit_completed,
          depositOddsLeft: uRow.deposit_odds_left,
          oddDelta: 1
        });
        await c.query('UPDATE users SET deposit_odds_left=$1 WHERE user_id=$2', [nextOddsLeft, uid]);
      }
    }

    await c.query(`UPDATE universal_bets SET status=$1,multiplier=$2,payout=$3,house_profit=$4 WHERE bet_id=$5`, [
      d.state === 'WON' ? 'WON' : 'LOST', mult, payout, r2(wager - payout), betId
    ]);
    flights.delete(betId);

    if (d.state === 'CRASHED') {
      const sib = await c.query(
        `SELECT bet_id FROM universal_bets WHERE status='IN_FLIGHT' AND bet_id<>$1 AND user_id=$2 AND game_name=ANY($4)
         AND (CASE WHEN game_name=ANY($4) THEN game_data::jsonb->>'roundId' END)=$3 ORDER BY bet_id`,
        [betId, uid, gd.roundId || null, CRASH_GAMES]
      );
      for (const s of sib.rows) await resolveCrash(c, s.bet_id, uid, { vd: opts.vd, locked: true });
    }

    return { state: d.state === 'WON' ? 'WON' : 'CRASHED', multiplier: mult, payout, newBalance: await bal(), ...(await reveal()) };
  }

  async function settleCrashRoute(req, res, cashout) {
    const betId = String((cashout ? req.body?.betId : req.query?.betId) || '');
    if (!betId) throw new Biz('betId required');
    if (cashout) {
      const liveOut = await crashEngine.cashoutRoomBet(req);
      if (liveOut) return res.json(liveOut);
    }
    if (!cashout) {
      const f = flights.get(betId);
      if (f && f.uid === req.tg.id && math.decideCrash({ cp: f.cp, auto: f.auto, el: (Date.now() - f.start) / 1000, cashout: false }).state === 'FLYING') {
        return res.json({ success: true, state: 'FLYING' });
      }
    }
    const res2 = await tx(async c => {
      const vd = [];
      const r = await resolveCrash(c, betId, req.tg.id, { cashout, clientMult: req.body?.clientMult, vd });
      return { r, vd };
    });
    res2.vd.forEach(vaultAdd);
    const out = res2.r;
    if (cacheInvalidate && out.state !== 'FLYING') cacheInvalidate(`userhist:${req.tg.id}:`);
    if (out.state === 'WON' && out.payout >= 500) io.emit('live_win', { user: mask(req.tg.username), game: 'Crash', win: out.payout });
    res.json({ success: true, ...out });
  }

  function createCrashRouter(gameName) {
    const router = express.Router();
    router.post('/bet', ctx.userAuth, ctx.limit('crash', 120, 60e3), ctx.h(async (req, res) => {
      if (req.body?.roundId) {
        return res.json(await crashEngine.placeRoomBet(req, gameName));
      }
      res.json(await placeCrashBets(req, gameName));
    }));
    router.post('/cancel', ctx.userAuth, ctx.limit('crash', 120, 60e3), ctx.h(async (req, res) => {
      res.json(await crashEngine.cancelRoomBet(req));
    }));
    router.get('/room', ctx.limit('feed', 120, 60e3), ctx.h(async (req, res) => {
      const auth = ctx.parseInitData ? ctx.parseInitData(req.headers['x-telegram-init-data'] || req.query?.initData) : null;
      res.json(crashEngine.getRoomState(gameName, auth?.id || null));
    }));
    router.get('/status', ctx.userAuth, ctx.limit('crashstat', 600, 60e3), ctx.h((req, res) => settleCrashRoute(req, res, false)));
    router.post('/cashout', ctx.userAuth, ctx.limit('crash', 120, 60e3), ctx.h((req, res) => settleCrashRoute(req, res, true)));
    router.get('/feed', ctx.limit('feed', 60, 60e3), ctx.h(async (_req, res) => {
      const load = async () => {
        const c = await pool.query(`SELECT game_data FROM universal_bets WHERE game_name=$1 AND status IN ('WON','LOST') ORDER BY created_at DESC LIMIT 30`, [gameName]);
        const seen = new Set(), crashes = [];
        for (const r of c.rows) {
          const g = parseJson(r.game_data);
          if (g.roundId && !seen.has(g.roundId)) { seen.add(g.roundId); crashes.push(g.crashPoint); }
          if (crashes.length >= 15) break;
        }
        return crashes;
      };
      const crashes = cache ? await cache.getOrLoad(`game_feed:${gameName}`, 5000, load) : await load();
      res.json({ success: true, game: gameName, crashes });
    }));
    return router;
  }

  const settledKenoDraws = new Map(); // `${gameName}:${roundId}` -> number[]
  const settlingKenoLocks = new Map(); // `${gameName}:${roundId}` -> Promise<number[]>

  function rememberKenoDraw(key, draw) {
    settledKenoDraws.set(key, draw);
    if (settledKenoDraws.size > 60) {
      const oldestKey = settledKenoDraws.keys().next().value;
      settledKenoDraws.delete(oldestKey);
    }
  }

  async function settleKenoRound(gameName, roundId) {
    const g = gameName === 'ClassicKeno' ? 'ClassicKeno' : 'KenoFast';
    const rid = Number(roundId);
    const key = `${g}:${rid}`;
    if (settlingKenoLocks.has(key)) return settlingKenoLocks.get(key);

    const kenoSecret = CONFIG.KENO_SECRET || process.env.ADMIN_PIN || 'hulu-keno-secret';
    const p = (async () => {
      const postCommit = [];
      const drawnNumbers = await tx(async c => {
        const inflightRes = await c.query(
          `SELECT bet_id,user_id,username,bet_amount,game_data FROM universal_bets WHERE game_name=$1 AND status='IN_FLIGHT' FOR UPDATE`,
          [g]
        );
        const pendingRows = (inflightRes.rows || []).filter(row => {
          const gd = parseJson(row.game_data);
          return Number(gd.roundId) === rid;
        });

        let chosenDraw = settledKenoDraws.get(key) || null;
        if (!chosenDraw) {
          const settledRes = await c.query(
            `SELECT game_data FROM universal_bets WHERE game_name=$1 AND status IN ('WON','LOST') ORDER BY created_at DESC LIMIT 60`,
            [g]
          );
          for (const sr of (settledRes.rows || [])) {
            const sgd = parseJson(sr.game_data);
            if (Number(sgd.roundId) === rid && Array.isArray(sgd.drawnNumbers) && sgd.drawnNumbers.length === 20) {
              chosenDraw = sgd.drawnNumbers.map(Number);
              break;
            }
          }
        }

        if (!chosenDraw && pendingRows.length > 0) {
          const userIds = Array.from(new Set(pendingRows.map(r => String(r.user_id))));
          const uRes = await c.query(
            `SELECT user_id,balance,total_won,total_wagered FROM users WHERE user_id=ANY($1::text[])`,
            [userIds]
          );
          const uMap = new Map((uRes.rows || []).map(u => [String(u.user_id), u]));

          const tickets = pendingRows.map(row => {
            const gd = parseJson(row.game_data);
            const u = uMap.get(String(row.user_id));
            const curBal = u ? num(u.balance) : 0;
            const wager = num(row.bet_amount);
            const preBal = Number.isFinite(Number(gd.preBetBalance)) ? Number(gd.preBetBalance) : r2(curBal + wager);
            const netProfit = u ? r2(num(u.total_won) - num(u.total_wagered)) : null;
            return {
              userId: String(row.user_id),
              wager,
              picks: Array.isArray(gd.picks) ? gd.picks.map(Number) : [],
              playerBalance: preBal,
              playerNetProfit: netProfit
            };
          });

          if (ctx.kenoLimiter && typeof ctx.kenoLimiter.selectSmartRoundDraw === 'function') {
            const sel = ctx.kenoLimiter.selectSmartRoundDraw({
              gameName: g,
              roundId: rid,
              tickets,
              targetRtp: CONFIG.KENO_RTP,
              kenoSecret
            });
            chosenDraw = sel.drawnNumbers;
          } else {
            chosenDraw = math.kenoDrawForRound(kenoSecret, g, rid);
          }
        }

        if (!chosenDraw) {
          chosenDraw = math.kenoDrawForRound(kenoSecret, g, rid);
        }
        rememberKenoDraw(key, chosenDraw);

        if (!pendingRows.length) return chosenDraw;

        const drawnSet = new Set(chosenDraw);
        for (const row of pendingRows) {
          const gd = parseJson(row.game_data);
          const picks = Array.isArray(gd.picks) ? gd.picks.map(Number) : [];
          const hits = picks.filter(n => drawnSet.has(n)).length;
          const mult = (math.KENO_PAYTABLE[picks.length] && math.KENO_PAYTABLE[picks.length][hits]) || 0;
          const wager = num(row.bet_amount);
          const payout = Math.min(r2(wager * mult), CONFIG.MAX_PAYOUT);
          const finalMult = wager > 0 ? r2(payout / wager) : 0;
          const isWin = payout > 0;
          const profit = r2(wager - payout);
          const tier = `${g} ${picks.length} spots, ${hits} hits`;
          const nextGd = JSON.stringify({ roundId: rid, picks, drawnNumbers: chosenDraw, hits, pending: false });

          await c.query(
            `UPDATE universal_bets SET status=$1,rng_roll=$2,tier_applied=$3,multiplier=$4,payout=$5,house_profit=$6,game_data=$7 WHERE bet_id=$8`,
            [isWin ? 'WON' : 'LOST', hits, tier, finalMult, payout, profit, nextGd, row.bet_id]
          );

          if (payout > 0) {
            const uRow = await lockUser(c, row.user_id);
            const before = num(uRow.balance);
            const after = r2(before + payout);
            await c.query('UPDATE users SET balance=$1,total_won=total_won+$2 WHERE user_id=$3', [after, payout, row.user_id]);
            await audit(c, row.user_id, 'WIN', payout, before, after, row.bet_id);
          }

          postCommit.push({ uid: String(row.user_id), uname: row.username, wager, payout });
        }
        return chosenDraw;
      });

      for (const pc of postCommit) {
        if (pc.payout > 0) {
          vaultAdd({ bal: -pc.payout, wagered: 0, payouts: pc.payout, profit: -pc.payout });
        }
        if (ctx.kenoLimiter) {
          ctx.kenoLimiter.recordRound(g, pc.wager, pc.payout, { userId: pc.uid, roundId: rid });
        }
        if (cacheInvalidate) {
          cacheInvalidate(`userhist:${pc.uid}:`);
          if (pc.payout >= 100) cacheInvalidate('feed:');
        }
        if (pc.payout >= 500) io.emit('live_win', { user: mask(pc.uname), game: g, win: pc.payout });
      }
      if (postCommit.length && cacheInvalidate) {
        if (g === 'KenoFast') cacheInvalidate('keno_results:');
        if (g === 'ClassicKeno') cacheInvalidate('classic_keno_results:');
      }
      return drawnNumbers;
    })().finally(() => {
      settlingKenoLocks.delete(key);
    });

    settlingKenoLocks.set(key, p);
    return p;
  }

  async function settleDueKenoRounds() {
    const cur = math.kenoCycleState(Date.now());
    for (const g of ['KenoFast', 'ClassicKeno']) {
      try {
        const res = await pool.query(
          `SELECT game_data FROM universal_bets WHERE game_name=$1 AND status='IN_FLIGHT' ORDER BY created_at DESC LIMIT 100`,
          [g]
        );
        const dueIds = new Set();
        for (const row of (res.rows || [])) {
          const gd = parseJson(row.game_data);
          const rid = Number(gd.roundId);
          if (!Number.isInteger(rid)) continue;
          if (rid < cur.roundId || (rid === cur.roundId && cur.isDrawing)) {
            dueIds.add(rid);
          }
        }
        for (const rid of dueIds) {
          await settleKenoRound(g, rid);
        }
      } catch (_) {}
    }
  }

  return {
    gameRtp,
    creditWin,
    balanceOf,
    processInstantBet,
    settleKenoRound,
    settleDueKenoRounds,
    placeCrashBets,
    resolveCrash,
    settleCrashRoute,
    createCrashRouter,
    crashEngine,
    CRASH_GAMES
  };
}

module.exports = { createSharedHelpers };
