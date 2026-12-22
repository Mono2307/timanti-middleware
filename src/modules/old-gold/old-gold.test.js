// Old-gold B2B invoice: the figures (rules) and the raise / cancel routes against a fake Shopify and ledger.
const assert = require('assert');
process.env.SUPABASE_URL         ||= 'https://old-gold-test.invalid';
process.env.SUPABASE_SERVICE_KEY ||= 'not-a-real-key';
process.env.SHOPIFY_STORE_URL    ||= 'https://old-gold-test.invalid';

const rules = require('./rules');
let n = 0;
const at = async (name, fn) => { await fn(); n++; console.log('  ok  ' + name); };

// ── fakes ──
const state = {};
const reset = (orderMf = {}, order = {}) => Object.assign(state, {
  order: { id: 1080, name: '#1080', cancelled_at: null, ...order },
  orderMfs: Object.entries({ state_code: 'KA-HSR', serial_code: 'TM27-KAHSR-00042', ...orderMf })
    .map(([key, value], i) => ({ id: `o${i}`, namespace: 'custom', key, value })),
  drafts: {}, draftMfs: {}, ledger: [], details: [], created: 0, failMintOnce: false,
});
const shopify = require('../../core/shopify');
shopify.getJson = async (p) => {
  if (p === 'orders/1080/metafields.json') return { metafields: state.orderMfs };
  if (p === 'orders/1080.json') return { order: state.order };
  const m = /draft_orders\/(\d+)(\/metafields)?\.json/.exec(p);
  if (m && m[2]) return { metafields: state.draftMfs[m[1]] || [] };
  if (m) return { draft_order: state.drafts[m[1]] ? { ...state.drafts[m[1]] } : null };
  throw new Error('unexpected GET ' + p);
};
shopify.putJson = async (p, b) => {
  if (b.draft_order) { Object.assign(state.drafts[b.draft_order.id], b.draft_order); return {}; }
  const id = /metafields\/(\w+)\.json/.exec(p)[1];
  const all = [...state.orderMfs, ...Object.values(state.draftMfs).flat()];
  all.find(m => m.id === id).value = b.metafield.value; return {};
};
shopify.postJson = async (p, b) => {
  const mf = { id: `n${Math.random().toString(36).slice(2, 8)}`, ...b.metafield };
  if (p.startsWith('orders/')) state.orderMfs.push(mf);
  else { const id = /draft_orders\/(\d+)/.exec(p)[1]; (state.draftMfs[id] ||= []).push(mf); }
  return { metafield: mf };
};
shopify.deleteJson = async (p) => { const id = /metafields\/(\w+)\.json/.exec(p)[1]; state.orderMfs = state.orderMfs.filter(m => m.id !== id); };
shopify.graphql = async (q, v) => {
  if (q.includes('draftOrderCreate')) {
    const id = String(500 + (++state.created));
    state.drafts[id] = { id: Number(id), name: `#D${id}`, status: 'open', tags: v.input.tags.join(', '), line: v.input.lineItems[0] };
    state.draftMfs[id] = v.input.metafields.map((m, i) => ({ id: `d${id}${i}`, ...m }));
    return { draftOrderCreate: { draftOrder: { legacyResourceId: id, name: `#D${id}` }, userErrors: [] } };
  }
  if (q.includes('draftOrderUpdate')) { state.drafts[v.id.split('/').pop()].line = v.input.lineItems[0]; return { draftOrderUpdate: { userErrors: [] } }; }
  throw new Error('unexpected graphql');
};
shopify.getBuyingRateTable = async () => ({ base_24k: 13000, haircut_pct: 0, sale_rates: { 22: 11950, 18: 9800 } });
require('../after-sales/session_token').verifySessionToken = () => ({});
const serialization = require('../serialization');
serialization.mintSerial = async (_d, { docType, storeCode, resourceId }) => {
  if (state.failMintOnce) { state.failMintOnce = false; throw new Error('ledger timeout'); }
  let row = state.ledger.find(r => r.resource_id === resourceId);
  if (!row) { row = { doc_type: docType, serial_code: `AURA-${storeCode.replace('-', '')}-${String(state.ledger.length + 4).padStart(4, '0')}`, status: 'active', resource_id: resourceId }; state.ledger.push(row); }
  return row;
};
serialization.cancelSerial = async (_d, { resourceId }) => { state.ledger.find(r => r.resource_id === String(resourceId)).status = 'cancelled'; };
serialization.saveSerialDetails = async (_d, key, details) => { state.details.push({ key, details }); return { saved: true }; };

