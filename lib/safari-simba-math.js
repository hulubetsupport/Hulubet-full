'use strict';
const crypto = require('crypto');

const COLS = 3;
const ROWS = 3;
const MIN_BET = 2;
const MAX_BET = 1000;
const MAX_WIN_MULT = 150;
const MAX_GAMBLE_ROUNDS = 4;
const MAX_GAMBLE_BET_MULT = 50;
const BASE_CALIBRATED_RTP = 0.70;

const EXPANDABLE_IDS = new Set(['zebra', 'elephant', 'tiger']);

const SYMBOLS = [
  { id: 'J',        name: 'J',          mult: 2,  weight: 21.5, expandable: false, img: '/assets/aistudio/1796829448787_6__8f844158.png' },
  { id: 'Q',        name: 'Q',          mult: 2,  weight: 21.5, expandable: false, img: '/assets/aistudio/1796829448787_7__98bd040f.png' },
  { id: 'K',        name: 'K',          mult: 2,  weight: 21.5, expandable: false, img: '/assets/aistudio/1796829448787_9__97ab0f8a.png' },
  { id: 'A',        name: 'A',          mult: 2,  weight: 21.5, expandable: false, img: '/assets/aistudio/1796829448787_8__01bc9fcd.png' },
  { id: 'tiger',    name: 'Tiger',      mult: 4,  weight: 5.2,  expandable: true,  img: '/assets/aistudio/1796829448787_5__93731a74.png' },
  { id: 'lion',     name: 'White Lion', mult: 5,  weight: 3.6,  expandable: false, img: '/assets/aistudio/1796829448787_4__6e04fa8c.png' },
  { id: 'elephant', name: 'Elephant',   mult: 5,  weight: 3.6,  expandable: true,  img: '/assets/aistudio/1796829448787_3__3a8481ee.png' },
  { id: 'zebra',    name: 'Zebra',      mult: 10, weight: 1.6,  expandable: true,  img: '/assets/aistudio/1796829448787_2__85673231.png' },
  { id: 'emerald',  name: 'Emerald S',  mult: 15, weight: 1.0,  expandable: false, img: '/assets/aistudio/1796829448787_1__e5074d63.png' }
];

const SYMBOL_MAP = Object.fromEntries(SYMBOLS.map(s => [s.id, s]));

const PAYLINES = [
  [1, 1, 1], // Line 1: Middle row
  [0, 0, 0], // Line 2: Top row
  [2, 2, 2], // Line 3: Bottom row
  [0, 1, 2], // Line 4: Diag TL -> BR
  [2, 1, 0]  // Line 5: Diag BL -> TR
];

const MULT_WEIGHTS = [
  { mult: 1, weight: 48 },
  { mult: 2, weight: 28 },
  { mult: 3, weight: 13 },
  { mult: 4, weight: 7 },
  { mult: 5, weight: 4 }
];

const EXPAND_STACK_WEIGHTS = [
  { id: 'tiger', weight: 52 },
  { id: 'elephant', weight: 32 },
  { id: 'zebra', weight: 16 }
];

const BET_STEPS = [2, 4, 5, 10, 20, 50, 100, 200, 500, 1000];

const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const defaultFloat = () => crypto.randomInt(0, 1000000) / 1000000;

function pickWeighted(items, rng, fallback) {
  let total = 0;
  for (let i = 0; i < items.length; i++) total += items[i].weight;
  let roll = rng() * total;
  for (let i = 0; i < items.length; i++) {
    roll -= items[i].weight;
    if (roll <= 0) return items[i];
  }
  return fallback || items[0];
}

function pickSym(rng) {
  return pickWeighted(SYMBOLS, rng, SYMBOLS[0]).id;
}

function pickExpandableSym(rng) {
  return pickWeighted(EXPAND_STACK_WEIGHTS, rng, EXPAND_STACK_WEIGHTS[0]).id;
}

function pickReelMultiplier(rng) {
  return pickWeighted(MULT_WEIGHTS, rng, MULT_WEIGHTS[0]).mult;
}

/**
 * Safari Simba Expanding Symbols rule:
 * - Applies only to Zebra, Elephant, and Tiger.
 * - If three identical expandable symbols appear in the first vertical reel (col 0),
 *   those symbols merge and expand into a full-sized symbol on that reel.
 * - Col 1 and/or Col 2 also expand ONLY if the symbol fixed on col 0 fills col 1 / col 2
 *   as 3 identical symbols.
 * - If col 0 does NOT have 3 identical expandable symbols, col 1 & col 2 NEVER expand.
 */
function detectExpandingReels(grid) {
  const expandedReels = [];
  if (!Array.isArray(grid) || grid.length < COLS) return expandedReels;
  const col0 = grid[0] || [];
  const first = col0[0];
  if (!first || !EXPANDABLE_IDS.has(first)) return expandedReels;
  if (col0[1] !== first || col0[2] !== first) return expandedReels;

  expandedReels.push({ col: 0, symbolId: first });
  for (let c = 1; c < COLS; c++) {
    const col = grid[c] || [];
    if (col[0] === first && col[1] === first && col[2] === first) {
      expandedReels.push({ col: c, symbolId: first });
    }
  }
  return expandedReels;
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
    // Give occasional full-column expandable stacks for authentic Safari Simba expansion drama
    if (rng() < (c === 0 ? 0.055 : 0.04)) {
      const stackedId = pickExpandableSym(rng);
      grid[c] = [stackedId, stackedId, stackedId];
    } else {
      for (let r = 0; r < ROWS; r++) {
        grid[c][r] = pickSym(rng);
      }
    }
  }

  const expandedReels = detectExpandingReels(grid);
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
      winningLines,
      expandedReels
    }
  };
}

function resolveSafariSimbaSpin({ wager, rtp = BASE_CALIBRATED_RTP, maxPayout = 20000, rng = defaultFloat } = {}) {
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

  if (target < 0.78 && round.payout > 0) {
    // Dampen surplus EV proportionally so long-run payout respects configured TARGET_RTP
    const passProb = Math.min(1, target / 0.80);
    if (rng() > passProb) {
      for (let attempt = 0; attempt < 12; attempt++) {
        const alt = simulateSingleRound(stake, rng);
        if (alt.payout < round.payout) {
          round = alt;
          if (alt.payout === 0) break;
        }
      }
    }
  } else if (target > 0.80 && round.payout === 0) {
    const boostProb = Math.min(0.25, (target - 0.80) * 0.65);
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

  let tier = 'SafariSimba';
  if (round.visualOutcome.winningLines.length > 0) {
    tier += ` ${round.visualOutcome.reelMultiplier}x`;
  }
  if (round.visualOutcome.expandedReels.length > 0) {
    tier += ` exp=${round.visualOutcome.expandedReels.length}`;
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
  EXPANDABLE_IDS,
  SYMBOLS,
  SYMBOL_MAP,
  PAYLINES,
  BET_STEPS,
  detectExpandingReels,
  evaluatePaylines,
  resolveSafariSimbaSpin
};
