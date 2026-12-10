'use strict';

function escapeMd(s) {
  return String(s || '').replace(/([_*`[\]])/g, '\\$1');
}

function buildStartMessage(firstName, webAppUrl, userId) {
  const name = escapeMd(firstName || 'Player');
  const refLink = userId ? `https://t.me/${process.env.BOT_USERNAME || 'Hulubetethbot'}/hulubet?startapp=${userId}` : '';
  return {
    text:
      `🦁 *Welcome to HuluBet Ultra, ${name}!*\n\n` +
      `• 12 Instant & Crash Games (Aviator, JetX, Fast Keno, Classic Keno, Roulette, Plinko, Slot 777, Avia Masters, Mega Block, Chicken Road 2, Lucky Chicken, Roasted Chicken)\n` +
      `• Live Sportsbook with Instant Cashout\n` +
      `• 20 ETB Welcome Bonus & 10% Daily Cashback (10:00 AM EAT)\n` +
      (refLink ? `\n🔗 Your Referral Link:\n\`${refLink}\`` : ''),
    reply_markup: {
      inline_keyboard: [
        [{ text: '🎮 Open HuluBet Full Screen', web_app: { url: webAppUrl } }],
        [
          { text: '💰 Balance', callback_data: 'hb_balance' },
          { text: '📥 Deposit', callback_data: 'hb_deposit' }
        ],
        [
          { text: '👥 Invite & Earn 10 ETB', callback_data: 'hb_referral' },
          { text: '🛟 Support', url: 'https://t.me/Hulubetsupportbot' }
        ]
      ]
    }
  };
}

function normalizeBotCommand(rawText) {
  const firstToken = String(rawText || '').trim().split(/\s+/)[0] || '';
  if (!firstToken.startsWith('/')) return '';
  return firstToken.split('@')[0].toLowerCase();
}

function registerTelegramBot(app, { pool, env, config, notify }) {
  const botToken = env.BOT_TOKEN || '';
  const botUsername = env.BOT_USERNAME || 'Hulubetethbot';
  let lastWebhookCheck = null;

  const resolveWebAppUrl = req => {
    if (env.WEBAPP_URL) return env.WEBAPP_URL;
    if (env.RENDER_EXTERNAL_URL) return `${String(env.RENDER_EXTERNAL_URL).replace(/\/+$/, '')}/`;
    if (req) {
      const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https';
      const host = req.headers['x-forwarded-host'] || req.get('host');
      if (host) return `${proto}://${host}/`;
    }
    return 'http://localhost:3000/';
  };

  async function tgApi(method, body) {
    if (!botToken || typeof fetch !== 'function') return null;
    const ctl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctl ? setTimeout(() => ctl.abort(), 10000) : null;
    try {
      const r = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: ctl ? ctl.signal : undefined
      });
      const data = await r.json().catch(() => null);
      if (data && !data.ok && method === 'sendMessage' && body && body.parse_mode) {
        const plainBody = { ...body };
        delete plainBody.parse_mode;
        plainBody.text = String(plainBody.text || '').replace(/[*_`]/g, '');
        const retry = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(plainBody)
        });
        return await retry.json().catch(() => null);
      }
      if (data && !data.ok) {
        console.warn(`[TelegramBot] ${method} failed:`, data.description || r.status);
      }
      return data;
    } catch (e) {
      console.warn(`[TelegramBot] ${method} error:`, e.message);
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function safeQueryUser(uid) {
    try {
      const r = await pool.query('SELECT balance, wager_requirement_left FROM users WHERE user_id=$1', [uid]);
      return r.rows[0] || null;
    } catch (e) {
      console.warn('[TelegramBot] DB lookup warning:', e.message);
      return null;
    }
  }

  async function handleUpdate(update, webAppUrl) {
    if (!update || typeof update !== 'object') return;
    if (update.message) {
      const msg = update.message;
      const chatId = msg.chat?.id;
      const chatType = msg.chat?.type || 'private';
      const uid = String(msg.from?.id || '');
      const text = String(msg.text || msg.caption || '').trim();
      const cmd = normalizeBotCommand(text);
      if (!chatId) return;

      if (cmd === '/start' || cmd === '/menu' || cmd === '/play') {
        const refMatch = text.match(/^\/start(?:@\S+)?\s+([A-Za-z0-9_-]{1,64})/);
        const startVal = refMatch ? refMatch[1] : '';
        const joiner = webAppUrl.includes('?') ? '&' : '?';
        const urlWithRef = startVal
          ? (/^game_/i.test(startVal)
              ? `${webAppUrl}${joiner}game=${encodeURIComponent(startVal.replace(/^game_/i, ''))}`
              : `${webAppUrl}${joiner}refId=${encodeURIComponent(startVal)}`)
          : webAppUrl;
        const payload = buildStartMessage(msg.from?.first_name, urlWithRef, uid);
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: payload.text,
          parse_mode: 'Markdown',
          reply_markup: payload.reply_markup
        });
      } else if (cmd === '/balance') {
        const u = await safeQueryUser(uid);
        const reply = u
          ? `💰 Balance: *${Number(u.balance).toFixed(2)} ETB*\nWagering left: ${Number(u.wager_requirement_left || 0).toFixed(2)} ETB`
          : 'Tap "Open HuluBet Full Screen" below to activate your account and claim your 20 ETB Welcome Bonus!';
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: reply,
          parse_mode: 'Markdown',
          reply_markup: { inline_keyboard: [[{ text: '🎮 Open HuluBet', web_app: { url: webAppUrl } }]] }
        });
      } else if (cmd === '/deposit') {
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: '📥 Open HuluBet Full Screen and tap *Deposit* to pay via Telebirr or CBE.',
          parse_mode: 'Markdown',
          reply_markup: { inline_keyboard: [[{ text: '📥 Open Cashier', web_app: { url: webAppUrl } }]] }
        });
      } else if (cmd === '/withdraw') {
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: '💸 Open HuluBet Full Screen → Wallet → *Cashout* to withdraw to Telebirr or CBE.',
          parse_mode: 'Markdown',
          reply_markup: { inline_keyboard: [[{ text: '💸 Open Wallet', web_app: { url: webAppUrl } }]] }
        });
      } else if (cmd === '/invite' || cmd === '/referral') {
        const link = `https://t.me/${botUsername}/hulubet?startapp=${uid}`;
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: `👥 *Invite Friends & Earn ${config.REFERRAL_BONUS} ETB*\nShare your link (reward credits when they complete their first deposit):\n\`${link}\``,
          parse_mode: 'Markdown',
          reply_markup: { inline_keyboard: [[{ text: '🎮 Open HuluBet', web_app: { url: webAppUrl } }]] }
        });
      } else if (cmd === '/help' || cmd === '/support') {
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: `Commands:\n/start - Launch HuluBet App\n/balance - Check wallet balance\n/deposit - Deposit instructions\n/withdraw - Cashout instructions\n/invite - Your 10 ETB referral link\n\nOfficial Support: @Hulubetsupportbot\nOfficial Channel: @HuluBetOfficial`,
          reply_markup: {
            inline_keyboard: [
              [{ text: '🎮 Open HuluBet Full Screen', web_app: { url: webAppUrl } }],
              [{ text: '🛟 Support', url: 'https://t.me/Hulubetsupportbot' }]
            ]
          }
        });
      } else if (chatType === 'private') {
        // Never leave private messages unanswered (fixes BotFather "Too few replies to incoming private messages")
        const payload = buildStartMessage(msg.from?.first_name, webAppUrl, uid);
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: `👋 Use the buttons below to play, check your balance, deposit, or contact @Hulubetsupportbot:\n\n` + payload.text,
          parse_mode: 'Markdown',
          reply_markup: payload.reply_markup
        });
      }
      return;
    }

    if (update.callback_query) {
      const cq = update.callback_query;
      const chatId = cq.message?.chat?.id;
      const uid = String(cq.from?.id || '');
      const data = cq.data;
      await tgApi('answerCallbackQuery', { callback_query_id: cq.id });
      if (!chatId) return;

      if (data === 'hb_balance') {
        const u = await safeQueryUser(uid);
        const msg = u ? `💰 Your current balance is *${Number(u.balance).toFixed(2)} ETB*.` : 'Open the app once to initialize your wallet with 20 ETB Welcome Bonus.';
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: msg,
          parse_mode: 'Markdown',
          reply_markup: { inline_keyboard: [[{ text: '🎮 Open HuluBet', web_app: { url: webAppUrl } }]] }
        });
      } else if (data === 'hb_deposit') {
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: '📥 Deposit via *Telebirr* or *CBE* inside the HuluBet app (minimum 100 ETB).',
          parse_mode: 'Markdown',
          reply_markup: { inline_keyboard: [[{ text: '📥 Deposit Now', web_app: { url: webAppUrl } }]] }
        });
      } else if (data === 'hb_referral') {
        const link = `https://t.me/${botUsername}/hulubet?startapp=${uid}`;
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: `👥 *Invite Friends & Earn ${config.REFERRAL_BONUS} ETB*\nShare your link:\n\`${link}\``,
          parse_mode: 'Markdown'
        });
      }
    }
  }

  app.post('/api/telegram/webhook', async (req, res) => {
    const secret = env.BOT_WEBHOOK_SECRET;
    if (secret && req.headers['x-telegram-bot-api-secret-token'] !== secret) {
      return res.status(403).json({ success: false });
    }
    const url = resolveWebAppUrl(req);
    // Respond to Telegram immediately so webhook never hits Telegram's timeout during DB/Render wake
    res.json({ ok: true });
    setImmediate(() => {
      handleUpdate(req.body, url).catch(e => {
        console.error('Telegram webhook error:', e.message);
      });
    });
  });

  app.get('/api/bot/status', (req, res) => {
    res.json({
      success: true,
      configured: Boolean(botToken),
      botUsername,
      webAppUrl: resolveWebAppUrl(req),
      webhookPath: '/api/telegram/webhook',
      webhookInfo: lastWebhookCheck
    });
  });

  async function ensureWebhookAndCommands() {
    if (!botToken) return;
    await tgApi('setMyCommands', {
      commands: [
        { command: 'start', description: 'Open HuluBet Casino & Sports' },
        { command: 'balance', description: 'Check your ETB balance' },
        { command: 'deposit', description: 'Deposit via Telebirr or CBE' },
        { command: 'withdraw', description: 'Withdraw winnings' },
        { command: 'invite', description: 'Invite friends & earn 10 ETB' },
        { command: 'help', description: 'Help & Support (@Hulubetsupportbot)' }
      ]
    }).catch(() => {});

    if (env.ENABLE_BOT_POLLING === '1') return;
    const base = String(env.WEBAPP_URL || env.RENDER_EXTERNAL_URL || '').trim().replace(/\/+$/, '');
    const info = await tgApi('getWebhookInfo', {});
    if (info && info.ok && info.result) {
      lastWebhookCheck = {
        url: info.result.url || '',
        pending_update_count: info.result.pending_update_count || 0,
        last_error_message: info.result.last_error_message || '',
        checkedAt: new Date().toISOString()
      };
      if (base && (!info.result.url || !info.result.url.startsWith(base))) {
        const target = `${base}/api/telegram/webhook`;
        const payload = { url: target, drop_pending_updates: false };
        if (env.BOT_WEBHOOK_SECRET) payload.secret_token = env.BOT_WEBHOOK_SECRET;
        await tgApi('setWebhook', payload).catch(() => {});
      }
    }
  }

  if (botToken) {
    setTimeout(() => { ensureWebhookAndCommands().catch(() => {}); }, 2500).unref();
  }

  if (botToken && env.ENABLE_BOT_POLLING === '1') {
    let offset = 0;
    const poll = async () => {
      try {
        const r = await tgApi('getUpdates', { offset, timeout: 20 });
        if (r && r.ok && Array.isArray(r.result)) {
          for (const upd of r.result) {
            offset = upd.update_id + 1;
            await handleUpdate(upd, resolveWebAppUrl(null));
          }
        }
      } catch (e) {}
      setTimeout(poll, 1500).unref();
    };
    setTimeout(poll, 2000).unref();
  }

  return { handleUpdate, normalizeBotCommand, escapeMd };
}

module.exports = { buildStartMessage, normalizeBotCommand, escapeMd, registerTelegramBot };
