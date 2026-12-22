'use strict';

/**
 * Old-gold B2B invoice — raise and cancel from the "Old gold invoice" admin action.
 *
 * The action sits under More actions on an ORDER and on a DRAFT (two extensions, one form:
 * apps/metafield-manager/extensions/old-gold-invoice*). On a draft it works on the order the draft
 * became; before conversion it only says so, because only a converted order proves the old gold was
 * really used (founder, 2026-12-21). Rules and figures: ./rules.js.
 *
 *   GET  /api/old-gold-invoice/:kind/:id        kind = order | draft. The form's starting figures and
 *                                               the order's invoice, if it already has one.
 *   POST /api/old-gold-invoice/:orderId         { purity, weight, rate, value } → creates the invoice
 *                                               draft (KA-HSR → MH-HQ) and numbers it AURA-….
 *   POST /api/old-gold-invoice/:orderId/cancel  { reason } → voids the number; a new one may be raised.
 *
 * ONE INVOICE PER ORDER. The order carries custom.old_gold_invoice_draft (the invoice draft's id) and
 * custom.old_gold_invoice (its number). The draft id is written straight after the draft is created and
 * BEFORE the number is drawn, so a retry after any failure finishes the same draft instead of making a
 * second one. Whether the invoice is live is always read from the serial ledger, never from the order.
 * A per-order lock stops a double click creating two drafts before the first id lands.
 *
 * The invoice draft is an ordinary B2B sale draft (doc type b2b, b2b-issued tag, state_code /
 * delivery_code), so it prints on the Inter Store Sale template and the challan action shows it too.
 */

const express = require('express');
const { getJson, putJson, postJson, deleteJson, graphql, getBuyingRateTable, buyingRateFor } = require('../../core/shopify');
const { log } = require('../../core/logger');
const serialization = require('../serialization');
const { SERIAL_DEPS } = require('../serialization/routes');
const { requireStaffSession } = require('../challan/routes');
const rules = require('./rules');

const DOC_TYPE = 'b2b';
// originalUnitPriceWithCurrency on a custom line needs 2025-01 (the default 2024-01 rejects it), as buy-plan.
const GQL = { apiVersion: '2025-01' };
const numericId = (raw) => String(raw || '').split('/').pop().replace(/\D/g, '');
const splitTags = (t) => String(t || '').split(',').map(x => x.trim()).filter(Boolean);
const MARK_DRAFT = 'old_gold_invoice_draft';
const MARK_NUMBER = 'old_gold_invoice';

async function readOrder(id) {
  const { order } = await getJson(`orders/${id}.json`);
  if (!order) throw Object.assign(new Error('order not found'), { status: 404 });
  const { metafields = [] } = await getJson(`orders/${id}/metafields.json`);
  const mf = {};
  for (const m of metafields) if (m.namespace === 'custom') mf[m.key] = m.value;
  return { order, mf, metafields };
}

async function upsertOrderText(orderId, metafields, key, value) {
  const existing = metafields.find(m => m.namespace === 'custom' && m.key === key);
  if (existing) {
    if (String(existing.value) === String(value)) return;
    await putJson(`metafields/${existing.id}.json`, { metafield: { id: existing.id, value: String(value), type: existing.type || 'single_line_text_field' } });
  } else {
    const { metafield } = await postJson(`orders/${orderId}/metafields.json`, { metafield: { namespace: 'custom', key, type: 'single_line_text_field', value: String(value) } });
    if (metafield) metafields.push(metafield);
  }
}

async function ledgerRowFor(supabase, draftId) {
  if (!draftId) return null;
  const { data, error } = await supabase.from('serial_ledger')
    .select('serial_code, status, created_at, cancelled_at')
    .eq('doc_type', DOC_TYPE).eq('resource_id', String(draftId)).maybeSingle();
  if (error) throw new Error(`could not read the serial ledger: ${error.message}`);
  return data;
}

// The order's invoice as it stands: none, a draft created but not yet numbered, or a numbered one.
async function invoiceOf(supabase, mf) {
  const draftId = numericId(mf[MARK_DRAFT]);
  if (!draftId) return null;
  const row = await ledgerRowFor(supabase, draftId);
  let draftName = '';
  try { const { draft_order: d } = await getJson(`draft_orders/${draftId}.json`); draftName = d?.name || ''; }
  catch { /* deleted draft: the ledger row still says what happened */ }
  return {
    draftId, draftName,
    number: row?.serial_code || '', status: row ? row.status : 'unnumbered',
    issuedAt: row?.created_at || null, cancelledAt: row?.cancelled_at || null,
  };
}

