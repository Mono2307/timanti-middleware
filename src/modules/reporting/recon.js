'use strict';

const fs   = require('fs');
const path = require('path');
const { parse: csvParse } = require('csv-parse/sync');
const XLSX = require('xlsx');
const { matchAll, paidBy, offGateway, r2 } = require('./recon_match');
const { loadBank, matchBank, covered } = require('./recon_bank');
const { checkFee, feeSummary } = require('./recon_fees');
const { piecesText } = require('./order_refunds');

// ── Date helpers ───────────────────────────────────────────────────────────────

function parsePineDate(s) {
  // "25/04/2026 08:32:10 PM"  or  "10/05/2026 08:04:38 PM"
  s = (s || '').trim();
  const m = s.match(/(\d{2})\/(\d{2})\/(\d{4})/);
  return m ? new Date(`${m[3]}-${m[2]}-${m[1]}T00:00:00Z`) : null;
}

function parseMPRDate(v) {
  // "25-Apr-26"
  const months = {Jan:1,Feb:2,Mar:3,Apr:4,May:5,Jun:6,Jul:7,Aug:8,Sep:9,Oct:10,Nov:11,Dec:12};
  const m = String(v || '').match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2})$/);
  if (!m) return null;
  const mo = String(months[m[2]] || 1).padStart(2,'0');
  return new Date(`${2000+parseInt(m[3])}-${mo}-${m[1].padStart(2,'0')}T00:00:00Z`);
}

function parseGKDate(s) {
  s = (s || '').trim();
  // "30-04-2026 17:53"
  let m = s.match(/^(\d{2})-(\d{2})-(\d{4})/);
  if (m) return new Date(`${m[3]}-${m[2]}-${m[1]}T00:00:00Z`);
  // "7/5/2026 02:28 PM"  (M/D/YYYY — May GoKwik format)
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (m) return new Date(`${m[3]}-${m[2].padStart(2,'0')}-${m[1].padStart(2,'0')}T00:00:00Z`);
  return null;
}

// Minutes since the epoch, wall clock, from "05/11/2026 05:24:21 PM", "5/11/2026 05:27 PM" or "30-04-2026 17:53".
function clock(date, s) {
  const m = /(\d{1,2}):(\d{2})(?::\d{2})?\s*([AP]M)?/i.exec(String(s || '').replace(/^\S+\s/, ''));
  if (!date || !m) return null;
  let h = +m[1];
  if (m[3]) h = (h % 12) + (/pm/i.test(m[3]) ? 12 : 0);
  return date.getTime() / 60000 + h * 60 + +m[2];
}

function fmtDate(d) { return d ? d.toISOString().slice(0,10) : ''; }
// ── String helpers ─────────────────────────────────────────────────────────────

