require('dotenv').config();
const path    = require('path');
const express = require('express');
const cors    = require('cors');
const axios   = require('axios');
const { config, flagOn } = require('./src/core/config');
const { log } = require('./src/core/logger');
const secretbox = require('./src/core/secretbox');
const { hasAdminSecret } = require('./src/core/auth');
const { getMetafieldType, updateDraftOrderMetafields, updateOrderMetafields } = require('./src/core/metafields');
const { sendEmail, sendDepositEmail, withStoreCc } = require('./src/integrations/email');
// Customer-facing voucher / exchange-note bodies use the v2 templates (2026-08-07 redesign).
const { buildVoucherV2Html, buildExchangeNoteV2Html } = require('./src/integrations/email/templates');
const { startVoucherExpirySweep } = require('./src/modules/adjustments/voucher_expiry_sweep');
const { startCadAdvanceSweep, runCadAdvanceSweep } = require('./src/modules/adjustments/cad_advance_sweep');
const { startSerialDriftSweep } = require('./src/modules/serialization/drift_sweep');
const { handlePoWebhook } = require('./src/modules/procurement/webhook');
const { handlePoAction }  = require('./src/modules/procurement/action');
const { syncDraftOrderToSheet, syncOrderToSheet, syncAllDraftOrders, syncAllOrders, removeDraftFromSheet, pruneOrphans } = require('./src/modules/procurement/sync');
const { batchRaisePo } = require('./src/modules/procurement/batch');
const { createPaymentLink: createGokwikLink, cancelPaymentLink: cancelGokwikLink } = require('./src/integrations/gokwik');
const { captureGokwikWebhook } = require('./src/integrations/gokwik/capture');
const { sendSMS } = require('./src/integrations/sms');
const { registerRepairRoutes, handleRepairPayment, handleRepairDraftUpdate } = require('./src/modules/after-sales');
const serialization = require('./src/modules/serialization');
const { preTaxBase } = require('./src/modules/pricing/reprice_base');
const creditInstruments = require('./src/modules/adjustments/credit_instruments');
const { handleTypeformWebhook } = require('./src/integrations/typeform');
// Pine Labs card terminals — push, poll, cancel, callbacks. Lifted out of this file wholesale.
// What remains here is the draft-created auto-push (a mixed concern) and /api/test-db's readout.
const pine = require('./src/integrations/pine');
// Loyalty programme: tiers on lifetime spend, % off diamond + % off making (capped per bill), online and in-store.
const loyaltyDraft = require('./src/modules/loyalty/draft');
const loyaltyEngine = require('./src/modules/loyalty/engine');
const buyPlanLock = require('./src/modules/payments/buy-plan/lock');
const { loadConfig: loadLoyaltyConfig } = require('./src/modules/loyalty/config');
const discountBreakup = require('./src/modules/pricing/discount_breakup');
const { startLoyaltySweep } = require('./src/modules/loyalty/sweep');
const { startBuyPlanSweep } = require('./src/modules/payments/buy-plan/sweep');
const { restoreDeletedPlanDraft } = require('./src/modules/payments/buy-plan/restore');
const { conversionBlock: buyPlanConversionBlock } = require('./src/modules/payments/buy-plan/convert');

const app = express();
app.use(cors());
require('./src/core/body').mountBodyParsers(app);   // JSON, then text; recon uploads and images are left to their routes

// Shared primitives live in src/core/ — one definition, one place to change.
const { supabase } = require('./src/core/supabase');
const {
  getShopifyToken, initShopifyToken, getTokenState, shopifyHeaders,
  getBuyingRateTable, buyingRateFor, installShopifyRetry,
} = require('./src/core/shopify');

// Install BEFORE anything can issue a Shopify call. This is an interceptor on the shared axios
// instance, so it covers the direct axios calls throughout this file as well as the core helpers —
// see the note in src/core/shopify.js for the #D223 failure it exists to stop.
installShopifyRetry(axios);

const AUTO_PUSH_TO_TERMINAL       = config.auto.pushToTerminal;
const AUTO_CONVERT_DRAFT_TO_ORDER = config.auto.convertDraftToOrder;
const AUTO_SEND_DRAFT_INVOICE     = config.auto.sendDraftInvoice;
const AUTO_SEND_DEPOSIT_EMAIL     = config.auto.sendDepositEmail;

// Serialization feature flags — wire one doc type at a time.
// Lenient parse so True/TRUE/1/yes/whitespace all count as on.
const SERIAL_CUSTOMER_ORDER = config.serial.customerOrder;
const SERIAL_REPAIR         = config.serial.repair;
const SERIAL_MEMO_TRANSFER  = config.serial.memoTransfer;
const SERIAL_PO             = config.serial.po;

// Customer-order serials only mint for orders created on/after this cutoff (IST).
// Overridable via env; default = 1 Aug 2026 so July (and earlier) orders are never auto-numbered.
const SERIAL_CUSTOMER_ORDER_START = config.serial.customerOrderStart;

// Typeform in-store customer capture -> Shopify customer + metafields.
app.post('/api/webhooks/typeform/customer-capture',
  (req, res) => handleTypeformWebhook(req, res, { supabase, getShopifyToken }));


// ─────────────────────────────────────────
// Shopify Helpers
// ─────────────────────────────────────────

