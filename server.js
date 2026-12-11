/**
 * HULU BET - Production server (rewrite)
 * Required Render env vars: DATABASE_URL, BOT_TOKEN, ADMIN_PIN (8+ chars)
 * Optional: PORT, ALLOW_QUERY_PIN=1 (lets old admin pages send ?pin= until you update them)
 *
 * What changed vs the old server:
 *  - Every player call is authenticated with Telegram initData (userId is never trusted from the client)
 *  - Crash games (Aviator/JetX) are server-authoritative: crash point is secret until the round is settled,
 *    cashout multiplier is computed/validated on the server, winnings are always credited in the database
 *  - Real Keno (20 of 80 draw + generated paytable that matches TARGET_RTP)
 *  - Optional queries run inside SAVEPOINTs, so one failing side-query can no longer abort a whole payment
 *  - Schema self-heals on start (adds any missing columns/indexes used below)
 */
'use strict';
const path = require('path');
const express = require('express');
const compression = require('compression');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const { Pool } = require('pg');
const crypto = require('crypto');
const { createResilientPgPool, isDbQuotaExceededError, shouldFallbackToMockDb } = require('./lib/db-config');
const { migrateDatabase, extractMaskedDbInfo } = require('./lib/db-migrate');
require('dotenv').config();
const { createMockPool } = require('./mock-db');
const { r2, num, cashbackDue, kenoCycleState } = require('./lib/game-math');
const { createTtlCache, createRateTracker, createChatBuffer } = require('./lib/cache');
const {
  SPIN_SLICES, DEFAULT_DEPOSIT_ODD_REQ, DEFAULT_DEPOSIT_WAGER_MULT, DEFAULT_PROMO_DEPOSIT_PCT, PROMO_CLAIM_WINDOW_MS,
  rollSpinPrize, getSpinAvailability, computeClaimableCashback, computeFirstDepositBonus,
  computeDepositPromoBonus, filterRecentPromoClaims, normalizePromoCode,
  computeWithdrawableBalance, computeBetProgress, evaluateWithdrawalEligibility
} = require('./lib/bonus-engine');
const { runTwelveHourAuditAndPrune, getRetentionStats, getReports12h } = require('./lib/audit-rollup');
const { registerTelegramBot } = require('./lib/telegram-bot');
const { mountAllGames, CRASH_GAMES } = require('./games');
const { registerSportsbook } = require('./Sportserver');
const { createSmsVerifyService, parsers: smsParsers } = require('./lib/sms-verify-server');
const { normalizePeriod, periodCutoffMs, parseAdminRange, buildBestWinsPeriods, applyBestWinsShowcaseBaseline, buildUserHistorySummary } = require('./lib/stats-engine');
const { registerBroadcastRoutes, runRateLimitedPool } = require('./lib/broadcast');
const { extractPaymentRef } = require('./lib/payment-ref');
const { FIRST_DEPOSIT_REQUIRED_MSG, ADMIN_NO_FIRST_DEP_MSG, attachFirstDepositInfo, checkUserFirstDeposit } = require('./lib/withdrawal-guard');
const { createKenoRtpLimiter, normalizeKenoRtp } = require('./lib/keno-rtp-limiter');
const { hashOwnerPassword, verifyOwnerExpenseAuth, validateExpenseInput, parseLedgerEntry, summarizeLedgerEntries } = require('./lib/owner-expenses');
const { createMissingRefGuard } = require('./lib/deposit-guard');
const { evaluateVipStatus, claimUnlockedVipRewards } = require('./lib/vip-engine');
const { CHAT_RETENTION_MS, DEFAULT_AUTO_RAIN_AMOUNT, DEFAULT_AUTO_RAIN_WINNERS, DEFAULT_RAIN_DURATION_MIN, validateRainInput, hourlyRainSlotKey, formatRainDrop } = require('./lib/chat-rain');
const { buildFinanceSummary } = require('./lib/finance-report');
const { resolveAndLockWithdrawalProfile } = require('./lib/withdrawal-profile');
const { DEFAULT_CHAT_SENDER_PRESETS, sanitizeChatSenderName, sanitizeChatMessage, sanitizeChatPresets, makeAdminChatUserId } = require('./lib/chat-control');
const {
  getEatDayKey, getPrevEatDayKey, createDefaultTournamentConfig, normalizeTournamentConfig,
  getHappyHourState, computeTournamentPointsForBet, computeTournamentPrizeShares,
  VIP_BOX_TIERS, normalizeVipBoxRtp, rollVipBoxOutcome,
  DAILY_MISSIONS, computeBetMissionIncrements, formatMissionsStatus
} = require('./lib/engagement-engine');

const ENV = process.env;
const HAS_DB = Boolean(ENV.DATABASE_URL);
const HAS_BOT_TOKEN = Boolean(ENV.BOT_TOKEN);
const RAW_ADMIN_PIN = String(ENV.ADMIN_PIN || '').trim();
const ADMIN_PIN = RAW_ADMIN_PIN.length >= 4 ? RAW_ADMIN_PIN : '12345678';
const RAW_AGENT_PIN = String(ENV.AGENT_ADMIN_PIN || '').trim();
let agentPinHash = '';
let ownerExpensePinHash = '';
let kenoStatsResetAt = '';
if (!HAS_DB) console.warn('[AI Studio] DATABASE_URL not set — using in-memory mock database');
if (!HAS_BOT_TOKEN) console.warn('[AI Studio] BOT_TOKEN not set — demo browser session enabled');
if (RAW_ADMIN_PIN.length < 4) console.warn('[AI Studio] ADMIN_PIN not set (or <4 chars) — using default demo PIN 12345678');

const app = express();
app.set('trust proxy', 1);
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: '*' }, perMessageDeflate: false });
app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'x-admin-token', 'x-agent-token', 'x-telegram-init-data', 'x-verify-token', 'x-webhook-token', 'Authorization']
}));
app.use(compression({ threshold: 1024 }));
app.use('/api/admin/broadcast', express.json({ limit: '6mb' }));
app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: false }));
app.use((err, req, res, next) => {
  if (!err) return next();
  if (err.type === 'entity.too.large' || err.status === 413) {
    return res.status(413).json({ success: false, message: 'Request too large (max 4 MB image / 6 MB payload).' });
  }
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return res.status(400).json({ success: false, message: 'Invalid JSON request payload.' });
  }
  if (req.originalUrl && req.originalUrl.startsWith('/api/')) {
    return res.status(err.status || 500).json({ success: false, message: err.message || 'Server error' });
  }
  return next(err);
});

const pool = HAS_DB
  ? createResilientPgPool(Pool, ENV.DATABASE_URL, ENV)
  : createMockPool();
if (HAS_DB) pool.on('error', e => console.error('pg idle client error:', e.message));

const cache = createTtlCache({ maxEntries: 300 });
const cacheInvalidate = p => cache.invalidate(p);
const rateTracker = createRateTracker({ maxKeys: 10000 });
const chatBuffer = createChatBuffer(60, CHAT_RETENTION_MS);
let schemaReady = false;
let chatSendCount = 0;

const CONFIG = {
  TARGET_RTP: 0.70, AGENT_COMMISSION: 0.02, WELCOME_BONUS: 20, REFERRAL_BONUS: 10,
  MIN_FIRST_DEP: 50, WAGER_REQ_MULT: 50, DEPOSIT_ODD_REQ: DEFAULT_DEPOSIT_ODD_REQ, DEPOSIT_WAGER_MULT: DEFAULT_DEPOSIT_WAGER_MULT, FIRST_DEP_BONUS_MIN: 300, FIRST_DEP_BONUS_PCT: 20,
  MIN_DEP: 100, MAX_DEP: 100000, MIN_WTH: 100, MAX_WTH: 50000,
  KENO_RTP: 0.70,   // Keno return-to-player (0.20 - 1.00)
  KENO_LIMITER_ENABLED: true,
  WITHDRAWALS_ENABLED: true,
  CHAT_ENABLED: true,
  BUFFALO_RTP: 0.70, // Young Buffalo return-to-player
  VIP_BOX_RTP: 0.70, // Paid VIP Mystery Box RTP (0.50 - 0.85)
  MIN_BET: 1, MAX_BET: 1000, MAX_PAYOUT: 20000, SAFETY_BUFFER: 50000, MAX_CRASH: 100,
  DAILY_WTH_LIMIT: 100000, MAX_PENDING_WTH: 1, REVIEW_AMOUNT: 10000, DEP_EXPIRE_HOURS: 24
};
let tournamentConfig = createDefaultTournamentConfig();
let chatSenderPresets = DEFAULT_CHAT_SENDER_PRESETS.slice();
const kenoLimiter = createKenoRtpLimiter({ enabled: CONFIG.KENO_LIMITER_ENABLED, targetRtp: CONFIG.KENO_RTP });
const depositMissingRefGuard = createMissingRefGuard({ maxAttempts: 3, blockMs: 5 * 60 * 1000 });
const _cbPct = parseFloat(ENV.CASHBACK_PERCENT);
const _cbHr = parseFloat(ENV.CASHBACK_HOUR);
const _cbMin = parseFloat(ENV.CASHBACK_MIN_LOSS);
const CASHBACK = {
  auto: ENV.CASHBACK_AUTO !== '0',
  percent: Math.min(50, Math.max(1, Number.isFinite(_cbPct) ? (_cbPct > 0 && _cbPct < 1 ? _cbPct * 100 : _cbPct) : 10)),
  hour: Math.min(23, Math.max(0, Number.isFinite(_cbHr) ? _cbHr : 10)),
  minLoss: Math.max(10, Number.isFinite(_cbMin) ? _cbMin : 100)
};
const RAIN = {
  auto: ENV.CHAT_RAIN_AUTO === '1',
  amount: Math.max(1, Math.min(500, r2(ENV.CHAT_RAIN_AMOUNT || DEFAULT_AUTO_RAIN_AMOUNT) || DEFAULT_AUTO_RAIN_AMOUNT)),
  maxWinners: Math.max(10, Math.min(20, parseInt(ENV.CHAT_RAIN_WINNERS || DEFAULT_AUTO_RAIN_WINNERS, 10) || DEFAULT_AUTO_RAIN_WINNERS)),
  durationMinutes: DEFAULT_RAIN_DURATION_MIN
};
const AGENTS = ['Agent1hulubet', 'Agent2hulubet'];
const PAY_METHODS = ['Telebirr', 'CBE'];

// ---------------------------------------------------------------- helpers
class Biz extends Error { constructor(m, code = 400, extra = null) { super(m); this.code = code; this.extra = extra; } }
const h = fn => async (req, res) => {
  try { await fn(req, res); } catch (e) {
    if (e instanceof Biz) return res.status(e.code).json({ success: false, message: e.message, ...(e.extra || {}) });
    if (e.code === '23505') {
      const cName = String(e.constraint || '').toLowerCase();
      const det = String(e.detail || '').toLowerCase();
      const isBankRef = cName.includes('bank_ref') || cName.includes('bank_txn') || cName.includes('ledger_ref') || det.includes('bank_txn_id') || det.includes('(ref)');
      console.warn('[23505]', req.method, req.originalUrl, e.constraint || '', e.detail || '');
      return res.status(409).json({
        success: false,
        message: isBankRef ? 'Duplicate reference (already used)' : 'Duplicate record conflict — please try again'
      });
    }
    console.error('[ERR]', req.method, req.originalUrl, e.code || '', e.message); res.status(500).json({ success: false, message: 'Server error, please try again' });
  }
};
// Runs fn in a transaction. Postgres deadlock (40P01) / serialization (40001) errors are retried automatically,
// so fn must not have side effects outside the database (notifications, cache changes) - do those after tx() returns.
async function tx(fn, tries = 3) {
  for (let i = 1; ; i++) {
    const c = await pool.connect();
    try { await c.query('BEGIN'); const out = await fn(c); await c.query('COMMIT'); return out; }
    catch (e) {
      try { await c.query('ROLLBACK'); } catch (_) {}
      if ((e.code === '40P01' || e.code === '40001') && i < tries) { await new Promise(r => setTimeout(r, 30 * i + Math.random() * 60)); continue; }
      throw e;
    } finally { c.release(); }
  }
}
// Optional query inside a transaction: failure is rolled back to a savepoint instead of poisoning the transaction
async function opt(c, sql, p) {
  await c.query('SAVEPOINT sp');
  try { const r = await c.query(sql, p); await c.query('RELEASE SAVEPOINT sp'); return r; }
  catch (e) { await c.query('ROLLBACK TO SAVEPOINT sp'); console.warn('optional query failed:', e.message); return null; }
}
const audit = (c, uid, act, amt, b, a, ref) => opt(c,
  `INSERT INTO balance_audit_logs (user_id,action_type,amount,balance_before,balance_after,reference_id) VALUES ($1,$2,$3,$4,$5,$6)`,
  [uid, act, amt, b, a, ref]);
const newId = p => `${p}-${crypto.randomBytes(5).toString('hex').toUpperCase()}`;
const mask = s => (s ? String(s).slice(0, 2) : 'us') + '***';
const parseJson = v => (typeof v === 'string' ? JSON.parse(v) : (v || {}));

// Casino stats are summed in memory and written in ONE update every 3s. This removes the single hot 'casino_vault' row
// that every bet used to lock. Exact profit numbers in the admin dashboard come from universal_bets, not from this row.
// Call vaultAdd() only AFTER the bet's transaction has committed.
const vaultPending = { bal: 0, wagered: 0, payouts: 0, profit: 0, bonus: 0 };
const vaultAdd = d => { for (const k in d) vaultPending[k] += d[k] || 0; };
let vaultBalanceCache = 0;   // used only for the "is the bankroll healthy" check (SAFETY_BUFFER)
async function flushVault() {
  if (!schemaReady) return;
  const p = { ...vaultPending };
  if (!Object.values(p).some(v => v)) return;
  for (const k in vaultPending) vaultPending[k] = 0;
  try {
    const r = await pool.query(`UPDATE casino_vault SET vault_balance=vault_balance+$1,total_wagered=total_wagered+$2,total_payouts=total_payouts+$3,
      gross_profit=gross_profit+$4,total_bonus_awarded=total_bonus_awarded+$5,updated_at=NOW() WHERE id=1 RETURNING vault_balance`, [p.bal, p.wagered, p.payouts, p.profit, p.bonus]);
    if (r.rows && r.rows[0] && r.rows[0].vault_balance !== undefined) {
      vaultBalanceCache = num(r.rows[0].vault_balance);
    }
  } catch (e) { for (const k in p) vaultPending[k] += p[k]; console.error('vault flush failed, will retry:', e.message); }
}
setInterval(flushVault, 3000).unref();
async function refreshVaultCache() {
  if (!schemaReady) return;
  try { const r = await pool.query('SELECT vault_balance FROM casino_vault WHERE id=1'); vaultBalanceCache = num(r.rows[0]?.vault_balance); } catch (e) {}
}
setInterval(refreshVaultCache, 60e3).unref();
const bankrollSafe = () => vaultBalanceCache + vaultPending.bal >= CONFIG.SAFETY_BUFFER;

// Active crash bets kept in memory: status polling (4/s per player) no longer touches the database.
// The database stays the source of truth; after a restart the cache refills itself on the first poll.
const flights = new Map();   // betId -> { uid, cp, auto, start(ms) }

const limit = (name, max, ms) => (req, res, next) => {
  const k = name + ':' + (req.tg ? 'u' + req.tg.id : req.ip);
  if (!rateTracker.hit(k, max, ms).allowed) return res.status(429).json({ success: false, message: 'Too many requests, slow down' });
  next();
};
setInterval(() => {
  const n = Date.now();
  rateTracker.cleanup(n);
  for (const [ip, f] of adminFails) if (n - f.t >= 15 * 60e3) adminFails.delete(ip);
}, 600e3).unref();

// ---- Telegram initData verification (fail closed on bad signatures and in production) ----
const ALLOW_DEMO = !HAS_BOT_TOKEN || ENV.ALLOW_DEMO_SESSION === '1' || ENV.NODE_ENV !== 'production';
function parseInitData(initData) {
  if (!initData || typeof initData !== 'string') return null;
  if (ALLOW_DEMO && initData === 'demo_session') {
    return { id: '1000001', username: 'demo_player', first_name: 'Demo', last_name: 'Player' };
  }
  if (!HAS_BOT_TOKEN) return null;
  const p = new URLSearchParams(initData), hash = p.get('hash');
  if (!hash) return null;
  p.delete('hash');
  const dcs = [...p.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(ENV.BOT_TOKEN).digest();
  const calc = crypto.createHmac('sha256', secret).update(dcs).digest('hex');
  if (calc.length !== hash.length || !crypto.timingSafeEqual(Buffer.from(calc), Buffer.from(hash))) return null;
  const age = Date.now() / 1000 - Number(p.get('auth_date') || 0);
  if (!(age > -300 && age < 86400)) return null;
  try { return JSON.parse(p.get('user')); } catch { return null; }
}
function userAuth(req, res, next) {
  const u = parseInitData(req.headers['x-telegram-init-data'] || req.body?.initData || req.query?.initData);
  if (!u || !u.id) {   // only FAILED logins count against an IP (many players can share one mobile-carrier IP)
    const r = rateTracker.hit('authfail:' + req.ip, 60, 60e3);
    return res.status(r.allowed ? 401 : 429).json({ success: false, message: r.allowed ? 'Session expired. Please reopen the app from Telegram.' : 'Too many failed attempts' });
  }
  req.tg = { id: String(u.id), username: u.username || '', name: [u.first_name, u.last_name].filter(Boolean).join(' ') || 'Player' };
  next();
}

// ---- Admin & Agent auth: constant-time compare + scrypt hash + lockout after 5 wrong tries / 15 min ----
const adminFails = new Map();
const sha = s => crypto.createHash('sha256').update(String(s)).digest();
const safePinEq = (a, b) => Boolean(a && b && crypto.timingSafeEqual(sha(a), sha(b)));
function hashPin(pin) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(pin), salt, 32).toString('hex');
  return `${salt}:${derived}`;
}
function verifyPinHash(pin, stored) {
  const [salt, expected] = String(stored || '').split(':');
  if (!salt || !expected) return false;
  try {
    const actual = crypto.scryptSync(String(pin), salt, 32);
    const expBuf = Buffer.from(expected, 'hex');
    return actual.length === expBuf.length && crypto.timingSafeEqual(actual, expBuf);
  } catch (_) { return false; }
}
const isAgentConfigured = () => Boolean(RAW_AGENT_PIN.length >= 4 || agentPinHash);
const checkMasterPin = given => safePinEq(given, ADMIN_PIN);
function checkAgentPin(given) {
  if (!given || safePinEq(given, ADMIN_PIN)) return false;
  if (RAW_AGENT_PIN.length >= 4) return safePinEq(given, RAW_AGENT_PIN);
  if (agentPinHash) return verifyPinHash(given, agentPinHash);
  return false;
}
function adminAuth(req, res, next) {
  const f = adminFails.get(req.ip) || { n: 0, t: 0 }, fresh = Date.now() - f.t < 15 * 60e3;
  if (fresh && f.n >= 5) return res.status(429).json({ success: false, message: 'Locked for 15 minutes after 5 failed attempts.' });
  const given = String(req.headers['x-admin-token'] || req.body?.pin || (ENV.ALLOW_QUERY_PIN === '1' ? req.query.pin : '') || '').trim();
  if (!given) return res.status(403).json({ success: false, message: 'Please enter your Admin PIN.' });
  if (!checkMasterPin(given)) {
    const nextN = (fresh ? f.n : 0) + 1;
    adminFails.set(req.ip, { n: nextN, t: Date.now() });
    const left = Math.max(0, 5 - nextN);
    return res.status(403).json({ success: false, message: left > 0 ? `Invalid Master Admin PIN! (${left} tries left)` : 'Invalid Admin PIN! Locked for 15 minutes.' });
  }
  adminFails.delete(req.ip); req.role = 'admin'; req.actor = String(req.body?.actor || 'Admin').slice(0, 40); next();
}
function agentOrAdminAuth(req, res, next) {
  const f = adminFails.get(req.ip) || { n: 0, t: 0 }, fresh = Date.now() - f.t < 15 * 60e3;
  if (fresh && f.n >= 5) return res.status(429).json({ success: false, message: 'Locked for 15 minutes after 5 failed attempts.' });
  const given = String(req.headers['x-agent-token'] || req.headers['x-admin-token'] || req.body?.pin || '').trim();
  if (!given) return res.status(403).json({ success: false, message: 'Please enter your Withdrawal Agent PIN.' });
  if (checkMasterPin(given)) {
    adminFails.delete(req.ip); req.role = 'admin'; req.actor = String(req.body?.actor || 'Admin').slice(0, 40); return next();
  }
  if (checkAgentPin(given)) {
    adminFails.delete(req.ip); req.role = 'agent'; req.actor = ('Agent: ' + String(req.body?.actor || 'Cashier')).slice(0, 40); return next();
  }
  const nextN = (fresh ? f.n : 0) + 1;
  adminFails.set(req.ip, { n: nextN, t: Date.now() });
  const left = Math.max(0, 5 - nextN);
  return res.status(403).json({ success: false, message: left > 0 ? `Invalid Agent PIN! (${left} tries left)` : 'Too many failed attempts! Locked for 15 minutes.' });
}
const admin = [limit('admin', 240, 60e3), adminAuth];
const agentAccess = [limit('agent', 240, 60e3), agentOrAdminAuth];
const alog = (req, action, detail) => pool.query(
  'INSERT INTO admin_actions (actor,action,detail,ip) VALUES ($1,$2,$3,$4)', [req.actor, action, String(detail).slice(0, 500), req.ip]).catch(() => {});

async function lockUser(c, uid) {
  const r = await c.query('SELECT * FROM users WHERE user_id=$1 FOR UPDATE', [uid]);
  if (!r.rows.length) throw new Biz('User not found', 404);
  if (['banned', 'suspended'].includes(String(r.rows[0].status).toLowerCase())) throw new Biz('Account is restricted. Contact support.', 403);
  return r.rows[0];
}
const validWager = v => {
  const w = r2(v);
  if (!Number.isFinite(w) || w < CONFIG.MIN_BET || w > CONFIG.MAX_BET) throw new Biz(`Bet must be between ${CONFIG.MIN_BET} and ${CONFIG.MAX_BET} ETB`);
  return w;
};
function validPicks(p) {
  if (!Array.isArray(p) || p.length < 1 || p.length > 10) throw new Biz('Pick 1 to 10 numbers');
  const n = p.map(Number), s = new Set(n);
  if (s.size !== n.length || n.some(x => !Number.isInteger(x) || x < 1 || x > 80)) throw new Biz('Invalid number picks');
  return n.sort((a, b) => a - b);
}
const userView = (u, isNew) => {
  const wInfo = computeWithdrawableBalance({
    balance: u.balance,
    bonusBalance: u.bonus_balance,
    wagerRequirementLeft: u.wager_requirement_left,
    totalDeposited: u.total_deposited,
    depositOddsLeft: u.deposit_odds_left,
    firstDepositCompleted: u.first_deposit_completed,
    depositOddReq: CONFIG.DEPOSIT_ODD_REQ
  });
  const vip = evaluateVipStatus({
    totalWagered: u.total_wagered,
    claimedTiers: u.vip_claimed_tiers,
    baseCashbackPercent: CASHBACK.percent
  });
  return {
    success: true, isNew, userId: u.user_id, username: u.telegram_username, name: u.full_name,
    balance: num(u.balance), bonusBalance: num(u.bonus_balance),
    lockedBonusBalance: wInfo.lockedBonus, withdrawableBalance: wInfo.withdrawableBalance,
    totalDeposited: num(u.total_deposited), totalWagered: num(u.total_wagered),
    firstDepositCompleted: u.first_deposit_completed,
    wagerRequirementLeft: num(u.wager_requirement_left),
    wagerReqMult: CONFIG.WAGER_REQ_MULT,
    depositOddReq: wInfo.depositOddReq,
    depositOddsLeft: wInfo.depositOddsLeft,
    depositWagerMult: wInfo.depositOddReq,
    depositWagerLeft: wInfo.depositOddsLeft,
    firstDepBonusMin: CONFIG.FIRST_DEP_BONUS_MIN,
    firstDepBonusPct: CONFIG.FIRST_DEP_BONUS_PCT,
    vip,
    withdrawFullName: String(u.withdraw_full_name || '').trim(),
    withdrawTelebirr: String(u.withdraw_telebirr || '').trim(),
    withdrawCbe: String(u.withdraw_cbe || '').trim(),
    pendingWithdrawalCount: Number(u.pending_withdrawal_count || 0),
    role: u.role, status: u.status
  };
};

