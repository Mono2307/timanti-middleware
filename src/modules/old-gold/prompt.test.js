'use strict';
const assert = require('assert');
const Module = require('module');

// Stub core/shopify before prompt.js loads it.
const calls = [];
let draftMf = [], orderMf = [];
const shopifyStub = {
  getJson: async (p) => { calls.push(['get', p]); return { metafields: p.startsWith('draft_orders') ? draftMf : orderMf }; },
  postJson: async (p, body) => { calls.push(['post', p, body]); return {}; },
};
const origLoad = Module._load;
Module._load = function (req, parent, ...rest) {
  if (/core[\\/]shopify$/.test(req)) return shopifyStub;
  return origLoad.call(this, req, parent, ...rest);
};
const p = require('./prompt');

const mf = (o) => Object.entries(o).map(([key, value]) => ({ namespace: 'custom', key, value }));
const log = { info() {}, warn() {}, error() {} };
let n = 0;
const ok = (name, fn) => Promise.resolve().then(fn).then(() => { n++; console.log(`  ✓ ${name}`); });

(async () => {
  console.log('old-gold prompt');
  await ok('finds old gold on a store retail draft', () => {
    const g = p.oldGoldOf('state:KA-HSR', { state_code: 'KA-HSR', old_gold_purity: '22', old_gold_weight: '10.5', old_gold_value: '68000' });
    assert.deepStrictEqual(g, { purity: 22, weight: 10.5, value: 68000, store: 'KA-HSR' });
  });
  await ok('ignores no old gold, HQ sales, challan/B2B and old-gold-invoice drafts', () => {
    assert.strictEqual(p.oldGoldOf('', { state_code: 'KA-HSR' }), null);
    assert.strictEqual(p.oldGoldOf('', { state_code: 'MH-HQ', old_gold_weight: '5' }), null);
    assert.strictEqual(p.oldGoldOf('b2b-issued', { state_code: 'KA-HSR', old_gold_weight: '5' }), null);
    assert.strictEqual(p.oldGoldOf('old-gold-invoice, og-order:#1080', { state_code: 'KA-HSR', old_gold_weight: '5' }), null);
  });
  await ok('emails the store once and writes the marker', async () => {
    draftMf = mf({ state_code: 'KA-HSR', old_gold_purity: '22', old_gold_weight: '10.5', old_gold_value: '68000' }); orderMf = [];
    const mails = [];
    const deps = { sendEmail: async (m) => { mails.push(m); }, storeEmail: 'store@x.in', log };
    const draft = { id: 9, name: '#D300', tags: 'state:KA-HSR' };
    const a = await p.onDraftConverted(draft, 501, '#1090', deps);
    const b = await p.onDraftConverted(draft, 501, '#1090', deps);
    assert.strictEqual(a.sent, true); assert.strictEqual(b.sent, false);
    assert.strictEqual(mails.length, 1);
    assert.strictEqual(mails[0].to, 'store@x.in'); assert.strictEqual(mails[0].internal, true);
    assert.ok(/#1090/.test(mails[0].subject) && /More actions → Old gold invoice/.test(mails[0].html) && /22K, 10\.5 g/.test(mails[0].html));
    const marker = calls.find(c => c[0] === 'post');
    assert.strictEqual(marker[1], 'orders/501/metafields.json'); assert.strictEqual(marker[2].metafield.key, p.MARK_SENT);
  });
  await ok('does not prompt an order already prompted or invoiced', async () => {
    draftMf = mf({ state_code: 'KA-HSR', old_gold_weight: '4' });
    const mails = [];
    const deps = { sendEmail: async (m) => { mails.push(m); }, storeEmail: 'store@x.in', log };
    orderMf = mf({ old_gold_invoice: 'AURA-KAHSR-0007' });
    assert.strictEqual((await p.onDraftConverted({ id: 10, name: '#D301', tags: '' }, 502, '#1091', deps)).sent, false);
    orderMf = mf({ old_gold_prompt_sent: '2026-12-24T10:00:00Z' });
    assert.strictEqual((await p.onDraftConverted({ id: 11, name: '#D302', tags: '' }, 503, '#1092', deps)).sent, false);
    assert.strictEqual(mails.length, 0);
  });
  await ok('a failed email is retried on the next webhook', async () => {
    draftMf = mf({ state_code: 'KA-TEST', old_gold_value: '5000' }); orderMf = [];
    let fail = true; const mails = [];
    const deps = { sendEmail: async (m) => { if (fail) throw new Error('resend down'); mails.push(m); }, storeEmail: 's@x.in', log };
    assert.strictEqual((await p.onDraftConverted({ id: 12, name: '#D303', tags: '' }, 504, '#1093', deps)).sent, false);
    fail = false;
    assert.strictEqual((await p.onDraftConverted({ id: 12, name: '#D303', tags: '' }, 504, '#1093', deps)).sent, true);
    assert.strictEqual(mails.length, 1);
  });
  console.log(`  ${n} passed`);
})().catch(e => { console.error(e); process.exit(1); });
