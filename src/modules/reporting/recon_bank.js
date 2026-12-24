'use strict';

/**
 * Bank statement ↔ gateway payouts. Pure.
 *
 * A gateway pays a day's payments as one bank credit. The settlement files give each batch a UTR and an
 * amount, so a credit is matched to a batch by:
 *   1. UTR     the batch's UTR is in the particulars (GoKwik, which Easebuzz settles)
 *   2. AMOUNT  exact amount, from the right gateway, within days of the payout (Pine credits say only
 *              "AURACARAT PRIVATE LIMITED"); nothing is matched if two could be it
 *
 * Only gateway credits are kept. Every other line of the statement (customers, tax refunds) is read for
 * its date alone, to know which days the statement covers, and then dropped.
 */

const XLSX = require('xlsx');

const DAY = 86400000;
const PAISE = 0.05;
const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const text = (v) => String(v == null ? '' : v).trim();
const num = (v) => (typeof v === 'number' ? v : parseFloat(text(v).replace(/[,₹\s]/g, '')) || 0);
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

// Indian statements: 02/11/2026, 02-11-26, 02-Nov-2026. Excel may also hand over a serial number.
function bankDate(v) {
  if (typeof v === 'number' && v > 40000 && v < 80000) return new Date(Math.round((Math.floor(v) - 25569) * DAY));
  const m = /^(\d{1,2})[\/\-. ](\d{1,2}|[A-Za-z]{3})[A-Za-z]*[\/\-. ](\d{2,4})/.exec(text(v));
  if (!m) return null;
  const mo = /^\d/.test(m[2]) ? +m[2] : MONTHS.indexOf(m[2].toLowerCase()) + 1;
  const y = +m[3] < 100 ? 2000 + +m[3] : +m[3];
  return mo >= 1 && mo <= 12 && +m[1] >= 1 && +m[1] <= 31 ? new Date(Date.UTC(y, mo - 1, +m[1])) : null;
}

const sourceOf = (p) => (/easebuzz|gokwik/i.test(p) ? 'GoKwik' : /aura\s*cara?t|pine\s*labs/i.test(p) ? 'Pine Labs' : '');

// Finds the table wherever it starts, and reads either "Amount + Debit/Credit" or a separate credit column.
function parseStatement(buffer, csv) {
  const wb = csv ? XLSX.read(buffer.toString('utf8'), { type: 'string', raw: true }) : XLSX.read(buffer, { type: 'buffer' });
  const credits = [], days = [], seen = {};
  for (const n of wb.SheetNames) {
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, defval: '', raw: true });
    const h = rows.findIndex(r => r.some(c => /particular|narration|description|remark/i.test(text(c))) && r.some(c => /date/i.test(text(c))));
    if (h < 0) continue;
    const head = rows[h].map(text), col = (re, not) => head.findIndex(c => re.test(c) && !(not && not.test(c)));
    const cDate = col(/date/i, /value/i) >= 0 ? col(/date/i, /value/i) : col(/date/i), cText = col(/particular|narration|description|remark/i);
    const cSide = col(/debit\s*\/\s*credit|^(dr|cr)\s*\/\s*(cr|dr)|^type$/i), cCredit = col(/credit|deposit|\bcr\b/i, /debit|\bdr\b/i), cAmt = col(/amount/i, /credit|debit|deposit|withdraw/i);
    const cRef = col(/ref|chq|cheque|utr/i);
    for (const r of rows.slice(h + 1)) {
      const date = bankDate(r[cDate]);
      if (!date) continue;
      const amount = r2(cCredit >= 0 ? num(r[cCredit]) : cAmt >= 0 ? num(r[cAmt]) : 0);
      const credit = amount > 0 && (cCredit >= 0 || cSide < 0 || /^c/i.test(text(r[cSide])));
      days.push(date.getTime());
      const particulars = [text(r[cText]), cRef >= 0 && cRef !== cText ? text(r[cRef]) : ''].filter(Boolean).join(' ');
      if (!credit) continue;
      const base = `${date.toISOString().slice(0, 10)}|${amount.toFixed(2)}|${particulars.replace(/\s+/g, ' ').slice(0, 120)}`;
      seen[base] = (seen[base] || 0) + 1;            // two identical credits on one day are two credits
      credits.push({ key: `${base}|${seen[base]}`, date, amount, particulars, source: sourceOf(particulars) });
    }
  }
  return { credits, from: days.length ? new Date(Math.min(...days)) : null, to: days.length ? new Date(Math.max(...days)) : null };
}

// → { bank_credit, bank_span } for the store. `utrs`: batch UTRs in the same upload, so a credit that
// names one is kept whatever else its particulars say.
function loadBank(src, utrs = []) {
  const bank_credit = {}, bank_span = {};
  const names = [...new Set([...src.list('bank'), ...src.list('statement')])].filter(f => /\.(csv|xlsx?)$/i.test(f));
  for (const f of names) {
    const s = parseStatement(src.read(f), /\.csv$/i.test(f));
    if (!s.from) continue;
    const iso = (d) => d.toISOString().slice(0, 10);
    bank_span[`${iso(s.from)}_${iso(s.to)}`] = { date: s.from, settlDate: s.to };
    for (const { key, ...c } of s.credits) if (c.source || utrs.some(u => c.particulars.includes(u))) bank_credit[key] = c;
  }
  return { bank_credit, bank_span };
}

// batches: [{ utr, source, date, amount }] → Map(utr → { credit, by, diff }) and what is left over.
function matchBank(batches, credits) {
  const found = new Map(), used = new Set();
  const link = (b, c, by) => { found.set(b.utr, { credit: c, by, diff: r2(c.amount - b.amount) }); used.add(c); };
  for (const b of batches) {
    const c = b.utr.length >= 8 && credits.find(x => !used.has(x) && x.particulars.toUpperCase().includes(b.utr.toUpperCase()));
    if (c) link(b, c, 'UTR');
  }
  const open = batches.filter(b => !found.has(b.utr) && b.amount > 0);
  const fits = (b, c) => !used.has(c) && c.source === b.source && Math.abs(c.amount - b.amount) <= PAISE
    && b.date && c.date - b.date >= -DAY && c.date - b.date <= 5 * DAY;
  for (const b of open) {
    const mine = credits.filter(c => fits(b, c));
    if (mine.length === 1 && open.filter(o => !found.has(o.utr) && fits(o, mine[0])).length === 1) link(b, mine[0], 'Amount and date');
  }
  return { found, extra: credits.filter(c => !used.has(c)) };
}

const covered = (spans, d) => !!d && spans.some(s => s.date && s.settlDate && d >= s.date && d <= s.settlDate);

module.exports = { loadBank, matchBank, covered, bankDate, parseStatement };
