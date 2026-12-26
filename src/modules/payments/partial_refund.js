'use strict';

/**
 * Partial refund on an ORDER, tied to the pieces it was for — the "Partial refund" admin action
 * (apps/metafield-manager/extensions/partial-refund).
 *
 * THE PROBLEM (founder, 2026-12-21). Staff send part of the money back at the gateway or by bank
 * transfer, then record the amount with Shopify's Refund button. Shopify's refund email lists items
 * only from refund_line_items, so an amount-only refund reached the customer with no items at all —
 * and tying the amount to an item in Shopify's screen marks the whole piece refunded.
 *
 * WHAT THIS DOES (decided 2026-12-21). Staff pick the pieces and the amount for each, the mode, the
 * reference and the date, and press Save once. Then:
 *   1. our refund leg is written (custom.refund_N_*, the same fields the Metafield Manager edits),
 *      plus custom.refund_N_items — which piece got how much;
 *   2. the existing refund pipeline records it (credit_instruments row, amount_refunded) — the same
 *      handler the sync-refund tag runs, called directly;
 *   3. the refund is ALSO recorded in Shopify (order shows Partially refunded, so the CN Tools sheet
 *      and loyalty see it) with notify OFF and no line items — amount only, nothing marked returned;
 *   4. the customer gets OUR refund email, with the pieces listed (and that ledger row is stamped
 *      emailed, so the Metafield Manager's refund-email button cannot send it twice).
 *
 * AN OLD REFUND, made earlier with Shopify's Refund button, is recorded the same way: when the total
 * equals a refund Shopify already has and our records do not, step 3 is skipped (it would be counted
 * twice), the reference may be left empty, and the customer is emailed only if staff tick it.
 *
 * NO MONEY MOVES HERE. Draft-converted orders sit on Shopify's manual gateway, so a refund
 * transaction is only a record. If an order's payment came through any other gateway, step 3 is
 * skipped, because a refund there could send money back for real; the staff screen says so.
 */

const express = require('express');
const { getJson, postJson } = require('../../core/shopify');
const { updateOrderMetafields } = require('../../core/metafields');
const { log } = require('../../core/logger');
const { mergeRefunds } = require('../reporting/order_refunds');
const { readRefunds, sumRefunds, refundLegPatch, refundLedgerKey, MAX_REFUNDS } = require('./refunds');

// The refund-mode enum (custom.refund_N_mode shares the payment-mode choices, minus CAD advance).
// Exact strings: 'bank transfer' has a space, 'online_link' an underscore (admin/routes.js).
const REFUND_MODES = ['bank transfer', 'upi', 'card', 'online_link', 'cash', 'pos'];
// Gateways whose "refund" is only a record. Anything else could move money for real.
const RECORD_ONLY_GATEWAYS = ['manual', 'cash', 'bank deposit', 'money order', 'cash on delivery (cod)', 'cod'];

const round2 = (n) => Math.round(n * 100) / 100;
const numericId = (raw) => String(raw || '').split('/').pop().replace(/\D/g, '');
const todayIst = () => new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10);

function readAllocations(mf) {
  const out = [];
  for (let n = 1; n <= MAX_REFUNDS; n++) {
    try {
      const list = JSON.parse(mf[`refund_${n}_items`] || '[]');
      if (Array.isArray(list)) for (const i of list) out.push({ ...i, slot: n });
    } catch { /* hand-edited or empty: no allocations for that slot */ }
  }
  return out;
}

// Each line: what it was sold for (after its own discounts), how much of it has already been
// refunded through this action, and what is left.
function refundableLines(order, mf) {
  const alloc = readAllocations(mf);
  return (order.line_items || []).filter(li => parseFloat(li.price) > 0).map(li => {
    const disc = (li.discount_allocations || []).reduce((s, d) => s + (parseFloat(d.amount) || 0), 0);
    const value = round2(parseFloat(li.price) * (li.quantity || 1) - disc);
    const refunded = round2(alloc.filter(a => String(a.line_item_id) === String(li.id)).reduce((s, a) => s + (parseFloat(a.amount) || 0), 0));
    return { id: String(li.id), title: li.title + (li.variant_title ? ` — ${li.variant_title}` : ''), sku: li.sku || '', quantity: li.quantity || 1, value, refunded, left: round2(Math.max(0, value - refunded)) };
  });
}

