// POST /api/recon end to end: real routes, real builder, Shopify and Supabase stubbed. Invented data.
const assert = require('assert');
process.env.SUPABASE_URL = 'https://recon-run.invalid'; process.env.SUPABASE_SERVICE_KEY = 'x';
process.env.SHOPIFY_STORE_URL = 'https://recon-run.invalid'; process.env.SHEET_API_SECRET = 'sheet-key';

// Supabase: just enough of the query builder, over plain arrays.
const db = { recon_records: [], recon_overrides: [], credit_instruments: [], buy_plans: [], savings_plans: [] };
let tablesExist = true;
const KEY = { recon_records: r => r.kind + '|' + r.key, recon_overrides: r => r.txn_id };
const from = (table) => {
  let op = 'select', arg, lo = 0, hi = 1e9;
  const q = { select: () => q, order: () => q, eq: () => q, gte: () => q, lte: () => q, range: (a, b) => { lo = a; hi = b; return q; },
    upsert: (rows) => { op = 'upsert'; arg = rows; return q; }, delete: () => { op = 'delete'; return q; }, in: (_c, ids) => { arg = ids; return q; },
    then: (ok, no) => Promise.resolve().then(() => {
      if (!tablesExist && /^recon_/.test(table)) return { data: null, error: { message: 'relation does not exist' } };
      const t = db[table];
      if (op === 'upsert') for (const r of JSON.parse(JSON.stringify(arg))) { const i = t.findIndex(x => KEY[table](x) === KEY[table](r)); if (i < 0) t.push(r); else t[i] = r; }
      else if (op === 'delete') db[table] = t.filter(r => !arg.includes(r.txn_id));
      return { data: op === 'select' ? t.slice(lo, hi + 1) : null, error: null };
    }).then(ok, no) };
  return q;
};
const stub = (p, exports) => { const f = require.resolve(p); require.cache[f] = { id: f, filename: f, loaded: true, exports }; };
stub('../../core/supabase', { supabase: { from } });
stub('../../core/shopify', { getShopifyToken: async () => 'tok' });

const axios = require('axios');
const mf = (o) => ({ edges: Object.entries(o).map(([key, value]) => ({ node: { key, value: String(value) } })) });
let shopifyRefund = 0;
axios.post = async (_u, b) => (/refundLineItems/.test(b.query) ? { data: { data: { orders: { pageInfo: { hasNextPage: false }, edges: shopifyRefund ? [{ node: { name: '#1', refunds: [
  { createdAt: '2030-03-14T00:00:00Z', totalRefundedSet: { shopMoney: { amount: String(shopifyRefund) } }, refundLineItems: { edges: [] } }] } }] : [] } } } } : { data: { data: { orders: { pageInfo: { hasNextPage: false }, edges: [{ node: { id: 'gid://shopify/Order/11', name: '#1', createdAt: '2030-03-10T08:00:00Z',
  customer: { displayName: 'Asha Verma' }, shippingAddress: { provinceCode: 'KA' }, totalPriceSet: { shopMoney: { amount: '150000' } }, subtotalPriceSet: { shopMoney: { amount: '150000' } },
  metafields: mf({ state_code: 'KA-HSR', amount_paid: 31000, amount_to_be_collected: 31000, installment_1_value: 31000, installment_1_mode: 'upi', installment_1_date: '2030-03-02',
    refund_1_value: 1000, refund_1_mode: 'card', refund_1_date: '2030-03-12', amount_refunded: 1000 }),
  lineItems: { edges: [{ node: { id: 'gid://shopify/LineItem/71', title: 'Ring', quantity: 1, originalTotalSet: { shopMoney: { amount: '150000' } } } }] } } }] } } } });
axios.get = async (url) => ({ headers: {}, data: { draft_orders: /status=completed/.test(url) ? [{ id: 5, name: '#D5', order_id: 11, created_at: '2030-03-02T08:00:00Z', customer: { phone: '+919000000001' } }] : [] } });

const pine = (amount, id) => Buffer.from(`Txn Status,Type,Amount,Transaction ID,Customer Payment Mode ID,Name,Payment Mode,Date,Bill Invoice\nsuccess,SALE,${amount},${id},,,UPI,02/03/2030 01:00:00 PM,\n`).toString('base64');

