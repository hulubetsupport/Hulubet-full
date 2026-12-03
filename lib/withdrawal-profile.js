'use strict';

const HTML_OR_CTRL_RE = /[<>{}`\\\x00-\x1f\x7f]/;

function normalizeWithdrawFullName(raw) {
  const cleaned = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!cleaned || HTML_OR_CTRL_RE.test(cleaned)) {
    return { ok: false, value: '', message: 'Enter a valid full name without special characters.' };
  }
  if (cleaned.length < 2 || cleaned.length > 80) {
    return { ok: false, value: '', message: 'Full name must be between 2 and 80 characters.' };
  }
  if (/^\d+$/.test(cleaned)) {
    return { ok: false, value: '', message: 'Full name cannot be numbers only.' };
  }
  return { ok: true, value: cleaned };
}

function normalizeWithdrawAccount(method, raw) {
  const m = String(method || 'Telebirr').trim();
  const compact = String(raw || '').replace(/[\s\-()]/g, '').trim();
  if (!compact || HTML_OR_CTRL_RE.test(compact)) {
    return { ok: false, value: '', message: 'Enter a valid account / phone number.' };
  }
  if (m === 'Telebirr') {
    let phone = compact;
    if (phone.startsWith('+251')) phone = '0' + phone.slice(4);
    else if (phone.startsWith('251') && phone.length === 12) phone = '0' + phone.slice(3);
    if (!/^0[79]\d{8}$/.test(phone)) {
      return { ok: false, value: '', message: 'Enter a valid Telebirr number (e.g. 0911223344 or 0711223344).' };
    }
    return { ok: true, value: phone };
  }
  if (m === 'CBE') {
    if (!/^\d{10,16}$/.test(compact)) {
      return { ok: false, value: '', message: 'Enter a valid CBE account number (10 to 16 digits).' };
    }
    return { ok: true, value: compact };
  }
  if (!/^[0-9]{8,20}$/.test(compact)) {
    return { ok: false, value: '', message: 'Enter a valid account / phone number.' };
  }
  return { ok: true, value: compact };
}

function resolveAndLockWithdrawalProfile({
  existingFullName = '',
  existingTelebirr = '',
  existingCbe = '',
  method = 'Telebirr',
  fullNameInput = '',
  accountInput = ''
} = {}) {
  const m = method === 'CBE' ? 'CBE' : 'Telebirr';
  const curName = String(existingFullName || '').trim();
  const curTelebirr = String(existingTelebirr || '').trim();
  const curCbe = String(existingCbe || '').trim();

  let finalFullName = curName;
  let shouldLockFullName = false;

  if (curName) {
    const trimmedIn = String(fullNameInput || '').replace(/\s+/g, ' ').trim();
    if (trimmedIn && trimmedIn.toLowerCase() !== curName.toLowerCase()) {
      return {
        ok: false,
        code: 'FULL_NAME_LOCKED',
        message: 'Full name is locked and cannot be edited once saved.'
      };
    }
  } else {
    const fnCheck = normalizeWithdrawFullName(fullNameInput);
    if (!fnCheck.ok) {
      return { ok: false, code: 'INVALID_FULL_NAME', message: fnCheck.message };
    }
    finalFullName = fnCheck.value;
    shouldLockFullName = true;
  }

  const curAcc = m === 'CBE' ? curCbe : curTelebirr;
  let finalAccount = curAcc;
  let shouldLockTelebirr = false;
  let shouldLockCbe = false;

  if (curAcc) {
    const rawIn = String(accountInput || '').trim();
    if (rawIn) {
      const accCheck = normalizeWithdrawAccount(m, rawIn);
      const cmp = accCheck.ok ? accCheck.value : rawIn.replace(/[\s\-()]/g, '');
      if (cmp !== curAcc) {
        return {
          ok: false,
          code: 'WITHDRAW_ACCOUNT_LOCKED',
          message: `Your default ${m} withdrawal account (${curAcc}) is locked and cannot be changed.`
        };
      }
    }
  } else {
    const accCheck = normalizeWithdrawAccount(m, accountInput);
    if (!accCheck.ok) {
      return { ok: false, code: 'INVALID_WITHDRAW_ACCOUNT', message: accCheck.message };
    }
    finalAccount = accCheck.value;
    if (m === 'CBE') shouldLockCbe = true;
    else shouldLockTelebirr = true;
  }

  return {
    ok: true,
    method: m,
    fullName: finalFullName,
    accountNumber: finalAccount,
    nextFullName: curName || finalFullName,
    nextTelebirr: m === 'Telebirr' ? (curTelebirr || finalAccount) : curTelebirr,
    nextCbe: m === 'CBE' ? (curCbe || finalAccount) : curCbe,
    shouldLockFullName,
    shouldLockTelebirr,
    shouldLockCbe
  };
}

module.exports = {
  normalizeWithdrawFullName,
  normalizeWithdrawAccount,
  resolveAndLockWithdrawalProfile
};
