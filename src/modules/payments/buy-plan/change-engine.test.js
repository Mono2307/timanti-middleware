'use strict';
/**
 * A buy plan product change through the REAL pricing engine (server.js), against an in-memory Shopify.
 *
 * WHY: change.test.js and sweep.test.js stub the reprice. The locked gold rate is handed to the engine in
 * custom.gold_rate, and the engine's own clean-up of per-piece fields (wipeStalePositionalPricing) runs
 * first, on a line-up that has just changed: it deleted that rate, so the piece was priced at today's.
 * Only the two together show it. Nothing leaves this process.
 */
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const Module = require('module');

const ROOT = process.env.ENGINE_ROOT || path.join(__dirname, '..', '..', '..', '..');
const BASE = 'https://change-engine.invalid';
Object.assign(process.env, { SUPABASE_URL: 'https://x.invalid', SUPABASE_SERVICE_KEY: 'x', SHOPIFY_STORE_URL: BASE,
  SHOPIFY_ACCESS_TOKEN: 'x', SHOPIFY_CLIENT_ID: '', SHOPIFY_CLIENT_SECRET: '' });

const TODAY = 11000, DAY1 = 10000;
const variant = (wt, rate = TODAY, dia = 20000, mk = 4000) => ({ net_wt: wt, gross_weight_g: wt + 0.2, gold_rate: rate,
  price_breakup_gold: wt * rate, price_breakup_diamond: dia, price_breakup_making: mk, jewel_code: 'T' + wt });
const VARIANTS = { 11: variant(2), 12: variant(2.5), 13: variant(2, 14000), 21: variant(3), 31: variant(1.5) };
const PRODUCT = { totaldiamondweight: 0.5 };

let S, mfId = 1;
const touch = () => { S.version++; };
const setMf = (key, value) => { const m = S.mfs.find(x => x.key === key); if (m) m.value = String(value); else S.mfs.push({ id: mfId++, namespace: 'custom', key, value: String(value) }); };
const mf = (key) => S.mfs.find(x => x.key === key)?.value;
const list = (o) => Object.entries(o).map(([key, value], i) => ({ id: 900 + i, namespace: 'custom', key, value: String(value) }));
const total = () => { S.draft.total_price = S.draft.line_items.reduce((s, l) => s + l.price * l.quantity, 0).toFixed(2); };

function call(method, url, data) {
  const ok = (d) => ({ data: d, status: 200, headers: {} });
  let m;
  if (/graphql\.json/.test(url)) {
    const v = data.variables || {};
    if (/draftOrderUpdate/.test(data.query)) {
      if (v.input.lineItems) S.draft.line_items = v.input.lineItems.map((l, i) => {
        const vid = l.variantId && Number(l.variantId.split('/').pop());
        return { id: 5000 + i, variant_id: vid || null, product_id: vid ? Math.floor(vid / 10) : null, title: l.title || `Piece ${vid}`,
          quantity: l.quantity, price: (l.priceOverride || l.originalUnitPriceWithCurrency).amount,
          properties: (l.customAttributes || []).map(a => ({ name: a.key, value: a.value })) };
      });
      if (v.input.tags !== undefined) S.draft.tags = [].concat(v.input.tags).join(', ');
      total(); touch();
      return ok({ data: { draftOrderUpdate: { draftOrder: { id: 1, lineItems: { nodes: [] } }, userErrors: [] } } });
    }
    if (v.metafields) { for (const x of v.metafields) setMf(x.key, x.value); return ok({ data: { metafieldsSet: { metafields: [], userErrors: [] } } }); }
    return ok({ data: {} });
  }
  if (/draft_orders\/\d+\.json/.test(url)) {
    if (method === 'put') { if (data.draft_order.tags !== undefined) S.draft.tags = [].concat(data.draft_order.tags).join(', '); touch(); }
    return ok({ draft_order: JSON.parse(JSON.stringify(S.draft)) });
  }
  if ((m = url.match(/\/metafields\/(\d+)\.json/))) {
    if (method === 'delete') S.mfs = S.mfs.filter(x => x.id !== Number(m[1]));
    else if (method === 'put' && !S.frozen) S.mfs.find(x => x.id === Number(m[1])).value = String(data.metafield.value);
    return ok({});
  }
  if (/draft_orders\/\d+\/metafields\.json/.test(url)) {
    if (method === 'post') { setMf(data.metafield.key, data.metafield.value); return ok({}); }
    return ok({ metafields: JSON.parse(JSON.stringify(S.mfs)) });
  }
  if ((m = url.match(/variants\/(\d+)\/metafields/))) return ok({ metafields: list(VARIANTS[m[1]]) });
  if (/products\/\d+\/metafields/.test(url)) return ok({ metafields: list(PRODUCT) });
  return ok({});
}
const axiosFn = (c) => Promise.resolve(call((c.method || 'get').toLowerCase(), c.url, c.data));
for (const k of ['get', 'delete']) axiosFn[k] = (u) => Promise.resolve(call(k, u));
for (const k of ['post', 'put', 'patch']) axiosFn[k] = (u, d) => Promise.resolve(call(k, u, d));
axiosFn.create = () => axiosFn;
axiosFn.defaults = { headers: { common: {} } };