// ---------------------------------------------------------------- schema + settings
async function ensureSchema() {
  const S = [
    `CREATE TABLE IF NOT EXISTS casino_vault (id INTEGER PRIMARY KEY DEFAULT 1,vault_balance NUMERIC(14,2) DEFAULT 200000.00,total_wagered NUMERIC(14,2) DEFAULT 0,total_payouts NUMERIC(14,2) DEFAULT 0,gross_profit NUMERIC(14,2) DEFAULT 0,total_bonus_awarded NUMERIC(14,2) DEFAULT 0,updated_at TIMESTAMPTZ DEFAULT NOW())`,
    `CREATE TABLE IF NOT EXISTS users (user_id VARCHAR(64) PRIMARY KEY,telegram_username VARCHAR(128) DEFAULT '',full_name VARCHAR(128) DEFAULT 'Player',withdraw_full_name VARCHAR(128) DEFAULT '',withdraw_telebirr VARCHAR(32) DEFAULT '',withdraw_cbe VARCHAR(32) DEFAULT '',balance NUMERIC(14,2) DEFAULT 0,bonus_balance NUMERIC(14,2) DEFAULT 0,wager_requirement_left NUMERIC(14,2) DEFAULT 0,deposit_odds_left NUMERIC(14,2) DEFAULT 0,total_deposited NUMERIC(14,2) DEFAULT 0,total_wagered NUMERIC(14,2) DEFAULT 0,total_won NUMERIC(14,2) DEFAULT 0,first_deposit_completed VARCHAR(8) DEFAULT 'NO',referrer_id VARCHAR(64) DEFAULT '',referral_paid BOOLEAN DEFAULT FALSE,last_cashback_at TIMESTAMPTZ,last_spin_at TIMESTAMPTZ,cashback_settled_loss NUMERIC(14,2) DEFAULT 0,vip_claimed_tiers TEXT DEFAULT '',last_active_at TIMESTAMPTZ DEFAULT NOW(),role VARCHAR(24) DEFAULT 'player',status VARCHAR(24) DEFAULT 'active',created_at TIMESTAMPTZ DEFAULT NOW())`,
    `CREATE TABLE IF NOT EXISTS transactions (txn_id VARCHAR(64) PRIMARY KEY,user_id VARCHAR(64) NOT NULL,username VARCHAR(128) DEFAULT '',type VARCHAR(32) NOT NULL,method VARCHAR(32) DEFAULT '',amount NUMERIC(14,2) NOT NULL,net_amount NUMERIC(14,2) DEFAULT 0,bank_txn_id VARCHAR(64),sender_account VARCHAR(128) DEFAULT '',agent_assigned VARCHAR(64) DEFAULT '',status VARCHAR(32) DEFAULT 'PENDING',remarks TEXT DEFAULT '',processed_by VARCHAR(64) DEFAULT '',created_at TIMESTAMPTZ DEFAULT NOW(),updated_at TIMESTAMPTZ DEFAULT NOW())`,
    `CREATE TABLE IF NOT EXISTS universal_bets (bet_id VARCHAR(64) PRIMARY KEY,user_id VARCHAR(64) NOT NULL,username VARCHAR(128) DEFAULT '',game_name VARCHAR(64) NOT NULL,bet_amount NUMERIC(14,2) NOT NULL,multiplier NUMERIC(10,4) DEFAULT 0,payout NUMERIC(14,2) DEFAULT 0,house_profit NUMERIC(14,2) DEFAULT 0,status VARCHAR(24) DEFAULT 'IN_FLIGHT',flight_start TIMESTAMPTZ DEFAULT NOW(),created_at TIMESTAMPTZ DEFAULT NOW())`,
    `CREATE TABLE IF NOT EXISTS balance_audit_logs (id BIGSERIAL PRIMARY KEY,user_id VARCHAR(64),action_type VARCHAR(40),amount NUMERIC(14,2),balance_before NUMERIC(14,2),balance_after NUMERIC(14,2),reference_id VARCHAR(64),created_at TIMESTAMPTZ DEFAULT NOW())`,
    `CREATE TABLE IF NOT EXISTS system_settings (key VARCHAR(64) PRIMARY KEY,value TEXT)`,
    `CREATE TABLE IF NOT EXISTS admin_actions (id BIGSERIAL PRIMARY KEY,actor TEXT,action TEXT,detail TEXT,ip TEXT,created_at TIMESTAMPTZ DEFAULT NOW())`,
    `CREATE TABLE IF NOT EXISTS chat_messages (id BIGSERIAL PRIMARY KEY,user_id VARCHAR(64),username VARCHAR(128),message TEXT NOT NULL,created_at TIMESTAMPTZ DEFAULT NOW())`,
    `CREATE TABLE IF NOT EXISTS chat_rain_drops (rain_id VARCHAR(64) PRIMARY KEY,amount_per_winner NUMERIC(14,2) NOT NULL,max_winners INTEGER NOT NULL,claimed_count INTEGER DEFAULT 0,note TEXT DEFAULT '',created_by VARCHAR(64) DEFAULT 'System',slot_key VARCHAR(32) DEFAULT '',status VARCHAR(24) DEFAULT 'ACTIVE',expires_at TIMESTAMPTZ NOT NULL,created_at TIMESTAMPTZ DEFAULT NOW())`,
    `CREATE TABLE IF NOT EXISTS chat_rain_claims (id BIGSERIAL PRIMARY KEY,rain_id VARCHAR(64) NOT NULL,user_id VARCHAR(64) NOT NULL,amount NUMERIC(14,2) NOT NULL,created_at TIMESTAMPTZ DEFAULT NOW())`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_rain_claim_user ON chat_rain_claims (rain_id, user_id)`,
    `CREATE TABLE IF NOT EXISTS game_12h_reports (id BIGSERIAL PRIMARY KEY,period_start TIMESTAMPTZ,period_end TIMESTAMPTZ,game_name VARCHAR(64),total_bets INTEGER,won_bets INTEGER,lost_bets INTEGER,total_wagered NUMERIC(14,2),total_payout NUMERIC(14,2),net_profit NUMERIC(14,2),actual_rtp NUMERIC(6,2),unique_players INTEGER,audit_entries_purged INTEGER DEFAULT 0,created_at TIMESTAMPTZ DEFAULT NOW())`,
    `CREATE TABLE IF NOT EXISTS promo_codes (code VARCHAR(64) PRIMARY KEY,bonus_amount NUMERIC(14,2) NOT NULL,bonus_type VARCHAR(24) DEFAULT 'FIXED',bonus_percent NUMERIC(6,2) DEFAULT 0,max_uses INTEGER DEFAULT 100,times_used INTEGER DEFAULT 0,is_active BOOLEAN DEFAULT TRUE,created_at TIMESTAMPTZ DEFAULT NOW())`,
    `ALTER TABLE promo_codes ADD COLUMN IF NOT EXISTS bonus_amount NUMERIC(14,2) DEFAULT 0, ADD COLUMN IF NOT EXISTS bonus_type VARCHAR(24) DEFAULT 'FIXED', ADD COLUMN IF NOT EXISTS bonus_percent NUMERIC(6,2) DEFAULT 0, ADD COLUMN IF NOT EXISTS max_uses INTEGER DEFAULT 100, ADD COLUMN IF NOT EXISTS times_used INTEGER DEFAULT 0, ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT TRUE`,
    `CREATE TABLE IF NOT EXISTS promo_redemptions (id BIGSERIAL PRIMARY KEY,user_id VARCHAR(64) NOT NULL,code VARCHAR(64) NOT NULL,amount_awarded NUMERIC(14,2) DEFAULT 0,source VARCHAR(32) DEFAULT 'REDEEM',deposit_amount NUMERIC(14,2) DEFAULT 0,txn_id VARCHAR(64) DEFAULT '',created_at TIMESTAMPTZ DEFAULT NOW())`,
    `ALTER TABLE promo_redemptions ADD COLUMN IF NOT EXISTS amount_awarded NUMERIC(14,2) DEFAULT 0, ADD COLUMN IF NOT EXISTS source VARCHAR(32) DEFAULT 'REDEEM', ADD COLUMN IF NOT EXISTS deposit_amount NUMERIC(14,2) DEFAULT 0, ADD COLUMN IF NOT EXISTS txn_id VARCHAR(64) DEFAULT ''`,
    `INSERT INTO promo_codes (code,bonus_amount,max_uses) VALUES ('HULU50',50,100) ON CONFLICT (code) DO NOTHING`,
    `CREATE TABLE IF NOT EXISTS sports_bets (ticket_id VARCHAR(64) PRIMARY KEY,bet_id VARCHAR(64),user_id VARCHAR(64),username VARCHAR(128),match_id VARCHAR(64),match_title TEXT,market TEXT,odds NUMERIC(8,2),stake NUMERIC(14,2),potential_win NUMERIC(14,2),cashout_value NUMERIC(14,2),payout NUMERIC(14,2) DEFAULT 0,status VARCHAR(24) DEFAULT 'IN_PLAY',created_at TIMESTAMPTZ DEFAULT NOW(),settled_at TIMESTAMPTZ)`,
    `ALTER TABLE sports_bets ADD COLUMN IF NOT EXISTS ticket_id VARCHAR(64), ADD COLUMN IF NOT EXISTS bet_id VARCHAR(64), ADD COLUMN IF NOT EXISTS user_id VARCHAR(64), ADD COLUMN IF NOT EXISTS username VARCHAR(128), ADD COLUMN IF NOT EXISTS match_id VARCHAR(64), ADD COLUMN IF NOT EXISTS match_title TEXT, ADD COLUMN IF NOT EXISTS market TEXT, ADD COLUMN IF NOT EXISTS odds NUMERIC(8,2), ADD COLUMN IF NOT EXISTS stake NUMERIC(14,2), ADD COLUMN IF NOT EXISTS potential_win NUMERIC(14,2), ADD COLUMN IF NOT EXISTS cashout_value NUMERIC(14,2), ADD COLUMN IF NOT EXISTS payout NUMERIC(14,2) DEFAULT 0, ADD COLUMN IF NOT EXISTS status VARCHAR(24) DEFAULT 'IN_PLAY', ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW(), ADD COLUMN IF NOT EXISTS settled_at TIMESTAMPTZ`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_sports_ticket ON sports_bets (ticket_id) WHERE ticket_id IS NOT NULL`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS bonus_balance NUMERIC(14,2) DEFAULT 0, ADD COLUMN IF NOT EXISTS wager_requirement_left NUMERIC(14,2) DEFAULT 0, ADD COLUMN IF NOT EXISTS deposit_odds_left NUMERIC(14,2) DEFAULT 0, ADD COLUMN IF NOT EXISTS total_won NUMERIC(14,2) DEFAULT 0, ADD COLUMN IF NOT EXISTS total_wagered NUMERIC(14,2) DEFAULT 0, ADD COLUMN IF NOT EXISTS total_deposited NUMERIC(14,2) DEFAULT 0, ADD COLUMN IF NOT EXISTS referrer_id VARCHAR(64) DEFAULT '', ADD COLUMN IF NOT EXISTS referral_paid BOOLEAN DEFAULT FALSE, ADD COLUMN IF NOT EXISTS last_cashback_at TIMESTAMPTZ, ADD COLUMN IF NOT EXISTS last_spin_at TIMESTAMPTZ, ADD COLUMN IF NOT EXISTS cashback_settled_loss NUMERIC(14,2) DEFAULT 0, ADD COLUMN IF NOT EXISTS vip_claimed_tiers TEXT DEFAULT '', ADD COLUMN IF NOT EXISTS last_active_at TIMESTAMPTZ, ADD COLUMN IF NOT EXISTS withdraw_full_name VARCHAR(128) DEFAULT '', ADD COLUMN IF NOT EXISTS withdraw_telebirr VARCHAR(32) DEFAULT '', ADD COLUMN IF NOT EXISTS withdraw_cbe VARCHAR(32) DEFAULT '', ADD COLUMN IF NOT EXISTS mission_streak_days INTEGER DEFAULT 0, ADD COLUMN IF NOT EXISTS mission_last_day VARCHAR(16) DEFAULT ''`,
    `CREATE TABLE IF NOT EXISTS tournament_entries (tournament_id VARCHAR(48) NOT NULL,user_id VARCHAR(64) NOT NULL,username VARCHAR(128) DEFAULT '',points NUMERIC(14,2) DEFAULT 0,wagered NUMERIC(14,2) DEFAULT 0,bets_count INTEGER DEFAULT 0,updated_at TIMESTAMPTZ DEFAULT NOW(),PRIMARY KEY (tournament_id,user_id))`,
    `CREATE TABLE IF NOT EXISTS tournament_settlements (tournament_id VARCHAR(48) PRIMARY KEY,title VARCHAR(128) DEFAULT '',prize_pool NUMERIC(14,2) DEFAULT 0,winners_paid INTEGER DEFAULT 0,settled_by VARCHAR(64) DEFAULT 'Admin',winners_json TEXT DEFAULT '[]',settled_at TIMESTAMPTZ DEFAULT NOW())`,
    `CREATE TABLE IF NOT EXISTS daily_mission_progress (user_id VARCHAR(64) NOT NULL,day_key VARCHAR(16) NOT NULL,mission_id VARCHAR(40) NOT NULL,progress NUMERIC(14,2) DEFAULT 0,claimed BOOLEAN DEFAULT FALSE,updated_at TIMESTAMPTZ DEFAULT NOW(),PRIMARY KEY (user_id,day_key,mission_id))`,
    `CREATE TABLE IF NOT EXISTS payment_accounts (id SERIAL PRIMARY KEY,method VARCHAR(32) NOT NULL,account_name VARCHAR(120) NOT NULL,account_number VARCHAR(64) NOT NULL,owner_label VARCHAR(80) DEFAULT 'Owner',sms_agent_id INTEGER,is_active BOOLEAN DEFAULT TRUE,is_primary BOOLEAN DEFAULT FALSE,notes TEXT DEFAULT '',created_at TIMESTAMPTZ DEFAULT NOW())`,
    `CREATE TABLE IF NOT EXISTS owner_agent_ledger (id SERIAL PRIMARY KEY,entry_type VARCHAR(32) NOT NULL,method VARCHAR(32) DEFAULT 'Telebirr',agent_name VARCHAR(80) NOT NULL,account_id INTEGER,amount NUMERIC(14,2) NOT NULL,bank_ref VARCHAR(64),owner_balance_before NUMERIC(14,2) DEFAULT 0,owner_balance_after NUMERIC(14,2) DEFAULT 0,raw_sms TEXT DEFAULT '',notes TEXT DEFAULT '',actor VARCHAR(80) DEFAULT 'Admin',created_at TIMESTAMPTZ DEFAULT NOW())`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_owner_ledger_ref ON owner_agent_ledger (bank_ref) WHERE bank_ref IS NOT NULL AND bank_ref <> ''`,
    `ALTER TABLE transactions ADD COLUMN IF NOT EXISTS net_amount NUMERIC(14,2) DEFAULT 0, ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW(), ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW(), ADD COLUMN IF NOT EXISTS bank_txn_id VARCHAR(64), ADD COLUMN IF NOT EXISTS processed_by VARCHAR(64) DEFAULT '', ADD COLUMN IF NOT EXISTS agent_assigned VARCHAR(64) DEFAULT '', ADD COLUMN IF NOT EXISTS sender_account VARCHAR(128) DEFAULT '', ADD COLUMN IF NOT EXISTS recipient_name VARCHAR(120) DEFAULT '', ADD COLUMN IF NOT EXISTS remarks TEXT DEFAULT '', ADD COLUMN IF NOT EXISTS promo_code VARCHAR(64) DEFAULT '', ADD COLUMN IF NOT EXISTS target_account_id INTEGER, ADD COLUMN IF NOT EXISTS target_account_name VARCHAR(120) DEFAULT '', ADD COLUMN IF NOT EXISTS target_account_number VARCHAR(64) DEFAULT '', ADD COLUMN IF NOT EXISTS payout_ref VARCHAR(64) DEFAULT '', ADD COLUMN IF NOT EXISTS payout_verified BOOLEAN DEFAULT FALSE`,
    `ALTER TABLE transactions ALTER COLUMN method SET DEFAULT '', ALTER COLUMN method DROP NOT NULL`,
    `ALTER TABLE transactions ALTER COLUMN net_amount SET DEFAULT 0, ALTER COLUMN net_amount DROP NOT NULL`,
    `ALTER TABLE transactions ALTER COLUMN username SET DEFAULT '', ALTER COLUMN username DROP NOT NULL`,
    `ALTER TABLE universal_bets ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW(), ADD COLUMN IF NOT EXISTS flight_start TIMESTAMPTZ`,
    `ALTER TABLE casino_vault ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW()`,
    `INSERT INTO casino_vault (id,vault_balance) VALUES (1,200000.00) ON CONFLICT DO NOTHING`,
    `INSERT INTO system_settings (key,value) VALUES ('owner_wallet_balance','0') ON CONFLICT (key) DO NOTHING`,
    `ALTER TABLE transactions ALTER COLUMN bank_txn_id DROP DEFAULT`,
    `UPDATE transactions SET bank_txn_id=NULL WHERE bank_txn_id=''`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_txn_bank_ref ON transactions (bank_txn_id) WHERE bank_txn_id IS NOT NULL AND bank_txn_id <> ''`,
    `CREATE UNIQUE INDEX IF NOT EXISTS uq_promo_user_code ON promo_redemptions (user_id, code)`,
    `CREATE INDEX IF NOT EXISTS idx_promo_redemptions_created ON promo_redemptions (created_at DESC)`,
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
  for (const s of S) { try { await pool.query(s); } catch (e) { console.warn('schema step skipped:', e.message.slice(0, 120), '|', s.slice(0, 60)); } }
  try {
    const cntAcc = await pool.query('SELECT COUNT(*) n FROM payment_accounts');
    if (Number(cntAcc.rows[0]?.n || 0) === 0) {
      await pool.query(
        `INSERT INTO payment_accounts (method,account_name,account_number,owner_label,is_active,is_primary,notes)
         VALUES ('Telebirr','Aymen','0996910607','Owner',TRUE,TRUE,'Default Telebirr'),
                ('CBE','Aymen','1000562339427','Owner',TRUE,TRUE,'Default CBE')`
      );
    }
  } catch (e) { console.warn('seed payment_accounts:', e.message); }
  if (HAS_DB && !pool.isMockFallback) {
    try {
      const keepByTable = {
        sports_bets: new Set(['id', 'bet_id', 'ticket_id', 'user_id', 'username', 'match_id', 'match_title', 'market', 'odds', 'stake', 'potential_win', 'cashout_value', 'payout', 'status', 'created_at', 'settled_at']),
        transactions: new Set(['txn_id', 'user_id', 'type', 'amount'])
      };
      for (const [tbl, keep] of Object.entries(keepByTable)) {
        const cols = await pool.query(`SELECT column_name,is_nullable,column_default FROM information_schema.columns WHERE table_name=$1`, [tbl]);
        for (const c of cols.rows) {
          if (!keep.has(c.column_name) && c.is_nullable === 'NO' && c.column_default === null && /^[a-z_][a-z0-9_]*$/.test(c.column_name)) {
            await pool.query(`ALTER TABLE "${tbl}" ALTER COLUMN "${c.column_name}" DROP NOT NULL`).catch(() => {});
          }
        }
      }
    } catch (_) {}
  }
  try {
    const base = await pool.query(`INSERT INTO system_settings (key,value) VALUES ('rtp_baseline_70_v1','done') ON CONFLICT (key) DO NOTHING RETURNING key`);
    if (base.rowCount === 1) {
      for (const [k, v] of [['target_rtp', '0.70'], ['keno_rtp', '0.70'], ['buffalo_rtp', '0.70']]) {
        await pool.query(`INSERT INTO system_settings (key,value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=$2`, [k, v]);
      }
    }
  } catch (_) {}
  await smsVerifier.ensureSchemaAndToken();
}
async function hydrateKenoLimiterStats(resetIso) {
  try {
    const rolling24h = new Date(Date.now() - 24 * 3600 * 1000);
    const parsedReset = resetIso && !Number.isNaN(Date.parse(resetIso)) ? new Date(resetIso) : null;
    const cutoff = parsedReset && parsedReset > rolling24h ? parsedReset : rolling24h;
    const [uRes, rRes] = await Promise.all([
      pool.query(
        `SELECT game_name,COUNT(*) bets,COALESCE(SUM(bet_amount),0) wagered,COALESCE(SUM(payout),0) paid
         FROM universal_bets WHERE game_name IN ('KenoFast','ClassicKeno') AND status IN ('WON','LOST') AND created_at>=$1 GROUP BY game_name`,
        [cutoff]
      ).catch(() => ({ rows: [] })),
      pool.query(
        `SELECT game_name,COALESCE(SUM(total_bets),0) bets,COALESCE(SUM(total_wagered),0) wagered,COALESCE(SUM(total_payout),0) paid
         FROM game_12h_reports WHERE game_name IN ('KenoFast','ClassicKeno') AND COALESCE(period_start,period_end,created_at)>=$1 GROUP BY game_name`,
        [cutoff]
      ).catch(() => ({ rows: [] }))
    ]);
    kenoLimiter.hydrateStats([...uRes.rows, ...rRes.rows]);
  } catch (e) {
    console.warn('hydrateKenoLimiterStats:', e.message);
  }
}

async function loadSettings() {
  const norm = v => { const x = parseFloat(v); return x > 1 ? x / 100 : x; };
  if (ENV.TARGET_RTP) CONFIG.TARGET_RTP = norm(ENV.TARGET_RTP) || CONFIG.TARGET_RTP;
  if (ENV.KENO_RTP) CONFIG.KENO_RTP = normalizeKenoRtp(ENV.KENO_RTP) || CONFIG.KENO_RTP;
  if (ENV.BUFFALO_RTP) CONFIG.BUFFALO_RTP = norm(ENV.BUFFALO_RTP) || CONFIG.BUFFALO_RTP;
  try {
    const r = await pool.query('SELECT key,value FROM system_settings');
    r.rows.forEach(({ key, value }) => {
      if (key === 'target_rtp' && Number.isFinite(norm(value))) CONFIG.TARGET_RTP = norm(value);
      if (key === 'keno_rtp') { const kv = normalizeKenoRtp(value); if (kv !== null) CONFIG.KENO_RTP = kv; }
      if (key === 'keno_limiter_enabled') CONFIG.KENO_LIMITER_ENABLED = !['0', 'false', 'off', 'no'].includes(String(value || '').toLowerCase());
      if (key === 'keno_stats_reset_at') kenoStatsResetAt = String(value || '');
      if (key === 'buffalo_rtp' && Number.isFinite(norm(value))) CONFIG.BUFFALO_RTP = norm(value);
      if (key === 'vip_box_rtp') { const vr = normalizeVipBoxRtp(value); if (vr !== null) CONFIG.VIP_BOX_RTP = vr; }
      if (key === 'tournament_config' && typeof value === 'string' && value.trim()) {
        try { tournamentConfig = normalizeTournamentConfig(JSON.parse(value)); } catch (_) {}
      }
      if (key === 'agent_commission' && Number.isFinite(norm(value))) CONFIG.AGENT_COMMISSION = norm(value);
      if (key === 'welcome_bonus' && Number.isFinite(parseFloat(value))) CONFIG.WELCOME_BONUS = parseFloat(value);
      if (key === 'referral_bonus' && Number.isFinite(parseFloat(value))) CONFIG.REFERRAL_BONUS = parseFloat(value);
      if (key === 'wager_req_mult') { const v = parseFloat(value); if (Number.isFinite(v) && v >= 1 && v <= 100) CONFIG.WAGER_REQ_MULT = v; }
      if (key === 'first_dep_bonus_pct') { const v = parseFloat(value); if (Number.isFinite(v) && v >= 0 && v <= 200) CONFIG.FIRST_DEP_BONUS_PCT = v; }
      if (key === 'first_dep_bonus_min') { const v = parseFloat(value); if (Number.isFinite(v) && v >= 50) CONFIG.FIRST_DEP_BONUS_MIN = v; }
      if (key === 'min_wth') { const v = parseFloat(value); if (Number.isFinite(v) && v >= 10 && v <= 50000) CONFIG.MIN_WTH = v; }
      if (key === 'max_wth') { const v = parseFloat(value); if (Number.isFinite(v) && v >= 50 && v <= 1000000) CONFIG.MAX_WTH = v; }
      if (key === 'daily_wth_limit') { const v = parseFloat(value); if (Number.isFinite(v) && v >= 50 && v <= 5000000) CONFIG.DAILY_WTH_LIMIT = v; }
      if (key === 'withdrawals_enabled') CONFIG.WITHDRAWALS_ENABLED = !['0', 'false', 'off', 'no'].includes(String(value || '').toLowerCase());
      if (key === 'chat_enabled') CONFIG.CHAT_ENABLED = !['0', 'false', 'off', 'no'].includes(String(value || '').toLowerCase());
      if (key === 'chat_sender_names' && typeof value === 'string' && value.trim()) chatSenderPresets = sanitizeChatPresets(value);
      if (key === 'agent_pin_hash' && typeof value === 'string' && value.includes(':')) agentPinHash = value;
      if (key === 'owner_expense_pin_hash' && typeof value === 'string' && value.includes(':')) ownerExpensePinHash = value;
      if (key === 'cashback_percent') { const v = parseFloat(value); if (Number.isFinite(v) && v >= 1 && v <= 50) CASHBACK.percent = v; }
      if (key === 'cashback_min_loss') { const v = parseFloat(value); if (Number.isFinite(v) && v >= 10) CASHBACK.minLoss = v; }
    });
  } catch (e) { console.warn('settings not loaded:', e.message); }
  kenoLimiter.setConfig({ enabled: CONFIG.KENO_LIMITER_ENABLED, targetRtp: CONFIG.KENO_RTP });
  await hydrateKenoLimiterStats(kenoStatsResetAt);
  console.log(`Settings: RTP=${CONFIG.TARGET_RTP * 100}% (Keno ${CONFIG.KENO_RTP * 100}% limiter=${CONFIG.KENO_LIMITER_ENABLED ? 'ON' : 'OFF'}, Buffalo ${CONFIG.BUFFALO_RTP * 100}%) wd=${CONFIG.WITHDRAWALS_ENABLED ? `${CONFIG.MIN_WTH}-${CONFIG.MAX_WTH}/day ${CONFIG.DAILY_WTH_LIMIT}` : 'PAUSED'} commission=${CONFIG.AGENT_COMMISSION * 100}%`);
}

// Telegram notifications (player gets a message when a request is approved/rejected; admin chat gets new requests)
async function notify(chatId, text) {
  if (!HAS_BOT_TOKEN || typeof fetch !== 'function' || !/^\d+$/.test(String(chatId || ''))) return;
  try {
    await fetch(`https://api.telegram.org/bot${ENV.BOT_TOKEN}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: chatId, text }) });
  } catch (e) { console.warn('notify failed:', e.message); }
}
const notifyAdmins = text => ENV.ADMIN_CHAT_ID ? notify(ENV.ADMIN_CHAT_ID, text) : null;
const fmt = n => Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// ---- Unified payment gateway (Telebirr / CBE): uses external verify server when configured, or built-in SMS ledger as fallback
const AUTO_DEP_MAX = Number(ENV.AUTO_DEP_MAX || 2000);   // verified deposits above this wait for a cashier instead of auto-crediting
const DEFAULT_VERIFI_URL = 'https://verifiy-server.app.aletcloud.com/api/verify';
const VERIFI_URL = String(ENV.VERIFI_URL || DEFAULT_VERIFI_URL).trim();
const VERIFY_BASE_URL = VERIFI_URL.replace(/\/api\/verify\/?$/i, '');
const USE_EXTERNAL_VERIFI = ENV.USE_EXTERNAL_VERIFI === '1' || (ENV.USE_EXTERNAL_VERIFI !== '0' && Boolean(ENV.VERIFI_TOKEN));
const smsVerifier = createSmsVerifyService({
  pool,
  env: ENV,
  admin,
  h,
  onOutgoingSms: () => { processAutoPaidWithdrawals().catch(() => {}); }
});
async function verifyWithGateway(ref, amount, claimMeta = null) {
  if (USE_EXTERNAL_VERIFI) {
    if (!ENV.VERIFI_TOKEN) throw new Biz('Automatic verification is not available right now. Use "Send Deposit Request".', 503);
    const u = new URL(VERIFI_URL);
    u.searchParams.set('token', ENV.VERIFI_TOKEN); u.searchParams.set('ref', ref); u.searchParams.set('amount', String(amount));
    if (claimMeta?.username) u.searchParams.set('username', String(claimMeta.username));
    if (claimMeta?.txnId) u.searchParams.set('txn_id', String(claimMeta.txnId));
    const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 45000);
    try {
      const r = await fetch(u, { signal: ctl.signal }), text = await r.text();
      if (r.status === 401 || r.status === 403) {
        throw new Biz('Verification gateway rejected server token. Contact support or use "Send Deposit Request".', 503);
      }
      let body = {}; try { body = JSON.parse(text); } catch (e) {}
      return { ok: r.ok, body, raw: text.slice(0, 200) };
    } finally { clearTimeout(timer); }
  }
  const body = await smsVerifier.verifyPaymentDirect(ref, amount, '', claimMeta);
  return { ok: true, body, raw: '' };
}
async function verifyWithdrawalWithGateway({ txnId, method, amount, recipientAccount, customerName, ref, since, actor, readOnly = false }) {
  if (USE_EXTERNAL_VERIFI) {
    if (!ENV.VERIFI_TOKEN) throw new Biz('VERIFI_TOKEN is not configured for External Verify Server', 503);
    const ep = readOnly ? '/api/check-withdrawal' : '/api/verify-withdrawal';
    const u = new URL(`${VERIFY_BASE_URL}${ep}`);
    u.searchParams.set('token', ENV.VERIFI_TOKEN);
    if (amount !== undefined && amount !== null && Number.isFinite(Number(amount))) u.searchParams.set('amount', String(amount));
    if (txnId) {
      u.searchParams.set('withdrawal_id', String(txnId));
      u.searchParams.set('txn_id', String(txnId));
    }
    if (customerName) u.searchParams.set('name', String(customerName));
    if (ref) u.searchParams.set('ref', String(ref));
    if (method) u.searchParams.set('bank', String(method));
    if (recipientAccount) u.searchParams.set('account', String(recipientAccount));
    if (since) u.searchParams.set('since', String(since));
    const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 25000);
    try {
      const r = await fetch(u, { signal: ctl.signal }), text = await r.text();
      if (r.status === 401 || r.status === 403) {
        throw new Biz('Verification gateway rejected server token.', 503);
      }
      let body = {}; try { body = JSON.parse(text); } catch (e) {}
      const stRaw = String(body.status || '');
      const stLow = stRaw.toLowerCase();
      const isMatched = r.ok && (stLow === 'payout_verified' || stLow === 'verified' || (readOnly && stLow === 'found') || body.verified === true);
      return {
        matched: isMatched,
        status: stRaw || (r.ok ? 'Not_Found' : `HTTP_${r.status}`),
        bank: body.bank || method || '',
        ref: body.ref_no || body.ref || ref || '',
        amount: Number(body.amount ?? amount ?? 0),
        party: body.customer_name || body.party || '',
        recipientAccount: body.recipient_account || recipientAccount || '',
        agentId: body.agent_id || null,
        agentName: body.agent || body.agent_name || 'Owner',
        matchMode: body.match_mode || (ref ? 'ref' : 'name'),
        expected: body.expected,
        actual: body.actual,
        reason: body.message || body.reason || (isMatched ? '' : `Verify server returned ${stRaw || r.status}`)
      };
    } finally { clearTimeout(timer); }
  }
  return smsVerifier.matchWithdrawalSms({ txnId, method, amount, recipientAccount, customerName, ref, since, actor, readOnly });
}
const gatewayVerified = b => !!b && (String(b.status || '').toLowerCase() === 'verified' || b.verified === true);
const gatewayAmount = b => { const n = Number(b && (b.amount ?? (b.data && b.data.amount))); return Number.isFinite(n) && n > 0 ? n : null; };

const AUTO_WITHDRAWAL_POLL_MS = Math.max(200, Math.min(60000, Number(ENV.AUTO_WITHDRAWAL_POLL_MS || 20000) || 20000));
let autoWithdrawalBusy = false;
async function processAutoPaidWithdrawals() {
  if (!schemaReady || autoWithdrawalBusy) return 0;
  if (USE_EXTERNAL_VERIFI && !ENV.VERIFI_TOKEN) return 0;
  autoWithdrawalBusy = true;
  let paidCount = 0;
  try {
    const pendingRes = await pool.query(
      `SELECT txn_id,user_id,method,amount,sender_account,recipient_name,payout_ref,created_at FROM transactions WHERE type='WITHDRAWAL' AND status='PENDING' ORDER BY created_at ASC LIMIT 25`
    );
    for (const row of pendingRes.rows) {
      try {
        const fd = await checkUserFirstDeposit(pool, row.user_id);
        if (!fd.ok) continue;
        const customerName = await resolveWithdrawalCustomerName(row.user_id, '', row);
        const matched = await verifyWithdrawalWithGateway({
          txnId: row.txn_id,
          method: row.method,
          amount: row.amount,
          recipientAccount: row.sender_account,
          customerName,
          ref: row.payout_ref || '',
          since: USE_EXTERNAL_VERIFI && row.created_at ? new Date(row.created_at).toISOString() : '',
          actor: 'AutoVerify',
          readOnly: false
        });
        const confirmed = Boolean(matched?.matched);
        if (!confirmed) continue;

        const upd = await pool.query(
          `UPDATE transactions SET status='APPROVED',remarks=$1,processed_by='AutoVerify',payout_ref=COALESCE(NULLIF($2,''),payout_ref),payout_verified=TRUE,agent_assigned=COALESCE(NULLIF($3,''),agent_assigned),updated_at=NOW() WHERE txn_id=$4 AND type='WITHDRAWAL' AND status='PENDING' RETURNING user_id,amount,method`,
          [
            `Auto-paid via ${matched.bank || row.method} (${matched.ref || 'Verified'})`,
            matched.ref || '',
            matched.agentName || '',
            row.txn_id
          ]
        );
        if (upd.rowCount === 1) {
          paidCount++;
          cacheInvalidate('admin:dashboard');
          await pool.query(
            `INSERT INTO admin_actions (actor,action,detail,ip) VALUES ($1,$2,$3,$4)`,
            ['AutoVerify', 'auto-approve-withdrawal', `${row.txn_id} ref=${matched.ref || ''} (${matched.agentName || 'Owner'})`, 'auto-poller']
          ).catch(() => {});
          notify(row.user_id, `Your withdrawal of ${fmt(row.amount)} ETB was automatically paid out via ${row.method}.`);
        }
      } catch (e) {
        if (e?.status !== 503) console.warn('auto-withdrawal verify:', row.txn_id, e.message);
      }
    }
  } catch (e) {
    console.warn('auto-withdrawal poll:', e.message);
  } finally {
    autoWithdrawalBusy = false;
  }
  return paidCount;
}

async function loadActivePaymentAccounts() {
  return cache.getOrLoad('public:accounts', 10000, async () => {
    const r = await pool.query(`SELECT id,method,account_name,account_number,owner_label,sms_agent_id,is_active,is_primary FROM payment_accounts WHERE is_active=TRUE ORDER BY is_primary DESC, id ASC`).catch(() => ({ rows: [] }));
    const list = r.rows.map(a => ({
      id: a.id,
      method: a.method,
      accountName: a.account_name,
      accountNumber: a.account_number,
      ownerLabel: a.owner_label || 'Owner',
      smsAgentId: a.sms_agent_id || null,
      isPrimary: Boolean(a.is_primary)
    }));
    const primaryTelebirr = list.find(a => a.method === 'Telebirr') || { id: null, method: 'Telebirr', accountName: 'Aymen', accountNumber: '0996910607', ownerLabel: 'Owner', isPrimary: true };
    const primaryCBE = list.find(a => a.method === 'CBE') || { id: null, method: 'CBE', accountName: 'Aymen', accountNumber: '1000562339427', ownerLabel: 'Owner', isPrimary: true };
    return { list, primaryTelebirr, primaryCBE };
  });
}

// ---------------------------------------------------------------- static frontend + modular games + sportsbook + telegram bot
app.get('/', (_q, res) => res.sendFile(path.join(__dirname, 'homepage.html'), { maxAge: 60 * 1000 }));
app.get(['/admin', '/betadmin', '/betadmin.html', '/agent', '/agent-admin'], (_q, res) => res.sendFile(path.join(__dirname, 'betadmin.html'), { maxAge: 60 * 1000 }));
app.get(['/broadcast', '/broadcast.html'], (_q, res) => res.sendFile(path.join(__dirname, 'broadcast.html'), { maxAge: 60 * 1000 }));
app.get('/homepage.html', (_q, res) => res.sendFile(path.join(__dirname, 'homepage.html'), { maxAge: 60 * 1000 }));
app.get('/game-bridge.js', (_q, res) => res.sendFile(path.join(__dirname, 'game-bridge.js'), { maxAge: 300 * 1000 }));
app.get('/demo-players.js', (_q, res) => res.sendFile(path.join(__dirname, 'lib', 'demo-players.js'), { maxAge: 300 * 1000 }));
app.get('/terms-view.js', (_q, res) => res.sendFile(path.join(__dirname, 'lib', 'terms-content.js'), { maxAge: 300 * 1000 }));
app.get('/startup-modals.js', (_q, res) => res.sendFile(path.join(__dirname, 'lib', 'startup-modals.js'), { maxAge: 300 * 1000 }));
app.use('/assets', express.static(path.join(__dirname, 'public', 'assets'), { maxAge: '7d' }));

// ---------------------------------------------------------------- public
app.get('/api/ping', (_q, res) => res.json({ status: 'OK', timestamp: Date.now() }));
app.get('/api/heartbeat', (_q, res) => res.json({ status: 'ALIVE' }));
app.get('/api/public/config', h(async (_q, res) => {
  const accs = await loadActivePaymentAccounts();
  res.json({
    success: true,
    welcomeBonus: CONFIG.WELCOME_BONUS,
    referralBonus: CONFIG.REFERRAL_BONUS,
    wagerReqMult: CONFIG.WAGER_REQ_MULT,
    depositOddReq: CONFIG.DEPOSIT_ODD_REQ,
    depositWagerMult: CONFIG.DEPOSIT_ODD_REQ,
    firstDepBonusMin: CONFIG.FIRST_DEP_BONUS_MIN,
    firstDepBonusPct: CONFIG.FIRST_DEP_BONUS_PCT,
    cashbackPercent: CASHBACK.percent,
    cashbackMinLoss: CASHBACK.minLoss,
    minBet: CONFIG.MIN_BET,
    maxBet: CONFIG.MAX_BET,
    minDep: CONFIG.MIN_DEP,
    maxDep: CONFIG.MAX_DEP,
    minWth: CONFIG.MIN_WTH,
    maxWth: CONFIG.MAX_WTH,
    dailyWthLimit: CONFIG.DAILY_WTH_LIMIT,
    withdrawalsEnabled: CONFIG.WITHDRAWALS_ENABLED,
    chatEnabled: Boolean(CONFIG.CHAT_ENABLED),
    vipBoxRtp: r2(CONFIG.VIP_BOX_RTP * 100),
    botUsername: ENV.BOT_USERNAME || 'Hulubetethbot',
    paymentAccounts: accs.list,
    primaryAccounts: {
      Telebirr: accs.primaryTelebirr,
      CBE: accs.primaryCBE
    }
  });
}));
app.get('/api/cashier/payment-accounts', h(async (_q, res) => {
  const accs = await loadActivePaymentAccounts();
  res.json({ success: true, accounts: accs.list, primaryAccounts: { Telebirr: accs.primaryTelebirr, CBE: accs.primaryCBE } });
}));
smsVerifier.mountRoutes(app);

