'use strict';
const crypto = require('crypto');

const ROWS = 3;
const COLS = 3;
const MIN_BET = 5;
const MAX_BET = 1000;
const MAX_WIN_MULT = 6126;
const BASE_CALIBRATED_RTP = 0.70;

const SYMBOLS = [
  { id: 'prim',       name: 'Prim Fruit',     mult: 1,  isWild: false, weight: 32 },
  { id: 'plum2',      name: 'Purple 2 Fruit', mult: 4,  isWild: false, weight: 19 },
  { id: 'lemon',      name: 'Lemon',          mult: 4,  isWild: false, weight: 19 },
  { id: 'orange',     name: 'Orange',         mult: 4,  isWild: false, weight: 19 },
  { id: 'watermelon', name: 'Watermelon',     mult: 16, isWild: false, weight: 4.2 },
  { id: 'grapes',     name: 'Grapes',         mult: 16, isWild: false, weight: 4.2 },
  { id: 'mango',      name: 'Mango',          mult: 20, isWild: false, weight: 1.5 },
  { id: 'rings',      name: 'Rings',          mult: 30, isWild: false, weight: 0.8 },
  { id: 'wild777',    name: '777 WILD',       mult: 50, isWild: true,  weight: 0.3 }
];

const SYMBOL_MAP = Object.fromEntries(SYMBOLS.map(s => [s.id, s]));

const PAYLINES = [
  [1, 1, 1], // Line 1: Middle
  [0, 0, 0], // Line 2: Top
  [2, 2, 2], // Line 3: Bottom
  [0, 1, 2], // Line 4: Diag TL -> BR
  [2, 1, 0]  // Line 5: Diag BL -> TR
];

const BET_STEPS = [5, 10, 25, 50, 100, 500, 1000];

const REGULAR_COIN_MULTS = [1, 1, 1, 1, 1, 1, 2, 2, 2, 5, 10];
const JACKPOTS = { mini: 25, minor: 50, major: 150, grand: 1000 };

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
  return 'prim';
}

function randOuterCoin(rng) {
  const r = rng();
  if (r < 0.00004) return { kind: 'coin', coinType: 'grand', mult: JACKPOTS.grand };
  if (r < 0.0004)  return { kind: 'coin', coinType: 'major', mult: JACKPOTS.major };
  if (r < 0.0022)  return { kind: 'coin', coinType: 'minor', mult: JACKPOTS.minor };
  if (r < 0.009)   return { kind: 'coin', coinType: 'mini',  mult: JACKPOTS.mini };
  const idx = Math.min(REGULAR_COIN_MULTS.length - 1, Math.floor(rng() * REGULAR_COIN_MULTS.length));
  return { kind: 'coin', coinType: 'regular', mult: REGULAR_COIN_MULTS[idx] };
}

function evaluatePaylines(grid, stake) {
  const winningLines = [];
  let baseMult = 0;
  for (let idx = 0; idx < PAYLINES.length; idx++) {
    const line = PAYLINES[idx];
    const cells = [grid[0][line[0]], grid[1][line[1]], grid[2][line[2]]];
    if (cells.some(c => !c || c.kind !== 'sym')) continue;
    const nonWilds = cells.filter(c => c.id !== 'wild777');
    let winSymId = null;
    if (nonWilds.length === 0) {
      winSymId = 'wild777';
    } else if (nonWilds.every(c => c.id === nonWilds[0].id)) {
      winSymId = nonWilds[0].id;
    }
    if (winSymId && SYMBOL_MAP[winSymId]) {
      const mult = SYMBOL_MAP[winSymId].mult;
      baseMult += mult;
      winningLines.push({
        lineIndex: idx,
        symbolId: winSymId,
        multiplier: mult,
        payout: r2(stake * mult)
      });
    }
  }
  return { winningLines, baseMult };
}

