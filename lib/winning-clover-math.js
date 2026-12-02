'use strict';
const crypto = require('crypto');

const COLS = 5;
const ROWS = 3;
const MIN_BET = 2;
const MAX_BET = 1000;
const MAX_WIN_MULT = 1000;
const MAX_GAMBLE_ROUNDS = 4;
const MAX_GAMBLE_BET_MULT = 40;
const BASE_CALIBRATED_RTP = 0.70;

const SYMBOLS = [
  { id: 'plum2',      name: 'Purple 2 Fruit', weight: 22.5, pays: { 3: 1, 4: 3, 5: 10 } },
  { id: 'prim',       name: 'Prim Fruit',     weight: 22.5, pays: { 3: 1, 4: 3, 5: 10 } },
  { id: 'lemon',      name: 'Lemon',          weight: 22.5, pays: { 3: 1, 4: 3, 5: 10 } },
  { id: 'orange',     name: 'Orange',         weight: 22.5, pays: { 3: 1, 4: 3, 5: 10 } },
  { id: 'watermelon', name: 'Watermelon',     weight: 4.0,  pays: { 3: 2, 4: 5, 5: 20 } },
  { id: 'grapes',     name: 'Grapes',         weight: 4.0,  pays: { 3: 2, 4: 5, 5: 20 } },
  { id: 'mango',      name: 'Mango',          weight: 1.0,  pays: { 3: 4, 4: 10, 5: 50 } },
  { id: 'rings',      name: 'Rings',          weight: 0.7,  pays: { 3: 4, 4: 10, 5: 50 } },
  { id: 'wild777',    name: '777',            weight: 0.3,  pays: { 2: 1, 3: 5, 4: 20, 5: 300 } }
];

const SPECIAL_SYMBOLS = {
  wildClover:  { id: 'wildClover',  name: 'Clover Wild' },
  scatterRed:  { id: 'scatterRed',  name: 'Red Star Scatter',  pays: { 3: 10 } },
  scatterBlue: { id: 'scatterBlue', name: 'Blue Star Scatter', pays: { 3: 1.5, 4: 10, 5: 50 } }
};

const SYMBOL_MAP = Object.fromEntries(SYMBOLS.map(s => [s.id, s]));

const PAYLINES = [
  [1, 1, 1, 1, 1], // Line 1: Middle
  [0, 0, 0, 0, 0], // Line 2: Top
  [2, 2, 2, 2, 2], // Line 3: Bottom
  [0, 1, 2, 1, 0], // Line 4: V
  [2, 1, 0, 1, 2]  // Line 5: Inverted V
];

const BET_STEPS = [2, 5, 10, 25, 50, 100, 500, 1000];

const r2 = n => Math.round((Number(n) || 0) * 100) / 100;
const defaultFloat = () => crypto.randomInt(0, 1000000) / 1000000;

function pickRegularSymbol(rng) {
  let total = 0;
  for (let i = 0; i < SYMBOLS.length; i++) total += SYMBOLS[i].weight;
  let roll = rng() * total;
  for (let i = 0; i < SYMBOLS.length; i++) {
    roll -= SYMBOLS[i].weight;
    if (roll <= 0) return SYMBOLS[i].id;
  }
  return 'plum2';
}

