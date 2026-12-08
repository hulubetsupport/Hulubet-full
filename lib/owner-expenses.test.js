'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  validateExpenseInput,
  parseLedgerEntry,
  summarizeLedgerEntries
} = require('./owner-expenses');

test('owner-expenses: parseLedgerEntry strips prefixes cleanly and extracts category, reasonText, and depTxnId', () => {
  const testTopup = parseLedgerEntry({
    entry_type: 'OWNER_EXPENSE',
    notes: '[Test Top-up (DEP-0F857F1F5A)] የተቀነሰበት',
    raw_sms: 'DEP-0F857F1F5A'
  });
  assert.deepEqual(testTopup, {
    category: 'TEST_TOPUP',
    categoryLabel: 'Test Top-up',
    reasonText: 'የተቀነሰበት',
    depTxnId: 'DEP-0F857F1F5A'
  });

  const serverRow = parseLedgerEntry({
    entry_type: 'OWNER_EXPENSE',
    notes: '[SERVER] Server coast',
    raw_sms: ''
  });
  assert.deepEqual(serverRow, {
    category: 'SERVER',
    categoryLabel: 'Server',
    reasonText: 'Server coast',
    depTxnId: ''
  });

  const opsWithDep = parseLedgerEntry({
    entry_type: 'OWNER_EXPENSE',
    notes: '[OPERATIONS] ደመወዝ ለአይመን | DEP-AYMEN01',
    raw_sms: ''
  });
  assert.deepEqual(opsWithDep, {
    category: 'OPERATIONS',
    categoryLabel: 'Operations',
    reasonText: 'ደመወዝ ለአይመን',
    depTxnId: 'DEP-AYMEN01'
  });

  const floatRow = parseLedgerEntry({
    entry_type: 'OWNER_TO_AGENT',
    agent_name: 'Cashier1',
    notes: 'Float transfer'
  });
  assert.equal(floatRow.category, 'FLOAT_OUT');
  assert.equal(floatRow.categoryLabel, 'Float Sent');
  assert.equal(floatRow.reasonText, 'Float transfer');
});

test('owner-expenses: summarizeLedgerEntries totals expenses by category and bank separately from float', () => {
  const rows = [
    { entry_type: 'OWNER_EXPENSE', method: 'Telebirr', amount: 1000, notes: '[Test Top-up (DEP-AAA111)] የተቀነሰበት', raw_sms: 'DEP-AAA111' },
    { entry_type: 'OWNER_EXPENSE', method: 'Telebirr', amount: 2200, notes: '[OPERATIONS] ደመወዝ ለአይመን', raw_sms: '' },
    { entry_type: 'OWNER_EXPENSE', method: 'CBE', amount: 419, notes: '[SERVER] Server coast', raw_sms: '' },
    { entry_type: 'OWNER_TO_AGENT', method: 'Telebirr', amount: 5000, notes: 'Float' },
    { entry_type: 'AGENT_TO_OWNER', method: 'CBE', amount: 1500, notes: 'Return' }
  ];
  const sum = summarizeLedgerEntries(rows);
  assert.equal(sum.totalCount, 5);
  assert.equal(sum.expenseCount, 3);
  assert.equal(sum.expenseTotal, 3619);
  assert.equal(sum.floatSentTotal, 5000);
  assert.equal(sum.floatReturnedTotal, 1500);
  assert.equal(sum.byCategory.TEST_TOPUP, 1000);
  assert.equal(sum.byCategory.OPERATIONS, 2200);
  assert.equal(sum.byCategory.SERVER, 419);
  assert.equal(sum.byMethod.Telebirr, 3200);
  assert.equal(sum.byMethod.CBE, 419);

  const valid = validateExpenseInput({
    category: 'OPERATIONS',
    amount: 2200,
    reason: 'Salary',
    bankRef: 'FT26339L94BN',
    method: 'Telebirr'
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.data.formattedNotes, '[OPERATIONS] Salary');
});
