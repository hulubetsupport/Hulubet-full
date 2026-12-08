'use strict';

const fs = require('fs');

function clampPoolMax(raw, fallback = 20) {
  const n = parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(2, Math.min(80, n));
}

function normalizeDatabaseUrl(rawUrl) {
  const src = String(rawUrl || '').trim();
  if (!src) return '';
  try {
    const parsed = new URL(src);
    parsed.searchParams.delete('channel_binding');
    return parsed.toString();
  } catch (_) {
    return src
      .replace(/([?&])channel_binding=require(&|$)/i, (_, sep, tail) => (tail ? sep : ''))
      .replace(/[?&]$/, '');
  }
}

function isClusterInternalHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase();
  if (!h) return false;
  return h.endsWith('.svc.cluster.local') || h.endsWith('.cluster.local') || h === 'localhost' || h === '127.0.0.1';
}

function extractHostname(rawUrl) {
  try {
    return new URL(String(rawUrl || '').trim()).hostname || '';
  } catch (_) {
    const m = String(rawUrl || '').match(/@([^:/?#]+)(?::\d+)?\//);
    return m ? m[1] : '';
  }
}

function extractSslModeFromUrl(rawUrl) {
  try {
    const m = new URL(String(rawUrl || '').trim()).searchParams.get('sslmode');
    return String(m || '').trim().toLowerCase();
  } catch (_) {
    const m = String(rawUrl || '').match(/[?&]sslmode=([^&]+)/i);
    return m ? decodeURIComponent(m[1]).trim().toLowerCase() : '';
  }
}

function readCaCert(env = process.env) {
  const raw = String(env.DB_CA_CERT || '').trim();
  if (!raw) return undefined;
  if (raw.includes('BEGIN CERTIFICATE')) return raw.replace(/\\n/g, '\n');
  try {
    if (fs.existsSync(raw)) return fs.readFileSync(raw, 'utf8');
  } catch (_) {}
  return undefined;
}

function resolvePgSslConfig(rawUrl, env = process.env) {
  const urlMode = extractSslModeFromUrl(rawUrl);
  const pgMode = String(env.PGSSLMODE || '').trim().toLowerCase();
  const dbSslRaw = String(env.DB_SSL ?? '').trim().toLowerCase();
  const ca = readCaCert(env);

  if (['0', 'false', 'off', 'no', 'disable', 'disabled'].includes(dbSslRaw)) {
    return false;
  }
  if (urlMode === 'disable' || pgMode === 'disable') {
    return false;
  }
  if (ca && (urlMode === 'verify-ca' || urlMode === 'verify-full' || pgMode === 'verify-ca' || pgMode === 'verify-full' || ['1', 'true', 'verify'].includes(dbSslRaw))) {
    return { ca, rejectUnauthorized: true };
  }
  if (ca) {
    return { ca, rejectUnauthorized: true };
  }
  if (['1', 'true', 'on', 'yes', 'require'].includes(dbSslRaw) || ['require', 'verify-ca', 'verify-full', 'prefer', 'allow'].includes(urlMode || pgMode)) {
    return { rejectUnauthorized: false };
  }
  // Internal AletCloud / Kubernetes Postgres endpoints often omit TLS certificates;
  // we still try SSL only when not cluster-local or fall back cleanly on SSL-unsupported errors.
  const host = extractHostname(rawUrl);
  if (isClusterInternalHost(host) && !urlMode && !pgMode && !dbSslRaw) {
    return false;
  }
  return { rejectUnauthorized: false };
}

function buildPgPoolOptions(rawUrl, env = process.env) {
  const connectionString = normalizeDatabaseUrl(rawUrl);
  const ssl = resolvePgSslConfig(connectionString, env);
  return {
    connectionString,
    ssl,
    max: clampPoolMax(env.DB_POOL_MAX, 20),
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 8000,
    statement_timeout: 15000
  };
}

function isDbQuotaExceededError(err) {
  const msg = String(err?.message || err || '');
  return /exceeded the quota/i.test(msg)
    || /compute time quota/i.test(msg)
    || /quota exceeded/i.test(msg)
    || /endpoint is disabled/i.test(msg);
}

function isDbHostUnreachableError(err) {
  const code = String(err?.code || '').trim().toUpperCase();
  const msg = String(err?.message || err || '');
  return ['EAI_AGAIN', 'ENOTFOUND', 'ECONNREFUSED', 'ETIMEDOUT', 'EHOSTUNREACH'].includes(code)
    || /\b(EAI_AGAIN|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EHOSTUNREACH)\b/i.test(msg);
}

function isAiStudioRuntime(env = process.env) {
  return Boolean(String(env.APPLET_ID || '').trim() || String(env.CONTROL_PLANE_PORT || '').trim());
}

function shouldFallbackToMockDb(err, rawUrl, env = process.env) {
  if (!isAiStudioRuntime(env)) return false;
  if (String(env.ALLOW_MOCK_FALLBACK || '').trim() === '0') return false;
  if (isDbQuotaExceededError(err)) return true;
  const host = extractHostname(rawUrl);
  return isClusterInternalHost(host) && isDbHostUnreachableError(err);
}

function isSslUnsupportedError(err) {
  const msg = String(err?.message || err || '');
  return /does not support ssl/i.test(msg) || /ssl is not enabled/i.test(msg) || /server closed the connection unexpectedly/i.test(msg);
}

function isSslRequiredError(err) {
  const msg = String(err?.message || err || '');
  return (/no pg_hba\.conf entry/i.test(msg) && /ssl off/i.test(msg)) || /ssl is required/i.test(msg) || /requires? ssl/i.test(msg);
}

function isStrictSslRequested(rawUrl, env = process.env) {
  const urlMode = extractSslModeFromUrl(rawUrl);
  const pgMode = String(env.PGSSLMODE || '').trim().toLowerCase();
  const dbSslRaw = String(env.DB_SSL ?? '').trim().toLowerCase();
  return ['verify-ca', 'verify-full'].includes(urlMode) || ['verify-ca', 'verify-full'].includes(pgMode) || Boolean(String(env.DB_CA_CERT || '').trim()) || dbSslRaw === 'strict';
}

function isSslExplicitlyDisabled(rawUrl, env = process.env) {
  const urlMode = extractSslModeFromUrl(rawUrl);
  const pgMode = String(env.PGSSLMODE || '').trim().toLowerCase();
  const dbSslRaw = String(env.DB_SSL ?? '').trim().toLowerCase();
  return urlMode === 'disable' || pgMode === 'disable' || ['0', 'false', 'off', 'no', 'disable', 'disabled'].includes(dbSslRaw);
}

function createResilientPgPool(PoolClass, rawUrl, env = process.env) {
  let currentOpts = buildPgPoolOptions(rawUrl, env);
  let inner = new PoolClass(currentOpts);
  let mockFallback = false;
  const errorListeners = [];
  const attachErrorForwarder = target => {
    if (!target || typeof target.on !== 'function') return;
    target.on('error', err => {
      for (const fn of errorListeners) {
        try { fn(err); } catch (_) {}
      }
    });
  };
  attachErrorForwarder(inner);

  return {
    get options() {
      return { ...currentOpts };
    },
    get isMockFallback() {
      return mockFallback;
    },
    on(event, fn) {
      if (event === 'error' && typeof fn === 'function') errorListeners.push(fn);
    },
    query(...args) {
      return inner.query(...args);
    },
    connect(...args) {
      return inner.connect(...args);
    },
    end() {
      return typeof inner.end === 'function' ? inner.end() : Promise.resolve();
    },
    async replacePool(nextPool, { mock = true } = {}) {
      const prev = inner;
      inner = nextPool;
      mockFallback = Boolean(mock);
      attachErrorForwarder(inner);
      if (prev && prev !== nextPool && typeof prev.end === 'function') {
        try { await prev.end(); } catch (_) {}
      }
      return { mockFallback };
    },
    async ensureReady() {
      try {
        await inner.query('SELECT 1');
        return { ssl: Boolean(currentOpts.ssl), fallback: false };
      } catch (err) {
        if (currentOpts.ssl && isSslUnsupportedError(err) && !isStrictSslRequested(rawUrl, env)) {
          console.warn('[DB] Postgres host does not support SSL — switching pool to non-SSL internal mode');
          const prev = inner;
          currentOpts = { ...currentOpts, ssl: false };
          inner = new PoolClass(currentOpts);
          attachErrorForwarder(inner);
          try { await prev.end(); } catch (_) {}
          await inner.query('SELECT 1');
          return { ssl: false, fallback: true };
        }
        if (!currentOpts.ssl && isSslRequiredError(err) && !isSslExplicitlyDisabled(rawUrl, env)) {
          console.warn('[DB] Postgres host requires SSL — switching pool to TLS mode');
          const prev = inner;
          currentOpts = { ...currentOpts, ssl: { rejectUnauthorized: false } };
          inner = new PoolClass(currentOpts);
          attachErrorForwarder(inner);
          try { await prev.end(); } catch (_) {}
          await inner.query('SELECT 1');
          return { ssl: true, fallback: true };
        }
        throw err;
      }
    }
  };
}

module.exports = {
  clampPoolMax,
  normalizeDatabaseUrl,
  isClusterInternalHost,
  extractHostname,
  extractSslModeFromUrl,
  resolvePgSslConfig,
  buildPgPoolOptions,
  isDbQuotaExceededError,
  isDbHostUnreachableError,
  isAiStudioRuntime,
  shouldFallbackToMockDb,
  isSslUnsupportedError,
  isSslRequiredError,
  isStrictSslRequested,
  isSslExplicitlyDisabled,
  createResilientPgPool
};
