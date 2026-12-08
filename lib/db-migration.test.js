'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  clampPoolMax,
  normalizeDatabaseUrl,
  isClusterInternalHost,
  resolvePgSslConfig,
  buildPgPoolOptions,
  isDbQuotaExceededError,
  isDbHostUnreachableError,
  isAiStudioRuntime,
  shouldFallbackToMockDb,
  createResilientPgPool
} = require('./db-config');
const {
  quoteIdent,
  buildTableCopyOrder,
  buildUpsertStatement,
  buildDeltaFilterClause,
  extractMaskedDbInfo,
  copyTableInBatches,
  verifyMigration
} = require('./db-migrate');
const { parseCliArgs } = require('../migrate-db');

test('db-config: normalizes Neon & AletCloud URLs, SSL modes, and pool sizing', () => {
  assert.equal(
    normalizeDatabaseUrl('postgresql://user:pass@ep-cool.neon.tech/hulubet?sslmode=require&channel_binding=require'),
    'postgresql://user:pass@ep-cool.neon.tech/hulubet?sslmode=require'
  );

  assert.equal(isClusterInternalHost('hulu-bet-rw.db-1453.svc.cluster.local'), true);
  assert.equal(isClusterInternalHost('ep-cool.us-east-2.aws.neon.tech'), false);

  // Cluster-internal AletCloud host defaults to non-SSL when sslmode is unspecified
  assert.equal(
    resolvePgSslConfig('postgresql://admin_hulu_bet:secret@hulu-bet-rw.db-1453.svc.cluster.local:5432/hulu_bet', {}),
    false
  );
  // Explicit sslmode=require or Neon host enables TLS (rejectUnauthorized: false without CA)
  assert.deepEqual(
    resolvePgSslConfig('postgresql://u:p@ep-cool.neon.tech/db?sslmode=require', {}),
    { rejectUnauthorized: false }
  );
  assert.deepEqual(
    resolvePgSslConfig('postgresql://admin_hulu_bet:secret@hulu-bet-rw.db-1453.svc.cluster.local:5432/hulu_bet?sslmode=require', {}),
    { rejectUnauthorized: false }
  );
  // Explicit disable overrides
  assert.equal(
    resolvePgSslConfig('postgresql://u:p@db.aletcloud.com:5432/hulu_bet?sslmode=disable', {}),
    false
  );
  assert.equal(
    resolvePgSslConfig('postgresql://u:p@db.aletcloud.com:5432/hulu_bet', { DB_SSL: 'false' }),
    false
  );
  // CA cert enables strict verification
  assert.deepEqual(
    resolvePgSslConfig('postgresql://u:p@db.aletcloud.com:5432/hulu_bet', {
      DB_CA_CERT: '-----BEGIN CERTIFICATE-----\\nABC\\n-----END CERTIFICATE-----'
    }),
    { ca: '-----BEGIN CERTIFICATE-----\nABC\n-----END CERTIFICATE-----', rejectUnauthorized: true }
  );

  assert.equal(clampPoolMax(undefined, 20), 20);
  assert.equal(clampPoolMax('35', 20), 35);
  assert.equal(clampPoolMax('500', 20), 80);
  const opts = buildPgPoolOptions('postgresql://admin_hulu_bet:pw@hulu-bet-rw.db-1453.svc.cluster.local:5432/hulu_bet', { DB_POOL_MAX: '30' });
  assert.equal(opts.max, 30);
  assert.equal(opts.ssl, false);
});

