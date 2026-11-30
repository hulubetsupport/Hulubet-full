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

test('MIN DEPOSIT is 100 ETB across backend and UI while 300 ETB First Deposit Bonus min is untouched', () => {
  const srv = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  assert.match(srv, /MIN_DEP:\s*100\b/);
  assert.match(srv, /FIRST_DEP_BONUS_MIN:\s*300\b/);

  const hp = fs.readFileSync(path.join(__dirname, '..', 'homepage.html'), 'utf8');
  assert.match(hp, /Amount \(min 100 ETB\)/);
  assert.match(hp, /id="depositAmountInput"[^>]*min="100"/);
  assert.match(hp, /Minimum deposit is 100 ETB/);
  assert.match(hp, /minDep:\s*100\b/);
  assert.match(hp, /300\+ ETB/);

  const tc = require('./terms-content');
  const defaultSec = tc.getTermsSections({});
  assert.match(defaultSec[0].en[0], /min 100 ETB/);

  const tgBot = fs.readFileSync(path.join(__dirname, 'telegram-bot.js'), 'utf8');
  assert.match(tgBot, /minimum 100 ETB/);
});

test('parseImageDataUrl normalizes jpg/whitespace and enforces 4MB cap', () => {
  const { parseImageDataUrl } = require('./broadcast');
  const tinyPng = 'data:image/jpg;base64, /9j/4AAQ \n SkZJRg==';
  const parsed = parseImageDataUrl(tinyPng);
  assert.ok(parsed);
  assert.equal(parsed.mime, 'image/jpeg');
  assert.equal(parsed.filename, 'broadcast.jpg');

  const over4MbB64 = Buffer.alloc(4 * 1024 * 1024 + 32, 1).toString('base64');
  assert.equal(parseImageDataUrl('data:image/png;base64,' + over4MbB64), null);
  assert.equal(parseImageDataUrl('data:text/plain;base64,SGVsbG8='), null);
});