app.get('/api/agents', h(async (_q, res) => {
  const agents = await cache.getOrLoad('agents:list', 60000, async () => {
    const r = await pool.query('SELECT telegram_username FROM agents');
    return r.rows;
  });
  res.json({ success: true, agents });
}));
app.get('/api/user/history', userAuth, limit('uhist', 120, 60e3), h(async (req, res) => {
  const uid = req.tg.id;
  const period = normalizePeriod(req.query.period, 'all');
  const maxAgeHoursRaw = parseInt(req.query.maxAgeHours || '0', 10);
  const maxAgeHours = Number.isFinite(maxAgeHoursRaw) && maxAgeHoursRaw > 0 ? Math.min(720, maxAgeHoursRaw) : 0;
  const curKeno = kenoCycleState(Date.now());
  const kenoSettledNow = curKeno.cycleSec >= 79 ? 1 : 0;
  const payload = await cache.getOrLoad(`userhist:${uid}:${period}:h${maxAgeHours}:k${curKeno.roundId}_${kenoSettledNow}`, 15000, async () => {
    const baseMs = periodCutoffMs(period);
    const hoursMs = maxAgeHours > 0 ? (Date.now() - maxAgeHours * 3600 * 1000) : 0;
    const cutoff = new Date(Math.max(baseMs, hoursMs));
    const [casinoRes, sportsRes] = await Promise.all([
      pool.query(
        `SELECT bet_id,game_name,bet_amount,multiplier,payout,status,game_data,created_at FROM universal_bets WHERE user_id=$1 AND status<>'IN_FLIGHT' AND created_at>=$2 ORDER BY created_at DESC LIMIT 60`,
        [uid, cutoff]
      ).catch(() => ({ rows: [] })),
      pool.query(
        `SELECT COALESCE(ticket_id,bet_id) AS bet_id,match_title,market,odds,stake,payout,status,created_at FROM sports_bets WHERE user_id=$1 AND status<>'IN_PLAY' AND created_at>=$2 ORDER BY created_at DESC LIMIT 30`,
        [uid, cutoff]
      ).catch(() => ({ rows: [] }))
    ]);

    const nowMs = Date.now();
    const casinoItems = casinoRes.rows.reduce((acc, b) => {
      const gd = parseJson(b.game_data);
      const bTime = new Date(b.created_at).getTime();
      if ((b.game_name === 'KenoFast' || b.game_name === 'ClassicKeno') && !kenoSettledNow) {
        const rid = Number(gd.roundId);
        if (Number.isFinite(rid) && rid >= curKeno.roundId && (nowMs - bTime) < 180000) {
          return acc;
        }
      }
      const amount = num(b.bet_amount);
      const win = num(b.payout);
      acc.push({
        betId: b.bet_id,
        roundId: gd.roundId || b.bet_id,
        game: b.game_name,
        betAmount: amount,
        amount,
        multiplier: num(b.multiplier),
        payout: win,
        win,
        status: b.status,
        createdAt: b.created_at,
        time: bTime,
        picks: Array.isArray(gd.picks) ? gd.picks : undefined,
        drawnNumbers: Array.isArray(gd.drawnNumbers) ? gd.drawnNumbers : undefined,
        hits: gd.hits !== undefined ? Number(gd.hits) : undefined
      });
      return acc;
    }, []);

    const sportsItems = sportsRes.rows.map(s => {
      const amount = num(s.stake);
      const win = num(s.payout);
      return {
        betId: s.bet_id,
        roundId: s.bet_id,
        game: 'Sportsbook',
        matchTitle: s.match_title,
        market: s.market,
        betAmount: amount,
        amount,
        multiplier: num(s.odds),
        payout: win,
        win,
        status: s.status,
        createdAt: s.created_at,
        time: new Date(s.created_at).getTime()
      };
    });

    const combined = [...casinoItems, ...sportsItems].sort((a, b) => b.time - a.time);
    const summary = buildUserHistorySummary(combined);
    return {
      success: true,
      period,
      summary,
      history: combined.slice(0, 40)
    };
  });
  res.json(payload);
}));

// ---- Bonuses & Live Chat ----
app.get('/api/bonus/status', userAuth, limit('bonusstat', 240, 60e3), h(async (req, res) => {
  const uid = req.tg.id;
  const [ur, pwRes] = await Promise.all([
    pool.query(
      `SELECT balance,bonus_balance,wager_requirement_left,total_deposited,deposit_odds_left,total_wagered,total_won,cashback_settled_loss,last_spin_at,first_deposit_completed,
              (SELECT COUNT(*)::int FROM users r WHERE r.referrer_id=$1) AS referral_count
       FROM users WHERE user_id=$1`,
      [uid]
    ),
    pool.query(
      `SELECT COUNT(*) n FROM transactions WHERE user_id=$1 AND type='WITHDRAWAL' AND status='PENDING'`,
      [uid]
    )
  ]);
  if (!ur.rows.length) throw new Biz('User not found', 404);
  const u = ur.rows[0];
  const pendingWdCount = Number(pwRes.rows[0]?.n || 0);
  const wInfo = computeWithdrawableBalance({
    balance: u.balance,
    bonusBalance: u.bonus_balance,
    wagerRequirementLeft: u.wager_requirement_left,
    totalDeposited: u.total_deposited,
    depositOddsLeft: u.deposit_odds_left,
    firstDepositCompleted: u.first_deposit_completed,
    depositOddReq: CONFIG.DEPOSIT_ODD_REQ
  });
  res.json({
    success: true,
    balance: num(u.balance),
    bonusBalance: num(u.bonus_balance),
    lockedBonusBalance: wInfo.lockedBonus,
    withdrawableBalance: wInfo.withdrawableBalance,
    totalDeposited: num(u.total_deposited),
    totalWagered: num(u.total_wagered),
    wagerRequirementLeft: num(u.wager_requirement_left),
    wagerReqMult: CONFIG.WAGER_REQ_MULT,
    depositOddReq: wInfo.depositOddReq,
    depositOddsLeft: wInfo.depositOddsLeft,
    depositWagerMult: wInfo.depositOddReq,
    depositWagerLeft: wInfo.depositOddsLeft,
    firstDepositCompleted: u.first_deposit_completed,
    firstDepBonusMin: CONFIG.FIRST_DEP_BONUS_MIN,
    firstDepBonusPct: CONFIG.FIRST_DEP_BONUS_PCT,
    welcomeBonus: CONFIG.WELCOME_BONUS,
    referralBonus: CONFIG.REFERRAL_BONUS,
    referralCount: Number(u.referral_count || 0),
    pendingWithdrawalCount: pendingWdCount,
    vip: (() => evaluateVipStatus({
      totalWagered: u.total_wagered,
      claimedTiers: u.vip_claimed_tiers,
      baseCashbackPercent: CASHBACK.percent
    }))(),
    cashback: computeClaimableCashback({
      totalWagered: u.total_wagered,
      totalWon: u.total_won,
      settledLoss: u.cashback_settled_loss,
      percent: evaluateVipStatus({ totalWagered: u.total_wagered, claimedTiers: u.vip_claimed_tiers, baseCashbackPercent: CASHBACK.percent }).cashbackPercent,
      minLoss: CASHBACK.minLoss
    }),
    spin: {
      ...getSpinAvailability(u.last_spin_at),
      slices: SPIN_SLICES.map(s => ({ label: s.label, amount: s.amount }))
    }
  });
}));

app.post('/api/bonus/claim-vip-reward', userAuth, limit('vipreward', 20, 60e3), h(async (req, res) => {
  const uid = req.tg.id;
  const out = await tx(async c => {
    const u = await lockUser(c, uid);
    const claim = claimUnlockedVipRewards({
      totalWagered: u.total_wagered,
      claimedTiers: u.vip_claimed_tiers
    });
    if (!claim.ok) throw new Biz(claim.reason, 400);
    const amt = claim.amount;
    const wr = r2(amt * CONFIG.WAGER_REQ_MULT);
    const before = num(u.balance);
    const after = r2(before + amt);
    const id = newId('VIP');
    await c.query(
      `UPDATE users SET balance=$1,bonus_balance=bonus_balance+$2,wager_requirement_left=wager_requirement_left+$3,vip_claimed_tiers=$4 WHERE user_id=$5`,
      [after, amt, wr, claim.updatedClaimedCsv, uid]
    );
    await c.query(
      `INSERT INTO transactions (txn_id,user_id,type,method,amount,net_amount,status,remarks,processed_by) VALUES ($1,$2,'BONUS','VIPReward',$3,$3,'APPROVED',$4,'AUTO')`,
      [id, uid, amt, `VIP Rank Up: ${claim.newlyClaimedTiers.join(', ')} (${CONFIG.WAGER_REQ_MULT}x wager)`]
    );
    await audit(c, uid, 'VIP_REWARD', amt, before, after, id);
    return {
      amt,
      wr,
      after,
      newlyClaimedTiers: claim.newlyClaimedTiers,
      vip: evaluateVipStatus({
        totalWagered: u.total_wagered,
        claimedTiers: claim.updatedClaimedCsv,
        baseCashbackPercent: CASHBACK.percent
      })
    };
  });
  vaultAdd({ bonus: out.amt });
  cacheInvalidate('admin:dashboard');
  res.json({
    success: true,
    amount: out.amt,
    wagerAdded: out.wr,
    newBalance: out.after,
    newlyClaimedTiers: out.newlyClaimedTiers,
    vip: out.vip,
    message: `Claimed +${out.amt.toFixed(2)} ETB VIP Rank Bonus (${out.newlyClaimedTiers.join(', ')})!`
  });
}));

app.post('/api/bonus/lucky-spin', userAuth, limit('spin', 20, 60e3), h(async (req, res) => {
  const uid = req.tg.id;
  const out = await tx(async c => {
    const u = await lockUser(c, uid);
    const avail = getSpinAvailability(u.last_spin_at);
    if (!avail.canSpin) {
      throw new Biz('Daily Lucky Spin already claimed. Come back after 24h cooldown.', 429);
    }
    const prize = rollSpinPrize();
    const before = num(u.balance);
    const after = r2(before + prize.amount);
    const wagerAdded = prize.amount > 0 ? r2(prize.amount * CONFIG.WAGER_REQ_MULT) : 0;

    if (prize.amount > 0) {
      await c.query(
        `UPDATE users SET last_spin_at=NOW(),balance=$1,bonus_balance=bonus_balance+$2,wager_requirement_left=wager_requirement_left+$3 WHERE user_id=$4`,
        [after, prize.amount, wagerAdded, uid]
      );
      const id = newId('SPN');
      await c.query(
        `INSERT INTO transactions (txn_id,user_id,type,method,amount,net_amount,status,remarks,processed_by) VALUES ($1,$2,'BONUS','LuckySpin',$3,$3,'APPROVED','Daily Lucky Spin','AUTO')`,
        [id, uid, prize.amount]
      );
      await audit(c, uid, 'LUCKY_SPIN', prize.amount, before, after, id);
    } else {
      await c.query(`UPDATE users SET last_spin_at=NOW() WHERE user_id=$1`, [uid]);
    }
    return { prize, after, wagerAdded, nextSpinAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString() };
  });

  if (out.prize.amount > 0) vaultAdd({ bonus: out.prize.amount });
  res.json({
    success: true,
    sliceIndex: out.prize.sliceIndex,
    amount: out.prize.amount,
    label: out.prize.label,
    newBalance: out.after,
    wagerAdded: out.wagerAdded,
    nextSpinAt: out.nextSpinAt
  });
}));

// ---- Engagement Hooks (Tournament & Daily Missions removed; VIP Mystery Box remains active) ----
async function recordBetEngagement() {}
async function recordBetCancelEngagement() {}
async function recordDepositEngagement() {}

app.get('/api/tournament/state', (_req, res) => {
  res.status(410).json({ success: false, message: '25K Grand Wager Tournament & Leaderboard have been removed.' });
});

app.get('/api/missions/status', userAuth, (_req, res) => {
  res.status(410).json({ success: false, message: 'Daily Missions have been removed.' });
});

app.post('/api/missions/claim', userAuth, (_req, res) => {
  res.status(410).json({ success: false, message: 'Daily Missions have been removed.' });
});

