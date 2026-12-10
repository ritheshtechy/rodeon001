// Pure parsing helpers: UPI / Bharat QR payloads, payment-screenshot OCR text, document OCR text.

// ---------- UPI QR ----------
export function parseQR(raw) {
  const text = String(raw || '').trim();
  if (/^upi:\/\//i.test(text)) return parseUpiUri(text);
  if (/^000201/.test(text)) return parseEmv(text);
  return { ok: false, error: 'This QR is not a UPI payment code.', raw: text };
}

function parseUpiUri(text) {
  let q = text.replace(/^upi:\/\/[a-z]*\??/i, '');
  const p = {};
  for (const part of q.split('&')) {
    if (!part) continue;
    const i = part.indexOf('=');
    const k = (i < 0 ? part : part.slice(0, i)).toLowerCase();
    let v = i < 0 ? '' : part.slice(i + 1);
    try { v = decodeURIComponent(v.replace(/\+/g, ' ')); } catch { /* keep raw */ }
    p[k] = v.trim();
  }
  if (!p.pa || !p.pa.includes('@')) return { ok: false, error: 'The UPI code has no valid payee UPI ID.', raw: text };
  const amount = p.am ? parseFloat(p.am) : null;
  return {
    ok: true, format: 'UPI', raw: text,
    upiId: p.pa, name: p.pn || '', amount: Number.isFinite(amount) && amount > 0 ? amount : null,
    currency: p.cu || 'INR', note: p.tn || '', mcc: p.mc || '', ref: p.tr || '',
    qrType: Number.isFinite(amount) && amount > 0 ? 'A' : 'B',
  };
}

function tlv(s) {
  const out = {}; let i = 0;
  while (i + 4 <= s.length) {
    const tag = s.slice(i, i + 2), len = parseInt(s.slice(i + 2, i + 4), 10);
    if (!Number.isFinite(len)) break;
    out[tag] = s.slice(i + 4, i + 4 + len); i += 4 + len;
  }
  return out;
}

function parseEmv(text) {
  const t = tlv(text);
  let upiId = '';
  for (let n = 26; n <= 51; n++) {
    const v = t[String(n)];
    if (!v) continue;
    const sub = tlv(v);
    const hit = Object.values(sub).find(x => /^[\w.\-]+@[\w.\-]+$/.test(x));
    if (hit) { upiId = hit; break; }
  }
  const amount = t['54'] ? parseFloat(t['54']) : null;
  if (!t['59'] && !upiId) return { ok: false, error: 'Could not read merchant details from this Bharat QR.', raw: text };
  return {
    ok: true, format: 'Bharat QR', raw: text, upiId, name: t['59'] || '', city: t['60'] || '',
    amount: Number.isFinite(amount) && amount > 0 ? amount : null, currency: 'INR', mcc: t['52'] || '', note: '', ref: '',
    qrType: Number.isFinite(amount) && amount > 0 ? 'A' : 'B',
  };
}

export function upiLink({ upiId, name, amount, note }) {
  const e = v => encodeURIComponent(v).replace(/%40/g, '@');
  const p = [['pa', upiId], ['pn', name], ['am', amount ? Number(amount).toFixed(2) : ''], ['cu', 'INR'], ['tn', note || 'Fuel']];
  return 'upi://pay?' + p.filter(x => x[1]).map(([k, v]) => `${k}=${e(v)}`).join('&');
}

// ---------- Dates ----------
const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, sept: 8, oct: 9, nov: 10, dec: 11 };
const pad = n => String(n).padStart(2, '0');
const fixYear = y => (y < 100 ? 2000 + y : y);
const iso = (y, m, d) => (m >= 0 && m < 12 && d >= 1 && d <= 31 && y > 1950 && y < 2100 ? `${y}-${pad(m + 1)}-${pad(d)}` : null);