const supabase = { from: () => {
  const f = {};
  const q = { select: () => q, eq: (c, v) => { f[c] = v; return q; },
    maybeSingle: async () => ({ data: state.ledger.find(r => r.resource_id === f.resource_id) || null }) };
  return q;
} };
const routes = {};
const app = { get: (p, ...h) => { routes[`GET ${p}`] = h.at(-1); }, post: (p, ...h) => { routes[`POST ${p}`] = h.at(-1); } };
require('./routes').register(app, { supabase });
const call = async (key, params, body) => {
  const res = { code: 200, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  await routes[key]({ params, body, headers: {} }, res);
  return res;
};
const status = (kind = 'order', id = '1080') => call('GET /api/old-gold-invoice/:kind/:id', { kind, id });
const raise = (b) => call('POST /api/old-gold-invoice/:orderId', { orderId: '1080' }, b);
const cancel = (reason) => call('POST /api/old-gold-invoice/:orderId/cancel', { orderId: '1080' }, { reason });
const omf = (k) => (state.orderMfs.find(m => m.key === k) || {}).value;

(async () => {
  // ── rules ──
  await at('figures: value is the taxable value, 3% GST on top, HSN 710812', async () => {
    const l = rules.invoiceLine({ purity: '22', weight: '10.5', value: '125475', orderName: '#1080', orderSerial: 'TM27-KAHSR-00042' });
    assert.deepStrictEqual([l.taxable, l.gst, l.amount], [125475, 3764.25, 129239.25]);
    assert.strictEqual(l.rate, 11950);
    assert.match(l.title, /^Old gold 22K, 10\.5 g @ ₹11950\/g — against #1080 \/ TM27-KAHSR-00042$/);
    const p = Object.fromEntries(l.properties.map(x => [x.name, x.value]));
    assert.strictEqual(p.HSN, '710812'); assert.strictEqual(p['Taxable Value'], 'Rs125475.00'); assert.strictEqual(p.GST, 'Rs3764.25');
    assert.strictEqual(p._old_gold, '1'); assert.strictEqual(p._gross_wt, '10.5');
  });
  await at('figures: no value typed → weight × rate; fractional karat and "22K" both read', async () => {
    assert.strictEqual(rules.invoiceLine({ purity: '22K', weight: 2, rate: 11950, orderName: '#1' }).taxable, 23900);
    assert.strictEqual(rules.invoiceLine({ purity: 17.5, weight: 1, rate: 9000, orderName: '#1' }).purity, 17.5);
  });
  await at('figures: missing or impossible inputs are named, nothing is computed', async () => {
    const l = rules.invoiceLine({ purity: '30', weight: '', orderName: '#1' });
    assert.deepStrictEqual(l.errors, ['purity (karat, 1–24)', 'weight in grams', 'rate per gram or value']);
  });
  await at('prefill: the credited rate (value ÷ weight) when the order has both, else today\'s table rate', async () => {
    const rate = (k) => shopify.buyingRateFor({ base_24k: 13000, sale_rates: { 22: 11950 } }, k);
    assert.deepStrictEqual(rules.prefill({ old_gold_purity: '22', old_gold_weight: '10', old_gold_value: '118000' }, rate),
      { purity: 22, weight: 10, value: 118000, rate: 11800, tableRate: 11950, fromOrder: true });
    assert.strictEqual(rules.prefill({ old_gold_purity: '22', old_gold_weight: '2' }, rate).value, 23900);
    assert.strictEqual(rules.prefill({}, rate).fromOrder, false);
  });

  // ── routes ──
  await at('a draft not yet converted only says so', async () => {
    reset(); state.drafts['77'] = { id: 77, name: '#D77', status: 'open', tags: '' };
    const r = await status('draft', '77');
    assert.strictEqual(r.body.state, 'not_converted');
  });
  await at('a converted draft opens its order, prefilled from the order\'s old-gold fields', async () => {
    reset({ old_gold_purity: '22', old_gold_weight: '10', old_gold_value: '118000' });
    state.drafts['77'] = { id: 77, name: '#D77', status: 'completed', order_id: 1080, tags: '' };
    const r = await status('draft', '77');
    assert.strictEqual(r.body.state, 'ready'); assert.strictEqual(r.body.order.name, '#1080');
    assert.strictEqual(r.body.prefill.rate, 11800); assert.strictEqual(r.body.invoice, null); assert.strictEqual(r.body.originAllowed, true);
  });
  await at('raise: one B2B draft KA-HSR → MH-HQ, AURA number, b2b-issued, details saved, order marked', async () => {
    reset();
    const r = await raise({ purity: '22', weight: '10', value: '118000' });
    assert.strictEqual(r.code, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.number, 'AURA-KAHSR-0004');
    const d = state.drafts[r.body.draft.id];
    assert.match(d.tags, /old-gold-invoice/); assert.match(d.tags, /b2b-issued/);
    assert.strictEqual(d.line.originalUnitPriceWithCurrency.amount, '121540.00');
    assert.strictEqual(d.line.taxable, false);
    const dmf = Object.fromEntries(state.draftMfs[r.body.draft.id].map(m => [m.key, m.value]));
    assert.strictEqual(dmf.state_code, 'KA-HSR'); assert.strictEqual(dmf.delivery_code, 'MH-HQ'); assert.strictEqual(dmf.ship_outside_codes, 'No');
    assert.strictEqual(omf('old_gold_invoice'), 'AURA-KAHSR-0004'); assert.strictEqual(omf('old_gold_invoice_draft'), r.body.draft.id);
    const det = state.details[0].details;
    assert.deepStrictEqual([det.taxable, det.gst, det.amount, det.from, det.to, det.source], [118000, 3540, 121540, 'KA-HSR', 'MH-HQ', 'old_gold']);
  });
  await at('raise twice: refused with the existing number, no second draft', async () => {
    reset(); await raise({ purity: 22, weight: 10, value: 118000 });
    const r = await raise({ purity: 22, weight: 10, value: 118000 });
    assert.strictEqual(r.code, 409); assert.match(r.body.error, /already has old-gold invoice AURA-KAHSR-0004/); assert.strictEqual(state.created, 1);
  });
  await at('a failure after the draft was made: the retry finishes the SAME draft with the corrected figures', async () => {
    reset(); state.failMintOnce = true;
    const first = await raise({ purity: 22, weight: 10, value: 118000 });
    assert.strictEqual(first.code, 500); assert.strictEqual(state.created, 1);
    const r = await raise({ purity: 22, weight: 10, value: 119000 });
    assert.strictEqual(r.code, 200); assert.strictEqual(state.created, 1);
    assert.strictEqual(state.drafts['501'].line.originalUnitPriceWithCurrency.amount, '122570.00');
  });
  await at('another store\'s order, a cancelled order, or missing figures: refused, nothing created', async () => {
    reset({ state_code: 'MH-HQ' }); assert.strictEqual((await raise({ purity: 22, weight: 1, value: 1 })).code, 422);
    reset({}, { cancelled_at: '2026-12-01' }); assert.strictEqual((await raise({ purity: 22, weight: 1, value: 1 })).code, 409);
    reset(); const r = await raise({ purity: 22 }); assert.strictEqual(r.code, 422); assert.ok(r.body.missing.includes('weight in grams'));
    assert.strictEqual(state.created, 0);
  });
  await at('cancel: needs a reason, voids the number, marks the draft, frees the order for a new invoice', async () => {
    reset(); const first = await raise({ purity: 22, weight: 10, value: 118000 });
    assert.strictEqual((await cancel('')).code, 422);
    const c = await cancel('wrong weight');
    assert.strictEqual(c.code, 200); assert.strictEqual(state.ledger[0].status, 'cancelled');
    const d = state.drafts[first.body.draft.id];
    assert.match(d.tags, /b2b-cancelled/); assert.doesNotMatch(d.tags, /b2b-issued/);
    assert.strictEqual(state.draftMfs[first.body.draft.id].find(m => m.key === 'serial_code').value, 'AURA-KAHSR-0004 (CANCELLED)');
    assert.strictEqual(omf('old_gold_invoice'), undefined); assert.match(omf('old_gold_invoice_cancelled'), /AURA-KAHSR-0004 — wrong weight/);
    const again = await raise({ purity: 22, weight: 9.5, value: 112100 });
    assert.strictEqual(again.code, 200); assert.strictEqual(again.body.number, 'AURA-KAHSR-0005'); assert.strictEqual(state.created, 2);
  });
  await at('the invoice draft itself does not offer to raise another invoice', async () => {
    reset(); const r = await raise({ purity: 22, weight: 1, value: 11950 });
    assert.strictEqual((await status('draft', r.body.draft.id)).body.state, 'is_invoice');
  });

  console.log(`old-gold invoice: ${n} passed`);
})().catch((e) => { console.error('  FAILED: ' + e.message); process.exit(1); });
