// Partial refund on an order: the per-piece checks, the record-only gateway rule, and the save route
// end to end against a fake Shopify, ledger and mailer.
const assert = require('assert');
process.env.SUPABASE_URL         ||= 'https://partial-refund-test.invalid';
process.env.SUPABASE_SERVICE_KEY ||= 'not-a-real-key';
process.env.SHOPIFY_STORE_URL    ||= 'https://partial-refund-test.invalid';

const state = {};
const reset = (mf = {}, tx = [{ id: 11, kind: 'sale', status: 'success', gateway: 'manual' }], order = {}) => Object.assign(state, {
  order: { id: 1090, name: '#1090', email: 'buyer@example.com', currency: 'INR', total_price: '200000.00', cancelled_at: null,
    billing_address: { first_name: 'Asha' },
    line_items: [
      { id: 1, title: 'Solitaire Ring', variant_title: '14', sku: 'R|X|18', price: '150000.00', quantity: 1, discount_allocations: [{ amount: '10000.00' }] },
      { id: 2, title: 'Stud Earrings', sku: 'E|Y|18', price: '60000.00', quantity: 1, discount_allocations: [] },
      { id: 3, title: 'Exchange adjustment', price: '-20000.00', quantity: 1 },
    ], ...order },
  mf: { amount_paid: '180000', ...mf }, tx, refunds: [], emails: [], ledgerStamps: [], synced: 0, shopifyFails: false,
});
const shopify = require('../../core/shopify');
shopify.getJson = async (p) => {
  if (p === 'orders/1090.json') return { order: state.order };
  if (p === 'orders/1090/metafields.json') return { metafields: Object.entries(state.mf).map(([key, value]) => ({ namespace: 'custom', key, value })) };
  if (p === 'orders/1090/transactions.json') return { transactions: state.tx };
  throw new Error('unexpected GET ' + p);
};
shopify.postJson = async (p, b) => {
  if (state.shopifyFails) throw Object.assign(new Error('422'), { response: { data: { errors: { amount: ['exceeds'] } } } });
  state.refunds.push(b.refund); return { refund: { id: 777 } };
};
require('../../core/metafields').updateOrderMetafields = async (_id, patch) => { Object.assign(state.mf, patch); };
require('../after-sales/session_token').verifySessionToken = () => ({});
const email = require('../../integrations/email');
email.sendEmail = async (m) => { state.emails.push(m); };