test('db-config: createResilientPgPool falls back cleanly if internal host rejects SSL, but refuses downgrade under strict verify-full', async () => {
  const constructedOpts = [];
  class FakePool {
    constructor(opts) {
      this.opts = opts;
      constructedOpts.push(opts);
      this.ended = false;
    }
    on() {}
    async query(sql) {
      if (sql === 'SELECT 1' && this.opts.ssl) {
        throw new Error('The server does not support SSL connections');
      }
      return { rows: [{ '?column?': 1 }] };
    }
    async connect() { return { query: async () => ({ rows: [] }), release() {} }; }
    async end() { this.ended = true; }
  }

  const resilient = createResilientPgPool(
    FakePool,
    'postgresql://admin_hulu_bet:pw@hulu-bet-rw.db-1453.svc.cluster.local:5432/hulu_bet?sslmode=require',
    {}
  );
  const ready = await resilient.ensureReady();
  assert.deepEqual(ready, { ssl: false, fallback: true });
  assert.equal(constructedOpts.length, 2);
  assert.deepEqual(constructedOpts[0].ssl, { rejectUnauthorized: false });
  assert.equal(constructedOpts[1].ssl, false);

  const strictPool = createResilientPgPool(
    FakePool,
    'postgresql://admin_hulu_bet:pw@db.example.com:5432/hulu_bet?sslmode=verify-full',
    {}
  );
  await assert.rejects(() => strictPool.ensureReady(), /does not support SSL/);

  class SslRequiredPool {
    constructor(opts) {
      this.opts = opts;
    }
    on() {}
    async query(sql) {
      if (sql === 'SELECT 1' && !this.opts.ssl) {
        throw new Error('no pg_hba.conf entry for host "10.0.0.5", user "admin_hulu_bet", database "hulu_bet", SSL off');
      }
      return { rows: [{ '?column?': 1 }] };
    }
    async connect() { return { query: async () => ({ rows: [] }), release() {} }; }
    async end() {}
  }
  const tlsUpgraded = createResilientPgPool(
    SslRequiredPool,
    'postgresql://admin_hulu_bet:pw@hulu-bet-rw.db-1453.svc.cluster.local:5432/hulu_bet',
    {}
  );
  const upRes = await tlsUpgraded.ensureReady();
  assert.deepEqual(upRes, { ssl: true, fallback: true });
});

test('db-migrate: orders tables parent-first, validates SQL identifiers, and generates idempotent upsert SQL', () => {
  assert.equal(quoteIdent('users'), '"users"');
  assert.throws(() => quoteIdent('users; DROP TABLE users;--'), /Unsafe SQL identifier/);

  const ordered = buildTableCopyOrder([
    'universal_bets',
    'custom_extra',
    'transactions',
    'users',
    'system_settings',
    'cbe_transactions',
    'sms_agents'
  ]);
  assert.ok(ordered.indexOf('system_settings') < ordered.indexOf('users'));
  assert.ok(ordered.indexOf('sms_agents') < ordered.indexOf('cbe_transactions'));
  assert.ok(ordered.indexOf('users') < ordered.indexOf('transactions'));
  assert.ok(ordered.indexOf('transactions') < ordered.indexOf('universal_bets'));
  assert.equal(ordered[ordered.length - 1], 'custom_extra');

  const sql = buildUpsertStatement('users', ['user_id', 'balance', 'bonus_balance'], ['user_id'], 2);
  assert.equal(
    sql,
    'INSERT INTO "users" ("user_id", "balance", "bonus_balance") VALUES ($1, $2, $3), ($4, $5, $6) ON CONFLICT ("user_id") DO UPDATE SET "balance" = EXCLUDED."balance", "bonus_balance" = EXCLUDED."bonus_balance"'
  );

  const doNothingSql = buildUpsertStatement('admin_actions', ['id', 'action'], [], 1);
  assert.equal(doNothingSql, 'INSERT INTO "admin_actions" ("id", "action") VALUES ($1, $2) ON CONFLICT DO NOTHING');
});

