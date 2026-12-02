'use strict';
const crypto = require('crypto');

const COLS = 3;
const ROWS = 3;
const MIN_BET = 2;
const MAX_BET = 1000;
const MAX_WIN_MULT = 145;
const MAX_GAMBLE_ROUNDS = 4;
const MAX_GAMBLE_BET_MULT = 50;
const BASE_CALIBRATED_RTP = 0.70;

const SYMBOLS = [
  { id: 'cherries',   name: 'Purple 2 Fruit', mult: 2,  weight: 21 },
  { id: 'orange',     name: 'Orange',         mult: 2,  weight: 21 },
  { id: 'plum',       name: 'Prim Fruit',     mult: 2,  weight: 21 },
  { id: 'lemon',      name: 'Lemon',          mult: 2,  weight: 21 },
  { id: 'watermelon', name: 'Watermelon',     mult: 4,  weight: 6 },
  { id: 'grapes',     name: 'Grapes',         mult: 4,  weight: 6 },
  { id: 'bells',      name: 'Rings',          mult: 5,  weight: 2 },
  { id: 'bar',        name: 'Mango',          mult: 10, weight: 1.2 },
  { id: 'wild777',    name: '777',            mult: 15, weight: 0.8 }
];

const SYMBOL_MAP = Object.fromEntries(SYMBOLS.map(s => [s.id, s]));

const PAYLINES = [
  [1, 1, 1], // Line 1: Middle
  [0, 0, 0], // Line 2: Top
  [2, 2, 2], // Line 3: Bottom
  [0, 1, 2], // Line 4: Diag TL -> BR
  [2, 1, 0]  // Line 5: Diag BL -> TR
];

const MULT_WEIGHTS = [
  { mult: 1, weight: 52 },
  { mult: 2, weight: 27 },
  { mult: 3, weight: 12 },
  { mult: 4, weight: 6 },
  { mult: 5, weight: 3 }
];

const BET_STEPS = [2, 5, 10, 25, 50, 100, 500, 1000];

const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const defaultFloat = () => crypto.randomInt(0, 1000000) / 1000000;

function pickSym(rng) {
  let total = 0;
  for (let i = 0; i < SYMBOLS.length; i++) total += SYMBOLS[i].weight;
  let roll = rng() * total;
  for (let i = 0; i < SYMBOLS.length; i++) {
    roll -= SYMBOLS[i].weight;
    if (roll <= 0) return SYMBOLS[i].id;
  }
  return 'cherries';
}

function pickReelMultiplier(rng) {
  let total = 0;
  for (let i = 0; i < MULT_WEIGHTS.length; i++) total += MULT_WEIGHTS[i].weight;
  let roll = rng() * total;
  for (let i = 0; i < MULT_WEIGHTS.length; i++) {
    roll -= MULT_WEIGHTS[i].weight;
    if (roll <= 0) return MULT_WEIGHTS[i].mult;
  }
  return 1;
}

function evaluatePaylines(grid, stake) {
  const winningLines = [];
  let baseMult = 0;
  for (let idx = 0; idx < PAYLINES.length; idx++) {
    const line = PAYLINES[idx];
    const s0 = grid[0][line[0]];
    const s1 = grid[1][line[1]];
    const s2 = grid[2][line[2]];
    if (s0 && s0 === s1 && s1 === s2 && SYMBOL_MAP[s0]) {
      const mult = SYMBOL_MAP[s0].mult;
      baseMult += mult;
      winningLines.push({
        lineIndex: idx,
        symbolId: s0,
        multiplier: mult,
        payout: r2(stake * mult)
      });
    }
  }
  return { winningLines, baseMult };
}

function simulateSingleRound(stake, rng) {
  const grid = [[], [], []];
  for (let c = 0; c < COLS; c++) {
    for (let r = 0; r < ROWS; r++) {
      grid[c][r] = pickSym(rng);
    }
  }

  const { winningLines, baseMult } = evaluatePaylines(grid, stake);
  const reelMultiplier = pickReelMultiplier(rng);
  const totalMult = Math.min(MAX_WIN_MULT, baseMult * reelMultiplier);
  const payout = r2(stake * totalMult);

  return {
    payout,
    multiplier: totalMult,
    visualOutcome: {
      grid,
      reelMultiplier,
      winningLines
    }
  };
}

function resolveMultiHotSpin({ wager, rtp = BASE_CALIBRATED_RTP, maxPayout = 20000, rng = defaultFloat } = {}) {
  const stake = r2(wager);
  if (!Number.isFinite(stake) || stake < MIN_BET || stake > MAX_BET) {
    throw new Error(`Bet must be between ${MIN_BET} and ${MAX_BET} ETB`);
  }

  const target = Math.min(0.99, Math.max(0.20, Number(rtp) || BASE_CALIBRATED_RTP));
  let round = simulateSingleRound(stake, rng);

  if (round.payout > maxPayout) {
    for (let i = 0; i < 6; i++) {
      const alt = simulateSingleRound(stake, rng);
      if (alt.payout <= maxPayout) {
        round = alt;
        break;
      }
    }
  }

  if (target < BASE_CALIBRATED_RTP - 0.01 && round.payout > 0) {
    if (rng() > target / BASE_CALIBRATED_RTP) {
      for (let attempt = 0; attempt < 12; attempt++) {
        const alt = simulateSingleRound(stake, rng);
        if (alt.payout < round.payout) {
          round = alt;
          if (alt.payout === 0) break;
        }
      }
    }
  } else if (target > BASE_CALIBRATED_RTP + 0.01 && round.payout === 0) {
    const boostProb = Math.min(0.25, (target - BASE_CALIBRATED_RTP) * 0.55);
    if (rng() < boostProb) {
      for (let attempt = 0; attempt < 5; attempt++) {
        const alt = simulateSingleRound(stake, rng);
        if (alt.payout > 0 && alt.payout <= maxPayout) {
          round = alt;
          break;
        }
      }
    }
  }

  const rawPayout = r2(round.payout);
  const capped = rawPayout > maxPayout;
  const payout = Math.min(rawPayout, maxPayout);
  const multiplier = stake > 0 ? r2(payout / stake) : 0;
  const isWin = payout > 0;
  const canGamble = isWin && payout * 2 <= stake * MAX_GAMBLE_BET_MULT && payout * 2 <= maxPayout;

  let tier = 'MultiHotMegawin';
  if (round.visualOutcome.winningLines.length > 0) {
    tier += ` ${round.visualOutcome.reelMultiplier}x`;
  }
  if (isWin) tier += ` win=${multiplier}x`;

  return {
    betAmount: stake,
    payout,
    rawPayout,
    capped,
    multiplier,
    isWin,
    tier,
    roll: round.visualOutcome.winningLines.length + round.visualOutcome.reelMultiplier,
    visualOutcome: {
      ...round.visualOutcome,
      canGamble
    }
  };
}

module.exports = {
  COLS,
  ROWS,
  MIN_BET,
  MAX_BET,
  MAX_WIN_MULT,
  MAX_GAMBLE_ROUNDS,
  MAX_GAMBLE_BET_MULT,
  BASE_CALIBRATED_RTP,
  SYMBOLS,
  SYMBOL_MAP,
  PAYLINES,
  BET_STEPS,
  evaluatePaylines,
  resolveMultiHotSpin
};
