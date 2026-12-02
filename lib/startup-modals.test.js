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

test('getPopupForOpenCount triggers community every 2 mini-app opens and separates invite', () => {
  const sequence = Array.from({ length: 12 }, (_, i) => getPopupForOpenCount(i + 1));
  assert.deepEqual(sequence, [
    'community', null,
    'community', 'invite',
    'community', null,
    'community', 'invite',
    'community', null,
    'community', 'invite'
  ]);
});

test('nextMiniAppPopup persists open count and emits community every 2 opens', () => {
  const store = createMemoryStorage();
  const seen = [];
  for (let i = 0; i < 6; i++) {
    seen.push(nextMiniAppPopup(store, 2));
  }
  assert.deepEqual(seen, [
    { openCount: 1, popup: 'community' },
    { openCount: 2, popup: null },
    { openCount: 3, popup: 'community' },
    { openCount: 4, popup: 'invite' },
    { openCount: 5, popup: 'community' },
    { openCount: 6, popup: null }
  ]);
});