app.post('/api/bonus/vip-box', userAuth, limit('vipbox', 45, 60e3), h(async (req, res) => {
  const uid = req.tg.id;
  const tierCost = Number(req.body?.tierCost || 25);
  if (!VIP_BOX_TIERS[tierCost]) throw new Biz('Choose a valid VIP Box tier: 25, 50, or 100 ETB', 400);

  const out = await tx(async c => {
    const u = await lockUser(c, uid);
    const bal = num(u.balance);
    if (bal < tierCost) throw new Biz(`Insufficient balance (need ${tierCost} ETB)`, 400);

    const outcome = rollVipBoxOutcome({ tierCost, targetRtp: CONFIG.VIP_BOX_RTP });
    const payout = Math.min(r2(outcome.payout), CONFIG.MAX_PAYOUT);
    const multiplier = r2(payout / tierCost);
    const profit = r2(tierCost - payout);
    const newBal = r2(bal - tierCost + payout);
    const betId = newId('VBOX');
    const prog = computeBetProgress({
      bonusBalance: u.bonus_balance,
      wagerRequirementLeft: u.wager_requirement_left,
      totalDeposited: u.total_deposited,
      firstDepositCompleted: u.first_deposit_completed,
      depositOddsLeft: u.deposit_odds_left,
      wager: tierCost,
      oddDelta: Math.max(1, multiplier)
    });

    await c.query(
      `UPDATE users SET balance=$1,total_wagered=total_wagered+$2,total_won=total_won+$3,
       bonus_balance=$4,wager_requirement_left=$5,deposit_odds_left=$6,last_active_at=NOW() WHERE user_id=$7`,
      [newBal, tierCost, payout, prog.newBonusBalance, prog.newWagerRequirementLeft, prog.newDepositOddsLeft, uid]
    );
    await c.query(
      `INSERT INTO universal_bets (bet_id,game_name,user_id,username,bet_amount,rng_roll,tier_applied,multiplier,payout,house_profit,status,game_data)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [
        betId, 'VipMysteryBox', uid, u.telegram_username, tierCost,
        outcome.sliceIndex, outcome.tierName, multiplier, payout, profit,
        payout > 0 ? 'WON' : 'LOST',
        JSON.stringify({ tierCost, sliceIndex: outcome.sliceIndex, label: outcome.label })
      ]
    );
    await audit(c, uid, payout > 0 ? 'WIN' : 'BET_LOSS', payout > 0 ? payout : tierCost, bal, newBal, betId);
    return { betId, outcome, payout, multiplier, profit, newBal, uname: u.telegram_username };
  });

  vaultAdd({ bal: out.profit, wagered: tierCost, payouts: out.payout, profit: out.profit });
  await recordBetEngagement({ userId: uid, username: out.uname, gameName: 'VipMysteryBox', wager: tierCost, betsCount: 1 });
  cacheInvalidate(`userhist:${uid}:`);
  if (out.payout >= 500) {
    cacheInvalidate('feed:');
    io.emit('live_win', { user: mask(out.uname), game: 'VipMysteryBox', win: out.payout });
  }
  res.json({
    success: true,
    betId: out.betId,
    tierCost,
    tierName: out.outcome.tierName,
    sliceIndex: out.outcome.sliceIndex,
    label: out.outcome.label,
    multiplier: out.multiplier,
    payout: out.payout,
    newBalance: out.newBal,
    slices: out.outcome.slices.map(s => ({ label: s.label, payout: s.payout, color: s.color }))
  });
}));

app.post('/api/bonus/claim-cashback', userAuth, limit('claimcb', 15, 60e3), h(async (req, res) => {
  const uid = req.tg.id;
  const out = await tx(async c => {
    const u = await lockUser(c, uid);
    const vip = evaluateVipStatus({
      totalWagered: u.total_wagered,
      claimedTiers: u.vip_claimed_tiers,
      baseCashbackPercent: CASHBACK.percent
    });
    const calc = computeClaimableCashback({
      totalWagered: u.total_wagered,
      totalWon: u.total_won,
      settledLoss: u.cashback_settled_loss,
      percent: vip.cashbackPercent,
      minLoss: CASHBACK.minLoss
    });
    if (!calc.eligible || calc.cashbackAmount <= 0) {
      const need = r2(Math.max(0, calc.minLoss - calc.unclaimedLoss));
      throw new Biz(`Need ${need.toFixed(2)} ETB more net loss to reach minimum ${calc.minLoss} ETB cashback threshold.`);
    }
    const cb = calc.cashbackAmount;
    const wr = r2(cb * CONFIG.WAGER_REQ_MULT);
    const before = num(u.balance);
    const after = r2(before + cb);
    const id = newId('CB');
    await c.query(
      `UPDATE users SET balance=$1,bonus_balance=bonus_balance+$2,wager_requirement_left=wager_requirement_left+$3,cashback_settled_loss=$4,last_cashback_at=NOW() WHERE user_id=$5`,
      [after, cb, wr, calc.totalNetLoss, uid]
    );
    await c.query(
      `INSERT INTO transactions (txn_id,user_id,type,method,amount,net_amount,status,remarks,processed_by) VALUES ($1,$2,'BONUS','Cashback',$3,$3,'APPROVED',$4,'SELF_CLAIM')`,
      [id, uid, cb, `${calc.percent}% ${vip.tier} cashback claim (${CONFIG.WAGER_REQ_MULT}x wager)`]
    );
    await audit(c, uid, 'CASHBACK_CLAIM', cb, before, after, id);
    return { cb, wr, after, unclaimedCleared: calc.unclaimedLoss };
  });

  vaultAdd({ bonus: out.cb });
  res.json({
    success: true,
    cashbackAmount: out.cb,
    wagerAdded: out.wr,
    newBalance: out.after,
    unclaimedLossCleared: out.unclaimedCleared,
    message: `+${out.cb.toFixed(2)} ETB bonus added (${CONFIG.WAGER_REQ_MULT}x wagering applies)`
  });
}));

async function hydrateChatBuffer() {
  try {
    await pool.query(`DELETE FROM chat_messages WHERE created_at < NOW() - INTERVAL '10 minutes'`).catch(() => {});
    const r = await pool.query(`SELECT id,user_id,username,message,created_at FROM chat_messages WHERE created_at >= NOW() - INTERVAL '10 minutes' ORDER BY id DESC LIMIT 60`);
    chatBuffer.seed(r.rows.reverse().map(m => ({
      id: m.id,
      userId: m.user_id,
      username: m.username || 'Player',
      message: m.message,
      createdAt: m.created_at
    })));
  } catch (_) {}
}

setInterval(() => {
  if (!schemaReady) return;
  chatBuffer.pruneExpired();
  pool.query(`DELETE FROM chat_messages WHERE created_at < NOW() - INTERVAL '10 minutes'`).catch(() => {});
}, 30000).unref();

function getOptionalViewerId(req) {
  try {
    const raw = req.headers['x-telegram-init-data'] || req.query.initData || '';
    if (!raw || typeof parseInitData !== 'function') return null;
    const tg = parseInitData(raw);
    return tg?.id ? String(tg.id) : null;
  } catch (_) {
    return null;
  }
}

async function loadActiveRainDrops(viewerId = null) {
  const r = await pool.query(
    `SELECT rain_id,amount_per_winner,max_winners,claimed_count,note,created_by,slot_key,status,expires_at,created_at FROM chat_rain_drops WHERE status='ACTIVE' AND expires_at > NOW() ORDER BY created_at DESC LIMIT 5`
  ).catch(() => ({ rows: [] }));
  let claimedSet = new Set();
  if (viewerId && r.rows.length) {
    const cl = await pool.query(`SELECT rain_id FROM chat_rain_claims WHERE user_id=$1`, [String(viewerId)]).catch(() => ({ rows: [] }));
    claimedSet = new Set(cl.rows.map(x => String(x.rain_id)));
  }
  return r.rows
    .map(row => formatRainDrop(row, { userClaimed: claimedSet.has(String(row.rain_id)) }))
    .filter(d => d && d.isActive);
}

async function createChatRainDrop({ amountPerWinner, maxWinners, durationMinutes, note, createdBy = 'Admin', slotKey = '' }) {
  const parsed = validateRainInput({ amountPerWinner, maxWinners, durationMinutes, note });
  if (!parsed.ok) throw new Biz(parsed.error, 400);
  const d = parsed.data;
  const rainId = newId('RAIN');
  const expiresAt = new Date(Date.now() + d.durationMinutes * 60 * 1000);
  const ins = await pool.query(
    `INSERT INTO chat_rain_drops (rain_id,amount_per_winner,max_winners,claimed_count,note,created_by,slot_key,status,expires_at)
     VALUES ($1,$2,$3,0,$4,$5,$6,'ACTIVE',$7) RETURNING *`,
    [rainId, d.amountPerWinner, d.maxWinners, d.note, String(createdBy || 'Admin').slice(0, 64), String(slotKey || '').slice(0, 32), expiresAt]
  );
  const row = ins.rows[0] || {
    rain_id: rainId, amount_per_winner: d.amountPerWinner, max_winners: d.maxWinners,
    claimed_count: 0, note: d.note, created_by: createdBy, slot_key: slotKey, status: 'ACTIVE',
    expires_at: expiresAt, created_at: new Date()
  };
  const dto = formatRainDrop(row);
  io.emit('chat:rain', dto);
  return dto;
}

app.get('/api/chat/messages', limit('chatread', 120, 60e3), h(async (req, res) => {
  if (!chatBuffer.isHydrated()) await hydrateChatBuffer();
  const viewerId = getOptionalViewerId(req);
  const activeRains = await loadActiveRainDrops(viewerId);
  res.json({ success: true, chatEnabled: Boolean(CONFIG.CHAT_ENABLED), messages: chatBuffer.list(), activeRains });
}));

app.post('/api/chat/send', userAuth, limit('chat', 15, 60e3), h(async (req, res) => {
  if (!CONFIG.CHAT_ENABLED) throw new Biz('Live Community Chat is currently closed by Admin.', 403);
  const msgCheck = sanitizeChatMessage(req.body?.message);
  if (!msgCheck.ok) throw new Biz(msgCheck.error);
  const clean = msgCheck.value;
  const uname = req.tg.name || (req.tg.username ? '@' + req.tg.username : mask(req.tg.id));
  const r = await pool.query(
    `INSERT INTO chat_messages (user_id,username,message) VALUES ($1,$2,$3) RETURNING id,user_id,username,message,created_at`,
    [req.tg.id, uname.slice(0, 48), clean]
  );
  chatSendCount += 1;
  if (chatSendCount % 10 === 0) {
    pool.query(`DELETE FROM chat_messages WHERE created_at < NOW() - INTERVAL '10 minutes' OR id NOT IN (SELECT id FROM chat_messages ORDER BY id DESC LIMIT 120)`).catch(() => {});
  }
  const row = r.rows[0] || { id: Date.now(), user_id: req.tg.id, username: uname, message: clean, created_at: new Date() };
  const msgObj = {
    id: row.id,
    userId: row.user_id,
    username: row.username,
    message: row.message,
    createdAt: row.created_at
  };
  chatBuffer.push(msgObj);
  io.emit('chat:msg', msgObj);
  res.json({ success: true, msg: msgObj });
}));

app.post('/api/chat/rain/claim', userAuth, limit('rainclaim', 25, 60e3), h(async (req, res) => {
  const rainId = String(req.body?.rainId || '').trim().slice(0, 64);
  if (!rainId) throw new Biz('Rain drop ID is required');
  const uid = req.tg.id;

  const out = await tx(async c => {
    const dRes = await c.query(`SELECT * FROM chat_rain_drops WHERE rain_id=$1 FOR UPDATE`, [rainId]);
    const drop = dRes.rows[0];
    if (!drop) throw new Biz('Rain Free Bet drop not found', 404);
    if (String(drop.status || '').toUpperCase() !== 'ACTIVE') {
      throw new Biz('All spots for this Rain Free Bet have been claimed!', 409);
    }
    if (new Date(drop.expires_at).getTime() <= Date.now()) {
      await c.query(`UPDATE chat_rain_drops SET status='EXPIRED' WHERE rain_id=$1`, [rainId]).catch(() => {});
      throw new Biz('This Rain Free Bet drop has expired', 410);
    }
    const maxW = Math.max(1, Number(drop.max_winners));
    const curCount = Number(drop.claimed_count || 0);
    if (curCount >= maxW) {
      await c.query(`UPDATE chat_rain_drops SET status='FINISHED' WHERE rain_id=$1`, [rainId]).catch(() => {});
      throw new Biz('All spots for this Rain Free Bet have been claimed!', 409);
    }
    const dup = await c.query(`SELECT 1 FROM chat_rain_claims WHERE rain_id=$1 AND user_id=$2`, [rainId, uid]);
    if (dup.rows.length) {
      throw new Biz('You already claimed this Rain Free Bet!', 409);
    }

    const amt = r2(drop.amount_per_winner);
    const nextCount = curCount + 1;
    const nextStatus = nextCount >= maxW ? 'FINISHED' : 'ACTIVE';
    await c.query(`INSERT INTO chat_rain_claims (rain_id,user_id,amount) VALUES ($1,$2,$3)`, [rainId, uid, amt]);
    const updDropRes = await c.query(
      `UPDATE chat_rain_drops SET claimed_count=$1,status=$2 WHERE rain_id=$3 RETURNING *`,
      [nextCount, nextStatus, rainId]
    );

    const u = await lockUser(c, uid);
    const before = num(u.balance);
    const after = r2(before + amt);
    const wr = r2(amt * CONFIG.WAGER_REQ_MULT);
    const txnId = newId('RNB');
    await c.query(
      `UPDATE users SET balance=$1,bonus_balance=bonus_balance+$2,wager_requirement_left=wager_requirement_left+$3 WHERE user_id=$4`,
      [after, amt, wr, uid]
    );
    await c.query(
      `INSERT INTO transactions (txn_id,user_id,type,method,amount,net_amount,status,remarks,processed_by) VALUES ($1,$2,'BONUS','ChatRain',$3,$3,'APPROVED',$4,'AUTO')`,
      [txnId, uid, amt, `Chat Rain ${rainId} (${CONFIG.WAGER_REQ_MULT}x wager)`]
    );
    await audit(c, uid, 'CHAT_RAIN', amt, before, after, txnId);

    const updatedDrop = updDropRes.rows[0] || { ...drop, claimed_count: nextCount, status: nextStatus };
    return { amt, wr, after, updatedDrop };
  });

  vaultAdd({ bonus: out.amt });
  cacheInvalidate('admin:dashboard');
  const publicDto = formatRainDrop(out.updatedDrop, { userClaimed: false });
  io.emit('chat:rain_update', publicDto);
  res.json({
    success: true,
    amount: out.amt,
    wagerAdded: out.wr,
    newBalance: out.after,
    rain: formatRainDrop(out.updatedDrop, { userClaimed: true }),
    message: `Claimed +${out.amt.toFixed(2)} ETB Rain Free Bet! (${CONFIG.WAGER_REQ_MULT}x wagering applies)`
  });
}));

app.get('/api/admin/chat/rain', admin, h(async (_req, res) => {
  const r = await pool.query(`SELECT * FROM chat_rain_drops ORDER BY created_at DESC LIMIT 20`).catch(() => ({ rows: [] }));
  res.json({
    success: true,
    rains: r.rows.map(row => formatRainDrop(row))
  });
}));

app.post('/api/admin/chat/rain', admin, h(async (req, res) => {
  const rain = await createChatRainDrop({
    amountPerWinner: req.body?.amountPerWinner,
    maxWinners: req.body?.maxWinners,
    durationMinutes: req.body?.durationMinutes,
    note: req.body?.note,
    createdBy: req.actor || 'Admin'
  });
  alog(req, 'chat-rain', `${rain.rainId}: ${rain.amountPerWinner} ETB x ${rain.maxWinners} winners`);
  res.json({
    success: true,
    rain,
    message: `Rain Promo launched in Live Chat! ${rain.amountPerWinner} ETB for first ${rain.maxWinners} players.`
  });
}));

app.get('/api/admin/chat/messages', admin, h(async (_req, res) => {
  if (!chatBuffer.isHydrated()) await hydrateChatBuffer();
  res.json({
    success: true,
    chatEnabled: Boolean(CONFIG.CHAT_ENABLED),
    messages: chatBuffer.list(),
    presets: chatSenderPresets
  });
}));

app.post('/api/admin/chat/toggle', admin, h(async (req, res) => {
  const hasExplicit = req.body?.enabled !== undefined;
  const next = hasExplicit
    ? (req.body.enabled === true || req.body.enabled === 'true' || req.body.enabled === 1 || req.body.enabled === '1')
    : !CONFIG.CHAT_ENABLED;
  CONFIG.CHAT_ENABLED = Boolean(next);
  await pool.query(
    `INSERT INTO system_settings (key,value) VALUES ('chat_enabled',$1) ON CONFLICT (key) DO UPDATE SET value=$1`,
    [CONFIG.CHAT_ENABLED ? '1' : '0']
  );
  cacheInvalidate('admin:dashboard');
  io.emit('chat:status', { chatEnabled: Boolean(CONFIG.CHAT_ENABLED) });
  alog(req, 'chat-toggle', CONFIG.CHAT_ENABLED ? 'OPEN' : 'CLOSED');
  res.json({
    success: true,
    chatEnabled: Boolean(CONFIG.CHAT_ENABLED),
    message: CONFIG.CHAT_ENABLED ? 'Live Chat is now OPEN' : 'Live Chat is now CLOSED'
  });
}));

app.post('/api/admin/chat/send', admin, h(async (req, res) => {
  const nameCheck = sanitizeChatSenderName(req.body?.senderName || chatSenderPresets[0] || 'HuluBet Official');
  if (!nameCheck.ok) throw new Biz(nameCheck.error);
  const msgCheck = sanitizeChatMessage(req.body?.message);
  if (!msgCheck.ok) throw new Biz(msgCheck.error);
  const senderName = nameCheck.value;
  const clean = msgCheck.value;
  const senderId = makeAdminChatUserId(senderName);
  const r = await pool.query(
    `INSERT INTO chat_messages (user_id,username,message) VALUES ($1,$2,$3) RETURNING id,user_id,username,message,created_at`,
    [senderId, senderName, clean]
  );
  const row = r.rows[0] || { id: Date.now(), user_id: senderId, username: senderName, message: clean, created_at: new Date() };
  const msgObj = {
    id: row.id,
    userId: row.user_id,
    username: row.username,
    message: row.message,
    createdAt: row.created_at
  };
  chatBuffer.push(msgObj);
  io.emit('chat:msg', msgObj);
  alog(req, 'admin-chat', `[${senderName}] ${clean.slice(0, 60)}`);
  res.json({ success: true, msg: msgObj, message: `Sent as ${senderName}` });
}));

app.post('/api/admin/chat/presets', admin, h(async (req, res) => {
  const next = sanitizeChatPresets(req.body?.presets);
  chatSenderPresets = next;
  await pool.query(
    `INSERT INTO system_settings (key,value) VALUES ('chat_sender_names',$1) ON CONFLICT (key) DO UPDATE SET value=$1`,
    [JSON.stringify(next)]
  );
  alog(req, 'chat-presets', next.join(', ').slice(0, 120));
  res.json({ success: true, presets: next, message: `Saved ${next.length} chat names` });
}));

app.post('/api/admin/chat/clear', admin, h(async (req, res) => {
  await pool.query(`DELETE FROM chat_messages`);
  chatBuffer.clear();
  io.emit('chat:cleared', { at: new Date().toISOString() });
  alog(req, 'chat-clear', 'cleared live chat history');
  res.json({ success: true, message: 'Live Chat history cleared' });
}));

const INSTANT_FEED_GAMES = ['ClassicKeno', 'KenoFast', 'Slot777', 'Buffalo', 'HitCoins2', 'WinningClover5', 'MultiHotMegawin', 'SafariSimba'];
app.get('/api/public/feed', limit('feed', 240, 60e3), h(async (req, res) => {
  const reqGame = String(req.query.game || '');
  const isCrash = CRASH_GAMES.includes(reqGame);
  const isInstant = INSTANT_FEED_GAMES.includes(reqGame);
  const game = (isCrash || isInstant) ? reqGame : 'JetX';
  const liveMgr = isCrash ? gameShared?.crashEngine?.rooms?.get(game) : null;
  const liveCrashes = liveMgr && Array.isArray(liveMgr.room?.history) && liveMgr.room.history.length
    ? liveMgr.room.history.slice(0, 20).map(x => Number(x.crashPoint)).filter(Number.isFinite)
    : null;
  const payload = await cache.getOrLoad(`feed:${game}`, 5000, async () => {
    const [w, c] = await Promise.all([
      isInstant
        ? pool.query(
            `SELECT user_id,username,game_name,payout,multiplier,created_at FROM universal_bets WHERE status='WON' AND payout>=100 AND game_name=$1 AND created_at >= NOW() - INTERVAL '24 hours' ORDER BY created_at DESC LIMIT 40`,
            [game]
          )
        : pool.query(
            `SELECT user_id,username,game_name,payout,multiplier,created_at FROM universal_bets WHERE status='WON' AND payout>=100 AND created_at >= NOW() - INTERVAL '24 hours' ORDER BY created_at DESC LIMIT 40`
          ),
      (!isCrash || liveCrashes) ? Promise.resolve({ rows: [] }) : pool.query(`SELECT game_data FROM universal_bets WHERE game_name=$1 AND status IN ('WON','LOST') ORDER BY created_at DESC LIMIT 30`, [game])
    ]);
    let crashes = liveCrashes || [];
    if (isCrash && !crashes.length) {
      const seen = new Set();
      for (const r of c.rows) { const g = parseJson(r.game_data); if (g.roundId && !seen.has(g.roundId)) { seen.add(g.roundId); crashes.push(g.crashPoint); } if (crashes.length >= 15) break; }
    }
    const seenUsers = new Set();
    const seenHandles = new Set();
    const wins = [];
    for (const r of w.rows) {
      const uid = String(r.user_id || '');
      const handle = mask(r.username);
      if ((uid && seenUsers.has(uid)) || seenHandles.has(handle)) continue;
      if (uid) seenUsers.add(uid);
      seenHandles.add(handle);
      wins.push({ user: handle, game: r.game_name, win: num(r.payout), mult: num(r.multiplier) });
      if (wins.length >= 15) break;
    }
    return { success: true, wins, crashes };
  });
  if (liveCrashes && liveCrashes.length) {
    return res.json({ ...payload, crashes: liveCrashes });
  }
  res.json(payload);
}));

app.get('/api/public/best-wins', limit('bestwins', 120, 60e3), h(async (_req, res) => {
  const payload = await cache.getOrLoad('public:best-wins', 60000, async () => {
    const [gRes, rRes, sRes, wRes] = await Promise.all([
      pool.query(`SELECT game_name,
        COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '1 day') AS b1,
        COUNT(*) FILTER (WHERE status='WON' AND created_at >= NOW() - INTERVAL '1 day') AS w1,
        COALESCE(SUM(bet_amount) FILTER (WHERE created_at >= NOW() - INTERVAL '1 day'), 0) AS wag1,
        COALESCE(SUM(payout) FILTER (WHERE created_at >= NOW() - INTERVAL '1 day'), 0) AS pay1,
        COALESCE(MAX(payout) FILTER (WHERE status='WON' AND created_at >= NOW() - INTERVAL '1 day'), 0) AS maxp1,
        COALESCE(MAX(multiplier) FILTER (WHERE status='WON' AND created_at >= NOW() - INTERVAL '1 day'), 0) AS maxm1,
        COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '7 days') AS b7,
        COUNT(*) FILTER (WHERE status='WON' AND created_at >= NOW() - INTERVAL '7 days') AS w7,
        COALESCE(SUM(bet_amount) FILTER (WHERE created_at >= NOW() - INTERVAL '7 days'), 0) AS wag7,
        COALESCE(SUM(payout) FILTER (WHERE created_at >= NOW() - INTERVAL '7 days'), 0) AS pay7,
        COALESCE(MAX(payout) FILTER (WHERE status='WON' AND created_at >= NOW() - INTERVAL '7 days'), 0) AS maxp7,
        COALESCE(MAX(multiplier) FILTER (WHERE status='WON' AND created_at >= NOW() - INTERVAL '7 days'), 0) AS maxm7,
        COUNT(*) AS b30,
        COUNT(*) FILTER (WHERE status='WON') AS w30,
        COALESCE(SUM(bet_amount), 0) AS wag30,
        COALESCE(SUM(payout), 0) AS pay30,
        COALESCE(MAX(payout) FILTER (WHERE status='WON'), 0) AS maxp30,
        COALESCE(MAX(multiplier) FILTER (WHERE status='WON'), 0) AS maxm30
        FROM universal_bets WHERE status IN ('WON','LOST') AND created_at >= NOW() - INTERVAL '30 days' GROUP BY game_name`
      ).catch(() => ({ rows: [] })),
      pool.query(`SELECT game_name,
        COALESCE(SUM(total_bets) FILTER (WHERE COALESCE(period_end, created_at) >= NOW() - INTERVAL '1 day'), 0) AS b1,
        COALESCE(SUM(won_bets) FILTER (WHERE COALESCE(period_end, created_at) >= NOW() - INTERVAL '1 day'), 0) AS w1,
        COALESCE(SUM(total_wagered) FILTER (WHERE COALESCE(period_end, created_at) >= NOW() - INTERVAL '1 day'), 0) AS wag1,
        COALESCE(SUM(total_payout) FILTER (WHERE COALESCE(period_end, created_at) >= NOW() - INTERVAL '1 day'), 0) AS pay1,
        COALESCE(SUM(total_bets) FILTER (WHERE COALESCE(period_end, created_at) >= NOW() - INTERVAL '7 days'), 0) AS b7,
        COALESCE(SUM(won_bets) FILTER (WHERE COALESCE(period_end, created_at) >= NOW() - INTERVAL '7 days'), 0) AS w7,
        COALESCE(SUM(total_wagered) FILTER (WHERE COALESCE(period_end, created_at) >= NOW() - INTERVAL '7 days'), 0) AS wag7,
        COALESCE(SUM(total_payout) FILTER (WHERE COALESCE(period_end, created_at) >= NOW() - INTERVAL '7 days'), 0) AS pay7,
        COALESCE(SUM(total_bets), 0) AS b30,
        COALESCE(SUM(won_bets), 0) AS w30,
        COALESCE(SUM(total_wagered), 0) AS wag30,
        COALESCE(SUM(total_payout), 0) AS pay30
        FROM game_12h_reports WHERE COALESCE(period_end, created_at) >= NOW() - INTERVAL '30 days' GROUP BY game_name`
      ).catch(() => ({ rows: [] })),
      pool.query(`SELECT
        COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '1 day') AS b1,
        COUNT(*) FILTER (WHERE status IN ('WON','CASHED_OUT') AND created_at >= NOW() - INTERVAL '1 day') AS w1,
        COALESCE(SUM(stake) FILTER (WHERE created_at >= NOW() - INTERVAL '1 day'), 0) AS wag1,
        COALESCE(SUM(payout) FILTER (WHERE created_at >= NOW() - INTERVAL '1 day'), 0) AS pay1,
        COALESCE(MAX(payout) FILTER (WHERE status IN ('WON','CASHED_OUT') AND created_at >= NOW() - INTERVAL '1 day'), 0) AS maxp1,
        COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '7 days') AS b7,
        COUNT(*) FILTER (WHERE status IN ('WON','CASHED_OUT') AND created_at >= NOW() - INTERVAL '7 days') AS w7,
        COALESCE(SUM(stake) FILTER (WHERE created_at >= NOW() - INTERVAL '7 days'), 0) AS wag7,
        COALESCE(SUM(payout) FILTER (WHERE created_at >= NOW() - INTERVAL '7 days'), 0) AS pay7,
        COALESCE(MAX(payout) FILTER (WHERE status IN ('WON','CASHED_OUT') AND created_at >= NOW() - INTERVAL '7 days'), 0) AS maxp7,
        COUNT(*) AS b30,
        COUNT(*) FILTER (WHERE status IN ('WON','CASHED_OUT')) AS w30,
        COALESCE(SUM(stake), 0) AS wag30,
        COALESCE(SUM(payout), 0) AS pay30,
        COALESCE(MAX(payout) FILTER (WHERE status IN ('WON','CASHED_OUT')), 0) AS maxp30
        FROM sports_bets WHERE status IN ('WON','LOST','CASHED_OUT') AND created_at >= NOW() - INTERVAL '30 days'`
      ).catch(() => ({ rows: [] })),
      pool.query(
        `SELECT username,game_name,bet_amount,multiplier,payout,created_at FROM universal_bets WHERE status='WON' AND payout>0 AND created_at>=NOW()-INTERVAL '30 days' ORDER BY payout DESC,created_at DESC LIMIT 24`
      ).catch(() => ({ rows: [] }))
    ]);
    return {
      success: true,
      cachedAt: Date.now(),
      ttlSeconds: 60,
      periods: applyBestWinsShowcaseBaseline(buildBestWinsPeriods({
        gameRows: gRes.rows,
        reportRows: rRes.rows,
        sportsSummary: sRes.rows[0] || null,
        topWinRows: wRes.rows,
        maskFn: mask
      }))
    };
  });
  res.set('Cache-Control', 'public, max-age=30');
  res.json(payload);
}));

// ---------------------------------------------------------------- 1. user init (1 pooled SELECT fast-path for existing users; TX only on registration)
const initHandler = h(async (req, res) => {
  const { id, username, name } = req.tg;
  const [existing, pwRes] = await Promise.all([
    pool.query('SELECT * FROM users WHERE user_id=$1', [id]),
    pool.query(`SELECT COUNT(*) n FROM transactions WHERE user_id=$1 AND type='WITHDRAWAL' AND status='PENDING'`, [id])
  ]);
  if (existing.rows.length) {
    return res.json(userView({ ...existing.rows[0], pending_withdrawal_count: Number(pwRes.rows[0]?.n || 0) }, false));
  }

  const refRaw = String(req.query.refId || req.body?.refId || '').trim().slice(0, 64);
  const out = await tx(async c => {
    let ref = '';
    if (refRaw && refRaw !== id) { const r = await c.query('SELECT 1 FROM users WHERE user_id=$1', [refRaw]); if (r.rows.length) ref = refRaw; }
    const wr = r2(CONFIG.WELCOME_BONUS * CONFIG.WAGER_REQ_MULT);
    const ins = await c.query(
      `INSERT INTO users (user_id,telegram_username,full_name,balance,bonus_balance,wager_requirement_left,referrer_id)
       VALUES ($1,$2,$3,$4,$4,$5,$6) ON CONFLICT (user_id) DO NOTHING RETURNING *`,
      [id, username || 'player', name, CONFIG.WELCOME_BONUS, wr, ref]);
    if (ins.rows.length) {
      await audit(c, id, 'WELCOME_BONUS', CONFIG.WELCOME_BONUS, 0, CONFIG.WELCOME_BONUS, 'WELCOME');
      return { u: ins.rows[0], isNew: true };
    }
    return { u: (await c.query('SELECT * FROM users WHERE user_id=$1', [id])).rows[0], isNew: false };
  });
  if (out.isNew) {
    vaultAdd({ bonus: CONFIG.WELCOME_BONUS });
    cacheInvalidate('admin:dashboard');
  }
  res.json(userView(out.u, out.isNew));
});
app.get('/api/user/init', userAuth, limit('init', 300, 60e3), initHandler);
app.post('/api/user/init', userAuth, limit('init', 300, 60e3), initHandler);

// Shared context passed into every game module, Sportsbook & Telegram Bot
const appCtx = {
  pool, io, CONFIG, Biz, h, tx, audit, lockUser, validWager,
  newId, mask, parseJson, vaultAdd, userAuth, admin, alog, notify, limit, flights, r2, num, parseInitData,
  cache, cacheInvalidate, kenoLimiter,
  onBetActivity: recordBetEngagement,
  onBetCancel: recordBetCancelEngagement
};
const { shared: gameShared, settleAllStale } = mountAllGames(app, appCtx, __dirname);
const sportsbook = registerSportsbook(app, appCtx);
registerTelegramBot(app, { pool, env: ENV, config: CONFIG, notify });
registerBroadcastRoutes(app, { pool, env: ENV, admin, h, Biz, alog });

// Safety net: settle rounds whose player disappeared + enforce 12-hour audit & retention cleanup
async function expireDeposits() {
  await pool.query(`UPDATE transactions SET status='FAILED',bank_txn_id=NULL,remarks='Verification timed out',updated_at=NOW() WHERE type='DEPOSIT' AND status='VERIFYING' AND COALESCE(updated_at,created_at) < NOW() - INTERVAL '2 minutes'`).catch(() => {});
  const r = await pool.query(`UPDATE transactions SET status='EXPIRED',bank_txn_id=NULL,remarks=CASE WHEN bank_txn_id IS NOT NULL THEN LEFT('Expired: not confirmed in time [' || bank_txn_id || ']',200) ELSE 'Expired: not confirmed in time' END,updated_at=NOW() WHERE type='DEPOSIT' AND status='PENDING' AND created_at < NOW() - ($1 || ' hours')::interval`, [String(CONFIG.DEP_EXPIRE_HOURS)]);
  if (r.rowCount) console.log(`Expired ${r.rowCount} stale deposit requests`);
}
async function closeLegacyRounds() {
  if (gameShared && typeof gameShared.settleDueKenoRounds === 'function') {
    await gameShared.settleDueKenoRounds().catch(() => {});
  }
  const r = await pool.query(`UPDATE universal_bets SET status='LOST',house_profit=bet_amount WHERE status='IN_FLIGHT' AND flight_start IS NULL`);
  if (r.rowCount) console.log(`Closed ${r.rowCount} legacy stuck rounds`);
}
setInterval(async () => {
  if (!schemaReady) return;
  try {
    await expireDeposits();
    await settleAllStale();
    const r = await pool.query(`SELECT bet_id,user_id FROM universal_bets WHERE status='IN_FLIGHT' AND game_name=ANY($1) AND flight_start < NOW() - INTERVAL '5 minutes' LIMIT 100`, [CRASH_GAMES]);
    for (const b of r.rows) {
      try { const vd = await tx(async c => { const v = []; await gameShared.resolveCrash(c, b.bet_id, b.user_id, { vd: v }); return v; }); vd.forEach(vaultAdd); }
      catch (e) { console.error('sweep', e.message); }
    }
    for (const [k, f] of flights) if (Date.now() - f.start > 600e3) flights.delete(k);
  } catch (e) { console.error('sweeper:', e.message); }
}, 120e3).unref();

// Periodic 12-hour audit & purge every 30 minutes (guarantees no raw game/audit rows stay past 12h)
let auditQuotaWarned = false;
setInterval(() => {
  if (!schemaReady) return;
  runTwelveHourAuditAndPrune(pool).then(res => {
    auditQuotaWarned = false;
    if (res.purgedBets || res.purgedAuditLogs) {
      console.log(`12h Audit Rollup: ${res.reportsCreated} game summaries, purged ${res.purgedBets} bets & ${res.purgedAuditLogs} audit logs`);
    }
  }).catch(e => {
    if (isDbQuotaExceededError(e)) {
      if (!auditQuotaWarned) {
        auditQuotaWarned = true;
        console.warn('12h audit paused (DB quota exceeded):', e.message);
      }
      return;
    }
    console.error('12h audit error:', e.message);
  });
}, 30 * 60e3).unref();

// ---------------------------------------------------------------- 3. cashier
async function resolveTargetAccount(method, accountId) {
  const accs = await loadActivePaymentAccounts();
  const idNum = parseInt(accountId, 10);
  if (Number.isInteger(idNum)) {
    const exact = accs.list.find(a => a.id === idNum && a.method === method);
    if (exact) return exact;
  }
  return method === 'CBE' ? accs.primaryCBE : accs.primaryTelebirr;
}

app.post('/api/cashier/deposit', userAuth, limit('dep', 20, 60e3), h(async (req, res) => {
  const amt = r2(req.body.amount), method = PAY_METHODS.includes(req.body.method) ? req.body.method : 'Telebirr';
  const targetAcc = await resolveTargetAccount(method, req.body.accountId);
  const agentRaw = String(req.body.agentAssigned || targetAcc?.ownerLabel || AGENTS[0]).trim().slice(0, 64);
  const agent = agentRaw || AGENTS[0];
  const ref = String(req.body.bankRef || '').trim().toUpperCase() || null;
  let promoCode = normalizePromoCode(req.body.promoCode);
  if (!(amt >= CONFIG.MIN_DEP && amt <= CONFIG.MAX_DEP)) throw new Biz(`Deposit must be between ${CONFIG.MIN_DEP} and ${CONFIG.MAX_DEP} ETB`);
  if (ref && !/^[A-Za-z0-9]{6,30}$/.test(ref)) throw new Biz('Payment reference must be 6-30 letters/numbers');
  if (promoCode) {
    const pv = await validatePromoForUser(pool.query.bind(pool), req.tg.id, promoCode);
    if (!pv.ok) throw new Biz(pv.message, pv.status);
    promoCode = pv.canonCode;
  }
  const u = await pool.query('SELECT status FROM users WHERE user_id=$1', [req.tg.id]);
  if (!u.rows.length) throw new Biz('User not found', 404);
  if (['banned', 'suspended'].includes(String(u.rows[0].status).toLowerCase())) throw new Biz('Account is restricted. Contact support.', 403);
  const p = await pool.query(`SELECT COUNT(*) n FROM transactions WHERE user_id=$1 AND type='DEPOSIT' AND status='PENDING'`, [req.tg.id]);
  if (Number(p.rows[0].n) >= 5) throw new Biz('You have too many pending deposits. Wait for the cashier or cancel one.');
  const id = newId('DEP');
  await pool.query(
    `INSERT INTO transactions (txn_id,user_id,username,type,method,amount,net_amount,agent_assigned,bank_txn_id,target_account_id,target_account_name,target_account_number,promo_code,status,remarks)
     VALUES ($1,$2,$3,'DEPOSIT',$4,$5,$5,$6,$7,$8,$9,$10,$11,'PENDING','Pending cashier verification')`,
    [id, req.tg.id, req.tg.username || 'player', method, amt, agent, ref, targetAcc?.id || null, targetAcc?.accountName || '', targetAcc?.accountNumber || '', promoCode]
  ); // reused reference -> 409
  cacheInvalidate('admin:dashboard');
  notifyAdmins(`NEW DEPOSIT ${id}\n${fmt(amt)} ETB via ${method} (${targetAcc?.accountName || ''} · ${agent})\nPlayer: @${req.tg.username || '-'} (${req.tg.id})${promoCode ? '\nPromo: ' + promoCode : ''}${ref ? '\nRef: ' + ref : ''}`);
  res.json({ success: true, txnId: id, agent, targetAccount: targetAcc, promoCode });
}));

app.post('/api/cashier/verify-deposit', userAuth, limit('verify', 30, 600e3), h(async (req, res) => {
  const uid = req.tg.id;
  const lockState = depositMissingRefGuard.checkBlocked(uid);
  if (lockState.blocked) {
    const retryAfterSec = Math.max(1, Math.ceil(lockState.remainingMs / 1000));
    throw new Biz(
      `Too many tries without a valid Reference or SMS. Wait ${Math.ceil(retryAfterSec / 60)}m (${retryAfterSec}s) before verifying again.`,
      429,
      { status: 'MissingRefBlocked', retryable: false, retryAfterSec, lockedUntilMs: Date.now() + lockState.remainingMs }
    );
  }
  const method = PAY_METHODS.includes(req.body.method) ? req.body.method : 'Telebirr';
  const targetAcc = await resolveTargetAccount(method, req.body.accountId);
  const rawInput = String(req.body.ref || '').trim();
  const extracted = extractPaymentRef(rawInput);
  if (!extracted) {
    const st = depositMissingRefGuard.recordMissingRef(uid);
    if (st.blocked) {
      const retryAfterSec = Math.max(1, Math.ceil(st.remainingMs / 1000));
      throw new Biz(
        'Too many tries without a Reference or SMS (3/3). Deposit verification locked for 5 minutes.',
        429,
        { status: 'MissingRefBlocked', retryable: false, attempts: st.attempts, remainingAttempts: 0, retryAfterSec, lockedUntilMs: Date.now() + st.remainingMs }
      );
    }
    throw new Biz(
      `Reference not found. Paste the reference, link, or full SMS. (${st.remainingAttempts} ${st.remainingAttempts === 1 ? 'try' : 'tries'} left before 5-min lock)`,
      400,
      { status: 'InvalidReference', retryable: false, attempts: st.attempts, remainingAttempts: st.remainingAttempts }
    );
  }
  depositMissingRefGuard.reset(uid);
  const raw = extracted.ref;
  const ref = extracted.type === 'v2' ? raw : raw.toUpperCase(); // v2 is case-sensitive: never change its case
  const amt = r2(req.body.amount);
  if (!(amt >= CONFIG.MIN_DEP && amt <= CONFIG.MAX_DEP)) {
    throw new Biz(`Deposit must be between ${CONFIG.MIN_DEP} and ${CONFIG.MAX_DEP} ETB`, 400, { status: 'InvalidAmount', retryable: false });
  }
  if (USE_EXTERNAL_VERIFI && !ENV.VERIFI_TOKEN) throw new Biz('Automatic verification is not available right now. Use "Send Deposit Request".', 503);
  const u = await pool.query('SELECT status FROM users WHERE user_id=$1', [uid]);
  if (!u.rows.length) throw new Biz('User not found', 404);
  if (['banned', 'suspended'].includes(String(u.rows[0].status).toLowerCase())) throw new Biz('Account is restricted. Contact support.', 403);
  let promoCode = normalizePromoCode(req.body.promoCode);
  if (promoCode) {
    const pv = await validatePromoForUser(pool.query.bind(pool), uid, promoCode);
    if (!pv.ok) throw new Biz(pv.message, pv.status);
    promoCode = pv.canonCode;
  }
  const fails = await pool.query(`SELECT COUNT(*) n FROM transactions WHERE user_id=$1 AND type='DEPOSIT' AND status='FAILED' AND created_at > NOW() - INTERVAL '1 hour'`, [uid]);
  if (Number(fails.rows[0].n) >= 8) throw new Biz('Too many failed verifications. Try again in an hour or contact support.', 429);

  // Reserve the reference BEFORE asking the gateway: the unique index guarantees one claim per payment, even with parallel requests.
  let id = newId('DEP');
  let existedAsPending = false;
  const initialAgent = targetAcc?.ownerLabel || 'Owner';
  for (let claimTry = 0; claimTry < 2; claimTry++) {
    try {
      await pool.query(
        `INSERT INTO transactions (txn_id,user_id,username,type,method,amount,net_amount,agent_assigned,bank_txn_id,target_account_id,target_account_name,target_account_number,promo_code,status,remarks,processed_by)
         VALUES ($1,$2,$3,'DEPOSIT',$4,$5,$5,$6,$7,$8,$9,$10,$11,'VERIFYING','Checking payment','AUTO')`,
        [id, uid, req.tg.username || 'player', method, amt, initialAgent, ref, targetAcc?.id || null, targetAcc?.accountName || '', targetAcc?.accountNumber || '', promoCode]
      );
      break;
    } catch (e) {
      if (e.code !== '23505') throw e;
      const ex = (await pool.query(
        `SELECT txn_id,user_id,status,remarks,agent_assigned,created_at,updated_at FROM transactions WHERE bank_txn_id=$1`,
        [ref]
      )).rows[0];
      if (!ex) {
        if (claimTry === 0) continue;
        throw new Biz('This payment reference was already used.', 409, { status: 'AlreadyUsed', retryable: false });
      }
      const exStatus = String(ex.status || '').toUpperCase();
      if (['FAILED', 'CANCELLED', 'EXPIRED', 'REJECTED'].includes(exStatus)) {
        await pool.query(
          `UPDATE transactions SET bank_txn_id=NULL,updated_at=NOW() WHERE txn_id=$1 AND status IN ('FAILED','CANCELLED','EXPIRED','REJECTED')`,
          [ex.txn_id]
        );
        if (claimTry === 0) continue;
      }
      if (exStatus === 'VERIFYING') {
        const ageMs = Date.now() - new Date(ex.updated_at || ex.created_at || Date.now()).getTime();
        if (ageMs > 40000) {
          await pool.query(
            `UPDATE transactions SET status='FAILED',bank_txn_id=NULL,remarks='Previous verification attempt timed out',updated_at=NOW() WHERE txn_id=$1 AND status='VERIFYING'`,
            [ex.txn_id]
          );
          if (claimTry === 0) continue;
        }
        if (ex.user_id === uid) {
          throw new Biz('Payment verification is already in progress. Waiting for confirmation...', 404, { status: 'Pending', retryable: true });
        }
        throw new Biz('This payment reference was already used.', 409, { status: 'AlreadyUsed', retryable: false });
      }
      if (ex.user_id !== uid || exStatus !== 'PENDING') {
        throw new Biz('This payment reference was already used.', 409, { status: 'AlreadyUsed', retryable: false });
      }
      if (String(ex.remarks || '').toLowerCase().includes('verified by gateway')) {
        return res.json({
          success: true,
          pending: true,
          txnId: ex.txn_id,
          refNo: ref,
          agent: ex.agent_assigned || initialAgent,
          message: 'Payment already verified. Large deposits are approved by the cashier shortly.'
        });
      }
      const up = await pool.query(
        `UPDATE transactions SET status='VERIFYING',amount=$1,net_amount=$1,method=$2,agent_assigned=$4,promo_code=COALESCE(NULLIF($5,''),promo_code),remarks='Checking payment',processed_by='AUTO',updated_at=NOW() WHERE txn_id=$3 AND status='PENDING'`,
        [amt, method, ex.txn_id, initialAgent, promoCode]
      );
      if (!up.rowCount) {
        if (claimTry === 0) continue;
        throw new Biz('This payment reference was already used.', 409, { status: 'AlreadyUsed', retryable: false });
      }
      id = ex.txn_id;
      existedAsPending = true;
      break;
    }
  }
  const release = (why) => pool.query(`UPDATE transactions SET status='FAILED',bank_txn_id=NULL,remarks=$1,updated_at=NOW() WHERE txn_id=$2 AND status='VERIFYING'`, [why, id]).catch(() => {});
  const releasePending = (why) => existedAsPending
    ? pool.query(`UPDATE transactions SET status='PENDING',remarks=$1,processed_by=NULL,updated_at=NOW() WHERE txn_id=$2 AND status='VERIFYING'`, [why, id]).catch(() => {})
    : pool.query(`DELETE FROM transactions WHERE txn_id=$1 AND status='VERIFYING'`, [id]).catch(() => {});

  let g;
  try { g = await verifyWithGateway(raw, amt, { userId: uid, username: req.tg.username || req.tg.name || uid, txnId: id }); }
  catch (e) { await release('Gateway unreachable'); if (e instanceof Biz) throw e; throw new Biz('Could not reach the payment checker. Please try again in a minute.', 503); }
  if (!gatewayVerified(g.body)) {
    const st = String(g.body?.status || '');
    const stLow = st.toLowerCase();
    if (stLow === 'alreadyused') {
      await release('Reference already claimed in SMS ledger');
      throw new Biz('This payment reference was already used.', 409, { status: 'AlreadyUsed', retryable: false });
    }
    if (stLow === 'invalid_transaction_type') {
      await release('Invalid transaction type (ATM/Airtime/Bill)');
      throw new Biz('This transaction is an ATM, Airtime, or Bill payment and cannot be used for deposits.', 400, { status: 'Invalid_Transaction_Type', retryable: false });
    }
    if (stLow === 'invalidamount') {
      const actual = Number(g.body?.actual);
      const msg = Number.isFinite(actual)
        ? `The payment amount (${actual} ETB) does not match the amount you entered.`
        : 'The payment amount does not match the amount you entered.';
      await release(Number.isFinite(actual) ? `Amount differs (${actual})` : 'Amount differs');
      throw new Biz(msg, 400, { status: 'InvalidAmount', retryable: false });
    }
    if (stLow === 'resolving') {
      await releasePending('CBE receipt resolving');
      throw new Biz('CBE receipt is still resolving its FT number. Retrying automatically...', 404, { status: 'Resolving', retryable: true });
    }
    if (stLow === 'pending') {
      await releasePending('Payment pending confirmation');
      throw new Biz('Payment is still pending confirmation. Retrying automatically...', 404, { status: 'Pending', retryable: true });
    }
    await release('Payment not found');
    throw new Biz('Payment not found yet. Check the reference and amount, wait a minute and try again.', 404, { status: st || 'NotFound', retryable: false });
  }
  const gAmt = gatewayAmount(g.body);
  if (gAmt !== null && Math.abs(gAmt - amt) > 0.01) {
    await release(`Amount differs (${gAmt})`);
    throw new Biz(`The payment amount (${gAmt} ETB) does not match the amount you entered.`, 400, { status: 'InvalidAmount', retryable: false });
  }

  const verifiedAgent = String(g.body?.agent_name || g.body?.agent || initialAgent || 'Owner').slice(0, 64);
  const rawReturnedRef = String(g.body?.ref_no || '').trim();
  const returnedRef = /^v2-/i.test(rawReturnedRef) ? rawReturnedRef : rawReturnedRef.toUpperCase();
  const finalBankRef = returnedRef || ref;

  if (amt > AUTO_DEP_MAX) {
    try {
      await tx(async c => {
        if (finalBankRef !== ref) {
          await c.query(`UPDATE transactions SET bank_txn_id=NULL,updated_at=NOW() WHERE bank_txn_id=$1 AND txn_id<>$2 AND status IN ('FAILED','CANCELLED','EXPIRED','REJECTED')`, [finalBankRef, id]);
          const dup = await c.query(`SELECT txn_id FROM transactions WHERE bank_txn_id=$1 AND txn_id<>$2 AND status IN ('APPROVED','PENDING','VERIFYING')`, [finalBankRef, id]);
          if (dup.rows.length) throw new Biz('This payment reference was already used.', 409, { status: 'AlreadyUsed', retryable: false });
        }
        await c.query(`UPDATE transactions SET status='PENDING',agent_assigned=$2,bank_txn_id=$3,remarks='Verified by gateway, waiting for cashier (large amount)',updated_at=NOW() WHERE txn_id=$1 AND status='VERIFYING'`, [id, verifiedAgent, finalBankRef]);
      });
    } catch (e) {
      if (e.code === '23505' || (e instanceof Biz && e.code === 409)) {
        await release('Duplicate reference after gateway verification');
        throw new Biz('This payment reference was already used.', 409, { status: 'AlreadyUsed', retryable: false });
      }
      throw e;
    }
    notifyAdmins(`VERIFIED DEPOSIT NEEDS APPROVAL ${id}\n${fmt(amt)} ETB via ${method} (${verifiedAgent}), ref ${finalBankRef}${promoCode ? '\nPromo: ' + promoCode : ''}\nPlayer: @${req.tg.username || '-'} (${uid})`);
    return res.json({ success: true, pending: true, txnId: id, refNo: finalBankRef, agent: verifiedAgent, promoCode, message: 'Payment verified. Large deposits are approved by the cashier shortly.' });
  }

  let out;
  try {
    out = await tx(async c => {
      const t = (await c.query(`SELECT * FROM transactions WHERE txn_id=$1 AND status='VERIFYING' FOR UPDATE`, [id])).rows[0];
      if (!t) throw new Biz('This deposit was already processed', 409, { status: 'AlreadyUsed', retryable: false });
      if (finalBankRef !== ref) {
        await c.query(`UPDATE transactions SET bank_txn_id=NULL,updated_at=NOW() WHERE bank_txn_id=$1 AND txn_id<>$2 AND status IN ('FAILED','CANCELLED','EXPIRED','REJECTED')`, [finalBankRef, id]);
        const dup = await c.query(`SELECT txn_id FROM transactions WHERE bank_txn_id=$1 AND txn_id<>$2 AND status IN ('APPROVED','PENDING','VERIFYING')`, [finalBankRef, id]);
        if (dup.rows.length) throw new Biz('This payment reference was already used.', 409, { status: 'AlreadyUsed', retryable: false });
      }
      const effectivePromo = normalizePromoCode(promoCode || t.promo_code);
      const dep = await applyDepositCredit(c, uid, amt, id, 'DEPOSIT_AUTO', 'AUTO', { promoCode: effectivePromo });
      await c.query(`UPDATE transactions SET status='APPROVED',agent_assigned=$2,bank_txn_id=$3,remarks='Auto-verified by gateway',processed_by='AUTO',updated_at=NOW() WHERE txn_id=$1`, [id, verifiedAgent, finalBankRef]);
      return dep;
    });
  } catch (e) {
    if (e.code === '23505' || (e instanceof Biz && e.code === 409)) {
      await release('Duplicate reference after gateway verification');
      throw new Biz('This payment reference was already used.', 409, { status: 'AlreadyUsed', retryable: false });
    }
    throw e;
  }
  if (out.bonusAmt > 0) vaultAdd({ bonus: out.bonusAmt });
  cacheInvalidate('admin:dashboard');
  let msg = `Deposit of ${fmt(amt)} ETB verified and added to your balance.`;
  if (out.promoBonus > 0 && out.fdbBonus > 0) {
    msg = `Deposit of ${fmt(amt)} ETB verified + ${fmt(out.bonusAmt)} ETB (${out.promoCode} + ${out.pct}% 1st Deposit, ${CONFIG.WAGER_REQ_MULT}x wager) credited!`;
  } else if (out.promoBonus > 0) {
    const pLbl = out.promoType === 'DEPOSIT_PCT' ? `${out.promoCode} +${out.promoPercent}% Promo Bonus` : `${out.promoCode} Promo Bonus`;
    msg = `Deposit of ${fmt(amt)} ETB verified + ${fmt(out.promoBonus)} ETB (${pLbl}, ${CONFIG.WAGER_REQ_MULT}x wager) credited!`;
  } else if (out.bonusAmt > 0) {
    msg = `Deposit of ${fmt(amt)} ETB verified + ${fmt(out.bonusAmt)} ETB (${out.pct}% First Deposit Bonus, ${CONFIG.WAGER_REQ_MULT}x wager) credited!`;
  }
  res.json({
    success: true,
    txnId: id,
    refNo: finalBankRef,
    credited: amt,
    agent: verifiedAgent,
    bonusAwarded: out.bonusAmt,
    bonusWagerReq: out.bonusWr,
    promoApplied: out.promoApplied,
    promoCode: out.promoCode,
    promoBonus: out.promoBonus,
    promoPercent: out.promoPercent,
    fdbBonus: out.fdbBonus,
    newBalance: out.after,
    message: msg
  });
}));

// Player cancels his own PENDING request (a cancelled withdrawal is refunded)
app.post('/api/cashier/cancel', userAuth, limit('cancel', 20, 60e3), h(async (req, res) => {
  const id = String(req.body.txnId || '');
  const out = await tx(async c => {
    const t = (await c.query(`SELECT * FROM transactions WHERE txn_id=$1 AND user_id=$2 AND type IN ('DEPOSIT','WITHDRAWAL') AND status='PENDING' FOR UPDATE`, [id, req.tg.id])).rows[0];
    if (!t) throw new Biz('Request not found or already processed');
    let newBal = null;
    if (t.type === 'WITHDRAWAL') {
      const u = await lockUser(c, req.tg.id), before = num(u.balance), amt = num(t.amount);
      newBal = r2(before + amt);
      await c.query('UPDATE users SET balance=$1 WHERE user_id=$2', [newBal, req.tg.id]);
      await audit(c, req.tg.id, 'WITHDRAWAL_CANCEL', amt, before, newBal, id);
      await c.query(`UPDATE transactions SET status='CANCELLED',remarks='Cancelled by player',updated_at=NOW() WHERE txn_id=$1`, [id]);
    } else {
      const cancelNote = t.bank_txn_id ? `Cancelled by player (${t.bank_txn_id})`.slice(0, 200) : 'Cancelled by player';
      await c.query(`UPDATE transactions SET status='CANCELLED',bank_txn_id=NULL,remarks=$2,updated_at=NOW() WHERE txn_id=$1`, [id, cancelNote]);
    }
    return { type: t.type, newBal };
  });
  cacheInvalidate('admin:dashboard');
  res.json({ success: true, type: out.type, newBalance: out.newBal, message: out.type === 'WITHDRAWAL' ? 'Withdrawal cancelled and refunded' : 'Deposit request cancelled' });
}));

app.get('/api/cashier/history', userAuth, limit('hist', 180, 60e3), h(async (req, res) => {
  const r = await pool.query(`SELECT txn_id,type,method,amount,status,remarks,created_at FROM transactions
    WHERE user_id=$1 AND type IN ('DEPOSIT','WITHDRAWAL') ORDER BY created_at DESC LIMIT 30`, [req.tg.id]);
  res.json({ success: true, items: r.rows.map(t => ({ id: t.txn_id, type: t.type, method: t.method, amount: num(t.amount),
    status: String(t.status).toLowerCase(), note: String(t.status).toUpperCase() === 'REJECTED' ? (t.remarks || '') : '', at: t.created_at })) });
}));

app.post('/api/cashier/withdraw-profile', userAuth, limit('wdprof', 20, 60e3), h(async (req, res) => {
  const method = PAY_METHODS.includes(req.body.method) ? req.body.method : 'Telebirr';
  const rawAcc = String(req.body.accountNumber || '').trim();
  const rawName = String(req.body.fullName || req.body.firstName || req.body.customerName || req.body.recipientName || '').trim().slice(0, 120);
  const out = await tx(async c => {
    const u = await lockUser(c, req.tg.id);
    const prof = resolveAndLockWithdrawalProfile({
      existingFullName: u.withdraw_full_name,
      existingTelebirr: u.withdraw_telebirr,
      existingCbe: u.withdraw_cbe,
      method,
      fullNameInput: rawName,
      accountInput: rawAcc
    });
    if (!prof.ok) throw new Biz(prof.message, 400, { code: prof.code });
    if (prof.shouldLockFullName || prof.shouldLockTelebirr || prof.shouldLockCbe) {
      await c.query(
        'UPDATE users SET withdraw_full_name=$1,withdraw_telebirr=$2,withdraw_cbe=$3 WHERE user_id=$4',
        [prof.nextFullName, prof.nextTelebirr, prof.nextCbe, req.tg.id]
      );
    }
    return prof;
  });
  cacheInvalidate('admin:dashboard');
  res.json({
    success: true,
    withdrawFullName: out.nextFullName,
    withdrawTelebirr: out.nextTelebirr,
    withdrawCbe: out.nextCbe,
    message: 'Default withdrawal details saved & locked.'
  });
}));

app.post('/api/cashier/withdraw', userAuth, limit('wd', 10, 60e3), h(async (req, res) => {
  if (!CONFIG.WITHDRAWALS_ENABLED) {
    throw new Biz('Withdrawals are temporarily paused by admin. Please try again later.', 503, { code: 'WITHDRAWALS_PAUSED' });
  }
  const amt = r2(req.body.amount), acc = String(req.body.accountNumber || '').trim(), method = PAY_METHODS.includes(req.body.method) ? req.body.method : 'Telebirr';
  const rawName = String(req.body.fullName || req.body.firstName || req.body.customerName || req.body.recipientName || '').trim().slice(0, 120);
  if (!(amt >= CONFIG.MIN_WTH && amt <= CONFIG.MAX_WTH)) throw new Biz(`Withdrawal must be between ${CONFIG.MIN_WTH} and ${CONFIG.MAX_WTH} ETB`);
  const out = await tx(async c => {
    const u = await lockUser(c, req.tg.id), bal = num(u.balance);
    const fd = await checkUserFirstDeposit(c, req.tg.id, u);
    if (!fd.ok) throw new Biz(FIRST_DEPOSIT_REQUIRED_MSG, 400, { code: 'FIRST_DEPOSIT_REQUIRED' });
    const check = evaluateWithdrawalEligibility({
      amount: amt,
      balance: bal,
      bonusBalance: u.bonus_balance,
      wagerRequirementLeft: u.wager_requirement_left,
      totalDeposited: u.total_deposited,
      depositOddsLeft: u.deposit_odds_left,
      firstDepositCompleted: u.first_deposit_completed,
      bonusWagerMult: CONFIG.WAGER_REQ_MULT,
      depositOddReq: CONFIG.DEPOSIT_ODD_REQ
    });
    if (!check.allowed) throw new Biz(check.reason);
    const prof = resolveAndLockWithdrawalProfile({
      existingFullName: u.withdraw_full_name,
      existingTelebirr: u.withdraw_telebirr,
      existingCbe: u.withdraw_cbe,
      method,
      fullNameInput: rawName,
      accountInput: acc
    });
    if (!prof.ok) throw new Biz(prof.message, 400, { code: prof.code });
    const inflight = await c.query(`SELECT 1 FROM universal_bets WHERE user_id=$1 AND status='IN_FLIGHT' AND flight_start > NOW() - INTERVAL '6 minutes' LIMIT 1`, [req.tg.id]);
    if (inflight.rows.length) throw new Biz('Finish your running game round first');
    const pend = await c.query(`SELECT COUNT(*) n FROM transactions WHERE user_id=$1 AND type='WITHDRAWAL' AND status='PENDING'`, [req.tg.id]);
    if (Number(pend.rows[0].n) >= CONFIG.MAX_PENDING_WTH) {
      throw new Biz(
        'You already have a pending withdrawal. Wait until it is completed before requesting another. | በሂደት ላይ ያለ (Pending) የወጪ ጥያቄ ስላለዎት እስኪጠናቀቅ ይጠብቁ።',
        400,
        { code: 'PENDING_WITHDRAWAL_EXISTS' }
      );
    }
    const day = await c.query(`SELECT COALESCE(SUM(amount),0) s,COUNT(*) n FROM transactions WHERE user_id=$1 AND type='WITHDRAWAL' AND status IN ('PENDING','APPROVED') AND created_at>=NOW()-INTERVAL '24 hours'`, [req.tg.id]);
    if (num(day.rows[0].s) + amt > CONFIG.DAILY_WTH_LIMIT) throw new Biz(`Daily withdrawal limit is ${CONFIG.DAILY_WTH_LIMIT} ETB`);
    const prior = await c.query(`SELECT COUNT(*) n FROM transactions WHERE user_id=$1 AND type='WITHDRAWAL' AND status='APPROVED'`, [req.tg.id]);
    const flags = [Number(prior.rows[0].n) === 0 ? 'FIRST WITHDRAWAL' : '', amt >= CONFIG.REVIEW_AMOUNT ? 'LARGE AMOUNT' : ''].filter(Boolean);
    const note = 'Awaiting admin payout' + (flags.length ? ' | REVIEW: ' + flags.join(', ') : '');
    const newBal = r2(bal - amt), id = newId('WTH');
    await c.query('UPDATE users SET balance=$1 WHERE user_id=$2', [newBal, req.tg.id]);
    if (prof.shouldLockFullName || prof.shouldLockTelebirr || prof.shouldLockCbe) {
      await c.query(
        'UPDATE users SET withdraw_full_name=$1,withdraw_telebirr=$2,withdraw_cbe=$3 WHERE user_id=$4',
        [prof.nextFullName, prof.nextTelebirr, prof.nextCbe, req.tg.id]
      );
    }
    await c.query(`INSERT INTO transactions (txn_id,user_id,username,type,method,amount,net_amount,bank_txn_id,sender_account,recipient_name,status,remarks)
      VALUES ($1,$2,$3,'WITHDRAWAL',$4,$5,$5,NULL,$6,$7,'PENDING',$8)`, [id, req.tg.id, u.telegram_username, method, amt, prof.accountNumber, prof.fullName, note]);
    await audit(c, req.tg.id, 'WITHDRAWAL_HOLD', amt, bal, newBal, id);
    return {
      id, newBal, note, uname: u.telegram_username,
      firstName: prof.fullName,
      accountNumber: prof.accountNumber,
      withdrawFullName: prof.nextFullName,
      withdrawTelebirr: prof.nextTelebirr,
      withdrawCbe: prof.nextCbe
    };
  });
  cacheInvalidate('admin:dashboard');
  notifyAdmins(`NEW WITHDRAWAL ${out.id}\n${fmt(amt)} ETB via ${method} to ${out.accountNumber}\nName: ${out.firstName}\nPlayer: @${out.uname || '-'} (${req.tg.id})${out.note.includes('REVIEW') ? '\n' + out.note.split('| ')[1] : ''}`);
  res.json({
    success: true,
    txnId: out.id,
    recipientName: out.firstName,
    accountNumber: out.accountNumber,
    withdrawFullName: out.withdrawFullName,
    withdrawTelebirr: out.withdrawTelebirr,
    withdrawCbe: out.withdrawCbe,
    pendingWithdrawalCount: 1,
    newBalance: out.newBal
  });
}));

async function validatePromoForUser(qFn, uid, rawCode, { lock = false } = {}) {
  const code = normalizePromoCode(rawCode);
  if (!code) return { ok: false, status: 400, message: 'Enter a promo code' };
  const p = (await qFn(`SELECT * FROM promo_codes WHERE UPPER(TRIM(code))=$1${lock ? ' FOR UPDATE' : ''}`, [code])).rows[0];
  if (!p) return { ok: false, status: 404, message: 'Invalid promo code' };
  const active = ['true', 't', '1', 'yes'].includes(String(p.is_active ?? 'false').trim().toLowerCase());
  if (!active) return { ok: false, status: 404, message: 'Invalid or expired promo code' };
  const canonCode = normalizePromoCode(p.code || code);
  const timesUsed = Number(p.times_used || 0);
  const maxUses = Number(p.max_uses || 0);
  if (maxUses <= 0 || timesUsed >= maxUses) return { ok: false, status: 400, message: 'Promo code limit reached' };
  const used = await qFn('SELECT 1 FROM promo_redemptions WHERE user_id=$1 AND UPPER(TRIM(code))=$2', [uid, canonCode]);
  if (used.rows.length) return { ok: false, status: 400, message: 'You already claimed this promo code' };

  const rawType = String(p.bonus_type || '').trim().toUpperCase();
  const rawPct = num(p.bonus_percent);
  const isPct = rawType === 'DEPOSIT_PCT' || (rawType !== 'FIXED' && rawPct > 0);
  const bonusType = isPct ? 'DEPOSIT_PCT' : 'FIXED';
  const bonusPercent = isPct ? Math.max(1, Math.min(200, rawPct > 0 ? rawPct : DEFAULT_PROMO_DEPOSIT_PCT)) : 0;
  const bonusAmount = isPct ? 0 : r2(p.bonus_amount);
  return { ok: true, row: p, canonCode, bonusType, bonusPercent, bonusAmount };
}

app.post('/api/promo/check', userAuth, limit('promochk', 30, 60e3), h(async (req, res) => {
  const amt = r2(req.body?.amount || 0);
  const v = await validatePromoForUser(pool.query.bind(pool), req.tg.id, req.body?.code);
  if (!v.ok) throw new Biz(v.message, v.status);
  const uRes = await pool.query('SELECT first_deposit_completed FROM users WHERE user_id=$1', [req.tg.id]);
  const isFirstDeposit = uRes.rows[0]?.first_deposit_completed !== 'YES';
  const preview = computeDepositPromoBonus({
    amount: amt > 0 ? amt : 0,
    promoRow: v.row,
    isFirstDeposit,
    firstDepMin: CONFIG.FIRST_DEP_BONUS_MIN,
    firstDepPct: CONFIG.FIRST_DEP_BONUS_PCT,
    wagerMult: CONFIG.WAGER_REQ_MULT
  });
  res.json({
    success: true,
    valid: true,
    code: v.canonCode,
    bonusType: v.bonusType,
    bonusPercent: v.bonusPercent,
    bonusAmount: v.bonusAmount,
    previewBonus: amt > 0 ? preview.promoBonus : 0,
    totalDepositBonus: amt > 0 ? preview.totalBonus : 0,
    wagerMult: CONFIG.WAGER_REQ_MULT,
    message: v.bonusType === 'DEPOSIT_PCT'
      ? `Promo ${v.canonCode} active! +${v.bonusPercent}% deposit bonus (${CONFIG.WAGER_REQ_MULT}x wager)`
      : `Promo ${v.canonCode} active! +${fmt(v.bonusAmount)} ETB bonus (${CONFIG.WAGER_REQ_MULT}x wager)`
  });
}));

app.post('/api/promo/redeem', userAuth, limit('promo', 10, 60e3), h(async (req, res) => {
  const code = normalizePromoCode(req.body?.code);
  if (!code) throw new Biz('Enter a promo code');
  const out = await tx(async c => {
    const u = await lockUser(c, req.tg.id);
    const v = await validatePromoForUser(c.query.bind(c), req.tg.id, code, { lock: true });
    if (!v.ok) throw new Biz(v.message, v.status);
    if (v.bonusType === 'DEPOSIT_PCT') {
      return {
        requiresDeposit: true,
        bonusType: 'DEPOSIT_PCT',
        bonusPercent: v.bonusPercent,
        code: v.canonCode,
        bonus: 0,
        wr: 0,
        after: num(u.balance)
      };
    }
    const bonus = v.bonusAmount;
    if (!(bonus > 0)) throw new Biz('Promo code has invalid bonus amount');
    const wr = r2(bonus * CONFIG.WAGER_REQ_MULT), before = num(u.balance), after = r2(before + bonus);
    await c.query(
      'UPDATE users SET balance=$1,bonus_balance=COALESCE(bonus_balance,0)+$2,wager_requirement_left=COALESCE(wager_requirement_left,0)+$3 WHERE user_id=$4',
      [after, bonus, wr, req.tg.id]
    );
    await c.query(
      `INSERT INTO promo_redemptions (user_id,code,amount_awarded,source,deposit_amount,txn_id) VALUES ($1,$2,$3,'REDEEM',0,'')`,
      [req.tg.id, v.canonCode, bonus]
    );
    await c.query('UPDATE promo_codes SET times_used=COALESCE(times_used,0)+1 WHERE code=$1', [v.row.code]);
    await audit(c, req.tg.id, 'PROMO_CLAIM', bonus, before, after, v.canonCode);
    return { requiresDeposit: false, bonus, wr, after, code: v.canonCode };
  });
  if (out.requiresDeposit) {
    return res.json({
      success: true,
      requiresDeposit: true,
      bonusType: 'DEPOSIT_PCT',
      bonusPercent: out.bonusPercent,
      code: out.code,
      message: `Promo ${out.code} gives +${out.bonusPercent}% on your deposit! Enter it on the Deposit screen to claim.`
    });
  }
  vaultAdd({ bonus: out.bonus });
  cacheInvalidate('admin:dashboard');
  cacheInvalidate(`userhist:${req.tg.id}:`);
  res.json({ success: true, code: out.code, awarded: out.bonus, message: `+${out.bonus.toFixed(2)} ETB added (wager ${out.wr} ETB to withdraw)`, newBalance: out.after });
}));

// ---------------------------------------------------------------- 4. admin
async function applyDepositCredit(c, uid, amt, refId, auditAction, actor, opts = {}) {
  const usr = (await c.query('SELECT * FROM users WHERE user_id=$1 FOR UPDATE', [uid])).rows[0];
  if (!usr) throw new Biz('User not found', 404);
  const before = num(usr.balance);
  const first = usr.first_deposit_completed !== 'YES';

  const reqPromoCode = normalizePromoCode(opts?.promoCode);
  let promoCheck = null;
  if (reqPromoCode) {
    const pv = await validatePromoForUser(c.query.bind(c), uid, reqPromoCode, { lock: true });
    if (pv.ok) promoCheck = pv;
  }

  const depOut = computeDepositPromoBonus({
    amount: amt,
    promoRow: promoCheck ? promoCheck.row : null,
    isFirstDeposit: first,
    firstDepMin: CONFIG.FIRST_DEP_BONUS_MIN,
    firstDepPct: CONFIG.FIRST_DEP_BONUS_PCT,
    wagerMult: CONFIG.WAGER_REQ_MULT
  });

  const afterDep = r2(before + amt);
  const afterFdb = r2(afterDep + depOut.fdbBonus);
  const after = r2(afterDep + depOut.totalBonus);
  await c.query(
    `UPDATE users SET balance=$1,total_deposited=total_deposited+$2,first_deposit_completed='YES',bonus_balance=bonus_balance+$3,wager_requirement_left=wager_requirement_left+$4,deposit_odds_left=$5 WHERE user_id=$6`,
    [after, amt, depOut.totalBonus, depOut.totalWagerAdded, CONFIG.DEPOSIT_ODD_REQ, uid]
  );
  await audit(c, uid, auditAction, amt, before, afterDep, refId);
  if (depOut.fdbBonus > 0) {
    const bId = newId('FDB');
    await c.query(
      `INSERT INTO transactions (txn_id,user_id,type,method,amount,net_amount,status,remarks,processed_by) VALUES ($1,$2,'BONUS','FirstDepositBonus',$3,$3,'APPROVED',$4,$5)`,
      [bId, uid, depOut.fdbBonus, `First Deposit ${depOut.fdbPercent}% Bonus (${CONFIG.WAGER_REQ_MULT}x wager)`, actor]
    );
    await audit(c, uid, 'FIRST_DEPOSIT_BONUS', depOut.fdbBonus, afterDep, afterFdb, bId);
  }
  if (depOut.promoBonus > 0 && promoCheck) {
    const pId = newId('PROMO');
    const pNote = depOut.promoType === 'DEPOSIT_PCT'
      ? `Promo ${depOut.promoCode} +${depOut.promoPercent}% Deposit Bonus (${CONFIG.WAGER_REQ_MULT}x wager)`
      : `Promo ${depOut.promoCode} Deposit Bonus (${CONFIG.WAGER_REQ_MULT}x wager)`;
    await c.query(
      `INSERT INTO transactions (txn_id,user_id,type,method,amount,net_amount,status,remarks,processed_by) VALUES ($1,$2,'BONUS','PromoDepositBonus',$3,$3,'APPROVED',$4,$5)`,
      [pId, uid, depOut.promoBonus, pNote, actor]
    );
    await audit(c, uid, 'PROMO_DEPOSIT_BONUS', depOut.promoBonus, afterFdb, after, pId);
  }
  if (depOut.promoApplied && promoCheck) {
    await c.query(
      `INSERT INTO promo_redemptions (user_id,code,amount_awarded,source,deposit_amount,txn_id) VALUES ($1,$2,$3,'DEPOSIT',$4,$5)`,
      [uid, depOut.promoCode, depOut.promoBonus, amt, refId]
    );
    await c.query('UPDATE promo_codes SET times_used=COALESCE(times_used,0)+1 WHERE code=$1', [promoCheck.row.code]);
  }
  if (first && amt >= CONFIG.MIN_FIRST_DEP) await creditReferral(c, uid);
  if (auditAction === 'DEPOSIT_AUTO' || auditAction === 'DEPOSIT_APPROVE') {
    await recordDepositEngagement(c, uid, amt, usr.telegram_username);
  }
  return {
    before,
    after,
    first,
    bonusAmt: depOut.totalBonus,
    bonusWr: depOut.totalWagerAdded,
    pct: depOut.fdbPercent,
    fdbBonus: depOut.fdbBonus,
    promoApplied: depOut.promoApplied,
    promoCode: depOut.promoCode,
    promoType: depOut.promoType,
    promoPercent: depOut.promoPercent,
    promoBonus: depOut.promoBonus
  };
}

async function creditReferral(c, uid) {
  const u = (await c.query('SELECT referrer_id,referral_paid FROM users WHERE user_id=$1', [uid])).rows[0];
  if (!u || u.referral_paid || !u.referrer_id) return;
  await c.query('UPDATE users SET referral_paid=TRUE WHERE user_id=$1', [uid]);
  const r = (await c.query('SELECT balance FROM users WHERE user_id=$1 FOR UPDATE', [u.referrer_id])).rows[0];
  if (!r) return;
  const b = num(r.balance), a = r2(b + CONFIG.REFERRAL_BONUS), wr = r2(CONFIG.REFERRAL_BONUS * CONFIG.WAGER_REQ_MULT);
  await c.query('UPDATE users SET balance=$1,bonus_balance=bonus_balance+$2,wager_requirement_left=wager_requirement_left+$3 WHERE user_id=$4', [a, CONFIG.REFERRAL_BONUS, wr, u.referrer_id]);
  await c.query('UPDATE casino_vault SET total_bonus_awarded=total_bonus_awarded+$1 WHERE id=1', [CONFIG.REFERRAL_BONUS]);
  await audit(c, u.referrer_id, 'REFERRAL_BONUS', CONFIG.REFERRAL_BONUS, b, a, uid);
}
const payAgent = (c, agent, amt) => opt(c,
  `UPDATE agents SET total_deposits_processed=total_deposits_processed+$1,total_commission_earned=total_commission_earned+$2 WHERE telegram_username ILIKE $3 OR agent_id=$3`,
  [amt, r2(amt * CONFIG.AGENT_COMMISSION), agent]);
const fmtTx = t => ({
  id: t.txn_id, u: t.username || t.user_id, uid: t.user_id,
  recipientName: t.recipient_name || t.recipientName || '',
  playerName: t.recipient_name || t.recipientName || t.playerName || t.full_name || t.username || t.user_id,
  m: t.method || 'Telebirr',
  amt: num(t.amount), st: String(t.status).toLowerCase(), acc: t.sender_account,
  bankRef: t.bank_txn_id || '',
  remarks: t.remarks || '',
  agent: t.agent_assigned || '', targetAcc: t.target_account_name || '',
  payoutRef: t.payout_ref || '', payoutVerified: Boolean(t.payout_verified),
  processedBy: t.processed_by || '', at: t.created_at, updatedAt: t.updated_at || t.created_at,
  ...(t.hasFirstDeposit !== undefined ? {
    hasFirstDeposit: Boolean(t.hasFirstDeposit),
    noFirstDepositFlag: Boolean(t.noFirstDepositFlag),
    firstDepositAmount: t.firstDepositAmount ?? null,
    firstDepositAt: t.firstDepositAt || null,
    firstDepositRef: t.firstDepositRef || '',
    firstDepositMethod: t.firstDepositMethod || '',
    firstDepositTxnId: t.firstDepositTxnId || ''
  } : {})
});
async function attachPlayerNames(rows) {
  if (!Array.isArray(rows) || !rows.length) return rows;
  const uids = [...new Set(rows.map(r => r.user_id).filter(Boolean).map(String))];
  if (!uids.length) return rows;
  const uRes = await pool.query(`SELECT user_id,full_name FROM users WHERE user_id=ANY($1)`, [uids]).catch(() => ({ rows: [] }));
  const map = new Map(uRes.rows.map(u => [String(u.user_id), u.full_name || '']));
  return rows.map(r => {
    const recName = String(r.recipient_name || '').trim();
    const accName = map.get(String(r.user_id)) || '';
    return {
      ...r,
      recipientName: recName,
      playerName: recName || accName || r.username || r.user_id
    };
  });
}

async function loadRecentPromoClaims(qFn) {
  const r = await qFn(
    `SELECT pr.id,pr.user_id,pr.code,pr.amount_awarded,COALESCE(pr.source,'REDEEM') AS source,
            COALESCE(pr.deposit_amount,0) AS deposit_amount,COALESCE(pr.txn_id,'') AS txn_id,pr.created_at,
            u.telegram_username,u.full_name,COALESCE(pc.bonus_type,'FIXED') AS bonus_type,COALESCE(pc.bonus_percent,0) AS bonus_percent
     FROM promo_redemptions pr
     LEFT JOIN users u ON u.user_id=pr.user_id
     LEFT JOIN promo_codes pc ON UPPER(TRIM(pc.code))=UPPER(TRIM(pr.code))
     WHERE pr.created_at >= NOW() - INTERVAL '10 minutes'
     ORDER BY pr.created_at DESC
     LIMIT 150`
  ).catch(() => ({ rows: [] }));
  const filtered = filterRecentPromoClaims(r.rows || [], Date.now(), PROMO_CLAIM_WINDOW_MS);
  return filtered.map(c => ({
    id: c.id || 0,
    userId: String(c.user_id || ''),
    username: String(c.telegram_username || ''),
    playerName: String(c.full_name || c.telegram_username || c.user_id || 'Player'),
    code: normalizePromoCode(c.code),
    amountAwarded: r2(c.amount_awarded),
    source: String(c.source || 'REDEEM'),
    depositAmount: r2(c.deposit_amount || 0),
    txnId: String(c.txn_id || ''),
    bonusType: String(c.bonus_type || 'FIXED').toUpperCase(),
    bonusPercent: num(c.bonus_percent || 0),
    claimedAt: c.created_at,
    expiresAt: c.expiresAt,
    remainingSec: Number(c.remainingSec || 0)
  }));
}

const dashboard = h(async (req, res) => {
  const rangeInfo = parseAdminRange(req.query.range || 'all', 'all');
  const payload = await cache.getOrLoad(`admin:dashboard:${rangeInfo.key}`, 3000, async () => {
    const q = (s, p) => pool.query(s, p);
    const cutoffDate = rangeInfo.ms ? new Date(Date.now() - rangeInfo.ms) : new Date(0);
    const include12hReports = !rangeInfo.ms || rangeInfo.ms > 12 * 3600 * 1000;

    const [
      vault, cnt, pd, pw, rec, deps, rejDeps, wds, bets, spBets, promos, recentPromoClaims, users,
      ggr, gs, gs12, spStats, retentionStats, reports12h, bonusM,
      userBetAgg, userTxAgg, rangeNewUsersRes
    ] = await Promise.all([
      q('SELECT * FROM casino_vault WHERE id=1'),
      q('SELECT COUNT(*) n FROM users'),
      q(`SELECT * FROM transactions WHERE type='DEPOSIT' AND status='PENDING' ORDER BY created_at DESC LIMIT 200`),
      q(`SELECT * FROM transactions WHERE type='WITHDRAWAL' AND status='PENDING' ORDER BY created_at DESC LIMIT 200`),
      q(`SELECT * FROM transactions ORDER BY created_at DESC LIMIT 80`),
      q(`SELECT * FROM transactions WHERE type='DEPOSIT' ORDER BY created_at DESC LIMIT 150`),
      q(`SELECT * FROM transactions WHERE type='DEPOSIT' AND status IN ('REJECTED','FAILED') ORDER BY created_at DESC LIMIT 100`),
      q(`SELECT * FROM transactions WHERE type='WITHDRAWAL' ORDER BY created_at DESC LIMIT 150`),
      q(`SELECT * FROM universal_bets WHERE status<>'IN_FLIGHT' AND created_at>=$1 ORDER BY created_at DESC LIMIT 200`, [cutoffDate]),
      q(`SELECT * FROM sports_bets WHERE created_at>=$1 ORDER BY created_at DESC LIMIT 80`, [cutoffDate]).catch(() => ({ rows: [] })),
      q('SELECT * FROM promo_codes ORDER BY code'),
      loadRecentPromoClaims(q),
      q(`SELECT u.*,(SELECT COUNT(*) FROM universal_bets b WHERE b.user_id=u.user_id) AS bet_count FROM users u ORDER BY u.balance DESC LIMIT 250`),
      q(`SELECT COALESCE(SUM(house_profit) FILTER (WHERE created_at>=date_trunc('day',NOW())),0) d,
                COALESCE(SUM(house_profit) FILTER (WHERE created_at>=date_trunc('month',NOW())),0) m FROM universal_bets WHERE status IN ('WON','LOST')`),
      q(`SELECT game_name,COUNT(*) bets,COALESCE(SUM(bet_amount),0) wagered,COALESCE(SUM(payout),0) paid FROM universal_bets WHERE status IN ('WON','LOST') AND created_at>=$1 GROUP BY game_name`, [cutoffDate]),
      include12hReports
        ? q(`SELECT game_name,COALESCE(SUM(total_bets),0) bets,COALESCE(SUM(total_wagered),0) wagered,COALESCE(SUM(total_payout),0) paid FROM game_12h_reports WHERE COALESCE(period_end,created_at)>=$1 GROUP BY game_name`, [cutoffDate]).catch(() => ({ rows: [] }))
        : Promise.resolve({ rows: [] }),
      q(`SELECT COUNT(*) bets,COALESCE(SUM(stake),0) wagered,COALESCE(SUM(payout),0) paid FROM sports_bets WHERE status IN ('WON','LOST','CASHED_OUT') AND created_at>=$1`, [cutoffDate]).catch(() => ({ rows: [{ bets: 0, wagered: 0, paid: 0 }] })),
      getRetentionStats(pool).catch(() => ({ activeBetsInDb: 0, activeAuditLogsInDb: 0, archived12hReports: 0, retentionWindowHours: 12 })),
      getReports12h(pool, 100).catch(() => []),
      q(`SELECT COALESCE(SUM(amount),0) s FROM transactions WHERE type='BONUS' AND created_at>=date_trunc('month',NOW())`).catch(() => ({ rows: [{ s: 0 }] })),
      q(`SELECT user_id,COUNT(*) bets,COALESCE(SUM(bet_amount),0) wagered,COALESCE(SUM(payout),0) paid FROM universal_bets WHERE status IN ('WON','LOST') AND created_at>=$1 GROUP BY user_id`, [cutoffDate]).catch(() => ({ rows: [] })),
      q(`SELECT user_id,type,COALESCE(SUM(amount),0) total,COUNT(*) cnt FROM transactions WHERE status='APPROVED' AND created_at>=$1 GROUP BY user_id,type`, [cutoffDate]).catch(() => ({ rows: [] })),
      q(`SELECT COUNT(*) n FROM users WHERE created_at>=$1`, [cutoffDate]).catch(() => ({ rows: [{ n: 0 }] }))
    ]);

    const v = vault.rows[0] || {};
    const userRangeMap = new Map();
    const ensureUR = uid => {
      const k = String(uid || '');
      let cur = userRangeMap.get(k);
      if (!cur) {
        cur = { bets: 0, wagered: 0, won: 0, dep: 0, wd: 0, bonus: 0 };
        userRangeMap.set(k, cur);
      }
      return cur;
    };
    userBetAgg.rows.forEach(r => {
      const cur = ensureUR(r.user_id);
      cur.bets += Number(r.bets || 0);
      cur.wagered = r2(cur.wagered + num(r.wagered));
      cur.won = r2(cur.won + num(r.paid));
    });
    let rangeDepTotal = 0, rangeWdTotal = 0, rangeBonusTotal = 0;
    userTxAgg.rows.forEach(r => {
      const cur = ensureUR(r.user_id);
      const t = String(r.type || '').toUpperCase();
      const amt = num(r.total);
      if (t === 'DEPOSIT') { cur.dep = r2(cur.dep + amt); rangeDepTotal = r2(rangeDepTotal + amt); }
      else if (t === 'WITHDRAWAL') { cur.wd = r2(cur.wd + amt); rangeWdTotal = r2(rangeWdTotal + amt); }
      else if (t === 'BONUS') { cur.bonus = r2(cur.bonus + amt); rangeBonusTotal = r2(rangeBonusTotal + amt); }
    });

    const userLookup = new Map();
    const usersList = users.rows.map(u => {
      const row = userRow(u);
      const rs = userRangeMap.get(String(u.user_id)) || { bets: 0, wagered: 0, won: 0, dep: 0, wd: 0, bonus: 0 };
      const enriched = {
        ...row,
        rangeBets: rs.bets,
        rangeWagered: rs.wagered,
        rangeWon: rs.won,
        rangeNet: r2(rs.won - rs.wagered),
        rangeDep: rs.dep,
        rangeWd: rs.wd,
        rangeBonus: rs.bonus
      };
      userLookup.set(String(u.user_id), enriched);
      return enriched;
    });

    const gameMap = new Map();
    const addGameStat = (name, b, w, p) => {
      const cur = gameMap.get(name) || { game: name, bets: 0, wagered: 0, paid: 0 };
      cur.bets += Number(b || 0);
      cur.wagered = r2(cur.wagered + num(w));
      cur.paid = r2(cur.paid + num(p));
      gameMap.set(name, cur);
    };
    gs.rows.forEach(g => addGameStat(g.game_name, g.bets, g.wagered, g.paid));
    gs12.rows.forEach(g => addGameStat(g.game_name, g.bets, g.wagered, g.paid));
    const sp = spStats.rows[0];
    if (sp && Number(sp.bets || 0) > 0) addGameStat('Sportsbook', sp.bets, sp.wagered, sp.paid);

    const targetFor = g => {
      if (g === 'KenoFast' || g === 'ClassicKeno') return r2(CONFIG.KENO_RTP * 100);
      if (g === 'YoungBuffalo') return r2(CONFIG.BUFFALO_RTP * 100);
      if (g === 'Sportsbook') return 92.0;
      return r2(CONFIG.TARGET_RTP * 100);
    };
    const gameStats = [...gameMap.values()].map(g => ({
      ...g,
      rtp: g.wagered ? r2((g.paid / g.wagered) * 100) : 0,
      targetRtp: targetFor(g.game)
    }));

    const rangeBetsCount = gameStats.reduce((a, g) => a + g.bets, 0);
    const rangeWageredTotal = r2(gameStats.reduce((a, g) => a + g.wagered, 0));
    const rangePaidTotal = r2(gameStats.reduce((a, g) => a + g.paid, 0));
    const rangeGgr = r2(rangeWageredTotal - rangePaidTotal);
    const rangeNgr = r2(rangeGgr - rangeBonusTotal);
    const rangeRtp = rangeWageredTotal > 0 ? r2((rangePaidTotal / rangeWageredTotal) * 100) : 0;
    const activePlayersRange = [...userRangeMap.values()].filter(x => x.bets > 0 || x.dep > 0 || x.wd > 0).length;

    const casinoBetRows = bets.rows.map(b => {
      const stake = num(b.bet_amount);
      const payout = num(b.payout);
      const uObj = userLookup.get(String(b.user_id));
      return {
        id: b.bet_id,
        uid: String(b.user_id),
        u: b.username || b.user_id,
        playerName: uObj?.name || b.username || b.user_id,
        m: b.game_name,
        mult: num(b.multiplier),
        p: num(b.multiplier) + 'x',
        s: stake,
        win: payout,
        net: r2(payout - stake),
        st: String(b.status).toLowerCase(),
        at: b.created_at,
        source: 'casino'
      };
    });
    const sportsBetRows = (spBets.rows || []).map(s => {
      const stake = num(s.stake);
      const payout = num(s.payout);
      const uid = String(s.user_id);
      const uObj = userLookup.get(uid);
      return {
        id: s.ticket_id || s.bet_id,
        uid,
        u: s.username || uid,
        playerName: uObj?.name || s.username || uid,
        m: 'Sportsbook',
        mult: num(s.odds),
        p: num(s.odds) + 'x',
        s: stake,
        win: payout,
        net: r2(payout - stake),
        st: String(s.status || '').toLowerCase(),
        at: s.created_at,
        source: 'sports'
      };
    });
    const mergedBets = [...casinoBetRows, ...sportsBetRows]
      .sort((a, b) => new Date(b.at) - new Date(a.at))
      .slice(0, 200);

    const [pwNamed, wdsNamed] = await Promise.all([
      attachPlayerNames(pw.rows).then(rows => attachFirstDepositInfo(rows, pool)),
      attachPlayerNames(wds.rows).then(rows => attachFirstDepositInfo(rows, pool))
    ]);
    return {
      success: true,
      range: rangeInfo,
      rangeSummary: {
        key: rangeInfo.key,
        label: rangeInfo.label,
        bets: rangeBetsCount,
        wagered: rangeWageredTotal,
        paid: rangePaidTotal,
        ggr: rangeGgr,
        ngr: rangeNgr,
        rtp: rangeRtp,
        deposits: rangeDepTotal,
        withdrawals: rangeWdTotal,
        bonuses: rangeBonusTotal,
        activePlayers: activePlayersRange,
        newUsers: Number(rangeNewUsersRes.rows[0]?.n || 0),
        totalUsers: Number(cnt.rows[0].n)
      },
      vault: { gross_profit: num(v.gross_profit), vault_balance: num(v.vault_balance), total_wagered: num(v.total_wagered), ggrToday: num(ggr.rows[0].d), ngrMonth: r2(num(ggr.rows[0].m) - num(bonusM.rows[0].s)), vaultBalance: num(v.vault_balance), totalWagered: num(v.total_wagered) },
      totalUsers: Number(cnt.rows[0].n), currentRtp: CONFIG.TARGET_RTP, currentCommission: CONFIG.AGENT_COMMISSION,
      pendingDeposits: pd.rows, pendingWithdrawals: pwNamed, completedHistory: rec.rows.filter(t => t.status !== 'PENDING'), recentTransactions: rec.rows,
      usersList, users: usersList, dep: deps.rows.map(fmtTx), rejectedDeposits: rejDeps.rows.map(fmtTx), wd: wdsNamed.map(fmtTx),
      bets: mergedBets,
      promos: promos.rows.map(p => {
        const rawType = String(p.bonus_type || '').trim().toUpperCase();
        const rawPct = num(p.bonus_percent);
        const isPct = rawType === 'DEPOSIT_PCT' || (rawType !== 'FIXED' && rawPct > 0);
        const bonusType = isPct ? 'DEPOSIT_PCT' : 'FIXED';
        const bonusPercent = isPct ? Math.max(1, Math.min(200, rawPct > 0 ? rawPct : DEFAULT_PROMO_DEPOSIT_PCT)) : 0;
        const label = isPct
          ? `+${bonusPercent}% Deposit Bonus (${p.times_used}/${p.max_uses})`
          : `+${p.bonus_amount} ETB (${p.times_used}/${p.max_uses})`;
        return {
          c: p.code,
          code: p.code,
          d: label,
          bonusType,
          bonusPercent,
          bonusAmount: num(p.bonus_amount),
          timesUsed: Number(p.times_used || 0),
          maxUses: Number(p.max_uses || 0),
          on: p.is_active ? 1 : 0
        };
      }),
      recentPromoClaims,
      gameStats,
      kenoStats: kenoLimiter.getSnapshot(),
      retentionStats,
      reports12h,
      settings: {
        targetRtp: r2(CONFIG.TARGET_RTP * 100),
        kenoRtp: r2(CONFIG.KENO_RTP * 100),
        kenoLimiterEnabled: Boolean(CONFIG.KENO_LIMITER_ENABLED),
        buffaloRtp: r2(CONFIG.BUFFALO_RTP * 100),
        vipBoxRtp: r2(CONFIG.VIP_BOX_RTP * 100),
        agentCommission: r2(CONFIG.AGENT_COMMISSION * 100),
        welcomeBonus: CONFIG.WELCOME_BONUS,
        referralBonus: CONFIG.REFERRAL_BONUS,
        cashbackPercent: CASHBACK.percent,
        cashbackMinLoss: CASHBACK.minLoss,
        firstDepBonusMin: CONFIG.FIRST_DEP_BONUS_MIN,
        firstDepBonusPct: CONFIG.FIRST_DEP_BONUS_PCT,
        wagerReqMult: CONFIG.WAGER_REQ_MULT,
        minDep: CONFIG.MIN_DEP,
        maxDep: CONFIG.MAX_DEP,
        minWd: CONFIG.MIN_WTH,
        maxWd: CONFIG.MAX_WTH,
        dailyWdLimit: CONFIG.DAILY_WTH_LIMIT,
        withdrawalsEnabled: Boolean(CONFIG.WITHDRAWALS_ENABLED),
        chatEnabled: Boolean(CONFIG.CHAT_ENABLED)
      },
      system: {
        databaseConnected: Boolean(HAS_DB && !pool.isMockFallback),
        previewMockFallback: Boolean(pool.isMockFallback),
        botConfigured: HAS_BOT_TOKEN,
        customAdminPin: Boolean(RAW_ADMIN_PIN.length >= 4),
        agentPinConfigured: isAgentConfigured(),
        agentPinEnvManaged: Boolean(RAW_AGENT_PIN.length >= 4),
        ownerExpensePinConfigured: Boolean(String(ENV.OWNER_EXPENSE_PIN || '').trim() || ownerExpensePinHash),
        ownerExpensePinEnvManaged: Boolean(String(ENV.OWNER_EXPENSE_PIN || '').trim()),
        verifyMode: USE_EXTERNAL_VERIFI ? 'External Verify Server' : 'Built-in SMS Ledger',
        verifiUrl: USE_EXTERNAL_VERIFI ? VERIFI_URL : '(built-in /api/verify)',
        verifiTokenSet: USE_EXTERNAL_VERIFI ? Boolean(ENV.VERIFI_TOKEN) : true,
        autoDepMax: AUTO_DEP_MAX,
        sportsApiConfigured: Boolean(ENV.SPORTS_API_URL),
        sportsApiUrl: String(ENV.SPORTS_API_URL || '(virtual sports engine)'),
        sportsApiKeySet: Boolean(ENV.SPORTS_API_KEY)
      }
    };
  });
  res.json(payload);
});
const userRow = u => {
  const vip = evaluateVipStatus({
    totalWagered: u.total_wagered,
    claimedTiers: u.vip_claimed_tiers,
    baseCashbackPercent: CASHBACK.percent
  });
  return {
    id: u.user_id, user_id: u.user_id, name: u.full_name || u.telegram_username, telegram_username: u.telegram_username,
    bal: num(u.balance), balance: num(u.balance),
    bonus_balance: num(u.bonus_balance), wager_requirement_left: num(u.wager_requirement_left),
    first_deposit_completed: u.first_deposit_completed || 'NO',
    st: String(u.status || 'active').toLowerCase(), status: String(u.status || 'active').toLowerCase(),
    total_deposited: num(u.total_deposited), total_wagered: num(u.total_wagered), total_won: num(u.total_won),
    vipTier: vip.tier, vipIcon: vip.icon, vipColor: vip.color, vipCashbackPercent: vip.cashbackPercent,
    withdraw_full_name: String(u.withdraw_full_name || ''),
    withdraw_telebirr: String(u.withdraw_telebirr || ''),
    withdraw_cbe: String(u.withdraw_cbe || ''),
    kyc: num(u.total_deposited) >= CONFIG.MIN_FIRST_DEP ? 'verified' : 'pending', bets: Number(u.bet_count || 0), lim: 5000
  };
};
app.get('/api/admin/master-dashboard', admin, dashboard);
app.get('/api/admin/analytics', admin, dashboard);
app.get('/api/admin/promo-claims', admin, h(async (_req, res) => {
  const claims = await loadRecentPromoClaims((s, p) => pool.query(s, p));
  res.json({ success: true, windowMinutes: 10, claims });
}));

// ---- Role login & Withdrawal Agent Portal (Withdrawals-only permissions) ----
app.get('/api/agent/pin-status', limit('agentstat', 120, 60e3), (_req, res) => {
  res.json({ success: true, configured: isAgentConfigured(), envManaged: Boolean(RAW_AGENT_PIN.length >= 4) });
});

app.post('/api/agent/setup-pin', limit('agentsetup', 10, 60e3), h(async (req, res) => {
  if (isAgentConfigured()) throw new Biz('Withdrawal Agent PIN is already configured. Master Admin can update it from Settings.', 409);
  const pin = String(req.body?.pin || '').trim();
  if (pin.length < 4 || pin.length > 40) throw new Biz('Agent PIN must be 4 to 40 characters');
  if (checkMasterPin(pin)) throw new Biz('Withdrawal Agent PIN must be different from Master Admin PIN');
  const hashed = hashPin(pin);
  await pool.query(`INSERT INTO system_settings (key,value) VALUES ('agent_pin_hash',$1) ON CONFLICT (key) DO UPDATE SET value=$1`, [hashed]);
  agentPinHash = hashed;
  cacheInvalidate('admin:dashboard');
  await pool.query('INSERT INTO admin_actions (actor,action,detail,ip) VALUES ($1,$2,$3,$4)', ['Bootstrap', 'setup-agent-pin', 'Initial Withdrawal Agent PIN configured', req.ip]).catch(() => {});
  res.json({ success: true, message: 'Withdrawal Agent PIN saved! You can sign in now.' });
}));

app.post('/api/admin/set-agent-pin', admin, h(async (req, res) => {
  if (RAW_AGENT_PIN.length >= 4) throw new Biz('AGENT_ADMIN_PIN is set in server environment variables. Update it there to change the Agent PIN.', 400);
  const pin = String(req.body?.pin || '').trim();
  if (pin.length < 4 || pin.length > 40) throw new Biz('Agent PIN must be 4 to 40 characters');
  if (checkMasterPin(pin)) throw new Biz('Withdrawal Agent PIN must be different from Master Admin PIN');
  const hashed = hashPin(pin);
  await pool.query(`INSERT INTO system_settings (key,value) VALUES ('agent_pin_hash',$1) ON CONFLICT (key) DO UPDATE SET value=$1`, [hashed]);
  agentPinHash = hashed;
  cacheInvalidate('admin:dashboard');
  alog(req, 'set-agent-pin', 'Withdrawal Agent PIN updated');
  res.json({ success: true, message: 'Withdrawal Agent PIN updated & active immediately.' });
}));

app.post('/api/auth/admin-login', limit('authpin', 60, 60e3), h(async (req, res) => {
  const f = adminFails.get(req.ip) || { n: 0, t: 0 }, fresh = Date.now() - f.t < 15 * 60e3;
  if (fresh && f.n >= 5) return res.status(429).json({ success: false, message: 'Locked for 15 minutes after 5 failed attempts.' });
  const pin = String(req.body?.pin || '').trim();
  const mode = String(req.body?.mode || 'auto').toLowerCase();
  const actor = String(req.body?.actor || '').trim().slice(0, 40);
  if (!pin) return res.status(403).json({ success: false, message: 'Please enter your PIN.' });

  if (mode === 'agent') {
    if (!isAgentConfigured()) return res.status(403).json({ success: false, message: 'Withdrawal Agent PIN is not configured yet.' });
    if (checkAgentPin(pin)) {
      adminFails.delete(req.ip);
      return res.json({ success: true, role: 'agent', actor: 'Agent: ' + (actor || 'Cashier') });
    }
  } else if (mode === 'admin') {
    if (checkMasterPin(pin)) {
      adminFails.delete(req.ip);
      return res.json({ success: true, role: 'admin', actor: actor || 'Admin' });
    }
  } else {
    if (checkMasterPin(pin)) {
      adminFails.delete(req.ip);
      return res.json({ success: true, role: 'admin', actor: actor || 'Admin' });
    }
    if (checkAgentPin(pin)) {
      adminFails.delete(req.ip);
      return res.json({ success: true, role: 'agent', actor: 'Agent: ' + (actor || 'Cashier') });
    }
  }

  const nextN = (fresh ? f.n : 0) + 1;
  adminFails.set(req.ip, { n: nextN, t: Date.now() });
  const left = Math.max(0, 5 - nextN);
  return res.status(403).json({ success: false, message: left > 0 ? `Invalid PIN! (${left} tries left)` : 'Too many failed attempts! Locked for 15 minutes.' });
}));

app.get('/api/agent/withdrawals', agentAccess, h(async (req, res) => {
  const [pw, wds] = await Promise.all([
    pool.query(`SELECT * FROM transactions WHERE type='WITHDRAWAL' AND status='PENDING' ORDER BY created_at DESC LIMIT 200`),
    pool.query(`SELECT * FROM transactions WHERE type='WITHDRAWAL' ORDER BY created_at DESC LIMIT 100`)
  ]);
  const [pwNamed, wdsNamed] = await Promise.all([
    attachPlayerNames(pw.rows).then(rows => attachFirstDepositInfo(rows, pool)),
    attachPlayerNames(wds.rows).then(rows => attachFirstDepositInfo(rows, pool))
  ]);
  const todayStr = new Date().toISOString().slice(0, 10);
  const pendingAmount = r2(pwNamed.reduce((s, t) => s + num(t.amount), 0));
  let approvedTodayCount = 0, approvedTodayAmount = 0, rejectedCount = 0;
  for (const t of wdsNamed) {
    const st = String(t.status).toUpperCase();
    const dayStr = new Date(t.updated_at || t.created_at).toISOString().slice(0, 10);
    if (st === 'APPROVED' && dayStr === todayStr) {
      approvedTodayCount++;
      approvedTodayAmount = r2(approvedTodayAmount + num(t.amount));
    } else if (st === 'REJECTED') {
      rejectedCount++;
    }
  }
  res.json({
    success: true,
    role: req.role,
    actor: req.actor,
    pendingWithdrawals: pwNamed,
    recentWithdrawals: wdsNamed.map(fmtTx),
    stats: {
      pendingCount: pwNamed.length,
      pendingAmount,
      approvedTodayCount,
      approvedTodayAmount,
      rejectedCount
    }
  });
}));

async function resolveWithdrawalCustomerName(userId, overrideName = '', txnRow = null) {
  const clean = String(overrideName || '').trim().slice(0, 120);
  if (clean) return clean;
  const fromTxn = String(txnRow?.recipient_name || txnRow?.recipientName || '').trim().slice(0, 120);
  if (fromTxn) return fromTxn;
  const u = (await pool.query('SELECT full_name FROM users WHERE user_id=$1', [userId]).catch(() => ({ rows: [] }))).rows[0];
  return String(u?.full_name || '').trim();
}

app.post('/api/agent/check-withdrawal-sms', agentAccess, h(async (req, res) => {
  const txnId = String(req.body.txnId || '').trim();
  const payoutRef = String(req.body.payoutRef || req.body.smsRef || '').trim().toUpperCase().slice(0, 64);
  if (!txnId) throw new Biz('Withdrawal transaction ID required');
  const w = (await pool.query(`SELECT * FROM transactions WHERE txn_id=$1 AND type='WITHDRAWAL'`, [txnId])).rows[0];
  if (!w) throw new Biz('Withdrawal not found', 404);
  const customerName = await resolveWithdrawalCustomerName(w.user_id, req.body.customerName || req.body.name, w);
  const m = await verifyWithdrawalWithGateway({
    txnId, method: w.method, amount: w.amount, recipientAccount: w.sender_account, customerName, ref: payoutRef, actor: req.actor, readOnly: true
  });
  res.json({ success: true, preview: m, customerName });
}));

app.post('/api/agent/match-withdrawal-sms', agentAccess, h(async (req, res) => {
  const txnId = String(req.body.txnId || '').trim();
  const smsRef = String(req.body.smsRef || req.body.payoutRef || '').trim().toUpperCase().slice(0, 64);
  if (!txnId) throw new Biz('Withdrawal transaction ID required');
  const w = (await pool.query(`SELECT * FROM transactions WHERE txn_id=$1 AND type='WITHDRAWAL'`, [txnId])).rows[0];
  if (!w) throw new Biz('Withdrawal not found', 404);
  const customerName = await resolveWithdrawalCustomerName(w.user_id, req.body.customerName || req.body.name, w);
  const m = await verifyWithdrawalWithGateway({
    txnId, method: w.method, amount: w.amount, recipientAccount: w.sender_account, customerName, ref: smsRef, actor: req.actor, readOnly: false
  });
  if (!m.matched) throw new Biz(m.reason || 'No matching Sent_Locked payout SMS found');
  await pool.query(
    `UPDATE transactions SET payout_ref=$1,payout_verified=TRUE,agent_assigned=COALESCE(NULLIF($2,''),agent_assigned),updated_at=NOW() WHERE txn_id=$3`,
    [m.ref, m.agentName || '', txnId]
  );
  cacheInvalidate('admin:dashboard');
  alog(req, 'agent-match-withdrawal-sms', `${txnId} <-> ${m.ref} (${m.agentName || 'Owner'})`);
  res.json({ success: true, match: m, message: `Withdrawal ${txnId} verified against ${m.bank} SMS (${m.ref}, ${m.agentName || 'Owner'})` });
}));

app.post('/api/agent/approve-withdrawal', agentAccess, h(async (req, res) => {
  const txnId = String(req.body.txnId || '');
  const payoutRef = String(req.body.payoutRef || '').trim().toUpperCase().slice(0, 64);
  if (!txnId) throw new Biz('Transaction ID required');
  const row = await tx(async c => {
    const cur = (await c.query(`SELECT * FROM transactions WHERE txn_id=$1 AND type='WITHDRAWAL' FOR UPDATE`, [txnId])).rows[0];
    if (!cur || cur.status !== 'PENDING') throw new Biz('Withdrawal already processed or not found');
    const fd = await checkUserFirstDeposit(c, cur.user_id);
    if (!fd.ok) throw new Biz(ADMIN_NO_FIRST_DEP_MSG, 400, { code: 'NO_FIRST_DEPOSIT' });
    const r = await c.query(
      `UPDATE transactions SET status='APPROVED',remarks=$1,processed_by=$2,updated_at=NOW() WHERE txn_id=$3 AND type='WITHDRAWAL' AND status='PENDING' RETURNING user_id,amount,method,sender_account,recipient_name`,
      [`Payout completed by ${req.actor}`, req.actor, txnId]
    );
    if (!r.rowCount) throw new Biz('Withdrawal already processed or not found');
    return r.rows[0];
  });
  let matched = null;
  try {
    const customerName = await resolveWithdrawalCustomerName(row.user_id, req.body.customerName || req.body.name, row);
    matched = await verifyWithdrawalWithGateway({
      txnId, method: row.method, amount: row.amount, recipientAccount: row.sender_account, customerName, ref: payoutRef, actor: req.actor, readOnly: false
    });
    if (matched?.matched) {
      await pool.query(`UPDATE transactions SET payout_ref=$1,payout_verified=TRUE,agent_assigned=COALESCE(NULLIF($2,''),agent_assigned) WHERE txn_id=$3`, [matched.ref, matched.agentName || '', txnId]);
    } else if (payoutRef) {
      await pool.query(`UPDATE transactions SET payout_ref=$1 WHERE txn_id=$2`, [payoutRef, txnId]);
    }
  } catch (_) {}
  cacheInvalidate('admin:dashboard');
  alog(req, 'agent-approve-withdrawal', `${txnId}${matched?.matched ? ' smsVerified=' + matched.ref : ''}`);
  notify(row.user_id, `Your withdrawal of ${fmt(row.amount)} ETB was paid out via ${row.method}.`);
  res.json({ success: true, payoutVerified: Boolean(matched?.matched), payoutRef: matched?.ref || payoutRef || '', match: matched || null, message: `Withdrawal ${txnId} marked completed${matched?.matched ? ' (SMS verified)' : ''}` });
}));

app.post('/api/agent/reject-withdrawal', agentAccess, h(async (req, res) => {
  const txnId = String(req.body.txnId || '');
  if (!txnId) throw new Biz('Transaction ID required');
  const reason = String(req.body.reason || '').trim().slice(0, 200) || 'Rejected by withdrawal agent (refunded)';
  const out = await tx(async c => {
    const t = (await c.query(`SELECT * FROM transactions WHERE txn_id=$1 AND type='WITHDRAWAL' AND status='PENDING' FOR UPDATE`, [txnId])).rows[0];
    if (!t) throw new Biz('Withdrawal not found or already processed');
    const amt = num(t.amount), u = (await c.query('SELECT balance FROM users WHERE user_id=$1 FOR UPDATE', [t.user_id])).rows[0];
    const before = num(u.balance), after = r2(before + amt);
    await c.query('UPDATE users SET balance=$1 WHERE user_id=$2', [after, t.user_id]);
    await c.query(`UPDATE transactions SET status='REJECTED',remarks=$1,processed_by=$2,updated_at=NOW() WHERE txn_id=$3`, [reason, req.actor, txnId]);
    await audit(c, t.user_id, 'WITHDRAWAL_REFUND', amt, before, after, txnId);
    return { amt, uid: t.user_id, reason };
  });
  cacheInvalidate('admin:dashboard');
  alog(req, 'agent-reject-withdrawal', `${txnId} refund ${out.amt} reason=${out.reason}`);
  notify(out.uid, `Your withdrawal of ${fmt(out.amt)} ETB was rejected and the money was returned to your balance.\nReason: ${out.reason}`);
  res.json({ success: true, message: `Withdrawal ${txnId} rejected, ${out.amt} ETB refunded to ${out.uid}` });
}));

app.get('/api/admin/reports-12h', admin, h(async (req, res) => {
  const [retentionStats, reports] = await Promise.all([
    getRetentionStats(pool),
    getReports12h(pool, Math.min(200, parseInt(req.query.limit || '100', 10) || 100))
  ]);
  res.json({ success: true, retentionStats, reports });
}));

app.post('/api/admin/run-12h-audit', admin, h(async (req, res) => {
  const out = await runTwelveHourAuditAndPrune(pool, { actor: req.actor, ip: req.ip });
  cacheInvalidate('admin:dashboard');
  res.json({
    ...out,
    message: `12h Audit complete: ${out.reportsCreated} summaries created, ${out.purgedBets} bets & ${out.purgedAuditLogs} audit logs pruned`
  });
}));

app.post('/api/admin/test-verify', admin, h(async (_req, res) => {
  if (!USE_EXTERNAL_VERIFI) {
    return res.json({ success: true, mode: 'local', message: 'Built-in SMS verification engine active on this server.' });
  }
  if (!ENV.VERIFI_TOKEN) {
    throw new Biz('VERIFI_TOKEN is not set in server environment variables.', 400);
  }
  try {
    const g = await verifyWithGateway('TESTPING0000', 100);
    const st = String(g.body?.status || 'Reachable');
    res.json({
      success: true,
      mode: 'external',
      url: VERIFI_URL,
      gatewayStatus: st,
      message: `Connected to verify server (${VERIFI_URL}) — status: ${st}`
    });
  } catch (e) {
    if (e instanceof Biz) throw e;
    throw new Biz(`Could not reach verify server (${VERIFI_URL}): ${e.message}`, 503);
  }
}));

app.post('/api/admin/sms-parse-test', admin, h(async (req, res) => {
  const message = String(req.body?.message || '');
  const sender = String(req.body?.sender || '');
  if (!message.trim()) throw new Biz('Paste a sample Telebirr or CBE SMS message to test');
  const c = smsParsers.classify(message, sender);
  const amount = smsParsers.extractAmount(c.msg);
  const balance = smsParsers.extractBalance(c.msg);
  const party = smsParsers.extractParty(c.msg, c.isIncoming, c.bank);
  const category = smsParsers.detectCategory(c.msg, c.isIncoming);
  const ft = c.isCbe ? smsParsers.extractDirectFt(c.msg) : null;
  const v2 = c.isCbe ? smsParsers.extractV2Code(c.msg) : null;
  const tbRef = !c.isCbe ? smsParsers.extractTelebirrRef(c.msg) : null;
  res.json({
    success: true,
    dryRun: true,
    bank: c.bank,
    txType: c.isIncoming ? 'Received' : (c.isOutgoing ? 'Transferred' : 'Ignored'),
    category,
    amount,
    balance,
    party,
    ref: ft || tbRef || null,
    v2Code: v2 || null,
    parsedInput: smsParsers.parseVerifyInput('', message)
  });
}));

app.post('/api/admin/reset-launch-db', admin, h(async (req, res) => {
  if (String(req.body?.confirm || '').trim().toUpperCase() !== 'RESET 200K') {
    throw new Biz('Type RESET 200K to confirm wiping test users/data and restoring the 200,000 ETB vault');
  }
  const vaultStart = Math.max(50000, Math.min(10000000, r2(req.body?.vaultBalance || 200000)));
  await tx(async c => {
    await c.query(`TRUNCATE TABLE daily_mission_progress, tournament_settlements, tournament_entries, promo_redemptions, chat_rain_claims, chat_rain_drops, balance_audit_logs, universal_bets, sports_bets, transactions, game_12h_reports, chat_messages, admin_actions, cbe_transactions, telebirr_transactions, owner_agent_ledger, users RESTART IDENTITY CASCADE`);
    await c.query(`UPDATE casino_vault SET vault_balance=$1,total_wagered=0,total_payouts=0,gross_profit=0,total_bonus_awarded=0,updated_at=NOW() WHERE id=1`, [vaultStart]);
    await c.query(`UPDATE system_settings SET value='0' WHERE key='owner_wallet_balance'`);
    await c.query(`UPDATE promo_codes SET times_used=0`);
  });
  for (const k in vaultPending) vaultPending[k] = 0;
  vaultBalanceCache = vaultStart;
  flights.clear();
  cache.invalidate('');
  alog(req, 'reset-launch-db', `restored 0 users, vault=${vaultStart}`);
  res.json({ success: true, vaultBalance: vaultStart, message: `Database restored for launch! All test accounts cleared and Casino Vault set to ${vaultStart.toLocaleString('en-US')} ETB.` });
}));

const dbMigrationState = {
  running: false,
  mode: null,
  startedAt: null,
  finishedAt: null,
  progress: null,
  result: null,
  error: null
};

function getDbMigrationEnvSummary() {
  const sourceUrl = String(ENV.SOURCE_DATABASE_URL || '').trim();
  const targetUrl = String(ENV.TARGET_DATABASE_URL || ENV.DATABASE_URL || '').trim();
  const activeUrl = String(ENV.DATABASE_URL || '').trim();
  const source = extractMaskedDbInfo(sourceUrl);
  const target = extractMaskedDbInfo(targetUrl);
  const active = extractMaskedDbInfo(activeUrl);
  const sameDb = Boolean(sourceUrl && targetUrl && sourceUrl === targetUrl);
  const activeIsSource = Boolean(activeUrl && sourceUrl && activeUrl === sourceUrl);
  const activeIsTarget = Boolean(activeUrl && targetUrl && activeUrl === targetUrl && !sameDb);
  const canRun = Boolean(source.configured && target.configured && !sameDb);
  return { source, target, active, sameDb, activeIsSource, activeIsTarget, canRun, sourceUrl, targetUrl };
}

app.get('/api/admin/db-migration/status', admin, (_req, res) => {
  const envInfo = getDbMigrationEnvSummary();
  res.json({
    success: true,
    active: envInfo.active,
    source: envInfo.source,
    target: envInfo.target,
    sameDb: envInfo.sameDb,
    activeIsSource: envInfo.activeIsSource,
    activeIsTarget: envInfo.activeIsTarget,
    canRun: envInfo.canRun,
    running: dbMigrationState.running,
    mode: dbMigrationState.mode,
    startedAt: dbMigrationState.startedAt,
    finishedAt: dbMigrationState.finishedAt,
    progress: dbMigrationState.progress,
    result: dbMigrationState.result,
    error: dbMigrationState.error
  });
});

app.post('/api/admin/db-migration/run', admin, h(async (req, res) => {
  const mode = String(req.body?.mode || 'full').trim().toLowerCase();
  if (!['full', 'delta', 'verify'].includes(mode)) {
    throw new Biz('Invalid migration mode (expected full, delta, or verify)');
  }
  if (dbMigrationState.running) {
    throw new Biz('A database migration or verification job is already running', 409);
  }
  const envInfo = getDbMigrationEnvSummary();
  if (!envInfo.source.configured) {
    throw new Biz('Set SOURCE_DATABASE_URL (Neon URL) in AletCloud Environment Variables first');
  }
  if (!envInfo.target.configured) {
    throw new Biz('Set TARGET_DATABASE_URL or DATABASE_URL (AletCloud URL) in Environment Variables first');
  }
  if (envInfo.sameDb) {
    throw new Biz('SOURCE_DATABASE_URL and Target DATABASE_URL cannot point to the same database');
  }
  if (envInfo.activeIsTarget && mode !== 'verify' && req.body?.allowLiveOverwrite !== true) {
    throw new Biz('App is already live on AletCloud — Copy/Delta from Neon is locked to protect new AletCloud player bets. Use Verify Counts instead.');
  }

  dbMigrationState.running = true;
  dbMigrationState.mode = mode;
  dbMigrationState.startedAt = new Date().toISOString();
  dbMigrationState.finishedAt = null;
  dbMigrationState.error = null;
  dbMigrationState.result = null;
  dbMigrationState.progress = { phase: 'starting', message: 'Starting migration job...' };
  alog(req, 'db-migration', `started mode=${mode} -> ${envInfo.target.host}`);

  migrateDatabase({
    sourceUrl: envInfo.sourceUrl,
    targetUrl: envInfo.targetUrl,
    verifyOnly: mode === 'verify',
    sinceHours: mode === 'delta' ? 2 : 0,
    batchSize: 400,
    onProgress: p => { dbMigrationState.progress = p; }
  })
    .then(async out => {
      dbMigrationState.running = false;
      dbMigrationState.finishedAt = new Date().toISOString();
      dbMigrationState.progress = { phase: 'done', message: out.verification?.ok ? '100% Verified Match!' : 'Completed with differences — check table below' };
      dbMigrationState.result = {
        tables: out.verification?.tables || [],
        financialChecks: out.verification?.financialChecks || [],
        ok: Boolean(out.verification?.ok),
        copyResults: out.copyResults || []
      };
      if (mode !== 'verify' && envInfo.targetUrl === String(ENV.DATABASE_URL || '').trim()) {
        cache.invalidate('');
        await loadSettings().catch(() => {});
        await refreshVaultCache().catch(() => {});
      }
    })
    .catch(err => {
      dbMigrationState.running = false;
      dbMigrationState.finishedAt = new Date().toISOString();
      dbMigrationState.error = err.message || 'Migration failed';
      dbMigrationState.progress = { phase: 'error', message: dbMigrationState.error };
    });

  res.json({
    success: true,
    started: true,
    mode,
    message: `Started ${mode} migration check in background — watch live status below.`
  });
}));

// ---- Dynamic Deposit Accounts Switcher + Multi-Agent Finance + Owner Sent SMS Deduction ----
app.get('/api/admin/payment-accounts', admin, h(async (_req, res) => {
  const [accs, ags] = await Promise.all([
    pool.query(`SELECT id,method,account_name,account_number,owner_label,sms_agent_id,is_active,is_primary,notes,created_at FROM payment_accounts ORDER BY method ASC, is_primary DESC, id ASC`),
    pool.query(`SELECT id,name,match_text,active FROM sms_agents ORDER BY id ASC`).catch(() => ({ rows: [] }))
  ]);
  res.json({ success: true, accounts: accs.rows, smsAgents: ags.rows });
}));

app.post('/api/admin/payment-accounts', admin, h(async (req, res) => {
  const id = req.body.id ? parseInt(req.body.id, 10) : null;
  const method = PAY_METHODS.includes(req.body.method) ? req.body.method : 'Telebirr';
  const accountName = String(req.body.accountName || '').trim().slice(0, 120);
  const accountNumber = String(req.body.accountNumber || '').trim().slice(0, 64);
  const ownerLabel = String(req.body.ownerLabel || 'Owner').trim().slice(0, 80) || 'Owner';
  const smsAgentId = req.body.smsAgentId ? parseInt(req.body.smsAgentId, 10) : null;
  const isActive = req.body.isActive !== false && req.body.isActive !== 'false';
  const isPrimary = Boolean(req.body.isPrimary);
  const notes = String(req.body.notes || '').trim().slice(0, 200);
  if (!accountName || !accountNumber) throw new Biz('Account name and number are required');

  const row = await tx(async c => {
    if (isPrimary) {
      await c.query(`UPDATE payment_accounts SET is_primary=FALSE WHERE method=$1`, [method]);
    }
    if (id && Number.isInteger(id)) {
      const r = await c.query(
        `UPDATE payment_accounts SET method=$1,account_name=$2,account_number=$3,owner_label=$4,sms_agent_id=$5,is_active=$6,is_primary=$7,notes=$8 WHERE id=$9 RETURNING *`,
        [method, accountName, accountNumber, ownerLabel, smsAgentId, isPrimary ? true : isActive, isPrimary, notes, id]
      );
      if (!r.rowCount) throw new Biz('Account not found', 404);
      return r.rows[0];
    }
    const r = await c.query(
      `INSERT INTO payment_accounts (method,account_name,account_number,owner_label,sms_agent_id,is_active,is_primary,notes)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [method, accountName, accountNumber, ownerLabel, smsAgentId, isPrimary ? true : isActive, isPrimary, notes]
    );
    return r.rows[0];
  });
  cacheInvalidate('public:accounts');
  cacheInvalidate('admin:dashboard');
  alog(req, 'save-payment-account', `${method} ${accountName} (${accountNumber}) [${ownerLabel}] primary=${isPrimary}`);
  res.json({ success: true, account: row, message: `${method} account ${accountName} saved` });
}));

