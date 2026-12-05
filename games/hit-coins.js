'use strict';
const express = require('express');
const hitCoinsMath = require('../lib/hit-coins-math');
const { computeBetProgress } = require('../lib/bonus-engine');

module.exports = function createHitCoinsModule(ctx) {
  const GAME_NAME = 'HitCoins2';
  const router = express.Router();

  const configHandler = (_req, res) => {
    res.json({
      success: true,
      game: GAME_NAME,
      title: 'Hit Coins 2: Hold and Spin',
      currency: 'ETB',
      rtp: ctx.r2(ctx.CONFIG.TARGET_RTP * 100),
      minBet: hitCoinsMath.MIN_BET,
      maxBet: ctx.CONFIG.MAX_BET,
      maxPayout: ctx.CONFIG.MAX_PAYOUT,
      betSteps: hitCoinsMath.BET_STEPS.filter(b => b <= ctx.CONFIG.MAX_BET),
      jackpots: hitCoinsMath.JACKPOTS
    });
  };

  const playHandler = ctx.h(async (req, res) => {
    const rawAmount = req.body?.amount ?? req.body?.betAmount;
    const wager = ctx.r2(rawAmount);
    if (!Number.isFinite(wager) || wager < hitCoinsMath.MIN_BET || wager > ctx.CONFIG.MAX_BET) {
      throw new ctx.Biz(`Bet must be between ${hitCoinsMath.MIN_BET} and ${ctx.CONFIG.MAX_BET} ETB`);
    }

    const uid = req.tg.id;
    const sim = hitCoinsMath.resolveHitCoinsSpin({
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
      const betId = ctx.newId('BET');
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
        winningLines: sim.visualOutcome.winningLines.length,
        hillOfGold: Boolean(sim.visualOutcome.hillOfGold?.triggered),
        bonusTriggered: Boolean(sim.visualOutcome.bonus?.triggered),
        bonusMultiplier: sim.visualOutcome.bonus?.bonusMultiplier || 0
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
  });

  router.get('/config', configHandler);
  router.post('/play', ctx.userAuth, ctx.limit('bet', 120, 60e3), playHandler);

  return {
    name: GAME_NAME,
    slug: 'hit-coins-2',
    routePath: '/Hit-Coins-2',
    htmlFile: 'hitcoins.html',
    type: 'instant',
    router,
    configHandler,
    playHandler
  };
};