test('db-migrate: copyTableInBatches copies rows in batches, syncs serial sequences, and verifies counts + financial sums', async () => {
  const sourceRows = [
    { id: 1, user_id: 'u1', amount: 150 },
    { id: 2, user_id: 'u2', amount: 250 },
    { id: 3, user_id: 'u3', amount: 100 }
  ];
  const executedTargetQueries = [];
  const targetStorage = new Map();

  const fakeSource = {
    async query(sql, params = []) {
      if (sql.includes('COUNT(*)::bigint')) return { rows: [{ n: sourceRows.length }] };
      if (sql.includes('FROM "transactions"')) {
        const limit = params[params.length - 2];
        const offset = params[params.length - 1];
        return { rows: sourceRows.slice(offset, offset + limit) };
      }
      if (sql.includes('SUM(balance)')) return { rows: [{ v: '500.00' }] };
      return { rows: [{ v: '500.00' }] };
    }
  };
  const fakeTarget = {
    async query(sql, params = []) {
      executedTargetQueries.push({ sql, params });
      if (sql.includes('information_schema.columns')) {
        return {
          rows: [
            { column_name: 'id', data_type: 'integer', is_nullable: 'NO', column_default: "nextval('transactions_id_seq'::regclass)" },
            { column_name: 'user_id', data_type: 'character varying', is_nullable: 'NO', column_default: null },
            { column_name: 'amount', data_type: 'numeric', is_nullable: 'NO', column_default: null }
          ]
        };
      }
      if (sql.includes('constraint_type = \'PRIMARY KEY\'')) {
        return { rows: [{ column_name: 'id' }] };
      }
      if (sql.startsWith('INSERT INTO "transactions"')) {
        for (let i = 0; i < params.length; i += 3) {
          targetStorage.set(params[i], { id: params[i], user_id: params[i + 1], amount: params[i + 2] });
        }
        return { rowCount: params.length / 3 };
      }
      if (sql.includes('COUNT(*)::bigint')) return { rows: [{ n: targetStorage.size }] };
      if (sql.includes('SUM(balance)')) return { rows: [{ v: '500.00' }] };
      return { rows: [{ v: '500.00' }] };
    }
  };

  const meta = {
    tableName: 'transactions',
    columns: ['id', 'user_id', 'amount'],
    columnDefs: [
      { column_name: 'id', data_type: 'integer', column_default: "nextval('transactions_id_seq'::regclass)" },
      { column_name: 'user_id', data_type: 'character varying', column_default: null },
      { column_name: 'amount', data_type: 'numeric', column_default: null }
    ],
    pkColumns: ['id'],
    serialColumns: ['id']
  };

  const res = await copyTableInBatches(fakeSource, fakeTarget, meta, { batchSize: 2 });
  assert.equal(res.copied, 3);
  assert.equal(targetStorage.size, 3);
  assert.ok(executedTargetQueries.some(q => q.sql.includes('setval(pg_get_serial_sequence')));

  const checkOk = await verifyMigration(fakeSource, fakeTarget, ['transactions']);
  assert.equal(checkOk.ok, true);
  assert.equal(checkOk.tables[0].match, true);

  // Simulate missing target row -> verification catches mismatch
  targetStorage.delete(3);
  const checkDiff = await verifyMigration(fakeSource, fakeTarget, ['transactions']);
  assert.equal(checkDiff.ok, false);
  assert.equal(checkDiff.tables[0].match, false);

  assert.deepEqual(parseCliArgs(['--verify-only', '--since-hours=3', '--batch-size=250']), {
    verifyOnly: true,
    sinceHours: 3,
    batchSize: 250
  });
});

test('db-migrate: extractMaskedDbInfo strips credentials and classifies internal vs external hosts', () => {
  assert.deepEqual(extractMaskedDbInfo(''), {
    configured: false,
    host: '',
    database: '',
    isClusterInternal: false
  });

  const alet = extractMaskedDbInfo('postgresql://admin_hulu_bet:SuperSecretPass123@hulu-bet-rw.db-1453.svc.cluster.local:5432/hulu_bet');
  assert.deepEqual(alet, {
    configured: true,
    host: 'hulu-bet-rw.db-1453.svc.cluster.local',
    database: 'hulu_bet',
    isClusterInternal: true
  });
  assert.equal(JSON.stringify(alet).includes('SuperSecretPass123'), false);
  assert.equal(JSON.stringify(alet).includes('admin_hulu_bet'), false);

  const neon = extractMaskedDbInfo('postgresql://neondb_owner:npg_SecretToken@ep-cool-rain.us-east-2.aws.neon.tech/neondb?sslmode=require');
  assert.deepEqual(neon, {
    configured: true,
    host: 'ep-cool-rain.us-east-2.aws.neon.tech',
    database: 'neondb',
    isClusterInternal: false
  });
});

