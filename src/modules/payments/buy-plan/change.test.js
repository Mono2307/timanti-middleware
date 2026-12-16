process.env.SUPABASE_URL         ||= 'https://buy-plan-test.invalid';
process.env.SUPABASE_SERVICE_KEY ||= 'not-a-real-key';
process.env.SHOPIFY_STORE_URL    ||= 'https://buy-plan-test.invalid';

const assert = require('assert');
const { classifyChange, changeOf } = require('./change');
const S = require('./schedule');

let n = 0;
const t = async (name, fn) => { await fn(); n++; console.log('  ok  ' + name); };
const line = (variant_id, product_id, rate, over = {}) => ({ variant_id, product_id, title: `P${product_id}`, variant_title: `V${variant_id}`, quantity: 1, price: '50000',
  properties: rate ? [{ name: 'Gold', value: 'Rs30000' }, { name: '_gold_rate', value: String(rate) }] : [], ...over });
// Today: 18K at 11,000 (variants 1, 2, 3, 9), 14K at 8,600 (variant 4). The plan locked 18K at 10,000.
const today = { 1: 11000, 2: 11000, 3: 11000, 4: 8600, 9: 11000 };
const kind = (a, b, o = {}) => classifyChange(a, b, { today, ...o });

(async () => {
  console.log('variant or design');
  await t('another size or gold colour of the same design keeps the locked rate, not today\'s', () => {
    assert.deepStrictEqual(kind([line(1, 10, 10000)], [line(2, 10)]), { kind: 'variant', rates: [10000] });
  });
  await t('another product: a design change', () => {
    assert.strictEqual(kind([line(1, 10, 10000)], [line(9, 20)]).kind, 'design');
  });
  await t('another gold purity is not covered by the lock', () => {
    const c = kind([line(1, 10, 10000)], [line(4, 10)]);
    assert.deepStrictEqual([c.kind, c.why], ['design', 'a different gold purity']);
  });
  await t('a piece added, taken off, or in another quantity: a design change', () => {
    assert.strictEqual(kind([line(1, 10, 10000)], [line(1, 10, 10000), line(9, 20)]).kind, 'design');
    assert.strictEqual(kind([line(1, 10, 10000), line(9, 20, 10000)], [line(1, 10, 10000)]).kind, 'design');
    assert.strictEqual(kind([line(1, 10, 10000)], [line(2, 10, null, { quantity: 2 })]).kind, 'design');
  });
  await t('two pieces, one resized: each keeps its own rate, in the new order', () => {
    assert.deepStrictEqual(kind([line(1, 10, 10000), line(9, 20, 9900)], [line(9, 20, 9900), line(2, 10)]).rates, [9900, 10000]);
  });
  await t('two pieces, one swapped for another product: the whole change is a design change', () => {
    assert.strictEqual(kind([line(1, 10, 10000), line(9, 20, 9900)], [line(2, 10), line(3, 30)]).kind, 'design');
  });
  await t('two sizes of one design, one changed: the unchanged piece keeps its own line', () => {
    assert.deepStrictEqual(kind([line(1, 10, 10000), line(2, 10, 9800)], [line(3, 10), line(1, 10)]).rates, [9800, 10000]);
  });
  await t('the plan\'s own gold_rate override wins over the line property', () => {
    assert.deepStrictEqual(kind([line(1, 10, 10000)], [line(2, 10)], { oldRates: '9500.00' }).rates, [9500]);
  });

  console.log('on a plan');
  const d = { draft: { line_items: [line(2, 10)] } };
  const snapshot = { line_items: [line(1, 10, 10000)], metafields: {} };
  const rateOf = async (id) => today[id];
  await t('only a gold plan has a rate to keep', async () => {
    assert.strictEqual((await changeOf({ mode: 'gold', snapshot }, d, { rateOf })).keepsRate, true);
    const eq = await changeOf({ mode: 'equal', snapshot }, d, { rateOf });
    assert.deepStrictEqual([eq.kind, eq.keepsRate], ['variant', false]);
  });
  await t('the pieces before and after are named', async () => {
    const c = await changeOf({ mode: 'gold', snapshot }, d, { rateOf });
    assert.deepStrictEqual([c.from, c.to], ['P10 — V1', 'P10 — V2']);
  });
  await t('a rate that cannot be read stops the change rather than guessing', async () => {
    await assert.rejects(changeOf({ mode: 'gold', snapshot }, d, { rateOf: async () => { throw new Error('429'); } }), /try again/);
  });

  console.log('the lock and the money');
  const plan = (over) => ({ mode: 'gold', gold_value: 50000, total: 120000, installments: 6, start_date: '2026-10-24', ...over });
  await t('lock states', () => {
    assert.strictEqual(S.lockState(plan()), 'value');
    assert.strictEqual(S.lockState(plan({ price_changes: [{ date: '2026-11-01', total: 130000, lock: 'rate' }] })), 'rate');
    assert.strictEqual(S.lockState(plan({ mode: 'equal' })), 'lost');
    assert.strictEqual(S.lockState(plan({ mode: 'equal', gold_value: null })), 'none');
  });
  await t('a heavier size: the Rs10,000 more is spread over the five installments left, with no final reprice', () => {
    const p = plan({ price_changes: [{ date: '2026-11-01', total: 130000, lock: 'rate' }] });
    const st = S.planState(p, [{ value: 50000, date: '2026-10-24' }], '2026-11-02');
    assert.strictEqual(S.awaitingFinalPrice(p), false);
    assert.strictEqual(st.balance, 80000);
    assert.deepStrictEqual(st.rows.slice(1).map(r => r.amount), [16000, 16000, 16000, 16000, 16000]);
  });

  console.log(`\n${n} buy-plan change tests passed`);
})().catch((e) => { console.error(e); process.exit(1); });