const query = () => { const q = new Proxy({}, { get: (_, k) => k === 'then' ? (r) => Promise.resolve({ data: [], error: null }).then(r)
  : (k === 'single' || k === 'maybeSingle') ? () => Promise.resolve({ data: null, error: null }) : () => q }); return q; };
globalThis.fetch = () => Promise.resolve({ ok: true, status: 200, json: async () => ({}), text: async () => '', headers: { get: () => null } });

const express = require(path.join(ROOT, 'node_modules', 'express'));
const wrapped = (...a) => { const app = express(...a); app.listen = () => ({ close() {}, on() {} }); return app; };
Object.setPrototypeOf(wrapped, express); Object.assign(wrapped, express);
const load = Module._load;
Module._load = function (r) {
  if (r === 'express') return wrapped;
  if (r === 'axios') return axiosFn;
  if (r === '@supabase/supabase-js') return { createClient: () => ({ from: query, rpc: async () => ({ data: [], error: null }) }) };
  return load.apply(this, arguments);
};
const real = { log: console.log, error: console.error, warn: console.warn };
const quiet = (on) => { for (const k of Object.keys(real)) console[k] = on && !process.env.VERBOSE ? () => {} : real[k]; };
quiet(true);
const file = path.join(ROOT, 'server.js');
const mod = new Module(file, module);
mod.filename = file; mod.paths = Module._nodeModulePaths(ROOT);
mod._compile(fs.readFileSync(file, 'utf8') + '\n;module.exports = { runDraftUpdateHandlers, handleDraftCreated };', file);
const engine = mod.exports;
const bp = (f) => require(path.join(ROOT, 'src/modules/payments/buy-plan', f));
const { readDraft, snapshotOf } = bp('draft');
const { changeOf, atLockedRates } = bp('change');
const final = bp('final');
quiet(false);

// Shopify sends the draft again after every write: run the handlers until a pass writes nothing.
async function settle() {
  quiet(true);
  try {
    for (let i = 0; i < 15; i++) {
      const v = S.version;
      await engine.runDraftUpdateHandlers(JSON.parse(JSON.stringify(S.draft)));
      if (S.version === v) return;
    }
  } finally { quiet(false); }
  throw new Error('the draft never settled');
}
const line = (vid, i = 0) => ({ id: 4000 + vid + i, variant_id: vid, product_id: Math.floor(vid / 10), title: `Piece ${vid}`, quantity: 1,
  price: ((VARIANTS[vid].price_breakup_gold + VARIANTS[vid].price_breakup_diamond + VARIANTS[vid].price_breakup_making) * 1.03).toFixed(2), properties: [] });
const at = (vid, rate) => Math.round((VARIANTS[vid].net_wt * rate + VARIANTS[vid].price_breakup_diamond + VARIANTS[vid].price_breakup_making) * 1.03);
const charged = () => S.draft.line_items.map(l => Math.round(l.price * l.quantity));

