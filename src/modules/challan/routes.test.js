// The make / cancel routes end to end against a fake Shopify and ledger: which document is made, on which
// draft, at what number — the parts where a mistake prints a wrong GST document.
const assert = require('assert');
process.env.SUPABASE_URL         ||= 'https://challan-test.invalid';
process.env.SUPABASE_SERVICE_KEY ||= 'not-a-real-key';
process.env.SHOPIFY_STORE_URL    ||= 'https://challan-test.invalid';

const state = { draft: null, mfs: [], ledger: [], priced: [] };
const shopify = require('../../core/shopify');
shopify.getJson = async (p) => (p.includes('metafields') ? { metafields: state.mfs } : { draft_order: { ...state.draft } });
shopify.putJson = async (p, b) => { if (b.draft_order) Object.assign(state.draft, b.draft_order); else state.mfs.find(m => p.includes(m.id)).value = b.metafield.value; };
shopify.postJson = async (p, b) => { state.mfs.push({ id: `mf${state.mfs.length}`, ...b.metafield }); };
require('../after-sales/session_token').verifySessionToken = () => ({});
const serialization = require('../serialization');
serialization.mintSerial = async (_d, { docType, storeCode, resourceId }) => {
  const row = { doc_type: docType, serial_code: `${docType === 'b2b' ? 'AURA' : 'DC'}-${storeCode.replace('-', '')}-0001`, status: 'active', resource_id: resourceId };
  state.ledger.push(row); return row;
};
serialization.cancelSerial = async (_d, { docType }) => { state.ledger.find(r => r.doc_type === docType).status = 'cancelled'; };
serialization.saveSerialDetails = async () => ({ saved: true });   // no ledger write from a test

const supabase = { from: () => ({ select: () => ({ in: () => ({ eq: async (_c, id) => ({ data: state.ledger.filter(r => r.resource_id === id) }) }) }) }) };
const challan = {
  enabled: true,
  computeChallanReprice: async () => ({ preview: [{ title: 'Ring', quantity: 1, current: 150000, challan: 100000 }] }),
  applyChallanReprice: async (d, tags, _t, opts) => { state.priced.push(opts.gst); state.draft.tags = tags; return { preview: [] }; },
};
const routes = {};
const app = { get: (p, ...h) => { routes[`GET ${p}`] = h.at(-1); }, post: (p, ...h) => { routes[`POST ${p}`] = h.at(-1); } };
require('./routes').register(app, { supabase, challan, getShopifyToken: async () => 't' });
const call = async (key, body) => {
  const res = { code: 200, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
  await routes[key]({ params: { draftId: '9' }, body, headers: {} }, res);
  return res;
};
const make = (b) => call('POST /api/challan/:draftId/make', b);
const reset = (tags = '', mfs = []) => Object.assign(state, {
  ledger: [], priced: [], mfs,
  draft: { id: 9, name: '#D9', status: 'open', tags, total_price: '150000', line_items: [{ price: '150000' }], shipping_address: { name: 'Buyer', address1: '1 Rd', city: 'Pune', province: 'Maharashtra', province_code: 'MH' } },
});
let n = 0;
const at = async (name, fn) => { await fn(); n++; console.log('  ok  ' + name); };

(async () => {
  await at('B2B store to store: AURA number, GST on, b2b-issued tag', async () => {
    reset(); const r = await make({ kind: 'b2b', origin: 'KA-HSR', deliveryCode: 'MH-HQ' });
    assert.strictEqual(r.body.number, 'AURA-KAHSR-0001'); assert.deepStrictEqual(state.priced, [true]); assert.strictEqual(state.draft.tags, 'b2b-issued');
  });
  await at('no kind sent (older app version) still makes a challan without GST', async () => {
    reset(); const r = await make({ origin: 'KA-HSR', deliveryCode: 'MH-HQ' });
    assert.strictEqual(r.body.number, 'DC-KAHSR-0001'); assert.deepStrictEqual(state.priced, [false]); assert.strictEqual(state.draft.tags, 'dc-issued');
  });
  await at('outside buyer without a GSTIN: refused, nothing numbered or priced', async () => {
    reset(); const r = await make({ kind: 'b2b', origin: 'KA-HSR', shipOutside: true });
    assert.strictEqual(r.code, 422); assert.strictEqual(state.ledger.length, 0); assert.strictEqual(state.priced.length, 0);
  });
  await at('outside buyer with a GSTIN: it is tagged for the template', async () => {
    reset(); const r = await make({ kind: 'b2b', origin: 'KA-HSR', shipOutside: true, gstin: '27abbca3309b1zb' });
    assert.strictEqual(r.code, 200); assert.strictEqual(state.draft.tags, 'gstin:27ABBCA3309B1ZB, b2b-issued');
  });
  await at('a customer sale draft is refused for both documents', async () => {
    for (const kind of ['b2b', 'challan']) {
      reset('', [{ id: 'x', namespace: 'custom', key: 'installment_1_value', value: '5000' }]);
      const r = await make({ kind, origin: 'KA-HSR', deliveryCode: 'MH-HQ' });
      assert.strictEqual(r.code, 409); assert.match(r.body.error, /new draft order/); assert.strictEqual(state.ledger.length, 0);
    }
  });
  await at('a draft with a challan cannot also take a B2B sale', async () => {
    reset(); await make({ kind: 'challan', origin: 'KA-HSR', deliveryCode: 'MH-HQ' });
    const r = await make({ kind: 'b2b', origin: 'KA-HSR', deliveryCode: 'MH-HQ' });
    assert.strictEqual(r.code, 409); assert.strictEqual(state.ledger.length, 1);
  });
  await at('pressing Make twice keeps the number and prices once', async () => {
    reset(); await make({ kind: 'b2b', origin: 'KA-HSR', deliveryCode: 'MH-HQ' }); await make({ kind: 'b2b', origin: 'KA-HSR', deliveryCode: 'MH-HQ' });
    assert.strictEqual(state.ledger.length, 1); assert.strictEqual(state.priced.length, 1);
  });
  await at('a duplicated challan draft is repriced as a B2B sale and loses the old tag', async () => {
    reset('dc-issued'); await make({ kind: 'b2b', origin: 'KA-HSR', deliveryCode: 'MH-HQ' });
    assert.strictEqual(state.draft.tags, 'b2b-issued'); assert.deepStrictEqual(state.priced, [true]);
  });
  await at('cancel voids the B2B number, marks the draft, and Make then refuses', async () => {
    reset(); await make({ kind: 'b2b', origin: 'KA-HSR', deliveryCode: 'MH-HQ' });
    const r = await call('POST /api/challan/:draftId/cancel', { reason: 'wrong store' });
    assert.strictEqual(r.body.number, 'AURA-KAHSR-0001'); assert.strictEqual(state.draft.tags, 'b2b-cancelled');
    assert.strictEqual((await make({ kind: 'b2b', origin: 'KA-HSR', deliveryCode: 'MH-HQ' })).code, 409);
  });
  await at('status shows both totals', async () => {
    reset(); const r = await call('GET /api/challan/:draftId');
    assert.strictEqual(r.body.preview.total, 100000); assert.strictEqual(r.body.preview.totalWithGst, 103000);
  });
  console.log(`challan routes: ${n} passed`);
})().catch((e) => { console.error(e); process.exit(1); });
