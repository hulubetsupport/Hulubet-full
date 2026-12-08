'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { parsers } = require('./sms-verify-server');

test('SMS parsers accurately extract Telebirr EN/AM and CBE fields', () => {
  // 1. Telebirr English incoming
  const tbEn = 'Dear Abebe, You have received ETB 250.50 from Kebede Tesfaye (0911223344) on 23/11/2026. Your transaction number is TX98765432AB. Your current balance is ETB 1,450.75.';
  const c1 = parsers.classify(tbEn, '127');
  assert.equal(c1.bank, 'Telebirr');
  assert.equal(c1.isIncoming, true);
  assert.equal(c1.isOutgoing, false);
  assert.equal(parsers.extractAmount(tbEn), 250.50);
  assert.equal(parsers.extractBalance(tbEn), 1450.75);
  assert.equal(parsers.extractTelebirrRef(tbEn), 'TX98765432AB');
  assert.equal(parsers.detectCategory(tbEn, true), 'Received');

  // 2. Telebirr Amharic incoming & outgoing
  const tbAmIn = 'ውድ ደንበኛ ከ DAWIT ALEMU (0911998877) 500 ብር ተቀብለዋል። የግብይት ቁጥርዎ CDE4567890FG ነው። ቀሪ ሂሳብ 2500 ብር';
  const c2 = parsers.classify(tbAmIn, 'telebirr');
  assert.equal(c2.bank, 'Telebirr');
  assert.equal(c2.isIncoming, true);
  assert.equal(parsers.extractAmount(tbAmIn), 500);
  assert.equal(parsers.extractBalance(tbAmIn), 2500);
  assert.equal(parsers.extractTelebirrRef(tbAmIn), 'CDE4567890FG');

  const tbAmOut = 'ለ ETHIO TELECOM 100.00 ብር ከፍለዋል። የግብይት ቁጥርዎ OUT12345678 ነው። ቀሪ ሂሳብ 900.00 ብር';
  const c3 = parsers.classify(tbAmOut, '127');
  assert.equal(c3.isIncoming, false);
  assert.equal(c3.isOutgoing, true);
  assert.equal(parsers.detectCategory(tbAmOut, false), 'Payment');

  // 3. CBE FT & v2 receipt link
  const cbeFt = 'Dear Customer, Your Account 1000123456789 has been credited with ETB 1,200.00 from MELAKU TADESSE (FT26327XYZ99). Current balance is ETB 9,000.00.';
  const c4 = parsers.classify(cbeFt, 'CBE');
  assert.equal(c4.bank, 'CBE');
  assert.equal(c4.isIncoming, true);
  assert.equal(parsers.extractAmount(cbeFt), 1200);
  assert.equal(parsers.extractDirectFt(cbeFt), 'FT26327XYZ99');

  const cbeV2 = 'Your account 10001*789 has been credited with ETB 350.00. https://mb.cbe.com.et/v2-AbC123XyZ789 Thank you for banking with CBE';
  assert.equal(parsers.extractV2Code(cbeV2), 'v2-AbC123XyZ789');

  // 4. parseVerifyInput variants
  assert.deepEqual(parsers.parseVerifyInput('FT26327XYZ99', ''), { type: 'ft', value: 'FT26327XYZ99', amount: 0 });
  assert.deepEqual(parsers.parseVerifyInput('https://mb.cbe.com.et/v2-AbC123', ''), { type: 'v2', value: 'v2-AbC123', amount: 0 });
  assert.deepEqual(parsers.parseVerifyInput('https://transactioninfo.ethiotelecom.et/receipt/TX98765432AB', ''), { type: 'tb', value: 'TX98765432AB', amount: 0 });
  assert.equal(parsers.parseVerifyInput('', tbEn).value, 'TX98765432AB');
  assert.equal(parsers.parseVerifyInput('', tbEn).amount, 250.5);
});

