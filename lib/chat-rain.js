'use strict';

const CHAT_RETENTION_MS = 10 * 60 * 1000;
const MIN_RAIN_WINNERS = 10;
const MAX_RAIN_WINNERS = 20;
const DEFAULT_RAIN_DURATION_MIN = 10;
const DEFAULT_AUTO_RAIN_AMOUNT = 5;
const DEFAULT_AUTO_RAIN_WINNERS = 15;

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function validateRainInput({
  amountPerWinner,
  maxWinners = DEFAULT_AUTO_RAIN_WINNERS,
  durationMinutes = DEFAULT_RAIN_DURATION_MIN,
  note = ''
} = {}) {
  const amt = round2(amountPerWinner);
  if (!Number.isFinite(amt) || amt < 1 || amt > 500) {
    return { ok: false, error: 'Rain amount per winner must be between 1 and 500 ETB' };
  }

  const winners = parseInt(maxWinners, 10);
  if (!Number.isInteger(winners) || winners < MIN_RAIN_WINNERS || winners > MAX_RAIN_WINNERS) {
    return { ok: false, error: `Max winners must be between ${MIN_RAIN_WINNERS} and ${MAX_RAIN_WINNERS}` };
  }

  const dur = parseInt(durationMinutes, 10);
  const cleanDur = Number.isInteger(dur) ? Math.min(60, Math.max(2, dur)) : DEFAULT_RAIN_DURATION_MIN;

  const cleanNote = String(note || '')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, 120) || 'Free Bet Rain! Fast players win!';

  return {
    ok: true,
    data: {
      amountPerWinner: amt,
      maxWinners: winners,
      durationMinutes: cleanDur,
      note: cleanNote
    }
  };
}

function hourlyRainSlotKey(date = new Date()) {
  const eatMs = new Date(date).getTime() + 3 * 3600 * 1000;
  const d = new Date(eatMs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  const hr = String(d.getUTCHours()).padStart(2, '0');
  return `${y}-${m}-${day}-${hr}`;
}

function formatRainDrop(row, { userClaimed = false, nowMs = Date.now() } = {}) {
  if (!row) return null;
  const maxWinners = Math.max(1, Number(row.max_winners ?? row.maxWinners ?? DEFAULT_AUTO_RAIN_WINNERS));
  const claimedCount = Math.max(0, Number(row.claimed_count ?? row.claimedCount ?? 0));
  const remainingSlots = Math.max(0, maxWinners - claimedCount);
  const expiresMs = new Date(row.expires_at || row.expiresAt || 0).getTime();
  const isExpired = !Number.isFinite(expiresMs) || expiresMs <= nowMs;
  const isFull = remainingSlots <= 0;
  const activeFlag = row.status ? String(row.status).toUpperCase() === 'ACTIVE' : true;
  const isActive = activeFlag && !isExpired && !isFull;

  return {
    rainId: row.rain_id || row.rainId,
    amountPerWinner: round2(row.amount_per_winner ?? row.amountPerWinner),
    maxWinners,
    claimedCount,
    remainingSlots,
    note: String(row.note || 'Free Bet Rain! Fast players win!'),
    createdBy: String(row.created_by || row.createdBy || 'System'),
    createdAt: row.created_at || row.createdAt || new Date(),
    expiresAt: row.expires_at || row.expiresAt,
    isExpired,
    isFull,
    isActive,
    userClaimed: Boolean(userClaimed),
    canClaim: isActive && !userClaimed
  };
}

module.exports = {
  CHAT_RETENTION_MS,
  MIN_RAIN_WINNERS,
  MAX_RAIN_WINNERS,
  DEFAULT_RAIN_DURATION_MIN,
  DEFAULT_AUTO_RAIN_AMOUNT,
  DEFAULT_AUTO_RAIN_WINNERS,
  validateRainInput,
  hourlyRainSlotKey,
  formatRainDrop
};