test('broadcast handles >100kb payloads, missing BOT_TOKEN, 429 retry, file_id caching, and sent/failed progress', async () => {
  const express = require('express');
  const http = require('http');
  const { registerBroadcastRoutes } = require('./broadcast');

  const app = express();
  app.use('/api/admin/broadcast', express.json({ limit: '6mb' }));
  app.use(express.json({ limit: '100kb' }));
  app.use((err, _req, res, next) => {
    if (err?.type === 'entity.too.large' || err?.status === 413) {
      return res.status(413).json({ success: false, message: 'Request too large (max 4 MB image / 6 MB payload).' });
    }
    if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
      return res.status(400).json({ success: false, message: 'Invalid JSON request payload.' });
    }
    next(err);
  });

  const settings = new Map();
  let envToken = '';
  const fakePool = {
    async query(sql, params) {
      if (/SELECT value FROM system_settings/i.test(sql)) {
        return { rows: settings.has(params[0]) ? [{ value: settings.get(params[0]) }] : [] };
      }
      if (/INSERT INTO system_settings/i.test(sql)) {
        settings.set(params[0], params[1]);
        return { rows: [] };
      }
      return { rows: [] };
    }
  };
  class Biz extends Error { constructor(msg, code = 400) { super(msg); this.code = code; } }
  const h = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(e => {
    res.status(e.code || 500).json({ success: false, message: e.message || 'Server error' });
  });
  registerBroadcastRoutes(app, {
    pool: fakePool,
    env: new Proxy({}, { get: (_, k) => (k === 'BOT_TOKEN' ? envToken : '') }),
    admin: (_req, _res, next) => next(),
    h,
    Biz,
    alog: () => {}
  });

  const srv = http.createServer(app);
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const port = srv.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const origFetch = global.fetch;
  const tgCalls = [];
  let retryOnce = true;

  try {
    // 1. Missing BOT_TOKEN fails fast with clear JSON message
    const rNoTok = await origFetch(`${baseUrl}/api/admin/broadcast/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetMode: 'selected', userIds: ['111'], text: 'Hello' })
    });
    assert.equal(rNoTok.status, 400);
    const jNoTok = await rNoTok.json();
    assert.equal(jNoTok.success, false);
    assert.match(jNoTok.message, /BOT_TOKEN/i);

    // 2. Malformed JSON returns JSON instead of HTML
    const rBadJson = await origFetch(`${baseUrl}/api/admin/broadcast/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{bad json'
    });
    assert.equal(rBadJson.status, 400);
    const jBadJson = await rBadJson.json();
    assert.equal(jBadJson.success, false);
    assert.match(jBadJson.message, /Invalid JSON/i);

    // 3. Large >150KB uploaded image succeeds, caches file_id, retries 429, and tracks sent/failed progress
    envToken = '123456:TEST_TOKEN';
    global.fetch = async (url, opts) => {
      if (!String(url).startsWith('https://api.telegram.org/')) return origFetch(url, opts);
      const isForm = opts && opts.body && typeof opts.body.append === 'function';
      const parsed = isForm ? null : JSON.parse(opts.body);
      const uid = isForm ? opts.body.get('chat_id') : parsed.chat_id;
      tgCalls.push({ uid, isForm, photo: parsed?.photo });

      if (uid === '111') {
        return {
          status: 200,
          async json() { return { ok: true, result: { photo: [{ file_id: 'SMALL_FID' }, { file_id: 'CACHED_FID_999' }] } }; }
        };
      }
      if (uid === '222' && retryOnce) {
        retryOnce = false;
        return {
          status: 429,
          async json() { return { ok: false, parameters: { retry_after: 0.5 }, description: 'Too Many Requests' }; }
        };
      }
      if (uid === '222') {
        return { status: 200, async json() { return { ok: true, result: { message_id: 2 } }; } };
      }
      return {
        status: 403,
        async json() { return { ok: false, description: 'Forbidden: bot was blocked by the user' }; }
      };
    };

    const bigImgB64 = Buffer.alloc(160 * 1024, 2).toString('base64');
    const rBig = await origFetch(`${baseUrl}/api/admin/broadcast/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetMode: 'selected',
        userIds: ['111', '222', '333'],
        text: 'Promo',
        imageDataUrl: 'data:image/png;base64,' + bigImgB64
      })
    });
    assert.equal(rBig.status, 200);
    const jBig = await rBig.json();
    assert.equal(jBig.success, true);
    assert.ok(jBig.jobId);

    // Poll until COMPLETED (up to 3s)
    let progress = null;
    for (let i = 0; i < 30; i++) {
      const rSt = await origFetch(`${baseUrl}/api/admin/broadcast/status/${jBig.jobId}`);
      const jSt = await rSt.json();
      progress = jSt.progress;
      if (progress && progress.status === 'COMPLETED') break;
      await new Promise(r => setTimeout(r, 100));
    }
    assert.equal(progress.status, 'COMPLETED');
    assert.equal(progress.sent, 2);
    assert.equal(progress.failed, 1);
    assert.match(progress.lastError, /blocked by the user/i);
    assert.equal(tgCalls[0].isForm, true);
    assert.equal(tgCalls[1].isForm, false);
    assert.equal(tgCalls[1].photo, 'CACHED_FID_999');

    const bHtml = fs.readFileSync(path.join(__dirname, '..', 'broadcast.html'), 'utf8');
    assert.match(bHtml, /id="progressCard"/);
    assert.doesNotMatch(bHtml, /Bad server response/);
  } finally {
    global.fetch = origFetch;
    await new Promise(resolve => srv.close(resolve));
  }
});

test('betadmin.html cashier UI redesign preserves all API endpoints/buttons and implements dark mobile-first rows, sticky summary, filters, and HIGH badge', () => {
  const vm = require('node:vm');
  const adm = fs.readFileSync(path.join(__dirname, '..', 'betadmin.html'), 'utf8');

  // Dark theme & single-file structure
  assert.doesNotMatch(adm, /prefers-color-scheme:\s*light/i);
  assert.match(adm, /color-scheme:\s*dark/i);

  // Sticky summary bar, 12h/24h/3d chips, Withdrawals|Deposits tabs, filters, HIGH badge
  assert.match(adm, /class="cw-sticky"/);
  assert.match(adm, /\['12h',\s*'24h',\s*'3d'\]/);
  assert.match(adm, /class="tx-row/);
  assert.match(adm, /⚠ HIGH/);
  assert.match(adm, /'exportWithdrawals'/);
  assert.match(adm, /'exportDeposits'/);
  assert.match(adm, /btn\('⟳ Refresh',\s*'refresh'/);
  assert.match(adm, /Check SMS/);
  assert.match(adm, /btn\('Paid',\s*'wdOk'/);
  assert.match(adm, /btn\('Reject',\s*'wdNo'/);

  // Preserved API endpoints
  for (const ep of [
    '/api/admin/approve-withdrawal',
    '/api/admin/reject-withdrawal',
    '/api/admin/check-withdrawal-sms',
    '/api/agent/approve-withdrawal',
    '/api/agent/reject-withdrawal',
    '/api/agent/check-withdrawal-sms',
    '/api/admin/approve-deposit',
    '/api/admin/reject-deposit',
    '/api/admin/re-review-deposit'
  ]) {
    assert.ok(adm.includes(ep), `Missing preserved API endpoint ${ep}`);
  }

  // Evaluate pure helper functions from betadmin.html script in an isolated VM
  const scriptSrc = adm.match(/<script>([\s\S]*?)<\/script>/)[1];
  const sliceStart = scriptSrc.indexOf('function isHighWithdrawal(');
  const sliceEnd = scriptSrc.indexOf('function renderWithdrawalRow(');
  assert.ok(sliceStart > 0 && sliceEnd > sliceStart);

  const now = Date.now();
  const sandbox = {
    ROLE: 'admin',
    txWindow: '24h',
    wdFilterQ: '',
    wdFilterMethod: 'ALL',
    wdStatusFilter: 'ALL',
    wdSortBy: 'pending_first',
    depFilterQ: '',
    depFilterMethod: 'ALL',
    depStatusFilter: 'ALL',
    depSortBy: 'pending_first',
    D: {
      wd: [
        { txn_id: 'WD-1', user_id: 'U1', username: 'u1', recipient_name: 'High Winner', method: 'CBE', amount: 1800, sender_account: '1000123', status: 'pending', created_at: new Date(now - 3600e3).toISOString(), hasFirstDeposit: true, firstDepositAmount: 100 },
        { txn_id: 'WD-2', user_id: 'U2', username: 'u2', recipient_name: 'Normal User', method: 'Telebirr', amount: 200, sender_account: '091122', status: 'approved', created_at: new Date(now - 2 * 3600e3).toISOString(), hasFirstDeposit: true, firstDepositAmount: 200 },
        { txn_id: 'WD-3', user_id: 'U3', username: 'u3', recipient_name: 'Old Paid', method: 'Telebirr', amount: 500, sender_account: '091133', status: 'approved', created_at: new Date(now - 20 * 3600e3).toISOString(), hasFirstDeposit: true, firstDepositAmount: 500 }
      ],
      pendingWithdrawals: [
        { txn_id: 'WD-1', user_id: 'U1', username: 'u1', recipient_name: 'High Winner', method: 'CBE', amount: 1800, sender_account: '1000123', status: 'pending', created_at: new Date(now - 3600e3).toISOString(), hasFirstDeposit: true, firstDepositAmount: 100 }
      ],
      dep: [
        { txn_id: 'DEP-1', user_id: 'U1', username: 'u1', method: 'CBE', amount: 100, status: 'approved', bank_txn_id: 'FT12345678', created_at: new Date(now - 5 * 3600e3).toISOString() },
        { txn_id: 'DEP-2', user_id: 'U4', username: 'u4', method: 'Telebirr', amount: 300, status: 'pending', created_at: new Date(now - 1000e3).toISOString() }
      ],
      rejectedDeposits: [
        { txn_id: 'DEP-3', user_id: 'U5', username: 'u5', method: 'Telebirr', amount: 150, status: 'failed', remarks: 'Not found', created_at: new Date(now - 7200e3).toISOString() }
      ],
      pendingDeposits: [
        { txn_id: 'DEP-2', user_id: 'U4', username: 'u4', method: 'Telebirr', amount: 300, status: 'pending', created_at: new Date(now - 1000e3).toISOString() }
      ]
    },
    AG: null
  };
  vm.createContext(sandbox);
  vm.runInContext(scriptSrc.slice(sliceStart, sliceEnd), sandbox);

  assert.equal(sandbox.isHighWithdrawal({ hasFirstDeposit: true, amt: 1800, firstDepositAmount: 100 }), true);
  assert.equal(sandbox.isHighWithdrawal({ hasFirstDeposit: true, amt: 300, firstDepositAmount: 100 }), true);
  assert.equal(sandbox.isHighWithdrawal({ hasFirstDeposit: true, amt: 250, firstDepositAmount: 150 }), false);
  assert.equal(sandbox.isHighWithdrawal({ hasFirstDeposit: false, amt: 5000, firstDepositAmount: null }), false);

  const wds = sandbox.normalizeWithdrawals();
  const deps = sandbox.normalizeDeposits();
  assert.equal(wds.length, 3); // WD-1 deduped across pendingWithdrawals & wd
  assert.equal(deps.length, 3); // DEP-2 deduped across pendingDeposits & dep

  sandbox.txWindow = '12h';
  const sum12h = sandbox.computeCashierSummary(wds, deps);
  assert.equal(sum12h.depTotal, 100);
  assert.equal(sum12h.wdTotal, 200); // WD-3 is 20h ago so excluded from 12h
  assert.equal(sum12h.totalPend, 2); // WD-1 + DEP-2

  sandbox.txWindow = '24h';
  const sum24h = sandbox.computeCashierSummary(wds, deps);
  assert.equal(sum24h.wdTotal, 700); // WD-2 + WD-3

  sandbox.wdStatusFilter = 'HIGH';
  const highOnly = sandbox.filterWithdrawalsList(wds);
  assert.equal(highOnly.length, 1);
  assert.equal(highOnly[0].id, 'WD-1');
});