function paidPosition(order, mf) {
  const legs = readRefunds(mf);
  const paid = parseFloat(mf.amount_paid) > 0 ? parseFloat(mf.amount_paid) : parseFloat(order.current_total_price || order.total_price) || 0;
  const refunded = round2(sumRefunds(legs));
  return { paid: round2(paid), refunded, left: round2(Math.max(0, paid - refunded)), legs };
}

/** Pure: refunds Shopify has that our records do not. Money only: a restock with nothing back is skipped. */
function unrecordedShopifyRefunds(order, mf) {
  const shopify = (order.refunds || []).map(r => ({
    value: round2((r.transactions || []).filter(t => t.kind === 'refund' && t.status === 'success').reduce((n, t) => n + (parseFloat(t.amount) || 0), 0)),
    date: String(r.processed_at || r.created_at || '').slice(0, 10), note: r.note || '',
    items: (r.refund_line_items || []).map(i => ({ line_item_id: String(i.line_item_id), title: i.line_item?.title || '', amount: round2(i.subtotal) })),
  })).filter(r => r.value > 0);
  return mergeRefunds({ legs: readRefunds(mf), mf, shopify }).filter(r => r.shopifyOnly)
    .map(r => ({ value: r.value, date: r.date, items: r.items }));
}

/** Pure: check the request against the order. Returns { errors, lines, total }. */
function validateRequest(body, lines, position, unrecorded = []) {
  const errors = [];
  const byId = new Map(lines.map(l => [l.id, l]));
  const picked = [];
  for (const r of (Array.isArray(body.lines) ? body.lines : [])) {
    const amount = round2(parseFloat(String(r.amount ?? '').replace(/[₹,\s]/g, '')) || 0);
    if (!(amount > 0)) continue;
    const line = byId.get(String(r.lineItemId));
    if (!line) { errors.push(`a piece that is not on this order (${r.lineItemId})`); continue; }
    if (amount > line.left + 0.5) errors.push(`${line.title}: at most ₹${line.left} is left to refund`);
    picked.push({ line_item_id: line.id, title: line.title, sku: line.sku, amount });
  }
  const total = round2(picked.reduce((s, p) => s + p.amount, 0));
  if (!picked.length) errors.push('at least one piece with an amount');
  if (total > position.left + 0.5) errors.push(`the total ₹${total} is more than the ₹${position.left} paid and not yet refunded`);
  const existing = unrecorded.find(r => Math.abs(r.value - total) <= 1) || null;
  const mode = String(body.mode || '').trim();
  if (!REFUND_MODES.includes(mode)) errors.push('the refund mode');
  const ref = String(body.reference || '').trim();
  if (REFUND_MODES.includes(mode) && mode !== 'cash' && !ref && !existing) errors.push('the gateway / UTR reference');
  const date = String(body.date || '').trim() || (existing && existing.date) || todayIst();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) errors.push('the date (YYYY-MM-DD)');
  return { errors, existing, lines: picked, total, mode, ref: ref.slice(0, 100), date, note: String(body.note || '').trim().slice(0, 250) };
}

/** Pure: the parent transaction a record-only Shopify refund can hang off, or why there is none. */
function recordOnlyParent(transactions) {
  const ok = (transactions || []).filter(t => t.status === 'success' && ['sale', 'capture'].includes(t.kind));
  if (!ok.length) return { parent: null, why: 'Shopify has no payment on this order to record the refund against' };
  const safe = ok.find(t => RECORD_ONLY_GATEWAYS.includes(String(t.gateway || '').toLowerCase()));
  if (safe) return { parent: safe };
  return { parent: null, why: `the order was paid through ${ok[0].gateway} in Shopify, and a refund there could send money back for real` };
}