app.post('/api/admin/payment-accounts/toggle', admin, h(async (req, res) => {
  const id = parseInt(req.body.id, 10);
  const makePrimary = Boolean(req.body.setPrimary);
  if (!Number.isInteger(id)) throw new Biz('Valid account id required');
  const row = await tx(async c => {
    const cur = (await c.query(`SELECT * FROM payment_accounts WHERE id=$1 FOR UPDATE`, [id])).rows[0];
    if (!cur) throw new Biz('Account not found', 404);
    if (makePrimary) {
      await c.query(`UPDATE payment_accounts SET is_primary=FALSE WHERE method=$1`, [cur.method]);
      const up = await c.query(`UPDATE payment_accounts SET is_primary=TRUE,is_active=TRUE WHERE id=$1 RETURNING *`, [id]);
      return up.rows[0];
    }
    const up = await c.query(`UPDATE payment_accounts SET is_active=NOT is_active WHERE id=$1 RETURNING *`, [id]);
    return up.rows[0];
  });
  cacheInvalidate('public:accounts');
  cacheInvalidate('admin:dashboard');
  alog(req, makePrimary ? 'set-primary-account' : 'toggle-account', `${row.method} ${row.account_name} (${row.account_number})`);
  res.json({ success: true, account: row, message: makePrimary ? `${row.account_name} is now active & primary for ${row.method}` : `${row.account_name} ${row.is_active ? 'enabled' : 'disabled'}` });
}));

