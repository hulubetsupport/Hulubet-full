'use strict';

const crypto = require('crypto');

const SETTINGS_JOBS_KEY = 'hb_broadcast_jobs';
const SETTINGS_HIST_KEY = 'hb_broadcast_history';
const MAX_HISTORY = 30;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const VALID_BUTTON_STYLES = new Set(['success', 'primary', 'danger']);

function isSafeHttpUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return false;
  try {
    const u = new URL(s);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch (_) {
    return false;
  }
}

function parseImageDataUrl(raw) {
  const s = String(raw || '').trim();
  const m = s.match(/^data:image\/(png|jpe?g|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/i);
  if (!m) return null;
  const ext = m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase();
  const mime = `image/${m[1].toLowerCase() === 'jpg' ? 'jpeg' : m[1].toLowerCase()}`;
  const cleanB64 = m[2].replace(/\s+/g, '');
  const buf = Buffer.from(cleanB64, 'base64');
  if (!buf.length || buf.length > MAX_IMAGE_BYTES) return null;
  return { buf, mime, filename: `broadcast.${ext}` };
}

function resolveBroadcastConfig(env = {}) {
  const dedicatedToken = String(env.BROADCAST_BOT_TOKEN || '').trim();
  const mainToken = String(env.BOT_TOKEN || '').trim();
  const broadcastToken = dedicatedToken || mainToken;
  const broadcasterId = String(env.BROADCASTER_ID || '').trim();
  const botUsername = String(env.BOT_USERNAME || 'Hulubetethbot').trim().replace(/^@/, '') || 'Hulubetethbot';
  const webAppUrl = String(env.WEBAPP_URL || env.RENDER_EXTERNAL_URL || '').trim().replace(/\/+$/, '');
  return {
    broadcastToken,
    mainToken,
    hasDedicatedBot: Boolean(dedicatedToken),
    broadcasterId,
    botUsername,
    webAppUrl
  };
}

function normalizeButtonStyle(raw) {
  const s = String(raw || '').trim().toLowerCase();
  return VALID_BUTTON_STYLES.has(s) ? s : '';
}

function normalizeEmojiId(raw) {
  const s = String(raw || '').trim();
  return /^\d{5,32}$/.test(s) ? s : '';
}

function normalizeChatId(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^-?\d{3,24}$/.test(s)) return s;
  if (/^@[A-Za-z0-9_]{4,64}$/.test(s)) return s;
  return '';
}

