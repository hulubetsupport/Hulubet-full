'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createChatBuffer } = require('./cache');
const { createRoomState } = require('./crash-room');
const { buildStartMessage, normalizeBotCommand, escapeMd, registerTelegramBot } = require('./telegram-bot');
const { isSafeHttpUrl, buildReplyMarkup } = require('./broadcast');

test('createChatBuffer expires messages older than 2 minutes when ttlMs=120000', () => {
  const buf = createChatBuffer(30, 120000);
  const now = Date.now();
  buf.seed([
    { id: 1, message: 'old', createdAt: new Date(now - 130000).toISOString() },
    { id: 2, message: 'fresh', createdAt: new Date(now - 30000).toISOString() }
  ]);
  const list = buf.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].id, 2);
});

test('crash-room instant 1.00x crash transitions immediately to CRASHED without FLYING takeoff', () => {
  const room = createRoomState('Aviator', () => ({
    roundId: 'RND-INSTANT-1',
    seed: 'seed-1',
    commit: 'commit-1',
    crashPoint: 1.0
  }));
  const start = room.startWaiting(100000);
  room.addQueuedBet({
    betId: 'b1',
    userId: '101',
    username: 'tester',
    wager: 10,
    auto: 1.5,
    panelIndex: 0
  });
  const step = room.stepTick(start.waitEndsAt + 5);
  assert.equal(step.event, 'CRASHED');
  assert.equal(step.snapshot.phase, 'CRASHED');
  assert.equal(step.snapshot.crashPoint, 1.0);
  assert.equal(step.crashedBets.length, 1);
  assert.equal(step.crashedBets[0].status, 'LOST');
  assert.equal(room.room.history[0].crashPoint, 1.0);
});

test('telegram-bot normalizes commands with @BotName and escapes Markdown usernames', () => {
  assert.equal(normalizeBotCommand('/start@Hulubetethbot ref123'), '/start');
  assert.equal(normalizeBotCommand('/BALANCE@Hulubetethbot'), '/balance');
  assert.equal(normalizeBotCommand('hello bot'), '');
  assert.equal(escapeMd('Abebe_Bikila* [VIP]'), 'Abebe\\_Bikila\\* \\[VIP\\]');

  const msg = buildStartMessage('User_Name', 'https://example.com/', '999');
  assert.ok(msg.text.includes('User\\_Name'));
  assert.ok(msg.reply_markup.inline_keyboard.length >= 2);
});

test('telegram-bot always answers incoming private messages and retries plain text if Markdown fails', async () => {
  const sentCalls = [];
  const origFetch = global.fetch;
  global.fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    sentCalls.push({ url, body });
    if (body.parse_mode === 'Markdown') {
      return {
        status: 400,
        json: async () => ({ ok: false, description: "Bad Request: can't parse entities" })
      };
    }
    return { status: 200, json: async () => ({ ok: true, result: {} }) };
  };

  try {
    const fakeApp = { post() {}, get() {} };
    const bot = registerTelegramBot(fakeApp, {
      pool: { query: async () => { throw new Error('db blip'); } },
      env: { BOT_TOKEN: 'dummy-token', BOT_USERNAME: 'Hulubetethbot', ENABLE_BOT_POLLING: '0' },
      config: { REFERRAL_BONUS: 10 },
      notify: () => {}
    });

    await bot.handleUpdate({
      message: {
        chat: { id: 555123, type: 'private' },
        from: { id: 555123, first_name: 'TestUser' },
        text: 'hello when do I get my bonus?'
      }
    }, 'https://hulubetserver.app.aletcloud.com/');

    assert.equal(sentCalls.length, 2);
    assert.equal(sentCalls[0].body.parse_mode, 'Markdown');
    assert.equal(sentCalls[1].body.parse_mode, undefined);
    assert.equal(sentCalls[1].body.chat_id, 555123);
  } finally {
    global.fetch = origFetch;
  }
});

test('broadcast validates safe HTTP/HTTPS URLs and builds inline reply markup', () => {
  assert.equal(isSafeHttpUrl('https://t.me/HuluBetOfficial'), true);
  assert.equal(isSafeHttpUrl('javascript:alert(1)'), false);
  assert.equal(isSafeHttpUrl(''), false);

  const webAppBtn = buildReplyMarkup('Play Now', 'https://hulubet.app/', 'webapp');
  assert.deepEqual(webAppBtn, {
    inline_keyboard: [[{ text: 'Play Now', web_app: { url: 'https://hulubet.app/' } }]]
  });
  const urlBtn = buildReplyMarkup('Join Channel', 'https://t.me/HuluBetOfficial', 'url');
  assert.deepEqual(urlBtn, {
    inline_keyboard: [[{ text: 'Join Channel', url: 'https://t.me/HuluBetOfficial' }]]
  });
  assert.equal(buildReplyMarkup('Bad', 'ftp://example.com', 'url'), undefined);
});