app.post('/api/admin/payment-accounts/delete', admin, h(async (req, res) => {
  const id = parseInt(req.body.id, 10);
  if (!Number.isInteger(id)) throw new Biz('Valid account id required');
  const r = await pool.query(`DELETE FROM payment_accounts WHERE id=$1 RETURNING method,account_name`, [id]);
  if (!r.rowCount) throw new Biz('Account not found', 404);
  cacheInvalidate('public:accounts');
  res.json({ success: true, message: `Deleted ${r.rows[0].method} account ${r.rows[0].account_name}` });
}));

app.get('/api/admin/finance-report', admin, h(async (req, res) => {
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
  const host = req.headers['x-forwarded-host'] || req.get('host');
  const base = `${proto}://${host}`;
  const tok = smsVerifier.getTokens();
  const [accsRes, smsAgRes, ownerBalRes, ledgerRes, depAggRes, wdAggRes, ledgerAggRes, unvWdRes, cbeSmsRes, tbSmsRes] = await Promise.all([
    pool.query(`SELECT id,method,account_name,account_number,owner_label,sms_agent_id,is_active,is_primary,notes,created_at FROM payment_accounts ORDER BY method ASC, is_primary DESC, id ASC`),
    pool.query(`SELECT id,name,token,match_text,active,created_at FROM sms_agents ORDER BY id ASC`).catch(() => ({ rows: [] })),
    pool.query(`SELECT value FROM system_settings WHERE key='owner_wallet_balance'`).catch(() => ({ rows: [] })),
    pool.query(`SELECT * FROM owner_agent_ledger ORDER BY id DESC LIMIT 200`).catch(() => ({ rows: [] })),
    pool.query(`SELECT COALESCE(NULLIF(TRIM(agent_assigned),''),'Owner') AS agent_assigned,COUNT(*)::int AS cnt,COALESCE(SUM(amount),0) AS total FROM transactions WHERE type='DEPOSIT' AND status='APPROVED' GROUP BY 1`),
    pool.query(`SELECT COALESCE(NULLIF(TRIM(agent_assigned),''),'') AS agent_assigned,COALESCE(NULLIF(TRIM(processed_by),''),'') AS processed_by,COUNT(*)::int AS cnt,COALESCE(SUM(amount),0) AS total,COUNT(*) FILTER (WHERE payout_verified=TRUE)::int AS verified_cnt,COALESCE(SUM(amount) FILTER (WHERE payout_verified=TRUE),0) AS verified_total FROM transactions WHERE type='WITHDRAWAL' AND status='APPROVED' GROUP BY 1,2`),
    pool.query(`SELECT entry_type,COALESCE(NULLIF(TRIM(agent_name),''),'Owner') AS agent_name,COALESCE(SUM(amount),0) AS total FROM owner_agent_ledger GROUP BY 1,2`).catch(() => ({ rows: [] })),
    pool.query(`SELECT txn_id,user_id,username,method,amount,sender_account,agent_assigned,processed_by,payout_ref,payout_verified,status,created_at,updated_at FROM transactions WHERE type='WITHDRAWAL' AND status IN ('PENDING','APPROVED') AND COALESCE(payout_verified,FALSE)=FALSE ORDER BY created_at DESC LIMIT 50`),
    pool.query(`SELECT * FROM cbe_transactions ORDER BY id DESC LIMIT 40`).catch(() => ({ rows: [] })),
    pool.query(`SELECT * FROM telebirr_transactions ORDER BY id DESC LIMIT 40`).catch(() => ({ rows: [] }))
  ]);

  const ownerWalletBalance = r2(num(ownerBalRes.rows[0]?.value || 0));
  const agentNameById = new Map(smsAgRes.rows.map(a => [a.id, a.name]));

  const { agentSummary, systemSummary } = buildFinanceSummary({
    accounts: accsRes.rows,
    smsAgents: smsAgRes.rows,
    depositBuckets: depAggRes.rows,
    withdrawalBuckets: wdAggRes.rows,
    ledgerBuckets: ledgerAggRes.rows
  });

  const smsFeed = [
    ...cbeSmsRes.rows.map(x => ({
      bank: 'CBE', id: x.id, txType: x.tx_type, amount: num(x.amount), ref: x.ref_no || x.v2_code || '',
      party: x.sender_name || '', recipientAccount: x.recipient_account || '', balance: x.balance != null ? num(x.balance) : null,
      status: x.status, agentName: x.agent_id ? (agentNameById.get(x.agent_id) || `Agent #${x.agent_id}`) : 'Owner',
      claimedUserId: x.claimed_by_user_id || '', claimedUsername: x.claimed_by_username || '', claimedTxnId: x.claimed_txn_id || '',
      createdAt: x.created_at
    })),
    ...tbSmsRes.rows.map(x => ({
      bank: 'Telebirr', id: x.id, txType: x.tx_type, amount: num(x.amount), ref: x.ref_no || '',
      party: x.sender_name || '', recipientAccount: x.recipient_account || '', balance: x.balance != null ? num(x.balance) : null,
      status: x.status, agentName: x.agent_id ? (agentNameById.get(x.agent_id) || `Agent #${x.agent_id}`) : 'Owner',
      claimedUserId: x.claimed_by_user_id || '', claimedUsername: x.claimed_by_username || '', claimedTxnId: x.claimed_txn_id || '',
      createdAt: x.created_at
    }))
  ].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)).slice(0, 60);

  const unvWds = await attachPlayerNames(unvWdRes.rows);

  const enrichedLedger = ledgerRes.rows.map(r => ({ ...r, ...parseLedgerEntry(r) }));
  const ledgerSummary = summarizeLedgerEntries(enrichedLedger);

  res.json({
    success: true,
    ownerWalletBalance,
    ownerExpensePinConfigured: Boolean(String(ENV.OWNER_EXPENSE_PIN || '').trim() || ownerExpensePinHash),
    ownerExpensePinEnvManaged: Boolean(String(ENV.OWNER_EXPENSE_PIN || '').trim()),
    accounts: accsRes.rows,
    smsAgents: smsAgRes.rows.map(a => ({ ...a, webhookUrl: `${base}/webhook/sms?token=${a.token}` })),
    ownerWebhookUrl: `${base}/webhook/sms?token=${tok.secretToken}`,
    verifyUrl: `${base}/api/verify?token=${tok.verifyToken}`,
    secretToken: tok.secretToken,
    agentSummary,
    systemSummary,
    ledger: enrichedLedger,
    ledgerSummary,
    smsFeed,
    unverifiedWithdrawals: unvWds
  });
}));