test('SMS Verification Server, Direct Deposit Claim, and Interactive Step Games (no auto-cashout)', async (t) => {
  const PORT = 3201;
  const BASE = `http://127.0.0.1:${PORT}`;
  const PIN = 'verifypin99';
  const SECRET = 'test_webhook_secret_token_abc';
  const VERIFY_TOK = 'test_verify_token_xyz';

  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: {
      ...process.env,
      PORT: String(PORT),
      DATABASE_URL: '',
      BOT_TOKEN: '',
      ADMIN_PIN: PIN,
      SECRET_TOKEN: SECRET,
      VERIFY_TOKEN: VERIFY_TOK,
      USE_EXTERNAL_VERIFI: '0'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  t.after(() => {
    try { child.kill('SIGTERM'); } catch (_) {}
  });

  let ready = false;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${BASE}/api/ping`);
      if (r.ok) { ready = true; break; }
    } catch (_) {}
    await new Promise(r => setTimeout(r, 150));
  }
  assert.equal(ready, true, 'Server failed to boot on port 3201');

  const hU = { 'Content-Type': 'application/json', 'x-telegram-init-data': 'demo_session' };
  const hA = { 'Content-Type': 'application/json', 'x-admin-token': PIN };
  const reqJson = async (p, opts = {}) => {
    const r = await fetch(`${BASE}${p}`, opts);
    return { status: r.status, body: await r.json() };
  };

  // Init user
  const init = await reqJson('/api/user/init', { headers: hU });
  assert.equal(init.status, 200);
  const startBal = init.body.balance;

  // 1. Admin SMS config & agent creation
  const cfg = await reqJson('/api/admin/sms-config', { headers: hA });
  assert.equal(cfg.status, 200);
  assert.equal(cfg.body.secretToken, SECRET);
  assert.equal(cfg.body.verifyToken, VERIFY_TOK);

  const ag = await reqJson('/api/admin/sms-agents', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ name: 'Bole Agent', matchText: 'Bole', token: 'agent_tok_1' })
  });
  assert.equal(ag.status, 200);
  assert.equal(ag.body.agent.name, 'Bole Agent');

  // 2. Unauthorized SMS webhook rejected with 401
  const badHook = await reqJson(`/webhook/sms?token=wrong&sender=127&message=hello`);
  assert.equal(badHook.status, 401);

  // 3. Collect Telebirr incoming SMS via GET & CBE via POST
  const tbMsg = encodeURIComponent('You have received ETB 250.00 from Dawit (Bole) on 23/11/2026. Your transaction number is TB250TEST99. Your current balance is ETB 1250.00');
  const getHook = await reqJson(`/webhook/sms?token=${SECRET}&sender=127&message=${tbMsg}`);
  assert.equal(getHook.status, 200);
  assert.equal(getHook.body.type, 'Received');
  assert.equal(getHook.body.amount, 250);

  const cbeHook = await reqJson(`/webhook/sms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-webhook-token': SECRET },
    body: JSON.stringify({
      sender: 'CBE',
      message: 'Dear customer, Your account 1000123456 has been credited with ETB 400.00 from Yared. https://mb.cbe.com.et/v2-TESTCODE12 FT26327CBR44 Thank you for banking with CBE'
    })
  });
  assert.equal(cbeHook.status, 200);
  assert.equal(cbeHook.body.status, 'Saved');
  assert.equal(cbeHook.body.bank, 'CBE');
  assert.equal(cbeHook.body.type, 'Received');
  assert.equal(cbeHook.body.ref, 'FT26327CBR44');

  // 4. Verify endpoints: /api/recent, /api/check, /api/sms/agents, /api/agents?token=..., /api/agent/deposits, /api/verify
  const scopedReject = await reqJson(`/api/recent?token=${VERIFY_TOK}&limit=10`);
  assert.equal(scopedReject.status, 401);

  const rec = await reqJson(`/api/recent?token=${SECRET}&limit=10`);
  assert.equal(rec.status, 200);
  assert.equal(rec.body.status, 'OK');
  assert.ok(rec.body.cbe.length >= 1 && rec.body.telebirr.length >= 1);

  const chk = await reqJson(`/api/check?token=${SECRET}&ref=TB250TEST99`);
  assert.equal(chk.status, 200);
  assert.equal(chk.body.status, 'Found');
  assert.equal(chk.body.usage, 'Unused');
  assert.equal(chk.body.amount, 250);

  const agList = await reqJson(`/api/sms/agents?token=${SECRET}`);
  assert.equal(agList.status, 200);
  assert.ok(agList.body.agents.some(a => a.name === 'Bole Agent'));

  const agQuery = await reqJson(`/api/agents?token=${SECRET}`);
  assert.equal(agQuery.status, 200);
  assert.ok(Array.isArray(agQuery.body.agents));

  const agDep = await reqJson(`/api/agent/deposits?token=${SECRET}&agent=${ag.body.agent.id}`);
  assert.equal(agDep.status, 200);
  assert.equal(agDep.body.status, 'OK');
  assert.ok(agDep.body.total >= 250);

  // Scoped VERIFY_TOKEN works on /api/verify for CBE FT
  const verCbe = await reqJson(`/api/verify?token=${VERIFY_TOK}&ref=FT26327CBR44&amount=400`);
  assert.equal(verCbe.status, 200);
  assert.equal(verCbe.body.status, 'Verified');
  assert.equal(verCbe.body.bank, 'CBE');

  // 5. HuluBet direct deposit verification claim + duplicate replay lock + wrong amount check
  const wrongAmt = await reqJson('/api/cashier/verify-deposit', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ amount: 300, ref: 'TB250TEST99', method: 'Telebirr' })
  });
  assert.equal(wrongAmt.status, 400);

  const okDep = await reqJson('/api/cashier/verify-deposit', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ amount: 250, ref: 'TB250TEST99', method: 'Telebirr' })
  });
  assert.equal(okDep.status, 200);
  assert.equal(okDep.body.newBalance, startBal + 250);

  const replayDep = await reqJson('/api/cashier/verify-deposit', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ amount: 250, ref: 'TB250TEST99', method: 'Telebirr' })
  });
  assert.equal(replayDep.status, 409);

  // 6. Interactive step games: verify NO automatic cashout on SAFE & manual cashout works
  for (const gameSlug of ['chicken-road', 'roasted-chicken', 'mega-block']) {
    let settled = false;
    for (let attempt = 0; attempt < 8 && !settled; attempt++) {
      const s = await reqJson(`/api/games/${gameSlug}/start`, {
        method: 'POST', headers: hU,
        body: JSON.stringify({ betAmount: 10, difficulty: 'easy' })
      });
      assert.equal(s.status, 200);
      assert.ok(s.body.betId);

      // Cannot cash out at step 0
      const earlyCash = await reqJson(`/api/games/${gameSlug}/cashout`, {
        method: 'POST', headers: hU,
        body: JSON.stringify({ betId: s.body.betId })
      });
      assert.equal(earlyCash.status, 400);

      // Cannot start second round while IN_FLIGHT
      const dupStart = await reqJson(`/api/games/${gameSlug}/start`, {
        method: 'POST', headers: hU,
        body: JSON.stringify({ betAmount: 10, difficulty: 'easy' })
      });
      assert.equal(dupStart.status, 400);

      const st = await reqJson(`/api/games/${gameSlug}/step`, {
        method: 'POST', headers: hU,
        body: JSON.stringify({ betId: s.body.betId })
      });
      assert.equal(st.status, 200);

      if (st.body.state === 'SAFE') {
        // Confirm round is STILL active/IN_FLIGHT (NOT auto-cashed out)
        const act = await reqJson(`/api/games/${gameSlug}/active`, { headers: hU });
        assert.equal(act.status, 200);
        assert.ok(act.body.active, `${gameSlug} unexpectedly cleared active round on SAFE!`);
        assert.equal(act.body.active.step, 1);

        const co = await reqJson(`/api/games/${gameSlug}/cashout`, {
          method: 'POST', headers: hU,
          body: JSON.stringify({ betId: s.body.betId })
        });
        assert.equal(co.status, 200);
        assert.ok(co.body.payout > 10);
        settled = true;
      }
    }
    assert.equal(settled, true, `Expected at least one SAFE step + manual cashout for ${gameSlug}`);
  }
});