function register(app, ctx) {
  const { supabase, handleOrderRefundSync } = ctx;
  const { requireStaffSession } = require('../challan/routes');
  const json = express.json({ limit: '32kb' });
  const inFlight = new Set();
  const email = () => require('../../integrations/email');
  const templates = () => require('../../integrations/email/templates');

  async function readOrder(id) {
    const { order } = await getJson(`orders/${id}.json`);
    if (!order) throw Object.assign(new Error('order not found'), { status: 404 });
    const { metafields = [] } = await getJson(`orders/${id}/metafields.json`);
    const mf = {};
    for (const m of metafields) if (m.namespace === 'custom') mf[m.key] = m.value;
    return { order, mf };
  }

  // Title, option and photo as Shopify's own refund email shows them. A photo that cannot be read is left out.
  async function emailItems(order, lines) {
    return Promise.all(lines.map(async (l) => {
      const li = (order.line_items || []).find(x => String(x.id) === String(l.line_item_id)) || {};
      let imageUrl = '';
      try {
        if (li.product_id) {
          const { product } = await getJson(`products/${li.product_id}.json?fields=id,image,images`);
          const own = (product?.images || []).find(i => (i.variant_ids || []).includes(li.variant_id));
          imageUrl = (own || product?.image || {}).src || '';
        }
      } catch (e) { log.warn('partial-refund', `photo for ${l.title}: ${e.message}`); }
      return { title: li.title || l.title, variant: li.variant_title || '', imageUrl, amount: l.amount };
    }));
  }

  app.get('/api/partial-refund/:orderId', requireStaffSession, async (req, res) => {
    const id = numericId(req.params.orderId);
    if (!id) return res.status(400).json({ ok: false, error: 'order id required' });
    try {
      const { order, mf } = await readOrder(id);
      const position = paidPosition(order, mf);
      const { transactions = [] } = await getJson(`orders/${id}/transactions.json`);
      const { parent, why } = recordOnlyParent(transactions);
      return res.json({
        ok: true,
        order: { id: String(order.id), name: order.name, email: order.email || '', cancelled: Boolean(order.cancelled_at) },
        lines: refundableLines(order, mf),
        paid: position.paid, refunded: position.refunded, left: position.left,
        previous: position.legs.map(l => ({ slot: l.slot, value: l.value, mode: l.mode, date: l.date, ref: l.ref })),
        unrecorded: unrecordedShopifyRefunds(order, mf),
        slotsFull: position.legs.length >= MAX_REFUNDS,
        modes: REFUND_MODES, today: todayIst(),
        shopifyRecord: parent ? { ok: true, gateway: parent.gateway } : { ok: false, why },
      });
    } catch (e) {
      log.error('partial-refund', `status ${id}: ${e.response?.data ? JSON.stringify(e.response.data) : e.message}`);
      return res.status(e.status || 500).json({ ok: false, error: e.message });
    }
  });

  app.post('/api/partial-refund/:orderId', requireStaffSession, json, async (req, res) => {
    const id = numericId(req.params.orderId);
    if (!id) return res.status(400).json({ ok: false, error: 'order id required' });
    if (inFlight.has(id)) return res.status(409).json({ ok: false, error: 'a refund on this order is already being saved — wait a moment and reopen the action' });
    inFlight.add(id);
    try {
      const { order, mf } = await readOrder(id);
      if (order.cancelled_at) return res.status(409).json({ ok: false, error: `${order.name} is cancelled` });
      const position = paidPosition(order, mf);
      const v = validateRequest(req.body || {}, refundableLines(order, mf), position, unrecordedShopifyRefunds(order, mf));
      if (v.errors.length) return res.status(422).json({ ok: false, error: 'cannot save the refund yet — missing', missing: v.errors });

      // 1. Our leg + which piece got what. The slot is whichever the patch chose (a third refund folds
      //    into the last slot; its pieces are appended to that slot's list, never lost).
      const patch = refundLegPatch(position.legs, { value: v.total, mode: v.mode, date: v.date, ref: v.ref });
      const slot = Number(/^refund_(\d+)_value$/.exec(Object.keys(patch).find(k => k.endsWith('_value')))[1]);
      let prior = [];
      try { prior = JSON.parse(mf[`refund_${slot}_items`] || '[]'); } catch { prior = []; }
      const items = [...(Array.isArray(prior) ? prior : []), ...v.lines.map(l => ({ ...l, date: v.date }))];
      patch[`refund_${slot}_items`] = JSON.stringify(items);
      await updateOrderMetafields(id, patch);
      log.info('partial-refund', `${order.name}: refund leg ${slot} Rs${v.total} (${v.mode}${v.ref ? ' ' + v.ref : ''}) — ${v.lines.map(l => `${l.title} Rs${l.amount}`).join('; ')}`);

      // 2. The ledger and amount_refunded, through the same handler the sync-refund tag runs.
      if (handleOrderRefundSync) await handleOrderRefundSync({ ...order, tags: 'sync-refund' });

      const warnings = [];
      // 3. Shopify's own record: amount only, no line items, no Shopify email.
      let shopifyRefundId = null;
      if (!v.existing) try {
        const { transactions = [] } = await getJson(`orders/${id}/transactions.json`);
        const { parent, why } = recordOnlyParent(transactions);
        if (!parent) warnings.push(`not recorded in Shopify: ${why}`);
        else {
          const { refund } = await postJson(`orders/${id}/refunds.json`, { refund: {
            notify: false, currency: order.currency || 'INR',
            note: `Partial refund ${v.mode}${v.ref ? ' ' + v.ref : ''}: ${v.lines.map(l => `${l.title} ₹${l.amount}`).join('; ')}${v.note ? ' — ' + v.note : ''}`.slice(0, 500),
            transactions: [{ parent_id: parent.id, amount: v.total.toFixed(2), kind: 'refund', gateway: parent.gateway }],
          } });
          shopifyRefundId = refund?.id || null;
        }
      } catch (e) {
        const msg = e.response?.data ? JSON.stringify(e.response.data.errors || e.response.data) : e.message;
        warnings.push(`saved in our records, but Shopify did not take the refund (${msg}) — record it in Shopify by hand with "Send a notification" unticked`);
        log.warn('partial-refund', `${order.name}: Shopify refund record failed: ${msg}`);
      }

      // 4. The customer email, with the pieces.
      let emailed = false;
      if (v.existing ? req.body?.notify === true && req.body?.existing === true : req.body?.notify !== false) {
        if (!order.email) warnings.push('the order has no customer email, so no refund email was sent');
        else {
          try {
            const fresh = await readOrder(id);
            const pos = paidPosition(fresh.order, fresh.mf);
            const html = templates().buildDraftRefundHtml({
              draftRef: order.name,
              customerName: order.billing_address?.first_name || order.customer?.first_name || 'there',
              refundAmount: v.total, refundMode: v.mode, reference: v.ref,
              amountPaid: pos.paid, amountRefunded: pos.refunded,
              isFullRefund: false,
              items: await emailItems(fresh.order, v.lines),
            });
            await email().sendEmail({
              to: order.email,
              subject: `Your Timanti order ${order.name} — refund of Rs.${Math.round(v.total)}`,
              html, cc: email().withStoreCc(),
            });
            emailed = true;
            const now = new Date().toISOString();
            await supabase.from('credit_instruments').update({ email_sent_at: now, updated_at: now })
              .eq('instrument_type', 'refund').eq('serial_code', refundLedgerKey(order.name, slot));
          } catch (e) {
            warnings.push(`the refund email failed (${e.message}) — use Send refund email in the Metafield Manager`);
            log.warn('partial-refund', `${order.name}: refund email failed: ${e.message}`);
          }
        }
      }

      return res.json({ ok: true, slot, total: v.total, lines: v.lines, shopifyRefundId, existing: Boolean(v.existing), emailed, warning: warnings.join('; ') || undefined });
    } catch (e) {
      log.error('partial-refund', `save ${id}: ${e.response?.data ? JSON.stringify(e.response.data) : e.message}`);
      return res.status(e.status || 500).json({ ok: false, error: e.message });
    } finally {
      inFlight.delete(id);
    }
  });
}

module.exports = { register, refundableLines, paidPosition, unrecordedShopifyRefunds, validateRequest, recordOnlyParent, readAllocations, REFUND_MODES };
