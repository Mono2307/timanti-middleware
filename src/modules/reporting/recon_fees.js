'use strict';

/**
 * Gateway fees against the agreed rates. Pure.
 *
 * TO CHANGE A RATE, edit RATES. First matching line wins. `pct` is before 18% GST; null means no rate
 * is agreed. `from` starts a rate on a date. `confirm: true` marks a rate still to be confirmed with
 * the gateway: it is used, and the result says so.
 */

const GST = 1.18;
const RATES = {
  'Pine Labs': [
    { name: 'EMI',                     when: (c) => /emi/i.test(c.instrument),                 pct: null },
    { name: 'UPI',                     when: (c) => /upi/i.test(c.instrument), from: '2026-11-05', pct: 0.002, confirm: true },   // "Payments PF" on the MPR, new that day
    { name: 'UPI',                     when: (c) => /upi/i.test(c.instrument),                 pct: 0 },
    { name: 'International card',      when: (c) => /^(foreign|international)/i.test(c.region), pct: 2.75 },
    { name: 'Amex',                    when: (c) => /amex|american express/i.test(c.network),  pct: 2.65 },
    { name: 'Diners',                  when: (c) => /diners/i.test(c.network),                 pct: 2.95, confirm: true },        // not on the rate table
    { name: 'RuPay debit',             when: (c) => /debit/i.test(c.instrument) && /rupay/i.test(c.network), pct: 0 },
    { name: 'Debit card under 2,000',  when: (c) => /debit/i.test(c.instrument) && c.amount < 2000, pct: 0 },
    { name: 'Debit card',              when: (c) => /debit/i.test(c.instrument),               pct: 1.95 },
    { name: 'Corporate credit card',   when: (c) => /credit/i.test(c.instrument) && /corporate|commercial|business/i.test(c.category), pct: 2.95 },
    { name: 'Credit card',             when: (c) => /credit/i.test(c.instrument),              pct: 2.05, confirm: true },        // rate table says 1.95
  ],
  GoKwik: [
    { name: 'EMI',                     when: (c) => /emi/i.test(c.instrument),                 pct: null },
    { name: 'COD',                     when: (c) => /cod/i.test(c.instrument),                 pct: 2 },
    { name: 'Amex / corporate card',   when: (c) => /amex|american express/i.test(c.network) || /corporate/i.test(c.instrument), pct: 3 },
    { name: 'Everything else',         when: () => true,                                       pct: 2.5 },
  ],
};

const r2 = (v) => Math.round(v * 100) / 100;
const pctText = (v) => (v == null ? 'not agreed' : `${+v.toFixed(3)}%`);

// c: { source, amount, fee (with GST), date, instrument, network, category, region } → null if it cannot be judged.
function checkFee(c) {
  if (!c.instrument || !(c.amount > 0) || !RATES[c.source]) return null;
  const day = c.date ? c.date.toISOString().slice(0, 10) : '';
  const rate = RATES[c.source].find(r => r.when(c) && (!r.from || day >= r.from));
  if (!rate) return null;
  const charged = (100 * c.fee) / c.amount / GST;
  const agreedFee = rate.pct == null ? null : r2((c.amount * rate.pct * GST) / 100);
  const over = agreedFee == null ? null : r2(c.fee - agreedFee);
  const status = over == null ? 'Rate not agreed'
    : over > 0.1 ? `Over by ${over.toFixed(2)}`
    : over < -1 ? 'Below agreed rate' : 'OK';
  return { line: rate.name, charged: pctText(charged), agreed: pctText(rate.pct), agreedFee, over, confirm: !!rate.confirm,
    status: status + (rate.confirm && over <= 0.1 ? ' (rate to confirm)' : ''), problem: over == null || over > 0.1 };
}

// One line per gateway and kind of payment.
function feeSummary(items) {
  const by = new Map();
  for (const { source, amount, fee, check } of items) {
    if (!check) continue;
    const k = [source, check.line, check.agreed].join('|');
    const g = by.get(k) || { source, check, n: 0, amount: 0, fee: 0, agreed: 0, over: 0 };
    g.n++; g.amount += amount; g.fee += fee; g.agreed += check.agreedFee || 0; g.over += Math.max(check.over || 0, 0) > 0.1 ? check.over : 0;
    by.set(k, g);
  }
  return [...by.values()].sort((a, b) => a.source.localeCompare(b.source) || b.amount - a.amount).map(g => ({
    Source: g.source, PaymentType: g.check.line, Payments: g.n, Amount: r2(g.amount).toFixed(2),
    ChargedRate: pctText((100 * g.fee) / g.amount / GST), AgreedRate: g.check.agreed,
    Charged: r2(g.fee).toFixed(2), Agreed: g.check.agreedFee == null ? '' : r2(g.agreed).toFixed(2), Overcharged: g.check.agreedFee == null ? '' : r2(g.over).toFixed(2),
    Status: g.check.agreedFee == null ? 'Rate not agreed' : g.over > 0.1 ? 'OVERCHARGED' : g.check.confirm ? 'OK, rate to confirm' : 'OK',
  }));
}

module.exports = { RATES, checkFee, feeSummary };
