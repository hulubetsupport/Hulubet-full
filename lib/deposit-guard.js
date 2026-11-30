'use strict';

/**
 * Tracks repeated deposit verify attempts where the user failed to supply
 * a valid payment reference / SMS. After 3 invalid/missing-ref attempts,
 * locks deposit verification for 5 minutes without hitting the upstream gateway.
 */
function createMissingRefGuard({ maxAttempts = 3, blockMs = 5 * 60 * 1000, maxKeys = 10000 } = {}) {
  const entries = new Map();

  function prune(now = Date.now()) {
    if (entries.size < maxKeys) return;
    for (const [k, v] of entries) {
      if (v.blockedUntil && now >= v.blockedUntil) entries.delete(k);
      else if (now - v.lastAt > blockMs * 2) entries.delete(k);
    }
    while (entries.size >= maxKeys) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
  }

  function checkBlocked(key, now = Date.now()) {
    const k = String(key || 'anon');
    const st = entries.get(k);
    if (!st) return { blocked: false, remainingMs: 0, attempts: 0 };
    if (st.blockedUntil && now < st.blockedUntil) {
      return {
        blocked: true,
        remainingMs: st.blockedUntil - now,
        attempts: st.attempts
      };
    }
    if (st.blockedUntil && now >= st.blockedUntil) {
      entries.delete(k);
      return { blocked: false, remainingMs: 0, attempts: 0 };
    }
    return { blocked: false, remainingMs: 0, attempts: st.attempts };
  }

  function recordMissingRef(key, now = Date.now()) {
    const k = String(key || 'anon');
    const cur = checkBlocked(k, now);
    if (cur.blocked) {
      return {
        blocked: true,
        attempts: cur.attempts,
        remainingAttempts: 0,
        remainingMs: cur.remainingMs
      };
    }
    prune(now);
    const prev = entries.get(k);
    const withinWindow = prev && (now - prev.firstAt <= blockMs);
    const attempts = withinWindow ? prev.attempts + 1 : 1;
    const firstAt = withinWindow ? prev.firstAt : now;
    const blocked = attempts >= maxAttempts;
    const blockedUntil = blocked ? now + blockMs : 0;
    entries.set(k, { attempts, firstAt, lastAt: now, blockedUntil });
    return {
      blocked,
      attempts,
      remainingAttempts: Math.max(0, maxAttempts - attempts),
      remainingMs: blocked ? blockMs : 0
    };
  }

  function reset(key) {
    entries.delete(String(key || 'anon'));
  }

  return {
    checkBlocked,
    recordMissingRef,
    reset,
    size: () => entries.size
  };
}

module.exports = { createMissingRefGuard };