function formatTelegramHtml(raw) {
  const s = String(raw || '');
  const tokens = [];
  const pushToken = tag => {
    const idx = tokens.length;
    tokens.push(tag);
    return `\u0000TAG${idx}\u0000`;
  };

  let openEmoji = 0;
  let withHolders = s.replace(
    /<tg-emoji\b[^>]*\bemoji-id=(["']?)(\d{5,32})\1[^>]*>|<\/tg-emoji\b[^>]*>/gi,
    (m, _q, eid) => {
      if (m.startsWith('</')) {
        if (openEmoji <= 0) return m;
        openEmoji--;
        return pushToken('</tg-emoji>');
      }
      openEmoji++;
      return pushToken(`<tg-emoji emoji-id="${eid}">`);
    }
  );

  withHolders = withHolders.replace(
    /<\/?(b|strong|i|em|u|s|code|blockquote)\b[^>]*>/gi,
    (m, tagName) => {
      const low = String(tagName || '').toLowerCase();
      if (m.startsWith('</')) return pushToken(`</${low}>`);
      if (low === 'blockquote' && /\bexpandable\b/i.test(m)) {
        return pushToken('<blockquote expandable>');
      }
      return pushToken(`<${low}>`);
    }
  );

  const escaped = withHolders
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  return escaped.replace(/\u0000TAG(\d+)\u0000/g, (_, idx) => tokens[Number(idx)] || '');
}

function stripCustomEmojiHtml(html) {
  return String(html || '').replace(/<tg-emoji\b[^>]*>([\s\S]*?)<\/tg-emoji>/gi, '$1');
}

function buildReplyMarkup(buttonText, buttonUrl, buttonType, button2Text, button2Url, button2Type, extra) {
  let opts;
  if (buttonText && typeof buttonText === 'object') {
    opts = buttonText;
  } else {
    opts = {
      buttonText,
      buttonUrl,
      buttonType,
      button2Text,
      button2Url,
      button2Type,
      ...(extra && typeof extra === 'object' ? extra : {})
    };
  }

  const row = [];
  const addBtn = (lbl, uRaw, tp, styleRaw, iconRaw) => {
    const label = String(lbl || '').trim().slice(0, 64);
    const url = String(uRaw || '').trim();
    if (!label || !isSafeHttpUrl(url)) return;
    const btn = tp === 'webapp' ? { text: label, web_app: { url } } : { text: label, url };
    const st = normalizeButtonStyle(styleRaw);
    if (st) btn.style = st;
    const eid = normalizeEmojiId(iconRaw);
    if (eid) btn.icon_custom_emoji_id = eid;
    row.push(btn);
  };

  addBtn(opts.buttonText, opts.buttonUrl, opts.buttonType, opts.buttonStyle, opts.buttonIconEmojiId);
  addBtn(opts.button2Text, opts.button2Url, opts.button2Type, opts.button2Style, opts.button2IconEmojiId);
  if (!row.length) return undefined;
  return { inline_keyboard: row.length === 2 ? [[row[0]], [row[1]]] : [row] };
}

function stripReplyMarkupCustomEmoji(markup) {
  if (!markup || !Array.isArray(markup.inline_keyboard)) return markup;
  return {
    inline_keyboard: markup.inline_keyboard.map(r =>
      r.map(btn => {
        if (!btn || typeof btn !== 'object') return btn;
        const copy = { ...btn };
        delete copy.icon_custom_emoji_id;
        return copy;
      })
    )
  };
}

async function runRateLimitedPool(items, workerFn, opts = {}) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return { completed: 0, stopped: false };
  const concurrency = Math.max(1, Math.min(24, Number(opts.concurrency || 12)));
  const ratePerSec = Math.max(1, Math.min(30, Number(opts.ratePerSec || 26)));
  const slotMs = Math.max(5, Math.floor(1000 / ratePerSec));
  const isPaused = typeof opts.isPaused === 'function' ? opts.isPaused : () => false;
  const isStopped = typeof opts.isStopped === 'function' ? opts.isStopped : () => false;
  const onPauseState = typeof opts.onPauseState === 'function' ? opts.onPauseState : null;

  let nextIdx = 0;
  let completed = 0;
  let nextSlotAt = Date.now();
  let cooldownUntil = 0;

  let slotChain = Promise.resolve();
  const waitTurn = async () => {
    while (true) {
      if (isStopped()) return false;
      if (isPaused()) {
        if (onPauseState) onPauseState(true);
        await new Promise(r => setTimeout(r, 200));
        continue;
      }
      if (onPauseState) onPauseState(false);

      const now = Date.now();
      if (cooldownUntil > now) {
        await new Promise(r => setTimeout(r, Math.min(1000, cooldownUntil - now)));
        continue;
      }

      let delay = 0;
      await (slotChain = slotChain.then(() => {
        const t = Date.now();
        const base = Math.max(t, nextSlotAt, cooldownUntil);
        delay = base - t;
        nextSlotAt = base + slotMs;
      }));

      if (delay > 0) {
        await new Promise(r => setTimeout(r, delay));
      }
      if (cooldownUntil > Date.now() || isPaused()) continue;
      return !isStopped();
    }
  };

  const pauseAllFor = waitMs => {
    const ms = Math.min(10000, Math.max(250, Number(waitMs || 1000)));
    const target = Date.now() + ms;
    if (target > cooldownUntil) cooldownUntil = target;
  };

  const worker = async () => {
    while (true) {
      if (isStopped()) break;
      const idx = nextIdx++;
      if (idx >= list.length) break;
      const allowed = await waitTurn();
      if (!allowed) break;
      await workerFn(list[idx], idx, { pauseAllFor });
      completed++;
    }
  };

  const workerCount = Math.min(concurrency, list.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return { completed, stopped: Boolean(isStopped()) };
}

function registerBroadcastRoutes(app, { pool, env, admin, h, Biz, alog }) {
  const cfg = () => resolveBroadcastConfig(env);
  const botToken = () => cfg().broadcastToken;
  let runningJobId = null;
  let activeProgress = null;
  let activeControl = { paused: false, stopped: false };

  async function readSettingJson(key, fallback) {
    try {
      const r = await pool.query(`SELECT value FROM system_settings WHERE key=$1`, [key]);
      if (!r.rows.length || !r.rows[0].value) return fallback;
      const parsed = JSON.parse(r.rows[0].value);
      return Array.isArray(parsed) ? parsed : fallback;
    } catch (_) {
      return fallback;
    }
  }

  async function writeSettingJson(key, val) {
    const json = JSON.stringify(val);
    await pool.query(
      `INSERT INTO system_settings (key,value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=$2`,
      [key, json]
    );
  }

  async function sendOneTelegramMessage(chatId, job, cachedFileId = null, retryLeft = 1, useHtml = true, allowCustomEmoji = true, hooks = null) {
    const token = botToken();
    if (!token || typeof fetch !== 'function') {
      return { ok: false, error: 'BOT_TOKEN not configured' };
    }
    let replyMarkup = buildReplyMarkup(job);
    if (!allowCustomEmoji && replyMarkup) {
      replyMarkup = stripReplyMarkupCustomEmoji(replyMarkup);
    }

    const copyMsgId = Number(job.copyMessageId || 0);
    const copyFromChat = normalizeChatId(job.copyFromChatId || cfg().broadcasterId);
    const hasCopy = Number.isInteger(copyMsgId) && copyMsgId > 0 && Boolean(copyFromChat);
    const hasUpload = !hasCopy && Boolean(job.imageDataUrl);
    const hasUrlImg = !hasCopy && !hasUpload && isSafeHttpUrl(job.imageUrl);
    const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(15000)
      : undefined;

    let formattedText = '';
    if (job.text) {
      formattedText = useHtml ? formatTelegramHtml(job.text || '') : String(job.text || '');
      if (useHtml && !allowCustomEmoji) {
        formattedText = stripCustomEmojiHtml(formattedText);
      }
    }

    try {
      let res;
      if (hasCopy) {
        const body = {
          chat_id: String(chatId),
          from_chat_id: copyFromChat,
          message_id: copyMsgId
        };
        if (replyMarkup) body.reply_markup = replyMarkup;
        res = await fetch(`https://api.telegram.org/bot${token}/copyMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal
        });
      } else if (cachedFileId) {
        const body = { chat_id: String(chatId), photo: cachedFileId };
        if (job.text) {
          body.caption = formattedText.slice(0, 1024);
          if (useHtml) body.parse_mode = 'HTML';
        }
        if (replyMarkup) body.reply_markup = replyMarkup;
        res = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal
        });
      } else if (hasUpload) {
        const parsed = parseImageDataUrl(job.imageDataUrl);
        if (!parsed) return { ok: false, error: 'Invalid uploaded image' };
        const form = new FormData();
        form.append('chat_id', String(chatId));
        form.append('photo', new Blob([parsed.buf], { type: parsed.mime }), parsed.filename);
        if (job.text) {
          form.append('caption', formattedText.slice(0, 1024));
          if (useHtml) form.append('parse_mode', 'HTML');
        }
        if (replyMarkup) form.append('reply_markup', JSON.stringify(replyMarkup));
        res = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, { method: 'POST', body: form, signal });
      } else if (hasUrlImg) {
        const body = {
          chat_id: String(chatId),
          photo: String(job.imageUrl).trim()
        };
        if (job.text) {
          body.caption = formattedText.slice(0, 1024);
          if (useHtml) body.parse_mode = 'HTML';
        }
        if (replyMarkup) body.reply_markup = replyMarkup;
        res = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal
        });
      } else {
        const body = {
          chat_id: String(chatId),
          text: formattedText.slice(0, 4096)
        };
        if (useHtml) body.parse_mode = 'HTML';
        if (replyMarkup) body.reply_markup = replyMarkup;
        res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal
        });
      }
      const data = await res.json().catch(() => null);
      if (data && data.ok) {
        let fileId = cachedFileId;
        if (!fileId && Array.isArray(data.result?.photo) && data.result.photo.length) {
          fileId = data.result.photo[data.result.photo.length - 1].file_id || null;
        }
        return { ok: true, fileId };
      }

      const desc = String(data?.description || '');
      if (allowCustomEmoji && res.status === 400 && /(CUSTOM_EMOJI_INVALID|BUTTON_ICON_INVALID|DOCUMENT_INVALID|BUTTON_TYPE_INVALID|STYLE_INVALID)/i.test(desc)) {
        return sendOneTelegramMessage(chatId, job, cachedFileId, retryLeft, useHtml, false, hooks);
      }
      if (useHtml && res.status === 400 && /can't parse entities/i.test(desc)) {
        return sendOneTelegramMessage(chatId, job, cachedFileId, retryLeft, false, allowCustomEmoji, hooks);
      }
      if (res.status === 429 && retryLeft > 0) {
        const waitMs = Math.min(5000, Math.max(500, (Number(data?.parameters?.retry_after || 1) * 1000) + 150));
        if (hooks && typeof hooks.pauseAllFor === 'function') hooks.pauseAllFor(waitMs);
        await new Promise(r => setTimeout(r, waitMs));
        return sendOneTelegramMessage(chatId, job, cachedFileId, retryLeft - 1, useHtml, allowCustomEmoji, hooks);
      }
      return { ok: false, error: desc || `Telegram HTTP ${res.status}` };
    } catch (e) {
      return { ok: false, error: e?.name === 'TimeoutError' ? 'Telegram API request timed out' : (e?.message || 'Network error') };
    }
  }

  async function resolveRecipients(job) {
    if (job.targetMode === 'selected') {
      const ids = [...new Set((job.userIds || []).map(x => String(x || '').trim()).filter(x => /^-?\d+$/.test(x)))];
      return ids;
    }
    const r = await pool.query(
      `SELECT user_id FROM users WHERE LOWER(COALESCE(status,'active'))='active' ORDER BY created_at DESC NULLS LAST, user_id DESC`
    );
    return r.rows
      .map(row => String(row.user_id || '').trim())
      .filter(id => /^\d+$/.test(id));
  }

  function updateSpeedMetrics(total, sent, failed, startedMs) {
    if (!activeProgress) return;
    const done = sent + failed;
    const elapsedSec = Math.max(0.25, (Date.now() - startedMs) / 1000);
    const msgsPerSec = done > 0 ? Number((done / elapsedSec).toFixed(1)) : 0;
    const remaining = Math.max(0, total - done);
    const etaSec = msgsPerSec > 0 && remaining > 0 ? Math.ceil(remaining / msgsPerSec) : 0;
    activeProgress.sent = sent;
    activeProgress.failed = failed;
    activeProgress.msgsPerSec = msgsPerSec;
    activeProgress.etaSec = etaSec;
    activeProgress.updatedAt = new Date().toISOString();
  }

  async function executeBroadcastJob(job) {
    if (runningJobId) return;
    runningJobId = job.id;
    activeControl = { paused: false, stopped: false };
    const startedMs = Date.now();
    activeProgress = {
      jobId: job.id,
      status: 'SENDING',
      targetMode: job.targetMode,
      total: Array.isArray(job.userIds) ? job.userIds.length : 0,
      sent: 0,
      failed: 0,
      msgsPerSec: 0,
      etaSec: 0,
      lastError: '',
      startedAt: new Date(startedMs).toISOString(),
      updatedAt: new Date(startedMs).toISOString(),
      completedAt: null
    };
    try {
      const recipients = await resolveRecipients(job);
      activeProgress.total = recipients.length;
      activeProgress.updatedAt = new Date().toISOString();
      let sent = 0;
      let failed = 0;
      let lastError = recipients.length === 0 ? 'No active numeric Telegram recipients found' : '';
      let cachedFileId = null;

      const handleOutcome = out => {
        if (out.ok) {
          sent++;
          if (out.fileId && !cachedFileId) cachedFileId = out.fileId;
        } else {
          failed++;
          if (!lastError && out.error) lastError = out.error;
        }
        activeProgress.lastError = lastError;
        updateSpeedMetrics(recipients.length, sent, failed, startedMs);
      };

      // Send first recipient synchronously when uploading an image so cachedFileId is reused across all concurrent workers
      let restRecipients = recipients;
      if (recipients.length > 0 && job.imageDataUrl && !job.copyMessageId) {
        while (activeControl.paused && !activeControl.stopped) {
          activeProgress.status = 'PAUSED';
          activeProgress.updatedAt = new Date().toISOString();
          await new Promise(r => setTimeout(r, 200));
        }
        if (!activeControl.stopped) {
          activeProgress.status = 'SENDING';
          const firstOut = await sendOneTelegramMessage(recipients[0], job, null);
          handleOutcome(firstOut);
          restRecipients = recipients.slice(1);
        } else {
          restRecipients = [];
        }
      }

      if (restRecipients.length > 0 && !activeControl.stopped) {
        await runRateLimitedPool(
          restRecipients,
          async (uid, _idx, hooks) => {
            const out = await sendOneTelegramMessage(uid, job, cachedFileId, 1, true, true, hooks);
            handleOutcome(out);
          },
          {
            concurrency: 12,
            ratePerSec: 26,
            isPaused: () => activeControl.paused,
            isStopped: () => activeControl.stopped,
            onPauseState: paused => {
              if (!activeProgress) return;
              const nextStatus = paused ? 'PAUSED' : 'SENDING';
              if (activeProgress.status !== nextStatus) {
                activeProgress.status = nextStatus;
                activeProgress.updatedAt = new Date().toISOString();
              }
            }
          }
        );
      }

      if (activeControl.stopped && sent + failed < recipients.length && !lastError) {
        lastError = `Stopped manually after ${sent + failed}/${recipients.length}`;
        activeProgress.lastError = lastError;
      }

      const finalStatus = activeControl.stopped ? 'STOPPED' : 'COMPLETED';
      const completedAt = new Date().toISOString();
      activeProgress.status = finalStatus;
      activeProgress.completedAt = completedAt;
      activeProgress.etaSec = 0;
      activeProgress.updatedAt = completedAt;

      const btnSummary = [job.buttonText, job.button2Text].filter(Boolean).join(' + ');
      const textPreview = job.copyMessageId
        ? `[Copied #${job.copyMessageId} from ${job.copyFromChatId || cfg().broadcasterId}]`
        : String(job.text || '').replace(/<\/?[^>]+>/g, '').slice(0, 140);
      const doneRecord = {
        id: job.id,
        targetMode: job.targetMode,
        targetCount: recipients.length,
        sent,
        failed,
        msgsPerSec: activeProgress.msgsPerSec || 0,
        lastError,
        textPreview,
        hasImage: Boolean(job.imageUrl || job.imageDataUrl),
        buttonText: btnSummary,
        buttonUrl: job.buttonUrl || '',
        status: finalStatus,
        actor: job.actor || 'Admin',
        createdAt: job.createdAt,
        completedAt
      };

      const hist = await readSettingJson(SETTINGS_HIST_KEY, []);
      hist.unshift(doneRecord);
      await writeSettingJson(SETTINGS_HIST_KEY, hist.slice(0, MAX_HISTORY)).catch(() => {});

      const jobs = await readSettingJson(SETTINGS_JOBS_KEY, []);
      const filtered = jobs.filter(j => j.id !== job.id);
      await writeSettingJson(SETTINGS_JOBS_KEY, filtered).catch(() => {});
    } catch (e) {
      console.error('[Broadcast] execute error:', e.message);
      if (activeProgress && activeProgress.jobId === job.id) {
        activeProgress.status = 'FAILED';
        activeProgress.lastError = e.message || 'Broadcast failed unexpectedly';
        activeProgress.updatedAt = new Date().toISOString();
      }
      const jobs = await readSettingJson(SETTINGS_JOBS_KEY, []);
      const filtered = jobs.filter(j => j.id !== job.id);
      await writeSettingJson(SETTINGS_JOBS_KEY, filtered).catch(() => {});
    } finally {
      runningJobId = null;
      activeControl = { paused: false, stopped: false };
    }
  }

  // Check scheduled broadcasts every 15s (supports multiple queued future broadcasts, earliest first)
  setInterval(async () => {
    if (runningJobId) return;
    try {
      const jobs = await readSettingJson(SETTINGS_JOBS_KEY, []);
      if (!jobs.length) return;
      const now = Date.now();
      const dueList = jobs
        .filter(j => j.status === 'SCHEDULED' && new Date(j.scheduleAt).getTime() <= now)
        .sort((a, b) => new Date(a.scheduleAt).getTime() - new Date(b.scheduleAt).getTime());
      const due = dueList[0];
      if (due) {
        due.status = 'SENDING';
        await writeSettingJson(SETTINGS_JOBS_KEY, jobs);
        await executeBroadcastJob(due);
      }
    } catch (_) {}
  }, 15000).unref();

  app.get('/api/admin/broadcast/users', admin, h(async (req, res) => {
    const q = String(req.query.q || '').trim().slice(0, 80);
    const lim = Math.min(200, Math.max(10, parseInt(req.query.limit || '100', 10) || 100));
    const [listRes, countRes] = await Promise.all([
      pool.query(
        `SELECT user_id,telegram_username,full_name,balance,total_deposited,first_deposit_completed,status
         FROM users
         WHERE LOWER(COALESCE(status,'active'))='active'
           AND ($1::text='' OR user_id ILIKE $2 OR telegram_username ILIKE $2 OR full_name ILIKE $2)
         ORDER BY total_deposited DESC, last_active_at DESC NULLS LAST, created_at DESC NULLS LAST, user_id DESC
         LIMIT $3`,
        [q, `%${q}%`, lim]
      ),
      pool.query(`SELECT COUNT(*)::int AS total FROM users WHERE LOWER(COALESCE(status,'active'))='active'`)
    ]);
    res.json({
      success: true,
      totalActiveUsers: Number(countRes.rows[0]?.total || 0),
      users: listRes.rows
    });
  }));

  app.get('/api/admin/broadcast/list', admin, h(async (_req, res) => {
    const [jobs, history] = await Promise.all([
      readSettingJson(SETTINGS_JOBS_KEY, []),
      readSettingJson(SETTINGS_HIST_KEY, [])
    ]);
    const c = cfg();
    const sanitizedJobs = jobs
      .slice()
      .sort((a, b) => new Date(a.scheduleAt || a.createdAt || 0).getTime() - new Date(b.scheduleAt || b.createdAt || 0).getTime())
      .map(j => ({
        id: j.id,
        targetMode: j.targetMode,
        userIdsCount: Array.isArray(j.userIds) ? j.userIds.length : 0,
        textPreview: j.copyMessageId
          ? `[Copy #${j.copyMessageId}]`
          : String(j.text || '').replace(/<\/?[^>]+>/g, '').slice(0, 140),
        hasImage: Boolean(j.imageUrl || j.imageDataUrl),
        buttonText: [j.buttonText, j.button2Text].filter(Boolean).join(' + '),
        buttonUrl: j.buttonUrl || '',
        scheduleAt: j.scheduleAt,
        status: (runningJobId === j.id && activeProgress?.status) ? activeProgress.status : j.status,
        actor: j.actor || 'Admin',
        createdAt: j.createdAt
      }));
    res.json({
      success: true,
      botConfigured: Boolean(c.broadcastToken),
      hasDedicatedBot: c.hasDedicatedBot,
      broadcasterId: c.broadcasterId,
      botUsername: c.botUsername,
      webAppUrl: c.webAppUrl,
      runningJobId,
      activeProgress,
      scheduled: sanitizedJobs,
      history
    });
  }));

  app.get('/api/admin/broadcast/status/:jobId', admin, h(async (req, res) => {
    const jobId = String(req.params.jobId || '').trim();
    if (activeProgress && activeProgress.jobId === jobId) {
      return res.json({ success: true, progress: activeProgress });
    }
    const history = await readSettingJson(SETTINGS_HIST_KEY, []);
    const histMatch = history.find(x => x.id === jobId);
    if (histMatch) {
      return res.json({
        success: true,
        progress: {
          jobId: histMatch.id,
          status: histMatch.status || 'COMPLETED',
          targetMode: histMatch.targetMode,
          total: histMatch.targetCount,
          sent: histMatch.sent,
          failed: histMatch.failed,
          msgsPerSec: histMatch.msgsPerSec || 0,
          lastError: histMatch.lastError || '',
          completedAt: histMatch.completedAt
        }
      });
    }
    throw new Biz('Broadcast job not found', 404);
  }));

  app.post('/api/admin/broadcast/control', admin, h(async (req, res) => {
    const action = String(req.body?.action || '').trim().toLowerCase();
    const jobId = String(req.body?.jobId || '').trim();
    if (!['pause', 'resume', 'stop'].includes(action)) {
      throw new Biz('Action must be pause, resume, or stop');
    }
    if (!runningJobId || (jobId && jobId !== runningJobId)) {
      throw new Biz('No matching active broadcast job running', 404);
    }
    if (action === 'pause') {
      activeControl.paused = true;
      if (activeProgress) {
        activeProgress.status = 'PAUSED';
        activeProgress.updatedAt = new Date().toISOString();
      }
    } else if (action === 'resume') {
      activeControl.paused = false;
      if (activeProgress) {
        activeProgress.status = 'SENDING';
        activeProgress.updatedAt = new Date().toISOString();
      }
    } else if (action === 'stop') {
      activeControl.stopped = true;
      activeControl.paused = false;
      if (activeProgress) {
        activeProgress.status = 'STOPPED';
        activeProgress.updatedAt = new Date().toISOString();
      }
    }
    alog(req, `broadcast-${action}`, runningJobId);
    res.json({ success: true, jobId: runningJobId, status: activeProgress?.status || action.toUpperCase(), message: `Broadcast ${action} requested` });
  }));

  app.post('/api/admin/broadcast/send', admin, h(async (req, res) => {
    if (!req.body || typeof req.body !== 'object') {
      throw new Biz('Invalid broadcast request payload');
    }
    const targetMode = req.body.targetMode === 'selected' ? 'selected' : 'all';
    const userIds = Array.isArray(req.body.userIds)
      ? [...new Set(req.body.userIds.map(x => String(x || '').trim()).filter(x => /^-?\d+$/.test(x)))].slice(0, 5000)
      : [];
    const text = String(req.body.text || '').trim().slice(0, 4096);
    const imageUrl = String(req.body.imageUrl || '').trim().slice(0, 1000);
    const imageDataUrl = String(req.body.imageDataUrl || '').trim();
    const buttonText = String(req.body.buttonText || '').trim().slice(0, 64);
    const buttonUrl = String(req.body.buttonUrl || '').trim().slice(0, 1000);
    const buttonType = req.body.buttonType === 'webapp' ? 'webapp' : 'url';
    const buttonStyle = normalizeButtonStyle(req.body.buttonStyle);
    const buttonIconEmojiId = normalizeEmojiId(req.body.buttonIconEmojiId);
    const button2Text = String(req.body.button2Text || '').trim().slice(0, 64);
    const button2Url = String(req.body.button2Url || '').trim().slice(0, 1000);
    const button2Type = req.body.button2Type === 'webapp' ? 'webapp' : 'url';
    const button2Style = normalizeButtonStyle(req.body.button2Style);
    const button2IconEmojiId = normalizeEmojiId(req.body.button2IconEmojiId);
    const copyMessageIdRaw = req.body.copyMessageId ? parseInt(String(req.body.copyMessageId).trim(), 10) : 0;
    const copyMessageId = Number.isInteger(copyMessageIdRaw) && copyMessageIdRaw > 0 ? copyMessageIdRaw : 0;
    const copyFromChatId = normalizeChatId(req.body.copyFromChatId || cfg().broadcasterId);
    const scheduleRaw = String(req.body.scheduleAt || '').trim();

    if (targetMode === 'selected' && !userIds.length) {
      throw new Biz('Select at least one user with a valid numeric Telegram ID');
    }
    if (copyMessageId && !copyFromChatId) {
      throw new Biz('Set BROADCASTER_ID in server env or provide Source Chat ID when copying a post');
    }
    if (!copyMessageId && !text && !imageUrl && !imageDataUrl) {
      throw new Biz('Provide broadcast text, image, or a Message ID to copy');
    }
    if (imageUrl && !isSafeHttpUrl(imageUrl)) {
      throw new Biz('Image URL must start with http:// or https://');
    }
    if (imageDataUrl && !parseImageDataUrl(imageDataUrl)) {
      throw new Biz('Uploaded image must be PNG/JPG/WEBP/GIF under 4 MB');
    }
    if ((buttonText && !buttonUrl) || (!buttonText && buttonUrl)) {
      throw new Biz('Provide both button 1 label and URL, or leave both blank');
    }
    if (buttonUrl && !isSafeHttpUrl(buttonUrl)) {
      throw new Biz('Button 1 URL must start with http:// or https://');
    }
    if ((button2Text && !button2Url) || (!button2Text && button2Url)) {
      throw new Biz('Provide both button 2 label and URL, or leave both blank');
    }
    if (button2Url && !isSafeHttpUrl(button2Url)) {
      throw new Biz('Button 2 URL must start with http:// or https://');
    }

    let scheduleAt = null;
    if (scheduleRaw) {
      const ts = new Date(scheduleRaw).getTime();
      if (!Number.isFinite(ts)) throw new Biz('Invalid schedule date/time');
      if (ts > Date.now() + 15000) {
        scheduleAt = new Date(ts).toISOString();
      }
    }

    if (!scheduleAt && !botToken()) {
      throw new Biz('BOT_TOKEN / BROADCAST_BOT_TOKEN is not configured on the server — cannot deliver Telegram broadcast');
    }

    const job = {
      id: `BRC-${crypto.randomBytes(4).toString('hex').toUpperCase()}`,
      targetMode,
      userIds,
      text,
      imageUrl,
      imageDataUrl,
      copyMessageId,
      copyFromChatId,
      buttonText,
      buttonUrl,
      buttonType,
      buttonStyle,
      buttonIconEmojiId,
      button2Text,
      button2Url,
      button2Type,
      button2Style,
      button2IconEmojiId,
      scheduleAt,
      status: scheduleAt ? 'SCHEDULED' : 'SENDING',
      actor: req.actor || 'Admin',
      createdAt: new Date().toISOString()
    };

    if (scheduleAt) {
      const jobs = await readSettingJson(SETTINGS_JOBS_KEY, []);
      jobs.push(job);
      await writeSettingJson(SETTINGS_JOBS_KEY, jobs.slice(-50));
      alog(req, 'broadcast-schedule', `${job.id} mode=${targetMode} at=${scheduleAt}`);
      return res.json({
        success: true,
        scheduled: true,
        jobId: job.id,
        scheduleAt,
        message: `Broadcast ${job.id} scheduled for ${new Date(scheduleAt).toLocaleString()}`
      });
    }

    if (runningJobId) {
      throw new Biz('Another broadcast is currently sending — pause/stop it or schedule this one');
    }

    const jobs = await readSettingJson(SETTINGS_JOBS_KEY, []);
    const lightJob = { ...job, imageDataUrl: job.imageDataUrl ? '[uploaded]' : '' };
    jobs.push(lightJob);
    await writeSettingJson(SETTINGS_JOBS_KEY, jobs.slice(-50)).catch(() => {});

    alog(req, 'broadcast-send', `${job.id} mode=${targetMode} count=${targetMode === 'selected' ? userIds.length : 'ALL'}`);
    setImmediate(() => {
      executeBroadcastJob(job).catch(e => console.error('[Broadcast] async error:', e.message));
    });

    res.json({
      success: true,
      scheduled: false,
      jobId: job.id,
      message: `Broadcast ${job.id} started (${targetMode === 'selected' ? `${userIds.length} selected users` : 'all active users'})`
    });
  }));

  app.post('/api/admin/broadcast/cancel', admin, h(async (req, res) => {
    const id = String(req.body?.jobId || '').trim();
    if (!id) throw new Biz('Broadcast jobId required');
    const jobs = await readSettingJson(SETTINGS_JOBS_KEY, []);
    const next = jobs.filter(j => j.id !== id || j.status === 'SENDING');
    if (next.length === jobs.length) throw new Biz('Scheduled broadcast not found or already sending', 404);
    await writeSettingJson(SETTINGS_JOBS_KEY, next);
    alog(req, 'broadcast-cancel', id);
    res.json({ success: true, message: `Scheduled broadcast ${id} cancelled` });
  }));
}

module.exports = {
  registerBroadcastRoutes,
  resolveBroadcastConfig,
  isSafeHttpUrl,
  buildReplyMarkup,
  stripReplyMarkupCustomEmoji,
  parseImageDataUrl,
  formatTelegramHtml,
  stripCustomEmojiHtml,
  runRateLimitedPool
};
