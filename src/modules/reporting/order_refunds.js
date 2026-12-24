'use strict';

/**
 * Refunds on finished orders, and which piece each one was for.
 *
 * A refund on an order can be recorded in three places, and until now only the first was reported:
 *   1. our refund fields (custom.refund_N_*): the Metafield Manager, or the "Partial refund" action
 *   2. custom.refund_N_items: which piece got how much. Written by the "Partial refund" action only
 *   3. Shopify's own refund list. The action writes this too; staff using Shopify's Refund button
 *      write ONLY this, so the refund was on no report at all
 */

const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const near = (a, b) => Math.abs(a - b) <= 1.001;
const idOf = (gid) => String(gid || '').split('/').pop();

// { orderName: [{ value, date, note, items: [{ line_item_id, title, amount }] }] }, or null if Shopify
// could not be read. Asked separately from the orders so a failure can never take the report down.
async function fetchShopifyRefunds({ axios, storeUrl, token }) {
  if (!storeUrl || !token) return null;
  const query = `query($after:String){ orders(first:50, after:$after, query:"financial_status:refunded OR financial_status:partially_refunded"){
    pageInfo{ hasNextPage endCursor }
    edges{ node{ name refunds(first:20){ createdAt note totalRefundedSet{ shopMoney{ amount } }
      refundLineItems(first:20){ edges{ node{ subtotalSet{ shopMoney{ amount } } totalTaxSet{ shopMoney{ amount } } lineItem{ id title } } } } } } } } }`;
  try {
    const out = {};
    let cursor = null, page = 0;
    do {
      const { data } = await axios.post(`${storeUrl}/admin/api/2024-01/graphql.json`, { query, variables: { after: cursor } },
        { headers: { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' }, timeout: 30000 });
      const conn = data?.data?.orders;
      if (!conn) throw new Error(JSON.stringify(data?.errors || 'no data'));
      for (const { node } of conn.edges) {
        const list = (node.refunds || []).map(r => ({
          value: r2(r.totalRefundedSet?.shopMoney?.amount), date: String(r.createdAt || '').slice(0, 10), note: r.note || '',
          items: (r.refundLineItems?.edges || []).map(e => ({ line_item_id: idOf(e.node.lineItem?.id), title: e.node.lineItem?.title || '', amount: r2(e.node.subtotalSet?.shopMoney?.amount) })),
        })).filter(r => r.value > 0);       // a restock with no money back is not a refund
        if (list.length) out[node.name] = list;
      }
      cursor = conn.pageInfo.hasNextPage ? conn.pageInfo.endCursor : null;
    } while (cursor && ++page < 50);
    return out;
  } catch (e) {
    console.warn(`[order-refunds] Shopify refunds unavailable: ${e.message}`);
    return null;
  }
}

function itemsOf(mf, slot) {
  try { const l = JSON.parse(mf[`refund_${slot}_items`] || '[]'); return Array.isArray(l) ? l.map(i => ({ line_item_id: String(i.line_item_id || ''), title: i.title || '', amount: r2(i.amount) })).filter(i => i.amount > 0) : []; }
  catch { return []; }
}

/**
 * Pure: every refund on one document, each once, with its pieces.
 *   legs     our refund legs; mf the order's custom metafields ({} for a draft)
 *   shopify  this order's entry from fetchShopifyRefunds
 *   lines    [{ id, title, price }] the pieces on the document
 * A refund with no piece recorded belongs to the only piece, if there is only one. Otherwise its
 * piece is unknown and says so: it is never spread or guessed.
 */
function mergeRefunds({ legs = [], mf = {}, shopify = [], lines = [] }) {
  const own = legs.map(l => ({ ...l, items: itemsOf(mf, l.slot), recordedIn: itemsOf(mf, l.slot).length ? 'Partial refund action' : 'Refund fields' }));
  let extra = shopify.map(s => ({ ...s }));
  for (const o of own) {
    const i = extra.findIndex(s => near(s.value, o.value));
    if (i < 0) continue;
    if (!o.items.length) o.items = extra[i].items;
    extra.splice(i, 1);
    o.twin = true;
  }
  // A third refund is folded into the last slot, so one of our figures can be two of Shopify's.
  const lone = own.filter(o => !o.twin);
  if (extra.length > 1 && lone.length && near(extra.reduce((n, s) => n + s.value, 0), lone.reduce((n, o) => n + o.value, 0))) extra = [];
  const all = [...own, ...extra.map(s => ({ value: s.value, mode: '', date: s.date, ref: '', items: s.items, recordedIn: 'Shopify Refund button only', shopifyOnly: true }))];
  const priced = lines.filter(l => l.price > 0);
  for (const r of all) {
    delete r.twin;
    // Shopify can say "this ring" while the amount refunded is less than the ring: the money is what moved.
    const known = r.items.reduce((n, i) => n + i.amount, 0);
    if (r.items.length === 1 && !near(known, r.value)) r.items = [{ ...r.items[0], amount: r.value }];
    else if (r.items.length > 1 && known > r.value + 1.001) r.items = [];
    if (!r.items.length && priced.length === 1) r.items = [{ line_item_id: String(priced[0].id || ''), title: priced[0].title, amount: r.value }];
    r.unknown = r2(Math.max(0, r.value - r.items.reduce((n, i) => n + i.amount, 0)));
    if (r.unknown <= 1.001) r.unknown = 0;
  }
  return all;
}

// The three per-line report columns: refund on this piece, and (first line only) what no piece is
// named for and what only Shopify knows about.
function refundColumns(refunds, line, first) {
  const own = r2(refunds.flatMap(r => r.items).filter(i => i.line_item_id && i.line_item_id === String(line.id)).reduce((n, i) => n + i.amount, 0));
  const sum = (f) => r2(refunds.reduce((n, r) => n + f(r), 0));
  return { refund_this_piece: own || '', refund_piece_unknown: (first && sum(r => r.unknown)) || '', refund_only_in_shopify: (first && sum(r => (r.shopifyOnly ? r.value : 0))) || '' };
}

const piecesText = (r) => [...r.items.map(i => `${i.title} ₹${i.amount}`), r.unknown ? `piece not recorded ₹${r.unknown}` : ''].filter(Boolean).join('; ');

module.exports = { fetchShopifyRefunds, mergeRefunds, refundColumns, piecesText, idOf };