export function findDates(text) {
  const found = [];
  const s = String(text);
  let m;
  const re1 = /\b(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})\b/g; // dd/mm/yyyy (Indian order)
  while ((m = re1.exec(s))) { const v = iso(fixYear(+m[3]), +m[2] - 1, +m[1]); if (v) found.push({ v, i: m.index }); }
  const re2 = /\b(\d{1,2})(?:st|nd|rd|th)?[\s\-.,]*(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*[\s\-.,]*(\d{2,4})\b/gi;
  while ((m = re2.exec(s))) { const v = iso(fixYear(+m[3]), MONTHS[m[2].toLowerCase()], +m[1]); if (v) found.push({ v, i: m.index }); }
  const re3 = /\b(jan|feb|mar|apr|may|jun|jul|aug|sept?|oct|nov|dec)[a-z]*[\s.]+(\d{1,2}),?\s+(\d{4})\b/gi;
  while ((m = re3.exec(s))) { const v = iso(+m[3], MONTHS[m[1].toLowerCase()], +m[2]); if (v) found.push({ v, i: m.index }); }
  const re4 = /\b(\d{4})-(\d{2})-(\d{2})\b/g;
  while ((m = re4.exec(s))) { const v = iso(+m[1], +m[2] - 1, +m[3]); if (v) found.push({ v, i: m.index }); }
  return found.sort((a, b) => a.i - b.i);
}

// ---------- Payment screenshot OCR ----------
const APPS = [['Google Pay', /google\s*pay|\bg\s?pay\b/i], ['PhonePe', /phone\s*pe/i], ['Paytm', /paytm/i], ['BHIM', /\bbhim\b/i], ['Amazon Pay', /amazon\s*pay/i], ['CRED', /\bcred\b/i], ['WhatsApp Pay', /whatsapp/i], ['Navi', /\bnavi\b/i], ['SuperMoney', /super\.?money/i]];

