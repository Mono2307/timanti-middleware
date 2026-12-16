'use strict';

/**
 * Delivery challan rules — pure, no I/O, so they can be tested on their own.
 */

// The stores the challan template knows how to print (templates/delivery-challan.liquid,
// from_key / to_key branches). A code outside this list would print the template's error block.
const STORES = {
  'KA-HSR': 'Bengaluru HSR (KA-HSR)',
  'MH-HQ':  'Mumbai HQ (MH-HQ)',
};

// DEMO ONLY. A From store whose challans draw from their own book (DC-KATEST-0001…), so a demo or
// UAT never spends a real store's numbers. It can send goods but never receive them, and the
// template prints its challan as a demo document. Added 2026-11-09 for the UAT demo; to retire it,
// empty this object (and drop the KATEST branch from the template).
const DEMO_STORES = {
  'KA-TEST': 'KA-TEST (demo only, not a real store)',
};

// The two documents this action makes. Same valuation (gold + making 100%, diamond 50%); a B2B sale is a
// tax invoice, so 3% GST goes on top, while a challan carries no tax at all (founder, 2026-12-15).
const DOCS = {
  challan: { kind: 'challan', docType: 'delivery_challan', label: 'delivery challan', issuedTag: 'dc-issued',  cancelledTag: 'dc-cancelled',  reasonKey: 'challan_cancel_reason', gst: false },
  b2b:     { kind: 'b2b',     docType: 'b2b',              label: 'B2B sale invoice', issuedTag: 'b2b-issued', cancelledTag: 'b2b-cancelled', reasonKey: 'b2b_cancel_reason',     gst: true },
};
const docOfType = (docType) => Object.values(DOCS).find(d => d.docType === docType) || null;

// Shopify province code → the two-digit GST state code a GSTIN starts with.
const GST_STATE = {
  JK: '01', HP: '02', PB: '03', CH: '04', UK: '05', UT: '05', HR: '06', DL: '07', RJ: '08', UP: '09', BR: '10', SK: '11',
  AR: '12', NL: '13', MN: '14', MZ: '15', TR: '16', ML: '17', AS: '18', WB: '19', JH: '20', OR: '21', CT: '22', CG: '22',
  MP: '23', GJ: '24', DN: '26', DD: '26', MH: '27', KA: '29', GA: '30', LD: '31', KL: '32', TN: '33', PY: '34', AN: '35',
  TG: '36', TS: '36', AP: '37', LA: '38',
};
const GSTIN_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const cleanGstin = (v) => String(v || '').toUpperCase().replace(/[\s-]/g, '');

/** '' when the GSTIN is usable, else what is wrong with it. The last character is a check digit. */
function gstinProblem(raw, provinces = []) {
  const g = cleanGstin(raw);
  if (!g) return "the buyer's GSTIN";
  if (!/^\d{2}[A-Z]{5}\d{4}[A-Z][0-9A-Z]{3}$/.test(g)) return `a valid GSTIN ("${g}" is not in the 15-character GSTIN format)`;
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const p = GSTIN_CHARS.indexOf(g[i]) * (i % 2 ? 2 : 1);
    sum += Math.floor(p / 36) + (p % 36);
  }
  if (GSTIN_CHARS[(36 - (sum % 36)) % 36] !== g[14]) return `a valid GSTIN ("${g}" has a typing mistake: its check digit does not match)`;
  const states = provinces.filter(Boolean).map(p => GST_STATE[String(p).toUpperCase()]).filter(Boolean);
  if (!states.includes(g.slice(0, 2))) return `a GSTIN from the same state as the customer's address ("${g}" is state ${g.slice(0, 2)})`;
  return '';
}

/**
 * Signs that a draft is (or was) a customer's own sale. A challan or B2B invoice reprices the draft to a
 * different value, so it must be raised on a separate draft order (founder, 2026-12-15).
 */
function customerSaleSigns(tags, mf) {
  const out = [];
  const paid = Object.keys(mf).filter(k => /^(amount_paid|advance|installment_\d+_value)$/.test(k) && parseFloat(mf[k]) > 0);
  if (paid.length) out.push('customer payments recorded on it');
  if (String(mf.voucher_code || '').trim() || tags.some(t => /^vch-num:/i.test(t))) out.push('a voucher applied');
  if (String(mf.exchange_note_code || '').trim() || tags.some(t => /^exc-num:/i.test(t))) out.push('an exchange note applied');
  if (tags.some(t => /^(repair-|free-repair$)/i.test(t))) out.push('a repair on it');
  if (tags.some(t => /^buy-plan/i.test(t))) out.push('a buy plan on it');
  if (tags.some(t => /^savings-/i.test(t))) out.push('a savings plan on it');
  return out;
}

const isOrigin = (code) => Boolean(STORES[code] || DEMO_STORES[code]);
const isDemo   = (code) => Boolean(DEMO_STORES[code]);

/** What is missing before a challan can be made. */
function missingForMake({ origin, deliveryCode, shipOutside, address, productLines, kind = 'challan', gstin = '' }) {
  const m = [];
  if (!isOrigin(origin)) m.push(origin ? `the From store "${origin}" is not KA-HSR or MH-HQ (set Store / State Code in Metafield Manager)` : 'the From store (set Store / State Code in Metafield Manager)');
  if (shipOutside) {
    if (!address) m.push('a customer shipping or billing address with a state, because Ship outside is on');
    else if (kind === 'b2b') {
      const problem = gstinProblem(gstin, [address.province, address.billingProvince]);
      if (problem) m.push(problem);
    }
  } else if (!STORES[deliveryCode]) {
    m.push('the destination store');
  } else if (deliveryCode === origin) {
    m.push('a destination store different from the From store');
  }
  if (!productLines) m.push('at least one product line on the draft');
  return m;
}

module.exports = { STORES, DEMO_STORES, DOCS, docOfType, isOrigin, isDemo, missingForMake, gstinProblem, cleanGstin, customerSaleSigns };
