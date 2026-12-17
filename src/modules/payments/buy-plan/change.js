'use strict';

// Buy plan — what kind of change the pieces on the draft are (founder, 3 Dec 2026).
//
//   VARIANT  the same design in another size or gold colour. On a gold-value-first plan the GOLD RATE LOCK
//            stays: the new gold weight is priced at the rate per gram locked on day 1. The GOLD VALUE lock
//            ends (the gold now weighs more or less, so its value moves), and the difference is spread over
//            the installments left. There is no final reprice: the plan stays 'gold'.
//   DESIGN   anything else: another product, another gold purity (its rate per gram is a different rate,
//            which the customer never locked), a piece added or taken off, another quantity. Both locks end,
//            the draft is priced at today's rate and the plan floats (mode 'equal').
//
// An equal plan has no lock to keep: either kind is priced at today's rate, as before.
//
// Each price change on the plan row (price_changes) carries kind, lock ('rate' | 'lost' | null) and the
// pieces before and after, so the boards can say what happened.

const { getJson } = require('../../../core/shopify');
const { productLines, prop, rs } = require('./draft');

const qtyOf = (li) => Number(li.quantity) || 1;
const sameRate = (a, b) => a > 0 && b > 0 && Math.abs(a / b - 1) < 0.005;
const describe = (lineItems) => productLines(lineItems).map(li =>
  [li.title, li.variant_title].filter(Boolean).join(' — ') + (qtyOf(li) > 1 ? ` × ${qtyOf(li)}` : '')).join('; ');

// Pure. oldLines: the plan's lines (its snapshot); newLines: the draft's now. oldRates: the snapshot's
// custom.gold_rate (positional, overrides each line's _gold_rate). today: today's gold rate per variant id,
// for the old and the new variants: two variants of one purity have the same rate on any one day.
// Returns { kind: 'variant' | 'design', rates } — rates, one per new jewellery line, only for 'variant'.
function classifyChange(oldLines, newLines, { oldRates = '', today = {} } = {}) {
  const design = (why) => ({ kind: 'design', rates: null, why });
  const over = String(oldRates || '').split(',').map(v => parseFloat(v) || 0);
  const pool = productLines(oldLines).map((li, i) => ({ li, rate: over[i] > 0 ? over[i] : rs(prop(li, '_gold_rate')) }));
  const fresh = productLines(newLines);
  if (!pool.length || pool.length !== fresh.length) return design('a piece was added or taken off');
  const rates = Array(fresh.length).fill(null);
  const take = (test) => { const i = pool.findIndex(test); return i < 0 ? null : pool.splice(i, 1)[0]; };
  // The pieces that did not change first, so a changed one cannot claim their line.
  fresh.forEach((li, i) => {
    const hit = li.variant_id && take(o => String(o.li.variant_id) === String(li.variant_id) && qtyOf(o.li) === qtyOf(li));
    if (hit) rates[i] = hit.rate;
  });
  for (let i = 0; i < fresh.length; i++) {
    if (rates[i] !== null) continue;
    const li = fresh[i];
    const purity = (o) => sameRate(Number(today[String(o.li.variant_id)]), Number(today[String(li.variant_id)]));
    const sameProduct = (o) => li.product_id && String(o.li.product_id) === String(li.product_id) && qtyOf(o.li) === qtyOf(li);
    const hit = take(o => sameProduct(o) && purity(o));
    if (!hit) return design(pool.some(sameProduct) ? 'a different gold purity' : 'a different piece');
    rates[i] = hit.rate;
  }
  if (rates.some(r => !(r > 0))) return design('no locked gold rate on a piece');
  return { kind: 'variant', rates };
}

// Pure. After a variant change's reprice: is every piece on the draft really at its locked rate? Both in
// the line order the reprice used. The lock is a promise to the customer, so it is checked, not assumed.
function atLockedRates(lineItems, rates) {
  const lines = productLines(lineItems);
  return lines.length === (rates || []).length && lines.every((li, i) => sameExact(rs(prop(li, '_gold_rate')), rates[i]));
}
const sameExact = (a, b) => a > 0 && Math.abs(a - b) < 0.01;

async function variantRate(id) {
  const { metafields = [] } = await getJson(`variants/${id}/metafields.json`);
  return parseFloat((metafields.find(x => x.namespace === 'custom' && x.key === 'gold_rate') || {}).value) || 0;
}

// The change on this plan's draft. A rate that cannot be read throws: guessing would either take the
// customer's lock away or give one that is not theirs. A deleted variant (404) counts as no rate.
async function changeOf(plan, d, { rateOf = variantRate } = {}) {
  const snap = plan.snapshot || {};
  const ids = [...new Set([...productLines(snap.line_items), ...productLines(d.draft.line_items)].map(li => li.variant_id).filter(Boolean).map(String))];
  const today = {};
  for (const id of ids) {
    try { today[id] = await rateOf(id); }
    catch (e) { if (e.response?.status !== 404) throw new Error(`could not read a piece's gold rate, try again (${e.message})`); today[id] = 0; }
  }
  const c = classifyChange(snap.line_items, d.draft.line_items, { oldRates: (snap.metafields || {}).gold_rate, today });
  return { ...c, keepsRate: plan.mode === 'gold' && c.kind === 'variant', from: describe(snap.line_items), to: describe(d.draft.line_items) };
}

module.exports = { classifyChange, atLockedRates, changeOf, describe };
