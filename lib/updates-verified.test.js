'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  FIRST_DEPOSIT_REQUIRED_MSG,
  ADMIN_NO_FIRST_DEP_MSG,
  hasUserFirstDeposit,
  fetchFirstDepositMap,
  attachFirstDepositInfo,
  checkUserFirstDeposit
} = require('./withdrawal-guard');

const {
  buildBilingualMessages,
  getTermsSections,
  renderTermsHtml
} = require('./terms-content');

test('hasUserFirstDeposit accurately detects completed first deposit vs bonus-only account', () => {
  assert.equal(hasUserFirstDeposit({ user: { first_deposit_completed: 'YES', total_deposited: 0 } }), true);
  assert.equal(hasUserFirstDeposit({ user: { first_deposit_completed: 'NO', total_deposited: 100 } }), true);
  assert.equal(hasUserFirstDeposit({ user: { first_deposit_completed: 'NO', total_deposited: 0 }, firstDeposit: { txnId: 'DEP-1' } }), true);
  assert.equal(hasUserFirstDeposit({ user: { first_deposit_completed: 'NO', total_deposited: 0 } }), false);
  assert.equal(hasUserFirstDeposit({}), false);
});

test('attachFirstDepositInfo enriches withdrawal rows with earliest approved deposit and flags missing depositors', async () => {
  const fakeDb = {
    async query(sql, params) {
      if (/FROM users/i.test(sql)) {
        assert.deepEqual(params[0], ['U1', 'U2']);
        return {
          rows: [
            { user_id: 'U1', first_deposit_completed: 'YES', total_deposited: '450.00' },
            { user_id: 'U2', first_deposit_completed: 'NO', total_deposited: '0.00' }
          ]
        };
      }
      if (/FROM transactions/i.test(sql)) {
        return {
          rows: [
            {
              txn_id: 'DEP-FIRST',
              user_id: 'U1',
              method: 'CBE',
              amount: '100.00',
              bank_txn_id: 'FT261129ABCD',
              created_at: 1732800000000
            },
            {
              txn_id: 'DEP-SECOND',
              user_id: 'U1',
              method: 'Telebirr',
              amount: '350.00',
              bank_txn_id: 'DKS4S3BC50',
              created_at: 1732805000000
            }
          ]
        };
      }
      return { rows: [] };
    }
  };

  const map = await fetchFirstDepositMap(fakeDb, ['U1', 'U2']);
  assert.equal(map.get('U1').hasFirstDeposit, true);
  assert.equal(map.get('U1').firstDepositTxnId, 'DEP-FIRST');
  assert.equal(map.get('U1').firstDepositAmount, 100);
  assert.equal(map.get('U1').firstDepositRef, 'FT261129ABCD');
  assert.equal(map.get('U2').hasFirstDeposit, false);
  assert.equal(map.get('U2').noFirstDepositFlag, true);

  const enriched = await attachFirstDepositInfo(
    [
      { txn_id: 'WD-1', user_id: 'U1', amount: 200 },
      { txn_id: 'WD-2', user_id: 'U2', amount: 150 }
    ],
    fakeDb
  );
  assert.equal(enriched[0].hasFirstDeposit, true);
  assert.equal(enriched[0].noFirstDepositFlag, false);
  assert.equal(enriched[1].hasFirstDeposit, false);
  assert.equal(enriched[1].noFirstDepositFlag, true);
  assert.equal(enriched[1].firstDepositAmount, null);
});

