const crypto = require('crypto');

const DEFAULT_CHAT_SENDER_PRESETS = [
  'HuluBet Official',
  'VIP Host',
  'Support',
  'Abebe B.',
  'Dawit K.'
];

function sanitizeChatSenderName(raw) {
  const clean = String(raw || '')
    .replace(/[\u0000-\u001F\u007F<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 48);
  if (clean.length < 2) {
    return { ok: false, value: '', error: 'Chat sender name must be at least 2 characters' };
  }
  return { ok: true, value: clean };
}

function sanitizeChatMessage(raw) {
  const clean = String(raw || '')
    .replace(/[\r\n\t\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
  if (!clean) {
    return { ok: false, value: '', error: 'Enter a message' };
  }
  return { ok: true, value: clean };
}

function sanitizeChatPresets(input) {
  let list = [];
  if (Array.isArray(input)) {
    list = input;
  } else if (typeof input === 'string') {
    try {
      const parsed = JSON.parse(input);
      if (Array.isArray(parsed)) list = parsed;
    } catch (_) {
      list = input.split(/[\r\n,]+/);
    }
  }
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const res = sanitizeChatSenderName(item);
    if (!res.ok) continue;
    const key = res.value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(res.value);
    if (out.length >= 15) break;
  }
  return out.length ? out : DEFAULT_CHAT_SENDER_PRESETS.slice();
}

function makeAdminChatUserId(senderName) {
  const res = sanitizeChatSenderName(senderName);
  const label = res.ok ? res.value : 'Admin';
  const digest = crypto.createHash('sha1').update(label.toLowerCase()).digest('hex').slice(0, 10);
  return `adm_${digest}`;
}

module.exports = {
  DEFAULT_CHAT_SENDER_PRESETS,
  sanitizeChatSenderName,
  sanitizeChatMessage,
  sanitizeChatPresets,
  makeAdminChatUserId
};
