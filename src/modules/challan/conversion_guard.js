'use strict';
/**
 * Conversion guard — a delivery challan or B2B sale draft must never become a customer order.
 *
 * Founder rule (2026-12-24): a draft marked DC issued or sale issued — and one whose DC or sale was
 * cancelled — must not be converted into an order. A voided document is a dead document; a real
 * sale gets a fresh draft.
 *
 * WHY THIS IS AN UNDO, NOT A BLOCK. Shopify refuses a draft completion only through a checkout
 * validation Function, and a Function inside a custom app runs only on Shopify Plus. The store is on
 * Basic, so nothing can stop the "Create order" button. What we can do is undo it within seconds:
 *   1. The draft shows a red banner (extensions/issued-draft-guard) so staff are warned first.
 *   2. If it is converted anyway, the order webhook lands here and the order is cancelled —
 *      restocked, no refund, no customer email — tagged `conversion-blocked`, and HQ is alerted.
 *
 * Draft tags carry over to the order at conversion and are on the orders/create payload (the
 * serial handler already relies on this for b2b-issued), so the tag is the signal.
 *
 * Only orders created on or after GUARD_START are touched: drafts converted before the rule existed
 * stay as they are, and an orders/update on an old order must never cancel it.
 */

const { DOCS } = require('./rules');

const GUARD_START = '2026-12-24T00:00:00+05:30';
const BLOCKED_TAG = 'conversion-blocked';
const PROTECTED_TAGS = Object.values(DOCS).flatMap(k => [k.issuedTag, k.cancelledTag]);

const tagList = (tags) => (Array.isArray(tags) ? tags : String(tags || '').split(','))
  .map(t => String(t).trim().toLowerCase()).filter(Boolean);

/** The protecting tag on this order, or null. */
function protectedTag(tags) {
  const list = tagList(tags);
  return PROTECTED_TAGS.find(t => list.includes(t)) || null;
}

/**
 * Should this order be cancelled? Pure — every rule in one place.
 * @returns {{cancel:boolean, reason:string, tag?:string}}
 */
function decide(order, { start = GUARD_START } = {}) {
  if (!order || !order.id) return { cancel: false, reason: 'no order' };
  const tag = protectedTag(order.tags);
  if (!tag) return { cancel: false, reason: 'not a challan or sale draft' };
  if (tagList(order.tags).includes(BLOCKED_TAG)) return { cancel: false, reason: 'already blocked', tag };
  if (order.cancelled_at) return { cancel: false, reason: 'already cancelled', tag };
  const created = order.created_at ? new Date(order.created_at) : null;
  const cutoff = new Date(start);
  if (!created || isNaN(created.getTime())) return { cancel: false, reason: 'no creation date', tag };
  if (created < cutoff) return { cancel: false, reason: 'converted before the rule', tag };
  return { cancel: true, reason: `converted from a ${tag} draft`, tag };
}

const kindOfTag = (tag) => Object.values(DOCS).find(k => k.issuedTag === tag || k.cancelledTag === tag);

function alertHtml({ order, tag, serial, paid, cancelled, error }) {
  const kind = kindOfTag(tag);
  const esc = (s) => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const lines = [
    `<p>A draft marked <b>${esc(tag)}</b>${serial ? ` (${esc(serial)})` : ''} was converted into order <b>${esc(order.name)}</b>.</p>`,
    cancelled
      ? `<p>The order has been <b>cancelled</b> automatically: items restocked, no refund, no customer email. It is tagged <code>${BLOCKED_TAG}</code>.</p>`
      : `<p style="color:#b00020"><b>The automatic cancel FAILED</b>${error ? `: ${esc(error)}` : ''}. Cancel order ${esc(order.name)} by hand in Shopify.</p>`,
    paid ? `<p style="color:#b00020"><b>A payment of ₹${esc(paid)} is recorded on it.</b> Check whether money really moved and refund or reverse it if so.</p>` : '',
    `<p>${esc(kind ? kind.label : 'This document')} drafts are not sales. If this was a real customer sale, raise a fresh draft for it.</p>`,
  ];
  return lines.filter(Boolean).join('\n');
}

/**
 * Cancel the order when decide() says so. Never throws; returns what it did.
 * deps: { graphql, sendEmail, alertTo, log }
 */
const _inFlight = new Set();  // orders/create and orders/update arrive together; cancel once

async function guardOrder(order, deps) {
  const d = decide(order);
  if (!d.cancel) return { acted: false, ...d };
  const key = String(order.id);
  if (_inFlight.has(key)) return { acted: false, reason: 'already in flight', tag: d.tag };
  _inFlight.add(key);
  setTimeout(() => _inFlight.delete(key), 10 * 60 * 1000).unref?.();
  const { graphql, sendEmail, alertTo, log } = deps;
  const gid = `gid://shopify/Order/${order.id}`;
  const serial = (order.note_attributes || []).find(a => a && a.name === 'serial_code')?.value || null;
  const paid = Number(order.total_price || 0) - Number(order.total_outstanding ?? order.total_price ?? 0);
  let cancelled = false, error = null;

  try {
    const r = await graphql(`mutation($id: ID!, $note: String) {
        orderCancel(orderId: $id, reason: OTHER, refund: false, restock: true, notifyCustomer: false, staffNote: $note) {
          job { id } orderCancelUserErrors { field message code }
        }
      }`, { id: gid, note: `Blocked: converted from a ${d.tag} draft. A challan or B2B sale draft is not a sale.` },
      { apiVersion: '2025-01' });
    const errs = r?.orderCancel?.orderCancelUserErrors || [];
    if (errs.length) throw new Error(errs.map(e => e.message).join('; '));
    cancelled = true;
  } catch (e) { error = e.message; log.error('conversion-guard', `cancel ${order.name}: ${e.message}`); }

  try {
    await graphql(`mutation($id: ID!, $tags: [String!]!) { tagsAdd(id: $id, tags: $tags) { userErrors { message } } }`,
      { id: gid, tags: [BLOCKED_TAG] }, { apiVersion: '2025-01' });
  } catch (e) { log.warn('conversion-guard', `tag ${order.name}: ${e.message}`); }

  try {
    await sendEmail({
      to: alertTo, internal: true,
      subject: `${cancelled ? 'Blocked' : 'ACTION NEEDED'}: ${d.tag} draft converted to order ${order.name}`,
      html: alertHtml({ order, tag: d.tag, serial, paid: paid > 0 ? paid.toFixed(2) : null, cancelled, error }),
    });
  } catch (e) { log.warn('conversion-guard', `alert ${order.name}: ${e.message}`); }

  log.info('conversion-guard', `order ${order.name} (${d.tag}) ${cancelled ? 'cancelled' : 'cancel FAILED'}`);
  return { acted: true, cancelled, error, ...d };
}

module.exports = { decide, guardOrder, protectedTag, alertHtml, PROTECTED_TAGS, BLOCKED_TAG, GUARD_START };