app.post('/api/admin/owner-expense-pin', admin, h(async (req, res) => {
  if (String(ENV.OWNER_EXPENSE_PIN || '').trim()) {
    throw new Biz('OWNER_EXPENSE_PIN is managed via server environment variables.', 400);
  }
  const newPin = String(req.body.newPassword || req.body.pin || '').trim();
  if (newPin.length < 4 || newPin.length > 64) {
    throw new Biz('Owner expense password must be 4 to 64 characters');
  }
  if (ownerExpensePinHash) {
    const authRes = verifyOwnerExpenseAuth({
      password: req.body.currentPassword || req.body.ownerPassword,
      envPin: '',
      dbHash: ownerExpensePinHash
    });
    if (!authRes.ok) throw new Biz('Current Owner expense password is incorrect', 403);
  }
  const hashed = hashOwnerPassword(newPin);
  await pool.query(`INSERT INTO system_settings (key,value) VALUES ('owner_expense_pin_hash',$1) ON CONFLICT (key) DO UPDATE SET value=$1`, [hashed]);
  ownerExpensePinHash = hashed;
  cacheInvalidate('admin:dashboard');
  alog(req, 'set-owner-expense-pin', 'Owner expense password updated');
  res.json({ success: true, message: 'Owner expense password saved!' });
}));

app.post('/api/admin/owner-expense', admin, h(async (req, res) => {
  const authRes = verifyOwnerExpenseAuth({
    password: req.body.ownerPassword || req.body.password,
    envPin: ENV.OWNER_EXPENSE_PIN,
    dbHash: ownerExpensePinHash
  });
  if (!authRes.ok) {
    throw new Biz(authRes.reason, authRes.notConfigured ? 400 : 403);
  }
  const parsed = validateExpenseInput(req.body);
  if (!parsed.ok) throw new Biz(parsed.error, 400);
  const d = parsed.data;

  const out = await tx(async db => {
    const cur = await db.query(`SELECT value FROM system_settings WHERE key='owner_wallet_balance'`);
    const before = r2(num(cur.rows[0]?.value || 0));
    const after = d.deductWallet ? r2(before - d.amount) : before;
    await db.query(
      `INSERT INTO owner_agent_ledger (entry_type,method,agent_name,amount,bank_ref,owner_balance_before,owner_balance_after,raw_sms,notes,actor)
       VALUES ('OWNER_EXPENSE',$1,$2,$3,$4,$5,$6,$7,$8,'Owner')`,
      [d.method, d.agentName, d.amount, d.bankRef, before, after, d.depTxnId || '', d.formattedNotes]
    );
    if (d.deductWallet) {
      await db.query(`INSERT INTO system_settings (key,value) VALUES ('owner_wallet_balance',$1) ON CONFLICT (key) DO UPDATE SET value=$1`, [String(after)]);
    }
    return { before, after };
  });
  cacheInvalidate('admin:dashboard');
  alog(req, 'owner-expense', `${d.category} ${d.amount} ETB ref=${d.bankRef}${d.depTxnId ? ' txn=' + d.depTxnId : ''} bucket=${d.agentName}`);
  res.json({
    success: true,
    ownerWalletBalance: out.after,
    message: `Recorded ${fmt(d.amount)} ETB outgoing expense (${d.bankRef}) under ${d.agentName}`
  });
}));

app.post('/api/admin/owner-balance', admin, h(async (req, res) => {
  const action = String(req.body.action || 'SET').toUpperCase();
  const amt = r2(req.body.amount);
  const notes = String(req.body.notes || 'Manual owner balance update').trim().slice(0, 200);
  if (!Number.isFinite(amt) || amt < 0 || amt > 100000000) throw new Biz('Valid non-negative amount required');
  if (!['SET', 'ADD', 'DEDUCT'].includes(action)) throw new Biz('Action must be SET, ADD, or DEDUCT');

  const out = await tx(async c => {
    const r = await c.query(`SELECT value FROM system_settings WHERE key='owner_wallet_balance'`);
    const before = r2(num(r.rows[0]?.value || 0));
    const after = action === 'SET' ? amt : (action === 'ADD' ? r2(before + amt) : r2(Math.max(0, before - amt)));
    await c.query(`INSERT INTO system_settings (key,value) VALUES ('owner_wallet_balance',$1) ON CONFLICT (key) DO UPDATE SET value=$1`, [String(after)]);
    await c.query(
      `INSERT INTO owner_agent_ledger (entry_type,method,agent_name,amount,owner_balance_before,owner_balance_after,notes,actor)
       VALUES ('OWNER_MANUAL_ADJ','Wallet','Owner',$1,$2,$3,$4,$5)`,
      [amt, before, after, `${action}: ${notes}`, req.actor]
    );
    return { before, after };
  });
  alog(req, 'owner-balance', `${action} ${amt} -> ${out.after}`);
  res.json({ success: true, ownerWalletBalance: out.after, message: `Owner balance updated to ${fmt(out.after)} ETB` });
}));