export function parsePaymentText(text) {
  const t = String(text || '').replace(/\r/g, '');
  const lines = t.split('\n').map(l => l.trim()).filter(Boolean);
  const r = { amount: null, merchant: '', upiId: '', date: '', time: '', utr: '', app: '', status: '' };

  // Amount: rupee symbol (OCR often misreads ₹ as "%", "X", "F", "z", "R" or "Rs")
  const amtRe = /(?:₹|rs\.?|inr|%|\bz|\bx|\bf)\s*([0-9]{1,3}(?:,[0-9]{2,3})*(?:\.[0-9]{1,2})?|[0-9]+(?:\.[0-9]{1,2})?)\b/i;
  for (const l of lines) {
    const m = l.match(amtRe);
    if (m) { const v = parseFloat(m[1].replace(/,/g, '')); if (v > 0 && v < 1e6) { r.amount = v; break; } }
  }
  if (r.amount == null) {
    const lone = lines.find(l => /^[0-9]{1,3}(?:,[0-9]{2,3})*(?:\.[0-9]{2})?$/.test(l) || /^[0-9]{2,6}(?:\.[0-9]{2})?$/.test(l));
    if (lone) r.amount = parseFloat(lone.replace(/,/g, ''));
  }

  // UTR / reference
  const refRe = /(?:utr|upi\s*ref(?:erence)?\.?\s*(?:no|number|id)?|upi\s*transaction\s*id|ref(?:erence)?\.?\s*(?:no|number|id)|transaction\s*id|txn\s*id)\s*[:.#\-]?\s*([A-Z0-9]{8,30})/i;
  const rm = t.replace(/\n/g, ' ').match(refRe);
  if (rm) r.utr = rm[1];
  else { const d12 = t.match(/\b\d{12}\b/); if (d12) r.utr = d12[0]; }

  const vpa = t.match(/\b[\w.\-]{2,}@[a-z][a-z0-9]{1,}\b/i);
  if (vpa) r.upiId = vpa[0];

  // Merchant: "Paid to X", "To X", "To: X"
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(?:paid\s+to|payment\s+to|sent\s+to|to)\s*[:\-]?\s*(.*)$/i);
    if (m) {
      let name = m[1] || lines[i + 1] || '';
      name = name.replace(/[\w.\-]+@[\w.\-]+/, '').replace(/[^A-Za-z0-9 &.'\-]/g, '').trim();
      if (name.length >= 2) { r.merchant = name.slice(0, 60); break; }
    }
  }

  const ds = findDates(t); if (ds.length) r.date = ds[0].v;
  const tm = t.match(/\b(\d{1,2})[:.](\d{2})\s*(am|pm)\b/i) || t.match(/\b([01]?\d|2[0-3]):([0-5]\d)\b/);
  if (tm) { let h = +tm[1]; const ap = (tm[3] || '').toLowerCase(); if (ap === 'pm' && h < 12) h += 12; if (ap === 'am' && h === 12) h = 0; if (h < 24) r.time = `${pad(h)}:${tm[2]}`; }

  for (const [name, re] of APPS) if (re.test(t)) { r.app = name; break; }
  const st = t.match(/\b(payment\s+successful|successful|success|completed|paid|failed|declined|pending|processing)\b/i);
  if (st) {
    const s = st[1].toLowerCase();
    r.status = /fail|declin/.test(s) ? 'Failed' : /pend|process/.test(s) ? 'Pending' : 'Successful';
  }
  return r;
}

// ---------- Document OCR ----------
export function parseDocumentText(text, type) {
  const t = String(text || '').replace(/\r/g, '');
  const flat = t.replace(/\n/g, ' ');
  const r = { number: '', holder: '', regNo: '', issueDate: '', expiryDate: '', authority: '', policy: '' };
  const reg = flat.match(/\b([A-Z]{2})[\s\-]?(\d{1,2})[\s\-]?([A-Z]{1,3})[\s\-]?(\d{4})\b/);
  if (reg) r.regNo = `${reg[1]}${reg[2].padStart(2, '0')}${reg[3]}${reg[4]}`;
  const dl = flat.match(/\b([A-Z]{2})[\s\-]?(\d{2})[\s\-]?((?:19|20)\d{2})[\s\-]?(\d{7})\b/);
  const pol = flat.match(/policy\s*(?:no|number|#)?\.?\s*[:\-]?\s*([A-Z0-9][A-Z0-9\/\-]{5,})/i);
  const cert = flat.match(/(?:certificate|cert\.?|puc|pucc)\s*(?:sl\.?\s*)?(?:no|number)\.?\s*[:\-]?\s*([A-Z0-9][A-Z0-9\/\-]{4,})/i);
  if (type === 'DL' && dl) r.number = `${dl[1]}${dl[2]}${dl[3]}${dl[4]}`;
  else if (type === 'Insurance' && pol) r.number = pol[1];
  else if (type === 'PUC' && cert) r.number = cert[1];
  else if (type === 'RC') r.number = r.regNo;
  else r.number = (dl && `${dl[1]}${dl[2]}${dl[3]}${dl[4]}`) || (pol && pol[1]) || (cert && cert[1]) || '';
  if (pol) r.policy = pol[1];
  const holder = t.match(/(?:^|\n)\s*(?:name|holder'?s?\s*name|insured(?:\s*name)?|owner(?:'s)?\s*name|proposer)\s*[:\-]?\s*([A-Za-z][A-Za-z .]{2,40})/i);
  if (holder) r.holder = holder[1].trim();
  const auth = flat.match(/\b(RTO[\w ,.\-]{0,30}|Regional Transport Office[\w ,.\-]{0,30}|Transport Department[\w ,.\-]{0,20})/) ||
    flat.match(/\b((?:[a-z]+\s){1,3}(?:general\s)?insurance(?:\sco(?:mpany)?\.?)?(?:\sltd\.?|\slimited)?)/i);
  if (auth) r.authority = auth[1].trim();

  const dates = findDates(t);
  // Expiry: date nearest after a "valid till / expiry / to" keyword, otherwise the latest date found.
  const kw = /(valid\s*(?:till|upto|up\s*to|until|to)|expir\w*|validity|period\s*of\s*insurance.*?to|\bto\b|non[\s\-]?transport.*?)/ig;
  let best = null, m;
  while ((m = kw.exec(t))) { const end = m.index + m[0].length; const d = dates.find(x => x.i >= end - 1 && x.i - end < 40); if (d && (!best || d.v > best)) best = d.v; }
  const sorted = [...dates].map(d => d.v).sort();
  r.expiryDate = best || sorted[sorted.length - 1] || '';
  const iss = t.match(/(?:date\s*of\s*issue|issue\s*date|issued\s*on|doi|from|registration\s*date|reg\.?\s*date)/i);
  if (iss) { const d = dates.find(x => x.i >= iss.index && x.i - iss.index < 60); if (d) r.issueDate = d.v; }
  if (!r.issueDate && sorted.length > 1) r.issueDate = sorted.find(v => v < r.expiryDate) || '';
  return r;
}