test('External verify server mode (VERIFI_URL + VERIFI_TOKEN) and admin gateway checks', async (t) => {
  const http = require('node:http');
  const EXT_TOK = 'ext_verify_secret_123';
  let extRequests = [];
  const extServer = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    extRequests.push({ path: u.pathname, token: u.searchParams.get('token'), ref: u.searchParams.get('ref'), amount: u.searchParams.get('amount') });
    if (u.searchParams.get('token') !== EXT_TOK) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ status: 'Unauthorized' }));
    }
    const ref = u.searchParams.get('ref');
    if (u.pathname === '/api/check-withdrawal') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        status: 'Found',
        bank: 'Telebirr',
        amount: Number(u.searchParams.get('amount') || 120),
        ref_no: ref || 'EXTCHECK120',
        customer_name: u.searchParams.get('name') || 'Demo User',
        recipient_account: '2519****8899',
        agent: 'External Agent 2',
        match_mode: 'exact_full'
      }));
    }
    if (u.pathname === '/api/verify-withdrawal') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        status: 'Verified',
        bank: 'Telebirr',
        amount: Number(u.searchParams.get('amount') || 120),
        ref_no: ref || 'EXTPAYOUT120',
        customer_name: u.searchParams.get('name') || 'Demo User',
        recipient_account: '2519****8899',
        agent: 'External Agent 2',
        withdrawal_id: u.searchParams.get('withdrawal_id') || '',
        match_mode: 'fuzzy_full'
      }));
    }
    if (ref === 'EXTVERIFIED1') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        status: 'Verified',
        bank: 'Telebirr',
        amount: 150,
        ref_no: ref,
        claimed_by: u.searchParams.get('username') || 'player',
        agent: 'External Agent 1'
      }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ status: 'Not_Found' }));
  });
  await new Promise(resolve => extServer.listen(0, '127.0.0.1', resolve));
  const extPort = extServer.address().port;

  const PORT = 3202;
  const BASE = `http://127.0.0.1:${PORT}`;
  const PIN = 'extpin9876';
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: {
      ...process.env,
      PORT: String(PORT),
      DATABASE_URL: '',
      BOT_TOKEN: '',
      ADMIN_PIN: PIN,
      AGENT_ADMIN_PIN: 'extagent9876',
      VERIFI_TOKEN: EXT_TOK,
      VERIFI_URL: `http://127.0.0.1:${extPort}/api/verify`
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  t.after(() => {
    try { child.kill('SIGTERM'); } catch (_) {}
    try { extServer.close(); } catch (_) {}
  });

  let ready = false;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${BASE}/api/ping`);
      if (r.ok) { ready = true; break; }
    } catch (_) {}
    await new Promise(r => setTimeout(r, 150));
  }
  assert.equal(ready, true, 'External-verify test server failed to boot');

  const hU = { 'Content-Type': 'application/json', 'x-telegram-init-data': 'demo_session' };
  const hA = { 'Content-Type': 'application/json', 'x-admin-token': PIN };
  await fetch(`${BASE}/api/user/init`, { headers: hU });

  // Admin routes (/admin, /betadmin, /betadmin.html) serve HTML
  for (const p of ['/admin', '/betadmin', '/betadmin.html']) {
    const r = await fetch(`${BASE}${p}`);
    assert.equal(r.status, 200);
    const html = await r.text();
    assert.match(html, /Hulu Bet Admin/);
  }

  // Dashboard reports safe system config without leaking VERIFI_TOKEN
  const dash = await (await fetch(`${BASE}/api/admin/master-dashboard`, { headers: hA })).json();
  assert.equal(dash.success, true);
  assert.equal(dash.system.verifyMode, 'External Verify Server');
  assert.equal(dash.system.verifiTokenSet, true);
  assert.equal(dash.system.customAdminPin, true);
  assert.equal(JSON.stringify(dash).includes(EXT_TOK), false);

  // Admin test-verify hits external endpoint
  const tv = await (await fetch(`${BASE}/api/admin/test-verify`, { method: 'POST', headers: hA, body: '{}' })).json();
  assert.equal(tv.success, true);
  assert.equal(tv.mode, 'external');
  assert.equal(tv.gatewayStatus, 'Not_Found');

  // Verify deposit delegates to external server with username and credits user
  const dep = await (await fetch(`${BASE}/api/cashier/verify-deposit`, {
    method: 'POST', headers: hU,
    body: JSON.stringify({ amount: 150, ref: 'EXTVERIFIED1', method: 'Telebirr' })
  })).json();
  assert.equal(dep.success, true);
  assert.equal(dep.credited, 150);
  assert.equal(dep.agent, 'External Agent 1');
  assert.ok(extRequests.some(r => r.path === '/api/verify' && r.ref === 'EXTVERIFIED1' && r.token === EXT_TOK));

  // Play 5 rounds (consumes 20 ETB welcome bonus first and clears 5-odd requirement)
  const initExt = await (await fetch(`${BASE}/api/user/init`, { headers: hU })).json();
  await fetch(`${BASE}/api/admin/adjust-balance`, {
    method: 'POST', headers: hA,
    body: JSON.stringify({ userId: initExt.userId, action: 'ADD', amount: 2000, reason: 'Test liquidity' })
  });
  for (let i = 0; i < 5; i++) {
    await fetch(`${BASE}/api/games/plinko/play`, {
      method: 'POST', headers: hU,
      body: JSON.stringify({ betAmount: 20, clientData: { risk: 'low', ballCount: 1 } })
    });
  }

  // Withdrawal requires firstName (min 2 chars)
  const badWd = await (await fetch(`${BASE}/api/cashier/withdraw`, {
    method: 'POST', headers: hU,
    body: JSON.stringify({ amount: 120, method: 'Telebirr', accountNumber: '0911778899' })
  })).json();
  assert.equal(badWd.success, false);

  // Verify external /api/check-withdrawal & /api/verify-withdrawal integration using persisted recipient_name
  const wdReq = await (await fetch(`${BASE}/api/cashier/withdraw`, {
    method: 'POST', headers: hU,
    body: JSON.stringify({ amount: 120, method: 'Telebirr', accountNumber: '0911778899', firstName: 'Demo User' })
  })).json();
  assert.equal(wdReq.success, true, JSON.stringify(wdReq));
  assert.equal(wdReq.recipientName, 'Demo User');

  // Check without passing customerName in request body — server resolves from stored recipient_name
  const chkWd = await (await fetch(`${BASE}/api/admin/check-withdrawal-sms`, {
    method: 'POST', headers: hA,
    body: JSON.stringify({ txnId: wdReq.txnId })
  })).json();
  assert.equal(chkWd.success, true);
  assert.equal(chkWd.customerName, 'Demo User');
  assert.equal(chkWd.preview.status, 'Found');
  assert.equal(chkWd.preview.ref, 'EXTCHECK120');
  assert.ok(extRequests.some(r => r.path === '/api/check-withdrawal' && r.token === EXT_TOK));

  const appWd = await (await fetch(`${BASE}/api/agent/approve-withdrawal`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'x-admin-token': 'extagent9876' },
    body: JSON.stringify({ txnId: wdReq.txnId })
  })).json();
  assert.equal(appWd.success, true);
  assert.equal(appWd.payoutVerified, true);
  assert.equal(appWd.payoutRef, 'EXTPAYOUT120');
  assert.ok(extRequests.some(r => r.path === '/api/verify-withdrawal' && r.token === EXT_TOK));

  // Verify multi-timeframe master dashboard payload (rangeSummary, usersList, bets)
  for (const rk of ['1h', '12h', '24h', '1d', '7d', '1m', '3m', '6m', '1y', 'all']) {
    const rDash = await (await fetch(`${BASE}/api/admin/master-dashboard?range=${rk}`, { headers: hA })).json();
    assert.equal(rDash.success, true);
    assert.equal(rDash.rangeSummary.key, rk);
    assert.ok(Array.isArray(rDash.usersList) && rDash.usersList.length >= 1);
    assert.ok(typeof rDash.usersList[0].rangeBets === 'number');
    assert.ok(Array.isArray(rDash.bets) && rDash.bets.length >= 1);
    assert.ok('uid' in rDash.bets[0] && 'win' in rDash.bets[0] && 'net' in rDash.bets[0]);
  }
});

test('User sample Telebirr & CBE SMS parsing + read-only /api/admin/sms-parse-test + 4-digit ADMIN_PIN + receipt URL deposit claim', async (t) => {
  const sampleTelebirr = `Dear Aymen 
You have transferred ETB 15.00 to Abdrohman Mohamed (2519****0056) on 24/11/2026 09:58:20. Your transaction number is DKO3L700HN. The service fee is  ETB 0.87 and  15% VAT on the service fee is ETB 0.13. Your current E-Money Account  balance is ETB 1,885.93. To download your payment information please click this link: https://transactioninfo.ethiotelecom.et/receipt/DKO3L700HN.

Thank you for using telebirr
Ethio telecom`;

  const sampleCbe = `Dear Aymen Kemal Ali You have successfully transferred ETB 151.00 from account 1********9427 to account 1********0538 (Semira Abubeker Ahmed). Service charge of ETB 0.00 and VAT(15%) of ETB 0.00 and Disaster Recovery(5%) of 0.00 with total of ETB 151.00. Your current balance is ETB 1,178.15. Thanks for Banking with CBE. https://mbreciept.cbe.com.et/v2-hfHCxOb19O4lWfvn6YtX  for feedback: https://forms.gle/kGNGQpG3mQCCk3iD6`;

  // Unit parser verification on both sample texts
  const tbClass = parsers.classify(sampleTelebirr, '');
  assert.equal(tbClass.bank, 'Telebirr');
  assert.equal(tbClass.isIncoming, false);
  assert.equal(tbClass.isOutgoing, true);
  assert.equal(parsers.extractAmount(sampleTelebirr), 15.00);
  assert.equal(parsers.extractBalance(sampleTelebirr), 1885.93);
  assert.equal(parsers.extractTelebirrRef(sampleTelebirr), 'DKO3L700HN');
  assert.equal(parsers.extractParty(sampleTelebirr, false, 'Telebirr'), 'Abdrohman Mohamed');
  assert.equal(parsers.detectCategory(sampleTelebirr, false), 'Transfer');

  const cbeClass = parsers.classify(sampleCbe, '');
  assert.equal(cbeClass.bank, 'CBE');
  assert.equal(cbeClass.isIncoming, false);
  assert.equal(cbeClass.isOutgoing, true);
  assert.equal(parsers.extractAmount(sampleCbe), 151.00);
  assert.equal(parsers.extractBalance(sampleCbe), 1178.15);
  assert.equal(parsers.extractV2Code(sampleCbe), 'v2-hfHCxOb19O4lWfvn6YtX');
  assert.equal(parsers.extractParty(sampleCbe, false, 'CBE'), 'Semira Abubeker Ahmed');
  assert.equal(parsers.detectCategory(sampleCbe, false), 'Transfer');

  // Boot test server with custom 4-digit ADMIN_PIN
  const PORT = 3203;
  const BASE = `http://127.0.0.1:${PORT}`;
  const PIN4 = '4321';
  const SECRET = 'sample_secret_tok_4321';

  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: {
      ...process.env,
      PORT: String(PORT),
      DATABASE_URL: '',
      BOT_TOKEN: '',
      ADMIN_PIN: PIN4,
      SECRET_TOKEN: SECRET,
      USE_EXTERNAL_VERIFI: '0'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  t.after(() => {
    try { child.kill('SIGTERM'); } catch (_) {}
  });

  let ready = false;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${BASE}/api/ping`);
      if (r.ok) { ready = true; break; }
    } catch (_) {}
    await new Promise(r => setTimeout(r, 150));
  }
  assert.equal(ready, true, 'Sample test server failed to boot on port 3203');

  const hU = { 'Content-Type': 'application/json', 'x-telegram-init-data': 'demo_session' };
  const hA = { 'Content-Type': 'application/json', 'x-admin-token': PIN4 };

  // 4-digit ADMIN_PIN grants dashboard access and rejects empty PIN cleanly
  const emptyPinRes = await fetch(`${BASE}/api/admin/master-dashboard`, { headers: { 'x-admin-token': '' } });
  assert.equal(emptyPinRes.status, 403);

  const dash = await (await fetch(`${BASE}/api/admin/master-dashboard`, { headers: hA })).json();
  assert.equal(dash.success, true);
  assert.equal(dash.system.customAdminPin, true);

  // Dry-run /api/admin/sms-parse-test on both sample SMS strings (must NOT save to DB)
  const dryTb = await (await fetch(`${BASE}/api/admin/sms-parse-test`, {
    method: 'POST',
    headers: hA,
    body: JSON.stringify({ message: sampleTelebirr, sender: '127' })
  })).json();
  assert.equal(dryTb.success, true);
  assert.equal(dryTb.dryRun, true);
  assert.equal(dryTb.bank, 'Telebirr');
  assert.equal(dryTb.txType, 'Transferred');
  assert.equal(dryTb.amount, 15);
  assert.equal(dryTb.balance, 1885.93);
  assert.equal(dryTb.ref, 'DKO3L700HN');
  assert.equal(dryTb.party, 'Abdrohman Mohamed');

  const dryCbe = await (await fetch(`${BASE}/api/admin/sms-parse-test`, {
    method: 'POST',
    headers: hA,
    body: JSON.stringify({ message: sampleCbe, sender: 'CBE' })
  })).json();
  assert.equal(dryCbe.success, true);
  assert.equal(dryCbe.dryRun, true);
  assert.equal(dryCbe.bank, 'CBE');
  assert.equal(dryCbe.txType, 'Transferred');
  assert.equal(dryCbe.amount, 151);
  assert.equal(dryCbe.balance, 1178.15);
  assert.equal(dryCbe.v2Code, 'v2-hfHCxOb19O4lWfvn6YtX');
  assert.equal(dryCbe.party, 'Semira Abubeker Ahmed');

  // Confirm DB remains completely empty after dry-run parser tests
  const recAfterDry = await (await fetch(`${BASE}/api/recent?token=${SECRET}&limit=10`)).json();
  assert.equal(recAfterDry.status, 'OK');
  assert.equal(recAfterDry.cbe.length, 0);
  assert.equal(recAfterDry.telebirr.length, 0);

  // Receipt URL passed into /api/cashier/verify-deposit resolves normalized ref
  await fetch(`${BASE}/api/user/init`, { headers: hU });
  const incomingTb = 'You have received ETB 105.00 from Dawit on 24/11/2026. Your transaction number is RECURL8500. Your current balance is ETB 500.00';
  await fetch(`${BASE}/webhook/sms?token=${SECRET}&sender=127&message=${encodeURIComponent(incomingTb)}`);

  const urlClaim = await (await fetch(`${BASE}/api/cashier/verify-deposit`, {
    method: 'POST',
    headers: hU,
    body: JSON.stringify({
      amount: 105,
      ref: 'https://transactioninfo.ethiotelecom.et/receipt/RECURL8500',
      method: 'Telebirr'
    })
  })).json();
  assert.equal(urlClaim.success, true);
  assert.equal(urlClaim.credited, 105);

  // Admin reset-launch-db requires exact confirmation phrase 'RESET 200K'
  const badReset = await (await fetch(`${BASE}/api/admin/reset-launch-db`, {
    method: 'POST',
    headers: hA,
    body: JSON.stringify({ confirm: 'WRONG' })
  })).json();
  assert.equal(badReset.success, false);

  const okReset = await (await fetch(`${BASE}/api/admin/reset-launch-db`, {
    method: 'POST',
    headers: hA,
    body: JSON.stringify({ confirm: 'RESET 200K' })
  })).json();
  assert.equal(okReset.success, true);
  assert.equal(okReset.vaultBalance, 200000);

  const dashAfterReset = await (await fetch(`${BASE}/api/admin/master-dashboard`, { headers: hA })).json();
  assert.equal(dashAfterReset.success, true);
  assert.equal(dashAfterReset.vault.vaultBalance, 200000);
  assert.equal(dashAfterReset.totalUsers, 0);
  assert.equal(typeof dashAfterReset.system.sportsApiConfigured, 'boolean');
});

test('Payment accounts switcher, multi-agent SMS webhook, withdrawal SMS matching, owner sent-SMS deduction & RBAC', async (t) => {
  // 1. Unit tests for extractRecipientAccount & accountLastDigitsMatch
  const tbOut = 'Dear Aymen You have transferred ETB 500.00 to Agent One (2519****1122) on 27/11/2026. Your transaction number is TBFLOAT500. Your current balance is ETB 9,500.00.';
  assert.equal(parsers.extractRecipientAccount(tbOut, 'Telebirr'), '2519****1122');
  assert.equal(parsers.accountLastDigitsMatch('0911001122', '2519****1122'), true);
  assert.equal(parsers.accountLastDigitsMatch('0911009999', '2519****1122'), false);

  const cbeOut = 'Dear Aymen You have successfully transferred ETB 1,200.00 from account 1********9427 to account 1********0538 (Semira Abubeker Ahmed). Your current balance is ETB 8,000.00. https://mb.cbe.com.et/v2-CBEFLOAT1200 FT26331WTH99';
  assert.equal(parsers.extractRecipientAccount(cbeOut, 'CBE'), '1********0538');
  assert.equal(parsers.accountLastDigitsMatch('1000562330538', '1********0538'), true);
  assert.equal(parsers.accountLastDigitsMatch('1000562339999', '1********0538'), false);

  // 2. Boot test server with both ADMIN_PIN and AGENT_ADMIN_PIN
  const PORT = 3204;
  const BASE = `http://127.0.0.1:${PORT}`;
  const ADMIN_PIN = 'masterpin99';
  const AGENT_PIN = 'agentpin55';
  const SECRET = 'owner_secret_tok_99';

  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: {
      ...process.env,
      PORT: String(PORT),
      DATABASE_URL: '',
      BOT_TOKEN: '',
      ADMIN_PIN,
      AGENT_ADMIN_PIN: AGENT_PIN,
      SECRET_TOKEN: SECRET,
      USE_EXTERNAL_VERIFI: '0'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  t.after(() => {
    try { child.kill('SIGTERM'); } catch (_) {}
  });

  let ready = false;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${BASE}/api/ping`);
      if (r.ok) { ready = true; break; }
    } catch (_) {}
    await new Promise(r => setTimeout(r, 150));
  }
  assert.equal(ready, true, 'Multi-agent test server failed to boot on port 3204');

  const hU = { 'Content-Type': 'application/json', 'x-telegram-init-data': 'demo_session' };
  const hA = { 'Content-Type': 'application/json', 'x-admin-token': ADMIN_PIN };
  const hAgent = { 'Content-Type': 'application/json', 'x-admin-token': AGENT_PIN };
  const reqJson = async (p, opts = {}) => {
    const r = await fetch(`${BASE}${p}`, opts);
    return { status: r.status, body: await r.json() };
  };

  // Init player
  const init = await reqJson('/api/user/init', { headers: hU });
  assert.equal(init.status, 200);

  // 3. Create Agent 1 SMS token + dynamic payment account tied to Agent 1
  const agRes = await reqJson('/api/admin/sms-agents', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ name: 'Agent 1', matchText: '0922334455', token: 'agent1_hook_tok' })
  });
  assert.equal(agRes.status, 200);
  const agent1Id = agRes.body.agent.id;

  const newAcc = await reqJson('/api/admin/payment-accounts', {
    method: 'POST', headers: hA,
    body: JSON.stringify({
      method: 'Telebirr',
      accountName: 'Agent 1 Cashier',
      accountNumber: '0922334455',
      ownerLabel: 'Agent 1',
      smsAgentId: agent1Id,
      isPrimary: true,
      isActive: true
    })
  });
  assert.equal(newAcc.status, 200);
  assert.equal(newAcc.body.account.is_primary, true);

  // Public config & cashier accounts reflect new primary Telebirr account
  const pubCfg = await reqJson('/api/public/config');
  assert.equal(pubCfg.status, 200);
  assert.equal(pubCfg.body.primaryAccounts.Telebirr.accountNumber, '0922334455');
  assert.equal(pubCfg.body.primaryAccounts.Telebirr.ownerLabel, 'Agent 1');

  const cashAccs = await reqJson('/api/cashier/payment-accounts');
  assert.equal(cashAccs.status, 200);
  assert.ok(cashAccs.body.accounts.some(a => a.accountNumber === '0922334455' && a.isPrimary));

  // 4. Send incoming deposit SMS via Agent 1's dedicated webhook URL
  const agentDepSms = 'Dear Agent, You have received ETB 350.00 from Dawit Bekele (0911445566) on 27/11/2026. Your transaction number is AG1DEP350. Your current balance is ETB 3,350.00.';
  const hookDep = await reqJson(`/webhook/sms?token=agent1_hook_tok&sender=127&message=${encodeURIComponent(agentDepSms)}`);
  assert.equal(hookDep.status, 200);
  assert.equal(hookDep.body.status, 'Saved');
  assert.equal(hookDep.body.type, 'Received');
  assert.equal(hookDep.body.agent, 'Agent 1');
  assert.equal(hookDep.body.ref, 'AG1DEP350');

  // Player claims deposit selecting Agent 1's account
  const claimRes = await reqJson('/api/cashier/verify-deposit', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ amount: 350, ref: 'AG1DEP350', method: 'Telebirr', accountId: newAcc.body.account.id })
  });
  assert.equal(claimRes.status, 200);
  assert.equal(claimRes.body.success, true);
  assert.equal(claimRes.body.agent, 'Agent 1');

  // Verify AK Finance /api/recent shows claimed player info
  const rec = await reqJson(`/api/recent?token=${SECRET}&limit=10`);
  assert.equal(rec.status, 200);
  const tbItem = rec.body.telebirr.find(x => x.ref_no === 'AG1DEP350');
  assert.ok(tbItem);
  assert.equal(tbItem.status, 'Used');
  assert.ok(tbItem.claimed_txn_id);

  // Clear bonus wagering requirement realistically via adjust-balance + PlinkoX wager
  const uid = init.body.userId;
  await reqJson('/api/admin/adjust-balance', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ userId: uid, action: 'ADD', amount: 10000, reason: 'Test float for wager clearance' })
  });
  for (let i = 0; i < 5; i++) {
    const clearWag = await reqJson('/api/games/plinko/play', {
      method: 'POST', headers: hU,
      body: JSON.stringify({ betAmount: 1000, clientData: { risk: 'low', ballCount: 1 } })
    });
    assert.equal(clearWag.status, 200);
  }

  // 5. Player requests withdrawal with First Name & Agent 1 pays it (outgoing SMS matched automatically)
  const wthReq = await reqJson('/api/cashier/withdraw', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ amount: 150, method: 'Telebirr', accountNumber: '0911001122', firstName: 'Dawit' })
  });
  assert.equal(wthReq.status, 200);
  assert.equal(wthReq.body.recipientName, 'Dawit');
  const wthTxnId = wthReq.body.txnId;

  // RBAC Check while withdrawal is pending
  const agentList = await reqJson('/api/agent/withdrawals', { headers: hAgent });
  assert.equal(agentList.status, 200);
  assert.ok(agentList.body.pendingWithdrawals.some(w => w.txn_id === wthTxnId));

  const agentBlocked1 = await reqJson('/api/admin/payment-accounts', { headers: hAgent });
  assert.equal(agentBlocked1.status, 403);
  const agentBlocked2 = await reqJson('/api/admin/finance-report', { headers: hAgent });
  assert.equal(agentBlocked2.status, 403);
  const agentBlocked3 = await reqJson('/api/admin/owner-send-sms', { method: 'POST', headers: hAgent, body: '{}' });
  assert.equal(agentBlocked3.status, 403);

  // Agent 1 sends outgoing Transferred SMS via Agent 1 webhook token -> triggers instant Auto-Pay
  const outSms = 'Dear Agent, You have transferred ETB 150.00 to Player Dawit (2519****1122) on 27/11/2026. Your transaction number is AG1PAY150. Your current balance is ETB 3,200.00.';
  const hookOut = await reqJson(`/webhook/sms?token=agent1_hook_tok&sender=127&message=${encodeURIComponent(outSms)}`);
  assert.equal(hookOut.status, 200);
  assert.equal(hookOut.body.status, 'Saved');
  assert.equal(hookOut.body.type, 'Transferred');
  assert.equal(hookOut.body.recipient_account, '2519****1122');

  let autoApproved = null;
  for (let i = 0; i < 15; i++) {
    await new Promise(r => setTimeout(r, 80));
    const dCheck = await reqJson('/api/admin/master-dashboard', { headers: hA });
    const tx = (dCheck.body.recentTransactions || []).find(r => r.txn_id === wthTxnId);
    if (tx && tx.status === 'APPROVED') { autoApproved = tx; break; }
  }
  if (!autoApproved) {
    const agentApprove = await reqJson('/api/agent/approve-withdrawal', {
      method: 'POST', headers: hAgent,
      body: JSON.stringify({ txnId: wthTxnId, payoutRef: 'AG1PAY150' })
    });
    assert.equal(agentApprove.status, 200);
    assert.equal(agentApprove.body.payoutVerified, true);
    assert.equal(agentApprove.body.payoutRef, 'AG1PAY150');
  } else {
    assert.equal(autoApproved.payout_verified, true);
    assert.equal(autoApproved.payout_ref, 'AG1PAY150');
  }

  // 6. Owner Wallet Balance + Owner Sent-SMS Deduction + Duplicate Ref Lock
  const setBal = await reqJson('/api/admin/owner-balance', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ action: 'SET', amount: 10000, notes: 'Opening balance' })
  });
  assert.equal(setBal.status, 200);
  assert.equal(setBal.body.ownerWalletBalance, 10000);

  const sendFloat = await reqJson('/api/admin/owner-send-sms', {
    method: 'POST', headers: hA,
    body: JSON.stringify({
      rawSms: tbOut,
      entryType: 'OWNER_TO_AGENT',
      agentName: 'Agent 1'
    })
  });
  assert.equal(sendFloat.status, 200);
  assert.equal(sendFloat.body.amt, 500);
  assert.equal(sendFloat.body.ref, 'TBFLOAT500');
  assert.equal(sendFloat.body.ownerWalletBalance, 9500);

  // Duplicate ref blocked with 409
  const dupFloat = await reqJson('/api/admin/owner-send-sms', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ rawSms: tbOut, entryType: 'OWNER_TO_AGENT', agentName: 'Agent 1' })
  });
  assert.equal(dupFloat.status, 409);

  // 7. Finance report reflects Deposit (+350), Float (+500), Withdrawal (-150) => Agent 1 Net Cash Held = 700 ETB
  const fin = await reqJson('/api/admin/finance-report', { headers: hA });
  assert.equal(fin.status, 200);
  assert.equal(fin.body.ownerWalletBalance, 9500);
  const ag1Sum = fin.body.agentSummary.find(a => a.agent === 'Agent 1');
  assert.ok(ag1Sum);
  assert.equal(ag1Sum.depositsAmount, 350);
  assert.equal(ag1Sum.floatFromOwner, 500);
  assert.equal(ag1Sum.withdrawalsAmount, 150);
  assert.equal(ag1Sum.withdrawalsVerifiedCount, 1);
  assert.equal(ag1Sum.netCashHeld, 700);
  assert.ok(fin.body.ledgerSummary);
  assert.equal(fin.body.ledgerSummary.floatSentTotal, 500);

  // 7b. Owner Expense audit enrichment & summary check
  const setPw = await reqJson('/api/admin/owner-expense-pin', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ newPassword: 'ownerpw123' })
  });
  assert.equal(setPw.status, 200);
  const addExp = await reqJson('/api/admin/owner-expense', {
    method: 'POST', headers: hA,
    body: JSON.stringify({
      category: 'TEST_TOPUP',
      agentName: 'Owner',
      method: 'Telebirr',
      amount: 1000,
      reason: 'Salary Audit Test',
      bankRef: 'NONFT999',
      depTxnId: 'DEP-0F857F1F5A',
      ownerPassword: 'ownerpw123'
    })
  });
  assert.equal(addExp.status, 200);
  const finExp = await reqJson('/api/admin/finance-report', { headers: hA });
  assert.equal(finExp.status, 200);
  assert.equal(finExp.body.ledgerSummary.expenseTotal, 1000);
  assert.equal(finExp.body.ledgerSummary.byCategory.TEST_TOPUP, 1000);
  const expRow = finExp.body.ledger.find(x => x.bank_ref === 'NONFT999');
  assert.ok(expRow);
  assert.equal(expRow.category, 'TEST_TOPUP');
  assert.equal(expRow.categoryLabel, 'Test Top-up');
  assert.equal(expRow.reasonText, 'Salary Audit Test');
  assert.equal(expRow.depTxnId, 'DEP-0F857F1F5A');

  // 8. Toggle & delete account cleanup works cleanly
  const tog = await reqJson('/api/admin/payment-accounts/toggle', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ id: newAcc.body.account.id })
  });
  assert.equal(tog.status, 200);
  assert.equal(tog.body.account.is_active, false);

  const del = await reqJson('/api/admin/payment-accounts/delete', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ id: newAcc.body.account.id })
  });
  assert.equal(del.status, 200);
});

test('Fuzzy name matching (1-2 char typos), Audit_Only exclusion, /api/check-withdrawal vs /api/verify-withdrawal lock, and 10 Birr referral bonus', async (t) => {
  // 1. Unit tests for fuzzyNameMatch
  assert.equal(parsers.fuzzyNameMatch('Abdrohman Mohamed', 'Abdrohman Mohamed').matched, true);
  assert.equal(parsers.fuzzyNameMatch('Abdrohman', 'Abdrohman Mohamed').matched, true);
  assert.equal(parsers.fuzzyNameMatch('Abdrohman Muhamed', 'Abdrohman Mohamed').matched, true);
  assert.equal(parsers.fuzzyNameMatch('Abdrhman', 'Abdrohman Mohamed').matched, true);
  assert.equal(parsers.fuzzyNameMatch('Dawit Bekele', 'Abdrohman Mohamed').matched, false);
  assert.equal(parsers.fuzzyNameMatch('Samira', 'Semira Abubeker Ahmed').matched, true);

  // 2. Boot test server
  const PORT = 3205;
  const BASE = `http://127.0.0.1:${PORT}`;
  const ADMIN_PIN = 'fuzzypin99';
  const SECRET = 'fuzzy_secret_tok_99';
  const VERIFY_TOK = 'fuzzy_verify_tok_99';

  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: {
      ...process.env,
      PORT: String(PORT),
      DATABASE_URL: '',
      BOT_TOKEN: '',
      ADMIN_PIN,
      SECRET_TOKEN: SECRET,
      VERIFY_TOKEN: VERIFY_TOK,
      USE_EXTERNAL_VERIFI: '0'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  t.after(() => {
    try { child.kill('SIGTERM'); } catch (_) {}
  });

  let ready = false;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${BASE}/api/ping`);
      if (r.ok) { ready = true; break; }
    } catch (_) {}
    await new Promise(r => setTimeout(r, 150));
  }
  assert.equal(ready, true, 'Fuzzy/audit test server failed to boot on port 3205');

  const hU = { 'Content-Type': 'application/json', 'x-telegram-init-data': 'demo_session' };
  const hA = { 'Content-Type': 'application/json', 'x-admin-token': ADMIN_PIN };
  const reqJson = async (p, opts = {}) => {
    const r = await fetch(`${BASE}${p}`, opts);
    return { status: r.status, body: await r.json() };
  };

  // Check referral bonus = 10 Birr in public config and bonus status
  const pubCfg = await reqJson('/api/public/config');
  assert.equal(pubCfg.status, 200);
  assert.equal(pubCfg.body.referralBonus, 10);

  await reqJson('/api/user/init', { headers: hU });
  const bonStatus = await reqJson('/api/bonus/status', { headers: hU });
  assert.equal(bonStatus.status, 200);
  assert.equal(bonStatus.body.referralBonus, 10);

  // Audit_Only classification on Airtime/Payment/ATM SMS
  const airtimeSms = 'You have paid ETB 50.00 for airtime recharge on 27/11/2026. Your transaction number is AIRTIME5000. Your current balance is ETB 1,000.00.';
  const hookAir = await reqJson(`/webhook/sms?token=${SECRET}&sender=127&message=${encodeURIComponent(airtimeSms)}`);
  assert.equal(hookAir.status, 200);
  assert.equal(hookAir.body.status, 'Saved');
  assert.equal(hookAir.body.category, 'Airtime');

  const recAudit = await reqJson(`/api/recent?token=${SECRET}&limit=10`);
  assert.equal(recAudit.body.telebirr.find(x => x.ref_no === 'AIRTIME5000')?.status, 'Audit_Only');

  const verAir = await reqJson(`/api/verify?token=${VERIFY_TOK}&ref=AIRTIME5000&amount=50&username=player1`);
  assert.equal(verAir.status, 200);
  assert.equal(verAir.body.status, 'Invalid_Transaction_Type');

  const chkAirWd = await reqJson(`/api/check-withdrawal?token=${VERIFY_TOK}&ref=AIRTIME5000&amount=50`);
  assert.equal(chkAirWd.status, 200);
  assert.notEqual(chkAirWd.body.status, 'Found');

  // Incoming deposit saves claimed_by via ?username=
  const depSms = 'Dear Agent, You have received ETB 200.00 from Dawit (0911223344) on 27/11/2026. Your transaction number is DEPCLAIM200. Your current balance is ETB 1,200.00.';
  await reqJson(`/webhook/sms?token=${SECRET}&sender=127&message=${encodeURIComponent(depSms)}`);
  const verDep = await reqJson(`/api/verify?token=${VERIFY_TOK}&ref=DEPCLAIM200&amount=200&username=abebe_player`);
  assert.equal(verDep.status, 200);
  assert.equal(verDep.body.status, 'Verified');
  assert.equal(verDep.body.claimed_by, 'abebe_player');
  assert.equal(verDep.body.agent, 'Owner');

  // Outgoing Transfer SMS saved as Sent_Locked -> read-only /api/check-withdrawal leaves Sent_Locked -> /api/verify-withdrawal locks atomically
  const wdSms = 'Dear Aymen You have transferred ETB 275.00 to Abdrohman Mohamed (2519****9988) on 27/11/2026. Your transaction number is WDNAME275X. Your current balance is ETB 925.00.';
  const hookWd = await reqJson(`/webhook/sms?token=${SECRET}&sender=127&message=${encodeURIComponent(wdSms)}`);
  assert.equal(hookWd.status, 200);
  assert.equal(hookWd.body.status, 'Saved');
  const recWd = await reqJson(`/api/recent?token=${SECRET}&limit=10`);
  assert.equal(recWd.body.telebirr.find(x => x.ref_no === 'WDNAME275X')?.status, 'Sent_Locked');

  // Read-only check with 1-2 char typo ('Abdrohman Muhamed')
  const preview = await reqJson(`/api/check-withdrawal?token=${VERIFY_TOK}&name=${encodeURIComponent('Abdrohman Muhamed')}&amount=275`);
  assert.equal(preview.status, 200);
  assert.equal(preview.body.status, 'Found');
  assert.equal(preview.body.ref_no, 'WDNAME275X');

  // Lock withdrawal atomically via /api/verify-withdrawal
  const lock1 = await reqJson(`/api/verify-withdrawal?token=${VERIFY_TOK}&name=${encodeURIComponent('Abdrohman')}&amount=275&withdrawal_id=WTH-LOCK-1`);
  assert.equal(lock1.status, 200);
  assert.equal(lock1.body.status, 'Verified');
  assert.equal(lock1.body.ref_no, 'WDNAME275X');
  assert.equal(lock1.body.withdrawal_id, 'WTH-LOCK-1');

  // Second claim on same ref or same name+amount must NOT verify again
  const lock2Ref = await reqJson(`/api/verify-withdrawal?token=${VERIFY_TOK}&ref=WDNAME275X&amount=275&withdrawal_id=WTH-LOCK-2`);
  assert.equal(lock2Ref.status, 200);
  assert.equal(lock2Ref.body.status, 'AlreadyUsed');

  const lock2Name = await reqJson(`/api/verify-withdrawal?token=${VERIFY_TOK}&name=${encodeURIComponent('Abdrohman')}&amount=275&withdrawal_id=WTH-LOCK-2`);
  assert.equal(lock2Name.status, 200);
  assert.notEqual(lock2Name.body.status, 'Verified');
});

test('Auto-paid withdrawal poller calls /api/verify-withdrawal with txn_id, amount, bank, name, account, since and auto-approves Payout_Verified', async (t) => {
  const http = require('node:http');
  const EXT_TOK = 'auto_poll_secret_tok';
  const capturedVerifyCalls = [];

  const extServer = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.searchParams.get('token') !== EXT_TOK) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ status: 'Unauthorized' }));
    }
    if (u.pathname === '/api/verify-withdrawal') {
      const callInfo = {
        txn_id: u.searchParams.get('txn_id'),
        withdrawal_id: u.searchParams.get('withdrawal_id'),
        amount: u.searchParams.get('amount'),
        bank: u.searchParams.get('bank'),
        name: u.searchParams.get('name'),
        account: u.searchParams.get('account'),
        since: u.searchParams.get('since')
      };
      capturedVerifyCalls.push(callInfo);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        status: 'Payout_Verified',
        bank: 'Telebirr',
        amount: Number(callInfo.amount || 120),
        ref_no: 'AUTOPAY9988',
        agent: 'Auto Agent 1',
        withdrawal_id: callInfo.withdrawal_id
      }));
    }
    if (u.pathname === '/api/verify' && u.searchParams.get('ref') === 'AUTODEP150') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ status: 'Verified', bank: 'Telebirr', amount: 150, ref_no: 'AUTODEP150', agent: 'Auto Agent 1' }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ status: 'Not_Found' }));
  });

  await new Promise(resolve => extServer.listen(0, '127.0.0.1', resolve));
  const extPort = extServer.address().port;

  const PORT = 3208;
  const BASE = `http://127.0.0.1:${PORT}`;
  const ADMIN_PIN = 'autopollpin99';
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: {
      ...process.env,
      PORT: String(PORT),
      DATABASE_URL: '',
      BOT_TOKEN: '',
      ADMIN_PIN,
      VERIFI_TOKEN: EXT_TOK,
      VERIFI_URL: `http://127.0.0.1:${extPort}/api/verify`,
      AUTO_WITHDRAWAL_POLL_MS: '250'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  t.after(() => {
    try { child.kill('SIGTERM'); } catch (_) {}
    try { extServer.close(); } catch (_) {}
  });

  let ready = false;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${BASE}/api/ping`);
      if (r.ok) { ready = true; break; }
    } catch (_) {}
    await new Promise(r => setTimeout(r, 150));
  }
  assert.equal(ready, true, 'Auto-poll test server failed to boot');

  const hU = { 'Content-Type': 'application/json', 'x-telegram-init-data': 'demo_session' };
  const hA = { 'Content-Type': 'application/json', 'x-admin-token': ADMIN_PIN };

  const init = await (await fetch(`${BASE}/api/user/init`, { headers: hU })).json();
  const dep = await (await fetch(`${BASE}/api/cashier/verify-deposit`, {
    method: 'POST',
    headers: hU,
    body: JSON.stringify({ amount: 150, ref: 'AUTODEP150', method: 'Telebirr' })
  })).json();
  assert.equal(dep.success, true, JSON.stringify(dep));
  await fetch(`${BASE}/api/admin/adjust-balance`, {
    method: 'POST',
    headers: hA,
    body: JSON.stringify({ userId: init.userId, action: 'ADD', amount: 2500, reason: 'Float for auto-poll test' })
  });
  for (let i = 0; i < 5; i++) {
    await fetch(`${BASE}/api/games/plinko/play`, {
      method: 'POST',
      headers: hU,
      body: JSON.stringify({ betAmount: 20, clientData: { risk: 'low', ballCount: 1 } })
    });
  }

  const wdRes = await (await fetch(`${BASE}/api/cashier/withdraw`, {
    method: 'POST',
    headers: hU,
    body: JSON.stringify({ amount: 120, method: 'Telebirr', accountNumber: '0911554433', firstName: 'Abebe' })
  })).json();
  assert.equal(wdRes.success, true, JSON.stringify(wdRes));
  const wdTxnId = wdRes.txnId;

  // Wait for automatic background poller to mark withdrawal APPROVED without any admin Check SMS click
  let approvedRow = null;
  for (let i = 0; i < 25; i++) {
    await new Promise(r => setTimeout(r, 200));
    const dash = await (await fetch(`${BASE}/api/admin/master-dashboard`, { headers: hA })).json();
    const list = dash.recentTransactions || dash.completedHistory || [];
    const tx = list.find(tRow => tRow.txn_id === wdTxnId);
    if (tx && tx.status === 'APPROVED') {
      approvedRow = tx;
      assert.equal((dash.pendingWithdrawals || []).some(p => p.txn_id === wdTxnId), false);
      break;
    }
  }

  assert.ok(approvedRow, 'Expected background poller to automatically approve pending withdrawal');
  assert.equal(approvedRow.payout_verified, true);
  assert.equal(approvedRow.payout_ref, 'AUTOPAY9988');
  assert.equal(approvedRow.processed_by, 'AutoVerify');

  const verifyCall = capturedVerifyCalls.find(c => c.txn_id === wdTxnId || c.withdrawal_id === wdTxnId);
  assert.ok(verifyCall, 'Expected /api/verify-withdrawal call with txn_id & withdrawal_id');
  assert.equal(verifyCall.amount, '120');
  assert.equal(verifyCall.bank, 'Telebirr');
  assert.equal(verifyCall.name, 'Abebe');
  assert.equal(verifyCall.account, '0911554433');
  assert.ok(verifyCall.since && verifyCall.since.length >= 10, 'Expected since=<createdAt> parameter');
});

test('Deposit extractPaymentRef supports Amharic SMS & verify-deposit never throws false AlreadyUsed after cancel/reject/large-pending', async (t) => {
  const { extractPaymentRef } = require('./payment-ref');

  const amSms = 'ውድ ደንበኛ ከ DAWIT (0911223344) 300.00 ብር ተቀብለዋል። የግብይት ቁጥርዎ: TBAM98765432 ነው። ቀሪ ሂሳብ 1500 ብር';
  assert.deepEqual(extractPaymentRef(amSms), { type: 'tb', ref: 'TBAM98765432' });
  assert.deepEqual(extractPaymentRef('https://transactioninfo.ethiotelecom.et/receipt/DHE45678901234'), { type: 'tb', ref: 'DHE45678901234' });
  assert.deepEqual(extractPaymentRef('TB1234567890.'), { type: 'tb', ref: 'TB1234567890' });
  assert.deepEqual(extractPaymentRef('v2-AbCdEf123456'), { type: 'v2', ref: 'v2-AbCdEf123456' });

  const PORT = 3209;
  const BASE = `http://127.0.0.1:${PORT}`;
  const ADMIN_PIN = 'depretrypin99';
  const SECRET = 'depretry_webhook_sec';

  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: {
      ...process.env,
      PORT: String(PORT),
      DATABASE_URL: '',
      BOT_TOKEN: '',
      ADMIN_PIN,
      SECRET_TOKEN: SECRET,
      USE_EXTERNAL_VERIFI: '0'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  t.after(() => { try { child.kill('SIGTERM'); } catch (_) {} });

  let ready = false;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${BASE}/api/ping`);
      if (r.ok) { ready = true; break; }
    } catch (_) {}
    await new Promise(r => setTimeout(r, 150));
  }
  assert.equal(ready, true, 'Deposit regression server failed to boot');

  const hU = { 'Content-Type': 'application/json', 'x-telegram-init-data': 'demo_session' };
  const hA = { 'Content-Type': 'application/json', 'x-admin-token': ADMIN_PIN };
  const reqJson = async (p, opts = {}) => {
    const r = await fetch(`${BASE}${p}`, opts);
    return { status: r.status, body: await r.json() };
  };

  await reqJson('/api/user/init', { headers: hU });

  // Seed incoming Telebirr SMS for 300 ETB (cancel recovery), 350 ETB (reject recovery), 2500 ETB (large amount)
  for (const [ref, amt] of [['TBCANCEL3001', 300], ['TBREJECT3501', 350], ['TBLARGE25001', 2500]]) {
    const msg = encodeURIComponent(`You have received ETB ${amt}.00 from Abebe on 23/11/2026. Your transaction number is ${ref}. Current balance is ETB 5000.00`);
    const wh = await reqJson(`/webhook/sms?token=${SECRET}&sender=127&message=${msg}`);
    assert.equal(wh.status, 200);
    assert.equal(wh.body.status, 'Saved');
  }

  // 1. Player creates manual deposit request with TBCANCEL3001 then cancels it -> auto-verify MUST still succeed!
  const man1 = await reqJson('/api/cashier/deposit', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ amount: 300, method: 'Telebirr', bankRef: 'TBCANCEL3001' })
  });
  assert.equal(man1.status, 200);
  const can1 = await reqJson('/api/cashier/cancel', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ txnId: man1.body.txnId })
  });
  assert.equal(can1.status, 200);

  const verAfterCancel = await reqJson('/api/cashier/verify-deposit', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ amount: 300, method: 'Telebirr', ref: 'TBCANCEL3001' })
  });
  assert.equal(verAfterCancel.status, 200, JSON.stringify(verAfterCancel.body));
  assert.equal(verAfterCancel.body.credited, 300);

  // Strict protection: retrying an ALREADY APPROVED deposit still returns 409 AlreadyUsed!
  const verAfterApprove = await reqJson('/api/cashier/verify-deposit', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ amount: 300, method: 'Telebirr', ref: 'TBCANCEL3001' })
  });
  assert.equal(verAfterApprove.status, 409);
  assert.equal(verAfterApprove.body.status, 'AlreadyUsed');

  // 2. Player creates manual deposit with TBREJECT3501 then admin rejects it -> auto-verify MUST still succeed!
  const man2 = await reqJson('/api/cashier/deposit', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ amount: 350, method: 'Telebirr', bankRef: 'TBREJECT3501' })
  });
  assert.equal(man2.status, 200);
  const rej2 = await reqJson('/api/admin/reject-deposit', {
    method: 'POST', headers: hA,
    body: JSON.stringify({ txnId: man2.body.txnId, reason: 'Wrong note' })
  });
  assert.equal(rej2.status, 200);

  const verAfterReject = await reqJson('/api/cashier/verify-deposit', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ amount: 350, method: 'Telebirr', ref: 'TBREJECT3501' })
  });
  assert.equal(verAfterReject.status, 200, JSON.stringify(verAfterReject.body));
  assert.equal(verAfterReject.body.credited, 350);

  // 3. Large deposit (>2000 ETB) verified once -> retrying verify MUST stay pending, NOT wipe or throw AlreadyUsed!
  const lg1 = await reqJson('/api/cashier/verify-deposit', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ amount: 2500, method: 'Telebirr', ref: 'TBLARGE25001' })
  });
  assert.equal(lg1.status, 200, JSON.stringify(lg1.body));
  assert.equal(lg1.body.pending, true);

  const lg2 = await reqJson('/api/cashier/verify-deposit', {
    method: 'POST', headers: hU,
    body: JSON.stringify({ amount: 2500, method: 'Telebirr', ref: 'TBLARGE25001' })
  });
  assert.equal(lg2.status, 200, JSON.stringify(lg2.body));
  assert.equal(lg2.body.pending, true);
  assert.equal(lg2.body.txnId, lg1.body.txnId);
});