function simulateBonusFromGrid(grid, hillOfGold, rng) {
  const collectRows = [];
  for (let r = 0; r < ROWS; r++) {
    if (grid[1][r] && grid[1][r].kind === 'coin') collectRows.push(r);
  }
  if (collectRows.length === 0) {
    const r = 1;
    const prevSym = (grid[1][r] && grid[1][r].id) || 'orange';
    grid[1][r] = { kind: 'coin', coinType: 'collect', mult: 0 };
    if (!hillOfGold.triggered) {
      hillOfGold.triggered = true;
    }
    hillOfGold.addedCoins.push({ col: 1, row: r, coinType: 'collect', mult: 0, prevSym });
    collectRows.push(r);
  }

  let outerInitSum = 0;
  for (const c of [0, 2]) {
    for (let r = 0; r < ROWS; r++) {
      if (grid[c][r] && grid[c][r].kind === 'coin') {
        outerInitSum += Number(grid[c][r].mult || 0);
      }
    }
  }

  const collectTotals = {};
  collectRows.forEach(r => {
    collectTotals[r] = Math.min(MAX_WIN_MULT, outerInitSum);
  });
  const initialCollects = collectRows.map(r => ({ row: r, totalMult: collectTotals[r] }));

  const steps = [];
  let respins = 3;
  let guard = 0;
  while (respins > 0 && guard < 18) {
    guard++;
    const respinsBefore = respins;
    const landedCoins = [];

    for (const c of [0, 2]) {
      for (let r = 0; r < ROWS; r++) {
        if (rng() < 0.056) {
          const coin = randOuterCoin(rng);
          landedCoins.push({ col: c, row: r, coinType: coin.coinType, mult: coin.mult });
        }
      }
    }

    for (let r = 0; r < ROWS; r++) {
      if (collectTotals[r] === undefined && rng() < 0.015) {
        landedCoins.push({ col: 1, row: r, coinType: 'collect', mult: 0 });
        collectTotals[r] = 0;
      }
    }

    let stepSum = 0;
    for (let i = 0; i < landedCoins.length; i++) {
      if (landedCoins[i].col !== 1) stepSum += Number(landedCoins[i].mult || 0);
    }

    if (stepSum > 0) {
      for (const r of Object.keys(collectTotals)) {
        collectTotals[r] = Math.min(MAX_WIN_MULT, collectTotals[r] + stepSum);
      }
    }

    respins = landedCoins.length > 0 ? 3 : respins - 1;
    const collectState = Object.keys(collectTotals)
      .map(Number)
      .sort((a, b) => a - b)
      .map(r => ({ row: r, totalMult: collectTotals[r] }));

    steps.push({ respinsBefore, respinsAfter: respins, landedCoins, collectState });

    const sumAll = Object.values(collectTotals).reduce((a, b) => a + b, 0);
    if (sumAll >= MAX_WIN_MULT) break;
  }

  const bonusMultiplier = Math.min(
    MAX_WIN_MULT,
    Object.values(collectTotals).reduce((a, b) => a + b, 0)
  );

  return {
    triggered: true,
    initialCollects,
    steps,
    bonusMultiplier
  };
}

