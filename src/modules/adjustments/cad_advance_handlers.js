'use strict';

/**
 * CAD advance — the four draft/order handlers.
 *
 * These hang off the Shopify webhook chain in server.js, which is why they lived there; they are
 * here instead so the whole advance lifecycle sits in one place next to the predicates it shares
 * with the serial minter and the sweeps. server.js keeps only the four step() calls.
 *
 * THE MODEL, in one line: a CAD advance is a PAYMENT, never a post-tax adjustment. It is recorded as
 * an installment leg and is deducted from the bill nowhere. The CAD Advance line item exists only to
 * give a standalone advance something to bill against, and comes off the draft the moment a real
 * product joins it — so a Rs50,000 ring is billed at Rs50,000, not Rs55,000.
 *
 * The four steps, in the order a customer moves through them:
 *   capture       money lands on an advance-only draft   → metafields + register row
 *   lineRemoval   a real product joins it (Path A)        → the CAD line comes off
 *   redeem        an older advance is referenced (Path B) → absorbed as an installment leg
 *   conversion    the draft becomes an order             → applied/redeemed, refs back-filled
 *
 * See CAD_ADVANCE_TRACKING_SPEC.md for the model and the two variants that were rejected.
 *
 * Deps (injected, mirrors the sweep and serialization bundles):
 *   { axios, storeUrl, supabase, getShopifyToken, updateDraftOrderMetafields,
 *     updateOrderMetafields, gqlSetDraftLineItems }
 *
 * gqlSetDraftLineItems is the only one that genuinely has to come from server.js — Shopify REST
 * resets line-item prices to catalog, so the GraphQL writer there is the only safe way to rewrite
 * a draft. The rest are injected for consistency with the modules either side of this one.
 */

const { config } = require('../../core/config');
const creditInstruments = require('./credit_instruments');
const { readInstallments, sumInstallments, installmentLegPatch } = require('../payments/installments');
const { readRefunds, sumRefunds } = require('../payments/refunds');
const {
  CAD_ADVANCE_MODE, CAD_ADVANCE_DAYS, isCadAdvanceLine, hasCadAdvanceLine,
  hasProductLineBesidesCad, cadAdvanceLineTotal, cadLedgerKey,
} = require('./cad_advance');

// Single-flight guard, the draft-side twin of _numberingInFlight in serialization/routes.js.
//
// ONE staff action produces SEVERAL draft_orders/update deliveries — this middleware writes tags and
// metafields to the very draft whose webhook it is handling, and each write makes Shopify fire
// again. Every handler here follows read-check-write ("has this already been captured?"), so when
// four deliveries arrive together they ALL read the pre-write state, all pass the check, and all
// act. Observed live on #D208: one capture, four identical rows in the sheet log.
//
// Four rows is the harmless end of it. The redeem path would absorb the same advance into four
// different installment slots and quadruple amount_paid, because installmentLegPatch picks the next
// FREE slot and each concurrent pass sees the same free one.
//
// In-process is sufficient and matches the serialization guard: the app runs a single machine and
// the race is between concurrent handlers inside one process. If this ever runs multi-instance the
// lock has to move to the database.
const _advanceInFlight = new Set();

async function singleFlight(key, label, fn) {
  if (_advanceInFlight.has(key)) {
    console.log(`[cad-advance] ${label} already in flight for ${key} — duplicate webhook ignored`);
    return;
  }
  _advanceInFlight.add(key);
  try { return await fn(); }
  finally { _advanceInFlight.delete(key); }
}

