'use strict';

/**
 * Old-gold B2B invoice — pure rules, no I/O.
 *
 * Founder decisions (2026-12-21): every retail order whose old gold was really used gets ONE B2B
 * invoice moving that gold from the store to HQ (KA-HSR → MH-HQ, AURA- series). Raised by a button,
 * only once the draft has converted. HSN 710812 ("unfinished gold"), 3% GST added ON TOP of the
 * old-gold value; gold at 100%, no custom pricing. The form takes purity, weight, rate and value from
 * the order, or typed by hand (so an exchange-sheet or voucher case can still be invoiced).
 */

const HSN = '710812';
const GST_RATE = 0.03;
const DESTINATION = 'MH-HQ';
// Where an old-gold invoice may be raised from. KA-TEST draws from its own demo book (challan rules).
const ORIGINS = ['KA-HSR', 'KA-TEST'];

const round2 = (n) => Math.round(n * 100) / 100;
const num = (v) => {
  if (v == null || v === '') return null;
  const n = typeof v === 'number' ? v : parseFloat(String(v).replace(/rs\.?|₹|,|\s|k(t)?$/gi, ''));
  return Number.isFinite(n) ? n : null;
};
const rs = (n) => `Rs${round2(n).toFixed(2)}`;
const karatLabel = (k) => `${+k.toFixed(2)}K`;

/**
 * The invoice line from the form. Value wins when typed (the same rule the order's own old-gold value
 * follows); otherwise value = weight × rate. Returns { errors } when anything is missing or out of range.
 */
function invoiceLine({ purity, weight, rate, value, orderName, orderSerial }) {
  const k = num(purity), w = num(weight), r = num(rate);
  let v = num(value);
  const errors = [];
  if (!(k > 0 && k <= 24)) errors.push('purity (karat, 1–24)');
  if (!(w > 0)) errors.push('weight in grams');
  if (v == null || v === 0) v = (w > 0 && r > 0) ? round2(w * r) : null;
  if (!(v > 0)) errors.push(r > 0 ? 'value' : 'rate per gram or value');
  if (!orderName) errors.push('the retail order');
  if (errors.length) return { errors };

  const taxable = round2(v);
  const gst = round2(taxable * GST_RATE);
  const amount = round2(taxable + gst);
  const effRate = round2(taxable / w);   // what the invoice actually prints per gram
  const against = orderSerial ? `${orderName} / ${orderSerial}` : orderName;
  const title = `Old gold ${karatLabel(k)}, ${+w.toFixed(3)} g @ ₹${effRate}/g — against ${against}`.slice(0, 255);

  return {
    errors: [],
    purity: k, weight: w, rate: effRate, taxable, gst, amount, title,
    // Read by the Inter Store Sale template's old-gold row (_old_gold, _gross_wt, Taxable Value, GST),
    // the same property names the B2B reprice writes on jewellery lines.
    properties: [
      { name: '_old_gold',         value: '1' },
      { name: '_gross_wt',         value: String(w) },
      { name: '_net_wt',           value: String(w) },
      { name: 'Purity',            value: karatLabel(k) },
      { name: 'Rate per g',        value: rs(effRate) },
      { name: 'HSN',               value: HSN },
      { name: 'Against order',     value: against },
      { name: 'Gross Value',       value: rs(amount) },
      { name: 'Taxable Value',     value: rs(taxable) },
      { name: 'GST',               value: rs(gst) },
      { name: 'Discount Applied',  value: rs(0) },
    ],
  };
}

/**
 * What the form starts with, from the order's own old-gold fields. The rate is the one the customer
 * was actually credited at (value ÷ weight) when both are known, else today's buying rate.
 */
function prefill(mf, tableRateFor) {
  const purity = num(mf.old_gold_purity);
  const weight = num(mf.old_gold_weight);
  const value  = num(mf.old_gold_value);
  const tableRate = purity ? tableRateFor(purity) : null;
  const rate = (value > 0 && weight > 0) ? round2(value / weight) : tableRate;
  return {
    purity, weight, value: value > 0 ? value : (weight > 0 && tableRate ? round2(weight * tableRate) : null),
    rate, tableRate,
    fromOrder: Boolean(purity || weight || value),
  };
}

const originAllowed = (code) => ORIGINS.includes(String(code || '').trim().toUpperCase());

module.exports = { HSN, GST_RATE, DESTINATION, ORIGINS, invoiceLine, prefill, originAllowed, num };
