'use strict';

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function normKey(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Resolves raw agent/owner/actor strings into canonical buckets so spacing differences
 * (e.g. "Agent1" vs "Agent 1") or Owner account holder names (e.g. "Aymen" under Owner)
 * do not split deposits and payouts into contradictory Net Held buckets.
 */
function buildBucketResolver({ smsAgents = [], accounts = [] } = {}) {
  const canonicalByKey = new Map();
  canonicalByKey.set('owner', 'Owner');

  // 1. Registered SMS agents get first priority on exact/normalized name
  for (const a of smsAgents) {
    const clean = String(a?.name || '').trim();
    if (!clean) continue;
    const k = normKey(clean);
    if (k && !canonicalByKey.has(k)) canonicalByKey.set(k, clean);
  }

  // 2. Payment account owner_labels (e.g., "Owner", "Agent 1")
  for (const acc of accounts) {
    const lbl = String(acc?.owner_label || acc?.ownerLabel || 'Owner').trim();
    if (!lbl) continue;
    const k = normKey(lbl);
    if (k && !canonicalByKey.has(k)) canonicalByKey.set(k, lbl);
  }

  // 3. Payment account holder names (e.g., "Aymen" -> "Owner") unless already a distinct agent
  const holderAliasByKey = new Map();
  for (const acc of accounts) {
    const holder = String(acc?.account_name || acc?.accountName || '').trim();
    const ownerLbl = String(acc?.owner_label || acc?.ownerLabel || 'Owner').trim() || 'Owner';
    const hk = normKey(holder);
    const ok = normKey(ownerLbl);
    if (hk && !canonicalByKey.has(hk)) {
      holderAliasByKey.set(hk, canonicalByKey.get(ok) || ownerLbl);
    }
  }

  return function resolveBucket(rawLabel) {
    const trimmed = String(rawLabel || '')
      .replace(/^Agent:\s*/i, '')
      .trim();
    if (!trimmed) return 'Owner';

    const low = trimmed.toLowerCase();
    if (['admin', 'autoverify', 'auto', 'system', 'cashier', 'owner'].includes(low)) {
      return 'Owner';
    }

    const k = normKey(trimmed);
    if (canonicalByKey.has(k)) return canonicalByKey.get(k);
    if (holderAliasByKey.has(k)) return holderAliasByKey.get(k);

    // Format "agent1" -> "Agent 1" when no custom spelling is registered
    const m = /^agent\s*(\d+)$/i.exec(trimmed);
    if (m) return `Agent ${m[1]}`;

    return trimmed;
  };
}

function buildFinanceSummary({
  accounts = [],
  smsAgents = [],
  depositBuckets = [],
  withdrawalBuckets = [],
  ledgerBuckets = []
} = {}) {
  const resolveBucket = buildBucketResolver({ smsAgents, accounts });
  const summaryMap = new Map();

  const ensureBucket = label => {
    const k = resolveBucket(label);
    if (!summaryMap.has(k)) {
      summaryMap.set(k, {
        agent: k,
        depositsCount: 0,
        depositsAmount: 0,
        withdrawalsCount: 0,
        withdrawalsAmount: 0,
        withdrawalsVerifiedCount: 0,
        withdrawalsVerifiedAmount: 0,
        withdrawalsManualCount: 0,
        withdrawalsManualAmount: 0,
        floatFromOwner: 0,
        returnedToOwner: 0,
        outgoingExpenses: 0,
        netCashHeld: 0
      });
    }
    return summaryMap.get(k);
  };

  ensureBucket('Owner');
  for (const acc of accounts) ensureBucket(acc?.owner_label || acc?.ownerLabel || 'Owner');
  for (const ag of smsAgents) ensureBucket(ag?.name);

  for (const row of depositBuckets) {
    const b = ensureBucket(row.agent_assigned ?? row.agent ?? 'Owner');
    const cnt = Number(row.cnt ?? row.count ?? 0);
    const amt = round2(row.total ?? row.amount ?? 0);
    b.depositsCount += cnt;
    b.depositsAmount = round2(b.depositsAmount + amt);
  }

  for (const row of withdrawalBuckets) {
    const rawActor = String(row.agent_assigned ?? row.agent ?? '').trim()
      || String(row.processed_by || '').replace(/^Agent:\s*/i, '').trim()
      || 'Owner';
    const b = ensureBucket(rawActor);
    const cnt = Number(row.cnt ?? row.count ?? 0);
    const amt = round2(row.total ?? row.amount ?? 0);
    const verCnt = Number(row.verified_cnt ?? row.verifiedCount ?? (row.payout_verified ? cnt : 0));
    const verAmt = round2(row.verified_total ?? row.verifiedAmount ?? (row.payout_verified ? amt : 0));
    b.withdrawalsCount += cnt;
    b.withdrawalsAmount = round2(b.withdrawalsAmount + amt);
    b.withdrawalsVerifiedCount += verCnt;
    b.withdrawalsVerifiedAmount = round2(b.withdrawalsVerifiedAmount + verAmt);
  }

  for (const row of ledgerBuckets) {
    const type = String(row.entry_type || '').toUpperCase();
    if (type === 'OWNER_MANUAL_ADJ') continue;
    const b = ensureBucket(row.agent_name || row.agent || 'Owner');
    const amt = round2(row.total ?? row.amount ?? 0);
    if (type === 'OWNER_TO_AGENT') b.floatFromOwner = round2(b.floatFromOwner + amt);
    else if (type === 'AGENT_TO_OWNER') b.returnedToOwner = round2(b.returnedToOwner + amt);
    else if (type === 'OWNER_EXPENSE') b.outgoingExpenses = round2(b.outgoingExpenses + amt);
  }

  const agentSummary = [...summaryMap.values()].map(b => {
    const withdrawalsManualCount = Math.max(0, b.withdrawalsCount - b.withdrawalsVerifiedCount);
    const withdrawalsManualAmount = round2(Math.max(0, b.withdrawalsAmount - b.withdrawalsVerifiedAmount));
    const netCashHeld = round2(
      b.depositsAmount + b.floatFromOwner - b.withdrawalsAmount - b.returnedToOwner - b.outgoingExpenses
    );
    return {
      ...b,
      withdrawalsManualCount,
      withdrawalsManualAmount,
      netCashHeld
    };
  });

  // Sort Owner first, then alphabetical agents
  agentSummary.sort((a, b) => {
    if (a.agent === 'Owner' && b.agent !== 'Owner') return -1;
    if (b.agent === 'Owner' && a.agent !== 'Owner') return 1;
    return a.agent.localeCompare(b.agent);
  });

  const systemSummary = agentSummary.reduce((acc, s) => {
    acc.totalDepositsCount += s.depositsCount;
    acc.totalDepositsAmount = round2(acc.totalDepositsAmount + s.depositsAmount);
    acc.totalWithdrawalsCount += s.withdrawalsCount;
    acc.totalWithdrawalsAmount = round2(acc.totalWithdrawalsAmount + s.withdrawalsAmount);
    acc.totalWithdrawalsVerifiedCount += s.withdrawalsVerifiedCount;
    acc.totalWithdrawalsVerifiedAmount = round2(acc.totalWithdrawalsVerifiedAmount + s.withdrawalsVerifiedAmount);
    acc.totalWithdrawalsManualCount += s.withdrawalsManualCount;
    acc.totalWithdrawalsManualAmount = round2(acc.totalWithdrawalsManualAmount + s.withdrawalsManualAmount);
    acc.totalFloatSent = round2(acc.totalFloatSent + s.floatFromOwner);
    acc.totalFloatReturned = round2(acc.totalFloatReturned + s.returnedToOwner);
    acc.totalExpensesAmount = round2(acc.totalExpensesAmount + s.outgoingExpenses);
    return acc;
  }, {
    totalDepositsCount: 0,
    totalDepositsAmount: 0,
    totalWithdrawalsCount: 0,
    totalWithdrawalsAmount: 0,
    totalWithdrawalsVerifiedCount: 0,
    totalWithdrawalsVerifiedAmount: 0,
    totalWithdrawalsManualCount: 0,
    totalWithdrawalsManualAmount: 0,
    totalFloatSent: 0,
    totalFloatReturned: 0,
    totalExpensesAmount: 0,
    netSystemCash: 0
  });
  systemSummary.netSystemCash = round2(
    systemSummary.totalDepositsAmount - systemSummary.totalWithdrawalsAmount - systemSummary.totalExpensesAmount
  );

  return {
    agentSummary,
    systemSummary,
    resolveBucket
  };
}

module.exports = {
  buildBucketResolver,
  buildFinanceSummary
};