const pr = require('./partial_refund');
const supabase = { from: () => {
  const q = { update: (row) => { q.row = row; return q; }, eq: (c, v) => { if (c === 'serial_code') state.ledgerStamps.push(v); return q; } };
  return q;
} };
const routes = {};
const app = { get: (p, ...h) => { routes[`GET ${p}`] = h.at(-1); }, post: (p, ...h) => { routes[`POST ${p}`] = h.at(-1); } };
pr.register(app, { supabase, handleOrderRefundSync: async (o) => { assert.match(o.tags, /sync-refund/); state.synced++; } });
const call = async (key, body) => {
  const res = { code: 200, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  await routes[key]({ params: { orderId: '1090' }, body, headers: {} }, res);
  return res;
};
const save = (b) => call('POST /api/partial-refund/:orderId', { mode: 'bank transfer', reference: 'UTR123', date: '2026-12-22', ...b });

let n = 0;
const at = async (name, fn) => { await fn(); n++; console.log('  ok  ' + name); };

(async () => {
  await at('lines: sold value net of the line discount; the negative adjustment line is not refundable', async () => {
    reset();
    const lines = pr.refundableLines(state.order, state.mf);
    assert.deepStrictEqual(lines.map(l => [l.id, l.value, l.left]), [['1', 140000, 140000], ['2', 60000, 60000]]);
    assert.strictEqual(lines[0].title, 'Solitaire Ring — 14');
  });
  await at('record-only rule: manual gateway yes; GoKwik or no payment → skipped with the reason', async () => {
    assert.ok(pr.recordOnlyParent([{ id: 1, kind: 'sale', status: 'success', gateway: 'manual' }]).parent);
    const g = pr.recordOnlyParent([{ id: 1, kind: 'sale', status: 'success', gateway: 'gokwik' }]);
    assert.strictEqual(g.parent, null); assert.match(g.why, /gokwik/);
    assert.match(pr.recordOnlyParent([]).why, /no payment/);
  });
  await at('save: our leg + pieces, ledger sync, Shopify record (notify off, no line items), itemised email', async () => {
    reset();
    const r = await save({ lines: [{ lineItemId: '1', amount: '5000' }, { lineItemId: '2', amount: '2,500' }] });
    assert.strictEqual(r.code, 200, JSON.stringify(r.body));
    assert.deepStrictEqual([state.mf.refund_1_value, state.mf.refund_1_mode, state.mf.refund_1_ref, state.mf.refund_1_date], ['7500.00', 'bank transfer', 'UTR123', '2026-12-22']);
    assert.deepStrictEqual(JSON.parse(state.mf.refund_1_items).map(i => [i.line_item_id, i.amount]), [['1', 5000], ['2', 2500]]);
    assert.strictEqual(state.synced, 1);
    const sr = state.refunds[0];
    assert.strictEqual(sr.notify, false); assert.ok(!sr.refund_line_items);
    assert.deepStrictEqual(sr.transactions, [{ parent_id: 11, amount: '7500.00', kind: 'refund', gateway: 'manual' }]);
    assert.strictEqual(state.emails.length, 1);
    assert.match(state.emails[0].html, /Solitaire Ring/); assert.match(state.emails[0].html, /Stud Earrings/); assert.match(state.emails[0].html, /UTR123/);
    const h = state.emails[0].html;
    assert.match(h, /Order #1090/); assert.match(h, /Refund request confirmation/); assert.match(h, /up to 4 weeks/);
    assert.ok(!/balance due/i.test(h), 'never a balance due'); assert.ok(!/background:#000000; border-radius:6px/.test(h), 'no black amount box');
    assert.ok(!/original payment method/.test(h), 'a bank transfer is not the original method');
    assert.deepStrictEqual(state.ledgerStamps, ['#1090-R1']);
    assert.strictEqual(r.body.warning, undefined);
  });
  const old = { refunds: [{ created_at: '2026-12-17T10:00:00+05:30', transactions: [{ kind: 'refund', status: 'success', amount: '46350.00' }], refund_line_items: [] }] };
  await at('a refund Shopify already has: recorded once, dated as Shopify has it, no reference needed, no email unless asked', async () => {
    reset({}, undefined, old);
    const o = { lines: [{ lineItemId: '2', amount: '46350' }], mode: 'card', reference: '', date: '' };
    const r = await save(o);
    assert.strictEqual(r.code, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.existing, true);
    assert.strictEqual(state.refunds.length, 0, 'never a second Shopify refund');
    assert.strictEqual(state.emails.length, 0);
    assert.deepStrictEqual([state.mf.refund_1_value, state.mf.refund_1_date, state.synced], ['46350.00', '2026-12-17', 1]);
    assert.deepStrictEqual(pr.unrecordedShopifyRefunds(state.order, state.mf), [], 'now recorded, so not offered again');
    reset({}, undefined, old);
    await save({ ...o, existing: true, notify: true });
    assert.deepStrictEqual([state.refunds.length, state.emails.length], [0, 1]);
  });
  await at('a different amount on that order is a new refund: reference needed, and Shopify gets it', async () => {
    reset({}, undefined, old);
    assert.strictEqual((await save({ lines: [{ lineItemId: '1', amount: '5000' }], reference: '' })).code, 422);
    assert.strictEqual((await save({ lines: [{ lineItemId: '1', amount: '5000' }] })).code, 200);
    assert.strictEqual(state.refunds.length, 1);
  });
  await at('a second refund goes to slot 2 and counts what each piece already had back', async () => {
    reset({ refund_1_value: '7500', refund_1_mode: 'upi', refund_1_items: JSON.stringify([{ line_item_id: '2', amount: 58000 }]) });
    const over = await save({ lines: [{ lineItemId: '2', amount: '2500' }] });
    assert.strictEqual(over.code, 422); assert.match(over.body.missing.join(), /Stud Earrings: at most ₹2000/);
    const ok = await save({ lines: [{ lineItemId: '2', amount: '2000' }] });
    assert.strictEqual(ok.code, 200); assert.strictEqual(state.mf.refund_2_value, '2000.00');
  });
  await at('refused: more than paid-and-not-refunded, no pieces, no mode, or no reference for a transfer', async () => {
    reset({ amount_paid: '5000' });
    assert.match((await save({ lines: [{ lineItemId: '1', amount: '6000' }] })).body.missing.join(), /more than the ₹5000/);
    reset();
    const r = await save({ lines: [], mode: 'cheque', reference: '' });
    assert.deepStrictEqual(r.body.missing, ['at least one piece with an amount', 'the refund mode']);
    assert.match((await save({ lines: [{ lineItemId: '1', amount: 1 }], reference: '' })).body.missing.join(), /UTR/);
    assert.strictEqual((await save({ lines: [{ lineItemId: '1', amount: 1 }], mode: 'cash', reference: '' })).code, 200);
  });
  await at('a GoKwik-paid order: saved and emailed, but NOT recorded in Shopify, and staff are told why', async () => {
    reset({}, [{ id: 12, kind: 'sale', status: 'success', gateway: 'gokwik' }]);
    const r = await save({ lines: [{ lineItemId: '1', amount: 1000 }] });
    assert.strictEqual(r.code, 200); assert.strictEqual(state.refunds.length, 0); assert.match(r.body.warning, /gokwik/);
    assert.strictEqual(state.emails.length, 1);
  });
  await at('Shopify refusing the record keeps our refund and says how to finish it', async () => {
    reset(); state.shopifyFails = true;
    const r = await save({ lines: [{ lineItemId: '1', amount: 1000 }] });
    assert.strictEqual(r.code, 200); assert.strictEqual(state.mf.refund_1_value, '1000.00'); assert.match(r.body.warning, /by hand/);
  });
  await at('notify off: nothing emailed; and no email address is a warning, not a failure', async () => {
    reset(); await save({ lines: [{ lineItemId: '1', amount: 1000 }], notify: false });
    assert.strictEqual(state.emails.length, 0);
    reset({}, undefined, { email: '' });
    const r = await save({ lines: [{ lineItemId: '1', amount: 1000 }] });
    assert.strictEqual(r.code, 200); assert.match(r.body.warning, /no customer email/);
  });

  console.log(`partial refund: ${n} passed`);
})().catch((e) => { console.error('  FAILED: ' + e.message); process.exit(1); });
