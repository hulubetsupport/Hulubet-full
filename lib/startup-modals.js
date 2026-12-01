(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.HuluStartupModals = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  var OPEN_COUNT_KEY = 'hulubet_miniapp_open_count_v2';
  var DEFAULT_INTERVAL = 3;

  function getPopupForOpenCount(openCount, interval) {
    var count = Number(openCount);
    var step = Number(interval) > 0 ? Math.floor(Number(interval)) : DEFAULT_INTERVAL;
    if (!Number.isFinite(count) || count < 1) return null;
    if ((count - 1) % step !== 0) return null;
    var slot = Math.floor((count - 1) / step);
    return slot % 2 === 0 ? 'community' : 'invite';
  }

  function nextMiniAppPopup(storage, interval) {
    var current = 0;
    try {
      current = parseInt(storage && storage.getItem ? storage.getItem(OPEN_COUNT_KEY) : '0', 10) || 0;
    } catch (_) {
      current = 0;
    }
    var nextCount = current + 1;
    try {
      if (storage && storage.setItem) {
        storage.setItem(OPEN_COUNT_KEY, String(nextCount));
      }
    } catch (_) {}
    return {
      openCount: nextCount,
      popup: getPopupForOpenCount(nextCount, interval)
    };
  }

  return {
    OPEN_COUNT_KEY: OPEN_COUNT_KEY,
    DEFAULT_INTERVAL: DEFAULT_INTERVAL,
    getPopupForOpenCount: getPopupForOpenCount,
    nextMiniAppPopup: nextMiniAppPopup
  };
});
