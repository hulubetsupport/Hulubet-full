'use strict';
const crypto = require('crypto');
const { r2, C, survivalCurve } = require('./game-math');

const TOTAL_TILES = 25;
const MIN_MINES = 1;
const MAX_MINES = 20;
const MAX_LADDER_MULT = 2500;

function validMinesCount(raw) {
  const m = Number(raw);
  if (!Number.isInteger(m) || m < MIN_MINES || m > MAX_MINES) {
    return null;
  }
  return m;
}

function validTileIndex(raw) {
  const idx = Number(raw);
  if (!Number.isInteger(idx) || idx < 0 || idx >= TOTAL_TILES) {
    return null;
  }
  return idx;
}

/**
 * Progressive multiplier ladder for a 5x5 (25-tile) Mines board with M bombs.
 * Step 1 always starts >= 1.03x and increases strictly per gem uncovered.
 */
function buildMinesLadder(mines) {
  const m = validMinesCount(mines);
  if (m === null) throw new Error('Invalid mine count');
  const maxGems = TOTAL_TILES - m;
  const ladder = [];
  let prev = 1.0;
  for (let k = 1; k <= maxGems; k++) {
    const denom = C(TOTAL_TILES - m, k);
    const fair = denom > 0 ? C(TOTAL_TILES, k) / denom : MAX_LADDER_MULT;
    const minProgressive = Math.max(1.03, r2(prev + 0.03));
    let mult = r2(Math.max(minProgressive, fair * 0.96));
    if (mult <= prev) mult = r2(prev + 0.02);
    if (mult > MAX_LADDER_MULT) mult = MAX_LADDER_MULT;
    ladder.push(mult);
    prev = mult;
  }
  return ladder;
}

/**
 * Pick `count` unique indices from `candidates` uniformly at random using crypto.randomInt.
 */
function sampleIndices(candidates, count) {
  const pool = candidates.slice();
  for (let i = pool.length - 1; i > 0; i--) {
    const j = crypto.randomInt(0, i + 1);
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, Math.max(0, Math.min(count, pool.length))).sort((a, b) => a - b);
}

/**
 * Generate a board-consistent set of `mines` bomb indices given already revealed safe tiles
 * and an optional clicked tile that detonated a mine.
 */
function revealConsistentMines(mines, revealedTiles = [], hitTile = null) {
  const revealedSet = new Set(revealedTiles);
  const unrevealed = [];
  for (let i = 0; i < TOTAL_TILES; i++) {
    if (!revealedSet.has(i) && i !== hitTile) unrevealed.push(i);
  }
  if (hitTile !== null && hitTile !== undefined) {
    const others = sampleIndices(unrevealed, mines - 1);
    return [hitTile, ...others].sort((a, b) => a - b);
  }
  return sampleIndices(unrevealed, mines);
}

function buildMinesSurvival(mines, rtp) {
  const ladder = buildMinesLadder(mines);
  return {
    ladder,
    survival: survivalCurve(ladder, rtp)
  };
}

module.exports = {
  TOTAL_TILES,
  MIN_MINES,
  MAX_MINES,
  MAX_LADDER_MULT,
  validMinesCount,
  validTileIndex,
  buildMinesLadder,
  buildMinesSurvival,
  revealConsistentMines,
  sampleIndices
};
