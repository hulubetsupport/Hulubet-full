'use strict';
const crypto = require('crypto');
const express = require('express');
const math = require('../lib/safari-simba-math');
const { computeBetProgress } = require('../lib/bonus-engine');

module.exports = function createSafariSimbaModule(ctx) {
  const GAME_NAME = 'SafariSimba';
  const router = express.Router();

  const configHandler = (_req, res) => {
    res.json({
      success: true,
      game: GAME_NAME,
      title: 'Safari Simba',
      currency: 'ETB',
      rtp: ctx.r2(ctx.CONFIG.TARGET_RTP * 100),
      minBet: math.MIN_BET,
      maxBet: ctx.CONFIG.MAX_BET,
      maxPayout: ctx.CONFIG.MAX_PAYOUT,
      maxWinMult: math.MAX_WIN_MULT,
      betSteps: math.BET_STEPS.filter(b => b <= ctx.CONFIG.MAX_BET),
      symbols: math.SYMBOLS.map(s => ({ id: s.id, name: s.name, mult: s.mult, expandable: s.expandable, img: s.img })),
      paylines: math.PAYLINES
    });
  };

  const handleSpin = async (req, res) => {
    const rawAmount = req.body?.amount ?? req.body?.betAmount;
    const wager = ctx.r2(rawAmount);
    if (!Number.isFinite(wager) || wager < math.MIN_BET || wager > ctx.CONFIG.MAX_BET) {
      throw new ctx.Biz(`Bet must be between ${math.MIN_BET} and ${ctx.CONFIG.MAX_BET} ETB`);
    }

    const uid = req.tg.id;
    const sim = math.resolveSafariSimbaSpin({
      wager,
      rtp: ctx.CONFIG.TARGET_RTP,
      maxPayout: ctx.CONFIG.MAX_PAYOUT
    });

    const payout = sim.payout;
    const multiplier = sim.multiplier;
    const isWin = sim.isWin;
    const profit = ctx.r2(wager - payout);

    const out = await ctx.tx(async c => {
      const user = await ctx.lockUser(c, uid);
      const bal = ctx.num(user.balance);
      if (bal < wager) {
        throw new ctx.Biz(`Insufficient balance (need ${wager.toFixed(2)} ETB)`);
      }

      const newBal = ctx.r2(bal - wager + payout);
      const betId = ctx.newId('SIM');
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

      const compactData = {
        amount: wager,
        capped: sim.capped,
        reelMultiplier: sim.visualOutcome.reelMultiplier,
        winningLines: sim.visualOutcome.winningLines.length,
        expandedReels: sim.visualOutcome.expandedReels.length,
        gambleRounds: 0,
        gambleState: sim.visualOutcome.canGamble ? 'READY' : 'NONE'
      };

      await c.query(
        `INSERT INTO universal_bets (bet_id,game_name,user_id,username,bet_amount,rng_roll,tier_applied,multiplier,payout,house_profit,status,game_data)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [betId, GAME_NAME, uid, user.telegram_username, wager, sim.roll, sim.tier, multiplier, payout, profit, isWin ? 'WON' : 'LOST', JSON.stringify(compactData)]
      );

      await ctx.audit(c, uid, isWin ? 'WIN' : 'BET_LOSS', isWin ? payout : wager, bal, newBal, betId);
      return { betId, newBal, uname: user.telegram_username };
    });

    ctx.vaultAdd({ bal: profit, wagered: wager, payouts: payout, profit });
    if (ctx.onBetActivity) {
      Promise.resolve(ctx.onBetActivity({ userId: uid, username: out.uname, gameName: GAME_NAME, wager, betsCount: 1 })).catch(() => {});
    }
    if (ctx.cacheInvalidate) {
      ctx.cacheInvalidate(`userhist:${uid}:`);
      if (payout >= 100) ctx.cacheInvalidate('feed:');
    }
    if (payout >= 500) {
      ctx.io.emit('live_win', { user: ctx.mask(out.uname), game: GAME_NAME, win: payout });
    }

    res.json({
      success: true,
      betId: out.betId,
      game: GAME_NAME,
      newBalance: out.newBal,
      payout,
      multiplier,
      isWin,
      capped: sim.capped,
      message: 'OK',
      visualOutcome: sim.visualOutcome
    });
  };

  const handleGamble = async (req, res) => {
    const betId = String(req.body?.betId || '').trim();
    const choice = String(req.body?.choice || '').trim().toLowerCase();
    if (!betId) throw new ctx.Biz('betId is required');
    if (choice !== 'red' && choice !== 'black') throw new ctx.Biz('Choice must be red or black');
    const uid = req.tg.id;

    const out = await ctx.tx(async c => {
      const br = await c.query(
        `SELECT * FROM universal_bets WHERE bet_id=$1 AND user_id=$2 AND game_name=$3 FOR UPDATE`,
        [betId, uid, GAME_NAME]
      );
      if (!br.rows.length) throw new ctx.Biz('Round not found', 404);
      const b = br.rows[0];
      const gd = ctx.parseJson(b.game_data);
      const curWin = ctx.num(b.payout);
      const wager = ctx.num(b.bet_amount);
      const prevRounds = Number(gd.gambleRounds || 0);

      if (b.status !== 'WON' || !(curWin > 0) || gd.gambleState === 'LOST' || gd.gambleState === 'COLLECTED') {
        throw new ctx.Biz('This win is no longer eligible to gamble');
      }
      if (prevRounds >= math.MAX_GAMBLE_ROUNDS) {
        throw new ctx.Biz('Maximum gamble rounds reached');
      }
      if (curWin * 2 > ctx.CONFIG.MAX_PAYOUT || curWin * 2 > wager * math.MAX_GAMBLE_BET_MULT) {
        throw new ctx.Biz('Maximum gamble payout limit reached');
      }

      const user = await ctx.lockUser(c, uid);
      const bal = ctx.num(user.balance);
      if (bal < curWin) {
        throw new ctx.Biz('Insufficient balance to stake current win');
      }

      const isRed = crypto.randomInt(0, 2) === 0;
      const color = isRed ? 'red' : 'black';
      const suit = isRed
        ? (crypto.randomInt(0, 2) === 0 ? '♦' : '♥')
        : (crypto.randomInt(0, 2) === 0 ? '♣' : '♠');
      const won = color === choice;
      const rounds = prevRounds + 1;

      if (won) {
        const nextWin = ctx.r2(curWin * 2);
        const newBal = ctx.r2(bal + curWin);
        const nextMult = wager > 0 ? ctx.r2(nextWin / wager) : 0;
        const nextProfit = ctx.r2(wager - nextWin);
        const canContinue = rounds < math.MAX_GAMBLE_ROUNDS
          && nextWin * 2 <= wager * math.MAX_GAMBLE_BET_MULT
          && nextWin * 2 <= ctx.CONFIG.MAX_PAYOUT;
        const nextGd = { ...gd, gambleRounds: rounds, lastGambleColor: color, gambleState: 'WON' };
        await c.query(
          `UPDATE users SET balance=$1, total_won=total_won+$2 WHERE user_id=$3`,
          [newBal, curWin, uid]
        );
        await c.query(
          `UPDATE universal_bets SET payout=$1, multiplier=$2, house_profit=$3, game_data=$4 WHERE bet_id=$5`,
          [nextWin, nextMult, nextProfit, JSON.stringify(nextGd), betId]
        );
        await ctx.audit(c, uid, 'SLOT_GAMBLE_WIN', curWin, bal, newBal, betId);
        return { won: true, suit, color, newWin: nextWin, nextMult, newBalance: newBal, canContinue, delta: curWin };
      }

      const newBal = ctx.r2(bal - curWin);
      const nextGd = { ...gd, gambleRounds: rounds, lastGambleColor: color, gambleState: 'LOST' };
      await c.query(
        `UPDATE users SET balance=$1, total_won=GREATEST(0, total_won-$2) WHERE user_id=$3`,
        [newBal, curWin, uid]
      );
      await c.query(
        `UPDATE universal_bets SET status='LOST', payout=0, multiplier=0, house_profit=$1, game_data=$2 WHERE bet_id=$3`,
        [wager, JSON.stringify(nextGd), betId]
      );
      await ctx.audit(c, uid, 'SLOT_GAMBLE_LOSS', curWin, bal, newBal, betId);
      return { won: false, suit, color, newWin: 0, nextMult: 0, newBalance: newBal, canContinue: false, delta: -curWin };
    });

    ctx.vaultAdd({ bal: -out.delta, payouts: out.delta, profit: -out.delta });
    if (ctx.cacheInvalidate) ctx.cacheInvalidate(`userhist:${uid}:`);

    res.json({
      success: true,
      betId,
      game: GAME_NAME,
      newBalance: out.newBalance,
      payout: out.newWin,
      multiplier: out.nextMult,
      isWin: out.won,
      message: 'OK',
      visualOutcome: {
        canGamble: out.canContinue,
        gambleCard: {
          suit: out.suit,
          color: out.color,
          won: out.won,
          newWin: out.newWin,
          canContinue: out.canContinue
        }
      }
    });
  };

  const handleCollect = async (req, res) => {
    const betId = String(req.body?.betId || '').trim();
    if (!betId) throw new ctx.Biz('betId is required');
    const uid = req.tg.id;

    const out = await ctx.tx(async c => {
      const br = await c.query(
        `SELECT * FROM universal_bets WHERE bet_id=$1 AND user_id=$2 AND game_name=$3 FOR UPDATE`,
        [betId, uid, GAME_NAME]
      );
      if (!br.rows.length) throw new ctx.Biz('Round not found', 404);
      const b = br.rows[0];
      const gd = ctx.parseJson(b.game_data);
      const user = await ctx.lockUser(c, uid);
      const bal = ctx.num(user.balance);
      const curWin = ctx.num(b.payout);
      if (b.status === 'WON' && gd.gambleState !== 'COLLECTED') {
        const nextGd = { ...gd, gambleState: 'COLLECTED' };
        await c.query(`UPDATE universal_bets SET game_data=$1 WHERE bet_id=$2`, [JSON.stringify(nextGd), betId]);
      }
      return { newBalance: bal, payout: curWin, multiplier: ctx.num(b.multiplier) };
    });

    res.json({
      success: true,
      betId,
      game: GAME_NAME,
      newBalance: out.newBalance,
      payout: out.payout,
      multiplier: out.multiplier,
      isWin: out.payout > 0,
      message: 'Collected'
    });
  };

  const playHandler = ctx.h(async (req, res) => {
    const action = String(req.body?.action || 'spin').trim().toLowerCase();
    if (action === 'gamble') return handleGamble(req, res);
    if (action === 'collect') return handleCollect(req, res);
    return handleSpin(req, res);
  });

  router.get('/config', configHandler);
  router.post('/play', ctx.userAuth, ctx.limit('bet', 120, 60e3), playHandler);

  return {
    name: GAME_NAME,
    slug: 'safari-simba',
    routePath: '/Safari-Simba',
    htmlFile: 'safarisimba.html',
    type: 'instant',
    router,
    configHandler,
    playHandler
  };
};