(async () => {
  const express = require('express');
  const app = express();
  require('./routes').register(app, {});
  const srv = app.listen(0);
  const base = `http://127.0.0.1:${srv.address().port}`;
  const post = async (body, secret) => { const r = await fetch(base + '/api/recon', { method: 'POST', headers: { 'Content-Type': 'application/json', ...(secret ? { 'x-sheet-secret': secret } : {}) }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
  const files = [{ name: '2030-03/All transactions.csv', contentBase64: pine(31000, 'P1') }];
  let n = 0; const ok = (name) => { n++; console.log('  ok  ' + name); };
  try {
    let r = await post({ files });
    assert.strictEqual(r.status, 200, JSON.stringify(r.body));
    assert.strictEqual(r.body.rows[0].OrderRef, '#1');
    assert.deepStrictEqual([r.body.rows[0].Confidence, r.body.rows[0].PaidBy], ['MEDIUM', 'Not shown by the gateway']);   // one proof: the recorded date
    assert.strictEqual(r.body.saved, false);
    assert.strictEqual(db.recon_records.length, 0);
    ok('without the secret: reconciles against live orders, stores nothing');

    r = await post({ files }, 'wrong');
    assert.strictEqual(r.body.saved, false);
    ok('a wrong secret is no secret');

    r = await post({ files }, 'sheet-key');
    assert.strictEqual(r.body.saved, true, r.body.saveError);
    assert.ok(db.recon_records.some(x => x.kind === 'pine_txn' && x.key === 'P1') && db.recon_records.some(x => x.kind === 'doc' && x.key === '#1'));
    ok('with the secret: payments and documents are remembered');

    r = await post({ files: [{ name: '2030-04/All transactions.csv', contentBase64: pine(777, 'P2') }], overrides: { P2: 'UNLINKED' } }, 'sheet-key');
    assert.deepStrictEqual(r.body.rows.map(x => [x.TxnID, x.OrderRef, x.MatchMethod]).sort(), [['P1', '#1', 'INSTALMENT'], ['P2', 'UNLINKED', 'MANUAL']]);
    ok('next month alone still shows last month, and applies a correction');

    r = await post({ files: [] }, 'sheet-key');
    assert.strictEqual(r.body.rows.find(x => x.TxnID === 'P2').MatchMethod, 'MANUAL');
    ok('the correction is kept');
    r = await post({ files: [], overrides: { P2: 'AUTO' } }, 'sheet-key');
    assert.strictEqual(r.body.rows.find(x => x.TxnID === 'P2').MatchMethod, 'UNLINKED');
    assert.strictEqual(db.recon_overrides.length, 0);
    ok('AUTO hands it back to the matcher');

    const get = async (p) => (await fetch(base + p)).json();
    const s = await get('/api/sales-report?from=2030-03-01&to=2030-03-31');
    assert.strictEqual(s.rows[0].refund_check, 'Recorded, settlement file not in yet');
    assert.ok(!('_meta' in s.rows[0]));
    const a = await get('/api/adjustment-report?from=2030-03-01&to=2030-03-31');
    assert.strictEqual(a.rows[0].refund_check, 'Recorded, settlement file not in yet');
    ok('Sales and Adjustments say how each refund stands, and carry no internals');

    assert.strictEqual(s.rows[0].refund_this_piece, 1000);
    assert.strictEqual(a.rows[0].refund_pieces, 'Ring ₹1000');
    shopifyRefund = 700;
    const s2 = await get('/api/sales-report?from=2030-03-01&to=2030-03-31');
    const a2 = await get('/api/adjustment-report?from=2030-03-01&to=2030-03-31');
    r = await post({ files: [] }, 'sheet-key');
    assert.deepStrictEqual([s2.rows[0].refund_only_in_shopify, a2.rows[0].refund_only_in_shopify, s2.rows[0].refund_this_piece], [700, '700.00', 1700]);
    assert.ok(r.body.checks.some(c => /only in shopify/.test(c.Check) && c.Ref === '#1' && c.Amount === '700.00'));
    ok('a refund made with Shopify\'s own button is on all three reports, against its piece');

    tablesExist = false;
    r = await post({ files }, 'sheet-key');
    assert.strictEqual(r.body.rows[0].OrderRef, '#1');
    assert.ok(!r.body.saved && /does not exist/.test(r.body.saveError));
    assert.strictEqual((await get('/api/sales-report?from=2030-03-01&to=2030-03-31')).rows[0].refund_check, '');
    ok('before the tables exist everything still runs, and says it was not saved');
    console.log(`\n${n} checks passed`);
  } finally { srv.close(); }
})().catch(e => { console.error(e); process.exit(1); });
