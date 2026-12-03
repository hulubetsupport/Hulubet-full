'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildFinanceSummary } = require('./finance-report');

test('finance-report merges spacing duplicates (Agent1 vs Agent 1), maps Owner account holders to Owner, and reconciles Net Held', () => {
  const accounts = [
    { owner_label: 'Owner', account_name: 'Aymen' },
    { owner_label: 'Agent 1', account_name: 'Abebe' }
  ];
  const smsAgents = [
    { name: 'Agent 1' },
    { name: 'Agent 2' }
  ];

  const depositBuckets = [
    { agent_assigned: 'Owner', cnt: 10, total: 5000 },
    { agent_assigned: 'Agent1', cnt: 4, total: 2000 },
    { agent_assigned: 'Agent 1', cnt: 3, total: 1500 },
    { agent_assigned: 'Agent 2', cnt: 2, total: 1000 }
  ];

  const withdrawalBuckets = [
    { agent_assigned: '', processed_by: 'Admin', cnt: 2, total: 1200, verified_cnt: 0, verified_total: 0 },
    { agent_assigned: 'Aymen', processed_by: 'AutoVerify', cnt: 3, total: 1800, verified_cnt: 3, verified_total: 1800 },
    { agent_assigned: 'Agent1', processed_by: 'Agent: Agent1', cnt: 2, total: 900, verified_cnt: 1, verified_total: 400 }
  ];

  const ledgerBuckets = [
    { entry_type: 'OWNER_TO_AGENT', agent_name: 'Agent 1', total: 600 },
    { entry_type: 'AGENT_TO_OWNER', agent_name: 'Agent1', total: 300 },
    { entry_type: 'OWNER_EXPENSE', agent_name: 'Owner', total: 500 }
  ];

  const { agentSummary, systemSummary } = buildFinanceSummary({
    accounts,
    smsAgents,
    depositBuckets,
    withdrawalBuckets,
    ledgerBuckets
  });

  // Owner first, then alphabetical Agent 1, Agent 2
  assert.deepEqual(agentSummary.map(a => a.agent), ['Owner', 'Agent 1', 'Agent 2']);

  const owner = agentSummary[0];
  assert.equal(owner.depositsAmount, 5000);
  assert.equal(owner.withdrawalsCount, 5);
  assert.equal(owner.withdrawalsAmount, 3000); // 1200 + 1800
  assert.equal(owner.withdrawalsVerifiedAmount, 1800);
  assert.equal(owner.withdrawalsManualAmount, 1200);
  assert.equal(owner.outgoingExpenses, 500);
  assert.equal(owner.netCashHeld, 1500); // 5000 - 3000 - 500

  const ag1 = agentSummary[1];
  assert.equal(ag1.depositsCount, 7);
  assert.equal(ag1.depositsAmount, 3500); // 2000 + 1500 merged!
  assert.equal(ag1.withdrawalsAmount, 900);
  assert.equal(ag1.withdrawalsVerifiedAmount, 400);
  assert.equal(ag1.withdrawalsManualAmount, 500);
  assert.equal(ag1.floatFromOwner, 600);
  assert.equal(ag1.returnedToOwner, 300);
  assert.equal(ag1.netCashHeld, 2900); // 3500 + 600 - 900 - 300

  assert.equal(systemSummary.totalDepositsAmount, 9500);
  assert.equal(systemSummary.totalWithdrawalsAmount, 3900);
  assert.equal(systemSummary.totalWithdrawalsVerifiedAmount, 2200);
  assert.equal(systemSummary.totalWithdrawalsManualAmount, 1700);
  assert.equal(systemSummary.totalExpensesAmount, 500);
  assert.equal(systemSummary.netSystemCash, 5100); // 9500 - 3900 - 500
});
