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

module.exports = {
  EXPENSE_CATEGORIES,
  hashOwnerPassword,
  verifyOwnerPasswordHash,
  verifyOwnerExpenseAuth,
  validateExpenseInput
};