const live = (inv) => inv && inv.status === 'active';

async function tableRateFor() {
  const table = await getBuyingRateTable();
  return (k) => buyingRateFor(table, k);
}

async function createInvoiceDraft({ line, origin, order }) {
  const metafield = (key, value) => ({ namespace: 'custom', key, type: 'single_line_text_field', value: String(value) });
  const input = {
    lineItems: [{
      title: line.title, quantity: 1,
      originalUnitPriceWithCurrency: { amount: line.amount.toFixed(2), currencyCode: 'INR' },
      // The 3% is already inside the price and split out in the properties, as on every B2B sale line.
      taxable: false, requiresShipping: false,
      customAttributes: line.properties.map(p => ({ key: p.name, value: String(p.value) })),
    }],
    tags: ['old-gold-invoice', `og-order:${order.name}`.slice(0, 40)],
    note: `Old gold received against retail order ${order.name}. Raised from the Old gold invoice action.`,
    metafields: [
      metafield('state_code', origin),
      metafield('delivery_code', rules.DESTINATION),
      metafield('ship_outside_codes', 'No'),
      metafield('old_gold_source_order', order.name),
    ],
  };
  const res = await graphql(
    `mutation($input: DraftOrderInput!) { draftOrderCreate(input: $input) {
       draftOrder { legacyResourceId name } userErrors { field message } } }`,
    { input }, GQL);
  const errs = res?.draftOrderCreate?.userErrors || [];
  if (errs.length) throw new Error(`draftOrderCreate: ${errs.map(e => e.message).join('; ')}`);
  const d = res.draftOrderCreate.draftOrder;
  return { id: String(d.legacyResourceId), name: d.name };
}