function simulateSingleRound(stake, rng) {
  const grid = [[], [], []];
  for (let c = 0; c < COLS; c++) {
    for (let r = 0; r < ROWS; r++) {
      const coinChance = c === 1 ? 0.025 : 0.048;
      if (rng() < coinChance) {
        grid[c][r] = c === 1
          ? { kind: 'coin', coinType: 'collect', mult: 0 }
          : randOuterCoin(rng);
      } else {
        grid[c][r] = { kind: 'sym', id: pickSym(rng) };
      }
    }
  }

  const coinPositions = [];
  for (let c = 0; c < COLS; c++) {
    for (let r = 0; r < ROWS; r++) {
      if (grid[c][r].kind === 'coin') coinPositions.push({ col: c, row: r });
    }
  }

  const { winningLines, baseMult } = evaluatePaylines(grid, stake);

  const hillOfGold = { triggered: false, addedCoins: [] };
  if (coinPositions.length < 3 && winningLines.length === 0 && rng() < 0.008) {
    hillOfGold.triggered = true;
    const hasReel2Collect = grid[1].some(cell => cell.kind === 'coin');
    if (!hasReel2Collect) {
      const r2Idx = Math.min(2, Math.floor(rng() * ROWS));
      const prevSym = (grid[1][r2Idx] && grid[1][r2Idx].id) || 'lemon';
      hillOfGold.addedCoins.push({ col: 1, row: r2Idx, coinType: 'collect', mult: 0, prevSym });
      grid[1][r2Idx] = { kind: 'coin', coinType: 'collect', mult: 0 };
      coinPositions.push({ col: 1, row: r2Idx });
    }
    let guard = 0;
    while (coinPositions.length < 3 && guard++ < 20) {
      const c = rng() < 0.5 ? 0 : 2;
      const r = Math.min(2, Math.floor(rng() * ROWS));
      if (grid[c][r].kind === 'coin') continue;
      const coin = randOuterCoin(rng);
      const prevSym = (grid[c][r] && grid[c][r].id) || 'prim';
      grid[c][r] = coin;
      hillOfGold.addedCoins.push({ col: c, row: r, coinType: coin.coinType, mult: coin.mult, prevSym });
      coinPositions.push({ col: c, row: r });
    }
  }

  let bonus = { triggered: false, initialCollects: [], steps: [], bonusMultiplier: 0 };
  if (coinPositions.length >= 3) {
    bonus = simulateBonusFromGrid(grid, hillOfGold, rng);
  }

  const totalMultiplier = Math.min(MAX_WIN_MULT, baseMult + (bonus.bonusMultiplier || 0));
  const payout = r2(stake * totalMultiplier);

  return {
    payout,
    multiplier: totalMultiplier,
    visualOutcome: {
      grid,
      winningLines,
      hillOfGold,
      bonus
    }
  };
}

function resolveHitCoinsSpin({ wager, rtp = BASE_CALIBRATED_RTP, maxPayout = 20000, rng = defaultFloat } = {}) {
  const stake = r2(wager);
  if (!Number.isFinite(stake) || stake < MIN_BET || stake > MAX_BET) {
    throw new Error(`Bet must be between ${MIN_BET} and ${MAX_BET} ETB`);
  }

  const target = Math.min(0.99, Math.max(0.20, Number(rtp) || BASE_CALIBRATED_RTP));
  let round = simulateSingleRound(stake, rng);

  // Respect maxPayout naturally where possible by re-rolling over-cap hits first
  if (round.payout > maxPayout) {
    for (let i = 0; i < 6; i++) {
      const alt = simulateSingleRound(stake, rng);
      if (alt.payout <= maxPayout) {
        round = alt;
        break;
      }
    }
  }

  // Smoothly scale toward admin-configured RTP target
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

  let tier = 'HitCoins2';
  if (round.visualOutcome.bonus.triggered) tier += ' + Hold&Spin';
  else if (round.visualOutcome.winningLines.length > 0) tier += ' + Line';
  if (isWin) tier += ` x${multiplier}`;

  return {
    betAmount: stake,
    payout,
    rawPayout,
    capped,
    multiplier,
    isWin,
    tier,
    roll: round.visualOutcome.winningLines.length + (round.visualOutcome.bonus.triggered ? 10 : 0),
    visualOutcome: round.visualOutcome
  };
}

module.exports = {
  ROWS,
  COLS,
  MIN_BET,
  MAX_BET,
  MAX_WIN_MULT,
  BASE_CALIBRATED_RTP,
  SYMBOLS,
  SYMBOL_MAP,
  PAYLINES,
  BET_STEPS,
  JACKPOTS,
  evaluatePaylines,
  resolveHitCoinsSpin
};