function stripApos(s) { return (s || '').replace(/^'+/, '').trim(); }

function parseBillInvoice(raw) {
  const s = stripApos(raw);
  // "#D289-1792…" when pushed from the draft screen, "SHOP-D289-1792…" from the older push.
  const m = s.match(/(?:^SHOP-|#)([A-Z]\d+)/i);
  return m ? '#' + m[1].toUpperCase() : '';
}

function normPlatformRef(s) {
  s = (s || '').trim();
  if (!s || /^GKMREF/i.test(s) || /^KWIK/i.test(s)) return '';
  if (s.startsWith('#')) return s;
  if (/^D\d+$/i.test(s)) return '#' + s.toUpperCase();
  // A link made from our draft screen: "<draft id>-<milliseconds>" (integrations/gokwik).
  const own = /^(\d{9,})-\d{12,}$/.exec(s);
  if (own) return `id:${own[1]}`;
  return '';
}

function isTest(amount, orderNumber) {
  return amount < 2 || /TEST/i.test(orderNumber || '');
}

// ── File sources ───────────────────────────────────────────────────────────────
// Recon inputs used to be read straight off the container filesystem, which meant the
// monthly CSVs were baked into the Docker image and refreshing them required a rebuild
// and a deploy. The loaders now go through a source with list()/read(), so the exact
// same matcher runs over files posted to the API. diskSource keeps the old behaviour as
// a fallback; memorySource is what POST /api/recon uses.

function diskSource(dir) {
  return {
    list: (keyword) => fs.readdirSync(dir)
      .filter(f => f.toLowerCase().includes(keyword.toLowerCase()))
      .sort(),
    read: (fname) => fs.readFileSync(path.join(dir, fname)),
  };
}

// files: [{ name, buffer }] or [{ name, contentBase64 }]
function memorySource(files) {
  const map = new Map();
  for (const f of (files || [])) {
    if (!f || !f.name) continue;
    const buf = Buffer.isBuffer(f.buffer) ? f.buffer
      : Buffer.from(f.contentBase64 || f.content || '', f.buffer ? undefined : 'base64');
    map.set(f.name, buf);
  }
  return {
    list: (keyword) => [...map.keys()]
      .filter(n => n.toLowerCase().includes(keyword.toLowerCase()))
      .sort(),
    read: (fname) => map.get(fname),
  };
}

const readCsv = (src, fname) => csvParse(src.read(fname).toString('utf8'),
  { columns: true, skip_empty_lines: true, relax_quotes: true });

// ── Pine Labs parsers ──────────────────────────────────────────────────────────

function loadPineTxns(src) {
  const files = src.list('all transactions').filter(f => f.endsWith('.csv'));
  const seen = new Set();
  const txns = [];
  for (const fname of files) {
    const rows = readCsv(src, fname);
    for (const r of rows) {
      if ((r['Txn Status'] || '').toLowerCase() !== 'success') continue;
      const amount = parseFloat(r['Amount'] || '0');
      if (isTest(amount)) continue;
      const txnId = stripApos(r['Transaction ID'] || '');
      if (seen.has(txnId)) continue;
      seen.add(txnId);
      const reversal = /refund|void|reversal/i.test(r['Type'] || '');
      const cpm = r['Customer Payment Mode ID'] || '';
      const last4 = cpm.includes('****') ? cpm.replace(/'+/g,'').split('****').pop() : '';
      txns.push({
        source:      'Pine Labs',
        txnId,
        date:        parsePineDate(r['Date'] || ''),
        at:          clock(parsePineDate(r['Date'] || ''), r['Date']),
        settlDate:   null,
        amount,
        fee:         0,
        netPaid:     0,
        utr:         '',
        paymentMode: (r['Payment Mode'] || '').toUpperCase(),
        name:        (r['Name'] || '').trim(),
        vpa:         stripApos(cpm),
        cardLast4:   last4,
        billInvoice: parseBillInvoice(r['Bill Invoice'] || ''),
        reversal,
      });
    }
  }
  return txns;
}

// Swipes that did not go through. Never money, but they say what the bill was: a customer whose
// Rs75,456 is refused and who then pays 50,456 + 25,000 has paid one bill in two parts.
function loadPineAttempts(src) {
  const out = {};
  for (const fname of src.list('all transactions').filter(f => f.endsWith('.csv'))) for (const r of readCsv(src, fname)) {
    const amount = parseFloat(r['Amount'] || '0'), id = stripApos(r['Transaction ID'] || '');
    if (!id || (r['Txn Status'] || '').toLowerCase() === 'success' || !/^sale$/i.test(r['Type'] || '') || isTest(amount)) continue;
    const date = parsePineDate(r['Date'] || '');
    out[id] = { id, amount, date, at: clock(date, r['Date']) };
  }
  return out;
}

function loadMPR(src) {
  const files = src.list('mpr').filter(f => f.endsWith('.xlsx'));
  const byId = {};
  for (const fname of files) {
    // Parsed from a buffer, so no temp-copy dance and no OneDrive lock to dodge.
    const wb = XLSX.read(src.read(fname), { type: 'buffer', cellDates: false });
    const ws = wb.Sheets['Trxn details'];
    if (!ws) continue;
    const all = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
    // Row 0 = section labels, Row 1 = column names
    const hdrs = all[1] || [];
    const col = name => hdrs.indexOf(name);
    for (const r of all.slice(2)) {
      if (r[col('Trxn type')] !== 'SALE') continue;
      const tid = String(r[col('Transaction Id')] || '').trim();
      if (!tid || byId[tid]) continue;
      const pan = String(r[col('Card Pan Number')] || '').replace(/\*/g, '');
      byId[tid] = {
        fee:       parseFloat(r[col('Total Fee (including Taxes)')] || '0'),
        netPaid:   parseFloat(r[col('Paid to Merchant A/c')] || '0'),
        utr:       String(r[col('UTR No')] || '').trim(),
        settlDate: parseMPRDate(r[col('Settlement Date')]),
        // Extra fields to reconstruct a settlement-only transaction (a SALE that
        // settled here but is missing from the "All transactions" export).
        txnDate:    parseMPRDate(r[col('Txn Date')]),
        gross:      parseFloat(r[col('Gross Txn Amount')] || '0'),
        instrument: String(r[col('Instrument Type')] || '').trim(),
        cardLast4:  pan ? pan.slice(-4) : '',
        vpa:        String(r[col('Payer VPA')] || '').trim(),
        network:    String(r[col('Card network')] || '').trim(),
        category:   String(r[col('Card Category')] || '').trim(),
        region:     String(r[col('Foreign/ Domestic')] || '').trim(),
      };
    }
  }
  return byId;
}

// ── GoKwik parsers ────────────────────────────────────────────────────────────

function loadGKTxns(src) {
  const files = src.list('transaction-report').filter(f => f.endsWith('.csv'));
  const seen = new Set();
  const txns = [];
  for (const fname of files) {
    const rows = readCsv(src, fname);
    for (const r of rows) {
      // A payment that was later refunded still arrived; the refund is its own settlement row.
      if (!/^(success|refunded|partially[_ ]refunded)$/i.test((r['Status'] || '').trim())) continue;
      const amount = parseFloat(r['Amount'] || '0');
      const orderNum = r['Order Number'] || '';
      if (isTest(amount, orderNum)) continue;
      const pid = (r['Payment ID'] || '').trim();
      if (seen.has(pid)) continue;
      seen.add(pid);
      // Draft refs sit in Order Number (D41, D72…); Shopify order refs (#1028) sit in Platform order number
      const ref = normPlatformRef(orderNum) || normPlatformRef(r['Platform order number'] || '');
      txns.push({
        source:          'GoKwik',
        paymentId:       pid,
        platformOrderNum: ref,
        date:            parseGKDate(r['Created At'] || ''),
        at:              clock(parseGKDate(r['Created At'] || ''), r['Created At']),
        amount,
        fee:             0,
        netPaid:         0,
        settlDate:       null,
        utr:             '',
        paymentMode:     (r['Payment Mode'] || '').toUpperCase(),
        vpa:             (r['Payer vpa'] || '').trim(),
        cardLast4:       (r['Card Last 4 Digits'] || '').trim(),
        platformOrderId: '',
      });
    }
  }
  return txns;
}

function loadGKSettlement(src) {
  const files = src.list('settlement_v2').filter(f => f.endsWith('.csv'));
  const byPid = {};
  for (const fname of files) {
    const rows = readCsv(src, fname);
    for (const r of rows) {
      if ((r['Transaction Type'] || '').toLowerCase() !== 'payment') continue;
      const pid = (r['Payment Id'] || '').trim();
      if (!pid || byPid[pid]) continue;
      byPid[pid] = {
        platformOrderId: normPlatformRef(r['Platform Order Id'] || ''),
        fee:             parseFloat(r['Fee'] || '0') + parseFloat(r['Tax'] || '0'),
        netPaid:         parseFloat(r['Credit'] || '0'),
        utr:             (r['Settlement UTR'] || '').trim(),
        settlDate:       parseGKDate(r['Settlement Date'] || ''),
        instrument:      (r['Payment Method'] || r['Payment Mode'] || '').trim(),
        network:         (r['Card Network'] || '').trim(),
      };
    }
  }
  return byPid;
}

// ── Refunds and payouts, as the gateways report them ──────────────────────────
// A refund never appears as a transaction in either gateway's sales rows. Pine takes it out of a
// later payout and lists it on the MPR's "Recovery adjustment report" tab, naming the original
// payment. GoKwik writes a "Refund" row in the settlement report whose Order Id is that payment.
// Neither was read before, so a payout reduced by a refund looked like money missing.

function sheetTable(ws, mustHave) {
  if (!ws) return [];
  const all = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });
  const h = all.findIndex(r => r.includes(mustHave));
  if (h < 0) return [];
  return all.slice(h + 1).filter(r => r.some(v => v !== ''))
    .map(r => Object.fromEntries(all[h].map((k, i) => [String(k).trim(), r[i]]).filter(([k]) => k)));
}

const text = (v) => String(v == null ? '' : v).trim();
const money = (v) => r2(parseFloat(String(v == null ? '' : v).replace(/,/g, '')) || 0);

function loadPineSettlementExtras(src) {
  const refunds = {}, payouts = {};
  for (const fname of src.list('mpr').filter(f => f.endsWith('.xlsx'))) {
    const wb = XLSX.read(src.read(fname), { type: 'buffer', cellDates: false });
    for (const r of sheetTable(wb.Sheets['Recovery adjustment report'], 'Adjustment Type')) {
      const parentId = text(r['Parent Txn Id']);
      const amount = money(r['Adjusted Amount']) || money(r['Total Amount']);
      if (!amount) continue;
      const credit = /^cr/i.test(text(r['CR/DR']));
      const key = `PINE-${text(r['Adjustment Type']) || 'ADJ'}-${text(r['Reference Id']) || parentId}-${text(r['Adjustment Date'])}`;
      refunds[key] = {
        source: 'Pine Labs', id: key, parentId, amount: credit ? -amount : amount,
        kind: text(r['Adjustment Type']).toUpperCase() || 'ADJUSTMENT',
        date: parseMPRDate(r['Adjustment Date']) || parseMPRDate(r['Raised Date']),
        utr: text(r['UTR No.']),
      };
    }
    for (const r of sheetTable(wb.Sheets['Summary report'], 'UTR No.')) {
      const utr = text(r['UTR No.']);
      if (!utr) continue;
      const deductions = ['Loan Recovery', 'ChargeBack Recovery', 'AR Recovery', 'Other Recoveries', 'Risk Hold',
        'Bank Holiday Settlement Fee (incl Tax)', 'Same Day  Settlement Fee (incl Tax)', 'On Demand Settlement Fee (incl Tax)']
        .reduce((n, k) => n + money(r[k]), 0) - money(r['Risk Release']);
      payouts[utr] = { source: 'Pine Labs', utr, total: money(r['Total']), refund: money(r['Refund']),
        other: r2(deductions), paid: money(r['UTR amount']) || money(r['Final payout to ME A/C']), date: parseMPRDate(r['Payout Date']) };
    }
  }
  return { refunds, payouts };
}

function loadGKRefunds(src) {
  const out = {};
  for (const fname of src.list('settlement_v2').filter(f => f.endsWith('.csv'))) {
    for (const r of readCsv(src, fname)) {
      const type = text(r['Transaction Type']);
      if (!type || /^payment$/i.test(type)) continue;
      const debit = money(r['Debit']), credit = money(r['Credit']);
      const amount = debit || -credit;
      const id = text(r['Payment Id']);
      if (!amount || !id) continue;
      out[id] = {
        source: 'GoKwik', id, amount, kind: type.toUpperCase(),
        parentId: /^KWIK/i.test(text(r['Order Id'])) ? text(r['Order Id']) : '',
        ref: normPlatformRef(r['Platform Order Id'] || ''),
        date: parseGKDate(r['Settlement Date'] || '') || parseGKDate(r['Transaction Date'] || ''),
        utr: text(r['Settlement UTR']),
      };
    }
  }
  return out;
}

// Everything the uploaded files say, keyed so it can be stored and merged: { kind: { key: record } }.
const KINDS = ['pine_try', 'pine_txn', 'pine_settle', 'pine_refund', 'pine_payout', 'gk_txn', 'gk_settle', 'gk_refund', 'bank_credit', 'bank_span'];

function parseFiles(src) {
  const by = (rows, k) => Object.fromEntries(rows.map(r => [r[k], r]));
  const extras = loadPineSettlementExtras(src), gkSettle = loadGKSettlement(src);
  return {
    ...loadBank(src, Object.values(gkSettle).map(m => m.utr).concat(Object.keys(extras.payouts)).filter(u => u.length >= 8)),
    pine_try: loadPineAttempts(src), pine_txn: by(loadPineTxns(src), 'txnId'), pine_settle: loadMPR(src),
    pine_refund: extras.refunds, pine_payout: extras.payouts,
    gk_txn: by(loadGKTxns(src), 'paymentId'), gk_settle: gkSettle, gk_refund: loadGKRefunds(src),
  };
}

const DATE_KEYS = ['date', 'settlDate', 'txnDate'];
const revive = (rec) => {
  const o = { ...rec };
  for (const k of DATE_KEYS) if (typeof o[k] === 'string') { const d = new Date(o[k]); o[k] = isNaN(d) ? null : d; }
  return o;
};

// What the store remembers, overlaid with what the files say now. Records are looked up by their
// gateway id, so sending a month again restates it and can never count it twice.
function mergeData(stored, fresh) {
  const out = {};
  for (const k of KINDS) {
    out[k] = {};
    for (const [key, rec] of Object.entries((stored && stored[k]) || {})) out[k][key] = revive(rec);
    Object.assign(out[k], fresh[k] || {});
  }
  return out;
}

// ── Payments and refunds, one list each ──────────────────────────────────────
function buildTransactions(data) {
  const txns = [];
  const terminalReversals = [];
  const settle = (t, m) => ({ ...t, fee: m ? m.fee : 0, netPaid: m ? m.netPaid : 0, settlDate: m ? m.settlDate : null, utr: m ? m.utr : '',
    feeCheck: m && m.utr ? checkFee({ source: t.source, amount: t.amount, fee: m.fee, date: t.date || m.txnDate, instrument: m.instrument, network: m.network || '', category: m.category || '', region: m.region || '' }) : null });
  for (const [id, t] of Object.entries(data.pine_txn)) {
    if (t.reversal) { terminalReversals.push(t); continue; }
    txns.push({ ...settle(t, data.pine_settle[id]), id, ref: t.billInvoice || '', isTest: /\btest card\b/i.test(t.name || '') });
  }
  // A sale that settled but is missing from the transactions export is still collected money.
  for (const [id, m] of Object.entries(data.pine_settle)) {
    if (data.pine_txn[id]) continue;
    const amount = m.gross || r2(m.netPaid + m.fee);
    if (isTest(amount)) continue;
    txns.push({ ...settle({ source: 'Pine Labs', amount, date: m.txnDate }, m), id, txnId: id, paymentMode: (m.instrument || 'CARD').toUpperCase(), name: '', vpa: m.vpa || '', cardLast4: m.cardLast4 || '', ref: '' });
  }
  for (const [id, t] of Object.entries(data.gk_txn)) {
    const m = data.gk_settle[id];
    txns.push({ ...settle(t, m), id, ref: (m && m.platformOrderId) || t.platformOrderNum || '' });
  }
  const refunds = [...Object.values(data.pine_refund), ...Object.values(data.gk_refund)];
  // A refund keyed on the terminal shows up again on the payout. Keep the terminal row only until then.
  for (const t of terminalReversals) {
    if (refunds.some(r => r.source === 'Pine Labs' && Math.abs(r.amount - t.amount) <= 1 && t.date && r.date
      && r.date - t.date >= -86400000 && r.date - t.date <= 20 * 86400000)) continue;
    refunds.push({ source: 'Pine Labs', id: t.txnId, parentId: '', amount: t.amount, kind: 'REFUND', date: t.date, utr: '', ref: t.billInvoice || '' });
  }
  txns.sort((a, b) => (b.date || 0) - (a.date || 0) || String(a.id).localeCompare(String(b.id)));
  return { txns, refunds };
}

// ── Documents: orders and paid drafts, from the live Sales report rows ────────
const cleanName = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const asDate = (v) => { if (!v) return null; const d = new Date(String(v).slice(0, 10) + 'T00:00:00Z'); return isNaN(d) ? null : d; };

function docsFromSales(rows, { ledger = [], ignore = [], archived = [] } = {}) {
  const skip = new Set(ignore.map(cleanName).filter(Boolean));
  const docs = new Map(), ignored = new Set(), superseded = new Set();
  for (const r of rows) {
    const ref = r.order_name || r.draft_name;
    if (!ref) continue;
    if (r.order_name && r.draft_name) superseded.add(r.draft_name);
    if (skip.has(cleanName(r.customer))) { ignored.add(ref); if (r.draft_name) ignored.add(r.draft_name); continue; }
    let d = docs.get(ref);
    if (!d) {
      const m = r._meta || {};
      d = { ref, type: r.order_name ? 'order' : 'draft', draftRef: r.order_name ? r.draft_name || '' : '', draftId: m.draftId || '', customer: r.customer || '',
        date: asDate(m.createdAt), draftDate: asDate(m.draftCreatedAt),
        paid: money(r.amount_paid), net: money(r.net_to_collect), mode: r.payment_mode || '',
        legs: (m.legs || []).filter(l => l.type !== 'cad_advance' || !offGateway(l.mode)).map(l => ({ slot: l.slot, value: r2(l.value), mode: l.mode || '', date: asDate(l.date) })),
        refunds: (m.refunds || []).map(l => ({ value: r2(l.value), mode: l.mode || '', date: asDate(l.date), utr: l.ref || '',
          pieces: l.items ? piecesText(l) : '', recordedIn: l.recordedIn || '', shopifyOnly: !!l.shopifyOnly })),
        total: 0, taxable: 0, igst: 0, sgst: 0, cgst: 0, shippingState: r.shipping_state || '', serial: r.custom_serial || '' };
      docs.set(ref, d);
    }
    d.total = r2(d.total + money(r.net_sales)); d.taxable = r2(d.taxable + money(r.taxable_value));
    d.igst = r2(d.igst + money(r.igst)); d.sgst = r2(d.sgst + money(r.sgst)); d.cgst = r2(d.cgst + money(r.cgst));
  }
  // Drafts that took money and have since been deleted live on only in what we stored.
  for (const a of archived) {
    if (docs.has(a.ref) || superseded.has(a.ref) || ignored.has(a.ref) || skip.has(cleanName(a.customer))) continue;
    docs.set(a.ref, { ...a, date: asDate(a.date), draftDate: asDate(a.draftDate), archived: true,
      legs: (a.legs || []).map(l => ({ ...l, date: asDate(l.date) })), refunds: (a.refunds || []).map(l => ({ ...l, date: asDate(l.date) })) });
  }
  // The refund ledger: a refund whose draft never became an order is on no sales row at all.
  const live = new Map([...docs.values()].flatMap(d => [[d.ref, d], ...(d.draftRef ? [[d.draftRef, d]] : [])]));
  for (const i of ledger) {
    if (i.instrument_type !== 'refund' || i.status === 'voided' || !i.source_order_name) continue;
    const value = money(i.value), date = asDate(i.refunded_at || i.issued_at);
    if (skip.has(cleanName(i.customer_name)) || ignored.has(i.source_order_name)) { ignored.add(i.source_order_name); continue; }
    let d = live.get(i.source_order_name);
    if (!d) {
      d = { ref: i.source_order_name, type: 'refunded draft', draftRef: '', customer: i.customer_name || '', date,
        draftDate: date && new Date(date.getTime() - 60 * 86400000), paid: value, net: value, mode: i.refund_mode || '', legs: [], refunds: [],
        total: 0, taxable: 0, igst: 0, sgst: 0, cgst: 0, shippingState: '', serial: '' };
      docs.set(d.ref, d); live.set(d.ref, d);
    }
    if (!d.refunds.some(r => Math.abs(r.value - value) <= 1.5)) d.refunds.push({ value, mode: i.refund_mode || '', date, utr: i.gateway_ref || '', pieces: '', recordedIn: 'Refund ledger' });
  }
  return { docs: [...docs.values()], ignored };
}

// ── Output ───────────────────────────────────────────────────────────────────
const f2 = (v) => (Number(v) || 0).toFixed(2);

function role(amount, doc, parts) {
  if (!doc || doc.missing) return 'unknown';
  if (parts.length > 1) return 'multi_document';
  if (Math.abs(doc.net - amount) <= 1.5) return 'full_payment';
  return amount > doc.net + 1.5 ? 'overpayment' : 'part_payment';
}

// How sure the link is, by counting independent proofs. It says how well the payment is tied to the
// document; Review says whether a person must act (a sure match can still need Shopify corrected).
//   CERTAIN  the gateway names the draft or order, or the accountant set it
//   HIGH     two or more of payer, date, paise, terminal bill
//   MEDIUM   one of them
//   LOW      none: the only place the amount fits
function confidence(link) {
  if (!link || !link.parts.length) return link ? 'CERTAIN' : 'NONE';
  if (link.parts.some(p => p.doc.missing)) return 'LOW';
  if (link.method === 'MANUAL' || link.method === 'REFERENCE') return 'CERTAIN';
  const n = ['Payer', 'Date', 'Paise', 'Bill'].filter(k => String(link.proof).includes(k)).length;
  return n >= 2 ? 'HIGH' : n ? 'MEDIUM' : 'LOW';
}

function paymentRow(t, link, suggestion) {
  const parts = (link && link.parts) || [];
  const doc = parts[0] && parts[0].doc;
  const known = doc && !doc.missing;
  const ref = t.isTest && !link ? 'TEST' : parts.length ? parts.map(p => p.doc.ref).join(' + ') : 'UNLINKED';
  const review = t.isTest && !link ? 'TEST'
    : ref === 'UNLINKED' ? (link ? 'OK' : 'TO DO')
    : (link.check || (doc && doc.missing)) ? 'CHECK' : 'OK';
  return {
    Source: t.source, TxnType: 'PAYMENT', TxnDate: fmtDate(t.date), SettlementDate: fmtDate(t.settlDate), TxnID: t.id,
    PaymentMode: t.paymentMode || '', Cardholder: t.name && t.name !== 'null' ? t.name : (t.vpa || ''), CardLast4: t.cardLast4 || '',
    GrossAmount: f2(t.amount), Fee: f2(t.fee), NetPaid: t.utr ? f2(t.netPaid) : '', SettlementUTR: t.utr || '', BankDate: '',
    FeeRate: t.feeCheck && !t.isTest ? t.feeCheck.charged : '', AgreedRate: t.feeCheck && !t.isTest ? t.feeCheck.agreed : '', FeeCheck: t.feeCheck && !t.isTest ? t.feeCheck.status : '',
    OrderRef: ref, Review: review, Confidence: ref === 'TEST' ? '' : confidence(link), PaidBy: known ? paidBy(t, doc) : '', Suggestion: ref === 'UNLINKED' && !link ? suggestion || '' : '',
    Customer: known ? doc.customer : '', OrderTotal: known ? f2(doc.total) : '', NetToCollect: known ? f2(doc.net) : '',
    TaxableValue: known ? f2(doc.taxable) : '', IGST: known ? f2(doc.igst) : '', SGST: known ? f2(doc.sgst) : '', CGST: known ? f2(doc.cgst) : '',
    ShippingState: known ? doc.shippingState : '', CustomSerial: known ? doc.serial : '', EntityType: known ? doc.type : '',
    MatchMethod: (link && link.method) || (ref === 'TEST' ? 'TEST' : 'UNLINKED'), Proof: (link && link.proof) || '',
    Role: t.isTest ? 'test' : role(t.amount, doc, parts), Notes: (link && link.notes) || (t.isTest ? 'Terminal test card' : 'No recorded instalment has this amount, or more than one could be it'),
    // What the sheet compares OrderRef against to see that the accountant changed it.
    SystemRef: ref, SystemReview: review,
  };
}

const REFUND_STATUS = {
  MATCHED: 'Matched', UNRECORDED: 'Not recorded in Shopify', NOT_SEEN: 'Recorded, not seen in gateway',
  PENDING: 'Recorded, settlement file not in yet', OUTSIDE: 'Paid back outside the gateway', TEST: 'Test order',
  SHOPIFY_ONLY: 'Only in Shopify: no method or reference recorded',
};

function refundRows(refundLinks, { lastSettled, ignored, instruments }) {
  return refundLinks.map(({ gateway: g, parent, doc, recorded: rec }) => {
    const mode = (rec && rec.mode) || '';
    const last = /online|kwik/i.test(mode) ? lastSettled.GoKwik : lastSettled['Pine Labs'];
    const status = rec && rec.shopifyOnly ? REFUND_STATUS.SHOPIFY_ONLY : g ? (rec ? REFUND_STATUS.MATCHED : (!doc && ignored.has(g.ref)) ? REFUND_STATUS.TEST : REFUND_STATUS.UNRECORDED)
      : offGateway(mode) ? REFUND_STATUS.OUTSIDE
      : (!last || (rec.date && rec.date > last)) ? REFUND_STATUS.PENDING : REFUND_STATUS.NOT_SEEN;
    const ref = doc ? doc.ref : (g && g.ref) || '';
    const amount = g ? g.amount : rec.value;
    const twin = status === REFUND_STATUS.NOT_SEEN && instruments.find(i => i.instrument_type === 'voucher' && i.status !== 'voided'
      && i.source_order_name === ref && Math.abs(money(i.value) - amount) <= 1.5);
    return {
      OrderRef: ref || 'UNLINKED', Customer: doc ? doc.customer : '', Amount: f2(amount), Status: status,
      Source: g ? g.source : '', Kind: g ? g.kind : 'REFUND',
      Pieces: rec ? rec.pieces || 'piece not recorded' : '', RecordedIn: rec ? rec.recordedIn || '' : '',
      RecordedOn: rec ? fmtDate(rec.date) : '', RecordedMode: mode, RecordedUTR: rec ? rec.utr || '' : '',
      GatewayDate: g ? fmtDate(g.date) : '', GatewayUTR: g ? g.utr : '', RefundID: g ? g.id : '',
      OriginalTxnID: g ? g.parentId : '', OriginalAmount: parent ? f2(parent.amount) : '', OriginalDate: parent ? fmtDate(parent.date) : '',
      Notes: twin ? `Voucher ${twin.serial_code} for the same amount was issued on ${ref}. If the customer took the voucher, no money went back.` : '',
    };
  }).sort((a, b) => (b.GatewayDate || b.RecordedOn).localeCompare(a.GatewayDate || a.RecordedOn));
}

// One line per bank credit: what the payments and refunds say it should be, and what was paid.
function payoutRows(data, refunds, rows = []) {
  const payouts = data.pine_payout;
  const by = {};
  const at = (utr, source) => by[utr] || (by[utr] = { source, utr, date: null, n: 0, gross: 0, fee: 0, net: 0, refund: 0 });
  // Straight from the settlement files, test swipes included, because the bank credit includes them.
  for (const [source, rows] of [['Pine Labs', data.pine_settle], ['GoKwik', data.gk_settle]]) for (const m of Object.values(rows)) {
    if (!m.utr) continue;
    const p = at(m.utr, source);
    p.n++; p.net += m.netPaid; p.fee += m.fee; p.gross += m.gross || m.netPaid + m.fee; p.date = p.date || m.settlDate;
  }
  for (const pay of Object.values(payouts)) at(pay.utr, pay.source);
  for (const g of refunds) if (g.utr) { const p = at(g.utr, g.source); p.refund += g.amount; p.date = p.date || g.date; }
  const orders = {};
  for (const r of rows) if (r.SettlementUTR && r.OrderRef && r.Role !== 'test') (orders[r.SettlementUTR] = orders[r.SettlementUTR] || new Set()).add(r.OrderRef);
  const due = (p) => { const pay = payouts[p.utr]; return pay ? pay.paid : r2(p.net - p.refund); };
  const list = Object.values(by), credits = Object.values(data.bank_credit || {}), spans = Object.values(data.bank_span || {});
  const bank = matchBank(list.map(p => ({ utr: p.utr, source: p.source, date: (payouts[p.utr] && payouts[p.utr].date) || p.date, amount: due(p) })), credits);
  const named = (utr) => [...(orders[utr] || [])].join(', ');
  // Rs1 terminal tests settle on their own line; nobody needs to reconcile those.
  const out = list.filter(p => p.gross >= 50 || p.refund || (payouts[p.utr] && payouts[p.utr].paid >= 50)).map(p => {
    const pay = payouts[p.utr], hit = bank.found.get(p.utr), when = (pay && pay.date) || p.date;
    const other = pay ? pay.other : 0;
    const expected = r2(p.net - p.refund - other);
    const paid = hit ? hit.credit.amount : pay ? pay.paid : null;
    const diff = paid == null ? null : r2(paid - expected);
    return {
      SettlementUTR: p.utr, Source: p.source, PayoutDate: fmtDate((pay && pay.date) || p.date), Payments: p.n,
      Gross: f2(p.gross), Fees: f2(p.fee), Refunds: f2(p.refund), OtherDeductions: f2(other), ExpectedPayout: f2(expected),
      PaidToBank: paid == null ? '' : f2(paid), Difference: diff == null ? '' : f2(diff),
      // GoKwik's report has no payout total, so without a statement its line is the figure to look for in the bank.
      Status: diff == null ? 'Check against bank' : Math.abs(diff) <= 1 ? 'OK' : 'DIFFERENCE',
      BankStatus: hit ? 'In the bank' : covered(spans, when) ? 'NOT IN THE BANK' : 'No statement for this date',
      BankDate: hit ? fmtDate(hit.credit.date) : '', FoundBy: hit ? hit.by : '', Orders: named(p.utr),
    };
  }).sort((a, b) => b.PayoutDate.localeCompare(a.PayoutDate));
  const utrOf = new Map([...bank.found].map(([utr, h]) => [h.credit, utr]));
  const bankRows = credits.filter(c => c.amount >= 50).map(c => ({
    BankDate: fmtDate(c.date), Credit: f2(c.amount), Source: c.source, Status: utrOf.has(c) ? 'Matched' : 'NO BATCH FOUND',
    SettlementUTR: utrOf.get(c) || '', FoundBy: utrOf.has(c) ? bank.found.get(utrOf.get(c)).by : '',
    Payments: utrOf.has(c) ? by[utrOf.get(c)].n : '', Orders: utrOf.has(c) ? named(utrOf.get(c)) : '', Particulars: c.particulars,
  })).sort((a, b) => b.BankDate.localeCompare(a.BankDate));
  const bankDates = Object.fromEntries([...bank.found].map(([utr, h]) => [utr, fmtDate(h.credit.date)]));
  return { payouts: out, bankRows, bankDates };
}

const monthOf = (d) => (d ? fmtDate(d).slice(0, 7) : '');

// Recorded as card, UPI or link, in a month whose gateway file we have, yet no payment arrived.
function missingPayments(slots, txns) {
  const have = { 'Pine Labs': new Set(), GoKwik: new Set() };
  for (const t of txns) have[t.source].add(monthOf(t.date));
  return slots.filter(s => !s.movedTo && !offGateway(s.mode) && !s.doc.archived && s.mode && s.left > 2).map(s => {
    const src = /online|kwik/i.test(s.mode) ? 'GoKwik' : 'Pine Labs';
    const when = s.date || s.doc.draftDate || s.doc.date;
    return { s, src, when };
  }).filter(x => x.when && have[x.src].has(monthOf(x.when)))
    .map(({ s, src, when }) => ({ Check: 'Recorded, no payment found', Ref: s.doc.ref, Customer: s.doc.customer, Date: fmtDate(when), Amount: f2(s.left),
      Detail: `${s.legacy ? 'Amount paid' : `Instalment ${s.slot}`} (${s.mode}) has no ${src} payment${s.twin ? `. The same ${s.value} is on draft ${s.twin.doc.ref} of ${fmtDate(s.twin.doc.draftDate || s.twin.doc.date)}: add that month's ${src} files` : ''}` }));
}

// Which of the four files each month folder holds. Names arrive as "2026-11/All transactions….csv".
const FILE_TYPES = [
  ['Pine All transactions', /all transactions.*\.csv$/i], ['Pine MPR', /mpr.*\.xlsx$/i],
  ['GoKwik transaction-report', /transaction-report.*\.csv$/i], ['GoKwik settlement_v2', /settlement_v2.*\.csv$/i],
];
function missingFiles(names) {
  const months = {};
  for (const n of names) { const m = /^(\d{4}-\d{2})[^/]*\//.exec(n); if (m) (months[m[1]] = months[m[1]] || []).push(n); }
  return Object.keys(months).sort().flatMap(m => FILE_TYPES.filter(([, re]) => !months[m].some(n => re.test(n)))
    .map(([label]) => ({ Check: 'File missing', Ref: m, Customer: '', Date: '', Amount: '', Detail: `Folder ${m} has no ${label} file` })));
}

/**
 * Pure: parsed gateway data + documents → the four tables the sheet shows.
 * `data` from mergeData, `docs`/`ignored` from docsFromSales, `overrides` { txnId: '#1078' }.
 */
function reconcile({ data, docs, ignored = new Set(), overrides = {}, instruments = [], fileNames = [] }) {
  const { txns, refunds } = buildTransactions(data);
  const res = matchAll({ txns, refunds, docs, overrides, attempts: Object.values(data.pine_try || {}) });
  const payments = txns.map(t => paymentRow(t, res.links.get(t.id), res.suggestions.get(t.id)));

  const lastSettled = {};
  for (const t of txns) if (t.settlDate && !(lastSettled[t.source] > t.settlDate)) lastSettled[t.source] = t.settlDate;
  const refundList = refundRows(res.refundLinks, { lastSettled, ignored, instruments });

  // The refund sits in the ledger as a negative line, so the column adds up to what reached the bank.
  const refundLines = res.refundLinks.filter(x => x.gateway).map(({ gateway: g, parent, doc, recorded }) => ({
    ...Object.fromEntries(Object.keys(payments[0] || paymentRow({ source: '', id: '', amount: 0 }, null)).map(k => [k, ''])),
    Source: g.source, TxnType: g.kind, TxnDate: fmtDate(g.date), SettlementDate: fmtDate(g.date), TxnID: g.id,
    PaymentMode: parent ? parent.paymentMode : '', Cardholder: parent ? parent.name || parent.vpa || '' : '', CardLast4: parent ? parent.cardLast4 || '' : '',
    GrossAmount: f2(-g.amount), Fee: f2(0), NetPaid: f2(-g.amount), SettlementUTR: g.utr,
    OrderRef: doc ? doc.ref : g.ref || 'UNLINKED', SystemRef: doc ? doc.ref : g.ref || 'UNLINKED', SystemReview: recorded || (!doc && ignored.has(g.ref)) ? 'OK' : 'CHECK', Customer: doc ? doc.customer : '',
    Confidence: parent || g.ref ? 'CERTAIN' : doc ? 'MEDIUM' : 'LOW', Review: recorded || (!doc && ignored.has(g.ref)) ? 'OK' : 'CHECK', MatchMethod: parent ? 'REFUND_OF_PAYMENT' : 'REFUND', Proof: parent ? 'Gateway names the payment' : '', Role: 'refund',
    Notes: `Taken out of payout ${g.utr}${parent ? `; refunds payment ${parent.id} of ${fmtDate(parent.date)}` : ''}${recorded ? '' : '; not recorded in Shopify'}`,
  }));

  const rows = [...payments, ...refundLines].sort((a, b) => b.TxnDate.localeCompare(a.TxnDate) || (a.Role === 'refund') - (b.Role === 'refund'));
  const { payouts, bankRows, bankDates } = payoutRows(data, refunds, rows);
  for (const r of rows) if (bankDates[r.SettlementUTR]) r.BankDate = bankDates[r.SettlementUTR];
  const real = txns.filter(t => t.feeCheck && !t.isTest);
  const fees = feeSummary(real.map(t => ({ source: t.source, amount: t.amount, fee: t.fee, check: t.feeCheck })));
  const checks = [
    ...payments.filter(r => r.Review === 'TO DO' || r.Review === 'CHECK').map(r => ({
      Check: r.Review === 'TO DO' ? 'Payment not linked' : 'Confirm this link', Ref: r.OrderRef, Customer: r.Customer || r.Cardholder,
      Date: r.TxnDate, Amount: r.GrossAmount, Detail: [r.TxnID, r.Suggestion || r.Notes].filter(Boolean).join(': ') })),
    ...refundList.filter(r => [REFUND_STATUS.UNRECORDED, REFUND_STATUS.NOT_SEEN, REFUND_STATUS.SHOPIFY_ONLY].includes(r.Status)).map(r => ({
      Check: `Refund: ${r.Status.toLowerCase()}`, Ref: r.OrderRef, Customer: r.Customer, Date: r.GatewayDate || r.RecordedOn, Amount: r.Amount, Detail: r.Notes || r.RefundID })),
    ...payouts.filter(p => p.Status === 'DIFFERENCE').map(p => ({
      Check: 'Payout does not add up', Ref: p.SettlementUTR, Customer: p.Source, Date: p.PayoutDate, Amount: p.Difference, Detail: `Expected ${p.ExpectedPayout}, paid ${p.PaidToBank}` })),
    ...payouts.filter(p => p.BankStatus === 'NOT IN THE BANK').map(p => ({
      Check: 'Payout not in the bank statement', Ref: p.SettlementUTR, Customer: p.Source, Date: p.PayoutDate, Amount: p.PaidToBank || p.ExpectedPayout, Detail: `Orders: ${p.Orders || 'none linked'}` })),
    ...bankRows.filter(b => b.Status !== 'Matched').map(b => ({
      Check: 'Bank credit with no payout', Ref: '', Customer: b.Source, Date: b.BankDate, Amount: b.Credit, Detail: b.Particulars })),
    ...real.filter(t => t.feeCheck.problem).map(t => ({
      Check: t.feeCheck.over == null ? 'Fee: no agreed rate' : 'Fee above the agreed rate', Ref: t.id, Customer: t.source, Date: fmtDate(t.date), Amount: f2(t.feeCheck.over == null ? t.fee : t.feeCheck.over),
      Detail: `${t.feeCheck.line} on ${f2(t.amount)}: charged ${t.feeCheck.charged}, ${t.feeCheck.over == null ? 'no agreed rate' : `agreed ${t.feeCheck.agreed}`} (before GST)` })),
    ...missingPayments(res.openSlots, txns),
    ...missingFiles(fileNames),
  ];
  return { rows, refunds: refundList, payouts, bank: bankRows, fees, checks };
}

// Refund standing per document, for the Sales and Adjustments reports.
function refundIndex(refundList) {
  const out = {};
  for (const r of refundList) {
    const o = out[r.OrderRef] || (out[r.OrderRef] = { settled: 0, status: [] });
    if (r.GatewayDate) o.settled = r2(o.settled + Number(r.Amount));
    if (!o.status.includes(r.Status)) o.status.push(r.Status);
  }
  return out;
}

// ── CSV serialiser ────────────────────────────────────────────────────────────

function toCSV(rows) {
  if (!rows.length) return 'No data';
  const hdrs = Object.keys(rows[0]);
  const esc  = v => { const s = String(v ?? ''); return (s.includes(',') || s.includes('"') || s.includes('\n')) ? `"${s.replace(/"/g,'""')}"` : s; };
  return [hdrs.join(','), ...rows.map(r => hdrs.map(h => esc(r[h])).join(','))].join('\n');
}

module.exports = { KINDS, parseFiles, mergeData, docsFromSales, reconcile, refundIndex, toCSV, diskSource, memorySource };
