// Refunds on finished orders, per piece. Invented data.
const assert = require('assert');
const { mergeRefunds, refundColumns, piecesText, fetchShopifyRefunds } = require('./order_refunds');
let n = 0; const t = (name, fn) => { fn(); n++; console.log('  ok  ' + name); };
const two = [{ id: '1', title: 'Ring', price: 50000 }, { id: '2', title: 'Chain', price: 20000 }];
const leg = (o) => ({ slot: 1, value: 5000, mode: 'card', date: '2030-03-02', ref: 'U1', ...o });
const items = (...l) => JSON.stringify(l.map(([line_item_id, title, amount]) => ({ line_item_id, title, amount })));

t('a Partial refund is on its own pieces, and its Shopify copy is not counted again', () => {
  const r = mergeRefunds({ legs: [leg()], mf: { refund_1_items: items(['1', 'Ring', 3000], ['2', 'Chain', 2000]) }, shopify: [{ value: 5000, date: '2030-03-02', items: [] }], lines: two });
  assert.strictEqual(r.length, 1);
  assert.deepStrictEqual(two.map((l, i) => refundColumns(r, l, i === 0).refund_this_piece), [3000, 2000]);
  assert.strictEqual(refundColumns(r, two[0], true).refund_only_in_shopify, '');
});
t('typed in the refund fields with two pieces: the piece is unknown, never guessed', () => {
  const r = mergeRefunds({ legs: [leg()], lines: two });
  assert.deepStrictEqual(refundColumns(r, two[0], true), { refund_this_piece: '', refund_piece_unknown: 5000, refund_only_in_shopify: '' });
  assert.strictEqual(piecesText(r[0]), 'piece not recorded ₹5000');
});
t('one piece on the order: the refund is for that piece', () => {
  assert.strictEqual(refundColumns(mergeRefunds({ legs: [leg()], lines: two.slice(0, 1) }), two[0], true).refund_this_piece, 5000);
});
t("Shopify's Refund button alone is caught, with the piece staff ticked and the money that moved", () => {
  const r = mergeRefunds({ shopify: [{ value: 4000, date: '2030-03-02', items: [{ line_item_id: '2', title: 'Chain', amount: 20000 }] }], lines: two });
  assert.strictEqual(refundColumns(r, two[1], false).refund_this_piece, 4000);
  assert.strictEqual(refundColumns(r, two[0], true).refund_only_in_shopify, 4000);
});
t('a third refund folded into the last slot is not reported as two extra', () => {
  const r = mergeRefunds({ legs: [leg({ value: 1000 }), leg({ slot: 2, value: 8000 })], shopify: [1000, 5000, 3000].map(value => ({ value, date: '', items: [] })), lines: two });
  assert.deepStrictEqual(r.map(x => x.value), [1000, 8000]);
});
(async () => {
  assert.strictEqual(await fetchShopifyRefunds({ axios: { post: async () => ({ data: { errors: [{ message: 'x' }] } }) }, storeUrl: 'u', token: 't' }), null);
  console.log('  ok  Shopify refusing the refund list does not fail the report');
  console.log(`\n${n + 1} assertions passed`);
})();