async function completeShopifyOrder(shopifyDraftId, transactionDbId) {
  try {
    // A buy-plan draft still owing money is never converted (founder, 2026-11-09).
    const planBlock = await buyPlanConversionBlock(shopifyDraftId).catch(e => { console.error(`buy-plan conversion check: ${e.message}`); return null; });
    if (planBlock) { console.warn(`⛔ not converting ${shopifyDraftId}: ${planBlock}`); return null; }
    const token = await getShopifyToken();
    const shopifyResponse = await axios.put(
      `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${shopifyDraftId}/complete.json`,
      { payment_pending: false },
      { headers: { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' }, timeout: 15000 }
    );
    const finalOrderId = shopifyResponse.data.draft_order.order_id;
    console.log(`✅ Shopify order completed: ${finalOrderId}`);
    await supabase.from('transactions').update({ final_shopify_order_id: finalOrderId.toString() }).eq('id', transactionDbId);
    return finalOrderId;
  } catch (error) {
    console.error('❌ Shopify complete error:', error.response?.data || error.message);
    return null;
  }
}

async function tagShopifyDraftOrder(shopifyDraftId, amountPaid, amountPending, status, paymentMode = null, installmentType = null) {
  try {
    const token = await getShopifyToken();
    const getResponse = await axios.get(
      `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${shopifyDraftId}.json`,
      { headers: { 'X-Shopify-Access-Token': token }, timeout: 10000 }
    );
    const existingTags = getResponse.data.draft_order.tags || '';
    const cleanedTags = existingTags
      .split(',').map(t => t.trim())
      .filter(t => {
        if (!t) return false;
        if (t.startsWith('paid:') || t.startsWith('pending:') || t.startsWith('deposit:')) return false;
        // On final: keep pmode-advance (advance mode must survive), strip only pmode-final
        if (installmentType === 'final') return !t.startsWith('pmode-final:');
        // On advance or unknown: clean slate for all pmode tags
        return !t.startsWith('pmode-advance:') && !t.startsWith('pmode-final:');
      })
      .join(', ');
    const newTag = status === 'paid'
      ? `deposit:fully-paid, paid:Rs${amountPaid.toFixed(0)}`
      : `deposit:partial, paid:Rs${amountPaid.toFixed(0)}, pending:Rs${amountPending.toFixed(0)}`;
    const pmodeTag = paymentMode && installmentType
      ? `, pmode-${installmentType}:${paymentMode}`
      : '';
    const finalTags = cleanedTags ? `${cleanedTags}, ${newTag}${pmodeTag}` : `${newTag}${pmodeTag}`;
    await axios.put(
      `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${shopifyDraftId}.json`,
      { draft_order: { id: shopifyDraftId, tags: finalTags } },
      { headers: { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' }, timeout: 10000 }
    );
    console.log(`✅ Shopify draft ${shopifyDraftId} tagged: ${newTag}`);
  } catch (err) {
    console.error(`❌ Shopify tag update failed for draft ${shopifyDraftId}:`, JSON.stringify(err.response?.data) || err.message);
  }
}

// Rupees of outstanding balance below which an order counts as fully paid. ONE definition — the
// "fully paid" test used to differ by caller (<= 0.01 on the store_deposits path, < 1 on the
// metafield path, plus a "payment_status already says Full" latch), so the same order could be
// simultaneously fully paid and partially paid depending on which surface you asked.
const PAID_EPSILON = 1;

// Metafield read/write lives in src/core/metafields.js — one writer for both draft_orders
// and orders, which used to be two near-identical copies here.


async function sendDraftOrderInvoice(draftOrderId) {
  try {
    const token = await getShopifyToken();
    await axios.post(
      `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draftOrderId}/send_invoice.json`,
      { draft_order_invoice: {} },
      { headers: { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' }, timeout: 10000 }
    );
    console.log(`✅ Draft invoice sent for ${draftOrderId}`);
  } catch (err) {
    console.error('❌ Draft invoice send failed:', err.response?.data || err.message);
  }
}

async function convertDraftToOrder(draftOrderId, transactionDbId) {
  if (!AUTO_CONVERT_DRAFT_TO_ORDER) {
    console.log(`⏸️  AUTO_CONVERT off — draft ${draftOrderId} ready for manual conversion`);
    return null;
  }
  return completeShopifyOrder(draftOrderId, transactionDbId);
}

// ─────────────────────────────────────────
// Payment Completion Handler
// ─────────────────────────────────────────

// Mints a service serial for a repair draft via the v2 ledger, at the repair-complete trigger
// (not intake) so abandoned intakes never burn a number. Paid repairs use the customer_service
// counter (TS{FY}-{CODE}-{SEQ}, shared with CAD/design); free/complimentary repairs use a SEPARATE
// free_service counter (FS{FY}-{CODE}-{SEQ}) — pass opts.free to route there. Store code = the
// draft's staff-set custom.state_code (place of supply); blank → skip (staff hasn't set it). The
// ledger's (doc_type,resource_id) unique constraint makes this idempotent. Non-throwing.
// Accepts the draft object (preferred) or a bare draft id.
async function assignRepairSerial(draft, opts = {}) {
  if (!SERIAL_REPAIR) return null;
  const draftId = (draft && typeof draft === 'object') ? draft.id : draft;
  const docType = opts.free ? 'free_service' : 'customer_service';
  try {
    const deps  = SERIAL_DEPS();
    const token = await getShopifyToken();
    const mf = await serialization.readSerialMetafields(deps, 'draft_orders', String(draftId), token);
    const storeCode = (mf.state_code || '').toUpperCase().trim();
    if (!storeCode) {
      console.log(`[serial] repair ${draftId}: no state_code set — skipping mint`);
      return null;
    }
    const r = await serialization.mintSerial(deps, {
      docType, storeCode,
      resourceType: 'draft_order', resourceId: String(draftId),
      resourceName: (draft && typeof draft === 'object') ? draft.name : null,
      stamp: true,
    });
    if (r.minted) console.log(`[serial] ${docType} (repair) draft ${draftId} → ${r.serial_code}`);
    return r;
  } catch (err) {
    console.error(`[serial] repair assign failed for ${draftId}:`, err.message);
    return null;
  }
}

// Mints a per-store serial for a memo/transfer draft via the v2 ledger (Stage 4b).
// Store code: a `state:XX` tag → the draft's staff-set custom.state_code.
// Delivery code (destination): the draft's staff-set custom.delivery_code (required).
// Idempotent via the ledger's (doc_type,resource_id) constraint; once a serial exists the
// trigger tag is cleared so the draft-update webhook stops re-firing.
async function assignDocSerial(draft, docType, removeTag = null) {
  try {
    const deps  = SERIAL_DEPS();
    const token = await getShopifyToken();
    const mf = await serialization.readSerialMetafields(deps, 'draft_orders', String(draft.id), token);

    const stateTag  = (draft.tags || '').split(',').map(t => t.trim()).find(t => /^state:/i.test(t));
    const storeCode = (stateTag ? stateTag.split(':')[1] : (mf.state_code || '')).toUpperCase().trim();
    if (!storeCode) { console.log(`[serial] ${docType} draft ${draft.id}: no store code yet — skipping`); return; }

    // Destination is optional now — DC/b2b serials encode origin only; delivery_code (when set) is
    // still captured on the resource for the document body, just not required to mint.
    const deliveryCode = (mf.delivery_code || '').toUpperCase().trim();

    const r = await serialization.mintSerial(deps, {
      docType, storeCode, deliveryCode,
      resourceType: 'draft_order', resourceId: String(draft.id), resourceName: draft.name,
      stamp: true,
    });
    if (r.minted) console.log(`[serial] ${docType} draft ${draft.id} → ${r.serial_code}`);
    // Clear the trigger tag whether we just minted or it was already in the ledger — the doc is numbered.
    if (removeTag) await removeTagFromDraft(String(draft.id), removeTag);
  } catch (err) {
    console.error(`[serial] ${docType} assign failed for ${draft.id}:`, err.message);
  }
}

// Retires a delivery_challan serial when staff tag the draft cancel-memo-custom.
// Number is marked cancelled in the ledger and never reused (GST-clean audit).
async function cancelDocSerial(draft, docType, removeTag = null) {
  try {
    const r = await serialization.cancelSerial(SERIAL_DEPS(), { docType, resourceId: String(draft.id) });
    if (r) console.log(`[serial] ${docType} draft ${draft.id} serial retired (cancelled)`);
    if (removeTag) await removeTagFromDraft(String(draft.id), removeTag);
  } catch (err) {
    console.error(`[serial] ${docType} cancel failed for ${draft.id}:`, err.message);
  }
}

// Detects draft-document trigger tags and mints/retires the matching serial.
//   make-memo-custom → delivery_challan (DC-{CODE}-{SEQ}), retire on cancel-memo-custom
//
// ONE tag raises the delivery challan, and it both prices and numbers the document:
// handleWeightedDocReprice charges gold 100% + making 100% + diamond 50%, and the number drawn
// here is the DC- series — the challan's own numbering convention (founder directive 2026-09-15).
//
// make-challan (which minted DC- but never repriced — the reason it looked broken on the floor)
// and make-transfer (b2b / AURA-…) were RETIRED the same day as redundant. Neither they nor the
// memo_custom MEMO- series had issued a number outside testing, so nothing historical depends on
// any of it; memo_custom and b2b are now dead doc types kept only so the registry stays readable.
// The destination store still comes from custom.delivery_code, which the metafield panel already
// labels as challan-only.
//
// (PO is no longer minted here — it mints at HQ acknowledge in handlePoAction.)
async function handleDocumentSerialTags(draft) {
  if (!SERIAL_MEMO_TRANSFER) return;
  const tags = (draft.tags || '').split(',').map(t => t.trim().toLowerCase());
  if (tags.includes('b2b-issued')) return;   // a B2B sale draft never also takes a challan number
  if (tags.includes('make-memo-custom'))        await assignDocSerial(draft, 'delivery_challan', 'make-memo-custom');
  else if (tags.includes('cancel-memo-custom')) await cancelDocSerial(draft, 'delivery_challan', 'cancel-memo-custom');
}

// Net-to-collect base for a draft = total − ALL post-tax adjustments (exchange/voucher/old-gold/advance),
// as frozen in custom.amount_to_be_collected by syncAmountToCollect on every draft change. Payment
// surfaces (amount_pending, deposit balance, tags, emails) must reconcile against THIS, not the gross
// total — otherwise a customer with adjustments is over-billed. Falls back to the raw total when the
// field is absent (legacy drafts / webhook race / pure-online). Always returns a finite number ≥ 0.
async function getCollectionBase(draftOrderId, fallbackTotal) {
  const fallback = parseFloat(fallbackTotal) || 0;
  try {
    const token = await getShopifyToken();
    const { data } = await axios.get(
      `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draftOrderId}/metafields.json`,
      { headers: { 'X-Shopify-Access-Token': token }, timeout: 10000 }
    );
    const m = (data.metafields || []).find(x => x.namespace === 'custom' && x.key === 'amount_to_be_collected');
    const v = m ? parseFloat(m.value) : NaN;
    return Number.isFinite(v) && v >= 0 ? v : fallback;
  } catch (e) {
    console.error(`getCollectionBase(${draftOrderId}) failed: ${e.message} — using raw total ${fallback}`);
    return fallback;
  }
}

// Payment installments — pure helpers live in src/modules/payments/installments.js so the
// backfill script and unit tests can use the same arithmetic. See that file for the data model.
const {
  MAX_INSTALLMENTS, maxInstallmentsFor, readInstallments, sumInstallments, installmentModes, installmentLegPatch, planLegPatch,
  materializeLegacyLeg,
} = require('./src/modules/payments/installments');
const { isCommsTag, commsTagsFromMetafields } = require('./src/core/comms_tags');
// Savings Scheme Vouchers (SSV…) may be used in part: apply/settle hooks below. Inert for every other code.
const savingsRedeem = require('./src/modules/payments/savings-plan/redeem');
// Refunds — money OUT, a parallel dimension to the legs above. amount_paid is never written down;
// paymentState is the single place the net-of-refund balance is derived, so the four call sites that
// compute one cannot drift. See src/modules/payments/refunds.js.
const {
  readRefunds, sumRefunds, paymentState, orderCollectionBase,
} = require('./src/modules/payments/refunds');
const { createRefundHandlers } = require('./src/modules/payments/refund_handlers');
const backfillInstallments = require('./src/modules/payments/backfill-installments');

// What a draft has been paid, in Rs — read from the metafields. The metafields are the surface
// staff type into and the invoice reads, so they are the union of every payment route: the panel
// writes them directly, and the cash/gateway paths write them too.
//
// Legacy fallback: drafts predating installments carry only amount_paid (+ amount_paid_final).
// While dual-write is on, fall back to those so a mid-migration payment never resets a recorded
// balance to zero.
async function getInstallmentState(draftOrderId) {
  const num = (v) => { const n = parseFloat(v); return Number.isFinite(n) && n >= 0 ? n : 0; };
  try {
    const token = await getShopifyToken();
    const { data } = await axios.get(
      `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draftOrderId}/metafields.json`,
      { headers: { 'X-Shopify-Access-Token': token }, timeout: 10000 }
    );
    const map = {};
    for (const m of (data.metafields || [])) if (m.namespace === 'custom') map[m.key] = m.value;
    const rows = readInstallments(map);
    const legacyTotal = num(map.amount_paid) + num(map.amount_paid_final);
    return { rows, total: rows.length ? sumInstallments(rows) : legacyTotal, legacyTotal, map };
  } catch (e) {
    console.error(`getInstallmentState(${draftOrderId}) failed: ${e.message} — assuming 0`);
    return { rows: [], total: 0, legacyTotal: 0, map: {} };
  }
}

// Reconcile a store_deposits row against the metafields BEFORE recording a new payment.
//
// The panel writes amount_paid straight to the metafield and never touches Supabase, so a
// staff-entered payment is invisible to the deposit row. Without this, a draft with a panel-entered
// Rs10,000 advance and no deposit row would take a Rs37,573.19 cash payment, create the row at
// amount_paid 0, label the payment 'advance' (payment_status === 'unpaid'), and overwrite the
// staff-entered advance — silently destroying Rs10,000 of recorded collection.
//
// We take the HIGHER of the two as the base: money that either surface believes was collected is
// never dropped. A divergence means one side missed a write, so it is logged rather than swallowed.
//
// Returns the installment state alongside, so callers can place the new leg without re-fetching.
// installmentType is retained ONLY for the store_deposit_payments audit column and the legacy
// pmode-*/payment_mode_* dual-write; it no longer drives any balance arithmetic.
async function reconcileDepositPaid(draftOrderId, deposit) {
  const dbPaid = parseFloat(deposit?.amount_paid) || 0;
  const state = await getInstallmentState(draftOrderId);
  const mfPaid = state.total;
  const basePaid = Math.max(dbPaid, mfPaid);
  if (Math.abs(dbPaid - mfPaid) >= 0.5) {
    console.warn(`[payments] draft ${draftOrderId}: deposit/metafield divergence — store_deposits=Rs${dbPaid.toFixed(2)} metafields=Rs${mfPaid.toFixed(2)} → using Rs${basePaid.toFixed(2)}`);
  }
  return { basePaid, state, installmentType: basePaid > 0 ? 'final' : 'advance' };
}

// Metafield patch recording ONE new payment leg plus the derived cumulative total.
//
// amount_paid now carries the FULL cumulative figure, and amount_paid_final is pinned to 0.
// That keeps both generations of reader correct with no branching: readers that take amount_paid
// alone (all four invoice templates, the sales report) get the true total — which is the
// under-reporting bug fixed — and readers that sum amount_paid + amount_paid_final (the tag
// engine, the adjustment report) get total + 0. Splitting the value across both fields instead
// would make the summing readers double-count.
function paymentLegPatch(state, { value, mode, date }, cumulativePaid) {
  // Fold any pre-installment balance into its own leg FIRST, so the new payment lands in the next
  // free slot after it and the leg sum reconciles to amount_paid. Without this the older money has
  // no leg, and the next recompute writes the balance down by exactly that amount.
  const { rows, patch: legacyPatch } = materializeLegacyLeg(state.map, state.rows);
  // A buy-plan draft has 6 slots, a savings-plan draft 10, anything else 4 (maxInstallmentsFor,
  // payments/installments.js). A buy plan adds the payment to its installment's own slot instead
  // (planLegPatch). A savings draft carries no plan_due_dates, so it takes the second branch.
  const dueDatesCsv = String((state.map || {}).plan_due_dates || '').trim();
  const leg = dueDatesCsv ? planLegPatch(rows, { value, mode, date }, dueDatesCsv)
    : installmentLegPatch(rows, { value, mode, date }, { max: maxInstallmentsFor(state.map) });
  const patch = Object.assign({}, legacyPatch, leg);
  patch.amount_paid = cumulativePaid.toFixed(2);
  patch.amount_paid_final = '0'; // legacy field, retired at rollout step 6
  return patch;
}

async function handlePaymentCompletion(transaction, overrides = {}) {
  if (!transaction.shopify_draft_id) return;
  // paidDate: the day the money came in, when it is not today (a savings-plan payment recorded after the
  // fact, savings-plan/routes.js). Everything else records today.
  const { utr = null, paymentSource = 'pine', paymentModeOverride = null, paidDate = null } = overrides;
  const paymentMode = paymentModeOverride || transaction.payment_mode || 'pos';

  if (transaction.is_partial) {
    console.log(`Partial payment confirmed — draft ${transaction.shopify_draft_id} source=${paymentSource}`);
    const amountPaidRupees = transaction.amount_paisa / 100;

    let { data: deposit } = await supabase
      .from('store_deposits').select('*')
      .eq('draft_order_id', transaction.shopify_draft_id).maybeSingle();

    if (!deposit) {
      let totalRupees;
      try {
        const token = await getShopifyToken();
        const { data: draftData } = await axios.get(
          `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${transaction.shopify_draft_id}.json`,
          { headers: { 'X-Shopify-Access-Token': token }, timeout: 10000 }
        );
        totalRupees = parseFloat(draftData.draft_order.total_price);
        console.log(`Draft ${transaction.shopify_draft_id}: order total from Shopify = Rs${totalRupees}`);
      } catch (fetchErr) {
        console.error(`Draft ${transaction.shopify_draft_id}: could not fetch order total — ${fetchErr.message}`);
        totalRupees = transaction.total_amount_paisa ? transaction.total_amount_paisa / 100 : amountPaidRupees;
      }
      const { data: newDeposit } = await supabase.from('store_deposits').insert({
        draft_order_id:   transaction.shopify_draft_id,
        draft_order_name: transaction.draft_order_name,
        customer_name:    transaction.customer_name || '',
        total_amount:     totalRupees,
        amount_paid:      0,
        amount_pending:   totalRupees,
        payment_status:   'unpaid'
      }).select().single();
      deposit = newDeposit;
    }

    if (!deposit) { console.error(`Could not find or create store_deposits for draft ${transaction.shopify_draft_id}`); return; }

    // Base this payment on what EITHER surface already recorded — see reconcileDepositPaid.
    const { basePaid, installmentType, state } = await reconcileDepositPaid(transaction.shopify_draft_id, deposit);
    const newAmountPaid    = basePaid + amountPaidRupees;
    // Reconcile against the net-to-collect (refreshed here so adjustments applied AFTER the deposit
    // row was created still land), never the gross total.
    const collectionBase   = await getCollectionBase(transaction.shopify_draft_id, deposit.total_amount);
    // Money already refunded on this draft still counts against the balance: a customer who paid
    // 50k, had 10k returned, and now pays again owes 10k MORE than paid-so-far alone would suggest.
    // Without this term the top-up would settle the draft ten thousand rupees short.
    const alreadyRefunded  = parseFloat(deposit.amount_refunded) || 0;
    const refundState      = paymentState({ amountPaid: newAmountPaid, amountRefunded: alreadyRefunded, collectionBase, epsilon: PAID_EPSILON });
    const newAmountPending = refundState.amountPending;
    const newStatus        = refundState.isFull ? 'paid' : 'partial';

    await supabase.from('store_deposits').update({
      total_amount:   collectionBase,
      amount_paid:    newAmountPaid,
      amount_pending: Math.max(0, newAmountPending),
      payment_status: newStatus,
      updated_at:     new Date().toISOString()
    }).eq('id', deposit.id);

    await supabase.from('store_deposit_payments').insert({
      deposit_id:       deposit.id,
      draft_order_id:   transaction.shopify_draft_id,
      amount:           amountPaidRupees,
      payment_mode:     paymentMode,
      notes:            `${paymentSource} txn ${transaction.id}`,
      pine_ptrid:       transaction.pine_ref_id || null,
      recorded_by:      paymentSource,
      installment_type: installmentType,
      utr:              utr,
      payment_source:   paymentSource,
      created_at:       new Date().toISOString()
    });

    await tagShopifyDraftOrder(transaction.shopify_draft_id, newAmountPaid, Math.max(0, newAmountPending), newStatus, paymentMode, installmentType);

    const metafieldUpdate = {
      payment_status:  newStatus === 'paid' ? 'Full' : 'Partial',  // choice-list values: Partial|Full|None
      // Record this payment as its OWN installment leg (value + mode + date) and set amount_paid to
      // the cumulative sum. Payments arrive incrementally here, so we append rather than replace.
      ...paymentLegPatch(state, { value: amountPaidRupees, mode: paymentMode, date: /^\d{4}-\d{2}-\d{2}$/.test(String(paidDate || '')) ? paidDate : new Date().toISOString().slice(0, 10) }, newAmountPaid),
      amount_pending:  Math.max(0, newAmountPending).toFixed(2)
    };
    // DUAL-WRITE (remove at rollout step 6): legacy two-slot modes, still read by unmigrated
    // invoice templates and the sales report until they move to the installment legs.
    if (installmentType === 'advance') {
      metafieldUpdate.payment_mode_advance = paymentMode;
    }
    if (installmentType === 'final') metafieldUpdate.payment_mode_final = paymentMode;
    // Track the balance both ways — is_finalized drives is_fully_paid on the tax invoice.
    metafieldUpdate.is_finalized = newStatus === 'paid' ? 'true' : 'false';
    await updateDraftOrderMetafields(transaction.shopify_draft_id, metafieldUpdate);

    const { data: updatedDeposit } = await supabase
      .from('store_deposits').select('*').eq('id', deposit.id).single();

    if (AUTO_SEND_DEPOSIT_EMAIL) {
      await sendDepositEmail(
        transaction.shopify_draft_id, transaction.draft_order_name,
        newAmountPaid, Math.max(0, newAmountPending), newStatus, updatedDeposit, getShopifyToken
      );
    } else {
      console.log(`⏸️  AUTO_SEND_DEPOSIT_EMAIL off — skipping deposit email for draft ${transaction.shopify_draft_id}`);
    }

    if (newStatus === 'partial' && AUTO_SEND_DRAFT_INVOICE) {
      await sendDraftOrderInvoice(transaction.shopify_draft_id);
    }

    if (newStatus === 'paid') {
      console.log(`✅ Fully paid — draft ${transaction.shopify_draft_id}`);
      await convertDraftToOrder(transaction.shopify_draft_id, transaction.id);
    } else {
      console.log(`⏳ ${installmentType} recorded — Rs${Math.max(0, newAmountPending).toFixed(2)} pending`);
    }

  } else {
    await convertDraftToOrder(transaction.shopify_draft_id, transaction.id);
  }
}

// ─────────────────────────────────────────
// Core Push Logic
// ─────────────────────────────────────────


// ─────────────────────────────────────────
// Background Poller (30s)
// ─────────────────────────────────────────


// ─────────────────────────────────────────
// Routes
// ─────────────────────────────────────────

app.get('/api/test-db', async (req, res) => {
  // PUBLIC: only "is the database reachable" — the health check DEPLOY.md relies on.
  // FULL READOUT: needs a signed request (x-timanti-signature, tools/sign-request.js) or the
  // x-admin-secret header. Even then the Pine security tokens are NEVER returned, only whether each
  // is set and whether it is encrypted (src/core/secretbox.js). Until 2026-12-26 this route returned
  // every store row, tokens included, to anyone with the URL.
  const { data: storeRows, error: dbError } = await supabase.from('stores').select('*');
  const authorised = secretbox.hasAdminSignature(req) || (req.headers['x-admin-secret'] && hasAdminSecret(req));
  if (!authorised) {
    return res.status(dbError ? 503 : 200).json({
      ok: !dbError, database: dbError ? `error: ${dbError.message}` : 'reachable',
      detail: 'Send a signed request (tools/sign-request.js) for the full readout.',
    });
  }
  const stores = (storeRows || []).map(({ security_token, ...rest }) => ({ ...rest, security_token: secretbox.describe(security_token) }));
  const { data: locations } = await supabase.from('locations').select('*');
  return res.json({
    stores, locations,
    fieldEncryptionKey: secretbox.hasKey() ? 'SET' : 'not set',
    config: {
      autoPushToTerminal:     AUTO_PUSH_TO_TERMINAL,
      pinePaymentMode:        process.env.PINE_PAYMENT_MODE || 'integer',
      pinePaymentModeValue:   pine.getPinePaymentMode(),
      shopifyTokenCached:     getTokenState().cached,
      shopifyTokenAgeMinutes: getTokenState().ageMinutes
    },
    env: {
      supabaseUrl:         process.env.SUPABASE_URL          ? 'SET' : 'MISSING',
      serviceKey:          process.env.SUPABASE_SERVICE_KEY  ? 'SET' : 'MISSING',
      pineUrl:             process.env.PINE_LABS_API_URL     ? 'SET' : 'MISSING',
      shopifyUrl:          process.env.SHOPIFY_STORE_URL     ? 'SET' : 'MISSING',
      shopifyClientId:     process.env.SHOPIFY_CLIENT_ID     ? 'SET' : 'MISSING ⚠️',
      shopifyClientSecret: process.env.SHOPIFY_CLIENT_SECRET ? 'SET' : 'MISSING ⚠️',
      resendApiKey:        process.env.RESEND_API_KEY        ? 'SET' : 'MISSING ⚠️',
      // Repair wallet refunds post the voucher-issue request to the sheet, and build their own
      // signed callback URL. Both fail SOFT (the customer sees "we're on it"), so a missing secret
      // is invisible in production unless it is surfaced here.
      appsScriptUrl:         process.env.APPS_SCRIPT_URL          ? 'SET' : 'MISSING ⚠️',  // PO Tracker web app
      exchangeAppsScriptUrl: process.env.EXCHANGE_APPS_SCRIPT_URL ? 'SET' : 'MISSING ⚠️',  // Exchange Calculator (CN Log) web app
      serverUrl:           process.env.SERVER_URL            ? 'SET' : 'defaulting to timanti-middleware.fly.dev'
    },
    // WHERE REPAIR MAIL ACTUALLY GOES.
    //
    // "SET / MISSING" above cannot answer "why did this land in my personal inbox" — the address is
    // in a secret nobody can read back, so the only way to settle it is to resolve the routing here
    // and show it. Masked to the first three characters plus the domain: enough to recognise an
    // address you already know, not enough to harvest one.
    //
    // repairTestOverride is the one that swallows everything: while it is set, every repair email —
    // customer and internal — goes there alone and every copy is dropped.
    emailRouting: (() => {
      const mask = (a) => {
        if (!a) return null;
        const [user, domain] = String(a).split('@');
        if (!domain) return '***';
        return `${user.slice(0, 3)}***@${domain}`;
      };
      const storeEmail = process.env.STORE_EMAIL || 'hsrstore@timanti.in';
      return {
        repairTestOverride: process.env.REPAIR_TEST_EMAIL
          ? `⚠️  ACTIVE — ALL repair mail goes only to ${mask(process.env.REPAIR_TEST_EMAIL)}`
          : 'not set (correct for production)',
        internalRepairTo:  mask(storeEmail),
        internalRepairCc:  mask(process.env.HQ_EMAIL) || 'none',
        customerRepairBcc: mask(storeEmail),
        accountsDigestTo:  mask(config.email.accounts) || 'none',
      };
    })()
  });
});

app.get('/api/draft-orders', async (req, res) => {
  try {
    const token = await getShopifyToken();
    const statusFilter = req.query.status || 'open';
    const allOrders = [];
    let pageInfo = null;
    let hasMore = true;

    while (hasMore) {
      const params = new URLSearchParams({
        limit: 250,
        status: statusFilter,
        order: 'created_at desc'
      });
      if (pageInfo) params.set('page_info', pageInfo);

      const url = `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders.json?${params}`;
      const response = await axios.get(url, { headers: { 'X-Shopify-Access-Token': token }, timeout: 30000 });

      allOrders.push(...response.data.draft_orders);

      const linkHeader = response.headers['link'] || '';
      const nextMatch = linkHeader.match(/<[^>]*page_info=([^>&"]+)[^>]*>;\s*rel="next"/);
      if (nextMatch) {
        pageInfo = nextMatch[1];
      } else {
        hasMore = false;
      }
    }

    return res.json({ draft_orders: allOrders });
  } catch (err) {
    return res.status(err.response?.status || 500).json({ success: false, error: err.response?.data || err.message });
  }
});

// GET /api/draft-orders-report
// Query params (all optional):
//   from=YYYY-MM-DD         created_at_min
//   to=YYYY-MM-DD           created_at_max (inclusive — bumped to end of day)
//   paymentStatus=partial|fully-paid|unpaid
//   paymentMode=cash|upi|...  matches pmode-advance or pmode-final
//   nameFrom=1038  nameTo=1053
// Always fetches open + invoice_sent (active drafts only — completed = already an order)
app.get('/api/draft-orders-report', async (req, res) => {
  try {
    const token   = await getShopifyToken();
    const hdrs    = { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json', 'Accept': 'application/json' };

    const filterPaymentStatus = (req.query.paymentStatus || '').toLowerCase();
    const filterPaymentMode   = (req.query.paymentMode   || '').toLowerCase();
    const filterNameFrom = req.query.nameFrom != null ? parseInt(req.query.nameFrom) : null;
    const filterNameTo   = req.query.nameTo   != null ? parseInt(req.query.nameTo)   : null;

    const baseQp = new URLSearchParams({ limit: '250' });
    if (req.query.from) baseQp.set('created_at_min', new Date(req.query.from).toISOString());
    if (req.query.to)   baseQp.set('created_at_max', new Date(req.query.to + 'T23:59:59Z').toISOString());

    // Fetch open and invoice_sent separately — Shopify has no multi-status param for draft orders
    const startUrls = ['open', 'invoice_sent'].map(s => {
      const qp = new URLSearchParams(baseQp);
      qp.set('status', s);
      return `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders.json?${qp}`;
    });

    const rows = [];

    for (const startUrl of startUrls) {
      let pageUrl = startUrl;
      while (pageUrl) {
        const { data, headers: respHeaders } = await axios.get(pageUrl, { headers: hdrs, timeout: 30000 });

      for (const d of (data.draft_orders || [])) {
        // Name range filter
        const nameNum = parseInt((d.name || '').replace(/\D/g, ''));
        if (filterNameFrom !== null && nameNum < filterNameFrom) continue;
        if (filterNameTo   !== null && nameNum > filterNameTo)   continue;

        const tags = (d.tags || '').split(',').map(t => t.trim()).filter(Boolean);
        const tag  = (prefix) => { const t = tags.find(t => t.startsWith(prefix)); return t ? t.slice(prefix.length) : ''; };

        const depositTag   = tag('deposit:');
        // `pmodes:` is the aggregate covering every installment leg; the two-slot tags are the
        // pre-migration fallback. Matching against the union means the filter sees a mode used in
        // ANY leg, not just the two that used to have named slots.
        const pmodesTag    = tag('pmodes:');
        const pmodeAdvance = tag('pmode-advance:');
        const pmodeFinal   = tag('pmode-final:');
        const allModes     = [...new Set(
          pmodesTag.split('/').concat([pmodeAdvance, pmodeFinal]).filter(Boolean).map(m => m.toLowerCase())
        )];

        const paymentStatus = depositTag === 'fully-paid' ? 'fully-paid'
                            : depositTag === 'partial'    ? 'partial'
                            : 'unpaid';

        if (filterPaymentStatus && paymentStatus !== filterPaymentStatus) continue;
        if (filterPaymentMode && !allModes.includes(filterPaymentMode)) continue;

        // Only relevant payment tags in a comma-separated list
        const paymentTags = tags
          .filter(t => t.startsWith('deposit:') || t.startsWith('paid:') ||
                       t.startsWith('pending:') || t.startsWith('pmode-') || t.startsWith('pmodes:'))
          .join(', ');

        const customer = d.customer
          ? `${d.customer.first_name || ''} ${d.customer.last_name || ''}`.trim()
          : (d.billing_address?.name || '');

        const day = d.created_at ? new Date(d.created_at).toLocaleDateString('en-IN') : '';

        // One row per non-discount line item
        const productItems = (d.line_items || []).filter(
          item => !((item.title || '').toLowerCase().includes('discount') && parseFloat(item.price) < 0)
        );

        for (const item of productItems) {
          const prop = (name) => {
            const p = (item.properties || []).find(p => p.name === name);
            return p ? parseFloat((p.value || '0').replace('Rs', '').trim()) || 0 : 0;
          };

          const grossValue = prop('Gross Value') || parseFloat(item.price) * item.quantity;
          const discount   = prop('Discount Applied');
          const grossSales = parseFloat((grossValue + discount).toFixed(2));
          const netSales   = parseFloat(grossValue.toFixed(2));
          const discounts  = discount > 0 ? parseFloat((-discount).toFixed(2)) : 0;

          rows.push({
            'Day':                    day,
            'Order name':             d.name || '',
            'Product title':          item.title || '',
            'Product variant title':  item.variant_title || '',
            'Customer name':          customer,
            'Gross sales':            grossSales,
            'Discounts':              discounts,
            'Returns':                0,
            'Net sales':              netSales,
            'Shipping charges':       0,
            'Return fees':            0,
            'Taxes':                  0,
            'Total sales':            netSales,
            'Payment Tags':           paymentTags,
          });
        }
      }

        const link = respHeaders['link'] || '';
        const next = link.match(/<([^>]+)>;\s*rel="next"/);
        pageUrl = next ? next[1] : null;
      }
    }

    const csvCols = ['Day','Order name','Product title','Product variant title','Customer name',
                     'Gross sales','Discounts','Returns','Net sales','Shipping charges',
                     'Return fees','Taxes','Total sales','Payment Tags'];
    const escape  = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const csvLines = [
      csvCols.join(','),
      ...rows.map(r => csvCols.map(c => escape(r[c])).join(',')),
    ];

    const filename = `draft-orders-report-${new Date().toISOString().slice(0,10)}.csv`;
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.send(csvLines.join('\r\n'));

  } catch (err) {
    console.error('draft-orders-report error:', err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/serial-report
// Serial report read straight from the v2 serial_ledger (the source of truth — includes both
// active and cancelled/retired numbers, no Shopify GraphQL crawl). Returns JSON rows (default)
// for the reporting Apps Script, or CSV with ?format=csv.
//
// Query params (all optional):
//   docType=customer_order|repair|po|memo|transfer|credit_note
//   state=KA-HSR|MH-HQ|...                (matches ledger store_code)
//   status=active|cancelled|all          (default all — shows retired numbers too)
//   from=YYYY-MM-DD   to=YYYY-MM-DD       (ledger created_at range)
//   format=json|csv                       (default json)
app.get('/api/serial-report', async (req, res) => {
  try {
    const docType = (req.query.docType || '').toLowerCase();
    const state   = (req.query.state || '').toUpperCase();
    const status  = (req.query.status || 'all').toLowerCase();
    const from    = req.query.from || null;
    const to      = req.query.to || null;

    let q = supabase.from('serial_ledger').select('*').order('seq', { ascending: true }).limit(10000);
    if (docType)            q = q.eq('doc_type', docType);
    if (status !== 'all')   q = q.eq('status', status);
    if (from)               q = q.gte('created_at', new Date(from).toISOString());
    if (to)                 q = q.lte('created_at', new Date(to + 'T23:59:59Z').toISOString());

    const { data, error } = await q;
    if (error) throw new Error(error.message);

    // store_code may be FY-folded ("27|KA-HSR") for per-FY doc types; compare/show the bare store.
    const bareStore = (sc) => String(sc || '').split('|').pop();
    const filtered = state ? (data || []).filter(r => bareStore(r.store_code).toUpperCase() === state) : (data || []);

    const rows = filtered.map(r => ({
      resource:       r.resource_type || '',
      name:           r.resource_name || '',
      created_at:     r.created_at ? new Date(r.created_at).toLocaleDateString('en-IN') : '',
      customer:       '',   // not tracked in the ledger
      // The amount field (migration 004) when it is filled. Older hand-raised rows carry their amount
      // only in the label ("KA-HSR → MH-HQ · Rs 1,25,000"), so that is the fallback.
      total:          r.amount != null ? String(r.amount)
                    : r.resource_type === 'manual' ? ((/\bRs ([\d,]+(?:\.\d+)?)/.exec(r.resource_name || '') || [])[1] || '').replace(/,/g, '') : '',
      document_type:  r.doc_type || '',
      state_code:     bareStore(r.store_code),
      serial_no:      r.seq != null ? String(r.seq) : '',
      serial_code:    r.serial_code || '',
      serial_display: r.serial_code || '',
      status:         r.status || '',
      cancelled_at:   r.cancelled_at ? new Date(r.cancelled_at).toLocaleDateString('en-IN') : '',
      taxable_value:  r.taxable_value != null ? String(r.taxable_value) : '',
      gst_amount:     r.gst_amount != null ? String(r.gst_amount) : '',
      from_code:      r.from_code || '',
      to_code:        r.to_code || '',
      party:          r.party || '',
      // One readable cell: "SKU desc ×qty Rs value; …" — the full list stays in the ledger's items.
      items:          Array.isArray(r.items) ? r.items.map(i => [i.sku, i.desc, i.qty != null && `×${i.qty}`, i.value != null && `Rs ${i.value}`].filter(Boolean).join(' ')).join('; ') : '',
      item_count:     Array.isArray(r.items) ? String(r.items.length) : '',
    }));

    if ((req.query.format || 'json').toLowerCase() === 'csv') {
      const cols = ['resource','name','created_at','customer','total','document_type','state_code','serial_no','serial_code','serial_display','status','cancelled_at',
                    'taxable_value','gst_amount','from_code','to_code','party','item_count','items'];
      const escape = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      const csv = [cols.join(','), ...rows.map(r => cols.map(c => escape(r[c])).join(','))].join('\r\n');
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename="serial-report-${new Date().toISOString().slice(0,10)}.csv"`);
      return res.send(csv);
    }
    return res.json({ success: true, count: rows.length, rows });
  } catch (err) {
    console.error('serial-report error:', err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
});


app.post('/api/shopify-draft-created', async (req, res) => {
  res.status(200).send('OK');
  try {
    const draft = req.body;
    if (!draft || !draft.id) { console.error('Shopify webhook: empty payload'); return; }
    const draftOrderId      = draft.id.toString();
    const draftOrderName    = draft.name || `#${draftOrderId}`;
    const amountInRupees    = draft.total_price;
    const shopifyLocationId = draft.location_id?.toString() || null;
    const terminalTag       = pine.parseTerminalTag(draft.tags);
    console.log(`Shopify draft created: ${draftOrderName} Rs${amountInRupees}`);

    // Auto-hydrate line item properties (Gold, Diamond, Making, _gold_rate, weights) from variant metafields
    try {
      const token = await getShopifyToken();
      const variantItems = (draft.line_items || []).filter(item => item.variant_id);
      if (variantItems.length > 0) {
        const hydrated = await Promise.all(variantItems.map(item => hydrateItemFromVariant(item, token)));
        const allItems = (draft.line_items || []).map(item => {
          const h = hydrated.find(u => u.id === item.id);
          return h || { variant_id: item.variant_id || undefined, quantity: item.quantity, price: item.price, properties: item.properties || [], title: item.title };
        });
        await gqlSetDraftLineItems(draft.id.toString(), allItems, token, {});
        console.log(`Draft created: properties hydrated for ${draftOrderName}`);
      }
    } catch (hydrateErr) {
      console.error(`Draft created: hydration failed for ${draftOrderName}:`, hydrateErr.message);
    }

    if (!AUTO_PUSH_TO_TERMINAL) { console.log(`Auto-push OFF — cashier pushes manually`); return; }
    if (!amountInRupees || parseFloat(amountInRupees) <= 0) { console.error(`Auto-push: zero amount — skipping`); return; }
    const result = await pine.pushDraftOrderToTerminal({ draftOrderId, draftOrderName, amountInRupees, shopifyLocationId, terminalTag });
    console.log(`Auto-push result for ${draftOrderName}:`, JSON.stringify(result));
  } catch (err) { console.error('Shopify draft webhook error:', err.message); }
});





// ─────────────────────────────────────────
// Pricing Engine — helpers
// ─────────────────────────────────────────

async function removeTagFromDraft(draftOrderId, tagToRemove) {
  try {
    const token = await getShopifyToken();
    const { data: draftData } = await axios.get(
      `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draftOrderId}.json`,
      { headers: { 'X-Shopify-Access-Token': token }, timeout: 10000 }
    );
    const existingTags = draftData.draft_order.tags || '';
    const tagList = existingTags.split(',').map(t => t.trim());
    if (!tagList.some(t => t.toLowerCase() === tagToRemove.toLowerCase())) return;
    const newTags = tagList.filter(t => t && t.toLowerCase() !== tagToRemove.toLowerCase()).join(', ');
    await axios.put(
      `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draftOrderId}.json`,
      { draft_order: { id: draftOrderId, tags: newTags } },
      { headers: { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' }, timeout: 10000 }
    );
    console.log(`✅ Tag "${tagToRemove}" removed from draft ${draftOrderId}`);
  } catch (err) {
    console.error(`❌ removeTagFromDraft failed for draft ${draftOrderId}:`, err.response?.data || err.message);
  }
}

// Order twin of removeTagFromDraft. Same shape deliberately: read, no-op if the tag is already gone
// (so a replayed webhook cannot loop), strip case-insensitively, single PUT.
//
// Exists because refunds can now be recorded on an ORDER as well as a draft, and the trigger tags the
// panel adds have to be consumed on both. Never throws — it hangs off webhook handling.
async function removeTagFromOrder(orderId, tagToRemove) {
  try {
    const token = await getShopifyToken();
    const { data } = await axios.get(
      `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/orders/${orderId}.json?fields=id,tags`,
      { headers: { 'X-Shopify-Access-Token': token }, timeout: 10000 }
    );
    const tagList = (data.order.tags || '').split(',').map(t => t.trim());
    if (!tagList.some(t => t.toLowerCase() === tagToRemove.toLowerCase())) return;
    const newTags = tagList.filter(t => t && t.toLowerCase() !== tagToRemove.toLowerCase()).join(', ');
    await axios.put(
      `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/orders/${orderId}.json`,
      { order: { id: parseInt(orderId), tags: newTags } },
      { headers: { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' }, timeout: 10000 }
    );
    console.log(`✅ Tag "${tagToRemove}" removed from order ${orderId}`);
  } catch (err) {
    console.error(`❌ removeTagFromOrder failed for order ${orderId}:`, err.response?.data || err.message);
  }
}

// Tag format: send-link-AMOUNT  e.g. send-link-5000 or send-link-5000.50
// Phone + name + email come from draft.customer; total from draft.total_price
async function handleSendLinkTag(draft) {
  const tags = (draft.tags || '').split(',').map(t => t.trim());
  const sendLinkTag = tags.find(t => /^send-link-(\d+(?:\.\d+)?)$/i.test(t));
  if (!sendLinkTag) return;

  const amount = parseFloat(sendLinkTag.replace(/^send-link-/i, ''));
  if (!amount || amount <= 0) {
    console.warn(`Draft ${draft.id}: invalid send-link tag "${sendLinkTag}", removing`);
    await removeTagFromDraft(draft.id, sendLinkTag);
    return;
  }

  const customer = draft.customer || {};
  const rawPhone = customer.phone || draft.billing_address?.phone || draft.shipping_address?.phone || '';
  const customerPhone = rawPhone.replace(/\D/g, '').slice(-10);
  if (!customerPhone || customerPhone.length < 10) {
    console.warn(`Draft ${draft.id}: send-link tag but no valid customer phone, removing tag`);
    await removeTagFromDraft(draft.id, sendLinkTag);
    return;
  }

  const customerName  = [customer.first_name, customer.last_name].filter(Boolean).join(' ') || null;
  const customerEmail = customer.email || null;
  const draftOrderName = draft.name || draft.id.toString();
  const totalAmount    = parseFloat(draft.total_price) || null;

  // Label the link by what is already paid across BOTH surfaces (the panel writes the metafield and
  // never touches store_deposits), not by the deposit row's own status. Advisory only — the
  // authoritative stage is re-derived when the payment actually completes.
  const { data: existingDeposit } = await supabase
    .from('store_deposits').select('amount_paid')
    .eq('draft_order_id', draft.id.toString()).maybeSingle();
  const { installmentType } = await reconcileDepositPaid(draft.id.toString(), existingDeposit);

  const { gokwikLinkId, shortUrl, expiresAt } = await createGokwikLink({
    draftOrderId: draft.id, amount, customerPhone, customerName, customerEmail
  });

  await supabase.from('payment_links').insert({
    draft_order_id:   draft.id.toString(),
    draft_order_name: draftOrderName,
    gokwik_link_id:   gokwikLinkId,
    short_url:        shortUrl,
    amount,
    total_amount:     totalAmount,
    installment_type: installmentType,
    status:           'created',
    customer_phone:   customerPhone,
    expires_at:       expiresAt
  });

  const smsMessage = `Your Timanti payment link: ${shortUrl} — Amount: Rs${amount}. Valid 7 days.`;
  await sendSMS(customerPhone, smsMessage);

  if (customerEmail) {
    await sendEmail({
      to:      customerEmail,
      subject: `Timanti Payment Link — Rs${amount}`,
      html:    `<p>Please use the link below to complete your payment of Rs${amount}:</p><p><a href="${shortUrl}">${shortUrl}</a></p><p>This link is valid for 7 days.</p>`
    });
  }

  console.log(`✅ GoKwik link created via tag for draft ${draft.id}: ${gokwikLinkId} (${installmentType})`);
  await removeTagFromDraft(draft.id, sendLinkTag);
}

// Tag format: cash-AMOUNT  e.g. cash-10000 or cash-10000.50
// Cashier adds this tag in Shopify admin. Middleware records deposit, writes back payment tags,
// and strips the cash tag atomically in a single PUT to prevent webhook re-trigger loops.
async function handleCashPaymentTag(draft) {
  const tags = (draft.tags || '').split(',').map(t => t.trim());
  const cashTag = tags.find(t => /^cash-(\d+(?:\.\d+)?)$/i.test(t));
  if (!cashTag) return;

  const amountRupees = parseFloat(cashTag.replace(/^cash-/i, ''));
  if (!amountRupees || amountRupees <= 0) {
    console.warn(`Draft ${draft.id}: invalid cash tag "${cashTag}", removing`);
    await removeTagFromDraft(draft.id, cashTag);
    return;
  }

  const draftOrderId   = draft.id.toString();
  const draftOrderName = draft.name || draftOrderId;
  const customer       = draft.customer || {};
  const customerName   = [customer.first_name, customer.last_name].filter(Boolean).join(' ') || '';

  let totalRupees;
  try {
    const token = await getShopifyToken();
    const { data: draftData } = await axios.get(
      `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draftOrderId}.json`,
      { headers: { 'X-Shopify-Access-Token': token }, timeout: 10000 }
    );
    totalRupees = parseFloat(draftData.draft_order.total_price);
  } catch (fetchErr) {
    console.error(`Cash tag: could not fetch total for draft ${draftOrderId} — ${fetchErr.message}`);
    totalRupees = amountRupees;
  }

  let { data: deposit } = await supabase
    .from('store_deposits').select('*')
    .eq('draft_order_id', draftOrderId).maybeSingle();

  if (!deposit) {
    const { data: newDeposit } = await supabase.from('store_deposits').insert({
      draft_order_id:   draftOrderId,
      draft_order_name: draftOrderName,
      customer_name:    customerName,
      total_amount:     totalRupees,
      amount_paid:      0,
      amount_pending:   totalRupees,
      payment_status:   'unpaid'
    }).select().single();
    deposit = newDeposit;
  }

  if (!deposit) {
    console.error(`Cash tag: could not find or create store_deposits for draft ${draftOrderId}`);
    return;
  }

  // Base this payment on what EITHER surface already recorded — the panel writes the metafield without
  // touching Supabase, so deposit.amount_paid alone would miss a staff-entered advance and clobber it.
  const { basePaid, installmentType, state } = await reconcileDepositPaid(draftOrderId, deposit);
  const newAmountPaid    = basePaid + amountRupees;
  // Reconcile against the net-to-collect (refreshed here so adjustments applied AFTER the deposit
  // row was created still land), never the gross total.
  const collectionBase   = await getCollectionBase(draftOrderId, deposit.total_amount);
  // Money already refunded on this draft still counts against the balance — see the gateway path.
  const alreadyRefunded  = parseFloat(deposit.amount_refunded) || 0;
  const refundState      = paymentState({ amountPaid: newAmountPaid, amountRefunded: alreadyRefunded, collectionBase, epsilon: PAID_EPSILON });
  const newAmountPending = refundState.amountPending;
  const newStatus        = refundState.isFull ? 'paid' : 'partial';

  await supabase.from('store_deposits').update({
    total_amount:   collectionBase,
    amount_paid:    newAmountPaid,
    amount_pending: Math.max(0, newAmountPending),
    payment_status: newStatus,
    updated_at:     new Date().toISOString()
  }).eq('id', deposit.id);

  await supabase.from('store_deposit_payments').insert({
    deposit_id:       deposit.id,
    draft_order_id:   draftOrderId,
    amount:           amountRupees,
    payment_mode:     'cash',
    notes:            `cash tag ${cashTag}`,
    pine_ptrid:       null,
    recorded_by:      'cash',
    installment_type: installmentType,
    utr:              null,
    payment_source:   'cash',
    created_at:       new Date().toISOString()
  });

  // Strip cashTag + old payment tags, write new payment tags — single atomic PUT prevents re-trigger
  const token = await getShopifyToken();
  const cleanedTags = (draft.tags || '').split(',').map(t => t.trim())
    .filter(t => {
      if (!t) return false;
      if (t.toLowerCase() === cashTag.toLowerCase()) return false;
      if (t.startsWith('paid:') || t.startsWith('pending:') || t.startsWith('deposit:')) return false;
      if (installmentType === 'final') return !t.startsWith('pmode-final:');
      return !t.startsWith('pmode-advance:') && !t.startsWith('pmode-final:');
    });

  const paymentTag = newStatus === 'paid'
    ? `deposit:fully-paid, paid:Rs${newAmountPaid.toFixed(0)}`
    : `deposit:partial, paid:Rs${newAmountPaid.toFixed(0)}, pending:Rs${Math.max(0, newAmountPending).toFixed(0)}`;
  const finalTags = [...cleanedTags, paymentTag, `pmode-${installmentType}:cash`].filter(Boolean).join(', ');

  await axios.put(
    `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draftOrderId}.json`,
    { draft_order: { id: parseInt(draftOrderId), tags: finalTags } },
    { headers: { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' }, timeout: 10000 }
  );

  const metafieldUpdate = {
    payment_status:  newStatus === 'paid' ? 'Full' : 'Partial',  // choice-list values: Partial|Full|None
    // Append this payment as its own installment leg — same helper as the gateway path, so the two
    // near-duplicate handlers can no longer drift on the arithmetic that matters.
    ...paymentLegPatch(state, { value: amountRupees, mode: 'cash', date: new Date().toISOString().slice(0, 10) }, newAmountPaid),
    amount_pending:  Math.max(0, newAmountPending).toFixed(2)
  };
  // DUAL-WRITE (remove at rollout step 6): legacy two-slot modes for unmigrated readers.
  if (installmentType === 'advance') metafieldUpdate.payment_mode_advance = 'cash';
  if (installmentType === 'final')   metafieldUpdate.payment_mode_final   = 'cash';
  // Track the balance both ways — is_finalized drives is_fully_paid on the tax invoice.
  metafieldUpdate.is_finalized = newStatus === 'paid' ? 'true' : 'false';
  await updateDraftOrderMetafields(draftOrderId, metafieldUpdate);

  console.log(`✅ Cash Rs${amountRupees} (${installmentType}) recorded for draft ${draftOrderId} — ${newStatus}`);

  if (AUTO_SEND_DEPOSIT_EMAIL) {
    const { data: updatedDeposit } = await supabase.from('store_deposits').select('*').eq('id', deposit.id).single();
    await sendDepositEmail(draftOrderId, draftOrderName, newAmountPaid, Math.max(0, newAmountPending), newStatus, updatedDeposit, getShopifyToken);
  }

  if (newStatus === 'partial' && AUTO_SEND_DRAFT_INVOICE) {
    await sendDraftOrderInvoice(draftOrderId);
  }

  if (newStatus === 'paid') {
    await convertDraftToOrder(draftOrderId, null);
  }
}

// Shared GraphQL helper — replaces all REST draft order line_items PUTs.
// Shopify REST always recreates variant line items and resets price to catalog;
// GraphQL priceOverride (API 2025-01) is the only supported way to set custom prices.
// lineItems: REST-format array { variant_id?, title?, quantity, price, properties, taxable?, requires_shipping? }
// opts: { clearDiscount?: bool, tags?: string, currencyCode?: string }
async function gqlSetDraftLineItems(draftOrderId, lineItems, token, opts = {}) {
  const currency = opts.currencyCode || 'INR';
  const gqlLineItems = lineItems.map(item => {
    const attrs = (item.properties || []).map(p => ({ key: p.name, value: p.value }));
    const priceStr = parseFloat(item.price).toFixed(2);
    if (item.variant_id) {
      return { variantId: `gid://shopify/ProductVariant/${item.variant_id}`, quantity: item.quantity, priceOverride: { amount: priceStr, currencyCode: currency }, customAttributes: attrs };
    }
    return { title: item.title, quantity: item.quantity, originalUnitPriceWithCurrency: { amount: priceStr, currencyCode: currency }, taxable: item.taxable ?? true, requiresShipping: item.requires_shipping ?? false, customAttributes: attrs };
  });
  const input = { lineItems: gqlLineItems };
  if (opts.clearDiscount) input.appliedDiscount = null;
  if (opts.tags !== undefined) input.tags = opts.tags;
  if (opts.noteAttributes) input.customAttributes = opts.noteAttributes.map(a => ({ key: a.name, value: String(a.value) }));
  const mutation = `mutation draftOrderUpdate($id: ID!, $input: DraftOrderInput!) { draftOrderUpdate(id: $id, input: $input) { draftOrder { lineItems(first: 20) { nodes { id originalUnitPrice discountedUnitPrice } } } userErrors { field message } } }`;
  const resp = await axios.post(
    `${process.env.SHOPIFY_STORE_URL}/admin/api/2025-01/graphql.json`,
    { query: mutation, variables: { id: `gid://shopify/DraftOrder/${draftOrderId}`, input } },
    { headers: { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' }, timeout: 15000 }
  );
  const errors = resp.data?.data?.draftOrderUpdate?.userErrors || [];
  if (resp.data?.errors?.length || errors.length) throw new Error(`GraphQL draftOrderUpdate: ${JSON.stringify(resp.data?.errors || errors)}`);
  return resp.data?.data?.draftOrderUpdate?.draftOrder?.lineItems?.nodes || [];
}

// Fetches variant + product metafields for a line item.
async function fetchItemMeta(item, token) {
  const headers = { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' };
  const varMf  = {};
  const prodMf = {};
  if (item.variant_id) {
    const { data: vData } = await axios.get(
      `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/variants/${item.variant_id}/metafields.json`,
      { headers, timeout: 10000 }
    );
    for (const m of (vData.metafields || [])) if (m.namespace === 'custom') varMf[m.key] = m.value;
  }
  if (item.product_id) {
    const { data: pData } = await axios.get(
      `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/products/${item.product_id}/metafields.json`,
      { headers, timeout: 10000 }
    );
    for (const m of (pData.metafields || [])) if (m.namespace === 'custom') prodMf[m.key] = m.value;
  }
  return { varMf, prodMf };
}

// Stamps Gold/Diamond/Making/physical props from variant metafields onto a line item.
// Bootstraps _gold_rate from variant if not already locked. Does NOT change price.
async function hydrateItemFromVariant(item, token) {
  const { varMf, prodMf } = await fetchItemMeta(item, token);
  // Variant weight metafields. GROSS comes from gross_weight_g — that is the only key that means
  // gross. `gross_wt` is a legacy key most variants do not carry, and total_metal_weight_g is
  // frequently set equal to NET, so reading it as gross silently printed the net weight in the
  // gross column (order #1069: gross_weight_g 6.656, total_metal_weight_g 5.45, net 5.45 — the
  // invoice showed 5.45 for both). Prefer the explicit key, keep the others as fallbacks.
  const grossWt    = parseFloat(varMf.gross_weight_g || varMf.gross_wt || varMf.total_metal_weight_g || 0);
  const netWt      = parseFloat(varMf.net_wt   || varMf.net_metal_weight_g   || 0);
  const diaCts     = parseFloat(prodMf.totaldiamondweight || 0);
  const gemCts     = parseFloat(prodMf.gemstone_weight    || 0);
  const goldVal    = parseFloat(varMf.price_breakup_gold    || 0) * item.quantity;
  const diaVal     = parseFloat(varMf.price_breakup_diamond || 0) * item.quantity;
  const makingVal  = parseFloat(varMf.price_breakup_making  || 0) * item.quantity;
  // Coloured stones are a component in their own right. Cataloguing split gemstone VALUE out of
  // price_breakup_diamond into variant custom.gemstone_charges on 2026-08-12 (see the price-update
  // job's config.py); nothing here read it until now, so Gross Value came out short by the whole
  // gemstone value on every gemstone piece. The PRICE charged was still right — this function never
  // touches price — but the printed component sum was not, and every document sums these props.
  const gemVal     = parseFloat(varMf.gemstone_charges || 0) * item.quantity;
  const grossVal   = goldVal + diaVal + makingVal + gemVal;
  // Per-unit RATES are product-level (the design spec); the VALUES they produce are variant-level.
  // Carried onto the line as hidden props purely so a document can print the rate it was quoted at
  // instead of back-deriving one. Nothing prices off them here.
  const makingRate = parseFloat(prodMf.making_charges_rate || 0);
  const gemRate    = parseFloat(prodMf.gemstone_price      || 0);
  const jewel_code = varMf.jewel_code || '';
  const goldRate   = varMf.gold_rate  || '';
  const hydratedProps = { '_jewel_code': jewel_code };
  if (grossWt > 0)    hydratedProps['_gross_wt']      = grossWt.toFixed(3);
  if (netWt > 0)      hydratedProps['_net_wt']        = netWt.toFixed(3);
  if (diaCts > 0)     hydratedProps['_diamond_cts']   = diaCts.toFixed(2);
  if (gemCts > 0)     hydratedProps['_gemstone_cts']  = gemCts.toFixed(2);
  if (makingRate > 0) hydratedProps['_making_rate']   = makingRate.toFixed(2);
  if (gemRate > 0)    hydratedProps['_gemstone_rate'] = gemRate.toFixed(2);
  // Taxable Value is written only by reprice/recalculate — its presence means the item has
  // already been through the pricing engine. Don't overwrite the computed Gold/Making/Gross Value
  // with the stale catalog values from the variant metafield (price_breakup_*).
  const alreadyPriced = (item.properties || []).some(p => p.name === 'Taxable Value');
  if (!alreadyPriced) {
    if (goldVal > 0)   hydratedProps['Gold']         = `Rs${goldVal.toFixed(2)}`;
    if (diaVal > 0)    hydratedProps['Diamond']      = `Rs${diaVal.toFixed(2)}`;
    if (makingVal > 0) hydratedProps['Making']       = `Rs${makingVal.toFixed(2)}`;
    if (gemVal > 0)    hydratedProps['Gemstone']     = `Rs${gemVal.toFixed(2)}`;
    if (grossVal > 0)  hydratedProps['Gross Value']  = `Rs${(grossVal * 1.03).toFixed(2)}`;  // tax-inclusive (components + 3% GST), matches the charged catalog price
  }
  const updatedProps = (item.properties || [])
    .filter(p => !(p.name in hydratedProps))
    .concat(Object.entries(hydratedProps).map(([n, v]) => ({ name: n, value: v })));
  // Bootstrap _gold_rate from variant only if not already locked on the line item
  const hasLockedRate = (item.properties || []).some(p => p.name === '_gold_rate');
  if (!hasLockedRate && goldRate) updatedProps.push({ name: '_gold_rate', value: goldRate });
  return { id: item.id, variant_id: item.variant_id || undefined, quantity: item.quantity, price: item.price, properties: updatedProps, title: item.title, varMf };
}

// Exchange Note line: a negative custom line item applied by /api/exc-redeem. It is a POST-tax
// trade-in adjustment, NOT a discount — it must be excluded from the pricing/GST engine (never
// counted into gross_total, never repriced) and always preserved verbatim on the draft. Identified
// by the title (human-guaranteed by /api/exc-redeem) or the durable _exc_ref machine marker.
function isExcLine(item) {
  return (item.title || '').startsWith('Exchange Note ') ||
         (item.properties || []).some(p => p.name === '_exc_ref');
}

// Hydrates Gold/Diamond/Making/_gold_rate properties from variant metafields on a freshly created draft.
// Fires on draft_orders/create webhook — never changes price, only populates breakdown properties.
async function handleDraftCreated(draft) {
  const draftOrderId = draft.id?.toString();
  if (!draftOrderId) return;
  // A buy-plan draft (including one just restored after a deletion) keeps its locked prices;
  // hydration would reset them to today's variant price.
  if (buyPlanLock.isRateLocked(draft.tags)) return;

  const productItems = (draft.line_items || []).filter(item =>
    item.variant_id && !isExcLine(item) &&
    !((item.title || '').toLowerCase().includes('discount') && parseFloat(item.price) < 0)
  );
  if (productItems.length === 0) return;

  const token = await getShopifyToken();
  // allSettled, not all. hydrateItemFromVariant costs TWO REST reads per line (variant + product
  // metafields) and they all go out at once; Shopify's REST bucket refills at ~2/s, and one staff
  // action fires a burst of draft webhooks. So a 429 or a 10s timeout on ONE line is routine — and
  // under Promise.all it rejected the whole batch, losing hydration for every other line as well.
  //
  // A line that fails to look up is left exactly as it arrived (the `: item` arm below), which is the
  // same state it was already in. It gets another chance on the next webhook, and the draft is not
  // held hostage to it in the meantime.
  const settled  = await Promise.allSettled(productItems.map(item => hydrateItemFromVariant(item, token)));
  const hydrated = settled.filter(r => r.status === 'fulfilled').map(r => r.value);
  const failed   = settled.length - hydrated.length;
  if (failed) console.warn(`Draft ${draftOrderId}: ${failed}/${settled.length} variant lookups failed — those lines left unhydrated`);

  const anyUseful = hydrated.some(h => (h.properties || []).some(p => p.name === 'Gold'));
  if (!anyUseful) return;

  const allUpdatedItems = (draft.line_items || []).map(item => {
    const h = hydrated.find(u => u.id === item.id);
    return h
      ? { variant_id: h.variant_id, quantity: h.quantity, price: h.price, properties: h.properties, title: item.title }
      : { variant_id: item.variant_id || undefined, quantity: item.quantity, price: item.price, properties: item.properties || [], title: item.title };
  });

  await gqlSetDraftLineItems(draftOrderId, allUpdatedItems, token, {});
  console.log(`Draft ${draftOrderId}: created — hydrated ${hydrated.filter(h => (h.properties || []).some(p => p.name === 'Gold')).length}/${productItems.length} items`);
}

// ─────────────────────────────────────────
// Discount economics — the ONE place that resolves a discount to rupees.
// ─────────────────────────────────────────
// Every discount lands on the DIAMOND component only, PRE-tax. The two instruments differ only in
// how their rupee figure is derived — never in where it lands:
//
//   custom (staff-entered % or flat Rs)
//     The figure is already a reduction on the taxable diamond value. Base = PRE-tax diamond total,
//     prorated across lines by diamond value. No 1.03 anywhere.
//
//   code (a real Shopify code, e.g. FNF5)
//     Shopify computes it against TAX-INCLUSIVE prices (our prices are GST-inclusive), order-wide.
//     So: take the figure on the tax-inclusive line totals, prorate by LINE TOTAL (mirroring Shopify's
//     own allocation), then divide by 1.03 to convert each share into pre-tax rupees before it lands
//     on diamond. The 1.03 here is a UNIT CONVERSION at the boundary, not a tax rule.
//
// Resolving from the stored RATE (not a frozen rupee amount) on every reprice is what makes the
// discount independent of weights/carats/products: apply it before or after, the % re-derives against
// whatever the diamond is worth now. `discount_applied` is downstream-authoritative and ALWAYS pre-tax,
// so every reader uses one formula: taxable = gross/1.03 - discount_applied.
//
// lines: [{ diamond, grossIncl }] — diamond = PRE-discount diamond value, grossIncl = PRE-discount
// tax-inclusive line total. Returns { perLine: [preTaxRs], total } capped so no line goes negative.
function resolveDiscount({ kind, mode, rate, lines }) {
  const zero = { perLine: lines.map(() => 0), total: 0 };
  const r = Math.abs(parseFloat(rate) || 0);
  if (!(r > 0) || !lines.length) return zero;

  const diaTotal   = lines.reduce((s, l) => s + (l.diamond   || 0), 0);
  const grossTotal = lines.reduce((s, l) => s + (l.grossIncl || 0), 0);
  if (!(diaTotal > 0)) return zero;   // nothing to discount

  let perLine;
  if (kind === 'code') {
    // Tax-inclusive basis → prorate by line total → convert each share to pre-tax.
    const inclTotal = mode === 'pct' ? (r / 100) * grossTotal : r;
    perLine = lines.map(l => {
      const share = grossTotal > 0 ? inclTotal * ((l.grossIncl || 0) / grossTotal) : 0;
      return share / 1.03;
    });
  } else {
    // Pre-tax diamond basis → prorate by diamond value.
    const preTaxTotal = mode === 'pct' ? (r / 100) * diaTotal : r;
    perLine = lines.map(l => (diaTotal > 0 ? preTaxTotal * ((l.diamond || 0) / diaTotal) : 0));
  }

  // A discount can never exceed the diamond it lands on (per line, so no line can go negative).
  perLine = perLine.map((d, i) => Math.min(Math.max(0, d), lines[i].diamond || 0));
  const total = perLine.reduce((s, d) => s + d, 0);
  return { perLine, total };
}

// ── Stale positional pricing ─────────────────────────────────────────────────────────────────────
// custom.gold_rate, custom.making, the four jewelcode_* weights and custom.line_discounts are all
// indexed by PRODUCT LINE POSITION, never by line id. Remove, add or reorder a line and every one of
// them lands on a different product. The reprice that follows is internally consistent and wrong,
// which is precisely why nobody catches it.
//
// custom.pricing_basis records the line composition those values belong to. The middleware writes it
// AND checks it, on every draft update — nothing else has to participate, no panel has to be opened,
// and staff never see or think about it. First sighting of a draft records the composition; every
// update after that compares against it.
//
// custom.discount_applied is cleared with the rest because readDiscountIntent falls back to it as a
// legacy flat discount whenever discount_rate is unset: clearing the others without it does not
// remove the discount, it re-routes the same one through the legacy path.
//
// Silent no-op when no basis is recorded. Absence is not evidence that anything changed, and every
// draft priced before this shipped has none.
const POSITIONAL_PRICING_KEYS = [
  'gold_rate', 'making',
  'jewelcode_net_weight', 'jewelcode_gross_weight',
  'jewelcode_diamond_carats', 'jewelcode_gemstone_weight',
  'jewelcode_diamond_pieces', 'line_discounts',
  'discount_rate', 'discount_kind', 'discount_mode', 'discount_applied',
];
const PRICING_BASIS_KEY = 'pricing_basis';

// Built from variant id + quantity. Product lines only — a line with no variant is a custom line
// (exchange notes and negative discount lines both), and the positional arrays are indexed within the
// product-line list, exactly as productItems is built below.
function pricingBasisHash(lineItems) {
  const raw = (lineItems || [])
    .filter(li => li.variant_id)
    .map(li => `${li.variant_id}:${li.quantity || 1}`)
    .join('|');
  if (!raw) return '';
  let h = 5381;
  for (let i = 0; i < raw.length; i++) h = ((h << 5) + h + raw.charCodeAt(i)) >>> 0;
  return h.toString(16);
}

async function wipeStalePositionalPricing(draft) {
  const draftOrderId = draft.id;
  if (!draftOrderId) return;
  // A locked buy-plan draft is never priced from these fields, and a piece added to one is never stamped
  // by hydration, so this would run (and queue the auto discount) on every update until Change product is
  // pressed. Change product takes the lock off for one pass, and the clean-up happens then.
  if (buyPlanLock.isRateLocked(draft.tags)) return;
  // In that pass custom.gold_rate has just been written FOR the new line-up (buy-plan/final.js
  // startReprice), possibly the rate locked on day 1: clearing it would price the pieces at today's rate.
  const rateIsNew = buyPlanLock.isChangeReprice(draft.tags);

  const current = pricingBasisHash(draft.line_items);
  if (!current) return;   // no product lines yet — nothing to fingerprint

  const base    = process.env.SHOPIFY_STORE_URL;
  const token   = await getShopifyToken();
  const headers = { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' };

  const { data } = await axios.get(
    `${base}/admin/api/2024-01/draft_orders/${draftOrderId}/metafields.json`,
    { headers, timeout: 10000 }
  );
  const all    = data.metafields || [];
  const stored = (all.find(m => m.namespace === 'custom' && m.key === PRICING_BASIS_KEY)?.value || '').trim();

  // A line added — or dropped and re-added — in Shopify's item table arrives carrying NO properties
  // at all. Hydration stamps _jewel_code on every product line unconditionally, reprice stamps it
  // again, and this guard runs ahead of both. So an unstamped product line means the line-up changed
  // in the edit that produced THIS webhook, and it says so in the payload alone, with nothing
  // remembered from last time.
  //
  // That matters because it is the one signal that works on a draft nobody has ever recorded a basis
  // for — which, the day this shipped, was every draft in the store.
  const lineAdded = (draft.line_items || []).some(li =>
    li.variant_id && !(li.properties || []).some(p => p.name === '_jewel_code'));

  if (!lineAdded && stored === current) return;   // same line-up as last time, nothing added

  // Nothing observably changed and there is nothing recorded yet: note what this draft is made of so
  // a later removal can be spotted, and leave its values alone. A missing basis is not evidence that
  // anything moved.
  if (!lineAdded && !stored) {
    await updateDraftOrderMetafields(draftOrderId, { [PRICING_BASIS_KEY]: current });
    return;
  }

  // The line-up changed: either a line arrived unstamped, or the recorded basis disagrees with what
  // is here now. Everything positional points at a different product.
  const isSet  = v => { const s = String(v ?? '').trim(); return s !== '' && s !== '[]' && s !== '0'; };
  const doomed = all.filter(m =>
    m.namespace === 'custom' && POSITIONAL_PRICING_KEYS.includes(m.key) && isSet(m.value) &&
    !(rateIsNew && m.key === 'gold_rate')
  );

  for (const mf of doomed) {
    try {
      await axios.delete(
        `${base}/admin/api/2024-01/draft_orders/${draftOrderId}/metafields/${mf.id}.json`,
        { headers, timeout: 10000 }
      );
    } catch (err) {
      console.error(`[stale-pricing] #${draft.name}: could not delete custom.${mf.key} — ${err.message}`);
    }
  }

  // Move the basis on to the new composition BEFORE anything else, so a failure below cannot leave
  // this draft re-wiping itself on every subsequent update.
  await updateDraftOrderMetafields(draftOrderId, { [PRICING_BASIS_KEY]: current });

  const cleared = doomed.map(m => m.key);
  const why = lineAdded ? 'a line item was added or re-added' : `basis ${stored} -> ${current}`;
  console.log(`[stale-pricing] #${draft.name}: line composition changed (${why}) — ${cleared.length ? 'cleared ' + cleared.join(', ') : 'no overrides were set'}`);

  const tags = (draft.tags || '').split(',').map(t => t.trim()).filter(Boolean);
  const has  = (name) => tags.some(t => t.toLowerCase() === name);

  // The wipe above just removed custom.line_discounts, so every line (old and newly added) lost its
  // discount. Queue the auto diamond discount again so the next pass re-discounts all lines against the
  // new line-up. Opt out with the `auto-dia-off` tag.
  const reapplyAutoDia = !has('auto-dia-off');
  if (!cleared.length && !reapplyAutoDia) return;

  // Deleting a metafield does NOT fire the draft webhook, so without a tag the draft would keep the
  // prices those cleared overrides produced. The tag fires one more update, and by then the basis
  // already matches, so this guard no-ops on that pass instead of looping.
  const add = [];
  if (cleared.length && !has('reprice')) add.push('reprice');
  if (reapplyAutoDia && !has('apply-auto-dia')) add.push('apply-auto-dia');
  if (!add.length) return;

  const joinedTags = [...new Set([...tags, ...add])].join(', ');
  await axios.put(`${base}/admin/api/2024-01/draft_orders/${draftOrderId}.json`,
    { draft_order: { id: draftOrderId, tags: joinedTags } },
    { headers, timeout: 10000 });
  draft.tags = joinedTags;   // in-memory draft in step, so the auto-dia and reprice steps below run in THIS pass
  if (reapplyAutoDia) console.log(`[stale-pricing] #${draft.name}: auto diamond discount re-queued for the new line-up`);
}

// Per-line, stackable discounts entered per line item. Stored on the draft as custom.line_discounts —
// a JSON array indexed by product-line position; each element is an array of entries. An empty array /
// null for a line means "no per-line discount" so the caller falls back to the order-level discount
// (per-line replaces order-level). Tolerant of bad/empty JSON.
//   entry = { t, m, v, src? }
//     t (target): "dia" (diamond) | "mk" (making) | "total" (whole tax-inclusive product price)
//     m (mode):   "pct" | "flat"
//     v (value):  percent, or rupees (pre-tax for dia/mk which are already pre-tax; the "total" target
//                 is a tax-inclusive figure and is converted to pre-tax by ÷1.03 here)
//     src:        "native" for captured Shopify collection/code discounts (informational; treated same)
function parseLineDiscounts(raw) {
  if (!raw) return [];
  try {
    const arr = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return Array.isArray(arr) ? arr : [];
  } catch { return []; }
}

// Resolve one line's stacked per-line discounts to PRE-TAX rupees, split by target and each capped at the
// base it lands on — dia ≤ diamond, mk ≤ making, total ≤ line taxable — so no component and no line can go
// negative. "total" entries (native collection/order discounts, which are on the tax-inclusive product
// price) are divided by 1.03 to reach pre-tax, matching every downstream reader. Returns null when the
// line carries no entries, signalling the caller to use the order-level discount instead.
//   base: { diamond, making, grossIncl } — PRE-discount component values, and the tax-inclusive line total.
// Returns { total, diaPortion, mkPortion, totalPortion, bySrc, campaigns } in pre-tax Rs. bySrc is the
// same total split by scheme (campaign / manual / loyalty / other) for the staff breakup — see
// src/modules/pricing/discount_breakup.js; campaigns lists the auto entries' campaign labels.
function resolveLineDiscount(entries, { diamond = 0, making = 0, grossIncl = 0 }) {
  if (!Array.isArray(entries) || entries.length === 0) return null;
  const taxable = grossIncl / 1.03;
  let diaCut = 0, mkCut = 0, totCut = 0;
  const raw = { dia: {}, mk: {}, tot: {} };
  const campaigns = [];
  const note = (part, e, rs) => {
    const src = discountBreakup.sourceOf(e);
    raw[part][src] = (raw[part][src] || 0) + rs;
    if (src === 'campaign' && e.camp && !campaigns.includes(e.camp)) campaigns.push(e.camp);
  };
  for (const e of entries) {
    if (!e) continue;
    const v = Math.abs(parseFloat(e.v) || 0);
    if (!(v > 0)) continue;
    const pct    = String(e.m || 'flat').toLowerCase() === 'pct';
    const target = String(e.t || 'dia').toLowerCase();
    if (target === 'mk' || target === 'making') {
      const rs = pct ? (v / 100) * making : v;
      mkCut  += rs; note('mk', e, rs);
    } else if (target === 'total' || target === 'line' || target === 'native') {
      // On the tax-inclusive product price → convert the resulting rupees to pre-tax.
      const rs = (pct ? (v / 100) * grossIncl : v) / 1.03;
      totCut += rs; note('tot', e, rs);
    } else {
      const rs = pct ? (v / 100) * diamond : v;
      diaCut += rs; note('dia', e, rs);
    }
  }
  const diaPortion   = Math.min(diaCut, Math.max(0, diamond));
  const mkPortion    = Math.min(mkCut,  Math.max(0, making));
  const totalPortion = Math.min(totCut, Math.max(0, taxable));
  // Final clamp: component + whole-line discounts together can't exceed the line's taxable value.
  const total = Math.min(diaPortion + mkPortion + totalPortion, Math.max(0, taxable));
  const bySrc = discountBreakup.splitBySource(raw, { dia: diaPortion, mk: mkPortion, tot: totalPortion, total });
  return { total, diaPortion, mkPortion, totalPortion, bySrc, campaigns };
}

// Publish the staff discount breakup (campaign / manual / loyalty) in custom.discount_breakup, from the
// per-line results the reprice just priced with. Written only when it changed; a draft that loses all
// its discounts gets an all-zero record, so the panel stops showing the old one. Never throws.
//   perLine: [{ bySrc, campaigns }] as resolveLineDiscount returns them (order-level code lines: { bySrc: { code } }).
async function publishDiscountBreakup(draftOrderId, mfMap, perLine) {
  try {
    const cfg = await loadLoyaltyConfig();
    const b = discountBreakup.buildBreakup(perLine, { fallbackCampaign: discountBreakup.campaignLabel(cfg.campaign) });
    const prior = mfMap['discount_breakup'] || '';
    const json = b ? discountBreakup.breakupJson(b)
      : (prior ? JSON.stringify({ campaign: { label: '', amount: 0 }, manual: 0, loyalty: 0, other: 0, code: 0, total: 0 }) : '');
    if (json && json !== prior) await updateDraftOrderMetafields(draftOrderId, { discount_breakup: json });
  } catch (e) {
    console.error(`Draft ${draftOrderId}: discount breakup not written — ${e.message}`);
  }
}

// The rupee BREAKUP of a line's discount, split by the component it landed on.
//
// 'Diamond (After Discount)' / 'Making (After Discount)' state the RESULT; these state the CUT. Staff
// at the counter could previously only reach "what did the customer save?" by subtracting two props in
// their head, per component — exactly the arithmetic nobody does reliably in front of a customer. Same
// numbers, stated forward.
//
// 'Discount on Total' covers a whole-line / native cut (a Shopify collection or order discount captured
// as a "total" per-line entry), which by definition lands on neither component. It is written only when
// such a cut exists, so the ordinary case shows exactly the two component props — but where it does
// exist the breakup still adds up and staff are never left holding an unexplained remainder:
//
//   Discount on Diamond + Discount on Making + Discount on Total === Discount Applied
//
// A line with no discount carries none of these props. That is why the NAMES are stripped at every call
// site (DISCOUNT_SPLIT_PROPS) before the values are pushed: remove a discount and the old breakup has to
// go with it, or the line goes on advertising a saving that no longer exists.
// The same rupees are ALSO split by SCHEME (founder, 2026-10-23): which campaign gave the line its cut,
// and how much came from manual entry and from loyalty. Campaign / Manual / Loyalty are written on every
// discounted line, zeros included, so staff always see all three; a Shopify-captured or order-code cut
// only when it exists. Campaign Discount + Manual + Loyalty (+ Shopify + Code) === Discount Applied.
// Not printed for customers: the invoice and the slips read props by name, and the order emails print
// no line props at all (see templates/Strategy/email_order_confirmation.html).
const DISCOUNT_SPLIT_PROPS = new Set([
  'Discount on Diamond', 'Discount on Making', 'Discount on Total',
  'Campaign', 'Campaign Discount', 'Manual Discount', 'Loyalty Discount', 'Referral Discount', 'Shopify Discount', 'Code Discount',
]);

function discountSplitProps({ dia = 0, mk = 0, tot = 0, bySrc = null, campaigns = [] } = {}) {
  const out = [];
  // Half a paisa — below this a "discount" is float dust off the proration, not a saving worth printing.
  if (dia > 0.005) out.push({ name: 'Discount on Diamond', value: `Rs${dia.toFixed(2)}` });
  if (mk  > 0.005) out.push({ name: 'Discount on Making',  value: `Rs${mk.toFixed(2)}` });
  if (tot > 0.005) out.push({ name: 'Discount on Total',   value: `Rs${tot.toFixed(2)}` });
  if (bySrc && dia + mk + tot > 0.005) {
    const rs = (v) => `Rs${(Math.round((Number(v) || 0) * 100) / 100).toFixed(2)}`;
    if ((Number(bySrc.campaign) || 0) > 0.005) {
      out.push({ name: 'Campaign', value: (campaigns || []).join(' + ') || 'Auto diamond discount' });
    }
    out.push({ name: 'Campaign Discount', value: rs(bySrc.campaign) });
    out.push({ name: 'Manual Discount',   value: rs(bySrc.manual) });
    out.push({ name: 'Loyalty Discount',  value: rs(bySrc.loyalty) });
    // The referral reward takes loyalty's place on a bill (src/modules/loyalty/referral.js); only when used.
    if ((Number(bySrc.referral) || 0) > 0.005) out.push({ name: 'Referral Discount', value: rs(bySrc.referral) });
    if ((Number(bySrc.other) || 0) > 0.005) out.push({ name: 'Shopify Discount', value: rs(bySrc.other) });
    if ((Number(bySrc.code)  || 0) > 0.005) out.push({ name: 'Code Discount',    value: rs(bySrc.code) });
  }
  return out;
}

// Read the stored discount intent off the draft's custom metafields. Falls back to the legacy
// frozen-rupee field (discount_applied with no rate) so drafts discounted before the rate migration
// still resolve — treated as a pre-tax flat amount, which is what that field always meant for custom.
function readDiscountIntent(mfMap) {
  const rate = parseFloat(mfMap['discount_rate']);
  if (rate > 0) {
    return {
      kind: (mfMap['discount_kind'] || 'custom').toLowerCase() === 'code' ? 'code' : 'custom',
      mode: (mfMap['discount_mode'] || 'flat').toLowerCase() === 'pct' ? 'pct' : 'flat',
      rate,
    };
  }
  // A draft that has ever carried per-line entries (custom.line_discounts exists, even emptied) is not a
  // legacy draft: its discount_applied is the reprice's own mirror of those entries. Reading it back as
  // an intent kept a removed auto/loyalty/manual discount alive as a "Code Discount".
  if (mfMap['line_discounts'] != null) return null;
  const legacy = Math.abs(parseFloat(mfMap['discount_applied'] || 0)) || 0;
  return legacy > 0 ? { kind: 'custom', mode: 'flat', rate: legacy, legacy: true } : null;
}

// Tags: recalculate-price (threshold — reprice only if delta > 5%) | reprice (blanket — always reprices, or fixes discount/GST if no weights)
// Both modes always write jewel hidden props (_net_wt, _gross_wt, _jewel_data, etc.) to the line item.
// Gold rate override: if custom.gold_rate is set on the draft order metafields, it overrides _gold_rate and bypasses the 5% threshold.
// Tag is removed atomically in the same GraphQL call (loop prevention).
async function handleRecalculatePriceTag(draft, { force = false } = {}) {
  const tagToProcess = force ? 'reprice' : 'recalculate-price';
  console.log(`handleRecalculatePriceTag called — draft=${draft?.id}, force=${force}, tags="${draft?.tags}"`);
  const tags = (draft.tags || '').split(',').map(t => t.trim());
  if (!tags.some(t => t.toLowerCase() === tagToProcess)) {
    console.log(`handleRecalculatePriceTag: no ${tagToProcess} tag, skipping`);
    return;
  }

  const draftOrderId = draft.id;
  const token = await getShopifyToken();
  const headers = { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' };
  // relockAfterReprice: the equal buy plan's final reprice (buy-plan-final) re-locks as it writes.
  const tagsWithoutRecalc = buyPlanLock.relockAfterReprice(tags.filter(t => t && t.toLowerCase() !== tagToProcess)).join(', ');

  // Buy plan: the price was locked when the plan started. Consume the trigger and leave every line
  // exactly as it is — whoever (or whatever) asked for this reprice. See src/modules/payments/buy-plan/lock.js.
  if (buyPlanLock.isRateLocked(tags)) {
    await axios.put(`${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draftOrderId}.json`,
      { draft_order: { id: draftOrderId, tags: tagsWithoutRecalc } }, { headers, timeout: 10000 });
    console.log(`handleRecalculatePriceTag: draft ${draft.name || draftOrderId} is rate-locked (buy plan) — ${tagToProcess} refused, prices untouched`);
    return;
  }

  // Fetch jewel metafields set manually by staff
  const { data: mfData } = await axios.get(
    `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draftOrderId}/metafields.json`,
    { headers: { 'X-Shopify-Access-Token': token }, timeout: 10000 }
  );
  const mfMap = {};
  for (const mf of (mfData.metafields || [])) {
    if (mf.namespace === 'custom') mfMap[mf.key] = mf.value;
  }
  // Loyalty is a diamond % and a making % per eligible line. When it is applied this rewrites the
  // in-memory map (order-level discount keys dropped, loyalty entries added to line_discounts) so the
  // engine below prices it like any per-line discount. No-op otherwise. See src/modules/loyalty/draft.js.
  loyaltyDraft.applyLoyaltyToPricingInputs(mfMap, draft);

  // Draft metafield values can be comma-separated, positional per line item: "5.2, 3.8" → item[0]=5.2, item[1]=3.8
  const csvF = (key) => (mfMap[key] || '').split(',').map(s => { const f = parseFloat(s.trim()); return isNaN(f) ? null : f; });
  const csvI = (key) => (mfMap[key] || '').split(',').map(s => { const i = parseInt(s.trim());  return isNaN(i) ? null : i; });

  // Gold rate override: custom.gold_rate on the draft overrides the locked per-item _gold_rate and
  // bypasses the 5% threshold. It is STRICTLY POSITIONAL per product, comma-separated:
  //   "9713,10200" → item[0]@9713/g, item[1]@10200/g. A single value "9713" is item[0] ONLY (i.e. "9713,")
  //   — it does NOT broadcast to every line; other positions fall back to their locked _gold_rate. This
  //   matches every other positional field (net/gross weight, making): absence of a comma is not "apply to
  //   all", it's "only the first item is set". Enter rates WITHOUT thousands separators (comma = delimiter).
  const goldRateArr = csvF('gold_rate');
  const goldRateForIdx = (idx) => {
    if (!goldRateArr.some(r => r && r > 0)) return null;
    const r = goldRateArr[idx] ?? null;
    return (r && r > 0) ? r : null;
  };

  // Making (labour) override: custom.making sets a FLAT labour amount in Rs, replacing the variant's
  // price_breakup_making. STRICTLY POSITIONAL per product: "1900,2500" → item[0]=Rs1900, item[1]=Rs2500;
  // a single value "1900" is item[0] ONLY (equivalent to "1900,") and does NOT broadcast — other positions
  // fall back to the variant spec. A blank position ("1900,") leaves that item on the variant spec. It is
  // the whole labour for the line (already × qty) — not a per-gram rate — so it is used verbatim. 0 is a
  // legitimate value (labour waived), which is why this returns null-vs-number rather than falsy-checking.
  const makingArr = csvF('making');
  const makingForIdx = (idx) => {
    if (!makingArr.some(v => v !== null && v >= 0)) return null;
    const v = makingArr[idx] ?? null;
    return (v !== null && v >= 0) ? v : null;
  };

  const netWtArr   = csvF('jewelcode_net_weight');
  const grossWtArr = csvF('jewelcode_gross_weight');
  const diaCtsArr  = csvF('jewelcode_diamond_carats');
  const gemWtArr   = csvF('jewelcode_gemstone_weight');

  const hasAnyNetWt = netWtArr.some(v => v !== null && v > 0);

  // EXC lines are excluded here so they never enter gross_total / GST math and are never repriced.
  // The full-set rebuild below re-sends them verbatim (they're never in repricedMap), so the
  // post-tax trade-in deduction simply rides the draft total.
  const productItems = (draft.line_items || []).filter(item =>
    !isExcLine(item) &&
    !((item.title || '').toLowerCase().includes('discount') && parseFloat(item.price) < 0) &&
    ((item.properties || []).some(p => p.name === 'Gold') || !!item.variant_id)
  );

  const writeJewelcodeMetafield = async (jewel_data) => {
    try {
      const existingMf = (mfData.metafields || []).find(m => m.namespace === 'timanti' && m.key === 'jewelcode');
      const mfPayload  = { metafield: { namespace: 'timanti', key: 'jewelcode', value: jewel_data, type: 'json' } };
      if (existingMf) {
        await axios.put(
          `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draftOrderId}/metafields/${existingMf.id}.json`,
          mfPayload, { headers, timeout: 10000 }
        );
      } else {
        await axios.post(
          `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draftOrderId}/metafields.json`,
          mfPayload, { headers, timeout: 10000 }
        );
      }
      console.log(`Draft ${draftOrderId}: timanti.jewelcode metafield written`);
    } catch (mfErr) {
      console.error(`Draft ${draftOrderId}: failed to write timanti.jewelcode — ${mfErr.message}`);
    }
  };

  // Fetch variant/product metafields for each item using the extracted top-level helper
  const fetchItemMetaLocal = (item) => fetchItemMeta(item, token);

  if (!hasAnyNetWt) {
    if (!force) {
      console.warn(`Draft ${draftOrderId}: recalculate-price tag but jewelcode_net_weight missing, skipping`);
      await removeTagFromDraft(draftOrderId, tagToProcess);
      return;
    }
    // reprice tag, no weight data: recalculate gold component per-item from custom.gold_rate (positional), then fix discount/GST math
    const r2 = (v) => Math.round(v * 100) / 100;

    // Hydrate all items first — this bootstraps _gold_rate and Gold from variant metafields
    // for fresh items that have never been repriced (no locked props yet)
    const hydratedBase = await Promise.all(productItems.map(item => hydrateItemFromVariant(item, token)));

    // When a per-item gold rate is set (goldRateForIdx), derive net weight per item using best available source:
    // 1. variant net_wt metafield (most reliable)
    // 2. variant price_breakup_gold / gold_rate (both written together by price-update service)
    // 3. locked item Gold / _gold_rate (written by a previous reprice)
    const itemRecalc = productItems.map((item, idx) => {
          const rateForItem = goldRateForIdx(idx);
          // A making override is a repricing trigger in its own right — staff can set labour on a draft
          // with no weights and no gold-rate change, and the line must still reprice. When only making
          // moved, gold is held at its locked value rather than re-derived.
          const mkOverride  = makingForIdx(idx);
          // NO early return on "neither override was supplied". This used to be the branch selector, and
          // it selected on the wrong question: not "can this line be rebuilt?" but "did staff touch the
          // gold rate or labour in THIS edit?". A discount-only edit supplies neither, so every line fell
          // through to a base derived from its own current price — already discounted — and each reprice
          // cut it again. Rebuild unconditionally; gold holds at its locked value when no rate was given.
          const vMf    = hydratedBase[idx].varMf || {};
          const iProps = {};
          for (const p of (item.properties || [])) iProps[p.name] = p.value;

          const varNetWt   = parseFloat(vMf.net_wt || vMf.net_metal_weight_g || 0);
          const varGoldPbp = parseFloat(vMf.price_breakup_gold || 0) * item.quantity;
          const varRate    = parseFloat(vMf.gold_rate || 0);
          const lockedGold = parseFloat((iProps['Gold'] || '').replace('Rs', '').trim()) || 0;
          const lockedRate = parseFloat((iProps['_gold_rate'] || '').trim()) || 0;
          // Fallback: use the variant-bootstrapped _gold_rate from hydratedBase when item has no locked rate.
          // This restores the pre-7a3556b behaviour where hProps was checked as a fallback.
          const hItemProps = {};
          for (const p of (hydratedBase[idx].properties || [])) hItemProps[p.name] = p.value;
          const bootstrappedRate = parseFloat((hItemProps['_gold_rate'] || '').trim()) || 0;
          const effectiveRate    = lockedRate || bootstrappedRate;

          // Printed _net_wt on the line item wins — it's the staff-confirmed weight. Only when it's
          // absent do we derive from variant net_wt, variant gold/rate, or locked Gold/rate.
          const lockedNetWt = parseFloat((iProps['_net_wt'] || '').trim()) || 0;
          let netWt = 0;
          if (lockedNetWt > 0)                          netWt = lockedNetWt;
          else if (varNetWt > 0)                        netWt = varNetWt * item.quantity;
          else if (varGoldPbp > 0 && varRate > 0)       netWt = varGoldPbp / varRate;
          else if (lockedGold > 0 && effectiveRate > 0) netWt = lockedGold / effectiveRate;

          // A rate we cannot honour — no weight from any of the four sources above — no longer abandons
          // the rebuild. It just means gold holds at its locked value while diamond, making and gemstone
          // still come from the components below.
          const canUseRate = !!rateForItem && netWt > 0;

          const diaVal = parseFloat((iProps['Diamond'] || '').replace('Rs', '').trim()) || parseFloat(vMf.price_breakup_diamond || 0) * item.quantity;
          // custom.making wins; else whatever the line already carries; else the variant spec. Held flat
          // here — this is the NO-WEIGHTS branch (staff changed only the gold rate or labour), so there is
          // no new net weight to scale against. The weights path above is where labour scales per gram.
          const mkgVal = mkOverride != null
            ? mkOverride
            : (parseFloat((iProps['Making'] || iProps['Making Charges'] || '').replace('Rs', '').trim()) || parseFloat(vMf.price_breakup_making || 0) * item.quantity);
          // Coloured stones: held flat like diamond. This branch means staff changed only the gold rate
          // or labour, so there are no new carats to scale against — but the value must still be COUNTED,
          // or a gold-rate change on a gemstone piece would silently drop the gemstone from its price.
          const gemVal = parseFloat((iProps['Gemstone'] || '').replace('Rs', '').trim())
                      || parseFloat(vMf.gemstone_charges || 0) * item.quantity
                      || 0;

          // Gold: recompute only when a rate was given; otherwise hold the locked value.
          const newGold = canUseRate ? r2(netWt * rateForItem) : r2(lockedGold);
          if (!(newGold > 0)) return null;
          // newMaking is carried out so the Making PROP is rewritten to whatever fed the price math
          // (custom.making override, else the held value). Without this the no-weights branch moved
          // Taxable/Gross/price to the new labour but left the stale Making prop behind.
          // makingExplicit distinguishes "labour is genuinely zero, staff said so" from "this line never
          // carried a labour figure". Every line reaches this rebuild now, so without it a piece with no
          // Making prop would be handed one reading Rs0.00 — a new line on the invoice, from a reprice that
          // was only ever asked to apply a discount.
          return { newPreTaxGross: r2(newGold + diaVal + mkgVal + gemVal), newGold, newMaking: mkgVal, newGemstone: gemVal, makingExplicit: mkOverride != null };
        });
    const anyGoldRecalc = itemRecalc.some(r => r !== null);

    // Pre-tax gross per item, and always the PRE-DISCOUNT figure. The rule and the reason it exists are
    // in src/modules/pricing/reprice_base.js: components first, the recorded Gross Value second, and the
    // line's own price only for a line the engine has never touched. Deriving it from the current price
    // is what let a discount be subtracted from a base it had already been subtracted from.
    const preTaxSrc = productItems.map((item, i) => preTaxBase(item, itemRecalc[i]));
    const preTaxArr = preTaxSrc.map(x => x.base);
    preTaxSrc.forEach((x, i) => {
      if (x.source === 'price') console.warn(`Draft ${draftOrderId}: line ${i + 1} has neither components nor a recorded Gross Value — priced off its current price`);
    });
    const preTaxGrossTotal = preTaxArr.reduce((s, v) => s + v, 0);

    // A discount does NOT depend on weights — it must resolve here exactly as it does in the weights
    // path. (This branch previously read draft.applied_discount, which the reprice clears on every run,
    // so it was always 0 and a discount on a weightless draft silently did nothing.) The diamond value
    // is unchanged by this branch, so it comes straight off the line prop / variant breakup.
    const diaArr = productItems.map((item, idx) => {
      const iProps = {};
      for (const p of (item.properties || [])) iProps[p.name] = p.value;
      const vMf = hydratedBase[idx].varMf || {};
      return parseFloat((iProps['Diamond'] || '').replace('Rs', '').trim())
          || parseFloat(vMf.price_breakup_diamond || 0) * (item.quantity || 1)
          || 0;
    });
    const discIntent = readDiscountIntent(mfMap);
    const disc = discIntent
      ? resolveDiscount({
          ...discIntent,
          lines: productItems.map((item, i) => ({ diamond: diaArr[i], grossIncl: r2(preTaxArr[i] * 1.03) })),
        })
      : { perLine: productItems.map(() => 0), total: 0 };
    // Per-line, stackable discounts (dia / making / native-total) — same rule as the weights path: entries
    // REPLACE the order-level share for a line, else it falls back to the diamond-prorated amount above.
    // A per-line making discount needs the line's making value as its base, so resolve it here too.
    const lineDiscArr   = parseLineDiscounts(mfMap['line_discounts']);
    const makingBaseArr = productItems.map((item, idx) => {
      const rc = itemRecalc[idx];
      if (rc) return rc.newMaking || 0;
      const iProps = {};
      for (const p of (item.properties || [])) iProps[p.name] = p.value;
      return parseFloat((iProps['Making'] || iProps['Making Charges'] || '').replace('Rs', '').trim())
          || parseFloat((hydratedBase[idx].varMf || {}).price_breakup_making || 0) * (item.quantity || 1)
          || 0;
    });
    // Loyalty's making cut is capped per TRANSACTION, so it is settled across all lines first.
    // The referral reward stands alone and is capped per bill (engine.capReferral).
    const lineDiscCapped = loyaltyEngine.capReferral(loyaltyEngine.capLoyaltyMaking(lineDiscArr, makingBaseArr), diaArr);
    const discFinalByIdx = productItems.map((item, idx) => {
      const pl = resolveLineDiscount(lineDiscCapped[idx], {
        diamond: diaArr[idx] || 0, making: makingBaseArr[idx] || 0, grossIncl: r2(preTaxArr[idx] * 1.03),
      });
      if (pl) return { total: pl.total, dia: pl.diaPortion, mk: pl.mkPortion, tot: pl.totalPortion, bySrc: pl.bySrc, campaigns: pl.campaigns };
      const ol = disc.perLine[idx] || 0;   // order-level fallback is diamond-only
      return { total: ol, dia: ol, mk: 0, tot: 0, bySrc: { code: ol } };
    });

    const hydratedItems = productItems.map((item, idx) => {
      const h = hydratedBase[idx];
      // Same convention as the weights path: Gross Value is PRE-discount tax-inclusive,
      // Discount Applied is pre-tax rupees, Taxable = Gross/1.03 - Discount.
      const grossValue  = r2(preTaxArr[idx] * 1.03);
      const df          = discFinalByIdx[idx] || { total: 0, dia: 0, mk: 0, tot: 0 };
      const itemDisc    = r2(df.total);
      const itemTaxable = r2(Math.max(0, preTaxArr[idx] - itemDisc));
      const itemGst     = r2(itemTaxable * 0.03);
      const itemFinal   = r2(itemTaxable + itemGst);
      const unitPrice   = r2(itemFinal / (item.quantity || 1));
      // Strip financial fields; also strip Gold for this item when we have new gold data to replace it
      const thisItemRecalc = itemRecalc[idx];
      const FINANCIAL   = new Set(['Taxable Value', 'GST', 'Gross Value', 'Discount Applied', 'Diamond (After Discount)', 'Making (After Discount)', '_gold_rate', ...DISCOUNT_SPLIT_PROPS, ...(thisItemRecalc ? ['Gold', 'Making', 'Gemstone'] : [])]);
      const filteredProps = h.properties.filter(p => !FINANCIAL.has(p.name));
      if (thisItemRecalc) {
        filteredProps.push({ name: 'Gold',   value: `Rs${thisItemRecalc.newGold.toFixed(2)}` });
        // Same rule as Gemstone below: a zero is written only when staff actually set one.
        if (thisItemRecalc.newMaking > 0 || thisItemRecalc.makingExplicit) filteredProps.push({ name: 'Making', value: `Rs${thisItemRecalc.newMaking.toFixed(2)}` });
        if (thisItemRecalc.newGemstone > 0) filteredProps.push({ name: 'Gemstone', value: `Rs${thisItemRecalc.newGemstone.toFixed(2)}` });
      }
      // Post-discount component values (display only); only the target-matched portion reduces each.
      const diaAfterDisc = r2(Math.max(0, (diaArr[idx] || 0) - df.dia));
      const mkAfterDisc  = r2(Math.max(0, (makingBaseArr[idx] || 0) - df.mk));
      filteredProps.push(
        { name: 'Taxable Value',    value: `Rs${itemTaxable.toFixed(2)}` },
        { name: 'GST',             value: `Rs${itemGst.toFixed(2)}` },
        { name: 'Gross Value',      value: `Rs${grossValue.toFixed(2)}` },
        { name: 'Discount Applied', value: `Rs${itemDisc.toFixed(2)}` },
        { name: 'Diamond (After Discount)', value: `Rs${diaAfterDisc.toFixed(2)}` },
        { name: 'Making (After Discount)',  value: `Rs${mkAfterDisc.toFixed(2)}` },
      );
      // The same cut stated forward, so staff read the saving instead of subtracting for it.
      filteredProps.push(...discountSplitProps({ dia: r2(df.dia), mk: r2(df.mk), tot: r2(df.tot), bySrc: df.bySrc, campaigns: df.campaigns }));
      const idxRate = goldRateForIdx(idx);
      const effectiveRate = idxRate ? String(idxRate) : ((item.properties || []).find(p => p.name === '_gold_rate')?.value || h.properties.find(p => p.name === '_gold_rate')?.value || '');
      if (effectiveRate) filteredProps.push({ name: '_gold_rate', value: effectiveRate });
      return { ...h, price: unitPrice.toFixed(2), properties: filteredProps };
    });

    const allUpdatedItems = (draft.line_items || []).map(item => {
      const h = hydratedItems.find(u => u.id === item.id);
      // else-branch re-sends non-product lines verbatim — EXC lines pass through here untouched.
      return h
        ? { variant_id: h.variant_id, quantity: h.quantity, price: h.price, properties: h.properties, title: item.title }
        : { variant_id: item.variant_id || undefined, quantity: item.quantity, price: item.price, properties: item.properties || [], title: item.title };
    });
    const appliedDiscountTotal = discFinalByIdx.reduce((s, d) => s + (d.total || 0), 0);
    await gqlSetDraftLineItems(draftOrderId, allUpdatedItems, token, { tags: tagsWithoutRecalc, clearDiscount: true });
    console.log(`Draft ${draftOrderId}: reprice (no weights${anyGoldRecalc ? ', gold rate recalc' : ''}) — ${hydratedItems.length} items updated${(discIntent || lineDiscArr.length) ? `, discount Rs${appliedDiscountTotal.toFixed(2)}` : ''}`);

    {
      // Also when every discount was removed: the mirror drops to 0 instead of advertising the old total.
      const prior = Math.abs(parseFloat(mfMap['discount_applied'] || 0)) || 0;
      if ((discIntent || lineDiscArr.length || prior > 0) && Math.abs(prior - appliedDiscountTotal) >= 0.01) {
        await updateDraftOrderMetafields(draftOrderId, { discount_applied: appliedDiscountTotal.toFixed(2) });
        console.log(`Draft ${draftOrderId}: discount re-resolved — was Rs${prior.toFixed(2)}, now Rs${appliedDiscountTotal.toFixed(2)}`);
      }
    }
    await publishDiscountBreakup(draftOrderId, mfMap, discFinalByIdx);
    return;
  }

  // Pass 1: compute new gross value per item (gold + diamond + making, no discount yet)
  const itemResults = await Promise.all(productItems.map(async (item, idx) => {
    const newNetWt = netWtArr[idx] ?? null;

    if (!newNetWt || newNetWt <= 0) {
      return { item, idx, hydrate: force, skip: !force };
    }

    const newGrossWt = grossWtArr[idx] ?? 0;
    const props = {};
    for (const p of (item.properties || [])) props[p.name] = p.value;

    const { varMf, prodMf } = await fetchItemMetaLocal(item);

    const mfRateForItem = goldRateForIdx(idx);
    let goldRate = mfRateForItem || parseFloat(props['_gold_rate']);
    let goldRateOverridden = !!(mfRateForItem && mfRateForItem > 0);
    let bootstrapGoldRate = false;
    if (!goldRate && varMf.gold_rate) {
      goldRate = parseFloat(varMf.gold_rate);
      bootstrapGoldRate = true;
      console.log(`Draft ${draftOrderId} item ${item.id}: bootstrapping _gold_rate=${goldRate} from variant`);
    }
    if (goldRateOverridden) console.log(`Draft ${draftOrderId} item ${item.id}: gold rate override from draft metafield: ${goldRate}`);

    const goldPropValue = parseFloat((props['Gold'] || '0').replace('Rs', '').trim());
    const oldGold = goldPropValue || parseFloat(varMf.price_breakup_gold || 0) * (item.quantity || 1);

    if (!goldRate || !oldGold) {
      console.warn(`Draft ${draftOrderId} item ${item.id}: gold rate (${goldRate}) or Gold value (${oldGold}) missing, skipping`);
      return { item, idx, skip: true };
    }

    // Prefer the stored net weight (what the current values were priced at) over back-deriving oldGold/goldRate,
    // which is wrong when the gold rate was changed — keeps the delta threshold and making fallback stable.
    const oldNetWt = parseFloat(props['_net_wt']) || (oldGold / goldRate);
    const delta    = Math.abs(newNetWt - oldNetWt) / oldNetWt;

    // Old stone carats from product metafields (fixed design spec)
    const oldDiaCts = parseFloat(prodMf.totaldiamondweight || 0);
    const oldGemCts = parseFloat(prodMf.gemstone_weight    || 0);

    // New stone carats: draft metafield override → product fallback → 0
    const newDiaCts   = diaCtsArr[idx] ?? oldDiaCts;
    const newGemCts   = gemWtArr[idx]  ?? oldGemCts;

    // Gold: net weight × gold rate — already variant/rate-anchored (never re-derived from the moving Gold prop).
    const newGoldValue = newNetWt * goldRate;

    // Diamond: the per-carat rate ALWAYS comes from the variant design spec (price_breakup_diamond ÷
    // design DIAMOND carats), scaled to the entered diamond carats. It is NEVER re-derived from the
    // moving Diamond prop — doing so compounds the value down (÷ product cts, × entered cts) on every
    // reprice. Falls back to the prop only when the variant carries no diamond breakup.
    //
    // This used to divide by diamond + gemstone carats and re-multiply by the combined new carats,
    // which was correct only while gemstone value sat INSIDE price_breakup_diamond. Cataloguing moved
    // it out to custom.gemstone_charges on 2026-08-12, so that spread a diamond-only value across
    // gemstone carats. A diamond-only piece (no gemstone carats) is unaffected either way — the two
    // forms are identical when oldGemCts and newGemCts are 0.
    const varDiamondValue = parseFloat(varMf.price_breakup_diamond || 0) * (item.quantity || 1);
    const oldDiamondValue = parseFloat((props['Diamond'] || '0').replace('Rs', '').trim());
    const diaBasis        = varDiamondValue || oldDiamondValue;
    const diaPerCtRate    = oldDiaCts > 0 ? diaBasis / oldDiaCts : 0;
    const newDiamondValue = diaPerCtRate > 0 ? diaPerCtRate * (newDiaCts || 0) : diaBasis;

    // Coloured stones: same shape, its own rate. The rate comes from the product design spec
    // (custom.gemstone_price, ₹/ct), falling back to the variant's gemstone VALUE divided by the
    // design carats. Held flat when neither a rate nor design carats exist — better a stale value
    // than one derived from nothing. Never re-derived from the moving Gemstone prop.
    const varGemValue      = parseFloat(varMf.gemstone_charges || 0) * (item.quantity || 1);
    const oldGemValue      = parseFloat((props['Gemstone'] || '0').replace('Rs', '').trim());
    const gemBasis         = varGemValue || oldGemValue || 0;
    const gemRateSpec      = parseFloat(prodMf.gemstone_price || 0);
    const gemRateUsed      = gemRateSpec > 0 ? gemRateSpec : (oldGemCts > 0 ? gemBasis / oldGemCts : 0);
    const newGemstoneValue = gemRateUsed > 0 ? gemRateUsed * (newGemCts || 0) : gemBasis;

    // Making (labour) is PER-GRAM — it scales with net weight, the same way gold does. Labour is quoted
    // per gram of metal, so a heavier piece of the same design costs more to make.
    //
    // The per-gram rate ALWAYS comes from the variant design spec (price_breakup_making ÷ variant net
    // weight), scaled to the entered net weight. Like the stone rate above, it is NEVER re-derived from
    // the moving Making prop — doing so would compound the value on every reprice (÷ catalogue weight,
    // × entered weight, again and again). Both sides of the ratio are put on a line-total basis (× qty)
    // so the arithmetic is dimensionally consistent for multi-quantity lines.
    //
    // Precedence:
    //   1. custom.making  — positional CSV override, per item ("1900,2500"). A FLAT rupee amount for the
    //      line, used verbatim: it is the staff-agreed labour, not a rate, so it never scales.
    //   2. product custom.making_charges_rate — the quoted labour RATE per gram, scaled to net weight.
    //      Authoritative when it exists: it is what the design was quoted at.
    //   3. the variant design spec, scaled per gram (value ÷ catalogue weight)
    //   4. the existing Making prop (a line already priced, e.g. by the manual endpoint) — held flat,
    //      since without a catalogue weight there is no rate to scale by.
    //
    // makingRateUsed is the rate the value actually came from, and is written to the line only when a
    // rate genuinely drove it. A flat override leaves it 0, so a document can tell "₹2,500/g × 4.82g"
    // apart from "₹1,900 agreed" instead of back-deriving a rate that was never quoted.
    const makingOverride  = makingForIdx(idx);
    const qty             = item.quantity || 1;
    const varMakingValue  = parseFloat(varMf.price_breakup_making || 0) * qty;
    const oldMakingValue  = parseFloat((props['Making'] || props['Making Charges'] || '0').replace('Rs', '').trim());
    const makingBasis     = varMakingValue || oldMakingValue || 0;                       // line-total Rs
    const catNetWtLine    = parseFloat(varMf.net_wt || varMf.net_metal_weight_g || 0) * qty; // line-total g
    const makingRateSpec  = parseFloat(prodMf.making_charges_rate || 0);
    let newMakingValue, makingRateUsed = 0;
    if (makingOverride != null) {
      newMakingValue = makingOverride;
    } else if (makingRateSpec > 0) {
      makingRateUsed = makingRateSpec;
      newMakingValue = makingRateSpec * newNetWt;
    } else if (catNetWtLine > 0) {
      makingRateUsed = makingBasis / catNetWtLine;
      newMakingValue = makingRateUsed * newNetWt;
    } else {
      newMakingValue = makingBasis;
    }

    // Gross = components, made GST-inclusive (unified convention: components + 3% GST, same as the
    // catalog price). Gemstone is one of the components — the catalogue prices it, so omitting it here
    // repriced every gemstone piece below its own catalogue price.
    const newGrossValue = (newGoldValue + newDiamondValue + newMakingValue + newGemstoneValue) * 1.03;

    return {
      item, idx, skip: false, hydrate: false,
      newNetWt, newGrossWt, newGoldValue, newDiamondValue, newMakingValue, newGemstoneValue, newGrossValue,
      makingRateUsed, gemRateUsed,
      goldRate, bootstrapGoldRate, goldRateOverridden, oldNetWt, delta,
      newDiaCts: newDiaCts || 0, newGemCts: newGemCts || 0,
      metal: (item.variant_title || '').split(' / ')[0] || '',
      category: item.title || '',
      jewel_code: varMf.jewel_code || '',
      props,
    };
  }));

  // Total gross across all repriced items (reference only).
  const totalNewGross = itemResults.reduce((sum, r) => sum + (r?.newGrossValue || 0), 0);
  // Discount: re-resolved from the stored RATE against the diamond value we just recomputed, so it
  // tracks weight/carat/product changes instead of drifting (see resolveDiscount). Never Shopify's
  // native applied_discount, which is cleared on every reprice.
  const discIntent = readDiscountIntent(mfMap);
  const discLines  = itemResults.map(r => ({
    diamond:   r?.newDiamondValue || 0,
    grossIncl: r?.newGrossValue   || 0,   // PRE-discount tax-inclusive line total
  }));
  const disc = discIntent
    ? resolveDiscount({ ...discIntent, lines: discLines })
    : { perLine: discLines.map(() => 0), total: 0 };
  // Per-line, stackable discounts (dia / making / native-total) REPLACE the order-level share for any line
  // that carries entries; a line with none falls back to the order-level (diamond-prorated) amount above.
  // Portions are kept split so the component props stay honest: only the diamond-targeted cut reduces
  // 'Diamond (After Discount)', only the making-targeted cut reduces 'Making (After Discount)', while a
  // native/whole-line cut reduces the line taxable without being attributed to either component.
  const lineDiscArr = parseLineDiscounts(mfMap['line_discounts']);
  // Loyalty's making cut is capped per TRANSACTION, so it is settled across all lines first.
  const makingByIdx = [];
  for (const r of itemResults) if (r) makingByIdx[r.idx] = r.newMakingValue || 0;
  // The referral reward stands alone and is capped per bill (engine.capReferral).
  const diamondByIdx = [];
  for (const r of itemResults) if (r) diamondByIdx[r.idx] = r.newDiamondValue || 0;
  const lineDiscCapped = loyaltyEngine.capReferral(loyaltyEngine.capLoyaltyMaking(lineDiscArr, makingByIdx), diamondByIdx);
  const discByIdx = new Map(itemResults.map((r, i) => {
    if (!r) return [undefined, { total: 0, dia: 0, mk: 0, tot: 0 }];
    const pl = resolveLineDiscount(lineDiscCapped[r.idx], {
      diamond: r.newDiamondValue || 0, making: r.newMakingValue || 0, grossIncl: r.newGrossValue || 0,
    });
    if (pl) return [r.idx, { total: pl.total, dia: pl.diaPortion, mk: pl.mkPortion, tot: pl.totalPortion, bySrc: pl.bySrc, campaigns: pl.campaigns }];
    const ol = disc.perLine[i] || 0;   // order-level fallback is diamond-only
    return [r.idx, { total: ol, dia: ol, mk: 0, tot: 0, bySrc: { code: ol } }];
  }));

  const allJewelData = [];
  const repricedMap  = new Map();

  await Promise.all(itemResults.map(async (result) => {
    if (!result) return;
    const { item, idx } = result;

    if (result.hydrate) {
      repricedMap.set(item.id, await hydrateItemFromVariant(item, token));
      return;
    }
    if (result.skip) return;

    const {
      newNetWt, newGrossWt, newGoldValue, newDiamondValue, newMakingValue, newGemstoneValue, newGrossValue,
      makingRateUsed, gemRateUsed,
      goldRate, bootstrapGoldRate, goldRateOverridden, delta, newDiaCts, newGemCts,
      metal, category, jewel_code, props,
    } = result;

    // This line's discount, split by target (see discByIdx build). itemDiscount is the pre-tax total that
    // reduces Taxable; the dia/mk portions reduce only the component-level display props below.
    const df = discByIdx.get(idx) || { total: 0, dia: 0, mk: 0, tot: 0 };
    const itemDiscount = df.total;

    const jewelHiddenProps = {
      '_gross_wt':     newGrossWt.toFixed(3),
      '_net_wt':       newNetWt.toFixed(3),
      '_diamond_cts':  newDiaCts.toFixed(2),
      '_gemstone_cts': newGemCts.toFixed(2),
      '_jewel_code':   jewel_code,
    };
    // Only written when a rate genuinely produced the value — see the making precedence note above.
    if (makingRateUsed > 0) jewelHiddenProps['_making_rate']   = makingRateUsed.toFixed(2);
    if (gemRateUsed > 0)    jewelHiddenProps['_gemstone_rate'] = gemRateUsed.toFixed(2);

    if (!force && delta <= 0.05 && !goldRateOverridden) {
      const jewel_data = JSON.stringify({
        jewel_code, gross_wt: newGrossWt, net_wt: newNetWt,
        diamond_cts: newDiaCts, gemstone_cts: newGemCts,
        metal, category, gold_rate_locked: goldRate,
        weight_delta_pct: parseFloat((delta * 100).toFixed(2)), repriced: false,
      });
      const jewelProps   = { ...jewelHiddenProps, '_jewel_data': jewel_data };
      const updatedProps = (item.properties || [])
        .filter(p => !(p.name in jewelProps))
        .concat(Object.entries(jewelProps).map(([name, value]) => ({ name, value })));
      repricedMap.set(item.id, { id: item.id, variant_id: item.variant_id || undefined, quantity: item.quantity, price: item.price, properties: updatedProps });
      allJewelData.push(jewel_data);
      console.log(`Draft ${draftOrderId} item ${item.id}: delta=${(delta*100).toFixed(2)}% ≤ 5% — jewel props written, price unchanged`);
      return;
    }

    // Full reprice: force=true OR delta > 5%.
    // Convention (uniform across every path and reader):
    //   Gross Value      = PRE-discount, tax-inclusive        = (gold + diamond + making) * 1.03
    //   Discount Applied = pre-tax rupees, diamond-only
    //   Taxable Value    = Gross Value / 1.03 - Discount Applied
    //   GST              = Taxable Value * 0.03
    //   line price       = Taxable Value * 1.03
    // Gold/Diamond/Making stay PRE-discount so the components reconcile to Gross Value, and so
    // handleApplyDiscountTag (which reads the Diamond prop as its base) can't compound a second
    // discount onto an already-discounted stone.
    const newTaxableValue = Math.max(0, newGrossValue / 1.03 - itemDiscount);
    const newGst          = newTaxableValue * 0.03;
    const newFinalValue   = newTaxableValue + newGst;

    const jewel_data = JSON.stringify({
      jewel_code, gross_wt: newGrossWt, net_wt: newNetWt,
      diamond_cts: newDiaCts, gemstone_cts: newGemCts,
      gemstone_value: parseFloat(newGemstoneValue.toFixed(2)),
      metal, category, gold_rate_locked: goldRate,
      weight_delta_pct: parseFloat((delta * 100).toFixed(2)), repriced: true,
    });

    // Post-discount component values as display-only props. Only the target-matched portion reduces each
    // ('Diamond'/'Making' themselves stay PRE-discount — the discount engine reads Diamond as its base).
    // A native/whole-line ('total') cut reduces Taxable but is attributed to neither component here.
    const newDiamondAfterDiscount = Math.max(0, newDiamondValue - df.dia);
    const newMakingAfterDiscount  = Math.max(0, newMakingValue  - df.mk);

    const repricedProps = {
      'Gold':                   `Rs${newGoldValue.toFixed(2)}`,
      'Diamond':                `Rs${newDiamondValue.toFixed(2)}`,
      'Diamond (After Discount)': `Rs${newDiamondAfterDiscount.toFixed(2)}`,
      'Making':                 `Rs${newMakingValue.toFixed(2)}`,
      'Making (After Discount)': `Rs${newMakingAfterDiscount.toFixed(2)}`,
      'Gemstone':               `Rs${newGemstoneValue.toFixed(2)}`,
      'Gross Value':            `Rs${newGrossValue.toFixed(2)}`,
      'Taxable Value':          `Rs${newTaxableValue.toFixed(2)}`,
      'GST':                    `Rs${newGst.toFixed(2)}`,
      'Discount Applied':       `Rs${itemDiscount.toFixed(2)}`,
      ...jewelHiddenProps,
      '_jewel_data':            jewel_data,
    };
    if (bootstrapGoldRate || goldRateOverridden) repricedProps['_gold_rate'] = goldRate.toString();

    // The split props are stripped by NAME, not by presence in repricedProps: an undiscounted line
    // writes none of them, so leaving the strip to repricedProps alone would let last run's breakup
    // survive a discount being removed.
    const updatedProperties = (item.properties || [])
      .filter(p => !(p.name in repricedProps) && !DISCOUNT_SPLIT_PROPS.has(p.name));
    for (const [name, value] of Object.entries(repricedProps)) updatedProperties.push({ name, value });
    // The same cut stated forward, so staff read the saving instead of subtracting for it.
    updatedProperties.push(...discountSplitProps({ dia: df.dia, mk: df.mk, tot: df.tot, bySrc: df.bySrc, campaigns: df.campaigns }));

    repricedMap.set(item.id, { id: item.id, variant_id: item.variant_id || undefined, quantity: item.quantity, price: (newFinalValue / (item.quantity || 1)).toFixed(2), properties: updatedProperties });
    allJewelData.push(jewel_data);
    console.log(`Draft ${draftOrderId} item ${item.id}: repriced — delta=${(delta*100).toFixed(2)}%, gold=Rs${newGoldValue.toFixed(2)}, dia=Rs${newDiamondValue.toFixed(2)}, making=Rs${newMakingValue.toFixed(2)}, gross=Rs${newGrossValue.toFixed(2)}`);
  }));

  const allLineItems = (draft.line_items || []).map(item => {
    const r = repricedMap.get(item.id);
    if (r) return { variant_id: r.variant_id, quantity: r.quantity, price: r.price, properties: r.properties, title: r.title };
    // else-branch re-sends non-repriced lines verbatim — EXC lines pass through here untouched.
    return { variant_id: item.variant_id || undefined, quantity: item.quantity, price: item.price, properties: item.properties || [], title: item.title };
  });

  await gqlSetDraftLineItems(draftOrderId, allLineItems, token, { tags: tagsWithoutRecalc, clearDiscount: true });
  console.log(`✅ Draft ${draftOrderId}: reprice done (GraphQL) — ${repricedMap.size} item(s) updated`);

  // Re-publish the ACTUAL applied discount (pre-tax) — the sum of every line's resolved cut, whether it
  // came from the order-level intent or per-line entries — so the invoice/reports read what we priced
  // against, not the value resolved when staff clicked Apply.
  const appliedDiscountTotal = [...discByIdx.values()].reduce((s, d) => s + (d.total || 0), 0);
  {
    // Also when every discount was removed: the mirror drops to 0 instead of advertising the old total.
    const prior = Math.abs(parseFloat(mfMap['discount_applied'] || 0)) || 0;
    if ((discIntent || lineDiscArr.length || prior > 0) && Math.abs(prior - appliedDiscountTotal) >= 0.01) {
      await updateDraftOrderMetafields(draftOrderId, { discount_applied: appliedDiscountTotal.toFixed(2) });
      console.log(`Draft ${draftOrderId}: discount re-resolved — was Rs${prior.toFixed(2)}, now Rs${appliedDiscountTotal.toFixed(2)}`);
    }
  }
  await publishDiscountBreakup(draftOrderId, mfMap, [...discByIdx.values()]);

  if (allJewelData.length > 0) {
    const mfValue = allJewelData.length === 1
      ? allJewelData[0]
      : JSON.stringify(allJewelData.map(d => JSON.parse(d)));
    await writeJewelcodeMetafield(mfValue);
  }
}

// Weighted document reprice for make-memo-custom. Reprices each product line to a
// weighted sum of its components — gold 100% + diamond 50% + making 100% — and overwrites the Gross Value /
// Taxable Value / GST / Discount Applied props and the Shopify line price, so the printed document
// (which sums Gross Value) and the order total both reflect it, with no template math change. Reads the
// existing Gold / Diamond / Making props, falling back to the variant metafields custom.price_breakup_gold
// / _diamond / _making (per-unit × qty). No jewelcode net-weight metafields required. Percentages:
//   make-memo-custom → gold 100%, diamond 50%, making 100% (full metal + labour, half the stone value).
// The Gold / Diamond / Making breakdown props are left intact for reference; only the totals change. The
// trigger tag is stripped in the same GraphQL write (loop prevention); the DC- serial is minted
// separately by handleDocumentSerialTags. Gated on SERIAL_MEMO_TRANSFER so pricing + serial toggle together.
//
// make-transfer and its per-draft custom.transfer_pct_gold / _dia / _making overrides were retired on
// 2026-09-15 along with the b2b series — see handleDocumentSerialTags. The percentages are fixed again,
// so this is a memo-only engine; restoring a variable split means restoring the metafield read below.
// Computes the challan line items for a draft (REST shape) WITHOUT writing anything. Shared by the
// make-memo-custom tag path below and by the Delivery challan admin action (src/modules/challan),
// which also uses it to show staff the new prices before they confirm.
// Returns { allLineItems, preview: [{ title, quantity, current, challan }], totalBasis, repricedCount }.
// opts.gst (B2B sale): same valuation, plus 3% GST, written in the retail convention — Gross Value is
// pre-discount and tax-inclusive, Taxable Value is after discount, and the line price includes the GST.
async function computeChallanReprice(draft, token, { gst = false } = {}) {
  const rs = (v) => parseFloat(String(v || '0').replace('Rs', '').replace(/,/g, '').trim()) || 0;

  // Component weights (fractions): full gold + making, half the stone value.
  const pctGold = 1, pctDia = 0.5, pctMaking = 1;

  // Product lines only — skip EXC trade-in lines and negative discount lines; everything else is
  // re-sent verbatim below.
  const productItems = (draft.line_items || []).filter(item =>
    !isExcLine(item) &&
    !((item.title || '').toLowerCase().includes('discount') && parseFloat(item.price) < 0) &&
    ((item.properties || []).some(p => p.name === 'Gold') || !!item.variant_id)
  );

  // Resolve gold / diamond / making per item: prop → variant metafield (per-unit × qty).
  const resolved = await Promise.all(productItems.map(async (item) => {
    const props = {};
    for (const p of (item.properties || [])) props[p.name] = p.value;
    let gold   = rs(props['Gold']);
    let dia    = rs(props['Diamond']);
    let making = rs(props['Making'] || props['Making Charges']);
    if (!gold || !making || (!dia && pctDia > 0)) {
      const { varMf } = await fetchItemMeta(item, token);
      if (!gold)   gold   = parseFloat(varMf.price_breakup_gold    || 0) * (item.quantity || 1);
      if (!dia)    dia    = parseFloat(varMf.price_breakup_diamond || 0) * (item.quantity || 1);
      if (!making) making = parseFloat(varMf.price_breakup_making  || 0) * (item.quantity || 1);
    }
    // A delivery challan carries NO tax element (founder, 2026-11-11): the value is the taxable
    // value itself, never grossed up by the 3% the tax-inclusive retail prices carry.
    const basis = gold * pctGold + dia * pctDia + making * pctMaking;
    return { item, basis };
  }));

  const totalBasis    = resolved.reduce((sum, r) => sum + r.basis, 0);
  const totalDiscount = parseFloat(draft.applied_discount?.amount || 0);

  const repricedMap = new Map();
  const preview = [];
  for (const { item, basis } of resolved) {
    // Prorate any order-level discount by this item's share of the weighted basis.
    const itemDiscount = totalBasis > 0 ? totalDiscount * (basis / totalBasis) : 0;
    const finalValue   = Math.max(0, basis - itemDiscount);   // = taxable value; no GST on a challan
    const charged      = gst ? +(finalValue * 1.03).toFixed(2) : finalValue;

    // The split props are stripped, never rewritten: this reprice prorates a NATIVE order-level
    // discount across the weighted basis, so its cut is not attributable to diamond or making at all.
    // Carrying the source draft's breakup onto a memo/transfer would state a component saving this
    // document did not give.
    const OVERWRITE = new Set(['Gross Value', 'Taxable Value', 'GST', 'Discount Applied', ...DISCOUNT_SPLIT_PROPS]);
    const updatedProps = (item.properties || []).filter(p => !OVERWRITE.has(p.name));
    updatedProps.push(
      { name: 'Gross Value',      value: `Rs${(gst ? basis * 1.03 : basis).toFixed(2)}` },
      { name: 'Taxable Value',    value: `Rs${finalValue.toFixed(2)}` },
      ...(gst ? [{ name: 'GST', value: `Rs${(charged - finalValue).toFixed(2)}` }] : []),
      { name: 'Discount Applied', value: `Rs${itemDiscount.toFixed(2)}` },
    );
    repricedMap.set(item.id, {
      variant_id: item.variant_id || undefined,
      quantity: item.quantity,
      price: (charged / (item.quantity || 1)).toFixed(2),
      properties: updatedProps,
    });
    preview.push({
      title: item.title, sku: item.sku || '', quantity: item.quantity || 1,
      current: +(parseFloat(item.price || 0) * (item.quantity || 1)).toFixed(2),
      challan: +finalValue.toFixed(2),
      charged: +(+charged).toFixed(2),   // = challan, plus the 3% on a B2B sale
    });
  }

  const allLineItems = (draft.line_items || []).map(item => {
    const r = repricedMap.get(item.id);
    // else-branch re-sends non-product / EXC lines verbatim.
    return r
      ? { variant_id: r.variant_id, quantity: r.quantity, price: r.price, properties: r.properties, title: item.title }
      : { variant_id: item.variant_id || undefined, quantity: item.quantity, price: item.price, properties: item.properties || [], title: item.title };
  });

  return { allLineItems, preview, totalBasis, repricedCount: repricedMap.size };
}

// Writes the challan prices onto the draft in ONE GraphQL write, with the given tag string (the
// caller decides which tags stay). Throws on failure — the admin action has to be able to say so.
async function applyChallanReprice(draft, tagString, token, opts) {
  const t = token || await getShopifyToken();
  const r = await computeChallanReprice(draft, t, opts);
  await gqlSetDraftLineItems(draft.id, r.allLineItems, t, { tags: tagString, clearDiscount: true });
  console.log(`✅ Draft ${draft.id}: ${opts?.gst ? 'B2B sale' : 'challan'} reprice — G100/D50/M100%, ${r.repricedCount} item(s), basis=Rs${r.totalBasis.toFixed(2)}`);
  return r;
}

async function handleWeightedDocReprice(draft) {
  if (!SERIAL_MEMO_TRANSFER) return;
  const tags  = (draft.tags || '').split(',').map(t => t.trim());
  const lower = tags.map(t => t.toLowerCase());
  if (!lower.includes('make-memo-custom')) return;
  // One document per draft: the old challan tag must not touch a draft that carries a B2B sale.
  if (lower.includes('b2b-issued')) { console.warn(`make-memo-custom ignored on draft ${draft.id}: it has a B2B sale`); return; }
  const triggerTag = 'make-memo-custom';

  try {
    // Strip the trigger tag here (loop prevention). handleDocumentSerialTags still mints off the
    // in-memory draft.tags in the same webhook pass, then no-op removes the (already gone) tag.
    const tagsWithout = tags.filter(t => t && t.toLowerCase() !== triggerTag).join(', ');
    await applyChallanReprice(draft, tagsWithout);
  } catch (err) {
    console.error(`weighted reprice (${triggerTag}) failed for draft ${draft.id}:`, err.message);
  }
}

// Reads payment metafields and writes corresponding payment tags.
// Copies all custom metafields from a completed draft order to its resulting order.
async function copyDraftMetafieldsToOrder(draftOrderId, orderId, token) {
  const headers = { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' };

  const { data: mfData } = await axios.get(
    `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draftOrderId}/metafields.json`,
    { headers, timeout: 10000 }
  );
  const draftMfs = (mfData.metafields || []).filter(mf => mf.namespace === 'custom');
  if (!draftMfs.length) return 0;

  const { data: existingMfData } = await axios.get(
    `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/orders/${orderId}/metafields.json`,
    { headers, timeout: 10000 }
  );
  const existingByKey = {};
  for (const mf of (existingMfData.metafields || [])) {
    if (mf.namespace === 'custom') existingByKey[mf.key] = mf.id;
  }

  let copied = 0;
  for (const mf of draftMfs) {
    const body = { metafield: { namespace: 'custom', key: mf.key, value: String(mf.value), type: mf.type } };
    try {
      const existingId = existingByKey[mf.key];
      if (existingId) {
        await axios.put(
          `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/orders/${orderId}/metafields/${existingId}.json`,
          body, { headers, timeout: 10000 }
        );
      } else {
        await axios.post(
          `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/orders/${orderId}/metafields.json`,
          body, { headers, timeout: 10000 }
        );
      }
      copied++;
    } catch (err) {
      console.error(`copyDraftMetafieldsToOrder: failed ${mf.key}:`, err.response?.data || err.message);
    }
  }
  return copied;
}

// Reads custom metafields from an order and writes payment tags to it.
// Tags written: deposit:fully-paid/partial, paid:Rs{n}, pending:Rs{n},
//               total:Rs{n}, pmodes:{m1}/{m2}/... (+ legacy pmode-advance:/pmode-final: while
//               dual-write is on).
//
// paid is the SUM of the installment legs, cad_advance INCLUDED — a design advance is money settled
// against this document. pending is derived against the net, never gross. Everything here is
// arithmetic only.
// Tags this module owns: the panel's sync-payment nudge plus every tag derived from the payment and
// refund metafields. All are rewritten (or, on an unpaid document, removed) on every pass.
function isPaymentDerivedTag(t) {
  return t.toLowerCase() === 'sync-payment' ||
    t.startsWith('deposit:') || t.startsWith('paid:') || t.startsWith('pending:') ||
    t.startsWith('pmode-') || t.startsWith('pmodes:') || /^i(10|[1-9]):/.test(t) || t.startsWith('total:') ||
    t.startsWith('refunded:') || /^r[1-9]:/.test(t);
}

// Order-insensitive, case-insensitive tag-set equality — the change guard for every tag PUT here.
function sameTagSet(a, b) {
  const A = new Set(a.map(t => t.toLowerCase())), B = new Set(b.map(t => t.toLowerCase()));
  return A.size === B.size && [...A].every(t => B.has(t));
}

async function applyPaymentTagsToOrder(orderId, token) {
  const headers = { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' };

  const [{ data: orderData }, { data: mfData }] = await Promise.all([
    axios.get(`${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/orders/${orderId}.json`, { headers, timeout: 10000 }),
    axios.get(`${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/orders/${orderId}/metafields.json`, { headers, timeout: 10000 }),
  ]);

  const order      = orderData.order;
  const totalPrice = Math.round(parseFloat(order.total_price || 0));

  const mf = (key) => {
    const m = (mfData.metafields || []).find(m => m.namespace === 'custom' && m.key === key);
    return m ? m.value : null;
  };

  const paymentStatus = mf('payment_status');
  // REST returns a BOOLEAN metafield as a JSON boolean, not the string "true" — so comparing it
  // to a string was always false. is_finalized could be written true (the values differed) but
  // never written back to false (both read as false), making it a one-way latch: an order that
  // reopened a balance kept printing "fully paid" on its tax invoice, which is what is_finalized
  // drives there. String() normalises both shapes.
  const isFinalized   = String(mf('is_finalized')) === 'true';
  // Installment legs are the source of truth for what was collected. Legacy fallback covers orders
  // predating the migration, which carry only the two-slot pair.
  const mfMap = {};
  for (const m of (mfData.metafields || [])) if (m.namespace === 'custom') mfMap[m.key] = m.value;
  // Fold any pre-installment balance into its own leg before trusting the leg sum — otherwise a
  // document paid the old way has its balance written down by exactly the un-legged amount.
  const legsRaw     = readInstallments(mfMap);
  const legacyFold  = materializeLegacyLeg(mfMap, legsRaw, { tags: order.tags });
  const legs        = legacyFold.rows;
  const legacyPaid  = (parseFloat(mf('amount_paid') || 0) || 0) + (parseFloat(mf('amount_paid_final') || 0) || 0);
  const amountPaid  = legs.length ? sumInstallments(legs) : (legacyFold.cleared ? 0 : legacyPaid);
  const modes       = legs.length ? installmentModes(legs)
                                  : [mf('payment_mode_advance'), mf('payment_mode_final')].filter(Boolean);
  const modeAdvance = mf('payment_mode_advance');
  const modeFinal   = mf('payment_mode_final');

  // Balance reconciles against the NET-to-collect (total − post-tax adjustments), never gross.
  // amount_pending is DERIVED. Fallback to gross when the net field is absent.
  // Order-only rule: see orderCollectionBase for old orders with no net field and for returned pieces.
  // The unrounded total: rounding first turned 96 paise into Rs1, and #1052 into a part-paid order.
  const netBase = orderCollectionBase(mfMap, parseFloat(order.total_price || 0)).base;
  // Refunds carry through from the draft (copyDraftMetafieldsToOrder brings the legs across), so an
  // order converted after a partial refund keeps a correct balance. Same rule as the draft twin:
  // amount_paid stays GROSS and the settled figure is derived. See payments/refunds.
  const refundLegs     = readRefunds(mfMap);
  const amountRefunded = sumRefunds(refundLegs);   // legs only — see the draft twin (#D235)
  // "Fully paid" is ARITHMETIC ONLY — see the draft variant for why payment_status/is_finalized must
  // never feed back in as inputs here (one-way latch), and for what isUnpaid is guarding against.
  const st = paymentState({ amountPaid, amountRefunded, collectionBase: netBase, epsilon: PAID_EPSILON });
  const amountPending = Math.max(0, st.amountPending);
  const isFull    = st.isFull;
  const isPartial = st.isPartial;
  const isUnpaid  = st.isUnpaid && amountPaid > 0;  // fully refunded, as distinct from never paid

  // Persist the derived balance + status on the order so re-downloads/reporting read them.
  // The legs.length arm keeps a document publishable even when nothing sums to a status yet.
  //
  // `settled` gates only the PAYMENT figures. amount_pending is the balance and is always well defined,
  // so it is written outside the gate — see the twin in applyPaymentTagsToDraftOrder for the failure
  // that change fixes. The two functions must stay identical here.
  const settled = isFull || isPartial || isUnpaid || legs.length > 0;
  {
    const patch = Object.assign({}, legacyFold.patch);
    // amount_paid is DERIVED from the legs. The admin panel writes legs but never the total (it is
    // read-only there), and a leg edited by hand changes the sum this figure must follow — so
    // re-summing here is what keeps the figure the invoice prints actually true.
    if (legs.length || legacyFold.cleared) {
      const curPaid = parseFloat(mf('amount_paid'));
      if (!Number.isFinite(curPaid) || Math.abs(curPaid - amountPaid) >= 0.5) patch.amount_paid = amountPaid.toFixed(2);
      // Legacy field pinned to 0 so readers still summing the old pair get total + 0, never double.
      if ((parseFloat(mf('amount_paid_final')) || 0) !== 0) patch.amount_paid_final = '0';
    }
    const curPending = mf('amount_pending');
    if (curPending === null || Math.abs(parseFloat(curPending) - amountPending) >= 0.5) patch.amount_pending = amountPending.toFixed(2);
    if (!settled) {
      if (isFinalized) patch.is_finalized = 'false';
      if (paymentStatus !== null && paymentStatus !== 'None') patch.payment_status = 'None';
      if (Object.keys(patch).length) await updateOrderMetafields(orderId, patch, token);
      // Consume sync-payment and the stale payment tags — see the draft twin (#D231).
      const existing = (order.tags || '').split(',').map(t => t.trim()).filter(Boolean);
      const kept = existing.filter(t => !isPaymentDerivedTag(t));
      if (kept.length !== existing.length) {
        await axios.put(
          `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/orders/${orderId}.json`,
          { order: { id: parseInt(orderId), tags: kept.join(', ') } },
          { headers, timeout: 10000 }
        );
        console.log(`Order ${orderId}: unpaid — cleared ${existing.length - kept.length} payment tag(s)`);
      }
      return false;   // no payment tags on an unpaid document — same as before
    }
    const wantStatus = isUnpaid ? 'None' : (isFull ? 'Full' : 'Partial');  // choice-list: Partial|Full|None
    // is_finalized drives is_fully_paid on the tax invoice, so it must track the balance BOTH ways —
    // a top-up or a refund that reopens a balance has to clear it, or the invoice keeps printing
    // "fully paid".
    if (isFull !== isFinalized) patch.is_finalized = isFull ? 'true' : 'false';
    // Assigned LAST — see the draft twin. payment_status is a choice list, Shopify enforces choices
    // on write, and updateMetafields abandons the rest of the patch on a 422. 'None' is the value a
    // pre-refund definition may not carry, and it is the safest one to lose.
    if (paymentStatus !== wantStatus) patch.payment_status = wantStatus;
    if (Object.keys(patch).length) await updateOrderMetafields(orderId, patch, token);
  }

  const existingTags = (order.tags || '').split(',').map(t => t.trim()).filter(Boolean);
  // sync-payment is the admin panel's nudge; consume it here exactly as the draft twin does.
  const cleanedTags  = existingTags.filter(t => !isPaymentDerivedTag(t));

  const paymentTags = [
    isUnpaid ? 'deposit:refunded' : (isFull ? 'deposit:fully-paid' : 'deposit:partial'),
    `paid:Rs${Math.round(amountPaid)}`,
    ...((isPartial || isUnpaid) && amountPending > 0 ? [`pending:Rs${Math.round(amountPending)}`] : []),
    `total:Rs${totalPrice}`,
    // Money returned. Same tag-fallback reasoning as the installment tags below: Order Printer can
    // hand a template empty order.metafields at print time, so the invoice reads refunds off tags
    // too. One tag per leg — tags cap at 40 chars, so a single packed tag would 422.
    ...(amountRefunded > 0 ? [`refunded:Rs${Math.round(amountRefunded)}`] : []),
    ...refundLegs.map(r => `r${r.slot}:${r.value}@${r.mode || ''}@${r.date || ''}`),
    // One aggregate mode tag covering every leg. Recon reads modes off tags to disambiguate
    // same-amount candidates, so it needs all of them without fetching metafields.
    ...(modes.length ? [`pmodes:${modes.join('/')}`] : []),
    // The whole installment table, encoded in ONE tag: value@mode@date, legs separated by ~.
    // Order Printer can hand a template empty order.metafields at print time — which is why every
    // other payment field here already has a tag fallback (deposit:/paid:/pending:/pmode-*). The
    // installment rows had none, so the payment table silently printed nothing. Well inside the
    // 255-char tag limit at 4 legs.
    ...legs.map(r => `i${r.slot}:${r.value}@${r.mode || ''}@${r.date || ''}${r.type === 'cad_advance' ? '@c' : ''}`),
    // DUAL-WRITE (remove at rollout step 6): the two-slot tags unmigrated readers still parse.
    ...(modeAdvance ? [`pmode-advance:${modeAdvance}`] : []),
    ...(modeFinal   ? [`pmode-final:${modeFinal}`]   : []),
  ];

  // Idempotence guard, mirroring the draft twin. This function now runs from the orders/update
  // webhook, and every tag PUT fires that webhook again — without this it would write, retrigger
  // itself, and loop forever. Skipping the no-op write breaks the cycle on the second pass.
  const proposedTags = [...cleanedTags, ...paymentTags];
  const proposedSet  = new Set(proposedTags.map(t => t.toLowerCase()));
  const existingSet  = new Set(existingTags.map(t => t.toLowerCase()));
  const unchanged = proposedSet.size === existingSet.size && [...proposedSet].every(t => existingSet.has(t));
  if (unchanged) {
    console.log(`Order ${orderId}: payment tags unchanged, skipping PUT`);
    return true;
  }

  await axios.put(
    `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/orders/${orderId}.json`,
    { order: { id: parseInt(orderId), tags: proposedTags.join(', ') } },
    { headers, timeout: 10000 }
  );
  console.log(`Order ${orderId}: tags [${paymentTags.join(', ')}]${legs.length ? ` (${legs.length} installment${legs.length > 1 ? 's' : ''})` : ''}`);
  return true;
}

// Mirrors applyPaymentTagsToOrder exactly but writes to a draft order.
// Same logic: 1-rupee rounding tolerance, both pmode tags for installment-complete, total: tag.
async function applyPaymentTagsToDraftOrder(draftOrderId, token, { netOverride = null } = {}) {
  const headers = { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' };

  const [{ data: draftData }, { data: mfData }] = await Promise.all([
    axios.get(`${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draftOrderId}.json`, { headers, timeout: 10000 }),
    axios.get(`${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draftOrderId}/metafields.json`, { headers, timeout: 10000 }),
  ]);

  const draft      = draftData.draft_order;
  const totalPrice = Math.round(parseFloat(draft.total_price || 0));

  const mf = (key) => {
    const m = (mfData.metafields || []).find(m => m.namespace === 'custom' && m.key === key);
    return m ? m.value : null;
  };

  const paymentStatus = mf('payment_status');
  // REST returns a BOOLEAN metafield as a JSON boolean, not the string "true" — so comparing it
  // to a string was always false. is_finalized could be written true (the values differed) but
  // never written back to false (both read as false), making it a one-way latch: an order that
  // reopened a balance kept printing "fully paid" on its tax invoice, which is what is_finalized
  // drives there. String() normalises both shapes.
  const isFinalized   = String(mf('is_finalized')) === 'true';
  // Payments are recorded as up to MAX_INSTALLMENTS legs, each with its own value + mode + date.
  // What's been paid is their sum, cad_advance legs included — the advance is settlement, and
  // custom.advance only reduces amount_to_be_collected where the CAD line is charging for it.
  // Legacy fallback covers drafts predating the migration, which carry only the two-slot pair.
  const mfMap = {};
  for (const m of (mfData.metafields || [])) if (m.namespace === 'custom') mfMap[m.key] = m.value;
  // Order-confirmation routing tags (ch:/ot:/ship:), re-derived from the metafields on every pass. The
  // admin panel writes them on save; this is the backstop for edits made anywhere else. They must be on
  // the DRAFT, because Shopify emails the confirmation before any metafield reaches the order — see
  // src/core/comms_tags.js. Written on unpaid drafts too: that is when staff set them.
  const commsTags = commsTagsFromMetafields(mfMap);
  // Fold any pre-installment balance into its own leg before trusting the leg sum — otherwise a
  // document paid the old way has its balance written down by exactly the un-legged amount.
  const legsRaw     = readInstallments(mfMap);
  const legacyFold  = materializeLegacyLeg(mfMap, legsRaw, { tags: draft.tags });
  const legs        = legacyFold.rows;
  const legacyPaid  = (parseFloat(mf('amount_paid') || 0) || 0) + (parseFloat(mf('amount_paid_final') || 0) || 0);
  // cleared: every leg was removed from a document that had legs. Nothing is paid — the stale
  // amount_paid must not be read back as a legacy payment.
  const amountPaid  = legs.length ? sumInstallments(legs) : (legacyFold.cleared ? 0 : legacyPaid);
  const modes       = legs.length ? installmentModes(legs)
                                  : [mf('payment_mode_advance'), mf('payment_mode_final')].filter(Boolean);
  const modeAdvance = mf('payment_mode_advance');
  const modeFinal   = mf('payment_mode_final');

  // Balance reconciles against the NET-to-collect (total − post-tax adjustments, frozen by
  // syncAmountToCollect), never the gross total. amount_pending is DERIVED here (staff set what was
  // paid, not what's pending). Fallback to gross when the net field is absent (legacy/online).
  //
  // netOverride is the net syncAmountToCollect has just WRITTEN, handed straight across instead of read
  // back. That read-back is the failure this closes: the balance derives in a pass AFTER the net moves, so
  // a metafield GET answering with the pre-write value derives it against the OLD net — and the >= 0.5
  // change guard below then makes the correction a no-op, so the stale figure looks settled and no later
  // pass heals it. #D218: a 10% diamond discount moved the net to 266,986.29 while amount_pending stayed
  // 274,124.19, exactly the pre-discount net. That field prints as Balance Due on the invoice.
  const netRaw  = Number.isFinite(netOverride) ? netOverride : parseFloat(mf('amount_to_be_collected'));
  const netBase = Number.isFinite(netRaw) && netRaw >= 0 ? netRaw : totalPrice;
  // Refunds are a PARALLEL dimension to the legs, never a negative leg (readInstallments drops
  // values <= 0, and the four slots belong to payments). amount_paid above stays GROSS collected and
  // is never written down; what the customer has actually settled is derived. See payments/refunds.
  // The legs are the only source. amount_refunded is derived from them and is never reset when the
  // last leg is removed, so falling back to it brought a deleted refund back into the balance (#D235).
  const refundLegs     = readRefunds(mfMap);
  const amountRefunded = sumRefunds(refundLegs);
  // "Fully paid" is ARITHMETIC ONLY: what is owed vs what is paid, right now.
  //
  // It previously read `isFinalized || payment_status === 'full' || ...`, which made payment_status
  // both an input and an output of its own derivation (it is written back as `isFull ? 'Full' :
  // 'Partial'` below) — a one-way latch. Any single moment of amountPending < 1 (e.g. amount_paid
  // entered while amount_to_be_collected was still 0 on a half-built draft) pinned the draft to Full
  // forever, and the is_finalized write below then sealed it. amount_pending kept correcting itself
  // while the status could not, which is how #D172 ended up reading Full at 10,000 paid of 47,573.19
  // owed — and why a later payment never re-registered as partial vs final.
  //
  // isUnpaid is the third state refunds introduce. isPartial used to be `amountPaid > 0`; after a
  // full refund the GROSS amountPaid is still 50,000 while nothing is net settled, so that test
  // stayed true forever and the draft went on advertising "deposit:partial, paid:Rs50000" over money
  // that had already gone back to the customer.
  const st = paymentState({ amountPaid, amountRefunded, collectionBase: netBase, epsilon: PAID_EPSILON });
  const amountPending = Math.max(0, st.amountPending);
  const isFull    = st.isFull;
  const isPartial = st.isPartial;
  const isUnpaid  = st.isUnpaid && amountPaid > 0;  // fully refunded, as distinct from never paid

  // Persist the derived balance + status so the invoice/collection surfaces read them (not just tags).
  // Metafield writes don't fire the draft webhook → no loop.
  // The legs.length arm keeps a document publishable even when nothing sums to a status yet.
  //
  // `settled` gates only the figures that describe a PAYMENT — amount_paid, payment_status,
  // is_finalized. amount_pending is NOT one of them: it is the balance, net-to-collect minus what has
  // been settled, and it is well defined on a document nobody has paid a rupee against (it is the whole
  // price). It used to sit inside this gate, and with nothing paid every arm is false — st.isUnpaid is
  // true at netPaid 0, which forces isFull and isPartial false, and `isUnpaid` below is further ANDed
  // with amountPaid > 0. So the reprice moved the price, syncAmountToCollect moved
  // amount_to_be_collected, and amount_pending was simply never recomputed: blank on a draft that had
  // never been paid, and frozen at the old figure on one whose legs were later blanked out to correct a
  // mis-keyed payment. No later webhook healed it, because every later pass failed the same gate. Every
  // invoice and receipt template prints this field as Balance Due, so the stale number was customer-facing.
  const settled = isFull || isPartial || isUnpaid || legs.length > 0;
  {
    const patch = Object.assign({}, legacyFold.patch);
    // amount_paid is DERIVED from the legs. The admin panel writes legs but never the total (it is
    // read-only there), and a leg edited by hand changes the sum this figure must follow — so
    // re-summing here is what keeps the figure the invoice prints actually true.
    if (legs.length || legacyFold.cleared) {
      const curPaid = parseFloat(mf('amount_paid'));
      if (!Number.isFinite(curPaid) || Math.abs(curPaid - amountPaid) >= 0.5) patch.amount_paid = amountPaid.toFixed(2);
      // Legacy field pinned to 0 so readers still summing the old pair get total + 0, never double.
      if ((parseFloat(mf('amount_paid_final')) || 0) !== 0) patch.amount_paid_final = '0';
    }
    const curPending = mf('amount_pending');
    if (curPending === null || Math.abs(parseFloat(curPending) - amountPending) >= 0.5) patch.amount_pending = amountPending.toFixed(2);
    // Nothing is settled on this document. Any payment_status / is_finalized left on it describes money
    // that is no longer recorded here (every leg blanked, say) and has to be cleared with the balance —
    // is_finalized in particular drives "fully paid" on the tax invoice. Nothing is STAMPED on a
    // document that never carried these, hence the change guards rather than a blanket write.
    if (!settled) {
      if (isFinalized) patch.is_finalized = 'false';
      if (paymentStatus !== null && paymentStatus !== 'None') patch.payment_status = 'None';
      if (Object.keys(patch).length) await updateDraftOrderMetafields(draftOrderId, patch);
      // Consume sync-payment and drop the payment/refund tags here too. Returning with them still on
      // was the worst part of this: a leftover sync-payment makes the panel's next tagsAdd a no-op, a
      // no-op fires no webhook, and every later save on the draft silently never recomputed (#D231).
      // Stale deposit:/paid:/iN:/refunded: tags would also keep printing removed money on the invoice.
      const existing = (draft.tags || '').split(',').map(t => t.trim()).filter(Boolean);
      const kept = [...existing.filter(t => !isPaymentDerivedTag(t) && !isCommsTag(t)), ...commsTags];
      if (!sameTagSet(kept, existing)) {
        await axios.put(
          `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draftOrderId}.json`,
          { draft_order: { id: parseInt(draftOrderId), tags: kept.join(', ') } },
          { headers, timeout: 10000 }
        );
        console.log(`Draft ${draftOrderId}: unpaid — payment tags cleared, routing tags [${commsTags.join(', ')}]`);
      }
      return false;   // no payment tags on an unpaid document — same as before
    }
    const wantStatus = isUnpaid ? 'None' : (isFull ? 'Full' : 'Partial');  // choice-list: Partial|Full|None
    // is_finalized drives is_fully_paid on the tax invoice (mto-invoice-template.liquid), so it must
    // track the balance in BOTH directions — otherwise a draft that reopens a balance (top-up, price
    // change, adjustment removed, or a refund) keeps printing "fully paid" on a customer-facing invoice.
    if (isFull !== isFinalized) patch.is_finalized = isFull ? 'true' : 'false';
    // payment_status is assigned LAST on purpose. It is a CHOICE LIST and Shopify enforces choices on
    // write, while updateMetafields loops the patch inside ONE try/catch — so a 422 on any field
    // abandons every field after it, silently. 'None' is the one value here that a definition created
    // before refunds existed may not carry. Losing the status label is survivable; losing
    // is_finalized or amount_pending behind it would leave a customer-facing invoice printing
    // "fully paid" over a document whose money has gone back. Object.entries preserves insertion
    // order, so assigning it here puts it at the end of the write loop.
    if (paymentStatus !== wantStatus) patch.payment_status = wantStatus;
    if (Object.keys(patch).length) await updateDraftOrderMetafields(draftOrderId, patch);
  }

  const existingTags = (draft.tags || '').split(',').map(t => t.trim()).filter(Boolean);
  // Refund tags are rewritten from the metafields on every pass, exactly like the payment ones —
  // a stale refunded:/r1: left behind by an edited leg would print a refund that no longer exists.
  const cleanedTags  = existingTags.filter(t => !isPaymentDerivedTag(t) && !isCommsTag(t));

  const paymentTags = [
    isUnpaid ? 'deposit:refunded' : (isFull ? 'deposit:fully-paid' : 'deposit:partial'),
    `paid:Rs${Math.round(amountPaid)}`,
    ...((isPartial || isUnpaid) && amountPending > 0 ? [`pending:Rs${Math.round(amountPending)}`] : []),
    `total:Rs${totalPrice}`,
    // Money returned. Same tag-fallback reasoning as the payment tags below: Order Printer can hand
    // a template empty order.metafields at print time, so the invoice reads refunds off tags too.
    // One tag per leg — tags cap at 40 chars, so a single packed tag would 422.
    ...(amountRefunded > 0 ? [`refunded:Rs${Math.round(amountRefunded)}`] : []),
    ...refundLegs.map(r => `r${r.slot}:${r.value}@${r.mode || ''}@${r.date || ''}`),
    // Aggregate mode tag — the draft-side sales report and recon both read modes off tags.
    ...(modes.length ? [`pmodes:${modes.join('/')}`] : []),
    // The whole installment table, encoded in ONE tag: value@mode@date, legs separated by ~.
    // Order Printer can hand a template empty order.metafields at print time — which is why every
    // other payment field here already has a tag fallback (deposit:/paid:/pending:/pmode-*). The
    // installment rows had none, so the payment table silently printed nothing. Well inside the
    // 255-char tag limit at 4 legs.
    ...legs.map(r => `i${r.slot}:${r.value}@${r.mode || ''}@${r.date || ''}${r.type === 'cad_advance' ? '@c' : ''}`),
    // DUAL-WRITE (remove at rollout step 6): the two-slot tags unmigrated readers still parse.
    ...(modeAdvance ? [`pmode-advance:${modeAdvance}`] : []),
    ...(modeFinal   ? [`pmode-final:${modeFinal}`]   : []),
  ];

  const proposedTags = [...cleanedTags, ...commsTags, ...paymentTags];
  const proposedSet  = new Set(proposedTags.map(t => t.toLowerCase()));
  const existingSet  = new Set(existingTags.map(t => t.toLowerCase()));
  const unchanged = proposedSet.size === existingSet.size && [...proposedSet].every(t => existingSet.has(t));
  if (unchanged) {
    console.log(`Draft ${draftOrderId}: payment tags unchanged, skipping PUT`);
    return true;
  }

  await axios.put(
    `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draftOrderId}.json`,
    { draft_order: { id: parseInt(draftOrderId), tags: proposedTags.join(', ') } },
    { headers, timeout: 10000 }
  );
  console.log(`Draft ${draftOrderId}: tags [${paymentTags.join(', ')}]`);
  return true;
}

// Runs on every draft_orders/update webhook — always rewrites payment tags from metafields.
async function handlePaymentMetafieldSync(draft) {
  const draftOrderId = draft?.id?.toString();
  if (!draftOrderId) return;
  const token = await getShopifyToken();
  await applyPaymentTagsToDraftOrder(draftOrderId, token);
}

// Universal net-to-collect: custom.amount_to_be_collected = draft total − ALL post-tax adjustments
// (exchange_note_value + voucher_value + old_gold_value + advance). Runs on every draft create/update so the
// field is correct in EVERY scenario (plain sale, discount, voucher, exchange, old-gold), not just
// exchange. Change-guarded so it never loops or writes a no-op. Metafield writes don't fire the
// draft webhook, so there's no recursion.
async function syncAmountToCollect(draft) {
  const draftOrderId = draft?.id?.toString();
  if (!draftOrderId) return;
  const token = await getShopifyToken();
  const { data: mfData } = await axios.get(
    `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draftOrderId}/metafields.json`,
    { headers: { 'X-Shopify-Access-Token': token }, timeout: 10000 }
  );
  const mf  = (key) => { const m = (mfData.metafields || []).find(x => x.namespace === 'custom' && x.key === key); return m ? m.value : null; };
  const adj = (key) => Math.abs(parseFloat(mf(key)) || 0);

  // Re-read the total from Shopify instead of trusting the webhook payload.
  //
  // This runs LAST in the draft-updated chain, after reprice / recalculate-price / weighted-reprice /
  // apply-discount have rewritten the line items. Those write to Shopify; they do not mutate the
  // in-memory `draft`, which was captured from the webhook body before any of them ran. So
  // draft.total_price was the price as it stood BEFORE the change that triggered this pass — while
  // the metafields above were read fresh. Mixing the two computed the net against a stale total.
  //
  // Observed on D182: a discount repriced the line to 62,971.93 but amount_to_be_collected stayed
  // pinned to the pre-discount total, so amount_pending was wrong. It only corrected when an
  // unrelated edit (touching an installment date) fired another webhook whose payload happened to
  // carry the new price — i.e. it self-healed one edit late, which is worse than failing outright
  // because the number looks settled.
  //
  // Falls back to the payload total if the read fails: a stale number beats no number, and this
  // must never throw into the webhook chain.
  let total = parseFloat(draft.total_price || 0);
  try {
    const { data: fresh } = await axios.get(
      `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draftOrderId}.json?fields=id,total_price`,
      { headers: { 'X-Shopify-Access-Token': token }, timeout: 10000 }
    );
    const liveTotal = parseFloat(fresh?.draft_order?.total_price);
    if (Number.isFinite(liveTotal)) {
      if (Math.abs(liveTotal - total) >= 0.005) {
        console.log(`Draft ${draftOrderId}: payload total ${total} is stale — using live ${liveTotal}`);
      }
      total = liveTotal;
    }
  } catch (err) {
    console.warn(`Draft ${draftOrderId}: live total read failed (${err.message}) — using payload total ${total}`);
  }

  const patch = {};
  // Auto-value old gold from weight × buying rate — only when no human value is present (manual always wins).
  const oldGoldRaw = mf('old_gold_value');
  let   oldGoldVal = Math.abs(parseFloat(oldGoldRaw) || 0);
  if (!oldGoldRaw || oldGoldVal === 0) {
    const wt     = parseFloat(mf('old_gold_weight') || 0);
    const purity = parseFloat(mf('old_gold_purity') || 0);
    if (wt > 0 && purity > 0 && purity <= 24) {
      const rate = buyingRateFor(await getBuyingRateTable(), purity);
      if (rate != null) {
        oldGoldVal = +(wt * rate).toFixed(2);
        patch.old_gold_value = oldGoldVal.toFixed(2);
        console.log(`Draft ${draftOrderId}: old_gold_value auto = ${oldGoldVal} (${wt}g × ${rate}/g @ ${purity}kt)`);
      } else {
        console.warn(`Draft ${draftOrderId}: buying table unavailable or purity ${purity} out of range — old_gold_value left blank`);
      }
    }
  }

  // custom.advance is deliberately NOT in this list. A CAD advance is a PAYMENT, not a post-tax
  // adjustment: it is cash the customer has already handed over, so it belongs in amount_paid as an
  // installment leg and nowhere else. The bill is whatever was actually sold.
  //
  //   advance-only draft    → 5,000 billed (the CAD line), 5,000 leg, nothing pending.
  //   Path A (ring added)   → the CAD line is REMOVED (handleAdvanceLineRemoval), so the bill is the
  //                           ring at 50,000; the 5,000 leg stands, 45,000 pending.
  //   Path B (ring, no CAD) → 50,000 billed, 5,000 absorbed leg, 45,000 pending.
  //
  // A ring is never billed at 55,000. Deducting the advance here as well would take the same rupees
  // off twice. See CAD_ADVANCE_TRACKING_SPEC §1.
  const net = Math.max(0, total - adj('exchange_note_value') - adj('voucher_value') - oldGoldVal);
  const current = mf('amount_to_be_collected');
  if (current === null || Math.abs(parseFloat(current) - net) >= 0.005) patch.amount_to_be_collected = net.toFixed(2);
  if (Object.keys(patch).length === 0) return; // nothing changed → skip (no-op guard)
  await updateDraftOrderMetafields(draftOrderId, patch);
  console.log(`Draft ${draftOrderId}: amount_to_be_collected = ${net.toFixed(2)} (total ${total} − adjustments)`);

  // The balance moves WITH the net, in the same pass.
  //
  // amount_pending used to be left entirely to the `payment-sync` step that runs after this one in the
  // draft-updated chain (and to /api/reprice, which calls the two in order). That step is unconditional,
  // but it is a SEPARATE pass: it re-reads amount_to_be_collected, so it is exposed to the read-after-write
  // described in applyPaymentTagsToDraftOrder, and anything throwing inside it is swallowed by the chain's
  // per-step try/catch. Either way the net moved and the balance did not — and that is a customer-facing
  // number, left stating the pre-adjustment figure.
  //
  // Deriving it here, off the number just computed, removes the read entirely and leaves the later step as
  // a second, independent chance rather than the only one. Both are change-guarded, so the step running
  // again a moment later writes nothing.
  //
  // Guarded on the net having actually CHANGED: an edit that only auto-filled old_gold_value must not drag
  // a balance recompute behind it. Never throws into the webhook chain — a failed balance write must not
  // cost the net write that already succeeded.
  if (patch.amount_to_be_collected !== undefined) {
    try {
      await applyPaymentTagsToDraftOrder(draftOrderId, token, { netOverride: net });
    } catch (err) {
      console.error(`Draft ${draftOrderId}: balance recompute after net change failed: ${err.message}`);
    }
  }
}

// ── The one way to move all three collection figures ─────────────────────────────────────────────
//
// amount_to_be_collected, amount_pending and payment_status / is_finalized are what staff read to
// answer "has this been paid?", and they are only ever correct TOGETHER. Any route that moves the
// draft total or a post-tax adjustment has to move all three.
//
// Several routes used to do neither, or half of it:
//   - /api/set-line-prices, /api/form-reprice and procurement's reprice-from-sheet rewrote the line
//     items and returned, leaving all three to the draft webhook.
//   - /api/voucher-redeem, /api/exc-redeem and the two void routes wrote amount_to_be_collected
//     INLINE but never the balance or the status. That is worse than doing nothing, because the
//     collect figure visibly corrects itself and the document still reads "fully paid" behind it —
//     which is exactly how a 506,000 draft went on claiming to be settled at 478,000 paid.
//
// Leaving it to the webhook is not enough on its own for two reasons: delivery is asynchronous, so a
// caller that reads the metafields straight back sees the old numbers; and a webhook is a single
// point of failure that a caller cannot observe. Calling this inline makes the route's own response
// the guarantee, and leaves the webhook as a second, independent chance rather than the only one.
//
// Both passes are change-guarded, so the webhook re-running this a moment later writes nothing.
// Never throws: a failed recompute must not fail the redeem/reprice that already succeeded — the
// caller's work is done and the webhook still gets its turn.
async function recomputeCollection(draftOrderId, { total_price } = {}) {
  const id = String(draftOrderId || '');
  if (!id) return;
  try {
    // syncAmountToCollect re-reads the live total itself; total_price is only a fallback for the
    // read failing, so a caller that already has the fresh total may pass it and one that does not
    // may leave it out.
    await syncAmountToCollect({ id, total_price });
    await handlePaymentMetafieldSync({ id });
  } catch (err) {
    console.error(`Draft ${id}: recomputeCollection failed: ${err.message}`);
  }
}

// CAD advance line-item predicates + constants live in the shared module: the serial minter and the
// sweeps need exactly the same answers as this file, and must never drift from it.

// The four CAD advance handlers live in src/modules/adjustments/cad_advance_handlers.js, next to the
// predicates and sweeps they share a model with. gqlSetDraftLineItems is injected because Shopify
// REST resets line-item prices to catalog — the GraphQL writer above is the only safe way to rewrite
// a draft, and Path A has to remove the CAD Advance line.
const {
  handleAdvanceCapture, handleAdvanceLineRemoval, handleAdvanceRedeem, handleAdvanceConversion,
  handleAdvanceDraftDeleted, handleAdvanceRefund, handleOrderAdvanceRefund,
} = require('./src/modules/adjustments/cad_advance_handlers').createCadAdvanceHandlers({
  axios, storeUrl: process.env.SHOPIFY_STORE_URL, supabase, getShopifyToken,
  updateDraftOrderMetafields, updateOrderMetafields, gqlSetDraftLineItems,
});

// Draft refunds — recording money OUT. Record-only: nothing here calls a gateway refund API, the
// bank transfer is still made by hand. Recording and notifying are separate handlers on purpose, so
// a refund raised because the order value contracted does not email the customer about it.
const {
  handleRefundSync, handleRefundEmailTag, handleRefundConversion, handleDraftDeletedRefunds,
} = createRefundHandlers({
  axios, storeUrl: process.env.SHOPIFY_STORE_URL, supabase, getShopifyToken,
  updateDraftOrderMetafields, updateOrderMetafields,
  removeTagFromDraft, removeTagFromOrder,
  sendEmail, withStoreCc,
  buildDraftRefundHtml: require('./src/integrations/email/templates').buildDraftRefundHtml,
  getCollectionBase, paidEpsilon: PAID_EPSILON,
});

// Dependency bundle for the CAD advance sweeps.
//
// completeDraftOrder calls completeShopifyOrder DIRECTLY rather than convertDraftToOrder, on purpose:
// AUTO_CONVERT_DRAFT_TO_ORDER is off in production and convertDraftToOrder early-returns when it is,
// which would leave the stale-draft sweep quietly doing nothing forever with nothing in the logs to
// say so. That flag governs automatic conversion the moment a draft is paid off — a different
// question from converting a 30-day-old advance receipt, which is a deliberate act, exactly like
// /api/convert-to-order. The flag stays off; this is the only place that steps around it.
const CAD_SWEEP_DEPS = () => ({
  supabase, axios,
  storeUrl: process.env.SHOPIFY_STORE_URL,
  getShopifyToken, updateOrderMetafields,
  completeDraftOrder: (draftId) => completeShopifyOrder(draftId, null),
  sendEmail, withStoreCc,
  buildCadAdvanceDigestHtml: require('./src/integrations/email/templates').buildCadAdvanceDigestHtml,
  buildCadAdvanceExpiryHtml: require('./src/integrations/email/templates').buildCadAdvanceExpiryHtml,
  accountsEmail: config.email.accounts,
});

// GET/POST /api/cad-advance/sweep — run the advance sweeps on demand instead of waiting for the
// daily loop. Exposed on GET as well because it is operated by a human pasting a URL, like the
// serial recovery routes.
//   ?dryRun=true   report what would happen, change nothing (safe to run any time)
//   ?force=true    re-send the monthly digest even though the marker says it already went out
const runCadSweepRoute = async (req, res) => {
  const p = { ...(req.query || {}), ...(req.body || {}) };
  const dryRun = String(p.dryRun) === 'true';
  const force  = String(p.force)  === 'true';
  try {
    const result = await runCadAdvanceSweep(CAD_SWEEP_DEPS(), { dryRun, force });
    return res.json({ success: true, dryRun, force, ...result });
  } catch (err) {
    console.error('[cad-sweep] on-demand run failed:', err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
};
app.get('/api/cad-advance/sweep', runCadSweepRoute);
app.post('/api/cad-advance/sweep', runCadSweepRoute);

// Strip a voucher / exchange-note adjustment off a draft — delete its value metafield, remove its tags,
// and recompute net-to-collect — WITHOUT touching the ledger. Used by the apply handlers for "latest-one-
// wins": an instrument re-applied to a new draft is removed from the one it was on. Never touches a
// converted order. Best-effort; callers wrap in try/catch.
async function stripInstrumentFromDraft(draftId, type, token) {
  const base = process.env.SHOPIFY_STORE_URL;
  const headers = { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' };
  const valueKey   = type === 'voucher' ? 'voucher_value' : 'exchange_note_value';
  const codeKey    = type === 'voucher' ? 'voucher_code'  : 'exchange_note_code';
  const appliedTag = type === 'voucher' ? 'vch-applied'   : 'exc-applied';
  const numPrefix  = type === 'voucher' ? 'vch-num:'      : 'exc-num:';
  const [{ data }, { data: mfData }] = await Promise.all([
    axios.get(`${base}/admin/api/2024-01/draft_orders/${draftId}.json`, { headers, timeout: 10000 }),
    axios.get(`${base}/admin/api/2024-01/draft_orders/${draftId}/metafields.json`, { headers, timeout: 10000 }),
  ]);
  const draft = data.draft_order;
  if (!draft || draft.status === 'completed' || draft.order_id) return; // never touch a converted order
  const mfs = mfData.metafields || [];
  // Clear the code alongside the value — leaving a stale code behind would make the code-aware
  // apply guard reject the next instrument for a voucher/note the draft no longer holds.
  for (const k of [valueKey, codeKey]) {
    const m = mfs.find(x => x.namespace === 'custom' && x.key === k);
    if (m) await axios.delete(`${base}/admin/api/2024-01/metafields/${m.id}.json`, { headers, timeout: 10000 });
  }
  const adj = (key) => { const m = mfs.find(x => x.namespace === 'custom' && x.key === key); return m ? Math.abs(parseFloat(m.value) || 0) : 0; };
  // 'advance' is deliberately NOT in this list. A CAD advance is a payment, not a post-tax
  // adjustment — syncAmountToCollect stopped deducting it, and this recompute has to agree or
  // stripping a voucher would silently knock the advance off the bill as well.
  const remaining = ['exchange_note_value', 'voucher_value', 'old_gold_value']
    .filter(k => k !== valueKey).reduce((s, k) => s + adj(k), 0);
  const net = Math.max(0, parseFloat(draft.total_price || 0) - remaining).toFixed(2);
  await updateDraftOrderMetafields(draftId, { amount_to_be_collected: net });
  const tags = (draft.tags || '').split(',').map(t => t.trim())
    // vch-original: rides with the voucher (its source order), so it goes when the voucher goes.
    .filter(t => t && t !== appliedTag && !t.startsWith(numPrefix) && !(type === 'voucher' && t.startsWith('vch-original:'))).join(', ');
  await axios.put(`${base}/admin/api/2024-01/draft_orders/${draftId}.json`,
    { draft_order: { id: Number(draftId), tags } }, { headers, timeout: 10000 });
  // This draft just lost a credit it was counting on, so it owes MORE than it did a moment ago. The net
  // above is only one of the three figures staff read; leave the balance and the status behind and the
  // displaced draft goes on advertising itself as settled. It is also nobody's foreground task — the
  // owner of this request is a DIFFERENT draft — so it gets no second look unless it happens here.
  await recomputeCollection(draftId);
  console.log(`[${type}] latest-one-wins: stripped off prior draft ${draftId}`);
}

// Apply a voucher from the metafield-manager admin action. Staff add an `apply-voucher:<code>` tag;
// this looks the voucher up in the ledger (value + validity — staff never type the amount), applies it
// POST-tax on the draft (voucher_value + net), records the redemption, deletes the online price rule,
// and removes the trigger tag. On failure it leaves a `voucher-invalid:<reason>` tag for the staff.
// Never throws into the webhook chain; stripping the trigger tag re-fires the webhook harmlessly.
async function handleApplyVoucherTag(draft) {
  try {
    const draftOrderId = draft.id.toString();
    const tags = (draft.tags || '').split(',').map(t => t.trim());
    const trigger = tags.find(t => /^apply-voucher:/i.test(t));
    if (!trigger) return;
    const vchNumber = trigger.slice(trigger.indexOf(':') + 1).trim();
    const base = process.env.SHOPIFY_STORE_URL;
    const token = await getShopifyToken();
    const headers = { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' };

    // Strip the trigger (+ any stale invalid note); optionally add fresh linkage/invalid tags. One PUT.
    const finishTags = async (extra = []) => {
      const kept = tags.filter(t => t && !/^apply-voucher:/i.test(t) && !/^voucher-invalid:/i.test(t)).concat(extra);
      await axios.put(`${base}/admin/api/2024-01/draft_orders/${draftOrderId}.json`,
        { draft_order: { id: draftOrderId, tags: [...new Set(kept)].join(', ') } }, { headers, timeout: 10000 });
    };
    if (!vchNumber) { await finishTags(); return; }

    const inst = await creditInstruments.getBySerial(supabase, { instrumentType: 'voucher', serialCode: vchNumber });
    if (!inst)                    { await finishTags([`voucher-invalid: ${vchNumber} not found`]); return; }
    let value = parseFloat(inst.value);
    if (!(value > 0))             { await finishTags([`voucher-invalid: ${vchNumber} no value`]); return; }
    const expired = inst.expires_at && new Date(inst.expires_at).getTime() < Date.now();
    if (inst.status === 'voided') { await finishTags([`voucher-invalid: ${vchNumber} voided`]); return; }
    if (inst.status === 'expired' || (inst.status === 'open' && expired)) { await finishTags([`voucher-invalid: ${vchNumber} expired`]); return; }
    // Lock-on-conversion: a voucher is only unusable once REDEEMED against a real (converted) order.
    // Until then it can move between drafts freely — the single-use lock happens at conversion.
    if (inst.status === 'redeemed') {
      await finishTags([`voucher-invalid: ${vchNumber} already redeemed on ${inst.target_order_name || inst.target_order_id || 'an order'}`]); return;
    }
    // Latest-one-wins: hold on ONE draft at a time. If it's currently applied to a DIFFERENT draft, strip
    // it off that draft first (tags + metafield + net recompute) so it can never be live on two drafts —
    // no double-spend. The apply() below re-points the ledger to this draft.
    if (inst.status === 'applied' && inst.target_draft_id && String(inst.target_draft_id) !== String(draftOrderId)) {
      try { await stripInstrumentFromDraft(inst.target_draft_id, 'voucher', token); }
      catch (e) { console.error(`[apply-voucher] strip prior draft ${inst.target_draft_id}:`, e.message); }
    }

    const { data: mfData } = await axios.get(`${base}/admin/api/2024-01/draft_orders/${draftOrderId}/metafields.json`, { headers, timeout: 10000 });
    const mfVal = (key) => { const m = (mfData.metafields || []).find(x => x.namespace === 'custom' && x.key === key); return m ? Math.abs(parseFloat(m.value) || 0) : 0; };
    // Already-applied guard, code-AWARE. The old test was `voucher_value > 0` alone, which is blind
    // to WHICH voucher is on the draft: applying VCH-B to a draft already holding VCH-A returned
    // success and re-tagged vch-num:VCH-B while the metafield still held A's value — the draft then
    // claimed a voucher it had not deducted, and B stayed 'open' in the ledger. One voucher per
    // draft is the rule (voucher_value is a single scalar), so a different code must be refused.
    // Read the code from the METAFIELD, not the tag: tags can be stripped by staff in the admin UI
    // (which would blind this guard again) and don't survive draft→order conversion. Fall back to
    // the tag for drafts written before voucher_code existed.
    const mfStr = (key) => { const m = (mfData.metafields || []).find(x => x.namespace === 'custom' && x.key === key); return m ? String(m.value || '').trim() : ''; };
    const appliedCode = mfStr('voucher_code') ||
      tags.map(t => /^vch-num:/i.test(t) ? t.slice(t.indexOf(':') + 1).trim() : null).find(Boolean);
    if (mfVal('voucher_value') > 0) {
      if (!appliedCode || appliedCode.toUpperCase() === vchNumber.toUpperCase()) {
        await finishTags(['vch-applied', `vch-num:${vchNumber}`]); return;   // same voucher re-applied: no-op
      }
      // Latest-one-wins WITHIN a draft, mirroring the existing across-drafts rule: applying B to a
      // draft holding A strips A and frees it back to 'open' rather than refusing. A is only
      // untouchable once redeemed — and a redeemed A can't be sitting on an open draft, because
      // redemption happens at conversion and a converted draft is never modified here.
      try {
        await stripInstrumentFromDraft(draftOrderId, 'voucher', token);
        await creditInstruments.reopen(supabase, { instrumentType: 'voucher', serialCode: appliedCode });
        console.log(`[apply-voucher] swapped ${appliedCode} → ${vchNumber} on draft ${draftOrderId}; ${appliedCode} reopened`);
      } catch (e) {
        console.error(`[apply-voucher] swap-out ${appliedCode}:`, e.message);
        await finishTags([`voucher-invalid: could not release ${appliedCode} — ${vchNumber} not applied`]);
        return;
      }
    }
    // A Savings Scheme Voucher may be used in part (savings-plan/redeem.js): apply only what this bill
    // needs after the other credits; the rest stays on the voucher when this draft converts.
    const ssvTags = [];
    let ssvMeta = {};
    if (savingsRedeem.isSavingsCode(vchNumber)) {
      const otherCredits = mfVal('exchange_note_value') + mfVal('old_gold_value') + mfVal('advance');
      // Studded jewellery only (founder, 23 Nov 2026): the voucher covers at most the bill's studded pieces.
      let studded;
      try { studded = await savingsRedeem.studdedBillOnDraft(draft); }
      catch (e) { console.error(`[apply-voucher] ${vchNumber} diamond values:`, e.message); await finishTags(['voucher-invalid: pieces not read. Retry']); return; }
      if (!(studded > 0)) { await finishTags(['voucher-invalid: studded pieces only']); return; }
      // The 90-day bonus window (founder, 28 Nov 2026): from day 91 the balance is the principal left
      // and it is single use, so a bill smaller than it is refused rather than losing the rest.
      // A plan that ended before its end pays a single-use voucher from the start (founder, 3 Dec 2026).
      let prior, ssvInst;
      try { prior = await savingsRedeem.usedAmounts(supabase, vchNumber); ssvInst = await savingsRedeem.withUseRule(inst); }
      catch (e) { console.error(`[apply-voucher] ${vchNumber} uses:`, e.message); await finishTags(['voucher-invalid: no balance read. Retry']); return; }
      const ssvPos = savingsRedeem.position(ssvInst, prior, new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10));
      const billRoom = Math.min(studded, parseFloat(draft.total_price || 0) - otherCredits);
      value = savingsRedeem.usableOn(inst, billRoom, ssvPos);
      if (!(value > 0) && ssvPos.singleUse && ssvPos.balance > 0) {
        await finishTags([`voucher-invalid: studded under Rs${Math.round(ssvPos.balance)}`]); return;
      }
      if (!(value > 0)) { await finishTags(['voucher-invalid: nothing left to use']); return; }
      const ssvSplit = !ssvPos.inWindow ? { principal: value, bonus: 0 } : savingsRedeem.splitOfNext(inst, prior, value);
      ssvMeta = { ssv_principal: Number(ssvSplit.principal).toFixed(2), ssv_bonus: Number(ssvSplit.bonus).toFixed(2) };
      const plan = String(inst.source_order_name || '').match(/^SAVINGS\s+(\S+)/);
      ssvTags.push(`vch-original:savings plan ${plan ? plan[1] : ''}`.trim());
    }
    const adjustments  = value + mfVal('exchange_note_value') + mfVal('old_gold_value') + mfVal('advance');
    const netToCollect = Math.max(0, parseFloat(draft.total_price || 0) - adjustments).toFixed(2);
    // voucher_code rides alongside the value so the applied instrument is identifiable from the
    // metafields alone — the admin app renders it, the guard above reads it, and unlike a tag it
    // survives draft→order conversion so invoices can print it.
    await updateDraftOrderMetafields(draftOrderId, {
      voucher_code: vchNumber, voucher_value: value.toFixed(2), amount_to_be_collected: netToCollect, ...ssvMeta });
    await finishTags(['vch-applied', `vch-num:${vchNumber}`, ...ssvTags]);

    try { await creditInstruments.apply(supabase, { instrumentType: 'voucher', serialCode: vchNumber, targetDraftId: draftOrderId, value }); }
    catch (e) { console.error('[apply-voucher] ledger:', e.message); }
    // The price rule is deliberately NOT deleted here. Applying to a draft is a reservation, not a
    // sale — the draft may be abandoned or deleted. Deletion happens at draft→order conversion (see
    // the lock-on-conversion block in the draft-completed handler), so an unconverted draft leaves
    // the voucher fully usable. Double-spend is already prevented by the ledger: a voucher held on
    // one draft is stripped from any other, and only the converting draft redeems it.
    console.log(`[apply-voucher] ${vchNumber} (${value}) applied to draft ${draft.name || draftOrderId}`);
  } catch (e) {
    console.error(`[apply-voucher] failed for draft ${draft?.id}:`, e.message);
  }
}

// Apply/reference an Exchange Note from the metafield-manager admin action. Staff add an
// `apply-exc:<number>` tag; this looks the note up in the credit-instrument ledger (value + validity —
// staff never type the amount), applies it POST-tax on the draft (exchange_note_value + net), records
// the redemption, and removes the trigger tag. On failure it leaves an `exc-invalid:<reason>` tag.
// Mirrors handleApplyVoucherTag; exchange notes carry no online price rule, so there's none to delete.
// syncAmountToCollect re-derives amount_to_be_collected right after, so the net is authoritative there.
async function handleApplyExcTag(draft) {
  try {
    const draftOrderId = draft.id.toString();
    const tags = (draft.tags || '').split(',').map(t => t.trim());
    const trigger = tags.find(t => /^apply-exc:/i.test(t));
    if (!trigger) return;
    const excNumber = trigger.slice(trigger.indexOf(':') + 1).trim();
    const base = process.env.SHOPIFY_STORE_URL;
    const token = await getShopifyToken();
    const headers = { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' };

    // Strip the trigger (+ any stale invalid note); optionally add fresh linkage/invalid tags. One PUT.
    const finishTags = async (extra = []) => {
      const kept = tags.filter(t => t && !/^apply-exc:/i.test(t) && !/^exc-invalid:/i.test(t)).concat(extra);
      await axios.put(`${base}/admin/api/2024-01/draft_orders/${draftOrderId}.json`,
        { draft_order: { id: draftOrderId, tags: [...new Set(kept)].join(', ') } }, { headers, timeout: 10000 });
    };
    if (!excNumber) { await finishTags(); return; }

    const inst = await creditInstruments.getBySerial(supabase, { instrumentType: 'exchange_note', serialCode: excNumber });
    if (!inst)                    { await finishTags([`exc-invalid: ${excNumber} not found`]); return; }
    const value = parseFloat(inst.value);
    if (!(value > 0))             { await finishTags([`exc-invalid: ${excNumber} no value`]); return; }
    const expired = inst.expires_at && new Date(inst.expires_at).getTime() < Date.now();
    if (inst.status === 'voided') { await finishTags([`exc-invalid: ${excNumber} voided`]); return; }
    if (inst.status === 'expired' || (inst.status === 'open' && expired)) { await finishTags([`exc-invalid: ${excNumber} expired`]); return; }
    // Lock-on-conversion (mirrors handleApplyVoucherTag): an exchange note only blocks once REDEEMED on a
    // converted order. Latest-one-wins between drafts; conversion locks it.
    if (inst.status === 'redeemed') {
      await finishTags([`exc-invalid: ${excNumber} already redeemed on ${inst.target_order_name || inst.target_order_id || 'an order'}`]); return;
    }
    // Latest-one-wins: strip off any prior draft it was applied to, so it holds on one draft at a time.
    if (inst.status === 'applied' && inst.target_draft_id && String(inst.target_draft_id) !== String(draftOrderId)) {
      try { await stripInstrumentFromDraft(inst.target_draft_id, 'exchange_note', token); }
      catch (e) { console.error(`[apply-exc] strip prior draft ${inst.target_draft_id}:`, e.message); }
    }

    const { data: mfData } = await axios.get(`${base}/admin/api/2024-01/draft_orders/${draftOrderId}/metafields.json`, { headers, timeout: 10000 });
    const mfVal = (key) => { const m = (mfData.metafields || []).find(x => x.namespace === 'custom' && x.key === key); return m ? Math.abs(parseFloat(m.value) || 0) : 0; };
    // Code-aware guard (mirrors handleApplyVoucherTag): metafield first, tag as legacy fallback.
    // Blind `value > 0` let EXC-B silently no-op onto a draft already holding EXC-A while re-tagging
    // it as B — B's serial was already burnt, so its whole value was written off unnoticed.
    const mfStr = (key) => { const m = (mfData.metafields || []).find(x => x.namespace === 'custom' && x.key === key); return m ? String(m.value || '').trim() : ''; };
    const appliedExc = mfStr('exchange_note_code') ||
      tags.map(t => /^exc-num:/i.test(t) ? t.slice(t.indexOf(':') + 1).trim() : null).find(Boolean);
    if (mfVal('exchange_note_value') > 0) {
      if (!appliedExc || appliedExc.toUpperCase() === excNumber.toUpperCase()) {
        await finishTags(['exc-applied', `exc-num:${excNumber}`]); return;   // same note re-applied: no-op
      }
      // Latest-one-wins within the draft (see handleApplyVoucherTag for the rationale).
      try {
        await stripInstrumentFromDraft(draftOrderId, 'exchange_note', token);
        await creditInstruments.reopen(supabase, { instrumentType: 'exchange_note', serialCode: appliedExc });
        console.log(`[apply-exc] swapped ${appliedExc} → ${excNumber} on draft ${draftOrderId}; ${appliedExc} reopened`);
      } catch (e) {
        console.error(`[apply-exc] swap-out ${appliedExc}:`, e.message);
        await finishTags([`exc-invalid: could not release ${appliedExc} — ${excNumber} not applied`]);
        return;
      }
    }
    const adjustments  = value + mfVal('voucher_value') + mfVal('old_gold_value') + mfVal('advance');
    const netToCollect = Math.max(0, parseFloat(draft.total_price || 0) - adjustments).toFixed(2);
    await updateDraftOrderMetafields(draftOrderId, {
      exchange_note_code: excNumber, exchange_note_value: value.toFixed(2), amount_to_be_collected: netToCollect });
    await finishTags(['exc-applied', `exc-num:${excNumber}`]);

    try { await creditInstruments.apply(supabase, { instrumentType: 'exchange_note', serialCode: excNumber, targetDraftId: draftOrderId, value }); }
    catch (e) { console.error('[apply-exc] ledger:', e.message); }
    console.log(`[apply-exc] ${excNumber} (${value}) applied to draft ${draft.name || draftOrderId}`);
  } catch (e) {
    console.error(`[apply-exc] failed for draft ${draft?.id}:`, e.message);
  }
}

// Remove a voucher / exchange note from a draft — the ✕ next to "Voucher Applied" and "Exchange
// Note Applied" in the metafield-manager panel. Staff add a `remove-voucher` / `remove-exc` tag;
// this clears the code AND value metafields, strips the linkage tags, re-seeds net-to-collect and
// FREES the instrument in the ledger (status back to 'open' — available and re-addable elsewhere).
//
// FREE, never VOID. Taking an instrument off a draft means "it went on the wrong document", not
// "this credit must never exist". Retiring the serial is the deliberate hardVoid path on
// /api/voucher-void and /api/exc-void, and a cross in the panel must not be able to reach it.
//
// Both instruments are handled in ONE pass, and every tag change goes out as a SINGLE PUT: each
// write to a draft re-delivers its webhook, so a second PUT here would cost another full chain.
//
// This mirrors /api/voucher-void and /api/exc-void. It exists as a tag route because the admin
// block can only write tags and metafields — it has no authenticated way to POST to the middleware.
const REMOVABLE_INSTRUMENTS = [
  { tag: 'remove-voucher', type: 'voucher', label: 'voucher',
    valueKey: 'voucher_value', codeKey: 'voucher_code', numPrefix: 'vch-num:',
    appliedTag: 'vch-applied', prefixes: ['vch-num:', 'vch-original:'],
    invalidRe: /^voucher-invalid:/i, convertedTag: 'voucher-invalid: order converted' },
  { tag: 'remove-exc', type: 'exchange_note', label: 'exchange note',
    valueKey: 'exchange_note_value', codeKey: 'exchange_note_code', numPrefix: 'exc-num:',
    appliedTag: 'exc-applied', prefixes: ['exc-num:', 'exc-original:'],
    invalidRe: /^exc-invalid:/i, convertedTag: 'exc-invalid: order converted' },
];

async function handleRemoveInstrumentTag(draft) {
  try {
    const tags = (draft.tags || '').split(',').map(t => t.trim());
    const wanted = REMOVABLE_INSTRUMENTS.filter(i => tags.some(t => t.toLowerCase() === i.tag));
    if (!wanted.length) return;

    const draftOrderId = draft.id.toString();
    const base = process.env.SHOPIFY_STORE_URL;
    const token = await getShopifyToken();
    const headers = { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' };
    const putTags = async (kept) => {
      await axios.put(`${base}/admin/api/2024-01/draft_orders/${draftOrderId}.json`,
        { draft_order: { id: draftOrderId, tags: [...new Set(kept)].join(', ') } }, { headers, timeout: 10000 });
    };

    // A converted draft is off limits: the invoice is printed and the GST position settled, so the
    // deduction has to stand. Drop the trigger and leave a reason rather than let it sit forever.
    // (Reasons are kept short deliberately — Shopify rejects a tag over 40 characters, and a 422
    // would take the whole PUT with it, including the trigger this is trying to strip.)
    if (draft.status === 'completed' || draft.order_id) {
      await putTags(tags.filter(t => t && !wanted.some(i => t.toLowerCase() === i.tag))
        .concat(wanted.map(i => i.convertedTag)));
      console.warn(`[remove-instrument] draft ${draftOrderId} already converted — refused`);
      return;
    }

    const { data: mfData } = await axios.get(`${base}/admin/api/2024-01/draft_orders/${draftOrderId}/metafields.json`, { headers, timeout: 10000 });
    const mfs = mfData.metafields || [];
    const mfStr = (key) => { const m = mfs.find(x => x.namespace === 'custom' && x.key === key); return m ? String(m.value || '').trim() : ''; };
    const mfVal = (key) => { const m = mfs.find(x => x.namespace === 'custom' && x.key === key); return m ? Math.abs(parseFloat(m.value) || 0) : 0; };

    const removed = [];
    for (const inst of wanted) {
      // WHICH instrument is coming off. The metafield is the authority — it survives conversion and
      // staff can't strip it from the admin UI — with the tag as the fallback for drafts written
      // before the *_code metafields existed, when the code lived only in vch-num / exc-num.
      const code = mfStr(inst.codeKey) || tags
        .map(t => t.toLowerCase().startsWith(inst.numPrefix) ? t.slice(t.indexOf(':') + 1).trim() : null)
        .find(Boolean) || '';
      // Clear the code WITH the value. A stale code left behind makes the code-aware guard in the
      // apply handlers refuse the next instrument for one the draft no longer carries.
      for (const k of [inst.valueKey, inst.codeKey]) {
        const m = mfs.find(x => x.namespace === 'custom' && x.key === k);
        if (m) await axios.delete(`${base}/admin/api/2024-01/metafields/${m.id}.json`, { headers, timeout: 10000 });
      }
      removed.push({ ...inst, code });
    }

    // Seed net-to-collect off what is LEFT, exactly as stripInstrumentFromDraft does. 'advance' is
    // deliberately absent: a CAD advance is a payment, not a post-tax adjustment, and
    // syncAmountToCollect does not deduct it either — including it here would knock the advance off
    // the bill as a side effect of removing a voucher.
    const goneKeys = new Set(removed.map(i => i.valueKey));
    const remaining = ['exchange_note_value', 'voucher_value', 'old_gold_value']
      .filter(k => !goneKeys.has(k)).reduce((s, k) => s + mfVal(k), 0);
    const net = Math.max(0, parseFloat(draft.total_price || 0) - remaining).toFixed(2);
    await updateDraftOrderMetafields(draftOrderId, { amount_to_be_collected: net });

    // One PUT: the triggers, the linkage tags of everything removed, and any stale invalid note.
    await putTags(tags.filter(t => t
      && !wanted.some(i => t.toLowerCase() === i.tag)
      && !removed.some(i => t === i.appliedTag
        || i.prefixes.some(p => t.toLowerCase().startsWith(p))
        || i.invalidRe.test(t))));

    // Ledger: free each instrument back to 'open' so it stops counting as held and can be applied
    // somewhere else. Never touch one that is already REDEEMED — that belongs to a converted order,
    // and reopening it would hand back a credit the customer has already spent.
    for (const { type, label, code } of removed) {
      if (!code) {
        console.warn(`[remove-instrument] ${label} off draft ${draftOrderId}: no code on the draft — nothing to free in the ledger`);
        continue;
      }
      try {
        const row = await creditInstruments.getBySerial(supabase, { instrumentType: type, serialCode: code });
        if (row && row.status === 'redeemed') {
          console.warn(`[remove-instrument] ${code} is redeemed on ${row.target_order_name || row.target_order_id || 'an order'} — taken off draft ${draftOrderId}, ledger left alone`);
          continue;
        }
        await creditInstruments.reopen(supabase, { instrumentType: type, serialCode: code });
        console.log(`[remove-instrument] ${label} ${code} removed from draft ${draft.name || draftOrderId} — freed back to 'open'`);
      } catch (e) {
        console.error(`[remove-instrument] ledger ${code}:`, e.message);
      }
    }

    // No recomputeCollection here, unlike the /api/*-void endpoints: this runs INSIDE the draft
    // chain, where sync-net and payment-sync follow as their own isolated steps and re-derive the
    // net and the balance off fresh metafields. Calling it here would be the same two writes twice,
    // and every extra write to a draft re-delivers its webhook.
  } catch (e) {
    console.error(`[remove-instrument] failed for draft ${draft?.id}:`, e.message);
  }
}

// Apply a PRE-TAX, DIAMOND-ONLY discount from the metafield-manager admin action. Staff add either:
//   apply-discount:<code>                 → resolve a real Shopify discount code (% or fixed ₹) via Admin API
//   apply-discount:custom:<value>:<pct|flat> → a custom order discount (% of diamond value, or flat ₹)
//
// This records the INTENT — discount_rate / discount_mode / discount_kind — and leaves the arithmetic to
// the reprice engine, which re-resolves it against the live diamond value on every run (see resolveDiscount).
// That is what makes the discount independent of weights: staff can discount before or after entering
// weights/carats, or swap the products entirely, and a % stays a %. (Previously the % was multiplied out to
// rupees here and frozen, so any later change to the diamond silently drifted the effective rate — e.g.
// #D172 held Rs11,240 from a 10% on a Rs112,400 diamond, still Rs11,240 after the products changed the
// diamond to Rs70,800: 15.9%.)
//
// We drop a `reprice` tag so the engine runs and bakes it in. Failure → discount-invalid tag.
async function handleApplyDiscountTag(draft) {
  try {
    const draftOrderId = draft.id.toString();
    const tags = (draft.tags || '').split(',').map(t => t.trim());
    const trigger = tags.find(t => /^apply-discount:/i.test(t));
    if (!trigger) return;
    if (buyPlanLock.isRateLocked(tags)) {
      const keep = tags.filter(t => t && !/^apply-discount:/i.test(t) && !/^discount-invalid:/i.test(t));
      await axios.put(`${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draft.id}.json`,
        { draft_order: { id: draft.id, tags: [...keep, `discount-invalid: ${buyPlanLock.REFUSED_NOTE}`].join(', ') } },
        { headers: { 'X-Shopify-Access-Token': await getShopifyToken(), 'Content-Type': 'application/json' }, timeout: 10000 });
      console.log(`[apply-discount] draft ${draft.name || draft.id}: refused — rate-locked (buy plan)`);
      return;
    }
    // Loyalty is exclusive: no discount code on a draft that carries it (src/modules/loyalty).
    if (tags.some(t => t.toLowerCase() === loyaltyDraft.T_ON)) {
      const keep = tags.filter(t => t && !/^apply-discount:/i.test(t) && !/^discount-invalid:/i.test(t));
      await axios.put(`${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draft.id}.json`,
        { draft_order: { id: draft.id, tags: [...keep, 'discount-invalid: loyalty applied'].join(', ') } },
        { headers: { 'X-Shopify-Access-Token': await getShopifyToken(), 'Content-Type': 'application/json' }, timeout: 10000 });
      console.log(`[apply-discount] draft ${draft.name || draft.id}: refused — loyalty is applied; remove loyalty first`);
      return;
    }
    const spec = trigger.slice(trigger.indexOf(':') + 1).trim();   // "<code>" | "custom:<v>:<pct|flat>"
    const base = process.env.SHOPIFY_STORE_URL;
    const token = await getShopifyToken();
    const headers = { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' };

    const finishTags = async (extra = []) => {
      const kept = tags.filter(t => t && !/^apply-discount:/i.test(t) && !/^discount-invalid:/i.test(t)).concat(extra);
      await axios.put(`${base}/admin/api/2024-01/draft_orders/${draftOrderId}.json`,
        { draft_order: { id: draftOrderId, tags: [...new Set(kept)].join(', ') } }, { headers, timeout: 10000 });
    };
    if (!spec) { await finishTags(); return; }

    // Total diamond value across product lines (sum of the "Diamond" line prop, Rs). The discount base.
    const diaProp = (item) => {
      const p = (item.properties || []).find(x => x.name === 'Diamond');
      return p ? Math.abs(parseFloat(String(p.value).replace(/[^0-9.]/g, '')) || 0) : 0;
    };
    const diamondTotal = (draft.line_items || [])
      .filter(item => !isExcLine(item) && !((item.title || '').toLowerCase().includes('discount') && parseFloat(item.price) < 0))
      .reduce((sum, item) => sum + diaProp(item), 0);
    if (!(diamondTotal > 0)) { await finishTags(['discount-invalid: no diamond value to discount']); return; }

    // Resolve the input to a rate + mode + kind. `kind` is what tells the engine which basis the rate is
    // quoted against: custom → pre-tax diamond; code → Shopify's tax-inclusive prices (needs the /1.03
    // conversion). We deliberately do NOT multiply the rate out to rupees here — see the header.
    let rate = 0, mode = '', kind = '', label = '';
    if (/^custom:/i.test(spec)) {
      const parts = spec.split(':');                       // ["custom", "<v>", "<pct|flat>"]
      const v = Math.abs(parseFloat(parts[1]) || 0);
      const m = (parts[2] || 'flat').toLowerCase();
      if (!(v > 0)) { await finishTags(['discount-invalid: custom value missing']); return; }
      kind = 'custom';
      if (m === 'pct') { rate = v; mode = 'pct';  label = `CUSTOM ${v}%`; }
      else             { rate = v; mode = 'flat'; label = `CUSTOM Rs${v}`; }
    } else {
      // Real Shopify discount code → resolve its value via Admin GraphQL (percentage is a 0..1 fraction).
      const code = spec;
      const q = `query($code:String!){ codeDiscountNodeByCode(code:$code){ codeDiscount { __typename
        ... on DiscountCodeBasic { customerGets { value { __typename
          ... on DiscountPercentage { percentage }
          ... on DiscountAmount { amount { amount } } } } } } } }`;
      let node;
      try {
        const { data } = await axios.post(`${base}/admin/api/2024-01/graphql.json`,
          { query: q, variables: { code } }, { headers, timeout: 10000 });
        node = data?.data?.codeDiscountNodeByCode?.codeDiscount;
      } catch (e) { await finishTags([`discount-invalid: ${code} lookup failed`]); return; }
      if (!node) { await finishTags([`discount-invalid: ${code} not found`]); return; }
      const val = node?.customerGets?.value;
      kind = 'code';
      // percentage comes back as a 0..1 fraction; we store it as a percent so pct means the same in both kinds.
      if (val?.__typename === 'DiscountPercentage' && parseFloat(val.percentage) > 0) {
        rate = parseFloat(val.percentage) * 100; mode = 'pct';
      } else if (val?.__typename === 'DiscountAmount' && parseFloat(val.amount?.amount) > 0) {
        rate = parseFloat(val.amount.amount);    mode = 'flat';
      } else { await finishTags([`discount-invalid: ${code} unsupported`]); return; }
      label = code;
    }

    await updateDraftOrderMetafields(draftOrderId, {
      discount_rate: rate.toFixed(2),
      discount_mode: mode,
      discount_kind: kind,
      discount_code: label,
    });
    // Drop `reprice` so the engine resolves the rate and bakes it in dia-only, pre-tax.
    await finishTags(['discount-applied', 'reprice']);
    console.log(`[apply-discount] ${label} recorded (${kind}/${mode} rate=${rate}) on diamond base Rs${diamondTotal.toFixed(2)} — draft ${draft.name || draftOrderId}`);
  } catch (e) {
    console.error(`[apply-discount] failed for draft ${draft?.id}:`, e.message);
  }
}

// ─────────────────────────────────────────
// Auto diamond discount (AUTOMATIC after hydration; the `apply-auto-dia` tag also works by hand)
// ─────────────────────────────────────────
// Nobody clicks anything. Right after the hydrate step has stamped Gold / Diamond / Making on the lines
// (on draft creation, and whenever a product is added), queueAutoDiamond() adds the `apply-auto-dia` tag.
// Adding that tag by hand does the same thing. Add the tag `auto-dia-off` to a draft to opt it out.
// share = diamond / (gold + diamond + making + gemstone), pre-tax and pre-discount, per line.
// Each band is "above `from`, up to and including `to`", so boundaries never overlap.
// A line inside a band gets a diamond-only % entry in custom.line_discounts, then `reprice` is queued.
// Result tags the panel reads back: auto-dia-applied | auto-dia-invalid: <reason>
//
// When a product is added later, wipeStalePositionalPricing clears every positional override
// (custom.line_discounts included) because the line positions moved — it then re-queues `apply-auto-dia`
// so ALL lines, old and new, are discounted again on the next pass.
// Adds the trigger tag to a draft that has just been hydrated. Reads the LIVE tags (the webhook payload
// is stale by now — hydration and the stale-pricing wipe have both written to the draft since it was
// sent), so it never overwrites a tag another step just added. Never throws.
async function queueAutoDiamond(draft) {
  try {
    const draftOrderId = String(draft?.id || '');
    if (!draftOrderId || buyPlanLock.isRateLocked(draft.tags)) return;   // a locked plan draft takes no discount
    const base    = process.env.SHOPIFY_STORE_URL;
    const token   = await getShopifyToken();
    const headers = { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' };
    const { data } = await axios.get(`${base}/admin/api/2024-01/draft_orders/${draftOrderId}.json`, { headers, timeout: 10000 });
    const live = data?.draft_order;
    if (!live) return;
    const tags = (live.tags || '').split(',').map(t => t.trim()).filter(Boolean);
    const has  = (n) => tags.some(t => t.toLowerCase() === n);
    if (has('auto-dia-off') || has('apply-auto-dia')) return;
    const joined = [...tags, 'apply-auto-dia'].join(', ');
    await axios.put(`${base}/admin/api/2024-01/draft_orders/${draftOrderId}.json`,
      { draft_order: { id: live.id, tags: joined } }, { headers, timeout: 10000 });
    draft.tags = joined;   // in-memory draft in step, so the handler below runs in THIS pass
    console.log(`[auto-dia] #${draft.name}: queued after hydration`);
  } catch (e) {
    console.error(`[auto-dia] queue failed for draft ${draft?.id}:`, e.message);
  }
}

const AUTO_DIA_BANDS = [
  { from: 0,  to: 20, pct: 5  },
  { from: 20, to: 40, pct: 10 },
  { from: 40, to: 60, pct: 15 },
  { from: 60, to: 80, pct: 20 },
];

async function handleAutoDiamondDiscount(draft) {
  try {
    const draftOrderId = draft.id.toString();
    const trigger = (draft.tags || '').split(',').map(t => t.trim()).filter(Boolean);
    if (!trigger.some(t => t.toLowerCase() === 'apply-auto-dia')) return;
    console.log(`[auto-dia] #${draft.name}: trigger received`);

    const base    = process.env.SHOPIFY_STORE_URL;
    const token   = await getShopifyToken();
    const headers = { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' };

    // Work from the LIVE draft, never the webhook payload. When a product has just been added, the payload
    // is stale: its new line carries no Gold / Diamond props yet (hydration wrote them after the payload
    // was sent) and its tags pre-date the stale-pricing wipe. Reading the payload is what left multi-product
    // drafts with no discount on the new line.
    const { data: liveData } = await axios.get(`${base}/admin/api/2024-01/draft_orders/${draftOrderId}.json`, { headers, timeout: 10000 });
    const live = liveData?.draft_order || draft;
    const tags = (live.tags || '').split(',').map(t => t.trim()).filter(Boolean);
    if (!tags.some(t => t.toLowerCase() === 'apply-auto-dia')) return;   // another pass already handled it

    // Strip the trigger and any previous result tag, add the new result. One PUT.
    const finish = async (extra = []) => {
      // Only the trigger and the result tags go. `auto-dia-off` is staff's opt-out and survives a manual run.
      const kept = tags.filter(t => t.toLowerCase() !== 'apply-auto-dia' && !/^auto-dia-(applied|invalid)/i.test(t)).concat(extra);
      const joined = [...new Set(kept)].join(', ');
      await axios.put(`${base}/admin/api/2024-01/draft_orders/${draftOrderId}.json`,
        { draft_order: { id: draft.id, tags: joined } }, { headers, timeout: 10000 });
      draft.tags = joined;   // keep this pass's in-memory draft in step, so the reprice that follows sees the new tags
      console.log(`[auto-dia] #${draft.name}: result -> ${extra.join(', ') || 'none'}`);
    };

    // Loyalty STACKS on the auto diamond discount (founder, 2026-10-12): both are diamond-only per-line %,
    // added together and capped at the diamond by resolveLineDiscount. So loyalty no longer blocks this.

    // The auto discount IS the campaign: it runs only inside the campaign's dates (loyalty config
    // `campaign`, IST, both ends inclusive) and stops on its own after the end date (founder,
    // 2026-10-23). Drafts discounted inside the window keep their entries; this only stops NEW runs —
    // including the panel's manual button and the re-run after a piece is added.
    const window = discountBreakup.campaignWindow((await loadLoyaltyConfig()).campaign);
    if (window === 'ended' || window === 'before') {
      await finish([`auto-dia-invalid: campaign ${window === 'ended' ? 'ended' : 'not started'}`]);
      return;
    }

    const lines = (live.line_items || []).filter(item =>
      !isExcLine(item) &&
      !((item.title || '').toLowerCase().includes('discount') && parseFloat(item.price) < 0) &&
      ((item.properties || []).some(p => p.name === 'Gold') || !!item.variant_id)
    );
    const hasComponents = lines.some(li =>
      (li.properties || []).some(p => p.name === 'Gold') &&
      (li.properties || []).some(p => p.name === 'Diamond'));
    if (!hasComponents) { await finish(['auto-dia-invalid: no diamond value']); return; }

    const { data: mfData } = await axios.get(
      `${base}/admin/api/2024-01/draft_orders/${draftOrderId}/metafields.json`, { headers, timeout: 10000 });
    const mfs   = mfData.metafields || [];
    const mfMap = {};
    for (const m of mfs) if (m.namespace === 'custom') mfMap[m.key] = m.value;

    // An order-level discount (code / custom) is already set — don't stack a second one on top.
    // custom.discount_applied on its own is NOT that: the reprice writes the resolved total of the per-line
    // entries (loyalty, a per-line cut staff typed) there too, and readDiscountIntent would read it back as
    // a legacy flat discount and refuse, on exactly the drafts the panel's manual button exists for.
    const intent   = readDiscountIntent(mfMap);
    const existing = parseLineDiscounts(mfMap['line_discounts']);
    const hasLineEntries = existing.some(e => Array.isArray(e) && e.length > 0);
    if (intent && !(intent.legacy && hasLineEntries)) { await finish(['auto-dia-invalid: order discount set']); return; }

    const rs = (item, name) => {
      const p = (item.properties || []).find(x => x.name === name);
      return p ? (parseFloat(String(p.value).replace(/Rs/i, '').replace(/,/g, '').trim()) || 0) : 0;
    };

    const next     = lines.map((_, i) => (Array.isArray(existing[i]) ? existing[i].map(e => ({ ...e })) : []));
    let changed = false, skippedExisting = false;
    // The campaign this run applies under, stamped on each entry so the staff breakup keeps naming the
    // campaign the customer actually got, even after the config moves on to the next one.
    const camp = discountBreakup.campaignLabel((await loadLoyaltyConfig()).campaign);

    lines.forEach((item, i) => {
      const dia = rs(item, 'Diamond');
      const sum = rs(item, 'Gold') + dia + (rs(item, 'Making') || rs(item, 'Making Charges')) + rs(item, 'Gemstone');
      if (!(dia > 0) || !(sum > 0)) return;
      const share = (dia / sum) * 100;
      const band  = AUTO_DIA_BANDS.find(b => share > b.from && share <= b.to);
      console.log(`[auto-dia] #${draft.name} line ${i + 1}: diamond share ${share.toFixed(2)}% -> ${band ? band.pct + '% off diamond' : 'no discount'}`);
      if (!band) return;
      // A diamond cut staff typed in (or an earlier auto run) means leave the line alone. Loyalty's own
      // entry does not: loyalty stacks on this discount, whichever of the two landed first.
      if (next[i].some(e => e && e.src !== 'loyalty' && e.src !== 'referral' && String(e.t || '').toLowerCase() === 'dia')) { skippedExisting = true; return; }
      // src marks it as the AUTO discount, so loyalty can tell it from a per-line discount staff typed in.
      next[i].push({ t: 'dia', m: 'pct', v: band.pct, src: 'auto-dia', camp });
      changed = true;
    });

    if (!changed) {
      await finish([skippedExisting ? 'auto-dia-invalid: already has dia disc' : 'auto-dia-invalid: no line in band']);
      return;
    }

    const value = JSON.stringify(next);
    const cur   = mfs.find(m => m.namespace === 'custom' && m.key === 'line_discounts');
    if (cur) {
      await axios.put(`${base}/admin/api/2024-01/draft_orders/${draftOrderId}/metafields/${cur.id}.json`,
        { metafield: { id: cur.id, value, type: cur.type || 'json' } }, { headers, timeout: 10000 });
    } else {
      await axios.post(`${base}/admin/api/2024-01/draft_orders/${draftOrderId}/metafields.json`,
        { metafield: { namespace: 'custom', key: 'line_discounts', value, type: 'json' } }, { headers, timeout: 10000 });
    }
    await finish(['auto-dia-applied', 'reprice']);
    console.log(`[auto-dia] #${draft.name}: discount written, reprice queued`);
  } catch (e) {
    console.error(`[auto-dia] failed for draft ${draft?.id}:`, e.message);
  }
}

// ─────────────────────────────────────────
// Pricing Engine — routes
// ─────────────────────────────────────────

app.post('/api/shopify-draft-updated', async (req, res) => {
  res.status(200).send('OK');
  try {
    const draft = req.body;
    if (!draft?.id) return;

    // Isolation for the CREATE branch below, mirroring the update chain's own `step`. These handlers
    // are unrelated to one another, so a throw in an early one must not silently skip every handler
    // after it — and sync-net runs LAST, which would make it the first casualty of any earlier
    // failure. A new draft reaching staff with no amount_to_be_collected at all is worse than one
    // carrying a stale figure, because every later reader falls back to the raw gross total.
    const step = async (name, fn) => {
      try { await fn(); }
      catch (err) { console.error(`Draft updated webhook — ${name} failed for #${draft.name}:`, err.message); }
    };

    // Auto-hydrate line item properties from variant metafields on creation
    if ((req.headers['x-shopify-topic'] || '') === 'draft_orders/create') {
      await step('hydrate',          () => handleDraftCreated(draft));
      await step('auto-dia-queue',   () => queueAutoDiamond(draft));          // auto diamond discount, once Gold / Diamond / Making are stamped
      await step('weighted-reprice', () => handleWeightedDocReprice(draft));  // memo-custom / transfer weighted pricing (before serial + net-to-collect)
      await step('document-serial',  () => handleDocumentSerialTags(draft));  // PO/memo/transfer present at creation
      // Unconditional and LAST: a draft that reaches staff with no amount_to_be_collected at all is
      // worse than one with a stale figure, because every later reader (getCollectionBase, the cash and
      // gateway payment handlers) then silently falls back to the raw gross total.
      await step('sync-net',         () => syncAmountToCollect(draft));       // establish net-to-collect on every new draft
      return;
    }

    // When a draft is converted to an order, copy metafields and write payment tags
    if (draft.status === 'completed' && draft.order_id) {
      const draftOrderId = draft.id.toString();
      const orderId      = draft.order_id.toString();
      console.log(`Draft completed: #${draft.name} → order ${orderId}`);
      try {
        const token  = await getShopifyToken();
        const copied = await copyDraftMetafieldsToOrder(draftOrderId, orderId, token);
        console.log(`Draft completed: copied ${copied} metafields → order ${orderId}`);
        await applyPaymentTagsToOrder(orderId, token);
        // Lock-on-conversion: redeem the credit instruments actually carried on THIS converting draft, by
        // code (from its vch-num / exc-num tags) — NOT by draft reservation. This is what makes a voucher/
        // note single-use: it may sit on several in-progress drafts, but only the one that converts locks
        // it. Guard against double-spend if it's already redeemed on a different order.
        try {
          const { data: od } = await axios.get(
            `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/orders/${orderId}.json?fields=name`,
            { headers: { 'X-Shopify-Access-Token': token }, timeout: 10000 });
          const orderName = od?.order?.name || '';
          // CAD advance: mark a same-draft advance consumed, back-fill Path B's order refs, rekey
          // the register row off the draft name. Isolated — never breaks the conversion.
          await handleAdvanceConversion(draft, orderId, orderName, token)
            .catch(e => console.error(`[cad-advance] conversion handler for ${orderName || orderId}:`, e.message));
          // Old gold on the sale: email the store, once, to raise its old-gold invoice by hand
          // (More actions → Old gold invoice). Never raised automatically. Fire-and-forget.
          require('./src/modules/old-gold/prompt').onDraftConverted(draft, orderId, orderName, {
            sendEmail, storeEmail: require('./src/integrations/email').STORE_EMAIL, log,
          }).catch(() => {});
          // Refunds recorded on the draft were filed under the DRAFT name — the only identifier that
          // existed when the transfer was made. Rekey them onto the order, same as a CAD advance, or
          // they stay invisible to the order-keyed adjustment report. Isolated: never breaks a
          // conversion.
          await handleRefundConversion(draft, orderId, orderName)
            .catch(e => console.error(`[refunds] conversion rekey for ${orderName || orderId}:`, e.message));
          // Loyalty used on this draft → one store redemption row. Isolated, like the two above.
          await loyaltyDraft.recordStoreRedemption(draft, orderId, orderName)
            .catch(e => console.error(`[loyalty] store redemption for ${orderName || orderId}:`, e.message));
          const dtags = (draft.tags || '').split(',').map(t => t.trim());
          const codeFrom = (re) => { const t = dtags.find(x => re.test(x)); return t ? t.slice(t.indexOf(':') + 1).trim() : ''; };
          // The metafield code is authoritative: it is written together with the value that was
          // actually deducted. A tag can be stale — #D317 carried vch-num for BOTH 0003 and 0004 —
          // and the first tag would then redeem the wrong voucher. Tags remain the fallback for
          // drafts written before the *_code metafields existed.
          let dmfCodes = {};
          try {
            const { data: cmf } = await axios.get(
              `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draftOrderId}/metafields.json`,
              { headers: { 'X-Shopify-Access-Token': token }, timeout: 10000 });
            for (const m of (cmf.metafields || [])) if (m.namespace === 'custom') dmfCodes[m.key] = String(m.value || '').trim();
          } catch (e) { console.error(`[ledger] conversion metafield read for ${draftOrderId}:`, e.message); }
          const toRedeem = [
            { type: 'voucher',       code: dmfCodes.voucher_code       || codeFrom(/^vch-num:/i) },
            { type: 'exchange_note', code: dmfCodes.exchange_note_code || codeFrom(/^exc-num:/i) },
          ].filter(x => x.code);
          for (const { type, code } of toRedeem) {
            try {
              // A Savings Scheme Voucher: settle what THIS order used (the draft's voucher_value) and keep
              // the balance on the voucher; redeem.js closes it once nothing is left. Idempotent per order.
              if (type === 'voucher' && savingsRedeem.isSavingsCode(code)) {
                const { data: dmf } = await axios.get(
                  `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draftOrderId}/metafields.json`,
                  { headers: { 'X-Shopify-Access-Token': token }, timeout: 10000 });
                const usedMf = (dmf.metafields || []).find(m => m.namespace === 'custom' && m.key === 'voucher_value');
                await savingsRedeem.settleUse({ code, used: Math.abs(parseFloat(usedMf?.value) || 0), orderId, orderName, channel: 'store' });
                continue;
              }
              const inst = await creditInstruments.getBySerial(supabase, { instrumentType: type, serialCode: code });
              if (inst && inst.status === 'redeemed' && String(inst.target_order_id || '') !== String(orderId)) {
                console.warn(`[ledger] ${type} ${code} already redeemed on ${inst.target_order_name || inst.target_order_id} — NOT double-redeeming on ${orderName || orderId}`);
                continue;
              }
              await creditInstruments.redeem(supabase, {
                instrumentType: type, serialCode: code,
                targetDraftId: draftOrderId, targetOrderId: orderId, targetOrderName: orderName, value: inst?.value,
              });
              console.log(`Draft completed: redeemed ${type} ${code} → ${orderName || orderId}`);
              // Destroy the Shopify discount code HERE, at conversion — the moment the voucher is
              // genuinely consumed. It used to be deleted at apply time, which stranded the credit:
              // if the draft was then abandoned or deleted, the ledger still said 'applied' but the
              // code was already gone, leaving the customer unable to redeem online and nothing
              // watching for it. Exchange notes carry no price rule.
              if (type === 'voucher' && inst && inst.price_rule_id) {
                try {
                  await axios.delete(`${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/price_rules/${inst.price_rule_id}.json`,
                    { headers: { 'X-Shopify-Access-Token': token }, timeout: 10000 });
                } catch (e) { console.error(`[ledger] price-rule delete for ${code}:`, e.message); }
              }
            } catch (e) { console.error(`[ledger] redeem ${type} ${code} at conversion:`, e.message); }
          }
        } catch (e) { console.error('[ledger] conversion redeem:', e.message); }
      } catch (err) {
        console.error('Draft completed handler error:', err.message);
      }
      return;
    }

    await runDraftUpdateChain(draft);
  } catch (err) {
    console.error('Draft updated webhook error:', err.message);
  }
});

// ── The draft-updated handler chain, single-flighted per draft ───────────────────────────────────
//
// One staff action does NOT produce one delivery. Nearly every handler below writes a tag or a
// metafield to the very draft whose webhook it is handling, and each write makes Shopify deliver
// again — so a single product being added to #D223 produced TEN deliveries in nine seconds, all
// processed concurrently, each running the full chain.
//
// That is what exhausted the REST limit: ten passes' worth of calls against a bucket that refills at
// two a second. The retry interceptor in src/core/shopify.js makes the survivors recover; this stops
// nine tenths of the traffic being generated in the first place. Retry alone would just mean the same
// storm takes longer to drain.
//
// COALESCING, not dropping. The repairs handler's older guard (after-sales/index.js) discards a
// concurrent delivery outright, which is safe there because its work is idempotent and tag-gated. It
// is NOT safe here: the delivery being discarded may be the only one carrying the final state, and
// dropping it would leave the collect figures describing the draft as it was mid-edit — the very bug
// this is meant to end. So a delivery arriving mid-pass sets a flag instead, and exactly one more
// pass runs when the current one finishes.
//
// The re-run RE-FETCHES the draft rather than replaying the queued payload. By then several
// deliveries have usually collapsed into that one flag, and their payloads are all stale; the live
// draft is the only thing that reflects every edit plus whatever the last pass just wrote.
const _draftChainInFlight = new Set();
const _draftChainPending  = new Set();

async function runDraftUpdateChain(draft) {
  const id = String(draft?.id || '');
  if (!id) return;

  if (_draftChainInFlight.has(id)) {
    _draftChainPending.add(id);
    console.log(`⏭️  Draft ${draft.name || id}: chain already running — coalesced into a trailing pass`);
    return;
  }

  _draftChainInFlight.add(id);
  // Backstop so a hang can never strand the lock and wedge the draft permanently, matching the
  // repairs guard. Without it one stuck pass would silence every later edit to that draft.
  const backstop = setTimeout(() => _draftChainInFlight.delete(id), 120000);
  try {
    let current = draft;
    // Bounded: a chain whose own writes keep re-triggering it must not spin forever. Each pass is
    // change-guarded, so in practice the second pass writes nothing and the loop ends there.
    for (let pass = 0; pass < 3; pass++) {
      await runDraftUpdateHandlers(current);
      if (!_draftChainPending.has(id)) break;
      _draftChainPending.delete(id);
      const fresh = await refetchDraft(id);
      if (!fresh) break;
      current = fresh;
      console.log(`Draft ${current.name || id}: trailing pass ${pass + 1} on re-fetched state`);
    }
  } finally {
    clearTimeout(backstop);
    _draftChainInFlight.delete(id);
    _draftChainPending.delete(id);
  }
}

// Never throws — a failed re-fetch just ends the trailing loop, leaving the work the first pass did.
async function refetchDraft(draftOrderId) {
  try {
    const token = await getShopifyToken();
    const { data } = await axios.get(
      `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draftOrderId}.json`,
      { headers: { 'X-Shopify-Access-Token': token }, timeout: 10000 });
    return data?.draft_order || null;
  } catch (err) {
    console.error(`Draft ${draftOrderId}: trailing re-fetch failed (${err.message}) — ending chain`);
    return null;
  }
}

async function runDraftUpdateHandlers(draft) {
  // Each handler is isolated: they are unrelated to one another, so a throw in an early one must not
  // silently skip every handler after it. Order is still preserved.
  const step = async (name, fn) => {
    try { await fn(); }
    catch (err) { console.error(`Draft updated webhook — ${name} failed for #${draft.name}:`, err.message); }
  };

  // Auto-hydrate if any product line items are missing the Gold property (option 2: on update, not just create).
  // Exclude items that have _gold_rate — that property is written by reprice and preserved by hydrate,
  // so its presence with Gold absent means the item was repriced but the payload was truncated.
  const needsHydration = (draft.line_items || []).some(item =>
    item.variant_id &&
    !((item.title || '').toLowerCase().includes('discount') && parseFloat(item.price) < 0) &&
    !(item.properties || []).some(p => p.name === 'Gold') &&
    !(item.properties || []).some(p => p.name === '_gold_rate')
  );
  // Isolated like every other handler. needsHydration is true EXACTLY when a line item was just
  // added — which is also the one moment the collect figures most need recomputing — so an
  // unguarded throw here took out the very pass that had to follow it.
  if (needsHydration) await step('hydrate', () => handleDraftCreated(draft));

  // Tag-based handlers (fire independently, each removes its own tag).
  // FIRST, ahead of every reprice below: if the line composition moved, the positional overrides
  // are pointing at the wrong products and must be gone before anything prices off them.
  await step('stale-pricing',    () => wipeStalePositionalPricing(draft));
  if (needsHydration) await step('auto-dia-queue', () => queueAutoDiamond(draft)); // a product was just added and hydrated: discount it (after the wipe, so it survives)
  await step('auto-diamond-discount', () => handleAutoDiamondDiscount(draft));       // BEFORE the reprice below: writes the per-line diamond % and queues `reprice`, so ONE reprice prices every line with its discount
  await step('send-link',        () => handleSendLinkTag(draft));
  await step('cash-payment',     () => handleCashPaymentTag(draft));
  await step('recalc-price',     () => handleRecalculatePriceTag(draft, { force: false }));
  await step('recalc-price+force', () => handleRecalculatePriceTag(draft, { force: true }));
  await step('weighted-reprice', () => handleWeightedDocReprice(draft));   // memo-custom / transfer weighted pricing (before serial + net-to-collect)
  await step('advance-capture',  () => handleAdvanceCapture(draft));       // CAD: stamp advance metafields once a payment lands
  await step('advance-line',     () => handleAdvanceLineRemoval(draft));   // CAD: drop the advance line once a real product joins it (before net-to-collect)
  await step('advance-redeem',   () => handleAdvanceRedeem(draft));        // CAD: apply a referenced advance (Path B), gates + refs
  await step('advance-refund',   () => handleAdvanceRefund(draft));        // CAD: a fully refunded advance stops being outstanding
  // Removal runs BEFORE the applies: staff who take one instrument off and put another on in the
  // same breath produce a single pass carrying both tags, and the apply has to be the last word.
  await step('remove-instrument', () => handleRemoveInstrumentTag(draft)); // panel ✕: remove-voucher / remove-exc → strip from draft + free in ledger
  await step('apply-voucher',    () => handleApplyVoucherTag(draft));      // admin action: apply-voucher:<code> → redeem from ledger
  await step('apply-exc',        () => handleApplyExcTag(draft));          // admin action: apply-exc:<number> → redeem exchange note from ledger
  await step('apply-discount',   () => handleApplyDiscountTag(draft));     // admin action: apply-discount:<code>|custom → dia-only pre-tax discount (drops reprice)
  await step('repairs',          () => handleRepairDraftUpdate(draft, getShopifyToken, assignRepairSerial));
  await step('document-serial',  () => handleDocumentSerialTags(draft));   // PO/memo/transfer tags added after creation
  await step('referral-tag',     () => require('./src/modules/loyalty/referral').handleReferralTagStep(draft)); // ref:<code|phone> → referred:<CODE> or ref-invalid (no-op without a ref: tag)
  await step('loyalty',          () => loyaltyDraft.handleLoyaltyStep(draft)); // apply-loyalty / remove-loyalty / keep it correct as lines change (drops reprice)
  // Balance ordering matters: net-to-collect must be recomputed AFTER every adjustment above
  // (voucher / advance / exchange / old-gold), and amount_pending is DERIVED off that fresh net —
  // so the payment sync runs LAST. (Previously it ran before the adjustments, leaving pending stale.)
  await step('sync-net',         () => syncAmountToCollect(draft));        // recompute net-to-collect after ALL adjustments above
  // Refunds must land BETWEEN the two: amount_refunded is written off the fresh net, and
  // payment-sync then derives amount_pending from paid AND refunded. Reversed, the balance would
  // be one edit behind every refund.
  await step('refund-sync',      () => handleRefundSync(draft));           // record refund legs → ledger + amount_refunded
  await step('refund-email',     () => handleRefundEmailTag(draft));       // the panel's "Send refund email" button
  await step('payment-sync',     () => handlePaymentMetafieldSync(draft)); // derive amount_pending off the FRESH net (must run last)

  console.log(`Draft updated webhook: #${draft.name} — tag handlers complete`);
}

// Unified reprice endpoint — equivalent to adding the reprice or recalculate-price tag.
// threshold=false (default): full reprice — fixes discount/GST and jewel reprices if jewelcode_net_weight is set.
// threshold=true: guarded reprice — jewel reprice only if weight delta > 5% (requires jewelcode_net_weight).
app.post('/api/reprice', async (req, res) => {
  const { draftOrderId, threshold = false } = req.body;
  if (!draftOrderId) return res.status(400).json({ success: false, error: 'draftOrderId required' });
  try {
    const token = await getShopifyToken();
    const { data: draftData } = await axios.get(
      `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draftOrderId}.json`,
      { headers: { 'X-Shopify-Access-Token': token }, timeout: 10000 }
    );
    const tagToInject = threshold ? 'recalculate-price' : 'reprice';
    const draft = { ...draftData.draft_order };
    const existingTags = (draft.tags || '').split(',').map(t => t.trim()).filter(Boolean);
    if (!existingTags.some(t => t.toLowerCase() === tagToInject)) {
      draft.tags = [...existingTags, tagToInject].join(', ');
    }
    await handleRecalculatePriceTag(draft, { force: !threshold });
    // A reprice changes the total, so the collection figures must follow it in the SAME request.
    // See recomputeCollection for why the draft webhook is not enough on its own.
    await recomputeCollection(draftOrderId, { total_price: draft.total_price });
    return res.json({ success: true, draftOrderId });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message, detail: err.response?.data });
  }
});

// Manually override per-unit prices for specific line items in a draft order.
// Clears applied_discount and updates display properties (Gross Value, Taxable Value, GST, Discount Applied).
// All other properties (Gold, Diamond, Making, hidden props) are preserved.
// Body: { draftOrderId, lineItems: [{ id: <lineItemId>, price: <perUnitINR> }] }
app.post('/api/set-line-prices', async (req, res) => {
  const { draftOrderId, lineItems } = req.body;
  if (!draftOrderId || !Array.isArray(lineItems) || lineItems.length === 0) {
    return res.status(400).json({ success: false, error: 'draftOrderId and lineItems[] required' });
  }

  // A manual override writes 'Discount Applied: Rs0' — the discount breakup has to go with it, or the
  // line prints a saving against a price that was typed in by hand.
  const FINANCIAL_PROPS = new Set(['Gross Value', 'Discount Applied', 'Taxable Value', 'GST', ...DISCOUNT_SPLIT_PROPS]);

  try {
    const token = await getShopifyToken();
    const headers = { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' };

    const { data } = await axios.get(
      `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draftOrderId}.json`,
      { headers, timeout: 10000 }
    );
    const draft = data.draft_order;

    const overrideMap = new Map(
      lineItems.map(li => [Number(li.id), parseFloat(li.price)]).filter(([, p]) => !isNaN(p) && p >= 0)
    );

    const updatedLineItems = (draft.line_items || []).map(item => {
      const newUnitPrice = overrideMap.get(item.id);
      if (newUnitPrice === undefined) {
        return { variant_id: item.variant_id || undefined, quantity: item.quantity, price: item.price, properties: item.properties || [], title: item.title };
      }
      const qty       = item.quantity || 1;
      const lineTotal = newUnitPrice * qty;
      const taxable   = lineTotal / 1.03;
      const gst       = taxable * 0.03;
      const preserved = (item.properties || []).filter(p => !FINANCIAL_PROPS.has(p.name));
      const newProps = [
        { name: 'Gross Value',      value: `Rs${lineTotal.toFixed(2)}` },
        { name: 'Discount Applied', value: 'Rs0' },
        { name: 'Taxable Value',    value: `Rs${taxable.toFixed(2)}` },
        { name: 'GST',              value: `Rs${gst.toFixed(2)}` },
        ...preserved,
      ];
      return { variant_id: item.variant_id || undefined, quantity: qty, price: newUnitPrice.toFixed(2), properties: newProps, title: item.title };
    });

    await gqlSetDraftLineItems(draftOrderId, updatedLineItems, token, { clearDiscount: true });

    // A manual override moves the total, so the collection figures move with it in this same request.
    await recomputeCollection(draftOrderId);

    return res.json({ success: true, draftOrderId, updatedCount: overrideMap.size });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// Unified form-driven reprice endpoint — called by the Google Form Apps Script.
// All value fields are comma-separated strings positionally mapped to product line items.
//
// mode="manual": Gold+Diamond+Making+Discount drive price. Gold can be auto-computed from goldRate×netWt.
//   gold, diamond, making, discount, netWeights, grossWeights, diamondCarats, diamondPcs, gemstoneWeights
//   goldRate (Rs/g for goldKarat), goldKarat (number e.g. 22)
//   Price = (Gold+Diamond+Making−Discount)/qty. GST auto-computed.
//   _gold_rate stored as rate for each item's own karat, locked to submission timestamp.
//
// mode="weights": gold-rate-driven reprice; price computed automatically from gold rate × net wt.
//   netWeights, grossWeights, diamondCarats, diamondPcs, gemstoneWeights, force
//   goldRate + goldKarat — if provided, _gold_rate is updated on line items BEFORE the reprice runs.
app.post('/api/form-reprice', async (req, res) => {
  const { draftOrderId, mode, netWeights, grossWeights, diamondCarats, diamondPcs, gemstoneWeights, force = false } = req.body;
  if (!draftOrderId || !mode) {
    return res.status(400).json({ success: false, error: 'draftOrderId and mode required' });
  }

  // Items separated by "/" so users can type Indian-formatted numbers freely (e.g. "21,165/26,422")
  const parseCsv = (val) => String(val || '').split('/').map(s => s.replace(/,/g, '').trim()).map(parseFloat);

  // Extract karat number from variant_title / title (e.g. "18Kt Yellow Gold" → 18)
  const itemKarat = (item) => {
    const text = [item.variant_title, item.title].filter(Boolean).join(' ');
    const m = text.match(/(\d+)\s*[Kk][Tt]?/);
    return m ? parseInt(m[1]) : null;
  };

  // Convert an input rate from inputKarat to targetKarat using simple proportional purity
  const convertRate = (rate, fromKt, toKt) => {
    if (!rate || !fromKt || !toKt || fromKt === toKt) return rate;
    return rate * (toKt / fromKt);
  };

  const writeJewelMfs = async (id, hdrs, mfMap) => {
    const { data: mfData } = await axios.get(
      `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${id}/metafields.json`,
      { headers: hdrs, timeout: 10000 }
    );
    const existing = {};
    for (const mf of (mfData.metafields || [])) if (mf.namespace === 'custom') existing[mf.key] = mf;
    await Promise.all(Object.entries(mfMap).filter(([, v]) => v).map(async ([key, value]) => {
      const payload = { metafield: { namespace: 'custom', key, value: String(value), type: 'single_line_text_field' } };
      if (existing[key]) {
        await axios.put(`${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${id}/metafields/${existing[key].id}.json`, payload, { headers: hdrs, timeout: 10000 });
      } else {
        await axios.post(`${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${id}/metafields.json`, payload, { headers: hdrs, timeout: 10000 });
      }
    }));
  };

  try {
    const token   = await getShopifyToken();
    const headers = { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' };

    const { data } = await axios.get(
      `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draftOrderId}.json`,
      { headers, timeout: 10000 }
    );
    const draft = data.draft_order;
    if (buyPlanLock.isRateLocked(draft.tags)) {
      return res.status(409).json({ success: false, error: `${draft.name} is on a buy plan — its price is locked` });
    }

    const productItems = (draft.line_items || []).filter(
      item => !((item.title || '').toLowerCase().includes('discount') && parseFloat(item.price) < 0)
    );

    if (mode === 'manual') {
      // Every invoice field as comma-separated input, positionally applied per product line item.
      // Blank entry in a CSV position → fall back to the item's existing property value.
      const inputGoldRate  = parseFloat(req.body.goldRate) || 0;
      const inputGoldKt    = parseFloat(req.body.goldKarat) || 0;
      const invoiceDateRaw = String(req.body.invoiceDate || '').trim();
      const lockedAt = (() => {
        if (!invoiceDateRaw) return new Date().toISOString();
        const parts = invoiceDateRaw.split(/[-\/]/);
        const parsed = parts.length === 3 ? new Date(`${parts[2]}-${parts[1]}-${parts[0]}T12:00:00.000Z`) : null;
        return parsed && !isNaN(parsed.getTime()) ? parsed.toISOString() : new Date().toISOString();
      })();

      const goldArr   = parseCsv(req.body.gold);
      const diaArr    = parseCsv(req.body.diamond);
      const makingArr = parseCsv(req.body.making);
      const discArr   = parseCsv(req.body.discount);
      const netArr    = parseCsv(netWeights);
      const grossArr  = parseCsv(grossWeights);
      const diaCtsArr = parseCsv(diamondCarats);
      const diaPcsArr = parseCsv(req.body.diamondPcs || diamondPcs);
      const gemArr    = parseCsv(gemstoneWeights);

      const allArrays     = [goldArr, diaArr, makingArr, discArr, netArr, grossArr, diaCtsArr, diaPcsArr, gemArr];
      const overrideCount = Math.max(
        ...(inputGoldRate > 0 ? [1] : []),
        ...allArrays.map(arr => arr.filter(v => !isNaN(v)).length)
      );
      if (overrideCount === 0) {
        return res.status(400).json({ success: false, error: 'At least one field required for manual mode' });
      }

      const existingPropNum = (item, name) => {
        const p = (item.properties || []).find(p => p.name === name);
        return p ? parseFloat((p.value || '0').replace('Rs', '').trim()) || 0 : 0;
      };

      const pick = (arr, idx, fallback) => (!isNaN(arr[idx]) ? arr[idx] : fallback);

      const OVERWRITE_PROPS = new Set(['Gold', 'Diamond', 'Making', 'Gross Value', 'Discount Applied',
        'Taxable Value', 'GST', '_net_wt', '_gross_wt', '_diamond_cts', '_diamond_pcs',
        '_gemstone_cts', '_jewel_data', '_gold_rate', '_gold_updated_at']);

      const rate18kt = inputGoldRate && inputGoldKt ? convertRate(inputGoldRate, inputGoldKt, 18) : 0;

      // Compute target price + properties for each item to override
      const targets = new Map(); // original item.id → { qty, pricePerUnit, newProps }
      (draft.line_items || []).forEach(item => {
        const idx = productItems.findIndex(pi => pi.id === item.id);
        if (idx === -1 || idx >= overrideCount) return;
        const qty = item.quantity || 1;

        const ikt         = itemKarat(item) || inputGoldKt || 18;
        const rateForItem = inputGoldRate && inputGoldKt ? convertRate(inputGoldRate, inputGoldKt, ikt) : 0;

        const netWt  = pick(netArr,    idx, null);
        const grossWt= pick(grossArr,  idx, null);
        const diaCts = pick(diaCtsArr, idx, null);
        const diaPcs = pick(diaPcsArr, idx, null);
        const gemWt  = pick(gemArr,    idx, null);

        let gold;
        if (!isNaN(goldArr[idx])) {
          gold = goldArr[idx];
        } else if (rateForItem > 0 && netWt !== null && netWt > 0) {
          gold = rateForItem * netWt;
        } else {
          gold = existingPropNum(item, 'Gold');
        }

        const dia    = pick(diaArr,    idx, existingPropNum(item, 'Diamond'));
        const making = pick(makingArr, idx, existingPropNum(item, 'Making'));
        const disc   = pick(discArr,   idx, existingPropNum(item, 'Discount Applied'));
        // Coloured stones: no manual input for it, so whatever the line already carries (written by
        // hydrate from custom.gemstone_charges, or by a prior reprice) is preserved and COUNTED. It is
        // not in OVERWRITE_PROPS, so the Gemstone prop passes through untouched — but leaving it out of
        // this sum would drop the gemstone from the price on any manually repriced gemstone piece.
        const gem    = existingPropNum(item, 'Gemstone');
        const grossComponents = gold + dia + making + gem;
        const taxable         = grossComponents - disc;
        const gst             = taxable * 0.03;
        const grossValue      = taxable + gst;

        const preserved = (item.properties || []).filter(p => !OVERWRITE_PROPS.has(p.name));
        const newProps  = [
          { name: 'Gold',             value: `Rs${gold.toFixed(2)}`          },
          { name: 'Diamond',          value: `Rs${dia.toFixed(2)}`           },
          { name: 'Making',           value: `Rs${making.toFixed(2)}`        },
          { name: 'Gross Value',      value: `Rs${grossValue.toFixed(2)}`    },
          { name: 'Discount Applied', value: `Rs${disc.toFixed(2)}`          },
          { name: 'Taxable Value',    value: `Rs${taxable.toFixed(2)}`       },
          { name: 'GST',             value: `Rs${gst.toFixed(2)}`            },
          ...preserved,
        ];
        if (netWt  !== null) newProps.push({ name: '_net_wt',       value: netWt.toFixed(3)   });
        if (grossWt!== null) newProps.push({ name: '_gross_wt',     value: grossWt.toFixed(3) });
        if (diaCts !== null) newProps.push({ name: '_diamond_cts',  value: diaCts.toFixed(2)  });
        if (diaPcs !== null) newProps.push({ name: '_diamond_pcs',  value: String(Math.round(diaPcs)) });
        if (gemWt  !== null) newProps.push({ name: '_gemstone_cts', value: gemWt.toFixed(2)   });
        if (rateForItem > 0) {
          newProps.push({ name: '_gold_rate',       value: rateForItem.toFixed(2) });
          newProps.push({ name: '_gold_updated_at', value: lockedAt               });
        } else {
          const existingRate = (item.properties || []).find(p => p.name === '_gold_rate');
          const existingTs   = (item.properties || []).find(p => p.name === '_gold_updated_at');
          if (existingRate) newProps.push({ name: '_gold_rate',       value: existingRate.value });
          if (existingTs)   newProps.push({ name: '_gold_updated_at', value: existingTs.value   });
        }
        const existingJd = (item.properties || []).find(p => p.name === '_jewel_data');
        let jd = {};
        try { jd = JSON.parse(existingJd?.value || '{}'); } catch (_) {}
        newProps.push({ name: '_jewel_data', value: JSON.stringify({ ...jd, repriced: true }) });

        targets.set(item.id, { qty, pricePerUnit: (grossValue / qty).toFixed(2), newProps });
      });

      const rate18ktResponse = rate18kt ? parseFloat(rate18kt.toFixed(2)) : undefined;

      console.log(`[form-reprice] manual draft=${draftOrderId} productItems=${productItems.length} overrideCount=${overrideCount}`);
      targets.forEach((t, id) => {
        console.log(`[form-reprice] target id=${id} price=${t.pricePerUnit} props=${t.newProps.filter(p => !p.name.startsWith('_')).map(p => `${p.name}=${p.value}`).join(' ')}`);
      });

      await writeJewelMfs(draftOrderId, headers, {
        jewelcode_net_weight:      String(netWeights     || '').trim(),
        jewelcode_gross_weight:    String(grossWeights   || '').trim(),
        jewelcode_diamond_carats:  String(diamondCarats  || '').trim(),
        jewelcode_gemstone_weight: String(gemstoneWeights|| '').trim(),
      });

      const lineItemsToSet = (draft.line_items || [])
        .filter(item => !((item.title || '').toLowerCase().includes('discount') && parseFloat(item.price) < 0))
        .map(item => {
          const t = targets.get(item.id);
          return { variant_id: item.variant_id || undefined, quantity: t ? t.qty : item.quantity, price: t ? t.pricePerUnit : item.price, properties: t ? t.newProps : (item.properties || []), title: item.title, taxable: item.taxable, requires_shipping: item.requires_shipping };
        });

      // Merge invoice_date override into existing note_attributes (order-level, read by invoice template)
      const mergedNoteAttrs = (draft.note_attributes || []).filter(a => a.name !== 'invoice_date');
      if (invoiceDateRaw) mergedNoteAttrs.push({ name: 'invoice_date', value: invoiceDateRaw });

      console.log(`[form-reprice] sending ${lineItemsToSet.length} items:`, JSON.stringify(lineItemsToSet.map(li => ({ v: li.variant_id || li.title, price: li.price }))));
      const gqlNodes = await gqlSetDraftLineItems(draftOrderId, lineItemsToSet, token, { clearDiscount: true, noteAttributes: mergedNoteAttrs });
      gqlNodes.forEach((li, i) => console.log(`[form-reprice] item[${i}] id=${li.id} originalUnitPrice=${li.originalUnitPrice} discountedUnitPrice=${li.discountedUnitPrice}`));
      // The form just moved the total — the collect figure, the balance and the status follow it here,
      // not one webhook later.
      await recomputeCollection(draftOrderId);
      return res.json({ success: true, draftOrderId, mode: 'manual', updatedCount: overrideCount, ...(rate18ktResponse ? { rate18kt: rate18ktResponse } : {}) });

    } else if (mode === 'weights') {
      if (!String(netWeights || '').trim()) {
        return res.status(400).json({ success: false, error: 'netWeights required for weights mode' });
      }

      // If a gold rate is provided, lock it onto each line item BEFORE the reprice runs
      // so handleRecalculatePriceTag picks up the new rate from _gold_rate props.
      const inputGoldRate = parseFloat(req.body.goldRate) || 0;
      const inputGoldKt   = parseFloat(req.body.goldKarat) || 0;
      const lockedAt = (() => {
        const raw = String(req.body.invoiceDate || '').trim();
        if (!raw) return new Date().toISOString();
        const parts = raw.split(/[-\/]/);
        const parsed = parts.length === 3 ? new Date(`${parts[2]}-${parts[1]}-${parts[0]}T12:00:00.000Z`) : null;
        return parsed && !isNaN(parsed.getTime()) ? parsed.toISOString() : new Date().toISOString();
      })();
      if (inputGoldRate > 0 && inputGoldKt > 0) {
        const ratePatched = (draft.line_items || []).map(item => {
          const ikt         = itemKarat(item) || inputGoldKt;
          const rateForItem = convertRate(inputGoldRate, inputGoldKt, ikt);
          const props = (item.properties || [])
            .filter(p => p.name !== '_gold_rate' && p.name !== '_gold_updated_at');
          props.push({ name: '_gold_rate',       value: rateForItem.toFixed(2) });
          props.push({ name: '_gold_updated_at', value: lockedAt               });
          return { variant_id: item.variant_id || undefined, quantity: item.quantity, price: item.price, properties: props, title: item.title };
        });
        await gqlSetDraftLineItems(draftOrderId, ratePatched, token);
      }

      await writeJewelMfs(draftOrderId, headers, {
        jewelcode_net_weight:      String(netWeights     || '').trim(),
        jewelcode_gross_weight:    String(grossWeights   || '').trim(),
        jewelcode_diamond_carats:  String(diamondCarats  || '').trim(),
        jewelcode_gemstone_weight: String(gemstoneWeights|| '').trim(),
      });

      const tagToInject   = force ? 'reprice' : 'recalculate-price';
      const existingTags  = (draft.tags || '').split(',').map(t => t.trim()).filter(Boolean);
      const injectedDraft = { ...draft, tags: [...existingTags, tagToInject].join(', ') };
      await handleRecalculatePriceTag(injectedDraft, { force: !!force });

      // Patch _diamond_pcs onto line items if provided (reprice handler doesn't set this)
      const pcsStr = String(diamondPcs || '').trim();
      if (pcsStr) {
        const pcsArr = parseCsv(pcsStr);
        const { data: refreshed } = await axios.get(
          `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draftOrderId}.json`,
          { headers, timeout: 10000 }
        );
        const refreshedProductItems = (refreshed.draft_order.line_items || []).filter(
          item => !((item.title || '').toLowerCase().includes('discount') && parseFloat(item.price) < 0)
        );
        const patchedItems = (refreshed.draft_order.line_items || []).map(item => {
          const idx = refreshedProductItems.findIndex(pi => pi.id === item.id);
          if (idx === -1 || idx >= pcsArr.length || isNaN(pcsArr[idx])) {
            return { variant_id: item.variant_id || undefined, quantity: item.quantity, price: item.price, properties: item.properties || [], title: item.title };
          }
          const props = (item.properties || []).filter(p => p.name !== '_diamond_pcs');
          props.push({ name: '_diamond_pcs', value: String(Math.round(pcsArr[idx])) });
          return { variant_id: item.variant_id || undefined, quantity: item.quantity, price: item.price, properties: props, title: item.title };
        });
        await gqlSetDraftLineItems(draftOrderId, patchedItems, token);
      }
      // Unconditional: handleRecalculatePriceTag above moves the total whether or not the _diamond_pcs
      // patch ran.
      await recomputeCollection(draftOrderId);
      return res.json({ success: true, draftOrderId, mode: 'weights', force: !!force });

    } else {
      return res.status(400).json({ success: false, error: `Unknown mode "${mode}". Use "manual" or "weights"` });
    }
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// ─────────────────────────────────────────
// GoKwik Payment Links
// ─────────────────────────────────────────

app.post('/api/generate-payment-link', async (req, res) => {
  const { draftOrderId, draftOrderName, amount, totalAmount, customerPhone, customerName, customerEmail } = req.body;
  if (!draftOrderId || !amount || !customerPhone) {
    return res.status(400).json({ success: false, error: 'Missing: draftOrderId, amount, customerPhone' });
  }
  try {
    // Label by what is already paid across BOTH surfaces — see reconcileDepositPaid. Advisory only;
    // the authoritative stage is re-derived when the payment completes.
    const { data: existingDeposit } = await supabase
      .from('store_deposits').select('amount_paid')
      .eq('draft_order_id', draftOrderId.toString()).maybeSingle();
    const { installmentType } = await reconcileDepositPaid(draftOrderId.toString(), existingDeposit);

    const { gokwikLinkId, shortUrl, expiresAt } = await createGokwikLink({
      draftOrderId, amount, customerPhone, customerName, customerEmail
    });

    await supabase.from('payment_links').insert({
      draft_order_id:   draftOrderId.toString(),
      draft_order_name: draftOrderName || draftOrderId.toString(),
      gokwik_link_id:   gokwikLinkId,
      short_url:        shortUrl,
      amount,
      total_amount:     totalAmount || null,
      installment_type: installmentType,
      status:           'created',
      customer_phone:   customerPhone,
      expires_at:       expiresAt
    });

    const smsMessage = `Your Timanti payment link: ${shortUrl} — Amount: Rs${amount}. Valid 7 days.`;
    await sendSMS(customerPhone, smsMessage);

    if (customerEmail) {
      await sendEmail({
        to:      customerEmail,
        subject: `Timanti Payment Link — Rs${amount}`,
        html:    `<p>Please use the link below to complete your payment of Rs${amount}:</p><p><a href="${shortUrl}">${shortUrl}</a></p><p>This link is valid for 7 days.</p>`
      });
    }

    console.log(`✅ GoKwik link created for draft ${draftOrderId}: ${gokwikLinkId} (${installmentType})`);
    return res.json({ success: true, shortUrl, gokwikLinkId, installmentType });
  } catch (err) {
    const detail = err.response?.data || err.message;
    console.error('Generate payment link error:', detail);
    return res.status(500).json({ success: false, error: err.message, detail });
  }
});

app.post('/api/cancel-payment-link', async (req, res) => {
  const { gokwikLinkId } = req.body;
  if (!gokwikLinkId) return res.status(400).json({ success: false, error: 'gokwikLinkId required' });
  try {
    const result = await cancelGokwikLink(gokwikLinkId);
    await supabase.from('payment_links').update({ status: 'cancelled', updated_at: new Date().toISOString() })
      .eq('gokwik_link_id', gokwikLinkId);
    return res.json({ success: true, ...result });
  } catch (err) {
    const detail = err.response?.data || err.message;
    console.error('Cancel payment link error:', detail);
    return res.status(500).json({ success: false, error: err.message, detail });
  }
});

// Cancel by draft order ID — looks up the active link so staff don't need the GoKwik link ID
app.post('/api/cancel-active-link', async (req, res) => {
  const { draftOrderId } = req.body;
  if (!draftOrderId) return res.status(400).json({ success: false, error: 'draftOrderId required' });
  try {
    const { data: link } = await supabase
      .from('payment_links').select('gokwik_link_id, amount, installment_type')
      .eq('draft_order_id', draftOrderId.toString())
      .eq('status', 'created')
      .order('created_at', { ascending: false })
      .limit(1).maybeSingle();
    if (!link) return res.status(404).json({ success: false, error: 'No active link found for this draft' });
    const result = await cancelGokwikLink(link.gokwik_link_id);
    await supabase.from('payment_links').update({ status: 'cancelled', updated_at: new Date().toISOString() })
      .eq('gokwik_link_id', link.gokwik_link_id);
    return res.json({ success: true, cancelledLinkId: link.gokwik_link_id, ...result });
  } catch (err) {
    const detail = err.response?.data || err.message;
    console.error('Cancel active link error:', detail);
    return res.status(500).json({ success: false, error: err.message, detail });
  }
});

app.post('/api/gokwik-webhook', async (req, res) => {
  res.status(200).json({ success: true });
  // Store the raw delivery first: payload + signing are being verified before the buy plan records
  // money off this webhook. Observation only - see src/integrations/gokwik/capture.js.
  await captureGokwikWebhook(supabase, req);
  try {
    const { status, gokwik_oid, transaction_id, gateway_reference_id } = req.body;
    // merchant_reference_id is "{draftOrderId}-{timestamp}" — strip the suffix
    const draftOrderId = gokwik_oid ? gokwik_oid.toString().replace(/-\d+$/, '') : null;
    console.log(`GoKwik webhook: status=${status} oid=${gokwik_oid} draft=${draftOrderId} txn=${transaction_id}`);

    if (status === 'success') {
      // Check if this is a repair draft before touching payment_links
      try {
        const repairToken = await getShopifyToken();
        const { data: repairData } = await axios.get(
          `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draftOrderId}.json`,
          { headers: { 'X-Shopify-Access-Token': repairToken }, timeout: 10000 }
        );
        const repairDraft = repairData?.draft_order;
        if (repairDraft) {
          const repairTags = (repairDraft.tags || '').split(',').map(t => t.trim());
          if (repairTags.includes('repair-estimate-sent') || repairTags.includes('repair-estimate-ready')) {
            await handleRepairPayment(repairDraft, { transactionId: transaction_id, gatewayRef: gateway_reference_id }, getShopifyToken);
            return;
          }
        }
      } catch (repairErr) {
        console.error('Repair branch check failed, falling through to deposit flow:', repairErr.message);
      }

      const { data: link } = await supabase
        .from('payment_links').select('*')
        .eq('draft_order_id', draftOrderId)
        .eq('status', 'created')
        .order('created_at', { ascending: false })
        .limit(1).maybeSingle();

      if (!link) { console.error(`GoKwik webhook: no active link for draft ${draftOrderId}`); return; }

      await supabase.from('payment_links').update({
        status: 'success', gokwik_txn_id: transaction_id,
        utr: gateway_reference_id, updated_at: new Date().toISOString()
      }).eq('gokwik_link_id', link.gokwik_link_id);

      await handlePaymentCompletion({
        shopify_draft_id:   draftOrderId,
        draft_order_name:   link.draft_order_name || gokwik_oid.toString(),
        amount_paisa:       Math.round(link.amount * 100),
        total_amount_paisa: link.total_amount ? Math.round(link.total_amount * 100) : null,
        is_partial:         true,
        pine_ref_id:        null,
        id:                 `gk-${transaction_id}`
      }, { utr: gateway_reference_id, paymentSource: 'gokwik', paymentModeOverride: 'online_link' });
    }

    if (status === 'cancelled' || status === 'expired') {
      await supabase.from('payment_links').update({ status, updated_at: new Date().toISOString() })
        .eq('draft_order_id', draftOrderId).eq('status', 'created');
    }
  } catch (err) {
    console.error('GoKwik webhook error:', err.message);
  }
});

app.post('/api/log-cash-payment', async (req, res) => {
  const { draftOrderId, draftOrderName, amountInRupees, totalAmountInRupees, customerName, notes, paymentMode } = req.body;
  if (!draftOrderId || !amountInRupees) {
    return res.status(400).json({ success: false, error: 'Missing: draftOrderId, amountInRupees' });
  }
  try {
    const resolvedMode = paymentMode || 'cash';
    await handlePaymentCompletion({
      shopify_draft_id:   draftOrderId.toString(),
      draft_order_name:   draftOrderName || draftOrderId.toString(),
      amount_paisa:       Math.round(parseFloat(amountInRupees) * 100),
      total_amount_paisa: totalAmountInRupees ? Math.round(parseFloat(totalAmountInRupees) * 100) : null,
      is_partial:         true,
      pine_ref_id:        null,
      customer_name:      customerName || '',
      id:                 `cash-${Date.now()}`
    }, { utr: null, paymentSource: resolvedMode === 'cash' ? 'cash' : 'manual', paymentModeOverride: resolvedMode });

    return res.json({ success: true, message: 'Cash payment recorded.' });
  } catch (err) {
    console.error('Log cash payment error:', err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/send-draft-invoice', async (req, res) => {
  const { draftOrderId } = req.body;
  if (!draftOrderId) return res.status(400).json({ success: false, error: 'draftOrderId required' });
  try {
    await sendDraftOrderInvoice(draftOrderId);
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/convert-to-order', async (req, res) => {
  const { draftOrderId } = req.body;
  if (!draftOrderId) return res.status(400).json({ success: false, error: 'draftOrderId required' });
  try {
    const planBlock = await buyPlanConversionBlock(draftOrderId).catch(e => { console.error(`buy-plan conversion check: ${e.message}`); return null; });
    if (planBlock) return res.status(409).json({ success: false, error: planBlock });
    const orderId = await completeShopifyOrder(draftOrderId, null);
    if (!orderId) return res.status(500).json({ success: false, error: 'Shopify conversion failed — check logs' });
    return res.json({ success: true, orderId });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/draft-order-metafields', async (req, res) => {
  const { draftOrderId } = req.query;
  if (!draftOrderId) return res.status(400).json({ success: false, error: 'draftOrderId required' });
  try {
    const token = await getShopifyToken();
    const { data } = await axios.get(
      `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draftOrderId}/metafields.json`,
      { headers: { 'X-Shopify-Access-Token': token } }
    );
    return res.json({ success: true, metafields: data.metafields });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/draft-order-metafields', async (req, res) => {
  const { draftOrderId, fields } = req.body;
  if (!draftOrderId || !fields || typeof fields !== 'object') {
    return res.status(400).json({ success: false, error: 'draftOrderId and fields object required' });
  }
  const blankKeys = Object.entries(fields)
    .filter(([, v]) => v === null || v === undefined || String(v).trim() === '')
    .map(([k]) => k);
  if (blankKeys.length) {
    return res.status(400).json({ success: false, error: `Blank values for: ${blankKeys.join(', ')} — did 8a run first?` });
  }
  try {
    await updateDraftOrderMetafields(draftOrderId, fields);
    return res.json({ success: true });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/draft-order-line-items', async (req, res) => {
  const { draftOrderId } = req.query;
  if (!draftOrderId) return res.status(400).json({ success: false, error: 'draftOrderId required' });
  try {
    const token = await getShopifyToken();
    const { data } = await axios.get(
      `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draftOrderId}.json`,
      { headers: { 'X-Shopify-Access-Token': token } }
    );
    const { line_items, tags, name, total_price, applied_discount } = data.draft_order;

    // For product line items without a locked _gold_rate, inject the current variant rate
    // so callers (e.g. 8a) can compute thresholds. handleRecalculatePriceTag will lock it on first reprice.
    const enriched = await Promise.all(line_items.map(async (item) => {
      const hasLock = (item.properties || []).some(p => p.name === '_gold_rate');
      if (!hasLock && item.variant_id && (item.properties || []).some(p => p.name === 'Gold')) {
        try {
          const { data: varMf } = await axios.get(
            `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/variants/${item.variant_id}/metafields.json`,
            { headers: { 'X-Shopify-Access-Token': token }, timeout: 10000 }
          );
          const gRateMf = (varMf.metafields || []).find(
            m => m.namespace === 'custom' && m.key === 'gold_rate'
          );
          if (gRateMf) {
            return {
              ...item,
              properties: [...(item.properties || []), { name: '_gold_rate', value: gRateMf.value, _source: 'variant_bootstrap' }]
            };
          }
        } catch (_) {}
      }
      return item;
    }));

    return res.json({ success: true, draftOrderId, name, tags, total_price, applied_discount, line_items: enriched });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/payment-links', async (req, res) => {
  const { draftOrderId } = req.query;
  if (!draftOrderId) return res.status(400).json({ success: false, error: 'draftOrderId required' });
  const { data, error } = await supabase
    .from('payment_links').select('*')
    .eq('draft_order_id', draftOrderId.toString())
    .order('created_at', { ascending: false });
  if (error) return res.status(500).json({ success: false, error: error.message });
  return res.json({ success: true, links: data || [] });
});

// PO Ops routes live in src/modules/procurement/routes.js.
// SERIAL_DEPS comes from the serialization module — five call sites below allocate or
// cancel serials outside its routes.
const { SERIAL_DEPS } = require('./src/modules/serialization/routes');


// Price-update lock + admin/backfill routes live in src/modules/admin/routes.js.

// Reporting routes now live in src/modules/reporting/routes.js — registered below.


// ─────────────────────────────────────────
// POST /api/cn-email
// Called by Apps Script after Voucher creation. (Route name kept for back-compat; cnNumber now
// carries the VCH-YYYY-NNNN code.) Sends the voucher email via Resend.
// ─────────────────────────────────────────
app.post('/api/cn-email', async (req, res) => {
  const { customerName, customerEmail, cnNumber, creditValue, validUntil, originalOrder } = req.body;
  if (!customerEmail || !cnNumber) {
    return res.status(400).json({ error: 'customerEmail and cnNumber are required' });
  }
  try {
    await sendEmail({
      to:      customerEmail,
      cc:      withStoreCc(),   // store inbox sees every voucher it issues
      subject: `Your Timanti Voucher — Rs.${creditValue} | Code: ${cnNumber}`,
      html:    buildVoucherV2Html({ customerName, cnNumber, creditValue, validUntil, originalOrder })
    });
    console.log(`Voucher email sent → ${customerEmail} | ${cnNumber}`);
    res.json({ ok: true });
  } catch (err) {
    console.error('Voucher email error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ─────────────────────────────────────────
// POST /api/exc-email
// Called by Apps Script after an Exchange Note is applied to a new invoice.
// Confirmation only — there is no code to redeem and no expiry; the value is already deducted.
// ─────────────────────────────────────────
app.post('/api/exc-email', async (req, res) => {
  const { customerName, customerEmail, excNumber, excValue, oldOrder, newOrder } = req.body;
  if (!customerEmail || !excNumber) {
    return res.status(400).json({ error: 'customerEmail and excNumber are required' });
  }
  try {
    await sendEmail({
      to:      customerEmail,
      cc:      withStoreCc(),   // store inbox sees every exchange note it applies
      subject: `Your Timanti Exchange Note — Rs.${excValue} applied | ${excNumber}`,
      html:    buildExchangeNoteV2Html({ excNumber, excValue, oldOrder, newOrder })
    });
    console.log(`EXC email sent → ${customerEmail} | ${excNumber}`);
    res.json({ ok: true });
  } catch (err) {
    console.error('EXC email error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Resolves a draft-order reference to a numeric id. Accepts a numeric id (passed through) or a
// draft name like "#D123" / "D123" / "d123" (REST draft_orders can't filter by name, so we scan).
//
// Matching is EXACT but NORMALISED — case-insensitive, tolerant of a missing/extra "#" and of stray
// spaces. GraphQL's `name:` search is fuzzy and unreliable with "#" (it matched "#D1" for "#D139"),
// so we compare ourselves; but a literal `===` was too strict the other way — staff type "d186",
// Shopify stores "#D186", and the apply died as `draft "d186" not found` with nothing else logged.
//
// Scans OPEN first, then INVOICE_SENT: a draft whose invoice has already been emailed is still a
// draft and is a legitimate target for an exchange note / voucher. Only `completed` (already a real
// order) is excluded — credits must be applied before conversion.
async function resolveDraftId(ref, token) {
  const raw = String(ref || '').trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) return raw;
  const norm = (s) => String(s || '').replace(/\s+/g, '').replace(/^#/, '').toUpperCase();
  const want = norm(raw);
  if (!want) return null;
  const headers = { 'X-Shopify-Access-Token': token };
  for (const status of ['open', 'invoice_sent']) {
    let url = `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders.json?limit=250&status=${status}`;
    while (url) {
      const resp = await axios.get(url, { headers, timeout: 30000 });
      const node = (resp.data.draft_orders || []).find(d => norm(d.name) === want);
      if (node) return String(node.id).split('/').pop();
      const link = resp.headers['link'] || '';
      const m = link.match(/<([^>]*page_info=[^>&"]+[^>]*)>;\s*rel="next"/);
      url = m ? m[1] : null;
    }
  }
  return null;
}

// Maps a Shopify REST draft line item back to the gqlSetDraftLineItems input shape (verbatim
// pass-through — preserves custom prices, titles, and properties on re-send).
function draftLineToInput(li) {
  return {
    variant_id:        li.variant_id || undefined,
    title:             li.title,
    quantity:          li.quantity,
    price:             li.price,
    taxable:           li.taxable,
    requires_shipping: li.requires_shipping,
    properties:        (li.properties || []).map(p => ({ name: p.name, value: p.value })),
  };
}

// ─────────────────────────────────────────
// POST /api/exc-redeem
// Applies an Exchange Note as a POST-tax adjustment on a new draft order, stored in the
// custom.exchange_note_value metafield (Shopify rejects negative line items). Also writes
// custom.amount_to_be_collected = draft total − all post-tax adjustments (exchange_note_value +
// voucher_value + old_gold_value). The invoice template reads these and deducts after GST. The
// EXC value was already minted at /api/serial/allocate. Linkage (old order) lives in tags. Body:
//   { newDraftRef, excNumber, excValue, oldOrderNumber?, customerName? }
//   newDraftRef = numeric draft id OR a draft name like "#D123".
// NOTE: keying amount_to_be_collected INTO amount_paid/amount_pending is a separate consolidated step.
// ─────────────────────────────────────────
app.post('/api/exc-redeem', async (req, res) => {
  const { newDraftRef, excNumber, excValue, oldOrderNumber } = req.body || {};
  const value = parseFloat(excValue);
  if (!newDraftRef || !excNumber || !(value > 0)) {
    return res.status(400).json({ success: false, error: 'newDraftRef, excNumber and excValue>0 are required' });
  }
  try {
    const token = await getShopifyToken();
    const newDraftId = await resolveDraftId(newDraftRef, token);
    if (!newDraftId) return res.status(404).json({ success: false, error: `draft "${newDraftRef}" not found` });
    // 1. Fetch the draft (for tags) and its metafields (for idempotency).
    const headers = { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' };
    const [{ data }, { data: mfData }] = await Promise.all([
      axios.get(`${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${newDraftId}.json`, { headers, timeout: 10000 }),
      axios.get(`${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${newDraftId}/metafields.json`, { headers, timeout: 10000 }),
    ]);
    const draft = data.draft_order;
    if (!draft) return res.status(404).json({ success: false, error: `draft ${newDraftId} not found` });

    // Set when this apply displaced another note off the draft, so the caller can log the swap
    // instead of silently showing one note where two were raised.
    let displacedCode = null;

    // 2. Idempotency: bail if the exchange-note metafield is already set (Apps Script retry-safe).
    // Code-AWARE idempotency. Testing exchange_note_value alone was blind to WHICH note is on the
    // draft: sending EXC-B to a draft already holding EXC-A returned success, so the caller logged
    // B as applied and moved on while B was never deducted and its serial was already burnt at
    // allocate time — a silent write-off of the whole note value.
    // Prefer the metafield over the tag — tags are strippable and don't survive conversion.
    const excCodeMf = (mfData.metafields || []).find(m => m.namespace === 'custom' && m.key === 'exchange_note_code');
    const appliedExcTag = (excCodeMf ? String(excCodeMf.value || '').trim() : '') ||
      (draft.tags || '').split(',').map(t => t.trim())
        .map(t => /^exc-num:/i.test(t) ? t.slice(t.indexOf(':') + 1).trim() : null).find(Boolean);
    const alreadySet = (mfData.metafields || []).some(m =>
      m.namespace === 'custom' && m.key === 'exchange_note_value' && parseFloat(m.value) > 0);
    if (alreadySet) {
      if (appliedExcTag && appliedExcTag.toUpperCase() !== String(excNumber).toUpperCase()) {
        // Latest-one-wins: release the note already on the draft and continue with this one.
        try {
          await stripInstrumentFromDraft(newDraftId, 'exchange_note', token);
          await creditInstruments.reopen(supabase, { instrumentType: 'exchange_note', serialCode: appliedExcTag });
          displacedCode = appliedExcTag;
          console.log(`[exc-redeem] swapped ${appliedExcTag} → ${excNumber} on draft ${newDraftId}; ${appliedExcTag} reopened`);
        } catch (e) {
          console.error(`[exc-redeem] swap-out ${appliedExcTag}:`, e.message);
          return res.status(409).json({ success: false, draftId: newDraftId,
            error: `draft holds ${appliedExcTag} and it could not be released — ${excNumber} not applied` });
        }
      } else {
        return res.json({ success: true, alreadyApplied: true, draftId: newDraftId, excNumber });
      }
    }

    // 3. Write the post-tax adjustment as a metafield (NOT a line item — Shopify rejects negative
    //    lines), plus amount_to_be_collected = total − all post-tax adjustments (net to collect).
    const mfVal = (key) => {
      const m = (mfData.metafields || []).find(x => x.namespace === 'custom' && x.key === key);
      return m ? Math.abs(parseFloat(m.value) || 0) : 0;
    };
    const adjustments = Math.abs(value) + mfVal('voucher_value') + mfVal('old_gold_value') + mfVal('advance');
    const netToCollect = Math.max(0, parseFloat(draft.total_price || 0) - adjustments).toFixed(2);
    await updateDraftOrderMetafields(newDraftId, {
      exchange_note_code:     String(excNumber),
      exchange_note_value:    Math.abs(value).toFixed(2),
      amount_to_be_collected: netToCollect,
    });

    // 4. Linkage stays in tags (no metafield bloat): exc-applied, exc-num, exc-original (old order).
    const newTags = (draft.tags || '').split(',').map(t => t.trim()).filter(Boolean)
      .concat(['exc-applied', `exc-num:${excNumber}`, ...(oldOrderNumber ? [`exc-original:${oldOrderNumber}`] : [])]);
    await axios.put(
      `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${newDraftId}.json`,
      { draft_order: { id: newDraftId, tags: [...new Set(newTags)].join(', ') } },
      { headers, timeout: 10000 }
    );

    // NOTE: the serial was already minted at /api/serial/allocate — do NOT mint again here.
    // Record the exchange note in the credit-instrument ledger (issue + immediate redemption).
    try {
      await creditInstruments.upsertIssued(supabase, {
        instrumentType: 'exchange_note', serialCode: excNumber, value: Math.abs(value),
        customerName: req.body.customerName, sourceOrderName: oldOrderNumber || null,
      });
      await creditInstruments.apply(supabase, {
        instrumentType: 'exchange_note', serialCode: excNumber, targetDraftId: newDraftId, value: Math.abs(value),
      });
    } catch (e) { console.error('[ledger] exc-redeem:', e.message); }
    // The inline seed above moved amount_to_be_collected only. The balance and the payment status are
    // just as wrong now, and staff read all three — so recompute the set before answering.
    await recomputeCollection(newDraftId);
    return res.json({ success: true, draftId: newDraftId, excNumber, deducted: Math.abs(value).toFixed(2), displaced: displacedCode });
  } catch (err) {
    console.error('exc-redeem error:', err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// ─────────────────────────────────────────
// POST /api/exc-void
// Removes an Exchange Note line from a (still-draft) order and cancels its ledger serial.
// Body: { newDraftId, excNumber }. Refuses (409) if the draft has already converted to an order.
// ─────────────────────────────────────────
app.post('/api/exc-void', async (req, res) => {
  const { newDraftId, excNumber, hardVoid } = req.body || {};
  if (!newDraftId || !excNumber) {
    return res.status(400).json({ success: false, error: 'newDraftId and excNumber are required' });
  }
  try {
    const token = await getShopifyToken();
    const headers = { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' };
    const [{ data }, { data: mfData }] = await Promise.all([
      axios.get(`${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${newDraftId}.json`, { headers, timeout: 10000 }),
      axios.get(`${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${newDraftId}/metafields.json`, { headers, timeout: 10000 }),
    ]);
    const draft = data.draft_order;
    if (!draft) return res.status(404).json({ success: false, error: `draft ${newDraftId} not found` });
    if (draft.status === 'completed' || draft.order_id) {
      return res.status(409).json({ success: false, error: 'draft already completed — edit the order manually' });
    }

    // Delete the exchange-note metafield, recompute net-to-collect, and strip the exc-* tags.
    // Clear the code with the value — a stale exchange_note_code would make the code-aware apply
    // guard refuse the next note for one the draft no longer carries.
    for (const k of ['exchange_note_value', 'exchange_note_code']) {
      const m = (mfData.metafields || []).find(x => x.namespace === 'custom' && x.key === k);
      if (m) await axios.delete(`${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/metafields/${m.id}.json`, { headers, timeout: 10000 });
    }
    const mfVal = (key) => {
      const m = (mfData.metafields || []).find(x => x.namespace === 'custom' && x.key === key);
      return m ? Math.abs(parseFloat(m.value) || 0) : 0;
    };
    // exchange_note_value is being removed; net-to-collect = total − remaining adjustments.
    const remaining   = mfVal('voucher_value') + mfVal('old_gold_value');
    const netToCollect = Math.max(0, parseFloat(draft.total_price || 0) - remaining).toFixed(2);
    await updateDraftOrderMetafields(newDraftId, { amount_to_be_collected: netToCollect });

    const tags = (draft.tags || '').split(',').map(t => t.trim())
      .filter(t => t && t !== 'exc-applied' && !t.startsWith('exc-num:') && !t.startsWith('exc-original:')).join(', ');
    await axios.put(
      `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${newDraftId}.json`,
      { draft_order: { id: newDraftId, tags } },
      { headers, timeout: 10000 }
    );

    // Voiding a note RAISES what there is to collect, so this is the direction that strands a document
    // on "fully paid" with money outstanding. Recompute all three here, ahead of both return paths
    // below, rather than seeding the net alone.
    await recomputeCollection(newDraftId);

    // Cancel the ledger serial by its full code (resource_id). seq is no longer unique now that the
    // exchange_note counter resets per FY, so EXC-27-0001 must be matched whole, not by seq alone.
    // Default = FREE the note (reopen to 'open', keep serial). hardVoid:true = TRUE void (retire the serial
    // counter + void the ledger) — rare, only to cancel a note that must never exist.
    if (!hardVoid) {
      try { await creditInstruments.reopen(supabase, { instrumentType: 'exchange_note', serialCode: excNumber }); }
      catch (e) { console.error('[ledger] exc-reopen:', e.message); }
      return res.json({ success: true, draftId: newDraftId, excNumber, freed: true });
    }
    const cancelled = await serialization.cancelSerial(SERIAL_DEPS(), { docType: 'exchange_note', resourceId: String(excNumber) });
    try { await creditInstruments.voidInstrument(supabase, { instrumentType: 'exchange_note', serialCode: excNumber }); }
    catch (e) { console.error('[ledger] exc-void:', e.message); }
    return res.json({ success: true, draftId: newDraftId, excNumber, serialCancelled: !!cancelled });
  } catch (err) {
    console.error('exc-void error:', err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// ─────────────────────────────────────────
// POST /api/voucher-redeem
// OFFLINE voucher redemption. A voucher is a Shopify discount CODE for ONLINE self-redeem, but when
// staff apply it at the counter we record it as a POST-tax metafield (custom.voucher_value) on the new
// draft — exactly like an Exchange Note — so the draft total stays FULL and syncAmountToCollect nets it.
// Staff must NOT also apply the discount code to the draft (that path is pre-tax and would double-count).
// Body: { newDraftRef, vchNumber, vchValue, oldOrderNumber?, customerName? }. Idempotent on voucher_value.
// The VCH serial was already minted at /api/serial/allocate. Linkage lives in tags.
// ─────────────────────────────────────────
app.post('/api/voucher-redeem', async (req, res) => {
  const { newDraftRef, vchNumber, vchValue, oldOrderNumber } = req.body || {};
  const value = parseFloat(vchValue);
  if (!newDraftRef || !vchNumber || !(value > 0)) {
    return res.status(400).json({ success: false, error: 'newDraftRef, vchNumber and vchValue>0 are required' });
  }
  try {
    const token = await getShopifyToken();
    const newDraftId = await resolveDraftId(newDraftRef, token);
    if (!newDraftId) return res.status(404).json({ success: false, error: `draft "${newDraftRef}" not found` });
    const headers = { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' };
    const [{ data }, { data: mfData }] = await Promise.all([
      axios.get(`${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${newDraftId}.json`, { headers, timeout: 10000 }),
      axios.get(`${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${newDraftId}/metafields.json`, { headers, timeout: 10000 }),
    ]);
    const draft = data.draft_order;
    if (!draft) return res.status(404).json({ success: false, error: `draft ${newDraftId} not found` });

    // Set when this apply displaced another voucher off the draft, so the caller can log the swap
    // instead of silently showing one voucher where two were raised.
    let displacedCode = null;

    // Idempotency, code-AWARE — mirrors the guard in handleApplyVoucherTag. A blind `voucher_value > 0`
    // test is blind to WHICH voucher sits on the draft: re-posting a DIFFERENT code returned success
    // while the metafield still held the first voucher's value, so the draft claimed a voucher it had
    // never deducted and the second one stayed 'open' in the ledger. Same code → idempotent no-op (the
    // Apps Script may retry). Different code → refuse and name the incumbent. Read the code from the
    // METAFIELD first (it survives draft→order conversion); fall back to the tag for older drafts.
    const mfStr = (key) => {
      const m = (mfData.metafields || []).find(x => x.namespace === 'custom' && x.key === key);
      return m ? String(m.value || '').trim() : '';
    };
    if ((mfData.metafields || []).some(m => m.namespace === 'custom' && m.key === 'voucher_value' && parseFloat(m.value) > 0)) {
      const appliedCode = mfStr('voucher_code') ||
        (draft.tags || '').split(',').map(t => t.trim())
          .map(t => /^vch-num:/i.test(t) ? t.slice(t.indexOf(':') + 1).trim() : null).find(Boolean) || '';
      if (!appliedCode || appliedCode.toUpperCase() === String(vchNumber).trim().toUpperCase()) {
        return res.json({ success: true, alreadyApplied: true, draftId: newDraftId, vchNumber });
      }
      // LATEST-ONE-WINS, the same rule /api/exc-redeem applies to exchange notes. This used to 409
      // and tell staff to "remove that one first", which is the asymmetry that let a draft end up
      // holding two instruments: an exchange note landing on an occupied draft swapped cleanly,
      // a voucher was refused, and the refusal happened AFTER the serial had already been minted at
      // /api/serial/allocate — so the number was burnt on a document that never applied. That is
      // what VCH27-KAHSR-0002 is: issued, serial spent, never deducted.
      //
      // Release the incumbent and continue. The strip clears its metafields, tags and net, and
      // reopen() puts it back to 'open' so it is spendable again rather than stranded as 'applied'
      // on a draft it is no longer on.
      try {
        await stripInstrumentFromDraft(newDraftId, 'voucher', token);
        await creditInstruments.reopen(supabase, { instrumentType: 'voucher', serialCode: appliedCode });
        displacedCode = appliedCode;
        console.log(`[voucher-redeem] swapped ${appliedCode} → ${vchNumber} on draft ${newDraftId}; ${appliedCode} reopened`);
      } catch (e) {
        // Only refuse if the release FAILED — proceeding would leave the draft holding one voucher's
        // value under another's code.
        console.error(`[voucher-redeem] swap-out ${appliedCode}:`, e.message);
        return res.status(409).json({ success: false, draftId: newDraftId,
          error: `draft holds ${appliedCode} and it could not be released — ${vchNumber} not applied` });
      }
    }

    // Validity + single-use gate against the ledger. If the voucher was recorded at issue, enforce it's
    // still open and unexpired; a redemption on a DIFFERENT draft is rejected (single-use). No ledger
    // row (legacy / issue-hook not wired) → can't verify → allow.
    let inst = null;
    try {
      inst = await creditInstruments.getBySerial(supabase, { instrumentType: 'voucher', serialCode: vchNumber });
      if (inst) {
        const expired = inst.expires_at && new Date(inst.expires_at).getTime() < Date.now();
        if (inst.status === 'voided')
          return res.status(409).json({ success: false, error: `voucher ${vchNumber} was voided` });
        if (inst.status === 'expired' || (inst.status === 'open' && expired))
          return res.status(409).json({ success: false, error: `voucher ${vchNumber} expired` });
        if (inst.status === 'redeemed' && String(inst.target_draft_id || '') !== String(newDraftId))
          return res.status(409).json({ success: false, error: `voucher ${vchNumber} already redeemed on ${inst.target_order_name || inst.target_draft_id || 'another order'}` });
        // Applied to a DIFFERENT draft → latest-one-wins, the same rule the admin tag path follows:
        // strip it off that draft (metafields + tags + net recompute) so it can never be live on two
        // drafts at once. The apply() below re-points the ledger row at this draft. A voucher is only
        // untouchable once REDEEMED (draft converted), which the check above already rejects.
        if (inst.status === 'applied' && inst.target_draft_id && String(inst.target_draft_id) !== String(newDraftId)) {
          try { await stripInstrumentFromDraft(inst.target_draft_id, 'voucher', token); }
          catch (e) { console.error(`[voucher-redeem] strip prior draft ${inst.target_draft_id}:`, e.message); }
        }
      }
    } catch (e) { console.error('[voucher-redeem] ledger check:', e.message); }

    const mfVal = (key) => {
      const m = (mfData.metafields || []).find(x => x.namespace === 'custom' && x.key === key);
      return m ? Math.abs(parseFloat(m.value) || 0) : 0;
    };
    // Inline net (metafield writes don't fire the draft webhook, so seed it here like exc-redeem;
    // syncAmountToCollect re-derives the canonical value — incl. advance — on the next draft edit).
    const adjustments  = Math.abs(value) + mfVal('exchange_note_value') + mfVal('old_gold_value');
    const netToCollect = Math.max(0, parseFloat(draft.total_price || 0) - adjustments).toFixed(2);
    // voucher_code rides alongside the value (same as the admin tag path) so the applied instrument is
    // identifiable from the metafields alone: the admin app renders it, the code-aware guard above
    // reads it, and unlike a tag it survives draft→order conversion so invoices can print it.
    await updateDraftOrderMetafields(newDraftId, {
      voucher_code:           String(vchNumber).trim(),
      voucher_value:          Math.abs(value).toFixed(2),
      amount_to_be_collected: netToCollect,
    });

    // `draft` was read BEFORE any swap-out above, so its tags still carry the displaced voucher's
    // vch-num. Drop every voucher tag before adding this one's, or the draft ends up holding two
    // vch-num tags — and conversion redeems whichever comes first (#D317 held 0003 AND 0004).
    const newTags = (draft.tags || '').split(',').map(t => t.trim())
      .filter(t => t && t !== 'vch-applied' && !/^vch-num:/i.test(t) && !/^vch-original:/i.test(t))
      .concat(['vch-applied', `vch-num:${vchNumber}`, ...(oldOrderNumber ? [`vch-original:${oldOrderNumber}`] : [])]);
    await axios.put(
      `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${newDraftId}.json`,
      { draft_order: { id: newDraftId, tags: [...new Set(newTags)].join(', ') } },
      { headers, timeout: 10000 }
    );
    try {
      await creditInstruments.apply(supabase, {
        instrumentType: 'voucher', serialCode: vchNumber, targetDraftId: newDraftId, value: Math.abs(value),
      });
    } catch (e) { console.error('[ledger] voucher-redeem:', e.message); }
    // The seed above wrote amount_to_be_collected and nothing else — which is how a draft can show the
    // voucher correctly deducted while still reading "fully paid". Recompute the whole set.
    await recomputeCollection(newDraftId);
    // The online discount code is NOT deleted here. Applying a voucher to a draft is a reservation,
    // not a redemption: the draft may never be billed and the customer may check out online instead.
    // Deleting it at apply time (f160eb6, Jul 2026) is what left VCH27-KAHSR-0003 and 0004 with no
    // discount on 17 Nov. The code lives until the voucher is actually spent:
    //   • billed in store  → deleted at draft conversion (the draft-completed handler)
    //   • used online      → Shopify's usage_limit spends it; freezeOnlineVoucher strips any draft
    //   • voided           → deleted by the void
    return res.json({ success: true, draftId: newDraftId, vchNumber, deducted: Math.abs(value).toFixed(2),
                      onlineCodeKilled: false, onlineCodeLive: !!(inst && inst.price_rule_id),
                      displaced: displacedCode });
  } catch (err) {
    console.error('voucher-redeem error:', err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// ─────────────────────────────────────────
// POST /api/voucher-void
// Removes an offline voucher adjustment from a (still-draft) order. Always clears the metafield, tags,
// and recomputes net-to-collect. Then, per intent:
//   • default (TRUE VOID)  — retire the serial counter + void the ledger row. Use for a mis-issued
//     voucher that must never be usable again (kept as an auditable issued→voided event).
//   • free:true (FREE)     — reopen the ledger row to 'open' (available + re-addable) and KEEP the serial.
//     Use when it was simply added to the wrong draft and should return to the pool.
// Body: { newDraftId, vchNumber, free? }. Refuses (409) if the draft already converted (a redeemed
// voucher can't be freed/voided by editing a draft). Does NOT delete the Shopify discount code.
// ─────────────────────────────────────────
app.post('/api/voucher-void', async (req, res) => {
  const { newDraftId, vchNumber, hardVoid } = req.body || {};
  if (!newDraftId || !vchNumber) {
    return res.status(400).json({ success: false, error: 'newDraftId and vchNumber are required' });
  }
  try {
    const token = await getShopifyToken();
    const headers = { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' };
    const [{ data }, { data: mfData }] = await Promise.all([
      axios.get(`${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${newDraftId}.json`, { headers, timeout: 10000 }),
      axios.get(`${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${newDraftId}/metafields.json`, { headers, timeout: 10000 }),
    ]);
    const draft = data.draft_order;
    if (!draft) return res.status(404).json({ success: false, error: `draft ${newDraftId} not found` });
    if (draft.status === 'completed' || draft.order_id) {
      return res.status(409).json({ success: false, error: 'draft already completed — edit the order manually' });
    }

    // Clear the code with the value (see the exc-void counterpart for why a stale code is harmful).
    for (const k of ['voucher_value', 'voucher_code']) {
      const m = (mfData.metafields || []).find(x => x.namespace === 'custom' && x.key === k);
      if (m) await axios.delete(`${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/metafields/${m.id}.json`, { headers, timeout: 10000 });
    }
    const mfVal = (key) => {
      const m = (mfData.metafields || []).find(x => x.namespace === 'custom' && x.key === key);
      return m ? Math.abs(parseFloat(m.value) || 0) : 0;
    };
    const remaining    = mfVal('exchange_note_value') + mfVal('old_gold_value');
    const netToCollect = Math.max(0, parseFloat(draft.total_price || 0) - remaining).toFixed(2);
    await updateDraftOrderMetafields(newDraftId, { amount_to_be_collected: netToCollect });

    const tags = (draft.tags || '').split(',').map(t => t.trim())
      .filter(t => t && t !== 'vch-applied' && !t.startsWith('vch-num:') && !t.startsWith('vch-original:')).join(', ');
    await axios.put(
      `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${newDraftId}.json`,
      { draft_order: { id: newDraftId, tags } },
      { headers, timeout: 10000 }
    );

    // Removing a voucher RAISES what there is to collect — the direction that leaves a document
    // claiming to be settled. Ahead of both return paths below, same as exc-void.
    await recomputeCollection(newDraftId);

    // Default = FREE the voucher (reopen to 'open', keep serial — available + re-addable). hardVoid:true =
    // TRUE void (retire the serial counter + void the ledger) — rare, only to cancel a credit that must
    // never exist (issued in error / refunded another way / fraud).
    if (!hardVoid) {
      try { await creditInstruments.reopen(supabase, { instrumentType: 'voucher', serialCode: vchNumber }); }
      catch (e) { console.error('[ledger] voucher-reopen:', e.message); }
      return res.json({ success: true, draftId: newDraftId, vchNumber, freed: true });
    }
    const cancelled = await serialization.cancelSerial(SERIAL_DEPS(), { docType: 'voucher', resourceId: String(vchNumber) });
    try { await creditInstruments.voidInstrument(supabase, { instrumentType: 'voucher', serialCode: vchNumber }); }
    catch (e) { console.error('[ledger] voucher-void:', e.message); }
    return res.json({ success: true, draftId: newDraftId, vchNumber, serialCancelled: !!cancelled });
  } catch (err) {
    console.error('voucher-void error:', err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// ─────────────────────────────────────────
// Credit-instrument ledger — issue / open-lookup / reconciliation
// ─────────────────────────────────────────

// POST /api/credit-instrument/issue — record an issued instrument (called by the voucher Apps Script
// at creation, and by the log-backfill). Idempotent. Body: { instrumentType, serialCode, value,
// customerId?, customerName?, sourceOrderId?, sourceOrderName?, stateCode?, expiresAt?, status?,
// targetOrderName? }. status='redeemed'|'voided' lets the backfill replay historical states.
app.post('/api/credit-instrument/issue', async (req, res) => {
  const b = req.body || {};
  if (!b.instrumentType || !b.serialCode || !(parseFloat(b.value) > 0)) {
    return res.status(400).json({ success: false, error: 'instrumentType, serialCode and value>0 are required' });
  }
  try {
    await creditInstruments.upsertIssued(supabase, {
      instrumentType: b.instrumentType, serialCode: b.serialCode, value: parseFloat(b.value),
      customerId: b.customerId, customerName: b.customerName,
      sourceOrderId: b.sourceOrderId, sourceOrderName: b.sourceOrderName,
      stateCode: b.stateCode, expiresAt: b.expiresAt, priceRuleId: b.priceRuleId,
    });
    if (b.status === 'redeemed') await creditInstruments.redeem(supabase, { instrumentType: b.instrumentType, serialCode: b.serialCode, targetOrderName: b.targetOrderName, value: parseFloat(b.value) });
    if (b.status === 'voided')   await creditInstruments.voidInstrument(supabase, { instrumentType: b.instrumentType, serialCode: b.serialCode });
    // A new voucher code must be allowed to sit beside a loyalty code on the cart. Fire-and-forget.
    if (config.loyalty.enabled && b.instrumentType === 'voucher' && !b.status) {
      require('./src/modules/loyalty/routes').allowVoucherWithLoyalty(b.serialCode)
        .catch(e => console.error(`[loyalty] voucher ${b.serialCode} combine setting:`, e.message));
    }
    return res.json({ success: true, serialCode: b.serialCode });
  } catch (err) {
    console.error('credit-instrument/issue error:', err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
});


// GET /api/credit-instrument/open?customerId=&type= — open instruments for a customer (drives the
// offline "pick a voucher" dropdown). type defaults to voucher.
app.get('/api/credit-instrument/open', async (req, res) => {
  try {
    const rows = await creditInstruments.listOpenForCustomer(supabase, {
      customerId: req.query.customerId, instrumentType: req.query.type || 'voucher',
    });
    return res.json({ success: true, count: rows.length, rows });
  } catch (err) {
    console.error('credit-instrument/open error:', err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// GET /api/recon-ledger?view=detail|summary|outstanding|tieout&type=&from=&to=&format=json|csv
// The joinable reconciliation report over credit_instruments. (Distinct from the ad-hoc /api/recon
// CSV tool.) detail: EVERY instrument, one row, with its state + both order refs (issued-against /
// redeemed-against). state 'applied' = reserved on a draft (pending); 'redeemed' = draft converted to
// an order (true redemption). summary: issued = redeemed + applied + outstanding + voided + expired
// + refunded. `refunded` is terminal and is NOT an outstanding credit — money that has already gone
// back is the opposite of a liability, so it gets its own bucket rather than falling into that one.
// outstanding: the open-credit liability register. tieout: redeemed instruments and their target order.
// ─────────────────────────────────────────
// GET /api/adjustment-report?from=YYYY-MM-DD&to=YYYY-MM-DD&format=json|csv
// Per-order SALES breakdown over a date range, read live off orders + their frozen custom metafields
// (gross · discount · voucher · exchange · old-gold · advance · net-to-collect · paid). Complements the
// credit-instrument /api/recon-ledger (that tracks each credit's lifecycle; this shows what was sold and
// what adjusted it). Uses GraphQL to pull orders + metafields in pages (efficient, low store volume).
// ─────────────────────────────────────────
// WITHOUT a sync-payment tag / webhook (metafield saves don't fire the draft webhook). Idempotent.
app.post('/api/recompute-payment', async (req, res) => {
  const { draftOrderId, orderId } = req.body || {};
  if (!draftOrderId && !orderId) {
    return res.status(400).json({ success: false, error: 'draftOrderId or orderId is required' });
  }
  try {
    const token = await getShopifyToken();
    // Refunds first, for the same reason the webhook chain runs refund-sync before payment-sync:
    // amount_refunded has to be on the document before the balance is derived from it. Forcing the
    // tag on makes this the by-hand equivalent of the panel save, which is what the endpoint is for.
    if (draftOrderId) {
      const { data: d } = await axios.get(
        `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draftOrderId}.json`,
        { headers: { 'X-Shopify-Access-Token': token }, timeout: 10000 });
      const draft = d?.draft_order;
      if (draft) {
        const tags = (draft.tags || '').split(',').map(t => t.trim()).filter(Boolean);
        if (!tags.some(t => t.toLowerCase() === 'sync-refund')) tags.push('sync-refund');
        await handleRefundSync({ ...draft, tags: tags.join(', ') }, 'draft_orders');
        // Re-derive the NET as well, not just the balance on top of it. This is the repair endpoint —
        // the thing staff reach for when a document's figures are visibly wrong — and the most common
        // way for that to happen is a stale amount_to_be_collected, which applyPaymentTags* cannot
        // fix: it consumes that field, it does not compute it. Without this, the one tool meant to
        // rescue a draft stranded on "fully paid" would faithfully re-derive the balance from the same
        // wrong net and report success.
        await syncAmountToCollect(draft);
      }
    } else {
      const { data: o } = await axios.get(
        `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/orders/${orderId}.json`,
        { headers: { 'X-Shopify-Access-Token': token }, timeout: 10000 });
      const order = o?.order;
      if (order) {
        const tags = (order.tags || '').split(',').map(t => t.trim()).filter(Boolean);
        if (!tags.some(t => t.toLowerCase() === 'sync-refund')) tags.push('sync-refund');
        await handleRefundSync({ ...order, tags: tags.join(', ') }, 'orders');
      }
    }
    const applied = draftOrderId
      ? await applyPaymentTagsToDraftOrder(String(draftOrderId), token)
      : await applyPaymentTagsToOrder(String(orderId), token);
    return res.json({ success: true, applied: !!applied });
  } catch (err) {
    console.error('recompute-payment error:', err.message);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// ── Module registration ─────────────────────────────────────────────────────
// Each domain module owns its own routes and exposes a single register(app, ctx).
// ctx carries the shared primitives so modules never reach for process.env themselves.
// handleRecalculatePriceTag is injected because procurement's reprice-from-sheet route
// re-runs the pricing engine, which has not been extracted yet. Passing it through ctx keeps
// the dependency pointing the right way — no module requires this bootstrap file.
// applyPaymentTags* are injected for the same reason as handleRecalculatePriceTag: the admin
// backfills replay the live payment-tag logic, which has not been extracted yet.
const ctx = {
  config, supabase, getShopifyToken, log,
  // An online voucher redemption must pull the voucher off any draft still holding it.
  stripInstrumentFromDraft,
  handleRecalculatePriceTag,
  applyPaymentTagsToOrder, applyPaymentTagsToDraftOrder,
  // Also still here, for the same reason: the metafield copy runs on the live conversion path
  // below, and the admin backfill replays it; the PO sheet reprice re-writes line items through
  // the same GraphQL helper the pricing engine uses. Both are injected rather than referenced
  // by bare name from inside a module — that is what silently broke the serial mint.
  copyDraftMetafieldsToOrder, gqlSetDraftLineItems,
  // Injected for the same reason: procurement's reprice-from-sheet rewrites line items, which moves
  // the total, and the collection figures have to move with it in that same request rather than being
  // left to the webhook.
  recomputeCollection,
  // What happens once money is confirmed — deposits, tags, invoice, emails. Pine calls it from
  // five places (the poller, check-status, and both callbacks). It is payment logic rather than
  // terminal logic, so it stays here and is injected; that is what keeps the Pine module liftable
  // into the admin actions app later without dragging the bootstrap along with it.
  handlePaymentCompletion,
  // procurement owns the draft_orders/delete branch. A fully refunded draft is normally deleted, and
  // the refund ledger row has to survive that — this lets the delete hook mark the document gone
  // without touching the refund itself.
  handleDraftDeletedRefunds,
  // Same hook, for CAD advances: a deleted draft closes the advance as 'deleted' so it stops
  // counting as outstanding while the record of the money survives.
  handleAdvanceDraftDeleted, handleOrderAdvanceRefund,
  // ...and the orders/* branch, which is the only webhook this app receives for orders. Refunds can
  // be recorded on a converted order as well as a draft, and the panel adds the same trigger tags
  // there, so they have to be consumed on that side too. Bound to the order resource here so the
  // procurement module never has to know the resource vocabulary.
  handleOrderRefundSync:  (order) => handleRefundSync(order, 'orders'),
  handleOrderRefundEmail: (order) => handleRefundEmailTag(order, 'orders'),
  // The Delivery challan admin action (src/modules/challan) prices and numbers a draft directly,
  // through the same engine the make-memo-custom tag uses.
  challan: { enabled: SERIAL_MEMO_TRANSFER, computeChallanReprice, applyChallanReprice },
};

registerRepairRoutes(app, getShopifyToken);
pine.register(app, ctx);
require('./src/modules/reporting/routes').register(app, ctx);
require('./src/modules/serialization/routes').register(app, ctx);
require('./src/modules/challan/routes').register(app, ctx);
require('./src/modules/old-gold/routes').register(app, ctx);
require('./src/modules/payments/partial_refund').register(app, ctx);
require('./src/modules/procurement/routes').register(app, ctx);
const admin = require('./src/modules/admin/routes');
admin.register(app, ctx);
require('./src/modules/admin/version').register(app);
require('./src/modules/admin/metafield-explorer').register(app);

// Staff catalog lookbook. Registered last because it is the only page gated by a password
// rather than a per-URL secret; nothing else in this file depends on it.
const lookbook = require('./src/modules/lookbook/routes');
lookbook.register(app);

// Loyalty programme: storefront proxy, staff preview, operator endpoints. src/modules/loyalty.
require('./src/modules/loyalty/routes').register(app, ctx);
require('./src/modules/payments/buy-plan/routes').register(app, ctx);
// Savings plan: every route answers 503 until SAVINGS_PLAN_ENABLED is on (config.savingsPlan).
require('./src/modules/payments/savings-plan/routes').register(app, ctx);

// ─────────────────────────────────────────
// Start
// ─────────────────────────────────────────

const PORT = process.env.PORT || 8080;
app.listen(PORT, async () => {
  console.log(`\n🚀 Timanti Middleware on port ${PORT}`);
  console.log(`⚙️  AUTO_PUSH=${AUTO_PUSH_TO_TERMINAL} | AUTO_CONVERT=${AUTO_CONVERT_DRAFT_TO_ORDER} | AUTO_INVOICE=${AUTO_SEND_DRAFT_INVOICE} | PINE_MODE=${process.env.PINE_PAYMENT_MODE || 'integer'}`);
  console.log('  GET  /api/test-db');
  console.log('  GET  /api/draft-orders');
  console.log('  POST /api/push-to-terminal');
  console.log('  POST /api/shopify-draft-created');
  console.log('  POST /api/check-status');
  console.log('  POST /api/cancel-transaction');
  console.log('  POST /api/pine-postback');
  console.log('  POST /api/pine-webhook');
  console.log('  POST /api/reprice');
  console.log('  POST /api/generate-payment-link');
  console.log('  POST /api/cancel-payment-link');
  console.log('  POST /api/gokwik-webhook');
  console.log('  POST /api/log-cash-payment');
  console.log('  POST /api/send-draft-invoice');
  console.log('  POST /api/convert-to-order');
  console.log('  POST /api/po-webhook');
  console.log('  GET  /api/po-action');
  console.log('  POST /api/po-ops/sync-all');
  console.log('  POST /api/po-ops/batch-raise-po');
  console.log('  POST /api/po-ops/reprice-from-sheet');
  console.log('  POST /api/trigger-price-update');
  console.log('  POST /webhooks/shopify/draft-order-updated');
  console.log('  POST /webhooks/shopify/order-updated');
  // A deploy can kill a running reprice without releasing its lock file, which would block
  // every later run. Clear it on the way up.
  admin.clearStalePriceUpdateFlag();

  // Voucher expiry reminders: a daily sweep for vouchers 30 days from expiry. The module was
  // added and exported but never started, so no reminder could ever fire.
  // Key names must match what the module destructures: it reads `storeUrl` and
  // `axios`. Passing `shopifyStoreUrl` and omitting axios makes every customer
  // lookup throw, get swallowed by the per-row catch, and skip — the sweep would
  // run daily and silently send nothing.
  startVoucherExpirySweep({
    supabase, getShopifyToken, sendEmail, withStoreCc, axios,
    buildVoucherExpiryHtml: require('./src/integrations/email/templates').buildVoucherExpiryHtml,
    storeUrl: config.shopify.storeUrl,
  });
  startCadAdvanceSweep(CAD_SWEEP_DEPS());
  // Loyalty: expire unused online codes, keep the occasion-month tag current. No-op unless LOYALTY_ENABLED.
  startLoyaltySweep();
  startBuyPlanSweep({ restore: restoreDeletedPlanDraft });   // buy-plan reminders, staff digest, completion
  if (config.savingsPlan.enabled) {
    require('./src/modules/payments/savings-plan/sweep').startSavingsSweep();   // savings-plan reminders, grace, termination
    require('./src/modules/payments/savings-plan/sheet').startSheetSync();      // the "Savings Plans" tab of the tracker sheet
  }

  // Counter-vs-ledger reconciliation. Emails accounts only when a document number has gone missing;
  // silence means the counters and the ledger agree. This is the layer that catches a cause we have
  // not thought of — see RCA_INVOICE_COUNTER_2026-08-29.md.
  startSerialDriftSweep({
    supabase,
    sendEmail,
    withStoreCc,
    accountsEmail: config.email.accounts,
  });
  await initShopifyToken();

  // Lookbook catalog: serve the stored snapshot immediately, rebuild nightly at 04:00 IST
  // (after the gold-rate reprice, so the snapshot never carries yesterday's prices).
  // Started after the token so the first build has one to use.
  lookbook.start();
  console.log('🔄 Background poller started (30s)');
  setInterval(() => pine.pollActiveTxns(ctx), 30000);
});