app.post('/api/admin/owner-send-sms', admin, h(async (req, res) => {
  const rawSms = String(req.body.rawSms || '').trim();
  const entryType = req.body.entryType === 'AGENT_TO_OWNER' ? 'AGENT_TO_OWNER' : 'OWNER_TO_AGENT';
  const accountId = req.body.accountId ? parseInt(req.body.accountId, 10) : null;
  let agentName = String(req.body.agentName || '').trim().slice(0, 80);
  if (!rawSms) throw new Biz('Paste the outgoing Telebirr or CBE SMS message');

  const c = smsParsers.classify(rawSms, '');
  if (!c.isIncoming && !c.isOutgoing) throw new Biz('Could not recognize this as a Telebirr or CBE transfer SMS');
  const amt = r2(smsParsers.extractAmount(c.msg));
  if (!(amt > 0)) throw new Biz('Could not extract transfer amount from SMS');
  const postSmsBal = smsParsers.extractBalance(c.msg);
  const party = smsParsers.extractParty(c.msg, c.isIncoming, c.bank);
  const recipientAcc = smsParsers.extractRecipientAccount(c.msg, c.bank);
  const ref = c.isCbe
    ? (smsParsers.extractDirectFt(c.msg) || smsParsers.extractV2Code(c.msg))
    : smsParsers.extractTelebirrRef(c.msg);
  if (!ref) throw new Biz('Transaction reference / receipt code not found in SMS');

  const out = await tx(async db => {
    let targetAcc = null;
    if (accountId && Number.isInteger(accountId)) {
      targetAcc = (await db.query(`SELECT * FROM payment_accounts WHERE id=$1`, [accountId])).rows[0] || null;
    } else if (recipientAcc) {
      const allAccs = (await db.query(`SELECT * FROM payment_accounts`)).rows;
      targetAcc = allAccs.find(a => a.method === c.bank && smsParsers.accountLastDigitsMatch(a.account_number, recipientAcc))
        || allAccs.find(a => smsParsers.accountLastDigitsMatch(a.account_number, recipientAcc))
        || null;
    }
    if (!agentName) agentName = targetAcc?.owner_label || party || 'Agent 1';

    const cur = await db.query(`SELECT value FROM system_settings WHERE key='owner_wallet_balance'`);
    const before = r2(num(cur.rows[0]?.value || 0));
    const after = entryType === 'AGENT_TO_OWNER' ? r2(before + amt) : r2(before - amt);

    await db.query(
      `INSERT INTO owner_agent_ledger (entry_type,method,agent_name,account_id,amount,bank_ref,owner_balance_before,owner_balance_after,raw_sms,notes,actor)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [entryType, c.bank, agentName, targetAcc?.id || null, amt, ref.toUpperCase(), before, after, rawSms.slice(0, 1000), `${c.bank} ${party} ${recipientAcc}`.trim(), req.actor]
    );
    await db.query(`INSERT INTO system_settings (key,value) VALUES ('owner_wallet_balance',$1) ON CONFLICT (key) DO UPDATE SET value=$1`, [String(after)]);
    return { before, after, agentName, ref, amt, bank: c.bank, party, recipientAcc, postSmsBal };
  });

  alog(req, 'owner-send-sms', `${entryType} ${out.bank} ${out.amt} ref=${out.ref} agent=${out.agentName} bal=${out.after}`);
  res.json({
    success: true,
    ...out,
    ownerWalletBalance: out.after,
    message: entryType === 'OWNER_TO_AGENT'
      ? `Deducted ${fmt(out.amt)} ETB from Owner Wallet & credited ${out.agentName} float (Ref: ${out.ref})`
      : `Added ${fmt(out.amt)} ETB returned by ${out.agentName} to Owner Wallet (Ref: ${out.ref})`
  });
}));

app.post('/api/admin/check-withdrawal-sms', admin, h(async (req, res) => {
  const txnId = String(req.body.txnId || '').trim();
  const smsRef = String(req.body.smsRef || req.body.payoutRef || '').trim().toUpperCase().slice(0, 64);
  if (!txnId) throw new Biz('Withdrawal transaction ID required');
  const w = (await pool.query(`SELECT * FROM transactions WHERE txn_id=$1 AND type='WITHDRAWAL'`, [txnId])).rows[0];
  if (!w) throw new Biz('Withdrawal not found', 404);
  const customerName = await resolveWithdrawalCustomerName(w.user_id, req.body.customerName || req.body.name, w);
  const m = await verifyWithdrawalWithGateway({
    txnId, method: w.method, amount: w.amount, recipientAccount: w.sender_account, customerName, ref: smsRef, actor: req.actor, readOnly: true
  });
  res.json({ success: true, preview: m, customerName });
}));

app.post('/api/admin/match-withdrawal-sms', admin, h(async (req, res) => {
  const txnId = String(req.body.txnId || '').trim();
  const smsRef = String(req.body.smsRef || req.body.payoutRef || '').trim().toUpperCase();
  if (!txnId) throw new Biz('Withdrawal transaction ID required');
  const w = (await pool.query(`SELECT * FROM transactions WHERE txn_id=$1 AND type='WITHDRAWAL'`, [txnId])).rows[0];
  if (!w) throw new Biz('Withdrawal not found', 404);
  const customerName = await resolveWithdrawalCustomerName(w.user_id, req.body.customerName || req.body.name, w);
  const m = await verifyWithdrawalWithGateway({
    txnId, method: w.method, amount: w.amount, recipientAccount: w.sender_account, customerName, ref: smsRef, actor: req.actor, readOnly: false
  });
  if (!m.matched) throw new Biz(m.reason || 'No matching outgoing SMS found');
  await pool.query(
    `UPDATE transactions SET payout_ref=$1,payout_verified=TRUE,agent_assigned=COALESCE(NULLIF($2,''),agent_assigned),updated_at=NOW() WHERE txn_id=$3`,
    [m.ref, m.agentName || '', txnId]
  );
  cacheInvalidate('admin:dashboard');
  alog(req, 'match-withdrawal-sms', `${txnId} <-> ${m.ref} (${m.agentName || 'Owner'})`);
  res.json({ success: true, match: m, message: `Withdrawal ${txnId} verified against ${m.bank} SMS (${m.ref}, ${m.agentName || 'Owner'})` });
}));

app.get('/api/admin/users', admin, h(async (req, res) => {
  const s = String(req.query.q || '').trim(), page = Math.max(0, parseInt(req.query.page || '0', 10) || 0);
  const r = await pool.query(`SELECT u.*,(SELECT COUNT(*) FROM universal_bets b WHERE b.user_id=u.user_id) AS bet_count FROM users u
    WHERE ($1::text='' OR u.user_id ILIKE $2 OR u.telegram_username ILIKE $2 OR u.full_name ILIKE $2) ORDER BY u.balance DESC LIMIT 100 OFFSET $3`, [s, `%${s}%`, page * 100]);
  res.json({ success: true, users: r.rows.map(userRow), page });
}));
app.get('/api/admin/audit', admin, h(async (_q, res) => {
  const r = await pool.query('SELECT * FROM admin_actions ORDER BY id DESC LIMIT 200');
  res.json({ success: true, log: r.rows });
}));

app.post('/api/admin/approve-deposit', admin, h(async (req, res) => {
  const txnId = String(req.body.txnId || ''); if (!txnId) throw new Biz('Transaction ID required');
  const bankRef = String(req.body.bankRef || '').trim().slice(0, 40).toUpperCase() || null;   // bank/Telebirr reference: a reused one is rejected (409)
  const out = await tx(async c => {
    const t = (await c.query(`SELECT * FROM transactions WHERE txn_id=$1 AND type='DEPOSIT' AND status='PENDING' FOR UPDATE`, [txnId])).rows[0];
    if (!t) throw new Biz('Deposit already processed or not found');
    const amt = num(t.amount);
    const dep = await applyDepositCredit(c, t.user_id, amt, txnId, 'DEPOSIT_APPROVE', req.actor, { promoCode: t.promo_code });
    await payAgent(c, t.agent_assigned || req.actor, amt);
    await c.query(`UPDATE transactions SET status='APPROVED',remarks=$1,processed_by=$2,bank_txn_id=COALESCE($4,bank_txn_id),updated_at=NOW() WHERE txn_id=$3`, [`Approved by ${req.actor}`, req.actor, txnId, bankRef]);
    return { amt, uid: t.user_id, ...dep };
  });
  if (out.bonusAmt > 0) vaultAdd({ bonus: out.bonusAmt });
  cacheInvalidate('admin:dashboard');
  alog(req, 'approve-deposit', `${txnId} ${out.amt}${out.promoBonus > 0 ? ' +promo(' + out.promoCode + ') ' + out.promoBonus : ''}${out.fdbBonus > 0 ? ' +fdb ' + out.fdbBonus : ''} -> ${out.uid}`);
  let userNote = `Your deposit of ${fmt(out.amt)} ETB was approved.`;
  if (out.promoBonus > 0 && out.fdbBonus > 0) {
    userNote = `Your deposit of ${fmt(out.amt)} ETB was approved + ${fmt(out.bonusAmt)} ETB (${out.promoCode} + ${out.pct}% 1st Deposit, ${CONFIG.WAGER_REQ_MULT}x wager) added!`;
  } else if (out.promoBonus > 0) {
    const pLbl = out.promoType === 'DEPOSIT_PCT' ? `${out.promoCode} +${out.promoPercent}% Promo Bonus` : `${out.promoCode} Promo Bonus`;
    userNote = `Your deposit of ${fmt(out.amt)} ETB was approved + ${fmt(out.promoBonus)} ETB (${pLbl}, ${CONFIG.WAGER_REQ_MULT}x wager) added!`;
  } else if (out.bonusAmt > 0) {
    userNote = `Your deposit of ${fmt(out.amt)} ETB was approved + ${fmt(out.bonusAmt)} ETB (${out.pct}% First Deposit Bonus, ${CONFIG.WAGER_REQ_MULT}x wager) added!`;
  }
  notify(out.uid, userNote);
  res.json({
    success: true,
    bonusAwarded: out.bonusAmt,
    promoApplied: out.promoApplied,
    promoCode: out.promoCode,
    promoBonus: out.promoBonus,
    promoPercent: out.promoPercent,
    message: `Deposit ${txnId} approved (+${out.amt} ETB${out.bonusAmt > 0 ? ` + ${out.bonusAmt} ETB bonus` : ''} to ${out.uid})`
  });
}));
app.post('/api/admin/reject-deposit', admin, h(async (req, res) => {
  const reason = String(req.body.reason || 'Payment verification failed').slice(0, 200);
  const r = await pool.query(`UPDATE transactions SET status='REJECTED',bank_txn_id=NULL,remarks=CASE WHEN bank_txn_id IS NOT NULL THEN LEFT($1 || ' [' || bank_txn_id || ']',200) ELSE $1 END,processed_by=$2,updated_at=NOW() WHERE txn_id=$3 AND type='DEPOSIT' AND status='PENDING' RETURNING user_id,amount`,
    [reason, req.actor, String(req.body.txnId || '')]);
  if (!r.rowCount) throw new Biz('Deposit already processed or not found');
  cacheInvalidate('admin:dashboard');
  alog(req, 'reject-deposit', req.body.txnId);
  notify(r.rows[0].user_id, `Your deposit of ${fmt(r.rows[0].amount)} ETB was rejected.\nReason: ${reason}`);
  res.json({ success: true, message: `Deposit ${req.body.txnId} rejected` });
}));
app.post('/api/admin/re-review-deposit', admin, h(async (req, res) => {
  const txnId = String(req.body.txnId || '').trim();
  if (!txnId) throw new Biz('Transaction ID required');
  const out = await tx(async c => {
    const cur = (await c.query(`SELECT txn_id,status,remarks FROM transactions WHERE txn_id=$1 AND type='DEPOSIT' FOR UPDATE`, [txnId])).rows[0];
    if (!cur) throw new Biz('Deposit not found', 404);
    if (!['REJECTED', 'FAILED'].includes(String(cur.status || '').toUpperCase())) {
      throw new Biz('Only REJECTED or FAILED deposits can be moved back for re-review');
    }
    const prevNote = String(cur.remarks || '').trim().slice(0, 120);
    const note = `Re-review queued by ${req.actor}${prevNote ? ' | Prev: ' + prevNote : ''}`.slice(0, 200);
    await c.query(
      `UPDATE transactions SET status='PENDING',remarks=$1,processed_by=$2,updated_at=NOW() WHERE txn_id=$3 AND type='DEPOSIT'`,
      [note, req.actor, txnId]
    );
    return { txnId, prevStatus: cur.status };
  });
  cacheInvalidate('admin:dashboard');
  alog(req, 're-review-deposit', `${txnId} (from ${out.prevStatus})`);
  res.json({ success: true, message: `Deposit ${txnId} moved to Pending Deposits for manual review.` });
}));
app.post('/api/admin/approve-withdrawal', admin, h(async (req, res) => {
  const txnId = String(req.body.txnId || '');
  const payoutRef = String(req.body.payoutRef || '').trim().toUpperCase().slice(0, 64);
  if (!txnId) throw new Biz('Transaction ID required');
  const row = await tx(async c => {
    const cur = (await c.query(`SELECT * FROM transactions WHERE txn_id=$1 AND type='WITHDRAWAL' FOR UPDATE`, [txnId])).rows[0];
    if (!cur || cur.status !== 'PENDING') throw new Biz('Withdrawal already processed or not found');
    const fd = await checkUserFirstDeposit(c, cur.user_id);
    if (!fd.ok) throw new Biz(ADMIN_NO_FIRST_DEP_MSG, 400, { code: 'NO_FIRST_DEPOSIT' });
    const r = await c.query(`UPDATE transactions SET status='APPROVED',remarks=$1,processed_by=$2,updated_at=NOW() WHERE txn_id=$3 AND type='WITHDRAWAL' AND status='PENDING' RETURNING user_id,amount,method,sender_account,recipient_name`,
      [`Payout completed by ${req.actor}`, req.actor, txnId]);
    if (!r.rowCount) throw new Biz('Withdrawal already processed or not found');
    return r.rows[0];
  });
  let matched = null;
  try {
    const customerName = await resolveWithdrawalCustomerName(row.user_id, req.body.customerName || req.body.name, row);
    matched = await verifyWithdrawalWithGateway({
      txnId, method: row.method, amount: row.amount, recipientAccount: row.sender_account, customerName, ref: payoutRef, actor: req.actor, readOnly: false
    });
    if (matched?.matched) {
      await pool.query(`UPDATE transactions SET payout_ref=$1,payout_verified=TRUE,agent_assigned=COALESCE(NULLIF($2,''),agent_assigned) WHERE txn_id=$3`, [matched.ref, matched.agentName || '', txnId]);
    } else if (payoutRef) {
      await pool.query(`UPDATE transactions SET payout_ref=$1 WHERE txn_id=$2`, [payoutRef, txnId]);
    }
  } catch (_) {}
  cacheInvalidate('admin:dashboard');
  alog(req, 'approve-withdrawal', `${txnId}${matched?.matched ? ' smsVerified=' + matched.ref : ''}`);
  notify(row.user_id, `Your withdrawal of ${fmt(row.amount)} ETB was paid out via ${row.method}.`);
  res.json({ success: true, payoutVerified: Boolean(matched?.matched), payoutRef: matched?.ref || payoutRef || '', match: matched || null, message: `Withdrawal ${txnId} marked completed${matched?.matched ? ' (SMS verified)' : ''}` });
}));
app.post('/api/admin/reject-withdrawal', admin, h(async (req, res) => {
  const txnId = String(req.body.txnId || '');
  const reason = String(req.body.reason || '').trim().slice(0, 200) || 'Rejected by admin (refunded)';
  const out = await tx(async c => {
    const t = (await c.query(`SELECT * FROM transactions WHERE txn_id=$1 AND type='WITHDRAWAL' AND status='PENDING' FOR UPDATE`, [txnId])).rows[0];
    if (!t) throw new Biz('Withdrawal not found or already processed');
    const amt = num(t.amount), u = (await c.query('SELECT balance FROM users WHERE user_id=$1 FOR UPDATE', [t.user_id])).rows[0];
    const before = num(u.balance), after = r2(before + amt);
    await c.query('UPDATE users SET balance=$1 WHERE user_id=$2', [after, t.user_id]);
    await c.query(`UPDATE transactions SET status='REJECTED',remarks=$1,processed_by=$2,updated_at=NOW() WHERE txn_id=$3`, [reason, req.actor, txnId]);
    await audit(c, t.user_id, 'WITHDRAWAL_REFUND', amt, before, after, txnId);
    return { amt, uid: t.user_id, reason };
  });
  cacheInvalidate('admin:dashboard');
  alog(req, 'reject-withdrawal', `${txnId} refund ${out.amt} reason=${out.reason}`);
  notify(out.uid, `Your withdrawal of ${fmt(out.amt)} ETB was rejected and the money was returned to your balance.\nReason: ${out.reason}`);
  res.json({ success: true, message: `Withdrawal ${txnId} rejected, ${out.amt} ETB refunded to ${out.uid}` });
}));

app.post('/api/admin/topup', admin, h(async (req, res) => {
  const uid = String(req.body.userId || '').trim(), amt = r2(req.body.amount), ref = String(req.body.txnId || '').trim().toUpperCase() || null;
  if (!uid || !(amt >= CONFIG.MIN_DEP && amt <= CONFIG.MAX_DEP)) throw new Biz('Valid user ID and amount required');
  const out = await tx(async c => {
    const u = (await c.query('SELECT * FROM users WHERE user_id=$1 FOR UPDATE', [uid])).rows[0];
    if (!u) throw new Biz('User not found. Check the ID.', 404);
    const id = newId('DEP');
    await c.query(`INSERT INTO transactions (txn_id,user_id,username,type,method,amount,net_amount,bank_txn_id,status,processed_by,remarks)
      VALUES ($1,$2,$3,'DEPOSIT','Manual_1Click',$4,$4,$5,'APPROVED',$6,'Manual top-up')`, [id, uid, u.telegram_username, amt, ref, req.actor]); // unique index rejects a reused bank reference
    const dep = await applyDepositCredit(c, uid, amt, id, 'TOPUP', req.actor);
    await payAgent(c, req.actor, amt);
    return dep;
  });
  if (out.bonusAmt > 0) vaultAdd({ bonus: out.bonusAmt });
  cacheInvalidate('admin:dashboard');
  alog(req, 'topup', `${uid} ${amt}${out.bonusAmt > 0 ? ' +fdb ' + out.bonusAmt : ''} ref=${ref}`);
  res.json({
    success: true,
    bonusAwarded: out.bonusAmt,
    newBalance: out.after,
    message: out.bonusAmt > 0
      ? `Credited ${amt} ETB + ${out.bonusAmt} ETB (${out.pct}% First Deposit Bonus, ${CONFIG.WAGER_REQ_MULT}x wager) to player ${uid}`
      : `Credited ${amt} ETB to player ${uid}`
  });
}));
app.post('/api/admin/adjust-balance', admin, h(async (req, res) => {
  const uid = String(req.body.userId || '').trim(), amt = r2(req.body.amount), action = req.body.action;
  if (!uid || !(amt > 0) || amt > 1000000) throw new Biz('Valid user ID and positive amount required');
  if (!['ADD', 'DEDUCT'].includes(action)) throw new Biz("Action must be 'ADD' or 'DEDUCT'");
  await tx(async c => {
    const u = (await c.query('SELECT balance FROM users WHERE user_id=$1 FOR UPDATE', [uid])).rows[0];
    if (!u) throw new Biz('User not found', 404);
    const before = num(u.balance), after = action === 'DEDUCT' ? Math.max(0, r2(before - amt)) : r2(before + amt), id = newId('ADJ');
    await c.query('UPDATE users SET balance=$1 WHERE user_id=$2', [after, uid]);
    await c.query(`INSERT INTO transactions (txn_id,user_id,type,method,amount,net_amount,status,remarks,processed_by) VALUES ($1,$2,'ADJUSTMENT','Adjustment',$3,$3,'APPROVED',$4,$5)`,
      [id, uid, amt, String(req.body.reason || `${action} by admin`).slice(0, 200), req.actor]);
    await audit(c, uid, `BALANCE_${action}`, amt, before, after, id);
  });
  cacheInvalidate('admin:dashboard');
  alog(req, 'adjust-balance', `${uid} ${action} ${amt} ${req.body.reason || ''}`);
  res.json({ success: true, message: `Adjusted ${amt} ETB (${action}) for ${uid}` });
}));

// Pays pct (or VIP tier cashback %, whichever is higher) of each player's NEW net loss since previous cashback, with 50x wagering.
async function runCashback(pct, cutoff, actor, label, { respectVip = true } = {}) {
  return tx(async c => {
    const rows = (await c.query(`SELECT user_id,balance,total_wagered,vip_claimed_tiers,(total_wagered-total_won) AS net_loss,COALESCE(cashback_settled_loss,0) AS settled FROM users
      WHERE (total_wagered-total_won-COALESCE(cashback_settled_loss,0))>=$1 AND LOWER(status)='active' ORDER BY user_id FOR UPDATE`, [cutoff])).rows;
    let n = 0, total = 0; const items = [];
    for (const u of rows) {
      const vip = evaluateVipStatus({
        totalWagered: u.total_wagered,
        claimedTiers: u.vip_claimed_tiers,
        baseCashbackPercent: r2(pct * 100)
      });
      const userPct = respectVip ? Math.max(pct, vip.cashbackPercent / 100) : pct;
      const fresh = num(u.net_loss) - num(u.settled), cb = r2(fresh * userPct); if (cb <= 0) continue;
      const before = num(u.balance), after = r2(before + cb), wr = r2(cb * CONFIG.WAGER_REQ_MULT), id = newId('CB');
      const pctNum = r2(userPct * 100);
      await c.query(`UPDATE users SET balance=$1,bonus_balance=bonus_balance+$2,wager_requirement_left=wager_requirement_left+$3,cashback_settled_loss=$4,last_cashback_at=NOW() WHERE user_id=$5`, [after, cb, wr, num(u.net_loss), u.user_id]);
      await c.query(`INSERT INTO transactions (txn_id,user_id,type,method,amount,net_amount,status,remarks,processed_by) VALUES ($1,$2,'BONUS','Cashback',$3,$3,'APPROVED',$4,$5)`, [id, u.user_id, cb, `${label} (${vip.tier} ${pctNum}%)`, actor]);
      await audit(c, u.user_id, 'CASHBACK', cb, before, after, id);
      n++; total += cb; items.push({ uid: u.user_id, cb, loss: r2(fresh) });
    }
    await c.query('UPDATE casino_vault SET total_bonus_awarded=total_bonus_awarded+$1 WHERE id=1', [total]);
    return { n, total, items };
  });
}
async function notifyCashback(items, percent, { notifyAll = false } = {}) {   // not inside the transaction; concurrent ~26 msg/sec paced to stay under Telegram's rate limit
  if (!HAS_BOT_TOKEN) return;
  const itemMap = new Map();
  for (const it of (items || [])) {
    const uid = String(it.uid || '').trim();
    if (/^\d+$/.test(uid)) itemMap.set(uid, it);
  }
  const queue = [];
  if (notifyAll) {
    try {
      const allRes = await pool.query(`SELECT user_id FROM users WHERE LOWER(COALESCE(status,'active'))='active' ORDER BY last_active_at DESC NULLS LAST, user_id DESC`);
      for (const row of allRes.rows) {
        const uid = String(row.user_id || '').trim();
        if (!/^\d+$/.test(uid)) continue;
        const it = itemMap.get(uid);
        if (it) {
          queue.push({ uid, text: `Cashback: ${fmt(it.cb)} ETB (${percent}% of your net loss of ${fmt(it.loss)} ETB) was added to your bonus credit. ${CONFIG.WAGER_REQ_MULT}x wagering applies.` });
        } else {
          queue.push({ uid, text: `Daily Cashback (${percent}%): 0.00 ETB credited today (new net loss was below ${fmt(CASHBACK.minLoss)} ETB). Keep playing to unlock tomorrow's cashback!` });
        }
      }
    } catch (e) {
      console.warn('[Cashback] notifyAll load failed:', e.message);
    }
  }
  if (!queue.length) {
    for (const [uid, it] of itemMap.entries()) {
      queue.push({ uid, text: `Cashback: ${fmt(it.cb)} ETB (${percent}% of your net loss of ${fmt(it.loss)} ETB) was added to your bonus credit. ${CONFIG.WAGER_REQ_MULT}x wagering applies.` });
    }
  }
  if (!queue.length) return;
  await runRateLimitedPool(
    queue,
    async entry => { await notify(entry.uid, entry.text); },
    { concurrency: 12, ratePerSec: 26 }
  );
}
app.post('/api/admin/distribute-cashback', admin, h(async (req, res) => {
  const pct = Number(req.body.percentage) / 100, cutoff = Number(req.body.minLoss || 100);
  if (!(pct > 0 && pct <= 0.5)) throw new Biz('Percentage must be between 1 and 50');
  const notifyAll = Boolean(req.body.notifyAll) || ENV.CASHBACK_NOTIFY_ALL === '1';
  const out = await runCashback(pct, cutoff, req.actor, `${req.body.percentage}% cashback (${CONFIG.WAGER_REQ_MULT}x wager)`);
  cacheInvalidate('admin:dashboard');
  alog(req, 'cashback', `${req.body.percentage}% -> ${out.n} players, ${out.total.toFixed(2)} ETB${notifyAll ? ' (notifyAll)' : ''}`);
  notifyCashback(out.items, req.body.percentage, { notifyAll }).catch(() => {});
  res.json({ success: true, message: `Distributed ${out.total.toFixed(2)} ETB cashback to ${out.n} players (${CONFIG.WAGER_REQ_MULT}x wagering applies)` });
}));

let cashbackFailedAt = 0;
let cashbackDoneDate = '';
async function cashbackTick() {
  if (!schemaReady || !CASHBACK.auto || Date.now() - cashbackFailedAt < 10 * 60e3) return;
  if (!cashbackDue(new Date(), cashbackDoneDate, CASHBACK.hour)) return;
  const last = (await pool.query(`SELECT value FROM system_settings WHERE key='cashback_last_run'`)).rows[0];
  const lastVal = last ? last.value : '';
  const key = cashbackDue(new Date(), lastVal, CASHBACK.hour);
  if (!key) { cashbackDoneDate = lastVal; return; }
  await pool.query(`INSERT INTO system_settings (key,value) VALUES ('cashback_last_run','') ON CONFLICT (key) DO NOTHING`);
  const claim = await pool.query(`UPDATE system_settings SET value=$1 WHERE key='cashback_last_run' AND value<>$1`, [key]);   // atomic: only one run per day
  if (claim.rowCount !== 1) { cashbackDoneDate = key; return; }
  try {
    const base = await pool.query(`INSERT INTO system_settings (key,value) VALUES ('cashback_baseline','done') ON CONFLICT (key) DO NOTHING RETURNING key`);
    if (base.rowCount === 1) {   // first ever run: today's starting line, so old losses are never paid retroactively
      await pool.query(`UPDATE users SET cashback_settled_loss=GREATEST(0,total_wagered-total_won)`);
      cashbackDoneDate = key;
      console.log('Auto cashback: starting line set, the first payout is tomorrow'); return;
    }
    const out = await runCashback(CASHBACK.percent / 100, CASHBACK.minLoss, 'AUTO', `${CASHBACK.percent}% daily cashback`);
    cashbackDoneDate = key;
    console.log(`Auto cashback ${key}: ${out.total.toFixed(2)} ETB to ${out.n} players`);
    notifyAdmins(`Daily cashback paid: ${fmt(out.total)} ETB to ${out.n} players (${CASHBACK.percent}%)`);
    notifyCashback(out.items, CASHBACK.percent, { notifyAll: ENV.CASHBACK_NOTIFY_ALL === '1' }).catch(() => {});
  } catch (e) {
    cashbackFailedAt = Date.now(); console.error('auto cashback failed:', e.message);
    await pool.query(`UPDATE system_settings SET value='' WHERE key='cashback_last_run' AND value=$1`, [key]).catch(() => {});
  }
}
setInterval(() => cashbackTick().catch(e => console.error('cashback tick:', e.message)), 60e3).unref();

let rainDoneSlot = '';
async function rainAutoTick() {
  if (!schemaReady || !RAIN.auto) return;
  const slot = hourlyRainSlotKey(new Date());
  if (slot === rainDoneSlot) return;
  await pool.query(`INSERT INTO system_settings (key,value) VALUES ('chat_rain_last_slot','') ON CONFLICT (key) DO NOTHING`).catch(() => {});
  const claim = await pool.query(`UPDATE system_settings SET value=$1 WHERE key='chat_rain_last_slot' AND value<>$1`, [slot]).catch(() => ({ rowCount: 0 }));
  if (claim.rowCount !== 1) { rainDoneSlot = slot; return; }
  try {
    await createChatRainDrop({
      amountPerWinner: RAIN.amount,
      maxWinners: RAIN.maxWinners,
      durationMinutes: RAIN.durationMinutes,
      note: 'Hourly Free Bet Rain! Tap Claim fast!',
      createdBy: 'Hourly Auto',
      slotKey: slot
    });
    rainDoneSlot = slot;
  } catch (e) {
    console.error('auto rain drop failed:', e.message);
    await pool.query(`UPDATE system_settings SET value='' WHERE key='chat_rain_last_slot' AND value=$1`, [slot]).catch(() => {});
  }
}
if (RAIN.auto) {
  setInterval(() => rainAutoTick().catch(e => console.error('rain tick:', e.message)), 60e3).unref();
}

app.post('/api/admin/create-promo', admin, h(async (req, res) => {
  const code = normalizePromoCode(req.body?.code);
  const rawType = String(req.body?.bonusType || '').trim().toUpperCase();
  const hasPctOnly = req.body?.bonusPercent != null && (req.body?.bonusAmount == null || Number(req.body?.bonusAmount) === 0);
  const bonusType = (rawType === 'DEPOSIT_PCT' || (rawType !== 'FIXED' && hasPctOnly)) ? 'DEPOSIT_PCT' : 'FIXED';
  const max = parseInt(req.body?.maxUses || 100, 10);
  let amt = 0;
  let bonusPercent = 0;
  if (bonusType === 'DEPOSIT_PCT') {
    bonusPercent = r2(req.body?.bonusPercent ?? DEFAULT_PROMO_DEPOSIT_PCT);
    if (!code || !(bonusPercent >= 1 && bonusPercent <= 200) || !(max > 0)) {
      throw new Biz('Valid code, deposit bonus % (1-200) and max uses required');
    }
  } else {
    amt = r2(req.body?.bonusAmount);
    if (!code || !(amt > 0 && amt <= 10000) || !(max > 0)) {
      throw new Biz('Valid code, bonus amount and max uses required');
    }
  }
  await pool.query(
    `INSERT INTO promo_codes (code,bonus_amount,bonus_type,bonus_percent,max_uses,times_used,is_active)
     VALUES ($1,$2,$3,$4,$5,0,TRUE)
     ON CONFLICT (code) DO UPDATE SET bonus_amount=EXCLUDED.bonus_amount,bonus_type=EXCLUDED.bonus_type,bonus_percent=EXCLUDED.bonus_percent,max_uses=EXCLUDED.max_uses,is_active=TRUE`,
    [code, amt, bonusType, bonusPercent, max]
  );
  cacheInvalidate('admin:dashboard');
  const desc = bonusType === 'DEPOSIT_PCT' ? `+${bonusPercent}% deposit x${max}` : `+${amt} x${max}`;
  alog(req, 'create-promo', `${code} ${desc}`);
  res.json({
    success: true,
    code,
    bonusType,
    bonusPercent,
    bonusAmount: amt,
    maxUses: max,
    message: bonusType === 'DEPOSIT_PCT'
      ? `Deposit Promo ${code} saved (+${bonusPercent}% Deposit Bonus, max ${max})`
      : `Promo ${code} saved (+${amt} ETB, max ${max})`
  });
}));
app.post('/api/admin/toggle-promo', admin, h(async (req, res) => {
  const code = String(req.body?.code || '').trim().toUpperCase().slice(0, 40);
  if (!code) throw new Biz('Promo code required');
  const r = await pool.query(`UPDATE promo_codes SET is_active=NOT COALESCE(is_active,FALSE) WHERE UPPER(TRIM(code))=$1 RETURNING code,is_active`, [code]);
  if (!r.rowCount) throw new Biz('Promo code not found', 404);
  const on = Boolean(r.rows[0].is_active);
  cacheInvalidate('admin:dashboard');
  alog(req, 'toggle-promo', `${r.rows[0].code} -> ${on ? 'active' : 'off'}`);
  res.json({ success: true, code: r.rows[0].code, isActive: on, message: `Promo ${r.rows[0].code} is now ${on ? 'active' : 'disabled'}` });
}));
app.post('/api/admin/reward-users', admin, h(async (req, res) => {
  const ids = Array.isArray(req.body.userIds) ? [...new Set(req.body.userIds.map(String))].slice(0, 500) : [], amt = r2(req.body.rewardAmount);
  if (!ids.length || !(amt > 0 && amt <= 1000)) throw new Biz('Valid user IDs (max 500) and amount (max 1000) required');
  const wr = r2(amt * CONFIG.WAGER_REQ_MULT);
  const n = await tx(async c => {
    let count = 0;
    for (const uid of ids) {
      const r = await c.query(`UPDATE users SET balance=balance+$1,bonus_balance=bonus_balance+$1,wager_requirement_left=wager_requirement_left+$2 WHERE user_id=$3 RETURNING balance`, [amt, wr, uid]);
      if (r.rows.length) { const a = num(r.rows[0].balance); await audit(c, uid, 'BATCH_REWARD', amt, r2(a - amt), a, 'ADMIN_BATCH'); count++; }
    }
    await c.query('UPDATE casino_vault SET total_bonus_awarded=total_bonus_awarded+$1 WHERE id=1', [amt * count]);
    return count;
  });
  cacheInvalidate('admin:dashboard');
  alog(req, 'reward-users', `${n} players x ${amt}`);
  res.json({ success: true, message: `Rewarded ${n} players with ${amt} ETB each (wager ${wr} ETB)` });
}));
app.post('/api/admin/update-settings', admin, h(async (req, res) => {
  const norm = v => { const x = parseFloat(v); return x > 1 ? x / 100 : x; };
  const saveKey = (k, val) => pool.query(`INSERT INTO system_settings (key,value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=$2`, [k, String(val)]);
  const {
    targetRtp, agentCommission, kenoRtp, kenoLimiterEnabled, buffaloRtp, vipBoxRtp,
    welcomeBonus, referralBonus, cashbackPercent, firstDepBonusPct, firstDepBonusMin, wagerReqMult,
    minWd, maxWd, dailyWdLimit, withdrawalsEnabled, chatEnabled
  } = req.body;
  if (kenoRtp !== undefined) {
    const v = normalizeKenoRtp(kenoRtp); if (v === null) throw new Biz('Keno RTP must be between 20% and 100%');
    CONFIG.KENO_RTP = v; await saveKey('keno_rtp', v);
    kenoLimiter.setConfig({ targetRtp: v });
  }
  if (kenoLimiterEnabled !== undefined) {
    const en = kenoLimiterEnabled === true || kenoLimiterEnabled === 'true' || kenoLimiterEnabled === 1 || kenoLimiterEnabled === '1';
    CONFIG.KENO_LIMITER_ENABLED = en; await saveKey('keno_limiter_enabled', en ? '1' : '0');
    kenoLimiter.setConfig({ enabled: en });
  }
  if (buffaloRtp !== undefined) {
    const v = norm(buffaloRtp); if (!(v >= 0.5 && v <= 0.99)) throw new Biz('Young Buffalo RTP must be between 50% and 99%');
    CONFIG.BUFFALO_RTP = v; await saveKey('buffalo_rtp', v);
  }
  if (vipBoxRtp !== undefined) {
    const v = normalizeVipBoxRtp(vipBoxRtp); if (v === null) throw new Biz('VIP Box RTP must be between 50% and 85%');
    CONFIG.VIP_BOX_RTP = v; await saveKey('vip_box_rtp', v);
  }
  if (targetRtp !== undefined) {
    const v = norm(targetRtp); if (!(v >= 0.5 && v <= 0.99)) throw new Biz('RTP must be between 50% and 99%');
    CONFIG.TARGET_RTP = v; await saveKey('target_rtp', v);
  }
  if (agentCommission !== undefined) {
    const v = norm(agentCommission); if (!(v >= 0 && v <= 0.2)) throw new Biz('Commission must be between 0% and 20%');
    CONFIG.AGENT_COMMISSION = v; await saveKey('agent_commission', v);
  }
  if (welcomeBonus !== undefined) {
    const v = r2(welcomeBonus); if (!Number.isFinite(v) || v < 0 || v > 500) throw new Biz('Welcome bonus must be 0 to 500 ETB');
    CONFIG.WELCOME_BONUS = v; await saveKey('welcome_bonus', v);
  }
  if (referralBonus !== undefined) {
    const v = r2(referralBonus); if (!Number.isFinite(v) || v < 0 || v > 1000) throw new Biz('Referral bonus must be 0 to 1000 ETB');
    CONFIG.REFERRAL_BONUS = v; await saveKey('referral_bonus', v);
  }
  if (cashbackPercent !== undefined) {
    const v = r2(cashbackPercent); if (!Number.isFinite(v) || v < 1 || v > 50) throw new Biz('Cashback % must be 1 to 50');
    CASHBACK.percent = v; await saveKey('cashback_percent', v);
  }
  if (firstDepBonusPct !== undefined) {
    const v = r2(firstDepBonusPct); if (!Number.isFinite(v) || v < 0 || v > 200) throw new Biz('First deposit bonus % must be 0 to 200');
    CONFIG.FIRST_DEP_BONUS_PCT = v; await saveKey('first_dep_bonus_pct', v);
  }
  if (firstDepBonusMin !== undefined) {
    const v = r2(firstDepBonusMin); if (!Number.isFinite(v) || v < 50 || v > 50000) throw new Biz('First deposit min must be 50 to 50000 ETB');
    CONFIG.FIRST_DEP_BONUS_MIN = v; await saveKey('first_dep_bonus_min', v);
  }
  if (wagerReqMult !== undefined) {
    const v = Math.round(Number(wagerReqMult)); if (!Number.isFinite(v) || v < 1 || v > 100) throw new Biz('Bonus wager multiplier must be 1x to 100x');
    CONFIG.WAGER_REQ_MULT = v; await saveKey('wager_req_mult', v);
  }
  const nextMinWd = minWd !== undefined ? r2(minWd) : CONFIG.MIN_WTH;
  const nextMaxWd = maxWd !== undefined ? r2(maxWd) : CONFIG.MAX_WTH;
  const nextDailyWd = dailyWdLimit !== undefined ? r2(dailyWdLimit) : CONFIG.DAILY_WTH_LIMIT;
  if (minWd !== undefined && (!Number.isFinite(nextMinWd) || nextMinWd < 10 || nextMinWd > 50000)) {
    throw new Biz('Min withdrawal must be 10 to 50,000 ETB');
  }
  if (maxWd !== undefined && (!Number.isFinite(nextMaxWd) || nextMaxWd < nextMinWd || nextMaxWd > 1000000)) {
    throw new Biz('Max withdrawal must be >= Min withdrawal and <= 1,000,000 ETB');
  }
  if (dailyWdLimit !== undefined && (!Number.isFinite(nextDailyWd) || nextDailyWd < nextMaxWd || nextDailyWd > 5000000)) {
    throw new Biz('Daily withdrawal limit must be >= Max withdrawal and <= 5,000,000 ETB');
  }
  if (minWd !== undefined) { CONFIG.MIN_WTH = nextMinWd; await saveKey('min_wth', nextMinWd); }
  if (maxWd !== undefined) { CONFIG.MAX_WTH = nextMaxWd; await saveKey('max_wth', nextMaxWd); }
  if (dailyWdLimit !== undefined) { CONFIG.DAILY_WTH_LIMIT = nextDailyWd; await saveKey('daily_wth_limit', nextDailyWd); }
  if (withdrawalsEnabled !== undefined) {
    const wdOn = withdrawalsEnabled === true || withdrawalsEnabled === 'true' || withdrawalsEnabled === 1 || withdrawalsEnabled === '1';
    CONFIG.WITHDRAWALS_ENABLED = wdOn; await saveKey('withdrawals_enabled', wdOn ? '1' : '0');
  }
  if (chatEnabled !== undefined) {
    const chOn = chatEnabled === true || chatEnabled === 'true' || chatEnabled === 1 || chatEnabled === '1';
    CONFIG.CHAT_ENABLED = chOn; await saveKey('chat_enabled', chOn ? '1' : '0');
    io.emit('chat:status', { chatEnabled: chOn });
  }
  cacheInvalidate('admin:dashboard');
  alog(req, 'update-settings', JSON.stringify({ targetRtp, kenoRtp, kenoLimiterEnabled, buffaloRtp, vipBoxRtp, agentCommission, minWd, maxWd, dailyWdLimit, withdrawalsEnabled, chatEnabled }));
  res.json({ success: true, message: 'Settings saved & applied immediately' });
}));

app.get('/api/admin/tournament', admin, (_req, res) => {
  res.status(410).json({ success: false, message: '25K Grand Wager Tournament & Leaderboard have been removed.' });
});

app.post('/api/admin/tournament/config', admin, (_req, res) => {
  res.status(410).json({ success: false, message: '25K Grand Wager Tournament & Leaderboard have been removed.' });
});

app.post('/api/admin/tournament/settle', admin, (_req, res) => {
  res.status(410).json({ success: false, message: '25K Grand Wager Tournament & Leaderboard have been removed.' });
});
app.post('/api/admin/keno-limiter/reset', admin, h(async (req, res) => {
  kenoStatsResetAt = new Date().toISOString();
  await pool.query(`INSERT INTO system_settings (key,value) VALUES ('keno_stats_reset_at',$1) ON CONFLICT (key) DO UPDATE SET value=$1`, [kenoStatsResetAt]);
  const snap = kenoLimiter.resetStats();
  cacheInvalidate('admin:dashboard');
  alog(req, 'reset-keno-stats', `window reset at ${kenoStatsResetAt}`);
  res.json({ success: true, kenoStats: snap, message: 'Keno RTP tracking window reset to 0' });
}));
app.post('/api/admin/user-status', admin, h(async (req, res) => {
  const status = String(req.body.status || '').toLowerCase();
  if (!['active', 'suspended', 'banned'].includes(status)) throw new Biz('Invalid status');
  const r = await pool.query('UPDATE users SET status=$1 WHERE user_id=$2', [status, String(req.body.userId)]);
  if (!r.rowCount) throw new Biz('User not found', 404);
  cacheInvalidate('admin:dashboard');
  alog(req, 'user-status', `${req.body.userId} -> ${status}`); res.json({ success: true, message: `User status changed to ${status}` });
}));

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('Shutting down, saving stats...');
  try { await flushVault(); } catch (_) {}
  try { await sportsbook.persistIfDirty(true); } catch (_) {}
  try { if (typeof pool.end === 'function') await pool.end(); } catch (_) {}
  try { server.close(); } catch (_) {}
  process.exit(0);
}
process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
process.on('unhandledRejection', e => console.error('unhandledRejection:', e));
const PORT = ENV.PORT || 3000;
let backgroundLoopsStarted = false;
let dbRetryTimer = null;

function startBackgroundWorkers() {
  if (backgroundLoopsStarted) return;
  backgroundLoopsStarted = true;
  smsVerifier.startCbeBackgroundResolver();
  setInterval(() => processAutoPaidWithdrawals().catch(() => {}), AUTO_WITHDRAWAL_POLL_MS).unref();
  if (gameShared && typeof gameShared.settleDueKenoRounds === 'function') {
    setInterval(() => gameShared.settleDueKenoRounds().catch(() => {}), 1500).unref();
  }
  if (RAIN.auto) setTimeout(() => rainAutoTick().catch(() => {}), 5000).unref();
}

async function bootstrapDatabase() {
  try {
    if (typeof pool.ensureReady === 'function') {
      await pool.ensureReady();
    }
    await ensureSchema();
  } catch (err) {
    if (shouldFallbackToMockDb(err, ENV.DATABASE_URL, ENV) && typeof pool.replacePool === 'function') {
      console.warn(`[AI Studio] Primary database unavailable (${err.message}). Switching preview server to in-memory database.`);
      await pool.replacePool(createMockPool(), { mock: true });
      await ensureSchema();
    } else {
      schemaReady = false;
      console.error('Database startup failed (retrying in 15s):', err.message);
      if (!dbRetryTimer) {
        dbRetryTimer = setTimeout(() => {
          dbRetryTimer = null;
          bootstrapDatabase().catch(() => {});
        }, 15000).unref();
      }
      return false;
    }
  }

  await closeLegacyRounds().catch(e => console.warn('closeLegacyRounds:', e.message));
  await loadSettings().catch(e => console.warn('loadSettings:', e.message));
  await hydrateChatBuffer().catch(e => console.warn('hydrateChatBuffer:', e.message));
  await sportsbook.restoreFixtures().then(() => sportsbook.startTick()).catch(() => sportsbook.startTick());
  await gameShared.crashEngine.seedHistories().catch(() => {});
  schemaReady = true;
  await refreshVaultCache().catch(() => {});
  await runTwelveHourAuditAndPrune(pool).catch(e => console.warn('startup 12h audit:', e.message));
  startBackgroundWorkers();
  return true;
}

server.listen(PORT, '0.0.0.0', () => console.log(`Hulu Bet server on 0.0.0.0:${PORT}`));
bootstrapDatabase().catch(e => console.error('bootstrapDatabase unexpected error:', e.message));
