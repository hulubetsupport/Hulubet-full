'use strict';

const crypto = require('crypto');

const EXPENSE_CATEGORIES = ['SERVER', 'TEST_TOPUP', 'OPERATIONS', 'OTHER'];

function r2(n) {
  return Math.round(Number(n) * 100) / 100;
}

function shaBuf(s) {
  return crypto.createHash('sha256').update(String(s || '')).digest();
}

function safeEq(a, b) {
  if (!a || !b) return false;
  return crypto.timingSafeEqual(shaBuf(a), shaBuf(b));
}

function hashOwnerPassword(pin) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(pin), salt, 32).toString('hex');
  return `${salt}:${derived}`;
}

function verifyOwnerPasswordHash(pin, stored) {
  const [salt, expected] = String(stored || '').split(':');
  if (!salt || !expected) return false;
  try {
    const actual = crypto.scryptSync(String(pin), salt, 32);
    const expBuf = Buffer.from(expected, 'hex');
    return actual.length === expBuf.length && crypto.timingSafeEqual(actual, expBuf);
  } catch (_) {
    return false;
  }
}

function verifyOwnerExpenseAuth({ password, envPin, dbHash }) {
  const clean = String(password || '').trim();
  if (!clean) return { ok: false, reason: 'Owner password is required' };
  const envClean = String(envPin || '').trim();
  if (envClean) {
    return safeEq(clean, envClean)
      ? { ok: true, mode: 'env' }
      : { ok: false, reason: 'Invalid Owner password' };
  }
  if (dbHash) {
    return verifyOwnerPasswordHash(clean, dbHash)
      ? { ok: true, mode: 'hash' }
      : { ok: false, reason: 'Invalid Owner password' };
  }
  return {
    ok: false,
    notConfigured: true,
    reason: 'Owner expense password not configured. Set OWNER_EXPENSE_PIN env var or set Owner Password in Accounts & SMS.'
  };
}

function validateExpenseInput(body = {}) {
  const category = EXPENSE_CATEGORIES.includes(String(body.category || '').toUpperCase())
    ? String(body.category).toUpperCase()
    : 'SERVER';
  const amount = r2(body.amount);
  const reason = String(body.reason || '').trim().slice(0, 200);
  const bankRef = String(body.bankRef || body.ref || '').trim().toUpperCase().slice(0, 64);
  const depTxnId = String(body.depTxnId || body.topupId || '').trim().toUpperCase().slice(0, 64);
  const method = ['Telebirr', 'CBE', 'Cash', 'Card'].includes(String(body.method || ''))
    ? String(body.method)
    : 'Telebirr';
  const agentName = String(body.agentName || 'Owner').trim().slice(0, 80) || 'Owner';
  const deductWallet = body.deductWallet !== false && body.deductWallet !== 'false';

  if (!Number.isFinite(amount) || amount <= 0 || amount > 10000000) {
    return { ok: false, error: 'Valid positive expense amount is required' };
  }
  if (reason.length < 3) {
    return { ok: false, error: 'Reason is required (min 3 characters)' };
  }
  if (bankRef.length < 3) {
    return { ok: false, error: 'Reference number is required (min 3 characters)' };
  }
  if (category === 'TEST_TOPUP') {
    if (!/^DEP-[A-Z0-9]{4,24}$/.test(depTxnId)) {
      return { ok: false, error: 'Test top-up expense requires Deposit ID (e.g. DEP-E6EA790C5D)' };
    }
  } else if (depTxnId && !/^DEP-[A-Z0-9]{4,24}$/.test(depTxnId)) {
    return { ok: false, error: 'Deposit ID must look like DEP-XXXXXXXXXX' };
  }

  const label = category === 'TEST_TOPUP' ? `Test Top-up (${depTxnId})` : category;
  const formattedNotes = `[${label}] ${reason}${depTxnId && category !== 'TEST_TOPUP' ? ` | ${depTxnId}` : ''}`;

  return {
    ok: true,
    data: {
      category,
      amount,
      reason,
      bankRef,
      depTxnId,
      method,
      agentName,
      deductWallet,
      formattedNotes
    }
  };
}

