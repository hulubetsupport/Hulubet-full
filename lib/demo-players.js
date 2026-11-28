'use strict';

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.HuluDemoPlayers = factory();
  }
}(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  const LOWER_ALPHA = 'abcdefghijklmnopqrstuvwxyz';
  const UPPER_ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const TAIL_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const AVATAR_BGS = ['#0284c7', '#16a34a', '#9333ea', '#b45309', '#be123c', '#0f766e', '#1d4ed8', '#7c2d12'];

  function hashSeed(input) {
    const str = String(input || 'hulu');
    let h = 2166136261 >>> 0;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  function createRng(seed) {
    if (seed === undefined || seed === null || seed === '') return Math.random;
    let a = typeof seed === 'number' ? (seed >>> 0) : hashSeed(seed);
    if (a === 0) a = 0x6d2b79f5;
    return function () {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function shuffle(arr, rng) {
    const copy = arr.slice();
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = copy[i];
      copy[i] = copy[j];
      copy[j] = tmp;
    }
    return copy;
  }

  function generateMaskedNames(count = 180, seed) {
    const rng = createRng(seed);
    const total = Math.max(1, Math.min(200, Math.floor(Number(count) || 180)));
    const firstLetters = [];
    while (firstLetters.length < total) {
      const cycle = shuffle(LOWER_ALPHA.split(''), rng);
      for (let i = 0; i < cycle.length && firstLetters.length < total; i++) {
        firstLetters.push(cycle[i]);
      }
    }
    const shuffledStarts = shuffle(firstLetters, rng);
    const used = new Set();
    const names = [];
    for (let i = 0; i < shuffledStarts.length; i++) {
      const baseChar = shuffledStarts[i];
      const useUpper = rng() < 0.52;
      const first = useUpper ? baseChar.toUpperCase() : baseChar;
      let name = '';
      for (let attempt = 0; attempt < 8; attempt++) {
        const last = TAIL_CHARS[Math.floor(rng() * TAIL_CHARS.length)];
        const candidate = `${first}***${last}`;
        if (!used.has(candidate) || attempt === 7) {
          name = candidate;
          used.add(candidate);
          break;
        }
      }
      names.push(name);
    }
    return names;
  }

  const LOW_MID_BETS = [2, 4, 5, 8, 10, 12, 15, 18, 20, 25, 30, 35, 40, 45, 50];
  const MID_BETS = [60, 75, 80, 90, 95, 100, 115, 120, 135, 150, 175, 190, 200, 220, 240, 250];
  const HIGH_BETS = [280, 300, 340, 375, 420, 450, 500, 620, 750, 850, 1000];

  function pickDiverseBetAmount(rng = Math.random) {
    const r = rng();
    if (r < 0.48) return LOW_MID_BETS[Math.floor(rng() * LOW_MID_BETS.length)];
    if (r < 0.86) return MID_BETS[Math.floor(rng() * MID_BETS.length)];
    return HIGH_BETS[Math.floor(rng() * HIGH_BETS.length)];
  }

  function pickDiverseCashoutTarget(rng = Math.random) {
    const r = rng();
    let mult;
    if (r < 0.22) {
      mult = 1.12 + rng() * 0.37; // 1.12x .. 1.49x
    } else if (r < 0.58) {
      mult = 1.50 + rng() * 0.99; // 1.50x .. 2.49x
    } else if (r < 0.80) {
      mult = 2.50 + rng() * 2.49; // 2.50x .. 4.99x
    } else if (r < 0.91) {
      mult = 5.00 + rng() * 9.50; // 5.00x .. 14.50x
    } else {
      mult = 18.00 + rng() * 28.00; // greedy / diamond hands
    }
    return Math.round(mult * 100) / 100;
  }

  function generateCrashDemoRoster(opts = {}) {
    const roundId = opts.roundId || `r_${Date.now()}`;
    const rng = createRng(opts.seed || `crash_${roundId}`);
    const defaultCount = 155 + Math.floor(rng() * 44); // 155..198
    const count = Math.max(1, Math.min(200, Math.floor(Number(opts.count || defaultCount))));
    const names = generateMaskedNames(count, `${roundId}_names_${Math.floor(rng() * 1e6)}`);
    const list = [];
    for (let i = 0; i < count; i++) {
      const wager = pickDiverseBetAmount(rng);
      const targetCashout = pickDiverseCashoutTarget(rng);
      list.push({
        id: `demo_${roundId}_${i}`,
        player: names[i],
        wager,
        targetCashout,
        isDemo: true
      });
    }
    list.sort((a, b) => b.wager - a.wager);
    return list;
  }

  function evaluateCrashDemoBets(roster, state = {}) {
    const phase = String(state.phase || 'WAITING').toUpperCase();
    const curMult = Number(state.currentMultiplier || 1);
    const crashPt = Number(state.crashPoint || curMult || 1);
    const list = Array.isArray(roster) ? roster : [];

    return list.map(item => {
      const wager = Number(item.wager || 0);
      const target = Number(item.targetCashout || 2);
      if (phase === 'WAITING') {
        return {
          player: item.player,
          wager,
          multiplier: 0,
          payout: 0,
          status: 'IN_FLIGHT',
          isDemo: true
        };
      }
      const cutoff = phase === 'CRASHED' ? crashPt : curMult;
      if (target <= cutoff && target >= 1.01) {
        const payout = Math.round(wager * target * 100) / 100;
        return {
          player: item.player,
          wager,
          multiplier: target,
          payout,
          status: 'WON',
          isDemo: true
        };
      }
      return {
        player: item.player,
        wager,
        multiplier: 0,
        payout: 0,
        status: phase === 'CRASHED' ? 'LOST' : 'IN_FLIGHT',
        isDemo: true
      };
    });
  }

  function pickUniqueNumbers(pickCount, maxNum, rng) {
    const chosen = new Set();
    while (chosen.size < pickCount) {
      chosen.add(Math.floor(rng() * maxNum) + 1);
    }
    return Array.from(chosen);
  }

  function generateKenoDemoTickets(opts = {}) {
    const roundId = opts.roundId || `k_${Date.now()}`;
    const rng = createRng(opts.seed || `keno_${roundId}`);
    const defaultCount = 160 + Math.floor(rng() * 40); // 160..199
    const count = Math.max(1, Math.min(200, Math.floor(Number(opts.count || defaultCount))));
    const names = generateMaskedNames(count, `${roundId}_keno_names`);
    const tickets = [];
    for (let i = 0; i < count; i++) {
      const pickCount = 2 + Math.floor(rng() * 4); // 2..5 picks
      tickets.push({
        id: `sim_${roundId}_${i + 1}`,
        user: names[i],
        picks: pickUniqueNumbers(pickCount, 80, rng),
        amount: pickDiverseBetAmount(rng),
        bg: AVATAR_BGS[i % AVATAR_BGS.length],
        status: 'Waiting',
        isDemo: true
      });
    }
    tickets.sort((a, b) => b.amount - a.amount);
    return tickets;
  }

  const ROULETTE_MULTS = [0, 0, 0, 2, 2, 3, 3, 6, 9, 12, 18, 36];

  function generateRouletteDemoBets(opts = {}) {
    const seed = opts.seed || `roulette_${Math.floor(Date.now() / 45000)}`;
    const rng = createRng(seed);
    const defaultCount = 150 + Math.floor(rng() * 45);
    const count = Math.max(1, Math.min(200, Math.floor(Number(opts.count || defaultCount))));
    const names = generateMaskedNames(count, `${seed}_r_names`);
    const rows = [];
    for (let i = 0; i < count; i++) {
      const wager = pickDiverseBetAmount(rng);
      const mult = ROULETTE_MULTS[Math.floor(rng() * ROULETTE_MULTS.length)];
      const payout = Math.round(wager * mult * 100) / 100;
      rows.push({
        user: names[i],
        wager,
        mult,
        payout,
        isWin: mult > 0 && payout > 0,
        isDemo: true
      });
    }
    rows.sort((a, b) => b.payout - a.payout || b.wager - a.wager);
    return rows;
  }

  function generateDemoLeaderboard(opts = {}) {
    const game = opts.game || 'Keno';
    const count = Math.max(1, Math.min(50, Math.floor(Number(opts.count || 10))));
    const seed = opts.seed || `lead_${game}_${Math.floor(Date.now() / 300000)}`;
    const rng = createRng(seed);
    const names = generateMaskedNames(count, `${seed}_lead`);
    const payouts = [29400, 23800, 18200, 14500, 9600, 7400, 5200, 3900, 2650, 1850];
    return Array.from({ length: count }, (_, i) => ({
      user: names[i],
      game,
      win: payouts[i] || Math.round((800 + rng() * 1200) / 10) * 10,
      isDemo: true
    }));
  }

  return {
    LOWER_ALPHA,
    UPPER_ALPHA,
    generateMaskedNames,
    pickDiverseBetAmount,
    pickDiverseCashoutTarget,
    generateCrashDemoRoster,
    evaluateCrashDemoBets,
    generateKenoDemoTickets,
    generateRouletteDemoBets,
    generateDemoLeaderboard
  };
}));