function evaluateGrid(grid, stake) {
  const expandedWildCols = [];
  const evalGrid = grid.map(col => col.slice());

  // Wild Clover only expands on reels 2, 3, 4 (columns 1, 2, 3)
  for (let c = 1; c <= 3; c++) {
    if (grid[c].includes('wildClover')) {
      expandedWildCols.push(c);
      evalGrid[c] = ['wildClover', 'wildClover', 'wildClover'];
    }
  }

  const winningLines = [];
  let totalMult = 0;
  for (let idx = 0; idx < PAYLINES.length; idx++) {
    const line = PAYLINES[idx];
    const seq = line.map((r, c) => evalGrid[c][r]);
    if (!seq[0] || seq[0].startsWith('scatter') || seq[0] === 'wildClover') continue;
    const targetId = seq[0];
    let count = 1;
    for (let c = 1; c < COLS; c++) {
      if (seq[c] === targetId || seq[c] === 'wildClover') count++;
      else break;
    }
    const sym = SYMBOL_MAP[targetId];
    const mult = (sym && sym.pays[count]) || 0;
    if (mult > 0) {
      totalMult += mult;
      winningLines.push({
        lineIndex: idx,
        symbolId: targetId,
        count,
        multiplier: mult,
        payout: r2(stake * mult)
      });
    }
  }

  const scatterWins = [];
  const scatterCoords = [];
  let redCount = 0;
  let blueCount = 0;
  const redPos = [];
  const bluePos = [];

  for (let c = 0; c < COLS; c++) {
    for (let r = 0; r < ROWS; r++) {
      if (grid[c][r] === 'scatterRed') {
        redCount++;
        redPos.push({ col: c, row: r });
      } else if (grid[c][r] === 'scatterBlue') {
        blueCount++;
        bluePos.push({ col: c, row: r });
      }
    }
  }

  if (SPECIAL_SYMBOLS.scatterRed.pays[redCount]) {
    const m = SPECIAL_SYMBOLS.scatterRed.pays[redCount];
    totalMult += m;
    scatterWins.push({ symbolId: 'scatterRed', count: redCount, payout: r2(stake * m) });
    scatterCoords.push(...redPos);
  }
  if (SPECIAL_SYMBOLS.scatterBlue.pays[blueCount]) {
    const m = SPECIAL_SYMBOLS.scatterBlue.pays[blueCount];
    totalMult += m;
    scatterWins.push({ symbolId: 'scatterBlue', count: blueCount, payout: r2(stake * m) });
    scatterCoords.push(...bluePos);
  }

  const clampedMult = Math.min(MAX_WIN_MULT, totalMult);
  const payout = r2(stake * clampedMult);

  return {
    payout,
    multiplier: clampedMult,
    expandedWildCols,
    winningLines,
    scatterWins,
    scatterCoords
  };
}

function simulateSingleRound(stake, rng) {
  const grid = [[], [], [], [], []];
  for (let c = 0; c < COLS; c++) {
    let hasWild = false;
    let hasScatter = false;
    for (let r = 0; r < ROWS; r++) {
      // Wild Clover appears only on columns 1, 2, 3 (reels 2, 3, 4)
      if ((c === 1 || c === 2 || c === 3) && !hasWild && rng() < 0.0265) {
        grid[c][r] = 'wildClover';
        hasWild = true;
      } else if (!hasScatter && rng() < 0.022) {
        grid[c][r] = (c === 0 || c === 2 || c === 4) && rng() < 0.30 ? 'scatterRed' : 'scatterBlue';
        hasScatter = true;
      } else {
        grid[c][r] = pickRegularSymbol(rng);
      }
    }
  }

  const evaluated = evaluateGrid(grid, stake);
  return {
    payout: evaluated.payout,
    multiplier: evaluated.multiplier,
    visualOutcome: {
      grid,
      expandedWildCols: evaluated.expandedWildCols,
      winningLines: evaluated.winningLines,
      scatterWins: evaluated.scatterWins,
      scatterCoords: evaluated.scatterCoords
    }
  };
}

function resolveWinningCloverSpin({ wager, rtp = BASE_CALIBRATED_RTP, maxPayout = 20000, rng = defaultFloat } = {}) {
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

  // Natural base RTP of grid sits near ~0.70; apply gentle RTP calibration if admin changes targetRtp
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

  let tier = 'WinningClover5';
  if (round.visualOutcome.expandedWildCols.length > 0 && isWin) tier += ' + ExpandingWild';
  if (round.visualOutcome.scatterWins.length > 0) tier += ' + Scatter';
  if (isWin) tier += ` x${multiplier}`;

  return {
    betAmount: stake,
    payout,
    rawPayout,
    capped,
    multiplier,
    isWin,
    tier,
    roll: round.visualOutcome.winningLines.length + round.visualOutcome.scatterWins.length * 10,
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
  SPECIAL_SYMBOLS,
  SYMBOL_MAP,
  PAYLINES,
  BET_STEPS,
  evaluateGrid,
  resolveWinningCloverSpin
};
