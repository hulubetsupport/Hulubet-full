'use strict';

function extractPaymentRef(input) {
  const t = String(input || '').trim();
  let m = t.match(/\b(FT[A-Z0-9]{8,15})\b/i);
  if (m) return { type: 'ft', ref: m[1].toUpperCase() };
  m = t.match(/\b(v2-[A-Za-z0-9_-]{6,})/i);
  if (m) return { type: 'v2', ref: 'v2-' + m[1].replace(/^v2-/i, '') }; // v2 is case-sensitive: never change its case
  m = t.match(/receipt\/([A-Z0-9]{8,14})\b/i)
   || t.match(/transaction\s*(?:number|no|id)\s*(?:is)?[\s:]*([A-Z0-9]{10,12})\b/i);
  if (m) return { type: 'tb', ref: m[1].toUpperCase() };
  if (/^[A-Za-z0-9]{8,14}$/.test(t)) return { type: 'tb', ref: t.toUpperCase() };
  return null; // show: "Reference not found. Paste the reference, link, or full SMS."
}

module.exports = { extractPaymentRef };