function createCadAdvanceHandlers(deps) {
  const {
    axios, storeUrl, supabase, getShopifyToken,
    updateDraftOrderMetafields, updateOrderMetafields, gqlSetDraftLineItems,
  } = deps;

  // Is 'CAD Advance' actually an allowed value for an installment mode?
  //
  // A choices validation is enforced by Shopify ON WRITE. The installment_N_mode definitions were
  // created before this mode existed, and the ensure endpoint only CREATES definitions — it cannot
  // widen one that is already there without the update path added alongside this. So on any store
  // where that widening has not been run, writing the mode is REJECTED.
  //
  // That matters far more than a missing dropdown label, because updateMetafields writes field by
  // field and never throws: a rejected mode aborts the rest of the patch silently, leaving the leg
  // value written but amount_paid untouched. So we ask first, and fall back to a blank mode rather
  // than gambling the write. The leg still prints as "Design Advance" — that label comes from
  // installment_N_type, not from the mode — so the customer-facing document is unaffected.
  //
  // Cached only when TRUE: a false or errored answer is re-checked next time, so widening the enum
  // starts working without a restart. Redemptions are rare; the extra query costs nothing.
  let _modeAllowed = false;
  async function cadModeIsAllowed(token) {
    if (_modeAllowed) return true;
    const QUERY = `query {
      metafieldDefinitions(first: 1, ownerType: DRAFTORDER, namespace: "custom", key: "installment_1_mode") {
        nodes { validations { name value } }
      }
    }`;
    try {
      const { data } = await axios.post(`${storeUrl}/admin/api/2024-01/graphql.json`,
        { query: QUERY }, { headers: { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' }, timeout: 15000 });
      const v = (data?.data?.metafieldDefinitions?.nodes?.[0]?.validations || []).find(x => x.name === 'choices');
      // No choices validation at all means the field is unconstrained — anything writes.
      if (!v?.value) { _modeAllowed = true; return true; }
      const allowed = JSON.parse(v.value) || [];
      _modeAllowed = allowed.includes(CAD_ADVANCE_MODE);
      return _modeAllowed;
    } catch (e) {
      console.warn(`[cad-advance] could not read the installment mode enum (${e.message}) — writing the leg without a mode`);
      return false;
    }
  }

  // Append a line to the Advance Log on the Exchange Calculator sheet — the same Apps Script the
  // credit-note log already posts to.
  //
  // This is where STORE STAFF see advances. The register lives in Supabase and reaches accounts by
  // email once a month, but neither is somewhere the counter looks; the exchanges sheet is already
  // part of their day and needs no new login. Shopify shows them one document at a time, which is
  // fine mid-transaction and useless for "what is still outstanding".
  //
  // Strictly a record: never throws, never blocks the flow, and the sheet being down or the URL
  // unset costs a log line and nothing else. The register remains the system of truth.
  async function logAdvanceEvent({ event, ref, value, customer, expiresAt, against, draftId }) {
    const url = config.appsScript.exchange;
    if (!url) return;
    try {
      await axios.post(url, {
        action:        'log_cad_advance',
        source:        'cad-advance',
        event,                                   // captured | applied | redeemed | expired | deleted | refunded
        draft_ref:     ref || '',
        value:         value != null ? value : '',
        customer_name: customer || '',
        expires_at:    expiresAt || '',
        against:       against || '',            // the order it was applied/redeemed against
        draft_id:      draftId != null ? String(draftId) : '',
        logged_at:     new Date().toISOString(),
      }, { headers: { 'Content-Type': 'application/json' }, timeout: 15000 });
    } catch (e) {
      console.warn(`[cad-advance] advance log (${event} ${ref}) did not reach the sheet: ${e.message}`);
    }
  }

  // Read back the custom metafields of a draft. Used to CONFIRM a write landed before anything
  // irreversible happens on the back of it.
  async function readDraftCustom(draftOrderId, token) {
    const { data } = await axios.get(
      `${storeUrl}/admin/api/2024-01/draft_orders/${draftOrderId}/metafields.json`,
      { headers: { 'X-Shopify-Access-Token': token }, timeout: 10000 });
    const out = {};
    for (const m of (data.metafields || [])) if (m.namespace === 'custom') out[m.key] = m.value;
    return out;
  }
  // CAD Advance CAPTURE (draft update): a draft carrying a CAD-Advance line + a recorded payment → stamp
  // custom.advance / advance_date (starts the 365-day clock) / advance_status='open'. The draft stays open;
  // syncAmountToCollect nets `advance` post-tax. Idempotent once advance_status is set. Never throws into
  // the webhook chain.
  //
  // The payment path has already recorded the collection as installment 1 (value + mode + date). When
  // that leg matches the advance we label its type cad_advance, which makes the invoice print it as
  // "Design Advance" while it keeps its real tender mode and date and STILL counts toward amount_paid.
  // The mode is deliberately left alone: recon matches collections by mode, so relabelling a real
  // Rs5,000 cash receipt as "CAD Advance" would orphan it in the month it was taken.
  //
  // The label only fires when the leg MATCHES the advance; a customer who paid more than the advance
  // in one go gets a generic label and a warning, never a rewritten figure.
  //
  // Also opens the register row in credit_instruments, so an advance is tracked from the moment the
  // money lands — whether or not it is ever redeemed.
  async function handleAdvanceCapture(draft) {
    return singleFlight(`capture:${draft && draft.id}`, 'capture', async () => {
    try {
      if (!hasCadAdvanceLine(draft)) return;
      const draftOrderId = draft.id.toString();
      const token = await getShopifyToken();
      const { data: mfData } = await axios.get(
        `${storeUrl}/admin/api/2024-01/draft_orders/${draftOrderId}/metafields.json`,
        { headers: { 'X-Shopify-Access-Token': token }, timeout: 10000 }
      );
      const mfMap = {};
      for (const m of (mfData.metafields || [])) if (m.namespace === 'custom') mfMap[m.key] = m.value;
      const mf = (key) => (mfMap[key] === undefined ? null : mfMap[key]);
      if (mf('advance_status')) return;                       // already captured
      if (!(parseFloat(mf('amount_paid') || 0) > 0)) return;  // advance is money collected, not intent
      const advanceAmount = cadAdvanceLineTotal(draft);
      if (!(advanceAmount > 0)) return;
      const today = new Date().toISOString().slice(0, 10);
      const patch = { advance: advanceAmount.toFixed(2), advance_date: today, advance_status: 'open' };

      const legs  = readInstallments(mfMap);
      const first = legs.find(r => r.slot === 1);
      if (first && first.type !== 'cad_advance' && Math.abs(first.value - advanceAmount) < 0.5) {
        // LABEL ONLY. The leg keeps its value and its real tender mode, and it still counts toward
        // amount_paid — the type just makes the invoice print it as "Design Advance" instead of
        // "Amount Received". It must NOT be zeroed out of the total: that money was collected.
        patch.installment_1_type = 'cad_advance';
        console.log(`[cad-advance] installment 1 (Rs${first.value.toFixed(2)} ${first.mode || 'mode unknown'}) labelled as the design advance on draft ${draft.name || draftOrderId}`);
      } else if (first && first.type !== 'cad_advance') {
        console.warn(`[cad-advance] draft ${draft.name || draftOrderId}: installment 1 is Rs${first.value.toFixed(2)} but the CAD advance line is Rs${advanceAmount.toFixed(2)} — leaving it labelled as a plain payment. The money is still counted; only the invoice wording is generic. Check this draft by hand.`);
      } else if (!first) {
        const recorded = parseFloat(mf('amount_paid') || 0) || 0;
        if (Math.abs(recorded - advanceAmount) < 0.5) {
          // Advance recorded without a payment leg (e.g. a panel-entered amount_paid). Synthesize the
          // leg so the invoice payment table still shows it; mode is unknown by construction.
          // amount_paid is deliberately NOT written — it already equals this, and the payment sync at
          // the end of the chain re-derives it from the legs anyway.
          patch.installment_1_value = advanceAmount.toFixed(2);
          patch.installment_1_date  = today;
          patch.installment_1_type  = 'cad_advance';
        } else {
          // MORE money is recorded than the advance, with no leg behind any of it. Synthesizing a leg
          // for the advance alone would make the leg sum authoritative at the advance amount and write
          // the remainder off — the exact #D194 failure. materializeLegacyLeg on the payment-sync step
          // folds the WHOLE recorded figure into one leg instead, which loses nothing; the only cost
          // is that the row prints as a generic payment rather than "Design Advance".
          console.warn(`[cad-advance] draft ${draft.name || draftOrderId}: Rs${recorded.toFixed(2)} recorded with no installment legs but the CAD advance is Rs${advanceAmount.toFixed(2)} — not synthesizing a leg, or the difference would be written off. It will be folded whole on the payment sync.`);
        }
      }

      await updateDraftOrderMetafields(draftOrderId, patch);
      console.log(`[cad-advance] captured ${advanceAmount.toFixed(2)} on draft ${draft.name || draftOrderId} (date ${today})`);

      // Open the register row. Non-authoritative bookkeeping — the metafields remain the truth, so a
      // Supabase hiccup must never break capture. Keyed by the draft name; rekeyed to the order name
      // when the draft converts (handleAdvanceConversion).
      try {
        const expires = new Date(Date.now() + CAD_ADVANCE_DAYS * 864e5).toISOString().slice(0, 10);
        await creditInstruments.upsertIssued(supabase, {
          instrumentType:  'cad_advance',
          serialCode:      cadLedgerKey(draft.name || draftOrderId),
          value:           advanceAmount,
          customerId:      draft.customer?.id || null,
          customerName:    [draft.customer?.first_name, draft.customer?.last_name].filter(Boolean).join(' ') || null,
          sourceOrderId:   draftOrderId,        // the stale-draft sweep converts by this id
          sourceOrderName: draft.name || null,
          stateCode:       mfMap.state_code || null,
          expiresAt:       expires,
        });
        console.log(`[cad-advance] ledger row opened for ${draft.name || draftOrderId} (expires ${expires})`);
      await logAdvanceEvent({ event: 'captured', ref: draft.name || draftOrderId, value: advanceAmount,
        customer: [draft.customer?.first_name, draft.customer?.last_name].filter(Boolean).join(' '), expiresAt: expires, draftId: draftOrderId });
      } catch (e) {
        console.error(`[cad-advance] ledger open failed for ${draft.name || draftOrderId}: ${e.message}`);
      }
    } catch (e) {
      console.error(`[cad-advance] capture failed for draft ${draft?.id}:`, e.message);
    }
    });
  }

  // CAD Advance LINE REMOVAL (Path A): the customer came back and bought.
  //
  // The CAD Advance line exists for one reason — a draft needs something on it to bill the ₹5,000
  // against while the advance stands alone. The moment a real product joins it, that reason is gone:
  // the customer is buying a ring, the bill is the ring, and the advance is money already paid toward
  // it. Leaving the line on would bill them 55,000 for a 50,000 ring and rely on a matching deduction
  // to cancel it out — the same number arrived at twice, printed on the invoice as a charge and a
  // credit that stare at each other.
  //
  // So the line comes off, and nothing is deducted anywhere. Total = the ring. Paid = the advance leg.
  // Balance = the difference. The advance metafields and the register row are untouched: they are the
  // record that the money was taken, and handleAdvanceConversion marks it applied at conversion.
  //
  // Only fires once the advance has actually been CAPTURED (advance_status set). Removing the line
  // before its payment is recorded would delete the charge while the money is still unaccounted for.
  async function handleAdvanceLineRemoval(draft) {
    return singleFlight(`line:${draft && draft.id}`, 'line removal', async () => {
    try {
      if (!hasCadAdvanceLine(draft)) return;              // nothing to remove (or already removed)
      if (!hasProductLineBesidesCad(draft)) return;       // still a standalone advance — the line is the bill
      const draftOrderId = draft.id.toString();
      const token = await getShopifyToken();
      const { data: mfData } = await axios.get(
        `${storeUrl}/admin/api/2024-01/draft_orders/${draftOrderId}/metafields.json`,
        { headers: { 'X-Shopify-Access-Token': token }, timeout: 10000 }
      );
      const captured = (mfData.metafields || []).some(m => m.namespace === 'custom' && m.key === 'advance_status' && m.value);
      if (!captured) {
        console.log(`[cad-advance] draft ${draft.name || draftOrderId} has a product but the advance is not captured yet — leaving the CAD line`);
        return;
      }

      const removed   = (draft.line_items || []).filter(isCadAdvanceLine);
      const remaining = (draft.line_items || []).filter(li => !isCadAdvanceLine(li));
      if (!remaining.length) return;                      // never strip a draft down to nothing
      const value = removed.reduce((s, li) => s + parseFloat(li.price || 0) * (li.quantity || 0), 0);

      await gqlSetDraftLineItems(draftOrderId, remaining, token);
      console.log(`[cad-advance] ${draft.name || draftOrderId}: CAD Advance line (Rs${value.toFixed(2)}) removed — the advance is a payment against the product, not a charge beside it`);

      // open → APPLIED. The advance is now committed to a purchase, but nothing is final: this is
      // still a draft, and the customer can walk away. 'applied' is the reservation — it blocks the
      // advance being spent on a second draft while this one is being built, and it is what tells
      // accounts the money is no longer an unattached trade advance.
      //
      // It becomes 'redeemed' only when this draft converts to an order (handleAdvanceConversion).
      await updateDraftOrderMetafields(draftOrderId, { advance_status: 'applied' });
      try {
        await creditInstruments.apply(supabase, {
          instrumentType: 'cad_advance', serialCode: cadLedgerKey(draft.name),
          targetDraftId: draftOrderId, value,
        });
      } catch (e) { console.error(`[cad-advance] ledger apply ${draft.name}: ${e.message}`); }
      await logAdvanceEvent({ event: 'applied', ref: draft.name, value, draftId: draftOrderId });
    } catch (e) {
      console.error(`[cad-advance] line removal failed for draft ${draft?.id}:`, e.message);
    }
    });
  }

  // CAD Advance REDEEM (Path B): staff put the advance order # in intake.advance_ref on a NEW sale draft.
  // Resolve it, gate (advance_status==='open' AND ≤365 days from advance_date), then ABSORB the advance
  // as an installment leg on the new draft (mode 'CAD Advance'), mark the SOURCE order
  // advance_status='redeemed' + redeemed_against, and clear the ref. On failure, tag advance-invalid:<why>.
  // An expired advance fails the status gate on its own once the sweep has written 'expired'.
  // Transient lookup errors leave the ref in place to retry; never throws into the chain.
  async function handleAdvanceRedeem(draft) {
    return singleFlight(`redeem:${draft && draft.id}`, 'redeem', async () => {
    try {
      const draftOrderId = draft.id.toString();
      const base = storeUrl;
      const token = await getShopifyToken();
      const headers = { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' };
      const { data: mfData } = await axios.get(
        `${base}/admin/api/2024-01/draft_orders/${draftOrderId}/metafields.json`, { headers, timeout: 10000 });
      const findMf = (ns, key) => (mfData.metafields || []).find(x => x.namespace === ns && x.key === key) || null;
      const refMf = findMf('intake', 'advance_ref');
      const ref = refMf ? String(refMf.value || '').trim() : '';
      if (!ref) return;

      // Clear the staff-entered reference once it has been acted on. Verified, not fired and
      // forgotten: on 2026-09-01 the ref survived a successful redemption, so the box staff typed
      // into still showed a number that had already been used. The delete endpoint itself is fine —
      // tested by hand, 200 and gone — so the failure was in this call, silently swallowed.
      //
      // Now it reads back, and falls back to the owner-scoped path before giving up. Both forms work
      // on draft-order metafields; having the second costs one request in the rare failing case and
      // removes a whole class of "it just didn't happen".
      const delRef = async () => {
        const stillThere = async () => {
          try {
            const { data } = await axios.get(
              `${base}/admin/api/2024-01/draft_orders/${draftOrderId}/metafields.json`, { headers, timeout: 10000 });
            return (data.metafields || []).some(x => x.namespace === 'intake' && x.key === 'advance_ref');
          } catch { return false; }   // cannot verify → do not loop on it
        };
        try { await axios.delete(`${base}/admin/api/2024-01/metafields/${refMf.id}.json`, { headers, timeout: 10000 }); }
        catch (e) { console.error(`[cad-advance] clear ref: ${e.message}`); }
        if (!(await stillThere())) return;
        console.warn(`[cad-advance] advance_ref survived the first delete on ${draft.name || draftOrderId} — retrying on the scoped path`);
        try { await axios.delete(`${base}/admin/api/2024-01/draft_orders/${draftOrderId}/metafields/${refMf.id}.json`, { headers, timeout: 10000 }); }
        catch (e) { console.error(`[cad-advance] clear ref (scoped): ${e.message}`); }
        if (await stillThere()) {
          console.error(`[cad-advance] advance_ref on ${draft.name || draftOrderId} could NOT be cleared — staff will see a stale reference. Clear it by hand.`);
        }
      };
      const failTag = async (reason) => {
        const tags = (draft.tags || '').split(',').map(t => t.trim()).filter(Boolean).concat([`advance-invalid: ${reason}`]);
        await axios.put(`${base}/admin/api/2024-01/draft_orders/${draftOrderId}.json`,
          { draft_order: { id: draftOrderId, tags: [...new Set(tags)].join(', ') } }, { headers, timeout: 10000 });
        console.warn(`[cad-advance] ${draft.name || draftOrderId}: ${reason}`);
      };

      // Idempotent: this draft has already absorbed an advance → just clear the ref. The adv-num tag
      // is the marker. Not custom.advance: a Path A draft carries that as its OWN tracking value, and
      // treating it as "already absorbed" would refuse a customer who has one advance on this draft
      // and an older one to redeem. Not a cad_advance leg either, for the same reason.
      const alreadyTagged = (draft.tags || '').split(',').some(t => /^adv-num:/i.test(t.trim()));
      if (alreadyTagged) { await delRef(); return; }

      // Resolve the advance ORDER by name ("#1042" or "1042"). Transient failure → keep ref, retry later.
      const name = ref.startsWith('#') ? ref : '#' + ref;
      let advOrder = null, lookupFailed = false;
      try {
        const { data } = await axios.get(
          `${base}/admin/api/2024-01/orders.json?status=any&name=${encodeURIComponent(name)}`, { headers, timeout: 15000 });
        advOrder = (data.orders || []).find(o => o.name === name) || (data.orders || [])[0] || null;
      } catch (e) { lookupFailed = true; console.error(`[cad-advance] resolve ${ref}: ${e.message}`); }
      if (lookupFailed) return;
      if (!advOrder) { await failTag(`not found ${ref}`); await delRef(); return; }

      const { data: aMfData } = await axios.get(
        `${base}/admin/api/2024-01/orders/${advOrder.id}/metafields.json`, { headers, timeout: 10000 });
      const a = {}; for (const m of (aMfData.metafields || [])) if (m.namespace === 'custom') a[m.key] = m.value;
      const advVal = parseFloat(a.advance || 0);
      if (!(advVal > 0))               { await failTag(`no advance on ${ref}`); await delRef(); return; }
      if (a.advance_status !== 'open') { await failTag(`already ${a.advance_status || 'used'}`); await delRef(); return; }
      // Belt and braces alongside the status gate above: the sweep writes 'expired' once a day, so an
      // advance that lapsed overnight is refused here before the sweep has caught up with it.
      const days = a.advance_date ? (Date.now() - new Date(a.advance_date).getTime()) / 864e5 : 1e9;
      if (days > CAD_ADVANCE_DAYS)     { await failTag(`expired ${a.advance_date}`); await delRef(); return; }

      // PASS — absorb the advance as its own installment leg on the new sale.
      //
      // NOT as custom.advance: this document has no CAD Advance line, so nothing here is a charge for
      // the advance to cancel. Writing custom.advance would net it post-tax AND leave the customer's
      // earlier Rs5,000 uncounted, which is the same money deducted twice. As a leg it is what it
      // actually is — settlement already received, against a bill that stands at full value.
      //
      // Mode is 'CAD Advance' rather than a tender: no money moves on this document today, and
      // claiming "cash" here would put a phantom Rs5,000 into this month's cash reconciliation.
      const newMfMap = {};
      for (const m of (mfData.metafields || [])) if (m.namespace === 'custom') newMfMap[m.key] = m.value;
      const newLegs = readInstallments(newMfMap);
      const today   = new Date().toISOString().slice(0, 10);
      const legMode = (await cadModeIsAllowed(token)) ? CAD_ADVANCE_MODE : '';
      if (!legMode) {
        console.warn(`[cad-advance] "${CAD_ADVANCE_MODE}" is not in the installment mode enum — absorbing the leg without a mode. Run /api/metafield-definitions/ensure?apply=true to widen it.`);
      }
      const legPatch = installmentLegPatch(newLegs, {
        value: advVal, mode: legMode, date: today, type: 'cad_advance',
      });
      // Everything the staff-facing screen needs goes in ONE write.
      //
      // amount_pending used to be left to the payment-sync step at the end of the webhook chain.
      // That step re-reads the metafields, and on 2026-09-01 it read them back BEFORE this write had
      // landed — saw no legs, concluded there was nothing to publish, and wrote nothing. The draft
      // sat showing Rs5,000 received and NO amount due until somebody edited it again, which is
      // precisely the moment staff are standing at the counter trying to collect. Deriving it here,
      // from figures we already hold, removes the dependency on reading back our own write.
      //
      // custom.advance is stamped on this sale too, so the design advance is visible on the document
      // and in reporting rather than being inferable only from a leg. Safe now that NOTHING deducts
      // it — see syncAmountToCollect. It is display and audit only.
      const expectedPaid = sumInstallments(newLegs) + advVal;
      legPatch.amount_paid = expectedPaid.toFixed(2);
      legPatch.advance     = advVal.toFixed(2);

      const netRaw  = parseFloat(newMfMap.amount_to_be_collected);
      const netBase = Number.isFinite(netRaw) && netRaw >= 0 ? netRaw : (parseFloat(draft.total_price || 0) || 0);
      const pending = Math.max(0, netBase - expectedPaid);
      legPatch.amount_pending = pending.toFixed(2);
      legPatch.payment_status = pending < 1 ? 'Full' : 'Partial';

      await updateDraftOrderMetafields(draftOrderId, legPatch);

      // CONFIRM before consuming. updateDraftOrderMetafields writes field by field and never throws,
      // so any single rejected value silently abandons the rest of the patch — the leg value lands
      // while amount_paid does not. Everything below this point is irreversible from the customer's
      // side: the source advance goes 'redeemed' and the ref is cleared. Marking an advance spent
      // while this bill still asks for the full amount would take the money twice.
      //
      // On failure we stop, leaving the ref in place so the next draft edit retries, and tag the
      // draft so staff can see why nothing happened.
      const after = await readDraftCustom(draftOrderId, token);
      if (Math.abs((parseFloat(after.amount_paid) || 0) - expectedPaid) >= 0.5) {
        await failTag('advance not absorbed — payment write rejected');
        console.error(`[cad-advance] ${draft.name || draftOrderId}: expected amount_paid ${expectedPaid.toFixed(2)} after absorbing ${ref}, found ${after.amount_paid}. Source advance left UNTOUCHED and the ref kept for retry.`);
        return;
      }

      // Source order: open → APPLIED, not redeemed. The advance is reserved against this draft — it
      // cannot be referenced on a second draft while this one is being built (the gate above accepts
      // 'open' only) — but nothing is final yet. If this sale never converts, the advance was never
      // actually spent, and it must not be sitting there marked used up.
      //
      // It becomes 'redeemed' when this draft converts (handleAdvanceConversion), which is also when
      // the real order number is known and redeemed_against stops pointing at a draft.
      await updateOrderMetafields(String(advOrder.id), { advance_status: 'applied', redeemed_against: draft.name || draftOrderId }, token);

      // adv-num tag mirrors vch-num/exc-num: it is what the conversion handler reads to back-fill the
      // real order number on both sides.
      try {
        const tags = (draft.tags || '').split(',').map(t => t.trim()).filter(Boolean).concat([`adv-num:${advOrder.name || ref}`]);
        await axios.put(`${base}/admin/api/2024-01/draft_orders/${draftOrderId}.json`,
          { draft_order: { id: draftOrderId, tags: [...new Set(tags)].join(', ') } }, { headers, timeout: 10000 });
      } catch (e) { console.error(`[cad-advance] adv-num tag: ${e.message}`); }

      try {
        await creditInstruments.apply(supabase, {
          instrumentType: 'cad_advance', serialCode: cadLedgerKey(advOrder.name || ref),
          targetDraftId: draftOrderId, value: advVal,
        });
      } catch (e) { console.error(`[cad-advance] ledger apply ${ref}: ${e.message}`); }

      await delRef();
      console.log(`[cad-advance] absorbed ${advVal.toFixed(2)} from ${ref} → ${draft.name || draftOrderId} as an installment leg`);
      await logAdvanceEvent({ event: 'applied', ref: advOrder.name || ref, value: advVal, against: draft.name || draftOrderId, draftId: draftOrderId });
    } catch (e) {
      console.error(`[cad-advance] redeem failed for draft ${draft?.id}:`, e.message);
    }
    });
  }

  // CAD Advance at CONVERSION — the step that finally closes the loop on an advance.
  //
  // Three things happen here, none of which any earlier handler can do, because until the draft
  // becomes an order there is no order number to record:
  //
  //  1. Path B back-fill. A sale that absorbed someone's advance carries an adv-num:#1042 tag. Both
  //     the source order's redeemed_against and the ledger row point at a DRAFT name until now; a
  //     draft number is useless to accounts once it no longer exists, so both get the real order.
  //  2. Path A settlement. An advance captured on THIS draft, converting alongside a real product,
  //     is now genuinely spent — applied → redeemed. (The line-removal step moved it open → applied
  //     earlier, when the product was added and the sale was still only a draft.)
  //  3. Rekey. The register row was opened under the draft name (all that existed when the money
  //     landed) and moves to the order name, which is what staff reference and reports print.
  //
  // A CAD-advance-only draft converting (the 30-day sweep, or staff punching it) is NOT consumption:
  // it stays 'open' and keeps its 365-day clock. That is the whole point of Path B.
  //
  // Never throws into the conversion path — an advance bookkeeping failure must not break a sale.
  async function handleAdvanceConversion(draft, orderId, orderName, token) {
    const draftOrderId = draft.id.toString();
    const base    = storeUrl;
    const headers = { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' };
    const target  = orderName || String(orderId);

    // 1 ── Path B: this sale consumed an advance taken on an earlier order.
    const advTag = (draft.tags || '').split(',').map(t => t.trim()).find(t => /^adv-num:/i.test(t));
    if (advTag) {
      const srcName = advTag.slice(advTag.indexOf(':') + 1).trim();
      try {
        const { data } = await axios.get(
          `${base}/admin/api/2024-01/orders.json?status=any&name=${encodeURIComponent(srcName)}`,
          { headers, timeout: 15000 });
        const src = (data.orders || []).find(o => o.name === srcName) || (data.orders || [])[0] || null;
        if (src) {
          // applied → REDEEMED. The draft that reserved this advance has become a real order, so
          // the advance is now genuinely spent, and redeemed_against stops pointing at a draft
          // number that no longer means anything to accounts.
          await updateOrderMetafields(String(src.id), { advance_status: 'redeemed', redeemed_against: target }, token);
          console.log(`[cad-advance] ${srcName} applied → redeemed against ${target}`);
        } else {
          console.warn(`[cad-advance] conversion: source order ${srcName} not found — redeemed_against left at the draft name`);
        }
      } catch (e) { console.error(`[cad-advance] conversion back-fill ${srcName}: ${e.message}`); }
      try {
        await creditInstruments.redeem(supabase, {
          instrumentType: 'cad_advance', serialCode: cadLedgerKey(srcName),
          targetDraftId: draftOrderId, targetOrderId: orderId, targetOrderName: target,
        });
      } catch (e) { console.error(`[cad-advance] conversion ledger ${srcName}: ${e.message}`); }
    }

    // 2/3 ── this document's OWN advance. Metafields were copied to the order a moment ago.
    let own = {};
    try {
      const { data } = await axios.get(
        `${base}/admin/api/2024-01/orders/${orderId}/metafields.json`, { headers, timeout: 10000 });
      for (const m of (data.metafields || [])) if (m.namespace === 'custom') own[m.key] = m.value;
    } catch (e) { console.error(`[cad-advance] conversion read ${orderId}: ${e.message}`); return; }
    if (!own.advance_status) return;   // no advance on this document

    try {
      await creditInstruments.rekey(supabase, {
        instrumentType: 'cad_advance',
        fromSerialCode: cadLedgerKey(draft.name),
        toSerialCode:   cadLedgerKey(target),
        patch: { source_order_id: String(orderId), source_order_name: target },
      });
    } catch (e) { console.error(`[cad-advance] conversion rekey ${draft.name}: ${e.message}`); }

    if (own.advance_status === 'redeemed' || own.advance_status === 'expired') return;   // already final

    // An advance-only order — nothing was bought, so nothing was spent. It stays 'open' and keeps
    // running on its original 365-day clock, which is the whole point of Path B.
    if (!hasProductLineBesidesCad(draft)) {
      console.log(`[cad-advance] ${target} is an advance-only order — status stays open, expires on the original clock`);
      return;
    }

    // A product was bought on the same document the advance sits on. The line removal step already
    // moved it open → applied when the product went on; this is the moment it becomes final.
    // ('open' here means the line removal never ran — a draft built in one go, say — so this also
    // covers that: either way, the sale happened and the advance is spent.)
    try {
      await updateOrderMetafields(String(orderId), { advance_status: 'redeemed', redeemed_against: target }, token);
      await creditInstruments.redeem(supabase, {
        instrumentType: 'cad_advance', serialCode: cadLedgerKey(target),
        targetDraftId: draftOrderId, targetOrderId: orderId, targetOrderName: target,
        value: parseFloat(own.advance || 0) || null,
      });
      console.log(`[cad-advance] ${target}: advance ${own.advance} spent on this sale → redeemed`);
    } catch (e) { console.error(`[cad-advance] conversion redeem ${target}: ${e.message}`); }
  }

  // The draft carrying an advance was DELETED. The money was taken and the document recording it is
  // gone, so the advance is neither outstanding nor spent — it is closed as 'deleted', and the row
  // stays. Accounts still need to see that Rs5,000 came in and what became of it.
  //
  // Hangs off the same draft_orders/delete webhook the voucher revert already uses. There is nothing
  // on Shopify left to stamp, so the register is the only record — which is precisely why the row
  // must not be removed.
  // Found by the DRAFT ID, not the name: Shopify's draft_orders/delete webhook carries only an id,
  // and by the time it arrives the draft is gone, so there is nothing left to look a name up from.
  // Capture stores the draft id as source_order_id precisely so this lookup is possible.
  async function handleAdvanceDraftDeleted(draftOrderId) {
    try {
      const { data, error } = await supabase.from('credit_instruments')
        .select('serial_code, value, status')
        .eq('instrument_type', 'cad_advance')
        .eq('source_order_id', String(draftOrderId))
        .in('status', ['open', 'applied']);
      if (error) throw new Error(error.message);
      for (const row of (data || [])) {
        const closed = await creditInstruments.closeInstrument(supabase, {
          instrumentType: 'cad_advance', serialCode: row.serial_code, status: 'deleted',
        });
        if (closed) {
          console.log(`[cad-advance] ${row.serial_code}: draft deleted — advance of Rs${row.value} closed as 'deleted', never redeemed`);
          await logAdvanceEvent({ event: 'deleted', ref: row.serial_code, value: row.value, draftId: draftOrderId });
        }
      }
    } catch (e) {
      console.error(`[cad-advance] draft-delete close failed for draft ${draftOrderId}: ${e.message}`);
    }
  }

  // The advance was REFUNDED. Money back to the customer means it stops being outstanding — left
  // open it would keep appearing in the register, earn a reminder at 11 months telling the customer
  // to come and spend money they have already had back, and finally land on the write-off list.
  //
  // Only fires on a FULL refund of the advance. A partial refund leaves a live balance, and deciding
  // what that means is a judgement call, not something to guess at silently — it is logged instead.
  async function handleAdvanceRefund(draft) {
    return singleFlight(`refund:${draft && draft.id}`, 'refund', async () => {
    try {
      const draftOrderId = draft.id.toString();
      const token = await getShopifyToken();
      const mf = await readDraftCustom(draftOrderId, token);
      if (!mf.advance_status) return;
      if (!['open', 'applied'].includes(mf.advance_status)) return;   // already terminal

      const advance  = parseFloat(mf.advance || 0) || 0;
      const refunded = parseFloat(mf.amount_refunded || 0) || 0;
      if (!(advance > 0) || !(refunded > 0)) return;

      if (refunded + 0.5 < advance) {
        console.log(`[cad-advance] ${draft.name || draftOrderId}: Rs${refunded.toFixed(2)} refunded against an advance of Rs${advance.toFixed(2)} — partial, leaving the advance ${mf.advance_status}. Close it by hand if the balance is not coming back.`);
        return;
      }

      await updateDraftOrderMetafields(draftOrderId, { advance_status: 'refunded' });
      await creditInstruments.closeInstrument(supabase, {
        instrumentType: 'cad_advance', serialCode: cadLedgerKey(draft.name || draftOrderId),
        status: 'refunded', refundMode: mf.refund_1_mode || null,
      });
      console.log(`[cad-advance] ${draft.name || draftOrderId}: advance Rs${advance.toFixed(2)} refunded — closed, no longer outstanding`);
      await logAdvanceEvent({ event: 'refunded', ref: draft.name || draftOrderId, value: advance });
    } catch (e) {
      console.error(`[cad-advance] refund close failed for draft ${draft?.id}: ${e.message}`);
    }
    });
  }

  // The same, once the advance has become an ORDER. handleAdvanceRefund only ever sees drafts, so an
  // advance refunded after conversion stayed 'open' and could still be spent (#1086, 2026-12). Staff may
  // have used our refund fields or only Shopify's Refund button, so either figure counts.
  async function handleOrderAdvanceRefund(order) {
    if (!order || !hasCadAdvanceLine(order)) return;
    const shopify = (order.refunds || []).flatMap(r => r.transactions || [])
      .filter(t => t.kind === 'refund' && t.status === 'success').reduce((n, t) => n + (parseFloat(t.amount) || 0), 0);
    if (!(shopify > 0) && !/sync-refund/i.test(order.tags || '')) return;
    return singleFlight(`order-refund:${order.id}`, 'order refund', async () => {
      try {
        const token = await getShopifyToken();
        const { data } = await axios.get(`${storeUrl}/admin/api/2024-01/orders/${order.id}/metafields.json`,
          { headers: { 'X-Shopify-Access-Token': token }, timeout: 10000 });
        const mf = {};
        for (const m of (data.metafields || [])) if (m.namespace === 'custom') mf[m.key] = m.value;
        if (!['open', 'applied'].includes(mf.advance_status)) return;
        const advance = parseFloat(mf.advance || 0) || 0;
        const refunded = Math.max(shopify, sumRefunds(readRefunds(mf)));
        if (!(advance > 0) || !(refunded > 0)) return;
        if (refunded + 0.5 < advance) {
          console.log(`[cad-advance] ${order.name}: Rs${refunded.toFixed(2)} refunded against an advance of Rs${advance.toFixed(2)}, partial, left ${mf.advance_status}`);
          return;
        }
        await updateOrderMetafields(String(order.id), { advance_status: 'refunded' }, token);
        await creditInstruments.closeInstrument(supabase, {
          instrumentType: 'cad_advance', serialCode: cadLedgerKey(order.name), status: 'refunded', refundMode: mf.refund_1_mode || null,
        });
        console.log(`[cad-advance] ${order.name}: advance Rs${advance.toFixed(2)} refunded, closed`);
        await logAdvanceEvent({ event: 'refunded', ref: order.name, value: advance });
      } catch (e) { console.error(`[cad-advance] refund close failed for order ${order.name}: ${e.message}`); }
    });
  }

  return {
    handleOrderAdvanceRefund,
    handleAdvanceCapture, handleAdvanceLineRemoval, handleAdvanceRedeem, handleAdvanceConversion,
    handleAdvanceDraftDeleted, handleAdvanceRefund,
  };
}

module.exports = { createCadAdvanceHandlers };