test('checkUserFirstDeposit blocks bonus-only players and allows verified depositors', async () => {
  const bonusOnlyDb = {
    async query(sql) {
      if (/FROM users/i.test(sql)) {
        return { rows: [{ user_id: 'U_BONUS', first_deposit_completed: 'NO', total_deposited: '0' }] };
      }
      return { rows: [] };
    }
  };
  const resBlocked = await checkUserFirstDeposit(bonusOnlyDb, 'U_BONUS');
  assert.equal(resBlocked.ok, false);

  const fallbackApprovedDb = {
    async query(sql) {
      if (/FROM users/i.test(sql)) {
        return { rows: [{ user_id: 'U_DEP', first_deposit_completed: 'NO', total_deposited: '0' }] };
      }
      if (/FROM transactions/i.test(sql)) {
        return { rows: [{ txn_id: 'DEP-99', amount: 100, method: 'Telebirr', bank_txn_id: 'ABC12345', created_at: 1732800000000 }] };
      }
      return { rows: [] };
    }
  };
  const resFallbackOk = await checkUserFirstDeposit(fallbackApprovedDb, 'U_DEP');
  assert.equal(resFallbackOk.ok, true);
  assert.equal(resFallbackOk.firstDeposit.txn_id, 'DEP-99');

  assert.match(FIRST_DEPOSIT_REQUIRED_MSG, /First deposit required/i);
  assert.match(FIRST_DEPOSIT_REQUIRED_MSG, /የመጀመሪያ ተቀማጭ/);
  assert.match(ADMIN_NO_FIRST_DEP_MSG, /no completed first deposit/i);
});

test('buildBilingualMessages uses active wagerReqMult dynamically and provides Amharic + English copy', () => {
  const m50 = buildBilingualMessages({ wagerReqMult: 50, wagerLeft: 420.5, depositOddReq: 5, depositOddsLeft: 3.2 });
  assert.match(m50.wageringToast, /50x/);
  assert.match(m50.wageringToast, /420\.50 ETB/);
  assert.match(m50.wageringToast, /ውርርድ/);
  assert.doesNotMatch(m50.wageringToast, /100x/);

  const m100 = buildBilingualMessages({ wagerReqMult: 100, wagerLeft: 2000, depositOddReq: 5, depositOddsLeft: 0 });
  assert.match(m100.wageringToast, /100x/);
  assert.match(m100.firstDepositRequiredToast, /First deposit required/);
  assert.match(m100.firstDepositRequiredToast, /የመጀመሪያ ተቀማጭ/);
  assert.match(m100.seeMoreLabel, /See more details/);
  assert.match(m100.seeMoreLabel, /ዝርዝር ይመልከቱ/);
});

test('getTermsSections and renderTermsHtml render Amharic + English sections and respect langMode', () => {
  const sections = getTermsSections({ wagerReqMult: 75, depositOddReq: 5, firstDepBonusMin: 300, minDep: 50, minWd: 100 });
  assert.equal(sections.length, 4);
  assert.match(sections[1].titleEn, /75x/);
  assert.match(sections[2].en[0], /300\+ ETB/);

  const htmlBoth = renderTermsHtml({ wagerReqMult: 75 }, 'both');
  assert.match(htmlBoth, /ENGLISH/);
  assert.match(htmlBoth, /አማርኛ/);
  assert.match(htmlBoth, /75x/);

  const htmlEn = renderTermsHtml({ wagerReqMult: 50 }, 'en');
  assert.match(htmlEn, /ENGLISH/);
  assert.doesNotMatch(htmlEn, /terms-lang-am/);

  const htmlAm = renderTermsHtml({ wagerReqMult: 50 }, 'am');
  assert.match(htmlAm, /terms-lang-am/);
  assert.doesNotMatch(htmlAm, /ENGLISH/);
});

test('UI & Server wiring verification for deposit default, terms screen, admin filters, and 400 error codes', () => {
  const hp = fs.readFileSync(path.join(__dirname, '..', 'homepage.html'), 'utf8');
  assert.match(hp, /id="depositAmountInput"[^>]*value="100"/);
  assert.match(hp, /300\+ ETB/);
  assert.match(hp, /id="profTermsRow"/);
  assert.match(hp, /id="tab-terms"/);
  assert.match(hp, /src="\/terms-view\.js"/);

  const adm = fs.readFileSync(path.join(__dirname, '..', 'betadmin.html'), 'utf8');
  assert.match(adm, /Verified &(?:amp;)? Recent Deposits/);
  assert.match(adm, /Rejected &(?:amp;)? Failed Deposits Review/);
  assert.match(adm, /Re-review/);
  assert.match(adm, /NO FIRST DEPOSIT/);

  const srv = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(srv, /\/api\/admin\/re-review-deposit/);
  assert.match(srv, /FIRST_DEPOSIT_REQUIRED_MSG/);
  assert.match(srv, /ADMIN_NO_FIRST_DEP_MSG, 400/);
});