function register(app, ctx) {
  const { supabase } = ctx;
  const json = express.json({ limit: '16kb' });
  const inFlight = new Set();

  app.get('/api/old-gold-invoice/:kind/:id', requireStaffSession, async (req, res) => {
    const kind = req.params.kind === 'draft' ? 'draft' : 'order';
    const id = numericId(req.params.id);
    if (!id) return res.status(400).json({ ok: false, error: 'id required' });
    try {
      let orderId = id, fromDraft = null;
      if (kind === 'draft') {
        const { draft_order: draft } = await getJson(`draft_orders/${id}.json`);
        if (!draft) return res.status(404).json({ ok: false, error: 'draft not found' });
        fromDraft = draft.name;
        // An invoice draft made by this action is not a retail sale: point back to the order it serves.
        if (splitTags(draft.tags).includes('old-gold-invoice')) {
          return res.json({ ok: true, state: 'is_invoice', draft: { name: draft.name } });
        }
        if (draft.status !== 'completed' || !draft.order_id) {
          return res.json({ ok: true, state: 'not_converted', draft: { name: draft.name } });
        }
        orderId = String(draft.order_id);
      }
      const { order, mf } = await readOrder(orderId);
      const origin = String(mf.state_code || '').trim().toUpperCase();
      return res.json({
        ok: true, state: 'ready', fromDraft,
        order: { id: String(order.id), name: order.name, serial: mf.serial_code || '', cancelled: Boolean(order.cancelled_at) },
        origin, destination: rules.DESTINATION, originAllowed: rules.originAllowed(origin), origins: rules.ORIGINS,
        prefill: rules.prefill(mf, await tableRateFor()),
        invoice: await invoiceOf(supabase, mf),
        lastCancelled: mf.old_gold_invoice_cancelled || '',
        hsn: rules.HSN, gstRate: rules.GST_RATE,
      });
    } catch (e) {
      log.error('old-gold', `status ${kind} ${id}: ${e.response?.data ? JSON.stringify(e.response.data) : e.message}`);
      return res.status(e.status || 500).json({ ok: false, error: e.message });
    }
  });

  app.post('/api/old-gold-invoice/:orderId', requireStaffSession, json, async (req, res) => {
    const orderId = numericId(req.params.orderId);
    if (!orderId) return res.status(400).json({ ok: false, error: 'order id required' });
    if (inFlight.has(orderId)) return res.status(409).json({ ok: false, error: 'this invoice is already being raised — wait a moment and reopen the action' });
    inFlight.add(orderId);
    try {
      const { order, mf, metafields } = await readOrder(orderId);
      if (order.cancelled_at) return res.status(409).json({ ok: false, error: `${order.name} is cancelled — no old-gold invoice` });
      const origin = String(mf.state_code || '').trim().toUpperCase();
      if (!rules.originAllowed(origin)) {
        return res.status(422).json({ ok: false, error: `old-gold invoices are raised from ${rules.ORIGINS.join(' or ')}; ${order.name} is from ${origin || 'no store'}` });
      }

      const existing = await invoiceOf(supabase, mf);
      if (live(existing)) {
        return res.status(409).json({ ok: false, error: `${order.name} already has old-gold invoice ${existing.number}`, invoice: existing });
      }

      const b = req.body || {};
      const line = rules.invoiceLine({ purity: b.purity, weight: b.weight, rate: b.rate, value: b.value, orderName: order.name, orderSerial: mf.serial_code || '' });
      if (line.errors.length) return res.status(422).json({ ok: false, error: 'cannot raise the invoice yet — missing', missing: line.errors });

      // 1. The draft — or the one a failed earlier attempt already made (created, never numbered).
      let draft = (existing && existing.status === 'unnumbered' && existing.draftName) ? { id: existing.draftId, name: existing.draftName } : null;
      if (!draft) {
        draft = await createInvoiceDraft({ line, origin, order });
        await upsertOrderText(orderId, metafields, MARK_DRAFT, draft.id);
        log.info('old-gold', `${order.name}: invoice draft ${draft.name} created`);
      } else {
        // Same draft, today's figures: the form may have been corrected since the failed attempt.
        await graphql(
          `mutation($id: ID!, $input: DraftOrderInput!) { draftOrderUpdate(id: $id, input: $input) { userErrors { field message } } }`,
          { id: `gid://shopify/DraftOrder/${draft.id}`, input: { lineItems: [{
            title: line.title, quantity: 1, originalUnitPriceWithCurrency: { amount: line.amount.toFixed(2), currencyCode: 'INR' },
            taxable: false, requiresShipping: false, customAttributes: line.properties.map(p => ({ key: p.name, value: String(p.value) })),
          }] } }, GQL);
      }

      // 2. The number (idempotent per draft).
      const r = await serialization.mintSerial(SERIAL_DEPS(), {
        docType: DOC_TYPE, storeCode: origin, deliveryCode: rules.DESTINATION,
        resourceType: 'draft_order', resourceId: draft.id, resourceName: draft.name, stamp: true,
      });
      if (r.stampErrors?.length) log.warn('old-gold', `${draft.name}: ${r.serial_code} minted, stamp errors ${JSON.stringify(r.stampErrors)}`);

      // 3. The B2B tag (the print and the challan action read it), the details, and the order's marker.
      const { draft_order: fresh } = await getJson(`draft_orders/${draft.id}.json`);
      const tags = splitTags(fresh?.tags).filter(t => t !== 'b2b-cancelled');
      if (!tags.includes('b2b-issued')) {
        tags.push('b2b-issued');
        await putJson(`draft_orders/${draft.id}.json`, { draft_order: { id: Number(draft.id), tags: tags.join(', ') } });
      }
      await serialization.saveSerialDetails(SERIAL_DEPS(), { docType: DOC_TYPE, resourceId: draft.id }, {
        amount: line.amount, taxable: line.taxable, gst: line.gst,
        from: origin, to: rules.DESTINATION,
        party: `Old gold · ${order.name}${mf.serial_code ? ' / ' + mf.serial_code : ''}`,
        items: [{ sku: `OLD-GOLD-${line.purity}K`, desc: line.title, qty: 1, gross: line.weight, net: line.weight, value: line.amount }],
        source: 'old_gold',
      });
      await upsertOrderText(orderId, metafields, MARK_NUMBER, r.serial_code);

      log.info('old-gold', `${order.name}: ${r.serial_code} on ${draft.name} — ${line.purity}K ${line.weight} g, taxable Rs${line.taxable}, total Rs${line.amount}`);
      return res.json({ ok: true, number: r.serial_code, draft: { id: draft.id, name: draft.name }, line: { title: line.title, taxable: line.taxable, gst: line.gst, amount: line.amount } });
    } catch (e) {
      log.error('old-gold', `raise ${orderId}: ${e.response?.data ? JSON.stringify(e.response.data) : e.message}`);
      return res.status(e.status || 500).json({ ok: false, error: `${e.message} — press Raise again: the same draft and number are kept and the step that failed is retried` });
    } finally {
      inFlight.delete(orderId);
    }
  });

  app.post('/api/old-gold-invoice/:orderId/cancel', requireStaffSession, json, async (req, res) => {
    const orderId = numericId(req.params.orderId);
    const reason = String(req.body?.reason || '').trim().slice(0, 200);
    if (!orderId) return res.status(400).json({ ok: false, error: 'order id required' });
    if (!reason) return res.status(422).json({ ok: false, error: 'a reason is required', missing: ['reason for cancelling'] });
    try {
      const { order, mf, metafields } = await readOrder(orderId);
      const inv = await invoiceOf(supabase, mf);
      if (!inv || inv.status === 'unnumbered') return res.status(404).json({ ok: false, error: `${order.name} has no old-gold invoice to cancel` });
      if (inv.status === 'cancelled') return res.json({ ok: true, number: inv.number, alreadyCancelled: true });

      // 1. The ledger is the record: the number is retired and never handed out again.
      await serialization.cancelSerial(SERIAL_DEPS(), { docType: DOC_TYPE, resourceId: inv.draftId });
      log.info('old-gold', `${order.name}: ${inv.number} cancelled — ${reason}`);

      // 2. The invoice draft is marked so a reprint cannot pass for a live invoice; the order is freed
      //    for a fresh invoice. Best-effort: the number is already void in the ledger.
      const warnings = [];
      try {
        const { draft_order: d } = await getJson(`draft_orders/${inv.draftId}.json`);
        const { metafields: dmf = [] } = await getJson(`draft_orders/${inv.draftId}/metafields.json`);
        const put = async (key, value) => {
          const ex = dmf.find(m => m.namespace === 'custom' && m.key === key);
          if (ex) await putJson(`metafields/${ex.id}.json`, { metafield: { id: ex.id, value, type: ex.type || 'single_line_text_field' } });
          else await postJson(`draft_orders/${inv.draftId}/metafields.json`, { metafield: { namespace: 'custom', key, type: 'single_line_text_field', value } });
        };
        await put('b2b_cancel_reason', reason);
        await put('serial_code', `${inv.number} (CANCELLED)`);
        if (d && d.status !== 'completed') {
          const tags = splitTags(d.tags).filter(t => t !== 'b2b-issued');
          if (!tags.includes('b2b-cancelled')) tags.push('b2b-cancelled');
          await putJson(`draft_orders/${inv.draftId}.json`, { draft_order: { id: Number(inv.draftId), tags: tags.join(', ') } });
        }
      } catch (e) {
        warnings.push('the invoice draft could not be marked cancelled — do not print it');
        log.warn('old-gold', `${inv.number} void in ledger, marking draft ${inv.draftId} failed: ${e.message}`);
      }
      try {
        for (const key of [MARK_DRAFT, MARK_NUMBER]) {
          const m = metafields.find(x => x.namespace === 'custom' && x.key === key);
          if (m) await deleteJson(`metafields/${m.id}.json`);
        }
        await upsertOrderText(orderId, metafields, 'old_gold_invoice_cancelled', `${inv.number} — ${reason}`.slice(0, 250));
      } catch (e) {
        warnings.push('the order still points at the cancelled invoice; a new one can still be raised');
        log.warn('old-gold', `${order.name}: clearing the invoice marker failed: ${e.message}`);
      }
      return res.json({ ok: true, number: inv.number, warning: warnings.join('; ') || undefined });
    } catch (e) {
      log.error('old-gold', `cancel ${orderId}: ${e.response?.data ? JSON.stringify(e.response.data) : e.message}`);
      return res.status(e.status || 500).json({ ok: false, error: e.message });
    }
  });
}

module.exports = { register };