test('db-migrate: buildDeltaFilterClause syncs casino_vault in full and covers users.last_active_at + recent activity', () => {
  assert.deepEqual(
    buildDeltaFilterClause('casino_vault', ['id', 'vault_balance', 'updated_at'], 2, new Set(['casino_vault'])),
    { whereClause: '', isDelta: false }
  );
  assert.deepEqual(
    buildDeltaFilterClause('system_settings', ['key', 'value'], 2),
    { whereClause: '', isDelta: false }
  );

  const usersFilter = buildDeltaFilterClause(
    'users',
    ['user_id', 'balance', 'last_active_at', 'created_at'],
    2,
    new Set(['users', 'balance_audit_logs', 'transactions', 'universal_bets'])
  );
  assert.equal(usersFilter.isDelta, true);
  assert.match(usersFilter.whereClause, /"last_active_at" >= NOW\(\)/);
  assert.match(usersFilter.whereClause, /"created_at" >= NOW\(\)/);
  assert.match(usersFilter.whereClause, /FROM "balance_audit_logs"/);
  assert.match(usersFilter.whereClause, /FROM "transactions"/);
  assert.match(usersFilter.whereClause, /FROM "universal_bets"/);
});

test('db-config: detects DB quota/unreachable errors and limits mock fallback strictly to AI Studio runtime', async () => {
  const quotaErr = new Error('Your account or project has exceeded the quota. Upgrade your plan to increase limits.');
  const netErr = Object.assign(new Error('getaddrinfo EAI_AGAIN hulu-bet-rw.db-1453.svc.cluster.local'), { code: 'EAI_AGAIN' });

  assert.equal(isDbQuotaExceededError(quotaErr), true);
  assert.equal(isDbQuotaExceededError(netErr), false);
  assert.equal(isDbHostUnreachableError(netErr), true);

  assert.equal(isAiStudioRuntime({}), false);
  assert.equal(isAiStudioRuntime({ APPLET_ID: '67d7803d' }), true);

  // Production must NEVER fall back to mock DB
  assert.equal(shouldFallbackToMockDb(quotaErr, 'postgres://user:pw@ep-test.aws.neon.tech/neondb', { NODE_ENV: 'production' }), false);
  assert.equal(shouldFallbackToMockDb(netErr, 'postgres://user:pw@hulu-bet-rw.db-1453.svc.cluster.local/hulu_bet', {}), false);

  // AI Studio preview falls back ONLY on quota exceeded or unreachable cluster-internal host (unless disabled)
  assert.equal(shouldFallbackToMockDb(quotaErr, 'postgres://user:pw@ep-test.aws.neon.tech/neondb', { APPLET_ID: 'app1' }), true);
  assert.equal(shouldFallbackToMockDb(netErr, 'postgres://user:pw@hulu-bet-rw.db-1453.svc.cluster.local/hulu_bet', { CONTROL_PLANE_PORT: '8080' }), true);
  assert.equal(shouldFallbackToMockDb(quotaErr, 'postgres://user:pw@ep-test.aws.neon.tech/neondb', { APPLET_ID: 'app1', ALLOW_MOCK_FALLBACK: '0' }), false);

  let oldEnded = false;
  class DeadPool {
    on() {}
    async query() { throw quotaErr; }
    async connect() { throw quotaErr; }
    async end() { oldEnded = true; }
  }
  const resilient = createResilientPgPool(DeadPool, 'postgres://user:pw@ep-test.aws.neon.tech/neondb', {});
  assert.equal(resilient.isMockFallback, false);
  await assert.rejects(() => resilient.ensureReady(), /exceeded the quota/);

  const mock = {
    on() {},
    async query() { return { rows: [{ ok: 1 }] }; },
    async connect() { return { query: async () => ({ rows: [] }), release() {} }; },
    async end() {}
  };
  await resilient.replacePool(mock, { mock: true });
  assert.equal(oldEnded, true);
  assert.equal(resilient.isMockFallback, true);
  const res = await resilient.query('SELECT 1');
  assert.deepEqual(res.rows, [{ ok: 1 }]);
});