// A running gold plan: the pieces priced on day 1 at Rs10,000/g; today the rate is Rs11,000/g.
async function gold(vids, extra = {}) {
  S = { version: 0, mfs: [], draft: { id: 77, name: '#D77', status: 'open', tags: 'reprice, auto-dia-off', line_items: vids.map(line),
    customer: { id: 1, first_name: 'T', email: 't@x.invalid', phone: '+910000000000' } } };
  total();
  quiet(true); await engine.handleDraftCreated(S.draft); quiet(false);
  setMf('gold_rate', vids.map(() => DAY1).join(','));
  await settle();
  assert.deepStrictEqual(charged(), vids.map(v => at(v, DAY1)), 'day-1 price');
  S.draft.tags = ['buy-plan', 'rate-locked', ...(extra.tags ?? ['auto-dia-off'])].join(', ');
  for (const [k, v] of Object.entries(extra.mf || {})) setMf(k, v);
  await settle();
  const plan = { id: 1, draft_name: '#D77', mode: 'gold', snapshot: snapshotOf(await readDraft(77)) };
  return plan;
}
// Staff swap the pieces on the draft, then press Change product.
async function change(plan, lines) {
  S.draft.line_items = lines; total();
  await settle();
  assert.ok(/rate-locked/.test(S.draft.tags), 'still locked until Change product is pressed');
  const d = await readDraft(77);
  const c = await changeOf(plan, d);
  await final.startReprice(plan, d, undefined, { locked: c.keepsRate ? c.rates : null });
  await settle();
  return c;
}
const keep = () => JSON.parse(JSON.stringify(S.draft.line_items));

(async () => {
  let n = 0;
  const t = async (name, fn) => { try { await fn(); n++; console.log('  ok ', name); } catch (e) { console.log('  FAIL', name, '\n      ', e.message.split('\n').slice(0, 12).join('\n       ')); process.exitCode = 1; } };

  await t('another size: new weight, day-1 rate', async () => {
    const plan = await gold([11]);
    const c = await change(plan, [line(12)]);
    assert.ok(c.keepsRate);
    assert.deepStrictEqual(charged(), [at(12, DAY1)]);
    assert.ok(atLockedRates(S.draft.line_items, c.rates));
  });
  await t('two pieces, one size changed: both at the day-1 rate, the other price unmoved', async () => {
    const plan = await gold([11, 21]);
    const c = await change(plan, [line(12), keep()[1]]);
    assert.ok(c.keepsRate);
    assert.deepStrictEqual(charged(), [at(12, DAY1), at(21, DAY1)]);
  });
  await t('a weight typed for the old size does not carry over to the new one', async () => {
    const plan = await gold([11], { mf: { jewelcode_net_weight: '2.1' } });
    const c = await change(plan, [line(12)]);
    assert.deepStrictEqual(charged(), [at(12, DAY1)]);
    assert.ok(!mf('jewelcode_net_weight'));
    assert.ok(c.keepsRate);
  });
  await t('another design: today\'s rate', async () => {
    const plan = await gold([11]);
    const c = await change(plan, [line(21)]);
    assert.ok(!c.keepsRate);
    assert.deepStrictEqual(charged(), [at(21, TODAY)]);
  });
  await t('another gold purity: today\'s rate of that purity', async () => {
    const plan = await gold([11]);
    const c = await change(plan, [line(13)]);
    assert.ok(!c.keepsRate);
    assert.deepStrictEqual(charged(), [at(13, 14000)]);
  });
  await t('a piece added: every piece at today\'s rate', async () => {
    const plan = await gold([11]);
    const c = await change(plan, [...keep(), line(31)]);
    assert.ok(!c.keepsRate);
    assert.deepStrictEqual(charged(), [at(11, TODAY), at(31, TODAY)]);
  });
  await t('the rate could not be saved: the change stops and the draft stays locked', async () => {
    const plan = await gold([11]);
    S.draft.line_items = [line(21)]; total();
    await settle();
    S.frozen = true;
    quiet(true);
    const d = await readDraft(77);
    await assert.rejects(final.startReprice(plan, d, undefined, {}), /could not be saved/).finally(() => quiet(false));
    assert.ok(/rate-locked/.test(S.draft.tags) && !/reprice/.test(S.draft.tags), S.draft.tags);
  });
  await t('a locked draft whose piece was swapped is left alone until Change product is pressed', async () => {
    await gold([11], { tags: [] });
    S.draft.line_items = [line(12)]; total();
    await settle();
    assert.ok(!/auto-dia|reprice/.test(S.draft.tags), S.draft.tags);
    assert.strictEqual(mf('gold_rate'), String(DAY1));
  });
  console.log(`\n${n} change-through-the-engine tests passed`);
  process.exit();
})();
