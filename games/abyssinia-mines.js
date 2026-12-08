'use strict';
const express = require('express');
const crypto = require('crypto');
const minesMath = require('../lib/mines-math');
const { computeBetProgress, computeSettlementOdds } = require('../lib/bonus-engine');

module.exports = function createAbyssiniaMinesModule(ctx, shared) {
  const gameName = 'AbyssiniaMines';
  const slug = 'abyssinia-mines';
  const routePath = '/Abyssinia-mines';
  const htmlFile = 'mines.html';
  const auditTag = 'MINES_WIN';
  const voidTag = 'MINES_VOID';

  const { pool, io, CONFIG, Biz, tx, audit, lockUser, validWager, newId, mask, parseJson, vaultAdd, r2, num } = ctx;
  const router = express.Router();

  const presetCounts = [1, 3, 5, 10, 15, 20];

  router.get('/config', (_req, res) => {
    const ladders = {};
    for (let m = minesMath.MIN_MINES; m <= minesMath.MAX_MINES; m++) {
      ladders[m] = minesMath.buildMinesLadder(m);
    }
    res.json({
      success: true,
      game: gameName,
      totalTiles: minesMath.TOTAL_TILES,
      minMines: minesMath.MIN_MINES,
      maxMines: minesMath.MAX_MINES,
      presetCounts,
      ladders
    });
  });

  router.post('/start', ctx.userAuth, ctx.limit('chicken', 120, 60e3), ctx.h(async (req, res) => {
    const mines = minesMath.validMinesCount(req.body?.mines ?? 3);
    if (mines === null) throw new Biz(`Choose between ${minesMath.MIN_MINES} and ${minesMath.MAX_MINES} mines`);
    const wager = validWager(req.body?.betAmount);
    const uid = req.tg.id;
    const { ladder, survival } = minesMath.buildMinesSurvival(mines, CONFIG.TARGET_RTP);
    const u = crypto.randomInt(0, 1e9) / 1e9;

    const out = await tx(async c => {
      const user = await lockUser(c, uid);
      const bal = num(user.balance);
      if (bal < wager) throw new Biz('Insufficient balance');

      const open = await c.query(
        `SELECT 1 FROM universal_bets WHERE user_id=$1 AND game_name=$2 AND status='IN_FLIGHT' AND flight_start > NOW() - INTERVAL '10 minutes' LIMIT 1`,
        [uid, gameName]
      );
      if (open.rows.length) throw new Biz('Finish your current Abyssinia Mines round first');

      const betId = newId('BET');
      const newBal = r2(bal - wager);
      const prog = computeBetProgress({
        bonusBalance: user.bonus_balance,
        wagerRequirementLeft: user.wager_requirement_left,
        totalDeposited: user.total_deposited,
        firstDepositCompleted: user.first_deposit_completed,
        depositOddsLeft: user.deposit_odds_left,
        wager,
        oddDelta: 0
      });

      await c.query(
        `UPDATE users SET balance=$1,total_wagered=total_wagered+$2,
         bonus_balance=$3,wager_requirement_left=$4,deposit_odds_left=$5,last_active_at=NOW() WHERE user_id=$6`,
        [newBal, wager, prog.newBonusBalance, prog.newWagerRequirementLeft, prog.newDepositOddsLeft, uid]
      );
      const gd = {
        mines,
        u,
        S: survival,
        revealed: [],
        step: 0
      };
      await c.query(
        `INSERT INTO universal_bets (bet_id,game_name,user_id,username,bet_amount,rng_roll,tier_applied,multiplier,payout,house_profit,status,game_data,flight_start)
         VALUES ($1,$2,$3,$4,$5,0,$6,0,0,0,'IN_FLIGHT',$7,$8)`,
        [betId, gameName, uid, user.telegram_username, wager, `${gameName} ${mines}M`, JSON.stringify(gd), new Date()]
      );
      await audit(c, uid, 'BET_START', wager, bal, newBal, betId);
      return { betId, newBal, uname: user.telegram_username };
    });

    vaultAdd({ bal: wager, wagered: wager, profit: wager });
    if (ctx.onBetActivity) {
      Promise.resolve(ctx.onBetActivity({ userId: uid, username: out.uname, gameName, wager, betsCount: 1 })).catch(() => {});
    }

    res.json({
      success: true,
      betId: out.betId,
      mines,
      ladder,
      gemsRemaining: minesMath.TOTAL_TILES - mines,
      nextMultiplier: ladder[0],
      newBalance: out.newBal
    });
  }));

  router.get('/active', ctx.userAuth, ctx.limit('chickenstep', 300, 60e3), ctx.h(async (req, res) => {
    const r = await pool.query(
      `SELECT bet_id,bet_amount,game_data FROM universal_bets WHERE user_id=$1 AND game_name=$2 AND status='IN_FLIGHT' AND flight_start > NOW() - INTERVAL '10 minutes' ORDER BY flight_start DESC LIMIT 1`,
      [req.tg.id, gameName]
    );
    if (!r.rows.length) return res.json({ success: true, active: null });
    const row = r.rows[0];
    const gd = parseJson(row.game_data);
    const mines = minesMath.validMinesCount(gd.mines) || 3;
    const revealed = Array.isArray(gd.revealed) ? gd.revealed : [];
    const ladder = minesMath.buildMinesLadder(mines);
    const step = revealed.length;
    const betAmount = num(row.bet_amount);
    const currentMultiplier = step > 0 ? ladder[step - 1] : 1.0;
    const potential = step > 0 ? Math.min(r2(betAmount * currentMultiplier), CONFIG.MAX_PAYOUT) : 0;

    res.json({
      success: true,
      active: {
        betId: row.bet_id,
        betAmount,
        mines,
        revealed,
        step,
        ladder,
        currentMultiplier,
        nextMultiplier: ladder[step] || ladder[ladder.length - 1],
        potential,
        gemsRemaining: Math.max(0, minesMath.TOTAL_TILES - mines - step)
      }
    });
  }));

  router.post('/pick', ctx.userAuth, ctx.limit('chickenstep', 300, 60e3), ctx.h(async (req, res) => {
    const betId = String(req.body?.betId || '');
    const tileIdx = minesMath.validTileIndex(req.body?.tileIdx);
    if (tileIdx === null) throw new Biz('Invalid tile position');
    const uid = req.tg.id;

    const o = await tx(async c => {
      const vd = [];
      const r = await c.query(`SELECT * FROM universal_bets WHERE bet_id=$1 AND user_id=$2 AND game_name=$3 FOR UPDATE`, [betId, uid, gameName]);
      if (!r.rows.length) throw new Biz('Round not found', 404);
      const b = r.rows[0];
      if (b.status !== 'IN_FLIGHT') throw new Biz('This round is already finished');

      const gd = parseJson(b.game_data);
      const wager = num(b.bet_amount);
      const mines = minesMath.validMinesCount(gd.mines) || 3;
      const revealed = Array.isArray(gd.revealed) ? gd.revealed.slice() : [];
      if (revealed.includes(tileIdx)) throw new Biz('Tile already revealed');

      const ladder = minesMath.buildMinesLadder(mines);
      const maxSafe = minesMath.TOTAL_TILES - mines;
      if (revealed.length >= maxSafe) throw new Biz('Board already cleared');

      const step = revealed.length + 1;
      const S = Array.isArray(gd.S) ? gd.S : minesMath.buildMinesSurvival(mines, CONFIG.TARGET_RTP).survival;
      const alive = Number(gd.u) < (S[step - 1] ?? 0);

      if (!alive) {
        const mineIndices = minesMath.revealConsistentMines(mines, revealed, tileIdx);
        await c.query(
          `UPDATE universal_bets SET status='LOST',multiplier=0,payout=0,house_profit=$1,game_data=$2 WHERE bet_id=$3`,
          [wager, JSON.stringify({ ...gd, revealed, step, hitTile: tileIdx, mineIndices }), betId]
        );
        const uRow = await lockUser(c, uid);
        const nextOddsLeft = computeSettlementOdds({
          totalDeposited: uRow.total_deposited,
          firstDepositCompleted: uRow.first_deposit_completed,
          depositOddsLeft: uRow.deposit_odds_left,
          oddDelta: 1
        });
        await c.query('UPDATE users SET deposit_odds_left=$1 WHERE user_id=$2', [nextOddsLeft, uid]);
        return {
          vd,
          body: {
            state: 'BOMB',
            tileIdx,
            step: revealed.length,
            revealed,
            mineIndices,
            payout: 0,
            newBalance: num(uRow.balance)
          }
        };
      }

      revealed.push(tileIdx);
      const mult = ladder[step - 1];

      if (step >= maxSafe) {
        const payout = Math.min(r2(wager * mult), CONFIG.MAX_PAYOUT);
        const mineIndices = minesMath.revealConsistentMines(mines, revealed, null);
        await c.query(
          `UPDATE universal_bets SET status='WON',multiplier=$1,payout=$2,house_profit=$3,game_data=$4 WHERE bet_id=$5`,
          [mult, payout, r2(wager - payout), JSON.stringify({ ...gd, revealed, step, mineIndices }), betId]
        );
        const nb = await shared.creditWin(c, uid, payout, betId, vd, auditTag, mult);
        return {
          vd,
          body: {
            state: 'CLEAR',
            tileIdx,
            step,
            revealed,
            mineIndices,
            multiplier: mult,
            payout,
            gemsRemaining: 0,
            newBalance: nb
          }
        };
      }

      await c.query(
        `UPDATE universal_bets SET game_data=$1 WHERE bet_id=$2`,
        [JSON.stringify({ ...gd, revealed, step }), betId]
      );
      const potential = Math.min(r2(wager * mult), CONFIG.MAX_PAYOUT);
      return {
        vd,
        body: {
          state: 'GEM',
          tileIdx,
          step,
          revealed,
          multiplier: mult,
          nextMultiplier: ladder[step] || mult,
          potential,
          gemsRemaining: maxSafe - step,
          newBalance: await shared.balanceOf(c, uid)
        }
      };
    });

    o.vd.forEach(vaultAdd);
    if (ctx.cacheInvalidate && (o.body.state === 'BOMB' || o.body.state === 'CLEAR')) {
      ctx.cacheInvalidate(`userhist:${uid}:`);
    }
    if (o.body.state === 'CLEAR' && o.body.payout >= 500) {
      io.emit('live_win', { user: mask(req.tg.username), game: gameName, win: o.body.payout });
    }
    res.json({ success: true, ...o.body });
  }));

  async function settleCashout(c, betId, uid, vd, stale) {
    const r = await c.query(`SELECT * FROM universal_bets WHERE bet_id=$1 AND user_id=$2 AND game_name=$3 FOR UPDATE`, [betId, uid, gameName]);
    if (!r.rows.length) throw new Biz('Round not found', 404);
    const b = r.rows[0];
    if (b.status !== 'IN_FLIGHT') throw new Biz('This round is already finished');

    const gd = parseJson(b.game_data);
    const wager = num(b.bet_amount);
    const mines = minesMath.validMinesCount(gd.mines) || 3;
    const revealed = Array.isArray(gd.revealed) ? gd.revealed : [];
    const step = revealed.length;

    if (step < 1) {
      if (!stale) throw new Biz('Uncover at least 1 gem before cashing out');
      const before = await shared.balanceOf(c, uid);
      await c.query('UPDATE users SET balance=balance+$1,total_wagered=GREATEST(0,total_wagered-$1) WHERE user_id=$2', [wager, uid]);
      await c.query(`UPDATE universal_bets SET status='VOID',multiplier=0,payout=$1,house_profit=0 WHERE bet_id=$2`, [wager, betId]);
      vd.push({ bal: -wager, wagered: -wager, profit: -wager });
      await audit(c, uid, voidTag, wager, before, r2(before + wager), betId);
      return { state: 'VOID', payout: wager, multiplier: 1, newBalance: r2(before + wager) };
    }

    const ladder = minesMath.buildMinesLadder(mines);
    const mult = ladder[step - 1];
    const payout = Math.min(r2(wager * mult), CONFIG.MAX_PAYOUT);
    const mineIndices = minesMath.revealConsistentMines(mines, revealed, null);

    await c.query(
      `UPDATE universal_bets SET status='WON',multiplier=$1,payout=$2,house_profit=$3,game_data=$4 WHERE bet_id=$5`,
      [mult, payout, r2(wager - payout), JSON.stringify({ ...gd, mineIndices }), betId]
    );
    const nb = await shared.creditWin(c, uid, payout, betId, vd, auditTag, mult);
    return {
      state: 'WON',
      step,
      multiplier: mult,
      payout,
      revealed,
      mineIndices,
      newBalance: nb
    };
  }

  router.post('/cashout', ctx.userAuth, ctx.limit('chickenstep', 300, 60e3), ctx.h(async (req, res) => {
    const o = await tx(async c => {
      const vd = [];
      const body = await settleCashout(c, String(req.body?.betId || ''), req.tg.id, vd, false);
      return { vd, body };
    });
    o.vd.forEach(vaultAdd);
    if (ctx.cacheInvalidate) ctx.cacheInvalidate(`userhist:${req.tg.id}:`);
    if (o.body.payout >= 500) {
      io.emit('live_win', { user: mask(req.tg.username), game: gameName, win: o.body.payout });
    }
    res.json({ success: true, ...o.body });
  }));

  async function settleStale() {
    const r = await pool.query(
      `SELECT bet_id,user_id FROM universal_bets WHERE game_name=$1 AND status='IN_FLIGHT' AND flight_start < NOW() - INTERVAL '10 minutes' LIMIT 100`,
      [gameName]
    );
    for (const b of r.rows) {
      try {
        const vd = await tx(async c => { const v = []; await settleCashout(c, b.bet_id, b.user_id, v, true); return v; });
        vd.forEach(vaultAdd);
      } catch (e) { console.error(`${gameName} sweep:`, e.message); }
    }
  }

  return {
    name: gameName,
    slug,
    routePath,
    htmlFile,
    type: 'interactive',
    router,
    settleStale
  };
};
