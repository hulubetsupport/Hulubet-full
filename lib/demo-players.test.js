'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  generateMaskedNames,
  generateCrashDemoRoster,
  evaluateCrashDemoBets,
  generateKenoDemoTickets,
  generateRouletteDemoBets,
  generateDemoLeaderboard
} = require('./demo-players');

test('generateMaskedNames covers all 26 alphabet letters without y***o dominance', () => {
  const names = generateMaskedNames(185, 'alpha_check_1');
  assert.equal(names.length, 185);
  assert.equal(new Set(names).size, 185);

  const startingLetters = new Set(names.map(n => n[0].toLowerCase()));
  assert.equal(startingLetters.size, 26, 'Expected all 26 A-Z letters represented');

  const yCount = names.filter(n => n[0].toLowerCase() === 'y').length;
  assert.ok(yCount <= 10, `Expected balanced Y distribution, got ${yCount}`);
  assert.ok(names.every(n => /^[a-zA-Z]\*\*\*[a-z0-9]$/.test(n)));
});

test('Crash demo roster has diverse ETB bets, varied cashouts, and realistic live evaluation', () => {
  const roster = generateCrashDemoRoster({ roundId: 'r_test_1', count: 185 });
  assert.equal(roster.length, 185);
  assert.ok(roster.every(r => r.isDemo === true));

  const distinctWagers = new Set(roster.map(r => r.wager));
  assert.ok(distinctWagers.size >= 12, `Expected >=12 distinct ETB bet amounts, got ${distinctWagers.size}`);

  const distinctMults = new Set(roster.map(r => r.targetCashout));
  assert.ok(distinctMults.size >= 30, `Expected >=30 distinct cashout multipliers, got ${distinctMults.size}`);

  assert.ok(roster.some(r => r.targetCashout < 1.5), 'Expected some early <1.5x cashouts');
  assert.ok(roster.some(r => r.targetCashout >= 1.5 && r.targetCashout < 3.0), 'Expected mid 1.5x-3.0x cashouts');
  assert.ok(roster.some(r => r.targetCashout >= 5.0), 'Expected some high >=5x cashouts');

  const waiting = evaluateCrashDemoBets(roster, { phase: 'WAITING', currentMultiplier: 1 });
  assert.ok(waiting.every(b => b.status === 'IN_FLIGHT' && b.payout === 0));

  const flying2x = evaluateCrashDemoBets(roster, { phase: 'FLYING', currentMultiplier: 2.0 });
  const wonAt2x = flying2x.filter(b => b.status === 'WON');
  const stillFlying = flying2x.filter(b => b.status === 'IN_FLIGHT');
  assert.ok(wonAt2x.length > 0 && stillFlying.length > 0, 'Expected partial cashouts while flying at 2.0x');
  assert.ok(wonAt2x.every(b => b.multiplier <= 2.0 && b.payout > b.wager));

  const crashed = evaluateCrashDemoBets(roster, { phase: 'CRASHED', crashPoint: 2.0 });
  assert.ok(crashed.some(b => b.status === 'LOST' && b.payout === 0));
  assert.equal(crashed.filter(b => b.status === 'IN_FLIGHT').length, 0);
});

test('Keno, Roulette, and Leaderboard demo generators produce diverse A-Z players & ETB stakes', () => {
  const keno = generateKenoDemoTickets({ roundId: 'k_test_1', count: 190 });
  assert.equal(keno.length, 190);
  assert.equal(new Set(keno.map(t => t.user[0].toLowerCase())).size, 26);
  assert.ok(new Set(keno.map(t => t.amount)).size >= 12);
  assert.ok(keno.every(t => t.isDemo && Array.isArray(t.picks) && t.picks.length >= 2));

  const roulette = generateRouletteDemoBets({ count: 165, seed: 'rou_1' });
  assert.equal(roulette.length, 165);
  assert.ok(new Set(roulette.map(r => r.wager)).size >= 10);
  assert.ok(roulette.some(r => r.isWin) && roulette.some(r => !r.isWin));

  const leaders = generateDemoLeaderboard({ game: 'Fast Keno', count: 10, seed: 'lead_1' });
  assert.equal(leaders.length, 10);
  assert.ok(leaders.every(l => l.isDemo && l.win > 0));
});

test('Demo bet feeds show varied irregular ETB stakes without repeating or clustering 1000+ at the top', () => {
  const crash = generateCrashDemoRoster({ roundId: 'nocluster_1', count: 160 });
  const top12Crash = crash.slice(0, 12).map(x => x.wager);
  assert.equal(new Set(top12Crash).size, 12, `Expected top 12 crash wagers to be unique, got ${top12Crash.join(',')}`);
  const isSortedDescCrash = crash.every((x, i) => i === 0 || crash[i - 1].wager >= x.wager);
  assert.equal(isSortedDescCrash, false, 'Crash demo bets should not be sorted descending');
  for (let i = 1; i < crash.length; i++) {
    assert.notEqual(crash[i].wager, crash[i - 1].wager, `Adjacent crash rows repeated ${crash[i].wager}`);
  }

  const keno = generateKenoDemoTickets({ roundId: 'nocluster_k1', count: 160 });
  const top12Keno = keno.slice(0, 12).map(x => x.amount);
  assert.equal(new Set(top12Keno).size, 12, `Expected top 12 keno stakes to be unique, got ${top12Keno.join(',')}`);
  const isSortedDescKeno = keno.every((x, i) => i === 0 || keno[i - 1].amount >= x.amount);
  assert.equal(isSortedDescKeno, false, 'Keno demo bets should not be sorted descending');

  const roulette = generateRouletteDemoBets({ count: 150, seed: 'nocluster_r1' });
  const top12Rou = roulette.slice(0, 12).map(x => x.wager);
  assert.equal(new Set(top12Rou).size, 12, `Expected top 12 roulette wagers to be unique, got ${top12Rou.join(',')}`);
});
