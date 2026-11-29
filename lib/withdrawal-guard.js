'use strict';

const { num, r2 } = require('./game-math');

const FIRST_DEPOSIT_REQUIRED_MSG =
  'First deposit required before withdrawal. | ገንዘብ ከማውጣትዎ በፊት የመጀመሪያ ተቀማጭ (Deposit) ማድረግ ግዴታ ነው።';

const ADMIN_NO_FIRST_DEP_MSG =
  'Flagged: User has no completed first deposit — cannot approve withdrawal.';

function hasUserFirstDeposit({ user = null, firstDeposit = null } = {}) {
  if (user) {
    if (String(user.first_deposit_completed || '').toUpperCase() === 'YES') return true;
    if (num(user.total_deposited) > 0) return true;
  }
  if (firstDeposit && (firstDeposit.txnId || firstDeposit.txn_id)) return true;
  return false;
}

async function fetchFirstDepositMap(db, userIds) {
  const uids = [...new Set((userIds || []).filter(Boolean).map(String))];
  const map = new Map();
  if (!uids.length) return map;

  const [uRes, dRes] = await Promise.all([
    db.query(
      `SELECT user_id, first_deposit_completed, total_deposited FROM users WHERE user_id = ANY($1)`,
      [uids]
    ).catch(() => ({ rows: [] })),
    db.query(
      `SELECT txn_id, user_id, method, amount, bank_txn_id, created_at
       FROM transactions
       WHERE user_id = ANY($1) AND type='DEPOSIT' AND status='APPROVED'
       ORDER BY created_at ASC`,
      [uids]
    ).catch(() => ({ rows: [] }))
  ]);

  const userMap = new Map(uRes.rows.map(u => [String(u.user_id), u]));
  const firstDepByUser = new Map();
  for (const row of dRes.rows) {
    const uid = String(row.user_id);
    if (!firstDepByUser.has(uid)) {
      firstDepByUser.set(uid, {
        txnId: row.txn_id,
        method: row.method || '',
        amount: r2(num(row.amount)),
        bankRef: row.bank_txn_id || '',
        createdAt: row.created_at || null
      });
    }
  }

  for (const uid of uids) {
    const user = userMap.get(uid) || null;
    const firstDep = firstDepByUser.get(uid) || null;
    const hasFirst = hasUserFirstDeposit({ user, firstDeposit: firstDep });
    map.set(uid, {
      hasFirstDeposit: hasFirst,
      noFirstDepositFlag: !hasFirst,
      firstDepositCompleted: hasFirst ? 'YES' : 'NO',
      totalDeposited: user ? r2(num(user.total_deposited)) : (firstDep ? firstDep.amount : 0),
      firstDepositTxnId: firstDep?.txnId || '',
      firstDepositAmount: firstDep ? firstDep.amount : (user && num(user.total_deposited) > 0 ? r2(num(user.total_deposited)) : null),
      firstDepositAt: firstDep?.createdAt || null,
      firstDepositRef: firstDep?.bankRef || '',
      firstDepositMethod: firstDep?.method || ''
    });
  }
  return map;
}

async function attachFirstDepositInfo(rows, db) {
  if (!Array.isArray(rows) || !rows.length) return rows;
  const map = await fetchFirstDepositMap(db, rows.map(r => r.user_id || r.uid));
  return rows.map(r => {
    const uid = String(r.user_id || r.uid || '');
    const info = map.get(uid) || {
      hasFirstDeposit: false,
      noFirstDepositFlag: true,
      firstDepositCompleted: 'NO',
      totalDeposited: 0,
      firstDepositTxnId: '',
      firstDepositAmount: null,
      firstDepositAt: null,
      firstDepositRef: '',
      firstDepositMethod: ''
    };
    return { ...r, ...info };
  });
}

async function checkUserFirstDeposit(db, userId, lockedUserRow = null) {
  const uid = String(userId || '').trim();
  if (!uid) return { ok: false, info: null };
  let user = lockedUserRow;
  if (!user) {
    const uRes = await db.query(
      `SELECT user_id, first_deposit_completed, total_deposited FROM users WHERE user_id=$1`,
      [uid]
    );
    user = uRes.rows[0] || null;
  }
  if (hasUserFirstDeposit({ user })) {
    return { ok: true, user };
  }
  const dRes = await db.query(
    `SELECT txn_id, amount, method, bank_txn_id, created_at
     FROM transactions
     WHERE user_id=$1 AND type='DEPOSIT' AND status='APPROVED'
     ORDER BY created_at ASC LIMIT 1`,
    [uid]
  ).catch(() => ({ rows: [] }));
  const firstDeposit = dRes.rows[0] || null;
  return {
    ok: hasUserFirstDeposit({ user, firstDeposit }),
    user,
    firstDeposit
  };
}

module.exports = {
  FIRST_DEPOSIT_REQUIRED_MSG,
  ADMIN_NO_FIRST_DEP_MSG,
  hasUserFirstDeposit,
  fetchFirstDepositMap,
  attachFirstDepositInfo,
  checkUserFirstDeposit
};
