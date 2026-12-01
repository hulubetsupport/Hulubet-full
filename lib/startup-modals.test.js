const test = require('node:test');
const assert = require('node:assert/strict');
const { getPopupForOpenCount, nextMiniAppPopup } = require('./startup-modals');

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); }
  };
}

test('getPopupForOpenCount alternates community then invite every 3 mini-app opens', () => {
  const sequence = Array.from({ length: 12 }, (_, i) => getPopupForOpenCount(i + 1));
  assert.deepEqual(sequence, [
    'community', null, null,
    'invite', null, null,
    'community', null, null,
    'invite', null, null
  ]);
});

test('nextMiniAppPopup persists open count and emits one separate modal every 3 opens', () => {
  const store = createMemoryStorage();
  const seen = [];
  for (let i = 0; i < 7; i++) {
    seen.push(nextMiniAppPopup(store));
  }
  assert.deepEqual(seen, [
    { openCount: 1, popup: 'community' },
    { openCount: 2, popup: null },
    { openCount: 3, popup: null },
    { openCount: 4, popup: 'invite' },
    { openCount: 5, popup: null },
    { openCount: 6, popup: null },
    { openCount: 7, popup: 'community' }
  ]);
});
