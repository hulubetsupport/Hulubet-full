'use strict';

const { Pool } = require('pg');
const { createResilientPgPool } = require('./db-config');

const TABLE_PRIORITY_ORDER = [
  'system_settings',
  'casino_vault',
  'sms_agents',
  'payment_accounts',
  'users',
  'promo_codes',
  'chat_rain_drops',
  'chat_rain_claims',
  'promo_redemptions',
  'transactions',
  'universal_bets',
  'sports_bets',
  'balance_audit_logs',
  'game_12h_reports',
  'cbe_transactions',
  'telebirr_transactions',
  'owner_agent_ledger',
  'chat_messages',
  'admin_actions'
];

const CORE_SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS casino_vault (id INTEGER PRIMARY KEY DEFAULT 1,vault_balance NUMERIC(14,2) DEFAULT 200000.00,total_wagered NUMERIC(14,2) DEFAULT 0,total_payouts NUMERIC(14,2) DEFAULT 0,gross_profit NUMERIC(14,2) DEFAULT 0,total_bonus_awarded NUMERIC(14,2) DEFAULT 0,updated_at TIMESTAMPTZ DEFAULT NOW())`,
  `CREATE TABLE IF NOT EXISTS users (user_id VARCHAR(64) PRIMARY KEY,telegram_username VARCHAR(128) DEFAULT '',full_name VARCHAR(128) DEFAULT 'Player',withdraw_full_name VARCHAR(128) DEFAULT '',withdraw_telebirr VARCHAR(32) DEFAULT '',withdraw_cbe VARCHAR(32) DEFAULT '',balance NUMERIC(14,2) DEFAULT 0,bonus_balance NUMERIC(14,2) DEFAULT 0,wager_requirement_left NUMERIC(14,2) DEFAULT 0,deposit_odds_left NUMERIC(14,2) DEFAULT 0,total_deposited NUMERIC(14,2) DEFAULT 0,total_wagered NUMERIC(14,2) DEFAULT 0,total_won NUMERIC(14,2) DEFAULT 0,first_deposit_completed VARCHAR(8) DEFAULT 'NO',referrer_id VARCHAR(64) DEFAULT '',referral_paid BOOLEAN DEFAULT FALSE,last_cashback_at TIMESTAMPTZ,last_spin_at TIMESTAMPTZ,cashback_settled_loss NUMERIC(14,2) DEFAULT 0,vip_claimed_tiers TEXT DEFAULT '',last_active_at TIMESTAMPTZ DEFAULT NOW(),role VARCHAR(24) DEFAULT 'player',status VARCHAR(24) DEFAULT 'active',mission_streak_days INTEGER DEFAULT 0,mission_last_day VARCHAR(16) DEFAULT '',created_at TIMESTAMPTZ DEFAULT NOW())`,
  `CREATE TABLE IF NOT EXISTS transactions (txn_id VARCHAR(64) PRIMARY KEY,user_id VARCHAR(64) NOT NULL,username VARCHAR(128) DEFAULT '',type VARCHAR(32) NOT NULL,method VARCHAR(32) DEFAULT '',amount NUMERIC(14,2) NOT NULL,net_amount NUMERIC(14,2) DEFAULT 0,bank_txn_id VARCHAR(64),sender_account VARCHAR(128) DEFAULT '',recipient_name VARCHAR(120) DEFAULT '',agent_assigned VARCHAR(64) DEFAULT '',status VARCHAR(32) DEFAULT 'PENDING',remarks TEXT DEFAULT '',processed_by VARCHAR(64) DEFAULT '',target_account_id INTEGER,target_account_name VARCHAR(120) DEFAULT '',target_account_number VARCHAR(64) DEFAULT '',payout_ref VARCHAR(64) DEFAULT '',payout_verified BOOLEAN DEFAULT FALSE,promo_code VARCHAR(64) DEFAULT '',created_at TIMESTAMPTZ DEFAULT NOW(),updated_at TIMESTAMPTZ DEFAULT NOW())`,
  `CREATE TABLE IF NOT EXISTS universal_bets (bet_id VARCHAR(64) PRIMARY KEY,user_id VARCHAR(64) NOT NULL,username VARCHAR(128) DEFAULT '',game_name VARCHAR(64) NOT NULL,bet_amount NUMERIC(14,2) NOT NULL,multiplier NUMERIC(10,4) DEFAULT 0,payout NUMERIC(14,2) DEFAULT 0,house_profit NUMERIC(14,2) DEFAULT 0,status VARCHAR(24) DEFAULT 'IN_FLIGHT',flight_start TIMESTAMPTZ DEFAULT NOW(),created_at TIMESTAMPTZ DEFAULT NOW())`,
  `CREATE TABLE IF NOT EXISTS balance_audit_logs (id BIGSERIAL PRIMARY KEY,user_id VARCHAR(64),action_type VARCHAR(40),amount NUMERIC(14,2),balance_before NUMERIC(14,2),balance_after NUMERIC(14,2),reference_id VARCHAR(64),created_at TIMESTAMPTZ DEFAULT NOW())`,
  `CREATE TABLE IF NOT EXISTS system_settings (key VARCHAR(64) PRIMARY KEY,value TEXT)`,
  `CREATE TABLE IF NOT EXISTS admin_actions (id BIGSERIAL PRIMARY KEY,actor TEXT,action TEXT,detail TEXT,ip TEXT,created_at TIMESTAMPTZ DEFAULT NOW())`,
  `CREATE TABLE IF NOT EXISTS chat_messages (id BIGSERIAL PRIMARY KEY,user_id VARCHAR(64),username VARCHAR(128),message TEXT NOT NULL,created_at TIMESTAMPTZ DEFAULT NOW())`,
  `CREATE TABLE IF NOT EXISTS chat_rain_drops (rain_id VARCHAR(64) PRIMARY KEY,amount_per_winner NUMERIC(14,2) NOT NULL,max_winners INTEGER NOT NULL,claimed_count INTEGER DEFAULT 0,note TEXT DEFAULT '',created_by VARCHAR(64) DEFAULT 'System',slot_key VARCHAR(32) DEFAULT '',status VARCHAR(24) DEFAULT 'ACTIVE',expires_at TIMESTAMPTZ NOT NULL,created_at TIMESTAMPTZ DEFAULT NOW())`,
  `CREATE TABLE IF NOT EXISTS chat_rain_claims (id BIGSERIAL PRIMARY KEY,rain_id VARCHAR(64) NOT NULL,user_id VARCHAR(64) NOT NULL,amount NUMERIC(14,2) NOT NULL,created_at TIMESTAMPTZ DEFAULT NOW())`,
  `CREATE TABLE IF NOT EXISTS game_12h_reports (id BIGSERIAL PRIMARY KEY,period_start TIMESTAMPTZ,period_end TIMESTAMPTZ,game_name VARCHAR(64),total_bets INTEGER,won_bets INTEGER,lost_bets INTEGER,total_wagered NUMERIC(14,2),total_payout NUMERIC(14,2),net_profit NUMERIC(14,2),actual_rtp NUMERIC(6,2),unique_players INTEGER,audit_entries_purged INTEGER DEFAULT 0,created_at TIMESTAMPTZ DEFAULT NOW())`,
  `CREATE TABLE IF NOT EXISTS promo_codes (code VARCHAR(64) PRIMARY KEY,bonus_amount NUMERIC(14,2) NOT NULL,bonus_type VARCHAR(24) DEFAULT 'FIXED',bonus_percent NUMERIC(6,2) DEFAULT 0,max_uses INTEGER DEFAULT 100,times_used INTEGER DEFAULT 0,is_active BOOLEAN DEFAULT TRUE,created_at TIMESTAMPTZ DEFAULT NOW())`,
  `CREATE TABLE IF NOT EXISTS promo_redemptions (id BIGSERIAL PRIMARY KEY,user_id VARCHAR(64) NOT NULL,code VARCHAR(64) NOT NULL,amount_awarded NUMERIC(14,2) DEFAULT 0,source VARCHAR(32) DEFAULT 'REDEEM',deposit_amount NUMERIC(14,2) DEFAULT 0,txn_id VARCHAR(64) DEFAULT '',created_at TIMESTAMPTZ DEFAULT NOW())`,
  `CREATE TABLE IF NOT EXISTS sports_bets (ticket_id VARCHAR(64) PRIMARY KEY,bet_id VARCHAR(64),user_id VARCHAR(64),username VARCHAR(128),match_id VARCHAR(64),match_title TEXT,market TEXT,odds NUMERIC(8,2),stake NUMERIC(14,2),potential_win NUMERIC(14,2),cashout_value NUMERIC(14,2),payout NUMERIC(14,2) DEFAULT 0,status VARCHAR(24) DEFAULT 'IN_PLAY',created_at TIMESTAMPTZ DEFAULT NOW(),settled_at TIMESTAMPTZ)`,
  `CREATE TABLE IF NOT EXISTS payment_accounts (id SERIAL PRIMARY KEY,method VARCHAR(32) NOT NULL,account_name VARCHAR(120) NOT NULL,account_number VARCHAR(64) NOT NULL,owner_label VARCHAR(80) DEFAULT 'Owner',sms_agent_id INTEGER,is_active BOOLEAN DEFAULT TRUE,is_primary BOOLEAN DEFAULT FALSE,notes TEXT DEFAULT '',created_at TIMESTAMPTZ DEFAULT NOW())`,
  `CREATE TABLE IF NOT EXISTS owner_agent_ledger (id SERIAL PRIMARY KEY,entry_type VARCHAR(32) NOT NULL,method VARCHAR(32) DEFAULT 'Telebirr',agent_name VARCHAR(80) NOT NULL,account_id INTEGER,amount NUMERIC(14,2) NOT NULL,bank_ref VARCHAR(64),owner_balance_before NUMERIC(14,2) DEFAULT 0,owner_balance_after NUMERIC(14,2) DEFAULT 0,raw_sms TEXT DEFAULT '',notes TEXT DEFAULT '',actor VARCHAR(80) DEFAULT 'Admin',created_at TIMESTAMPTZ DEFAULT NOW())`,
  `CREATE TABLE IF NOT EXISTS sms_agents (id SERIAL PRIMARY KEY,name VARCHAR(80) NOT NULL,provider VARCHAR(32) NOT NULL DEFAULT 'BOTH',account_hint VARCHAR(64) DEFAULT '',token_hash VARCHAR(128) NOT NULL UNIQUE,is_active BOOLEAN DEFAULT TRUE,last_seen_at TIMESTAMPTZ,created_at TIMESTAMPTZ DEFAULT NOW())`,
  `CREATE TABLE IF NOT EXISTS cbe_transactions (id SERIAL PRIMARY KEY,txn_id VARCHAR(64) NOT NULL UNIQUE,amount NUMERIC(14,2) NOT NULL,sender TEXT DEFAULT '',recipient TEXT DEFAULT '',recipient_account VARCHAR(64) DEFAULT '',v2_code VARCHAR(128),category VARCHAR(64),balance NUMERIC(14,2),resolve_attempts INTEGER DEFAULT 0,raw_sms TEXT DEFAULT '',agent_id INTEGER,claimed_by_user_id VARCHAR(64) DEFAULT '',claimed_by_username VARCHAR(128) DEFAULT '',claimed_txn_id VARCHAR(64) DEFAULT '',status VARCHAR(24) DEFAULT 'UNCLAIMED',created_at TIMESTAMPTZ DEFAULT NOW(),claimed_at TIMESTAMPTZ)`,
  `CREATE TABLE IF NOT EXISTS telebirr_transactions (id SERIAL PRIMARY KEY,txn_id VARCHAR(64) NOT NULL UNIQUE,amount NUMERIC(14,2) NOT NULL,sender TEXT DEFAULT '',recipient_account VARCHAR(64) DEFAULT '',category VARCHAR(64),balance NUMERIC(14,2),raw_sms TEXT DEFAULT '',agent_id INTEGER,claimed_by_user_id VARCHAR(64) DEFAULT '',claimed_by_username VARCHAR(128) DEFAULT '',claimed_txn_id VARCHAR(64) DEFAULT '',status VARCHAR(24) DEFAULT 'UNCLAIMED',created_at TIMESTAMPTZ DEFAULT NOW(),claimed_at TIMESTAMPTZ)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_rain_claim_user ON chat_rain_claims (rain_id, user_id)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_owner_ledger_ref ON owner_agent_ledger (bank_ref) WHERE bank_ref IS NOT NULL AND bank_ref <> ''`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_txn_bank_ref ON transactions (bank_txn_id) WHERE bank_txn_id IS NOT NULL AND bank_txn_id <> ''`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_promo_user_code ON promo_redemptions (user_id, code)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_sports_ticket ON sports_bets (ticket_id) WHERE ticket_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_bets_user ON universal_bets (user_id)`,
  `CREATE INDEX IF NOT EXISTS idx_bets_created ON universal_bets (created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_bets_status ON universal_bets (status)`,
  `CREATE INDEX IF NOT EXISTS idx_audit_created ON balance_audit_logs (created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_reports12h_created ON game_12h_reports (created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_sports_user ON sports_bets (user_id, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_tx_status ON transactions (type, status, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_users_referrer ON users (referrer_id) WHERE referrer_id <> ''`,
  `CREATE INDEX IF NOT EXISTS idx_bets_game_status_created ON universal_bets (game_name, status, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_bets_won_payout ON universal_bets (created_at DESC) WHERE status='WON' AND payout>=100`,
  `CREATE INDEX IF NOT EXISTS idx_bets_inflight_start ON universal_bets (user_id, flight_start) WHERE status='IN_FLIGHT'`,
  `CREATE INDEX IF NOT EXISTS idx_sports_status_match ON sports_bets (status, match_id)`,
  `CREATE INDEX IF NOT EXISTS idx_tx_user_created ON transactions (user_id, created_at DESC)`
];

function quoteIdent(name) {
  const s = String(name || '');
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(s)) {
    throw new Error(`Unsafe SQL identifier: ${s}`);
  }
  return `"${s}"`;
}

function buildTableCopyOrder(tables = []) {
  const rank = new Map(TABLE_PRIORITY_ORDER.map((t, i) => [t, i]));
  return [...new Set(tables)].sort((a, b) => {
    const ra = rank.has(a) ? rank.get(a) : 1000;
    const rb = rank.has(b) ? rank.get(b) : 1000;
    if (ra !== rb) return ra - rb;
    return String(a).localeCompare(String(b));
  });
}

function buildUpsertStatement(tableName, columns, conflictColumns, rowCount, options = {}) {
  if (!columns.length || rowCount <= 0) return '';
  const tbl = quoteIdent(tableName);
  const colSql = columns.map(quoteIdent).join(', ');
  const colCount = columns.length;
  const tuples = [];
  for (let r = 0; r < rowCount; r++) {
    const placeholders = [];
    for (let c = 0; c < colCount; c++) {
      placeholders.push(`$${r * colCount + c + 1}`);
    }
    tuples.push(`(${placeholders.join(', ')})`);
  }
  const conflictCols = (conflictColumns || []).filter(c => columns.includes(c));
  if (!conflictCols.length) {
    return `INSERT INTO ${tbl} (${colSql}) VALUES ${tuples.join(', ')} ON CONFLICT DO NOTHING`;
  }
  const conflictSql = conflictCols.map(quoteIdent).join(', ');
  const updateCols = columns.filter(c => !conflictCols.includes(c));
  if (options.doNothing || !updateCols.length) {
    return `INSERT INTO ${tbl} (${colSql}) VALUES ${tuples.join(', ')} ON CONFLICT (${conflictSql}) DO NOTHING`;
  }
  const setSql = updateCols.map(c => {
    const qc = quoteIdent(c);
    return `${qc} = EXCLUDED.${qc}`;
  }).join(', ');
  return `INSERT INTO ${tbl} (${colSql}) VALUES ${tuples.join(', ')} ON CONFLICT (${conflictSql}) DO UPDATE SET ${setSql}`;
}

function maskUrl(raw) {
  try {
    const u = new URL(String(raw || ''));
    if (u.password) u.password = '****';
    return u.toString();
  } catch (_) {
    return '(invalid url)';
  }
}

async function discoverTableMetadata(pool, tableName) {
  const [colsRes, pkRes] = await Promise.all([
    pool.query(
      `SELECT column_name, data_type, is_nullable, column_default
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = $1
       ORDER BY ordinal_position ASC`,
      [tableName]
    ),
    pool.query(
      `SELECT kcu.column_name
       FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu
         ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
       WHERE tc.table_schema = 'public' AND tc.table_name = $1 AND tc.constraint_type = 'PRIMARY KEY'
       ORDER BY kcu.ordinal_position ASC`,
      [tableName]
    )
  ]);
  return {
    tableName,
    columns: colsRes.rows.map(r => r.column_name),
    columnDefs: colsRes.rows,
    pkColumns: pkRes.rows.map(r => r.column_name),
    serialColumns: colsRes.rows
      .filter(r => /nextval\(/i.test(String(r.column_default || '')))
      .map(r => r.column_name)
  };
}

async function discoverPublicTables(pool) {
  const res = await pool.query(
    `SELECT table_name
     FROM information_schema.tables
     WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
     ORDER BY table_name ASC`
  );
  return buildTableCopyOrder(res.rows.map(r => r.table_name));
}

async function ensureTargetSchema(targetPool) {
  for (const stmt of CORE_SCHEMA_STATEMENTS) {
    await targetPool.query(stmt);
  }
}

async function ensureMissingColumnsOnTarget(sourceMeta, targetPool) {
  const targetMeta = await discoverTableMetadata(targetPool, sourceMeta.tableName);
  const existing = new Set(targetMeta.columns);
  if (!targetMeta.columns.length) {
    const colsSql = sourceMeta.columnDefs.map(c => {
      const q = quoteIdent(c.column_name);
      const dt = /^[a-zA-Z0-9_ ()]+$/.test(c.data_type) ? c.data_type : 'TEXT';
      return `${q} ${dt}`;
    }).join(', ');
    if (colsSql) {
      const pk = sourceMeta.pkColumns.length
        ? `, PRIMARY KEY (${sourceMeta.pkColumns.map(quoteIdent).join(', ')})`
        : '';
      await targetPool.query(`CREATE TABLE IF NOT EXISTS ${quoteIdent(sourceMeta.tableName)} (${colsSql}${pk})`);
    }
    return discoverTableMetadata(targetPool, sourceMeta.tableName);
  }
  for (const col of sourceMeta.columnDefs) {
    if (!existing.has(col.column_name)) {
      const dt = /^[a-zA-Z0-9_ ()]+$/.test(col.data_type) ? col.data_type : 'TEXT';
      await targetPool.query(
        `ALTER TABLE ${quoteIdent(sourceMeta.tableName)} ADD COLUMN IF NOT EXISTS ${quoteIdent(col.column_name)} ${dt}`
      );
    }
  }
  return discoverTableMetadata(targetPool, sourceMeta.tableName);
}

async function syncSequencesForTable(targetPool, meta) {
  const tbl = quoteIdent(meta.tableName);
  for (const col of meta.serialColumns) {
    const qCol = quoteIdent(col);
    await targetPool.query(
      `SELECT setval(pg_get_serial_sequence($1, $2), COALESCE((SELECT MAX(${qCol}) FROM ${tbl}), 1), (SELECT MAX(${qCol}) IS NOT NULL FROM ${tbl}))`,
      [meta.tableName, col]
    ).catch(() => {});
  }
}

const ALWAYS_FULL_SYNC_TABLES = new Set([
  'system_settings',
  'casino_vault',
  'sms_agents',
  'payment_accounts',
  'promo_codes'
]);

const HOT_CATCHUP_TABLES = [
  'casino_vault',
  'users',
  'transactions',
  'universal_bets',
  'sports_bets',
  'balance_audit_logs',
  'cbe_transactions',
  'telebirr_transactions',
  'chat_messages',
  'chat_rain_drops',
  'chat_rain_claims'
];

function buildDeltaFilterClause(tableName, columns = [], sinceHours = 0, availableTables = null) {
  const hours = Number(sinceHours || 0);
  if (!(hours > 0) || ALWAYS_FULL_SYNC_TABLES.has(tableName)) {
    return { whereClause: '', isDelta: false };
  }
  const timeCols = ['updated_at', 'last_active_at', 'claimed_at', 'settled_at', 'created_at'].filter(c => columns.includes(c));
  const clauses = timeCols.map(c => `${quoteIdent(c)} >= NOW() - ($1 * INTERVAL '1 hour')`);
  if (tableName === 'users' && columns.includes('user_id') && availableTables instanceof Set) {
    if (availableTables.has('balance_audit_logs')) {
      clauses.push(`"user_id" IN (SELECT DISTINCT "user_id" FROM "balance_audit_logs" WHERE "created_at" >= NOW() - ($1 * INTERVAL '1 hour') AND "user_id" IS NOT NULL)`);
    }
    if (availableTables.has('transactions')) {
      clauses.push(`"user_id" IN (SELECT DISTINCT "user_id" FROM "transactions" WHERE "created_at" >= NOW() - ($1 * INTERVAL '1 hour') AND "user_id" IS NOT NULL)`);
    }
    if (availableTables.has('universal_bets')) {
      clauses.push(`"user_id" IN (SELECT DISTINCT "user_id" FROM "universal_bets" WHERE "created_at" >= NOW() - ($1 * INTERVAL '1 hour') AND "user_id" IS NOT NULL)`);
    }
  }
  if (!clauses.length) {
    return { whereClause: '', isDelta: false };
  }
  return { whereClause: `WHERE (${clauses.join(' OR ')})`, isDelta: true };
}

async function copyTableInBatches(sourcePool, targetPool, sourceMeta, opts = {}) {
  const batchSize = Math.max(50, Math.min(1000, parseInt(opts.batchSize || 400, 10) || 400));
  const sinceHours = Number(opts.sinceHours || 0);
  const targetMeta = await ensureMissingColumnsOnTarget(sourceMeta, targetPool);
  const targetCols = new Set(targetMeta.columns);
  const columns = sourceMeta.columns.filter(c => targetCols.has(c));
  if (!columns.length) return { tableName: sourceMeta.tableName, copied: 0 };

  const tbl = quoteIdent(sourceMeta.tableName);
  const selectSqlCols = columns.map(quoteIdent).join(', ');
  const orderCols = sourceMeta.pkColumns.length ? sourceMeta.pkColumns : [columns[0]];
  const orderSql = orderCols.map(c => `${quoteIdent(c)} ASC`).join(', ');

  const { whereClause, isDelta: canDelta } = buildDeltaFilterClause(
    sourceMeta.tableName,
    columns,
    sinceHours,
    opts.availableTables || null
  );
  const conflictCols = targetMeta.pkColumns;

  let offset = 0;
  let copied = 0;
  while (true) {
    const params = canDelta ? [sinceHours, batchSize, offset] : [batchSize, offset];
    const limitIdx = canDelta ? '$2' : '$1';
    const offsetIdx = canDelta ? '$3' : '$2';
    const batchRes = await sourcePool.query(
      `SELECT ${selectSqlCols} FROM ${tbl} ${whereClause} ORDER BY ${orderSql} LIMIT ${limitIdx} OFFSET ${offsetIdx}`,
      params
    );
    if (!batchRes.rows.length) break;

    const sql = buildUpsertStatement(sourceMeta.tableName, columns, conflictCols, batchRes.rows.length);
    const flatValues = [];
    for (const row of batchRes.rows) {
      for (const col of columns) {
        flatValues.push(row[col]);
      }
    }
    await targetPool.query(sql, flatValues);
    copied += batchRes.rows.length;
    offset += batchRes.rows.length;
    if (batchRes.rows.length < batchSize) break;
  }

  await syncSequencesForTable(targetPool, targetMeta);
  return { tableName: sourceMeta.tableName, copied, delta: canDelta };
}

async function verifyMigration(sourcePool, targetPool, tableNames) {
  const tables = [];
  let allMatch = true;
  for (const tableName of tableNames) {
    const q = quoteIdent(tableName);
    const [sRes, tRes] = await Promise.all([
      sourcePool.query(`SELECT COUNT(*)::bigint AS n FROM ${q}`),
      targetPool.query(`SELECT COUNT(*)::bigint AS n FROM ${q}`).catch(() => ({ rows: [{ n: -1 }] }))
    ]);
    const sourceCount = Number(sRes.rows[0]?.n || 0);
    const targetCount = Number(tRes.rows[0]?.n ?? -1);
    const match = sourceCount === targetCount;
    if (!match) allMatch = false;
    tables.push({ tableName, sourceCount, targetCount, match });
  }

  const financialChecks = [];
  const checkSpecs = [
    { name: 'users_balance_sum', sql: `SELECT COALESCE(SUM(balance),0)::numeric(18,2) AS v FROM users` },
    { name: 'users_bonus_sum', sql: `SELECT COALESCE(SUM(bonus_balance),0)::numeric(18,2) AS v FROM users` },
    { name: 'users_deposited_sum', sql: `SELECT COALESCE(SUM(total_deposited),0)::numeric(18,2) AS v FROM users` },
    { name: 'casino_vault_balance', sql: `SELECT COALESCE(MAX(vault_balance),0)::numeric(18,2) AS v FROM casino_vault WHERE id=1` },
    { name: 'transactions_amount_sum', sql: `SELECT COALESCE(SUM(amount),0)::numeric(18,2) AS v FROM transactions` },
    { name: 'universal_bets_stake_sum', sql: `SELECT COALESCE(SUM(bet_amount),0)::numeric(18,2) AS v FROM universal_bets` }
  ];
  for (const chk of checkSpecs) {
    try {
      const [sR, tR] = await Promise.all([sourcePool.query(chk.sql), targetPool.query(chk.sql)]);
      const sourceVal = String(sR.rows[0]?.v ?? '0.00');
      const targetVal = String(tR.rows[0]?.v ?? '0.00');
      const match = sourceVal === targetVal;
      if (!match) allMatch = false;
      financialChecks.push({ name: chk.name, sourceVal, targetVal, match });
    } catch (e) {
      financialChecks.push({ name: chk.name, sourceVal: 'err', targetVal: e.message, match: false });
      allMatch = false;
    }
  }

  return { ok: allMatch, tables, financialChecks };
}

function extractMaskedDbInfo(rawUrl) {
  const src = String(rawUrl || '').trim();
  if (!src) return { configured: false, host: '', database: '', isClusterInternal: false };
  try {
    const u = new URL(src);
    const host = u.hostname || '';
    const database = String(u.pathname || '').replace(/^\/+/, '');
    return {
      configured: Boolean(host),
      host,
      database,
      isClusterInternal: host.endsWith('.svc.cluster.local') || host.endsWith('.cluster.local')
    };
  } catch (_) {
    return { configured: true, host: '(custom-url)', database: '', isClusterInternal: false };
  }
}

async function migrateDatabase(options = {}) {
  const sourceUrl = String(options.sourceUrl || '').trim();
  const targetUrl = String(options.targetUrl || '').trim();
  if (!sourceUrl || !targetUrl) {
    throw new Error('Both SOURCE_DATABASE_URL (Neon) and TARGET_DATABASE_URL (AletCloud) are required.');
  }
  if (sourceUrl === targetUrl) {
    throw new Error('SOURCE_DATABASE_URL and TARGET_DATABASE_URL cannot be identical.');
  }

  const logger = options.logger || console;
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
  const sourcePool = createResilientPgPool(Pool, sourceUrl, { ...process.env, DB_POOL_MAX: '6' });
  const targetPool = createResilientPgPool(Pool, targetUrl, { ...process.env, DB_POOL_MAX: '8' });

  try {
    onProgress({ phase: 'connecting', message: 'Connecting to Neon & AletCloud...' });
    logger.log(`[migrate] Connecting to source: ${maskUrl(sourceUrl)}`);
    await sourcePool.ensureReady();
    logger.log(`[migrate] Connecting to target: ${maskUrl(targetUrl)}`);
    await targetPool.ensureReady();

    const tables = await discoverPublicTables(sourcePool);
    logger.log(`[migrate] Discovered ${tables.length} tables: ${tables.join(', ')}`);

    if (!options.verifyOnly) {
      onProgress({ phase: 'schema', message: 'Preparing AletCloud tables & indexes...', totalTables: tables.length, completedTables: 0 });
      logger.log('[migrate] Ensuring HuluBet schema and indexes on target...');
      await ensureTargetSchema(targetPool);

      const availableTables = new Set(tables);
      const copyResults = [];
      for (let i = 0; i < tables.length; i++) {
        const tableName = tables[i];
        onProgress({
          phase: 'copying',
          currentTable: tableName,
          completedTables: i,
          totalTables: tables.length,
          message: `Copying ${tableName} (${i + 1}/${tables.length})...`
        });
        const meta = await discoverTableMetadata(sourcePool, tableName);
        const res = await copyTableInBatches(sourcePool, targetPool, meta, {
          batchSize: options.batchSize || 400,
          sinceHours: options.sinceHours || 0,
          availableTables
        });
        copyResults.push(res);
        logger.log(`[migrate]   ✓ ${tableName}: ${res.copied} rows${res.delta ? ' (delta)' : ''}`);
      }

      if (!(options.sinceHours > 0)) {
        onProgress({ phase: 'catchup', completedTables: tables.length, totalTables: tables.length, message: 'Catching up live bets placed during copy...' });
        const catchupTables = HOT_CATCHUP_TABLES.filter(t => availableTables.has(t));
        for (const tableName of catchupTables) {
          const meta = await discoverTableMetadata(sourcePool, tableName);
          await copyTableInBatches(sourcePool, targetPool, meta, {
            batchSize: options.batchSize || 400,
            sinceHours: 0.25,
            availableTables
          });
        }
      }

      onProgress({ phase: 'verifying', completedTables: tables.length, totalTables: tables.length, message: 'Verifying row counts & balances...' });
      const verification = await verifyMigration(sourcePool, targetPool, tables);
      return { tables, copyResults, verification };
    }

    onProgress({ phase: 'verifying', completedTables: tables.length, totalTables: tables.length, message: 'Verifying row counts & balances...' });
    const verification = await verifyMigration(sourcePool, targetPool, tables);
    return { tables, copyResults: [], verification };
  } finally {
    try { await sourcePool.end(); } catch (_) {}
    try { await targetPool.end(); } catch (_) {}
  }
}

module.exports = {
  TABLE_PRIORITY_ORDER,
  CORE_SCHEMA_STATEMENTS,
  ALWAYS_FULL_SYNC_TABLES,
  HOT_CATCHUP_TABLES,
  quoteIdent,
  buildTableCopyOrder,
  buildUpsertStatement,
  buildDeltaFilterClause,
  extractMaskedDbInfo,
  discoverTableMetadata,
  discoverPublicTables,
  ensureTargetSchema,
  copyTableInBatches,
  verifyMigration,
  migrateDatabase
};