const CATEGORY_LABELS = {
  SERVER: 'Server',
  TEST_TOPUP: 'Test Top-up',
  OPERATIONS: 'Operations',
  OTHER: 'Other',
  FLOAT_OUT: 'Float Sent',
  FLOAT_RETURN: 'Returned',
  ADJUSTMENT: 'Balance Adj'
};

function parseLedgerEntry(row = {}) {
  const entryType = String(row.entry_type || '').toUpperCase();
  const notes = String(row.notes || '').trim();
  const rawSms = String(row.raw_sms || '').trim();
  let depTxnId = '';
  let category = 'OTHER';
  let reasonText = notes;

  if (entryType === 'OWNER_EXPENSE') {
    const testMatch = notes.match(/^\[Test Top-up \((DEP-[A-Z0-9-]+)\)\]\s*(.*)$/i);
    if (testMatch) {
      category = 'TEST_TOPUP';
      depTxnId = testMatch[1].toUpperCase();
      reasonText = testMatch[2].trim();
    } else {
      const catMatch = notes.match(/^\[(SERVER|TEST_TOPUP|OPERATIONS|OTHER)\]\s*(.*)$/i);
      if (catMatch) {
        category = catMatch[1].toUpperCase();
        reasonText = catMatch[2].trim();
      }
    }
    const pipeDep = reasonText.match(/\|\s*(DEP-[A-Z0-9-]+)$/i);
    if (pipeDep) {
      if (!depTxnId) depTxnId = pipeDep[1].toUpperCase();
      reasonText = reasonText.slice(0, pipeDep.index).trim();
    }
    if (!depTxnId && /^DEP-[A-Z0-9]{4,24}$/i.test(rawSms)) {
      depTxnId = rawSms.toUpperCase();
    }
    if (!reasonText) reasonText = notes || 'Outgoing Expense';
  } else if (entryType === 'OWNER_TO_AGENT') {
    category = 'FLOAT_OUT';
    reasonText = notes || `Sent float to ${row.agent_name || 'Agent'}`;
  } else if (entryType === 'AGENT_TO_OWNER') {
    category = 'FLOAT_RETURN';
    reasonText = notes || `Returned from ${row.agent_name || 'Agent'}`;
  } else {
    category = 'ADJUSTMENT';
    reasonText = notes || 'Manual balance adjustment';
  }

  return {
    category,
    categoryLabel: CATEGORY_LABELS[category] || category,
    reasonText,
    depTxnId
  };
}

function summarizeLedgerEntries(rows = []) {
  const summary = {
    totalCount: 0,
    expenseCount: 0,
    expenseTotal: 0,
    floatSentCount: 0,
    floatSentTotal: 0,
    floatReturnedCount: 0,
    floatReturnedTotal: 0,
    byCategory: { SERVER: 0, TEST_TOPUP: 0, OPERATIONS: 0, OTHER: 0 },
    byMethod: {}
  };
  for (const row of rows) {
    summary.totalCount += 1;
    const amt = r2(row.amount || 0);
    const type = String(row.entry_type || '').toUpperCase();
    if (type === 'OWNER_EXPENSE') {
      const parsed = row.category ? row : parseLedgerEntry(row);
      const cat = EXPENSE_CATEGORIES.includes(parsed.category) ? parsed.category : 'OTHER';
      const m = String(row.method || 'Other').trim() || 'Other';
      summary.expenseCount += 1;
      summary.expenseTotal = r2(summary.expenseTotal + amt);
      summary.byCategory[cat] = r2((summary.byCategory[cat] || 0) + amt);
      summary.byMethod[m] = r2((summary.byMethod[m] || 0) + amt);
    } else if (type === 'OWNER_TO_AGENT') {
      summary.floatSentCount += 1;
      summary.floatSentTotal = r2(summary.floatSentTotal + amt);
    } else if (type === 'AGENT_TO_OWNER') {
      summary.floatReturnedCount += 1;
      summary.floatReturnedTotal = r2(summary.floatReturnedTotal + amt);
    }
  }
  return summary;
}

module.exports = {
  EXPENSE_CATEGORIES,
  CATEGORY_LABELS,
  hashOwnerPassword,
  verifyOwnerPasswordHash,
  verifyOwnerExpenseAuth,
  validateExpenseInput,
  parseLedgerEntry,
  summarizeLedgerEntries
};

