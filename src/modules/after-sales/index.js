'use strict';

const crypto = require('crypto');
const axios  = require('axios');
const { createPaymentLink } = require('../../integrations/gokwik');
const {
  sendEmail,
  withStoreCc,
  STORE_EMAIL,
  buildRepairEstimateHtml,
  buildRepairPaymentConfirmedHtml,
  buildRepairCompleteHtml,
  buildCreditNoteHtml,
  buildRepairIntakeHtml,
  buildRepairAcknowledgementHtml,
  buildRepairFreeHtml,
  buildRepairHqCompleteReadyHtml,
  buildRepairStoreApprovedCustomerHtml,
} = require('../../integrations/email');

const {
  buildRepairReceivedHtml,
  buildRepairEstimateV2Html,
  buildRepairConfirmedHtml,
  buildVoucherV2Html,
  // Defined here, NOT in integrations/email — importing it from there yielded undefined and
  // threw at call time, which also skipped the completion tag, timestamp and serial below.
  buildRepairReadyFinalHtml,
} = require('../../integrations/email/templates');
const { verifySessionToken, peekClaims } = require('./session_token');
// Pieces Timanti did not sell. Everything for them lives in ./outside; this file only branches.
const outside = require('./outside/specs');
const outsideForms = require('./outside/forms');
const outsideEmails = require('./outside/emails');
const { getBuyingRateTable, buyingRateFor } = require('../../core/shopify');

// Public identifier of the Metafield Manager app (it ships in shopify.app.*.toml), used as the
// expected `aud` on a session token. Overridable by env so a second install does not need a code
// change; the SECRET half is env-only and has no default, so the route fails closed without it.
const MFM_CLIENT_ID = '3c0a0f5a2127842e19391c5b20ec49a0';
// Test override: when set, EVERY repair email — customer and internal — is redirected here and the
// store copy is dropped. It was left hardcoded to a personal address after a test round, which meant
// no customer, no store and no HQ received a single repair email for as long as it stood. Empty is
// the correct production value; set it only for a deliberate test round, and clear it the same day.
const REPAIR_TEST_EMAIL = process.env.REPAIR_TEST_EMAIL || '';
// Second standing HQ Cc, treated exactly like HQ_CC_EMAIL. Both spellings are accepted so the
// secret is picked up whichever way it was named — a mismatch here fails silently, with the
// address simply never appearing on the mail.
const HQ_CC_EMAIL_2 = process.env.HQ_CC_EMAIL_2 || process.env.HQ_CC_EMAIL2 || '';

// Build the item block for the v2 email templates from the repair draft's line-item
// properties. These are written by fetchAndCopyOriginalOrderSpecs from the ORIGINAL
// order — the draft's own line item is a custom one titled "repair", which is why we
// never read draft.line_items[0].title here.
// `freshSpecs` is what fetchAndCopyOriginalOrderSpecs just wrote. Prefer it: the
// in-memory draft was read BEFORE that write, so its properties are stale on the
// intake pass. Falls back to the draft's own properties on later triggers.
// A repair can cover SEVERAL pieces of one order, so each spec property holds a list, joined with
// SPEC_SEP. One piece serialises with no separator at all, which is exactly what was written before
// multi-piece repairs existed — so old drafts, and Liquid's `split`, read identically.
const SPEC_SEP = '~||~';
const splitSpec = v => String(v ?? '').split(SPEC_SEP);

function repairItemsFromDraft(draft, freshSpecs) {
  const li    = draft.line_items?.[0] || {};
  const props = {};
  for (const p of (li.properties || [])) props[p.name] = p.value;
  Object.assign(props, freshSpecs || {});

  const titles = splitSpec(props._item_title);
  const variants = splitSpec(props._variant_title);
  const images = splitSpec(props._image_url);
  const weights = splitSpec(props._gross_wt);
  // Drive the row count off the titles — the one field always written for every copied piece. The
  // others are best-effort per piece (a variant or an image can be missing), so they are indexed
  // into rather than zipped, and a short list simply leaves that row's line blank.
  return titles.map((title, i) => ({
    title: (title || '').trim() || li.title || 'Your jewellery',
    // The draft carries ONE custom "repair" line whose quantity describes the job, not any one
    // piece, so it is only meaningful when the job is a single piece.
    qty: titles.length === 1 ? (li.quantity || 1) : 1,
    variant: (variants[i] || '').trim(),
    imageUrl: (images[i] || '').trim() || null,
    // Gross weight as received. Printed under the title on the customer's acknowledgement and
    // estimate so the weight we are holding is on the record from the very first email. Blank when
    // no original order was referenced — itemRow simply omits the line then.
    grossWeight: (weights[i] || '').trim()
  }));
}

// In-process lock — prevents burst of secondary webhooks (from our own API calls) re-triggering emails
const processingDrafts = new Set();

// When REPAIR_TEST_EMAIL is set, all repair emails (HQ + customer) go to that address only
// All repair mail — customer AND HQ — is copied to the store inbox. Who actually
// acts on the signed Set-Estimate / Mark-Complete links is governed by SOP, not
// by who can see them.
// Customer-facing repair mail is copied to the store inbox so the counter team
// sees what the customer got. Pass { ccStore: true } on those sends; HQ mail is
// left alone, because those carry signed Set-Estimate / Mark-Complete links and
// who may action them is a business decision, not a mailing-list one.
//
// While REPAIR_TEST_EMAIL is set the cc is deliberately dropped along with the
// real recipient — nothing leaves the test inbox. Clearing that constant is what
// switches BOTH the customer and the store copy on.
// Two shapes of repair mail, routed differently on purpose.
//
// CUSTOMER mail ({ ccStore: true }) — the store is BCC'd, not CC'd. The counter team still sees
// everything the customer got, but the customer's copy carries no internal address in its headers,
// so a Reply-All cannot land in the store inbox.
//
// INTERNAL mail ({ internal: true }) — addressed TO the store, because the store staff are the ones
// who set estimates and mark repairs complete; HQ rides in CC for visibility. The subject is
// prefixed [Internal] so it is unmistakable in a shared inbox. These carry the signed Set-Estimate
// and Mark-Complete links.
//
// While REPAIR_TEST_EMAIL is set, everything collapses to that one address with no copies at all.
function repairSendEmail(opts) {
  const { ccStore, internal, ...rest } = opts;
  if (REPAIR_TEST_EMAIL) {
    return sendEmail({ ...rest, to: REPAIR_TEST_EMAIL, cc: undefined, bcc: undefined });
  }
  if (internal) {
    // The STORE is the recipient — they are the people who action the Set-Estimate and Mark-Complete
    // links these mails carry. Both HQ addresses ride in CC.
    //
    // Addressed from STORE_EMAIL rather than a secret. The earlier version swapped HQ_CC_EMAIL into
    // the recipient slot on the understanding that it held the store address; /api/test-db showed it
    // actually resolves to a person, so internal repair mail was going to an individual and the
    // store was only on the customer BCC. STORE_EMAIL is not set as a secret and defaults to
    // hsrstore@timanti.in, which is the address that was wanted all along.
    const hqCc = [process.env.HQ_EMAIL, process.env.HQ_CC_EMAIL, HQ_CC_EMAIL_2].filter(Boolean);
    return sendEmail({
      ...rest,
      internal: true,   // staff-only mail: the oversight copy rides in a visible Cc, not Bcc
      to:      STORE_EMAIL,
      cc:      hqCc.length ? hqCc : undefined,
      subject: /^\[internal\]/i.test(rest.subject || '') ? rest.subject : `[Internal] ${rest.subject}`,
    });
  }
  return sendEmail(ccStore ? { ...rest, bcc: withStoreCc(rest.bcc) } : rest);
}

// Every repair action link (set-estimate, set-complete, store-approve) is signed with this.
// Unset, crypto.createHmac throws an opaque ERR_INVALID_ARG_TYPE about an "undefined key" from
// deep inside node:crypto — which is what a missing secret looked like in the logs. Name it.
function repairHmacSecret() {
  const secret = process.env.SHOPIFY_WEBHOOK_SECRET;
  if (!secret) throw new Error('SHOPIFY_WEBHOOK_SECRET is not set — cannot sign repair action links');
  return secret;
}

function generateEstimateToken(draftId) {
  return crypto.createHmac('sha256', repairHmacSecret())
    .update(String(draftId)).digest('hex').slice(0, 32);
}

function generateCompleteToken(draftId) {
  return crypto.createHmac('sha256', repairHmacSecret())
    .update(`complete:${draftId}`).digest('hex').slice(0, 32);
}

function generateStoreApproveToken(draftId) {
  return crypto.createHmac('sha256', repairHmacSecret())
    .update(`store-approve:${draftId}`).digest('hex').slice(0, 32);
}

function generateRefundWalletToken(draftId) {
  return crypto.createHmac('sha256', repairHmacSecret())
    .update(`refund-wallet:${draftId}`).digest('hex').slice(0, 32);
}

// Sequel moved to sequel247.com and the AWB is now a PATH segment, not a ?awb= query param.
// Confirmed against a live shipment (https://sequel247.com/track/0712604572) and against what
// Shopify's own shipping notification resolves to. NOTE: the Fly secret SEQUEL_TRACKING_BASE
// overrides this default — if it is still set to the old sequellogistics.in form, unset or
// update it there too or this change has no effect in prod.
const SEQUEL_TRACKING_BASE = process.env.SEQUEL_TRACKING_BASE || 'https://sequel247.com/track/';

function verifyShopifyHmac(rawBody, hmacHeader) {
  try {
    const computed = crypto.createHmac('sha256', process.env.SHOPIFY_WEBHOOK_SECRET)
      .update(rawBody, 'utf8').digest('base64');
    return crypto.timingSafeEqual(Buffer.from(computed), Buffer.from(hmacHeader));
  } catch (_) { return false; }
}

function shopifyHeaders(token) {
  return { 'X-Shopify-Access-Token': token, 'Content-Type': 'application/json' };
}

// GET /draft_orders/${id}/metafields.json → update by ID if exists, else POST
async function writeDraftOrderMetafields(draftOrderId, fields, token, namespace = 'timanti') {
  const hdrs = shopifyHeaders(token);
  const base = `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01`;

  const { data: existing } = await axios.get(
    `${base}/draft_orders/${draftOrderId}/metafields.json`,
    { headers: hdrs, timeout: 10000 }
  );

  const byKey = {};
  for (const mf of (existing.metafields || [])) {
    if (mf.namespace === namespace) byKey[mf.key] = mf.id;
  }

  for (const [key, value] of Object.entries(fields)) {
    if (value === null || value === undefined) continue;
    const existingId = byKey[key];
    if (existingId) {
      await axios.put(
        `${base}/metafields/${existingId}.json`,
        { metafield: { id: existingId, value: String(value), type: 'single_line_text_field' } },
        { headers: hdrs, timeout: 10000 }
      );
    } else {
      await axios.post(
        `${base}/draft_orders/${draftOrderId}/metafields.json`,
        { metafield: { namespace, key, value: String(value), type: 'single_line_text_field' } },
        { headers: hdrs, timeout: 10000 }
      );
    }
  }
}

// Merge properties into the repair draft's FIRST line item, leaving the rest of the draft alone.
//
// Line-item properties — not metafields — are the channel every repair document reads its specs
// from. Order Printer has been seen rendering draft-order metafields as empty at print time, and
// a property is part of the line item itself, so it is there whenever the line is. `price` is
// optional and only passed when a caller genuinely means to change it; omitting it leaves the
// existing price untouched.
async function mergeLineItemProps(draft, props, token, price) {
  const firstItem = draft.line_items?.[0];
  if (!firstItem || Object.keys(props).length === 0 && price === undefined) return false;
  const incoming = Object.keys(props);
  const kept     = (firstItem.properties || []).filter(p => !incoming.includes(p.name));
  const merged   = [...kept, ...Object.entries(props).map(([name, value]) => ({ name, value: String(value) }))];
  await axios.put(
    `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draft.id}.json`,
    { draft_order: { id: draft.id, line_items: [
      { id: firstItem.id, title: firstItem.title, quantity: firstItem.quantity,
        price: price === undefined ? firstItem.price : price, properties: merged },
      ...draft.line_items.slice(1).map(li => ({ id: li.id }))
    ]}},
    { headers: shopifyHeaders(token), timeout: 10000 }
  );
  return true;
}

// Repairs one repair draft's data before any trigger looks at it. Idempotent by construction —
// every branch is guarded by "is it already right?" — so it can run on every webhook and will
// PUT nothing once the draft is in order.
//
// It exists because the spec copy used to happen exactly once, inside whichever trigger fired
// first. Staff routinely tag a draft `free-repair` and fill in custom.repair_order_reference a
// few minutes (or days) later, and the trigger's own dedupe tag then stopped it ever running
// again — so the draft kept the raw "Repair-RG00020" line, with no item, no weights and no image,
// on every document and every email for the rest of its life. Draft #D214 is exactly that.
async function reconcileRepairDraft(draft, tags, token) {
  try {
    const firstItem = draft.line_items?.[0];
    if (!firstItem) return draft;

    const props = {};
    for (const p of (firstItem.properties || [])) props[p.name] = p.value;
    let changed = false;

    // (a) The item was never copied across — try again now the reference may exist.
    if (!props._item_title) {
      const specs = await resolveRepairSpecs(draft, token);
      if (specs) { Object.assign(props, specs); changed = true; }
    }

    // (b) Mirror the weights that live in metafields onto the line item.
    //
    //     Pre-repair comes from custom.repair_intake_gross_weight — the weight staff record at the
    //     counter with the customer watching, and the only pre-repair weight that exists at all for
    //     a piece whose variant carries no weight metafields. Reading only the catalogue weight is
    //     why the "Before repair" row printed blank on every repair note.
    //
    //     Post-repair comes from the custom.* fields the Mark Complete form writes. Those are
    //     mirrored at the point of entry too, but doing it here as well means a draft completed
    //     before that existed picks the values up the next time it is saved, instead of needing
    //     Mark Complete run again.
    const { data: mfData } = await axios.get(
      `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draft.id}/metafields.json`,
      { headers: shopifyHeaders(token), timeout: 10000 }
    );
    const mf = {};
    for (const m of (mfData.metafields || [])) {
      if (m.namespace === 'custom' && m.value !== null && m.value !== '') mf[m.key] = String(m.value).trim();
    }
    const mirrors = {
      _intake_gross_wt: mf.repair_intake_gross_weight,
      _post_gross_wt:   mf.gross_weight_g,
      _post_net_wt:     mf.net_metal_weight_g,
      _post_dia_cts:    mf.totaldiamondweight,
      _post_gem_cts:    mf.gemstone_weight,
    };
    let mirrorChanged = false;
    for (const [name, value] of Object.entries(mirrors)) {
      if (value && props[name] !== value) { props[name] = value; mirrorChanged = true; }
    }
    if (mirrorChanged) {
      // The whole set, not just the changed keys: the draft was read before step (a)'s write, so a
      // delta merge would hand Shopify a property list that no longer has the item specs in it.
      await mergeLineItemProps(draft, props, token);
      changed = true;
    }

    // (c) A complimentary repair must cost nothing. The estimate form forces 0 on its own free
    //     path, but a draft tagged free-repair by hand in the admin keeps whatever price was on
    //     it — #D214 sat at Rs.1.00 — and that figure then flows into the note's totals, the
    //     amount due and the customer's email.
    const isFree = tags.includes('repair-free') || tags.includes('free-repair');
    if (isFree && parseFloat(firstItem.price) > 0) {
      await mergeLineItemProps(draft, props, token, '0.00');
      console.log(`✅ Free repair ${draft.name}: price Rs.${firstItem.price} zeroed`);
      changed = true;
    }

    if (!changed) return draft;
    const { data } = await axios.get(
      `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draft.id}.json`,
      { headers: shopifyHeaders(token), timeout: 10000 }
    );
    return data.draft_order || draft;
  } catch (err) {
    // Never fatal: a reconcile failure must not stop the trigger below it from emailing anyone.
    console.warn(`⚠️  reconcileRepairDraft failed for ${draft.name}: ${err.message}`);
    return draft;
  }
}

// The properties every repair document reads its "as received" specs from. Each one now holds a
// SPEC_SEP-joined list, one entry per piece in for repair.
const SPEC_KEYS = ['_gross_wt', '_net_wt', '_diamond_cts', '_diamond_pcs', '_gemstone_cts', '_item_title', '_sku', '_variant_title', '_image_url'];

// Which line items of the original order staff picked, from custom.repair_items. Written by the
// admin panel as a JSON array of the original order's numeric line-item ids. Anything unreadable
// reads as "nothing picked", which the caller treats as every piece — the same forgiving parse the
// panel does, so the two never disagree about what a malformed value means.
function parseRepairItemIds(metafields) {
  const mf = (metafields || []).find(m => m.namespace === 'custom' && m.key === 'repair_items');
  if (!mf?.value) return [];
  try {
    const parsed = JSON.parse(mf.value);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    console.warn(`parseRepairItemIds: custom.repair_items is not JSON (${String(mf.value).slice(0, 60)}) — using every piece`);
    return [];
  }
}

// Everything worth knowing about ONE piece of the original order, resolved in the order the data is
// most likely to be right: the line item's own properties first (what was actually sold), then the
// variant and product metafields, then the product image. Best effort throughout — a piece that
// resolves nothing simply contributes empty slots to the lists.
async function specsForOrderLineItem(origItem, orderRef, token) {
  const specs = {};
  for (const p of (origItem.properties || [])) {
    if (SPEC_KEYS.includes(p.name)) specs[p.name] = p.value;
  }
  // Always copy item identity fields from the original line item
  if (origItem.title)         specs['_item_title']    = origItem.title;
  if (origItem.sku)           specs['_sku']           = origItem.sku;
  if (origItem.variant_title) specs['_variant_title'] = origItem.variant_title;

  // Fetch variant metafields for weights if not found in properties
  if ((!specs._gross_wt || !specs._net_wt) && origItem.variant_id) {
    try {
      const { data: vmf } = await axios.get(
        `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/variants/${origItem.variant_id}/metafields.json`,
        { headers: shopifyHeaders(token), timeout: 10000 }
      );
      for (const m of (vmf.metafields || [])) {
        if (m.namespace !== 'custom') continue;
        if ((m.key === 'total_metal_weight_g' || m.key === 'gross_weight_g') && !specs._gross_wt) specs._gross_wt = m.value;
        if (m.key === 'net_metal_weight_g' && !specs._net_wt) specs._net_wt = m.value;
      }
    } catch (err) {
      // One piece's lookup failing must not lose the pieces already resolved — before the loop
      // existed this threw straight out of the copy and the whole intake was held.
      console.warn(`specsForOrderLineItem: variant lookup failed for ${orderRef}/${origItem.id}:`, err.message);
    }
  }

  // Fetch product metafields for diamond specs if not found
  if ((!specs._diamond_cts || !specs._diamond_pcs) && origItem.product_id) {
    try {
      const { data: pmf } = await axios.get(
        `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/products/${origItem.product_id}/metafields.json`,
        { headers: shopifyHeaders(token), timeout: 10000 }
      );
      for (const m of (pmf.metafields || [])) {
        if (m.namespace !== 'custom') continue;
        if (m.key === 'totaldiamondweight' && !specs._diamond_cts) specs._diamond_cts = m.value;
        if (m.key === 'totaldiamondcount'  && !specs._diamond_pcs) specs._diamond_pcs = m.value;
      }
    } catch (err) {
      console.warn(`specsForOrderLineItem: product metafield lookup failed for ${orderRef}/${origItem.id}:`, err.message);
    }
  }

  // Product image for the item table. Line-item properties are text-only, so we
  // resolve the image URL once here rather than making the email builder call
  // Shopify at send time. Best effort — a missing image falls back to the mark.
  if (!specs._image_url && origItem.product_id) {
    try {
      const { data: prod } = await axios.get(
        `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/products/${origItem.product_id}.json?fields=id,image,images,variants`,
        { headers: shopifyHeaders(token), timeout: 10000 }
      );
      let img = null;
      if (origItem.variant_id) {
        const v = (prod.product?.variants || []).find(x => String(x.id) === String(origItem.variant_id));
        if (v?.image_id) img = (prod.product?.images || []).find(i => String(i.id) === String(v.image_id))?.src || null;
      }
      if (!img) img = prod.product?.image?.src || (prod.product?.images || [])[0]?.src || null;
      if (img) specs._image_url = img;
    } catch (err) {
      console.warn(`fetchAndCopyOriginalOrderSpecs: image lookup failed for ${orderRef}:`, err.message);
    }
  }

  // A value containing the separator would silently split into two pieces on the way out. Strip it
  // rather than corrupt the list — no real title, SKU or URL contains "~||~".
  for (const k of Object.keys(specs)) {
    specs[k] = String(specs[k] ?? '').split(SPEC_SEP).join(' ').trim();
  }
  return specs;
}

// Fetch original order by name ref stored in custom.repair_order_reference,
// then copy weight/diamond specs onto the repair draft's first line item properties.
async function fetchAndCopyOriginalOrderSpecs(draft, token) {
  try {
    const { data: mfData } = await axios.get(
      `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draft.id}/metafields.json`,
      { headers: shopifyHeaders(token), timeout: 10000 }
    );
    const refMf = (mfData.metafields || []).find(m => m.namespace === 'custom' && m.key === 'repair_order_reference');
    if (!refMf?.value) return false;

    const orderRef = refMf.value.trim();
    const { data: ordersData } = await axios.get(
      `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/orders.json?name=${encodeURIComponent(orderRef)}&status=any&limit=1`,
      { headers: shopifyHeaders(token), timeout: 10000 }
    );
    const origOrder = ordersData.orders?.[0];
    if (!origOrder) { console.warn(`fetchAndCopyOriginalOrderSpecs: order ${orderRef} not found`); return false; }

    // WHICH pieces of that order are actually in for repair. Staff pick them in the admin panel,
    // which stores the chosen line-item ids in custom.repair_items.
    //
    // An empty or unreadable selection means EVERY piece on the order — not the first one. Taking
    // line_items[0] was the old behaviour and it was silently wrong: a customer who brought in the
    // second of two pieces got the first one's photo, name and gross weight on every email and on
    // the repair note, and nothing anywhere said so.
    const wanted = parseRepairItemIds(mfData.metafields);
    const allItems = origOrder.line_items || [];
    let origItems = wanted.length
      ? allItems.filter(li => wanted.includes(String(li.id)))
      : allItems;
    if (!origItems.length) {
      // The selection points at lines this order no longer has — the reference was re-pointed after
      // the pieces were picked. Every piece is the safe reading: it is what an unset selection
      // means, and it never invents a piece the customer did not bring in.
      if (wanted.length) console.warn(`fetchAndCopyOriginalOrderSpecs: none of the selected pieces are on ${orderRef} — using all ${allItems.length}`);
      origItems = allItems;
    }
    if (!origItems.length) return false;

    const perItem = [];
    for (const origItem of origItems) perItem.push(await specsForOrderLineItem(origItem, orderRef, token));

    // Collapse the per-piece specs into the delimited lists the draft actually carries. Every key
    // present on ANY piece becomes a list of the same length, so the reader can zip them back by
    // index — a piece with no image contributes an empty slot rather than shifting the rest.
    const specs = {};
    for (const key of SPEC_KEYS) {
      if (!perItem.some(s => s[key])) continue;
      specs[key] = perItem.map(s => s[key] || '').join(SPEC_SEP);
    }

    if (Object.keys(specs).length === 0) { console.log(`fetchAndCopyOriginalOrderSpecs: no specs found on ${orderRef}`); return false; }

    // Write specs to repair draft line item properties (preserve any already set)
    if (!draft.line_items?.[0]) return false;
    await mergeLineItemProps(draft, specs, token);
    console.log(`✅ Copied ${Object.keys(specs).length} spec(s) for ${origItems.length} piece(s) from ${orderRef} → ${draft.name}: ${Object.keys(specs).join(', ')}`);
    // Return the specs themselves, not just a flag: the caller's in-memory draft was
    // read before this write, so it needs these values to render the item table.
    return specs;
  } catch (err) {
    console.warn(`⚠️  fetchAndCopyOriginalOrderSpecs failed for ${draft.name}:`, err.message);
    return false;
  }
}

// Where a repair's "as received" specs come from. A Timanti repair copies them off the original
// order. An outside piece has no order: the intake form (./outside/routes.js) wrote them onto the
// line already, so they are simply read back, in the same shape the copy returns. Returns false
// when there is nothing usable, exactly like the copy.
async function resolveRepairSpecs(draft, token) {
  if (!outside.isOutside(draft.tags)) return fetchAndCopyOriginalOrderSpecs(draft, token);
  const props = {};
  for (const p of (draft.line_items?.[0]?.properties || [])) props[p.name] = p.value;
  if (!props._item_title) return false;
  const specs = {};
  for (const k of SPEC_KEYS) if (props[k]) specs[k] = props[k];
  return specs;
}

// The two pieces of human context every internal repair mail should carry.
//
// note  — the draft order's native note: what the counter actually wrote down when the piece came
//         in. It is the only free-text description of the job anywhere in the flow.
// weight— custom.repair_intake_gross_weight, recorded in front of the customer at inspection.
//
// Whoever clicks Mark Complete is usually not whoever received the piece, so without these the HQ
// mail says only "payment received, proceed" with no idea what the job is or what came in. Both are
// optional; a draft missing either just renders less. Never throws — a lookup failure must not stop
// a repair email from going out.
async function repairContext(draft, token) {
  const ctx = { notes: draft.note || '', intakeGrossWeight: '' };
  try {
    const { data } = await axios.get(
      `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draft.id}/metafields.json`,
      { headers: shopifyHeaders(token), timeout: 10000 }
    );
    const mf = (data.metafields || []).find(
      m => m.namespace === 'custom' && m.key === 'repair_intake_gross_weight');
    if (mf?.value) ctx.intakeGrossWeight = String(mf.value).trim();
  } catch (err) {
    console.warn(`repairContext: metafield read failed for ${draft.name}: ${err.message}`);
  }
  return ctx;
}

// GET current draft tags then PUT with new set
async function updateDraftOrderTags(draftOrderId, newTags, token) {
  await axios.put(
    `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draftOrderId}.json`,
    { draft_order: { id: draftOrderId, tags: newTags.join(', ') } },
    { headers: shopifyHeaders(token), timeout: 10000 }
  );
}

// A metafield/form amount as a number, or null when nothing was entered. "0" is an answer — a
// repair that came in at nothing — and must not be read as blank; only absent/empty/non-numeric is.
function parseEnteredAmount(v) {
  if (v === undefined || v === null) return null;
  const s = String(v).replace(/,/g, '').trim();
  if (s === '' || isNaN(parseFloat(s))) return null;
  return parseFloat(s);
}

// The money side of the ready+final email, kept pure so the branch table can be tested.
//
//   finalCost      — repair_final_cost as recorded at Mark Complete, or null if never entered
//   paidAmount     — what was collected against the estimate (0 if never prepaid)
//   storedEstimate — repair_estimate_amount, the figure the estimate email quoted (null on older drafts)
//   draftTotal     — draft.total_price; the estimate form priced the line at the estimate, and
//                    Mark Complete does not reprice, so this is the estimate when nothing was stored
//   isFree         — tagged repair-free / free-repair: complimentary, never asks for payment
//
// Modes:
//   collect — never prepaid                        → payable on collection
//   refund  — prepaid, final came in LOWER         → wallet voucher / original method
//   balance — prepaid, final came in HIGHER        → payment link for the difference
//   settled — prepaid, exact                       → nothing further to pay
//   free    — nothing to charge at all (complimentary, or no amount anywhere)
function resolveRepairCompletion({ finalCost = null, paidAmount = 0, storedEstimate = null, draftTotal = 0, isFree = false }) {
  if (isFree) {
    return { mode: 'free', effectiveFinal: 0, delta: 0, estimateAmount: 0, derivedFrom: 'free-tag' };
  }

  // If the final cost is missing, we do not give up — we derive it, in order of authority: what
  // was actually collected, then the draft total. Both are the correct number in the case where
  // nobody edited anything. An explicit 0 is NOT missing.
  let effectiveFinal = finalCost;
  let derivedFrom    = 'repair_final_cost';
  if (effectiveFinal === null) {
    effectiveFinal = paidAmount > 0 ? paidAmount : (draftTotal || 0);
    derivedFrom    = paidAmount > 0 ? 'payment_amount' : 'draft total';
  }

  const delta = Math.round(paidAmount - effectiveFinal);

  let mode;
  if (paidAmount <= 0)  mode = effectiveFinal > 0 ? 'collect' : 'free';
  else if (delta > 0)   mode = 'refund';    // includes a prepaid repair finalised at 0 — refund it all
  else if (delta < 0)   mode = 'balance';
  else                  mode = 'settled';

  // "Estimated charges" line. Prepaid: what was paid against the estimate, so the email's
  // estimate − final = delta arithmetic holds. Pay-at-store: the estimate actually quoted —
  // never the final, which is what this used to show, losing the original figure.
  const estimateAmount = paidAmount > 0
    ? paidAmount
    : (storedEstimate > 0 ? storedEstimate : (draftTotal || effectiveFinal));

  return { mode, effectiveFinal, delta, estimateAmount, derivedFrom };
}

// ── Called from server.js GoKwik webhook when draft has repair tags ─────────
async function handleRepairPayment(draft, { transactionId, gatewayRef }, getShopifyToken) {
  const token      = await getShopifyToken();
  const existingTags = (draft.tags || '').split(',').map(t => t.trim()).filter(Boolean);
  const newTags    = existingTags
    .filter(t => t !== 'repair-estimate-ready' && t !== 'repair-estimate-sent')
    .concat(['repair-paid']);

  await updateDraftOrderTags(draft.id, newTags, token);

  await writeDraftOrderMetafields(draft.id, {
    payment_status:        'paid',
    gokwik_transaction_id: transactionId || '',
    payment_amount:        draft.total_price,
    payment_method:        'online_link',
    payment_date:          new Date().toISOString()
  }, token);

  const customerEmail = draft.email;
  const customerName  = draft.billing_address?.name || 'Customer';
  const amount        = Math.round(parseFloat(draft.total_price)).toString();

  if (customerEmail) {
    await repairSendEmail({
      to:      customerEmail,
      ccStore: true,
      subject: `Your repair charges have been confirmed`,
      html:    buildRepairConfirmedHtml({
        draftRef: draft.name,
        items:    repairItemsFromDraft(draft),
        amount:   Math.round(parseFloat(amount) || 0),
        paid:     true          // money is in hand — this is the GoKwik path
      })
    });
  }

  const hqEmail = process.env.HQ_EMAIL;
  if (STORE_EMAIL) {   // store is the recipient; HQ only rides in CC
    const serverUrl     = process.env.SERVER_URL || 'https://timanti-middleware.fly.dev';
    const completeToken = generateCompleteToken(draft.id);
    const completeUrl   = `${serverUrl}/repairs/set-complete?d=${draft.id}&t=${completeToken}`;
    await repairSendEmail({
      internal: true,
      subject: `Payment Received — ${draft.name} — ${customerName}`,
      html:    buildRepairHqCompleteReadyHtml({
        customerName, draftRef: draft.name, amount, completeUrl,
        ...(await repairContext(draft, token)),
      })
    }).catch(err => console.error(`❌ HQ complete-link email failed for ${draft.name}:`, err.message));
  }

  console.log(`✅ Repair payment recorded: ${draft.name} txn=${transactionId}`);
}

// ── Called directly from the existing /api/shopify-draft-updated handler ──────
// In-process lock: each of our API calls (updateTags, writeMetafields, specCopy) triggers
// another draft_orders/update webhook, and this absorbs that burst. It is held only for as long
// as processing actually runs — NOT for a fixed delay. It used to linger 15 seconds, which
// silently swallowed the staff's real tag-add whenever it landed shortly after the draft was
// created (the create cascade enters the lock a second or two in, so a tag added ~13s later was
// dropped as a "duplicate" and never re-checked). The `*-notified` dedupe tags are what make
// re-entry safe, so the lock only needs to cover the in-flight window.
async function handleRepairDraftUpdate(incomingDraft, getShopifyToken, assignRepairSerial = null) {
  if (!incomingDraft?.id) return;
  if (processingDrafts.has(incomingDraft.id)) {
    console.log(`⏭️  Skipping concurrent webhook for draft ${incomingDraft.id}`);
    return;
  }
  processingDrafts.add(incomingDraft.id);
  // Backstop so a hang below can never strand the lock and wedge the draft permanently.
  const lockBackstop = setTimeout(() => processingDrafts.delete(incomingDraft.id), 120000);
  try {
    return await processRepairDraftUpdate(incomingDraft, getShopifyToken, assignRepairSerial);
  } finally {
    clearTimeout(lockBackstop);
    processingDrafts.delete(incomingDraft.id);
  }
}

async function processRepairDraftUpdate(incomingDraft, getShopifyToken, assignRepairSerial = null) {
  // Re-fetch draft to get current live tags — avoids stale webhook payload causing duplicates
  let draft = incomingDraft;
  try {
    const tok = await getShopifyToken();
    const { data } = await axios.get(
      `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${incomingDraft.id}.json`,
      { headers: shopifyHeaders(tok), timeout: 10000 }
    );
    draft = data.draft_order;
  } catch (err) {
    console.warn(`handleRepairDraftUpdate: re-fetch failed for ${incomingDraft.id}, using payload:`, err.message);
  }

  let tags = (draft.tags || '').split(',').map(t => t.trim()).filter(Boolean);

  // Every draft update in the shop reaches this function, so the repair gate comes first: without
  // it the reconcile below would read metafields for every sale in the store.
  if (tags.some(t => /^(repair-|free-repair$)/.test(t))) {
    draft = await reconcileRepairDraft(draft, tags, await getShopifyToken());
  }

  // ── Trigger: the pieces in for repair were changed in the admin panel ──────
  //
  // Saving custom.repair_items fires no webhook of its own, so the panel adds this tag to ask for a
  // re-copy. It has to FORCE one: reconcileRepairDraft only copies when the draft has no item at
  // all, which after intake it always does — so without this branch a correction would be stored
  // and then ignored, and the note and every later email would keep the piece copied on day one.
  //
  // Strip the tag whatever happens. Leaving it on would re-copy on every subsequent draft save, and
  // a failure that keeps retrying itself forever is worse than one that shows up in the log once.
  if (tags.includes('repair-resync-items')) {
    const token = await getShopifyToken();
    try {
      const specs = await resolveRepairSpecs(draft, token);
      console.log(specs
        ? `✅ Repair pieces re-copied for ${draft.name}`
        : `⚠️  Repair pieces resync found nothing to copy for ${draft.name}`);
    } catch (err) {
      console.error(`❌ Repair pieces resync failed for ${draft.name}:`, err.message);
    }
    tags = tags.filter(t => t !== 'repair-resync-items');
    await updateDraftOrderTags(draft.id, tags, token);
    // Re-read: the copy above rewrote the line-item properties, and every trigger below renders its
    // item table from them.
    try {
      const { data } = await axios.get(
        `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draft.id}.json`,
        { headers: shopifyHeaders(token), timeout: 10000 }
      );
      draft = data.draft_order || draft;
    } catch (err) {
      console.warn(`repair resync: re-fetch failed for ${draft.name}:`, err.message);
    }
  }

  // ── Trigger 0: intake → HQ notification + customer acknowledgement ────────
  if (tags.includes('repair-intake') && !tags.includes('repair-hq-notified')) {
    console.log(`Repair intake trigger: ${draft.name}`);
    // A missing HQ_EMAIL or a failed HQ send must NOT abort the intake: the customer
    // acknowledgement, the dedup tag, the intake timestamp and the spec copy all used to be
    // skipped along with it, so one Resend hiccup left the draft looking untouched.
    const hqEmail = process.env.HQ_EMAIL;
    if (!hqEmail) console.warn(`⚠️  HQ_EMAIL not set — internal intake mail for ${draft.name} goes to the store only`);
    const shopifyToken    = await getShopifyToken();

    // ── GATE (outside pieces): the inspection must be complete ───────────────
    // The intake form refuses to submit without these, so this only catches a draft tagged
    // repair-outside by hand. Same hold pattern as the order-reference gate below: tag, tell the
    // store once, send the customer nothing. Submitting the form clears the tag and re-fires this.
    if (outside.isOutside(tags)) {
      const lineProps = {};
      for (const p of (draft.line_items?.[0]?.properties || [])) lineProps[p.name] = p.value;
      const missing = outside.missingFromProps(lineProps);
      if (missing.length) {
        if (!tags.includes(outside.MISSING_INSPECTION_TAG)) {
          await updateDraftOrderTags(draft.id, [...tags, outside.MISSING_INSPECTION_TAG], shopifyToken);
          if (STORE_EMAIL) {
            await repairSendEmail({
              internal: true,
              subject: `Action needed — outside-piece inspection incomplete on ${draft.name}`,
              html:    `<div style="font-family:Arial,sans-serif;padding:24px;max-width:520px;">
                <h2 style="font-size:18px;margin:0 0 12px;">Repair intake is on hold</h2>
                <p style="font-size:14px;color:#444;line-height:1.6;margin:0 0 12px;">
                  <strong>${draft.name}</strong> is tagged <code>${outside.OUTSIDE_TAG}</code> but the inspection is missing:
                  <strong>${missing.join(', ')}</strong>.
                </p>
                <p style="font-size:14px;color:#444;line-height:1.6;margin:0;">
                  No emails have been sent to the customer. Open the draft, choose
                  <em>More actions → Outside repair intake</em>, complete it and submit — the intake then runs automatically.
                </p>
              </div>`
            }).catch(err => console.error(`❌ Missing-inspection alert failed for ${draft.name}:`, err.message));
          }
        }
        console.warn(`⛔ Outside repair intake HELD — inspection incomplete on ${draft.name}: ${missing.join(', ')}`);
        return;
      }
    }

    // ── GATE: the original Timanti order reference is MANDATORY ──────────────
    // Every customer-facing repair email shows the real piece — name, variant and
    // image — and all of that is copied from the original order. Without the
    // reference there is nothing to copy and the item table would render the raw
    // custom line item, i.e. the word "repair". So we do not send at all: we tag
    // the draft, tell HQ, and stop. Filling the metafield re-fires this webhook
    // and the intake proceeds normally, because repair-hq-notified is never set.
    const specsCopied = await resolveRepairSpecs(draft, shopifyToken);
    if (!specsCopied) {
      if (!tags.includes('repair-missing-order-ref')) {
        await updateDraftOrderTags(draft.id, [...tags, 'repair-missing-order-ref'], shopifyToken);
        if (STORE_EMAIL) {   // store is the recipient; HQ only rides in CC
          try {
            await repairSendEmail({
              internal: true,
              subject: `Action needed — missing order reference on ${draft.name}`,
              html:    `<div style="font-family:Arial,sans-serif;padding:24px;max-width:520px;">
                <h2 style="font-size:18px;margin:0 0 12px;">Repair intake is on hold</h2>
                <p style="font-size:14px;color:#444;line-height:1.6;margin:0 0 12px;">
                  <strong>${draft.name}</strong> was tagged <code>repair-intake</code> but the metafield
                  <code>custom.repair_order_reference</code> is empty or does not match a Shopify order.
                </p>
                <p style="font-size:14px;color:#444;line-height:1.6;margin:0 0 12px;">
                  No emails have been sent to the customer. Add the original Timanti order number to the
                  draft and save — the intake will then run automatically.
                </p>
                <p style="font-size:13px;color:#888;line-height:1.6;margin:0;">
                  This gate exists because the item name, variant and image on every repair email are copied
                  from that original order.
                </p>
              </div>`
            });
          } catch (err) {
            console.error(`❌ Missing-order-ref HQ alert failed for ${draft.name}:`, err.message);
          }
        }
      }
      console.warn(`⛔ Repair intake HELD — no usable custom.repair_order_reference on ${draft.name}`);
      return;
    }
    // Reference is good and specs are now on the line item, so the emails below
    // can render the real piece. Clear the hold tag if it was set on an earlier pass.
    if (tags.includes('repair-missing-order-ref')) {
      tags = tags.filter(t => t !== 'repair-missing-order-ref');
      await updateDraftOrderTags(draft.id, tags, shopifyToken);
    }

    const customerName    = draft.billing_address?.name || draft.email;
    const customerEmail   = draft.email;
    const customerPhone   = draft.billing_address?.phone || draft.phone || '';
    const itemDesc        = draft.line_items?.[0]?.title || 'Repair service';
    const notes           = outsideEmails.hqNotes(draft, draft.note || '');
    const hmacToken       = generateEstimateToken(draft.id);
    const serverUrl       = process.env.SERVER_URL || 'https://timanti-middleware.fly.dev';
    const approveUrl      = `${serverUrl}/repairs/set-estimate?d=${draft.id}&t=${hmacToken}`;

    let hqEmailFailed = !STORE_EMAIL;
    if (STORE_EMAIL) {   // store is the recipient; HQ only rides in CC
      try {
        await repairSendEmail({
          internal: true,
          subject: `New Repair Intake — ${draft.name} — ${customerName}`,
          html:    buildRepairIntakeHtml({
            customerName, customerEmail, customerPhone, draftRef: draft.name, itemDesc, notes, approveUrl,
            intakeGrossWeight: (await repairContext(draft, shopifyToken)).intakeGrossWeight,
          })
        });
      } catch (err) {
        hqEmailFailed = true;
        console.error(`❌ Intake HQ email failed for ${draft.name}:`, err.message);
      }
    }

    if (customerEmail) {
      try {
        await repairSendEmail({
          to:      customerEmail,
          ccStore: true,
          subject: `We've received your jewellery for repair`,
          html:    buildRepairReceivedHtml({ draftRef: draft.name, items: repairItemsFromDraft(draft, specsCopied),
                                             extraHtml: outsideEmails.receivedExtraHtml(draft) })
        });
      } catch (err) {
        console.error(`❌ Intake ack email failed for ${draft.name}:`, err.message);
      }
    }

    // Tag regardless, so the customer is never acknowledged twice. When the HQ leg failed nobody
    // holds the set-estimate link, so surface that in admin instead of losing it to the logs.
    const intakeTags = [...tags, 'repair-hq-notified'];
    if (hqEmailFailed) intakeTags.push('repair-hq-email-failed');
    await updateDraftOrderTags(draft.id, intakeTags, shopifyToken);
    await writeDraftOrderMetafields(draft.id, { repair_intake_at: new Date().toISOString() }, shopifyToken);
    // Specs were copied BEFORE the sends above (see the gate at the top of this trigger) so the
    // acknowledgement can render the real piece. This used to run here, after the emails, which
    // meant the first email always showed the raw "repair" line item with no image.
    // NOTE: serial is NOT minted at intake (v2). It mints only at repair-complete, and never
    // for free repairs — so abandoned/free intakes never burn a number. See Trigger 3 below.
    console.log(hqEmailFailed
      ? `⚠️  Repair intake: customer ack sent but HQ NOT notified — nobody holds the estimate link for ${draft.name}`
      : `✅ Repair intake: HQ notified + customer ack sent: ${draft.name}`);
    return;
  }

  // ── Trigger 0b: free repair — repair-free (set by form) or free-repair (set by staff directly) ─
  const hasFreeTag = tags.includes('repair-free') || tags.includes('free-repair');
  if (hasFreeTag && !tags.includes('repair-free-notified')) {
    console.log(`Repair free trigger: ${draft.name}`);
    const token         = await getShopifyToken();
    const customerEmail = draft.email;
    const customerName  = draft.billing_address?.name || customerEmail;
    const itemDesc      = draft.line_items?.[0]?.title || 'Repair service';
    const serverUrl     = process.env.SERVER_URL || 'https://timanti-middleware.fly.dev';
    const completeToken = generateCompleteToken(draft.id);
    const completeUrl   = `${serverUrl}/repairs/set-complete?d=${draft.id}&t=${completeToken}`;
    const hqEmail       = process.env.HQ_EMAIL;

    if (customerEmail) {
      try {
        await repairSendEmail({
          to:      customerEmail,
          ccStore: true,
          subject: `Great News — Complimentary Repair Confirmed (${draft.name})`,
          html:    buildRepairFreeHtml({ customerName, draftRef: draft.name, itemDesc })
        });
      } catch (err) {
        console.error(`❌ Free repair customer email failed for ${draft.name}:`, err.message);
      }
    }

    if (STORE_EMAIL) {   // store is the recipient; HQ only rides in CC
      try {
        await repairSendEmail({
          internal: true,
          subject: `Complimentary Repair — ${draft.name} — ${customerName}`,
          html:    buildRepairHqCompleteReadyHtml({
            customerName, draftRef: draft.name, amount: null, completeUrl,
            ...(await repairContext(draft, token)),
          })
        });
      } catch (err) {
        console.error(`❌ Free repair HQ complete-link email failed for ${draft.name}:`, err.message);
      }
    }

    await updateDraftOrderTags(draft.id, [...tags, 'repair-free-notified'], token);
    await resolveRepairSpecs(draft, token);
    console.log(`✅ Free repair confirmed: ${draft.name}`);
    return;
  }

  // ── Trigger 0c: customer approved store payment ────────────────────────────
  if (tags.includes('repair-store-approved') && !tags.includes('repair-store-hq-notified')) {
    console.log(`Repair store-approve trigger: ${draft.name}`);
    const token         = await getShopifyToken();
    const customerEmail = draft.email;
    const customerName  = draft.billing_address?.name || customerEmail;
    const amount        = Math.round(parseFloat(draft.total_price)).toString();
    const serverUrl     = process.env.SERVER_URL || 'https://timanti-middleware.fly.dev';
    const completeToken = generateCompleteToken(draft.id);
    const completeUrl   = `${serverUrl}/repairs/set-complete?d=${draft.id}&t=${completeToken}`;
    const hqEmail       = process.env.HQ_EMAIL;

    if (customerEmail) {
      try {
        await repairSendEmail({
          to:      customerEmail,
          ccStore: true,
          subject: `Your repair charges have been confirmed`,
          html:    buildRepairConfirmedHtml({
            draftRef: draft.name,
            items:    repairItemsFromDraft(draft),
            amount:   Math.round(parseFloat(amount) || 0),
            paid:     false     // approved only — collected at the counter
          })
        });
      } catch (err) {
        console.error(`❌ Store-approve customer email failed for ${draft.name}:`, err.message);
      }
    }

    if (STORE_EMAIL) {   // store is the recipient; HQ only rides in CC
      try {
        await repairSendEmail({
          internal: true,
          // repair-staff-approved: staff took the customer's yes by phone/message (staff_approval.js).
          subject: `Store Payment Approved${tags.includes('repair-staff-approved') ? ' (by staff for customer)' : ''} — ${draft.name} — ${customerName} — Rs.${amount}`,
          html:    buildRepairHqCompleteReadyHtml({
            customerName, draftRef: draft.name, amount, completeUrl,
            ...(await repairContext(draft, token)),
          })
        });
      } catch (err) {
        console.error(`❌ Store-approve HQ email failed for ${draft.name}:`, err.message);
      }
    }

    await updateDraftOrderTags(draft.id, [...tags, 'repair-store-hq-notified'], token);
    console.log(`✅ Store payment approved: ${draft.name}`);
    return;
  }

  // ── Trigger 1: estimate ready ──────────────────────────────────────────────
  if (tags.includes('repair-estimate-ready') && !tags.includes('repair-estimate-sent')) {
    console.log(`Repair estimate trigger: ${draft.name}`);
    const token         = await getShopifyToken();
    const customerEmail = draft.email;
    const customerName  = draft.billing_address?.name || customerEmail;
    const customerPhone = draft.billing_address?.phone || draft.phone || '';
    const amount        = parseFloat(draft.total_price);
    const itemDesc      = draft.line_items?.[0]?.title || 'Repair service';

    let shortUrl;
    try {
      const link = await createPaymentLink({
        draftOrderId: draft.id.toString(),
        amount,
        customerPhone,
        customerName,
        customerEmail
      });
      shortUrl = link.shortUrl;
    } catch (err) {
      console.error(`❌ GoKwik link failed for ${draft.name}:`, err.message);
      return;
    }

    const serverUrl        = process.env.SERVER_URL || 'https://timanti-middleware.fly.dev';
    const storeApproveToken = generateStoreApproveToken(draft.id);
    const approveStoreUrl  = `${serverUrl}/repairs/approve-store?d=${draft.id}&t=${storeApproveToken}`;
    const whatsappUrl      = `https://wa.me/917710968305?text=${encodeURIComponent(`Hi, I have a question about my repair (${draft.name})`)}`;

    try {
      await repairSendEmail({
        to:      customerEmail,
        ccStore: true,
        subject: `Your estimated repair charges`,
        html:    buildRepairEstimateV2Html({
          draftRef:        draft.name,
          items:           repairItemsFromDraft(draft),
          amount:          Math.round(amount),
          paymentUrl:      shortUrl,
          approveStoreUrl,
          whatsappUrl,
          breakdown:       outsideEmails.breakdownFromDraft(draft)
        })
      });
    } catch (err) {
      console.error(`❌ Resend failed for ${draft.name}:`, err.message);
      return;
    }

    await updateDraftOrderTags(draft.id, [...tags, 'repair-estimate-sent'], token);
    // The quoted figure is kept so the ready+final email can still show "Estimated charges"
    // when the final differs and nothing was prepaid.
    await writeDraftOrderMetafields(draft.id, {
      repair_estimate_sent_at: new Date().toISOString(),
      repair_estimate_amount:  String(Math.round(amount))
    }, token);

    console.log(`✅ Repair estimate sent: ${draft.name}`);
    return;
  }

  // ── Trigger 3: repair complete ─────────────────────────────────────────────
  if (tags.includes('repair-complete') && !tags.includes('repair-completion-notified')) {
    console.log(`Repair complete trigger: ${draft.name}`);
    const token         = await getShopifyToken();
    const customerEmail = draft.email;
    const customerName  = draft.billing_address?.name || customerEmail;

    // Read metafields written by set-complete form
    let sequelId    = null;
    let trackingUrl = null;
    let storePickup = false;
    let paidAmount  = 0;
    let finalCost   = null;   // null = never entered; 0 = entered as nothing to charge
    let storedEstimate = null;
    try {
      const { data: mfData } = await axios.get(
        `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draft.id}/metafields.json`,
        { headers: shopifyHeaders(token), timeout: 10000 }
      );
      for (const mf of (mfData.metafields || [])) {
        if (mf.namespace !== 'timanti') continue;
        if (mf.key === 'repair_tracking_id' && mf.value) {
          sequelId    = mf.value;
          trackingUrl = `${SEQUEL_TRACKING_BASE}${sequelId}`;
        }
        if (mf.key === 'repair_store_pickup' && mf.value === 'true') storePickup = true;
        if (mf.key === 'payment_amount')     paidAmount = parseFloat(mf.value) || 0;
        if (mf.key === 'repair_final_cost')  finalCost  = parseEnteredAmount(mf.value);
        if (mf.key === 'repair_estimate_amount') storedEstimate = parseEnteredAmount(mf.value);
      }
    } catch (err) {
      console.warn(`⚠️  Could not fetch metafields for ${draft.name}:`, err.message);
    }

    // ── v2 ready+final email — the ONLY completion email ────────────────────
    // Every completed repair gets this. There is no fallback to the v1 template:
    // a customer's experience must not depend on whether a staff member happened
    // to fill one box. See resolveRepairCompletion for how a missing final is derived.
    // A complimentary repair resolves to 'free' whatever any amount field says.
    const {
      mode: readyFinalMode, effectiveFinal, delta, estimateAmount, derivedFrom
    } = resolveRepairCompletion({
      finalCost,
      paidAmount,
      storedEstimate,
      draftTotal: parseFloat(draft.total_price) || 0,
      isFree:     hasFreeTag
    });
    if (finalCost === null && !hasFreeTag && effectiveFinal > 0) {
      console.log(`[repair-complete] ${draft.name}: no repair_final_cost recorded — derived Rs.${effectiveFinal} from ${derivedFrom}`);
    }

    const serverUrl = process.env.SERVER_URL || 'https://timanti-middleware.fly.dev';
    let refundWalletUrl = null;
    let payBalanceUrl   = null;

    if (readyFinalMode === 'refund') {
      refundWalletUrl = `${serverUrl}/repairs/refund-wallet?d=${draft.id}&t=${generateRefundWalletToken(draft.id)}`;
    }
    if (readyFinalMode === 'balance') {
      // A link for the SHORTFALL only, not the whole repair — the customer already paid
      // the estimate.
      try {
        const link = await createPaymentLink({
          draftOrderId:  draft.id.toString(),
          amount:        Math.abs(delta),
          customerPhone: draft.billing_address?.phone || draft.phone || '',
          customerName,
          customerEmail
        });
        payBalanceUrl = link.shortUrl;
      } catch (err) {
        // Do NOT fall back to the old template. Send the same email without a pay-now
        // link — the copy already offers paying at collection, so the customer still
        // gets a correct, actionable message.
        console.error(`❌ Balance link failed for ${draft.name}: ${err.message} — sending without a pay-now link`);
        payBalanceUrl = null;
      }
    }

    try {
      await repairSendEmail({
        to:      customerEmail,
        ccStore: true,
        subject: `Your jewellery is repaired and ready for collection`,
        html:    buildRepairReadyFinalHtml({
          draftRef:       draft.name,
          items:          repairItemsFromDraft(draft),
          mode:           readyFinalMode,
          estimateAmount: Math.round(estimateAmount),
          finalAmount:    Math.round(effectiveFinal),
          delta:          Math.abs(delta),
          refundWalletUrl,
          payBalanceUrl,
          trackingId:     sequelId,
          trackingUrl,
          extraHtml:      outsideEmails.readyExtraHtml(draft)
        })
      });
    } catch (err) {
      console.error(`❌ Resend failed (ready+final) for ${draft.name}:`, err.message);
      return;
    }

    await updateDraftOrderTags(draft.id, [...tags, 'repair-completion-notified'], token);
    await writeDraftOrderMetafields(draft.id, {
      repair_completed_at: new Date().toISOString()
    }, token);

    // v2 serialization: mint the service serial at completion (the repair's finalize point).
    // Paid → customer_service (TS); free/complimentary → free_service (FS), a separate counter.
    // Idempotent + non-blocking.
    if (assignRepairSerial) { try { await assignRepairSerial(draft, { free: hasFreeTag }); } catch (_) {} }

    console.log(`✅ Repair completion notified (${readyFinalMode}): ${draft.name} — paid Rs.${paidAmount}, final Rs.${effectiveFinal}, delta Rs.${delta}${sequelId ? `, Sequel ${sequelId}` : ''}`);
  }
}

function registerRepairRoutes(app, getShopifyToken) {

  // Outside-piece intake form and photo upload.
  require('./outside/routes').register(app);

  // Staff recording a customer's verbal yes to an estimate ("Approve repair estimate" action).
  require('./staff_approval').register(app);

  // ── Line items on the linked repair order ──────────────────────────────────
  // WHY THIS LOOKUP LIVES HERE AND NOT IN THE EXTENSION
  // The picker used to call the Admin API straight from the browser. The Metafield Manager app
  // holds `read_orders`, which Shopify scopes to the last 60 days, and an order outside that
  // window is not an error — it is simply absent from the result. A repair is almost always
  // intake on an older piece, so the picker said "No pieces found" for every genuine case and
  // appeared to work only because the orders being tested happened to be recent. This service's
  // token carries `read_all_orders`, so the same lookup done here resolves an order from any year.
  app.get('/api/repairs/order-items', async (req, res) => {
    try {
      const authHeader = String(req.headers.authorization || '');
      verifySessionToken(authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '', {
        clientId:     process.env.MFM_CLIENT_ID || MFM_CLIENT_ID,
        // Whichever of these actually signed the token wins. SHOPIFY_CLIENT_SECRET is tried
        // because the extension may have been created under the same app as the
        // client-credentials one already configured here -- if so, nothing new needs setting.
        // MFM_CLIENT_SECRET may hold SEVERAL comma-separated secrets. An app can carry more than
        // one valid secret at a time, and the Dev Dashboard and `app env show` have been seen
        // reporting DIFFERENT ones for the same app -- so rather than guess which one signs the
        // token, set them all and let the matching one win.
        clientSecrets: [
          ...String(process.env.MFM_CLIENT_SECRET || '').split(',').map(function (x) { return x.trim(); }),
          process.env.SHOPIFY_CLIENT_SECRET,
        ],
        shopDomain:   process.env.SHOPIFY_STORE_URL,
      });
    } catch (e) {
      // An unset secret is a deployment fault, not a caller fault. 503 so it reads as "this is
      // not configured here" rather than sending staff hunting for a permissions problem.
      const notConfigured = e.message === 'not configured';
      console.warn(`[repair-items] auth refused: ${e.message}`);
      // The reason is echoed deliberately. It names no secret, and it is the difference between
      // "this deployment is missing a setting" and "the app was built with a different secret" --
      // which otherwise takes a log dig to tell apart, with staff staring at a blank picker.
      // On a signature failure, say WHICH app minted the token. Without it, 'bad signature' is
      // indistinguishable between 'wrong secret for our app' and 'a token from a different app',
      // and the two need opposite fixes. Claims only -- no secret is derivable from these.
      const claims = /signature/.test(e.message)
        ? peekClaims(String(req.headers.authorization || '').replace(/^Bearer /, '').trim())
        : null;
      if (claims) console.warn(`[repair-items] token alg=${claims.alg} aud=${claims.aud} dest=${claims.dest}`);
      return res.status(notConfigured ? 503 : 401).json({
        error: notConfigured
          ? 'order lookup is not configured on this deployment (no app secret set)'
          : `this admin session was not accepted (${e.message})`
            + (claims ? ` [alg ${claims.alg}, app ${claims.aud}]` : ''),
        ...(claims ? { token: claims } : {}),
      });
    }

    const ref = String(req.query.ref || '').trim();
    if (!ref) return res.status(400).json({ error: 'Pass ?ref=<order number>.' });

    try {
      const token = await getShopifyToken();
      // The same call the repair note itself makes: name= matches with or without the leading #,
      // and status=any is what reaches a fulfilled or archived order — which every piece coming
      // back for repair is.
      const { data } = await axios.get(
        `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/orders.json?name=${encodeURIComponent(ref)}&status=any&limit=1`,
        { headers: shopifyHeaders(token), timeout: 10000 }
      );
      const order = data.orders?.[0];
      // Not an error: a reference that resolves to nothing is a mistyped order number, and the
      // picker says so in its own words.
      if (!order) return res.json({ order: null, items: [] });

      return res.json({
        order: order.name,
        items: (order.line_items || []).map(li => ({
          // Bare numeric id. custom.repair_items stores these, and every other read of this order
          // in this module goes over REST and sees the same number — GraphQL's gid would not match.
          id:           String(li.id),
          title:        li.title || '',
          sku:          li.sku || '',
          quantity:     li.quantity || 1,
          variantTitle: li.variant_title || '',
        })),
      });
    } catch (e) {
      console.error(`[repair-items] ${ref}: ${e.message}`);
      return res.status(502).json({ error: `Couldn't read ${ref} from Shopify.` });
    }
  });

  // ── Estimate approval form ─────────────────────────────────────────────────
  app.get('/repairs/set-estimate', async (req, res) => {
    const { d: draftId, t: hmacToken } = req.query;
    if (!draftId || hmacToken !== generateEstimateToken(draftId)) {
      return res.status(400).send('<h2 style="font-family:sans-serif;padding:40px;">Invalid or expired link.</h2>');
    }
    try {
      const shopifyToken = await getShopifyToken();
      const { data } = await axios.get(
        `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draftId}.json`,
        { headers: shopifyHeaders(shopifyToken), timeout: 10000 }
      );
      const d = data.draft_order;
      const customerName  = d.billing_address?.name || d.email || 'Customer';
      const customerEmail = d.email || '';
      const customerPhone = d.billing_address?.phone || d.phone || '';
      const itemDesc      = d.line_items?.[0]?.title || 'Repair service';
      const notes         = d.note || '';
      // A draft already tagged complimentary opens with the box ticked and the money field locked,
      // so the form cannot be used to put a price back on a repair that was agreed as free.
      const alreadyFree   = /(^|,)\s*(repair-free|free-repair)\s*(,|$)/i.test(d.tags || '');
      // Prefill the breakdown's metal rate with today's sale rate for the piece's karat. Best
      // effort: an unknown karat or an unreadable table just leaves the box for staff to type.
      const metalStr = (d.line_items?.[0]?.properties || []).find(p => p.name === '_variant_title')?.value || '';
      let ratePerGram = null;
      try {
        const k = outsideForms.karatOf(metalStr);
        if (k) ratePerGram = buyingRateFor(await getBuyingRateTable(), k);
      } catch (_) { /* leave the rate blank */ }

      res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width">
  <title>Set Estimate — ${d.name}</title>
  <style>
    * { box-sizing: border-box; }
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: #f4f4f4; margin: 0; padding: 40px 20px; }
    .card { background: #fff; border-radius: 8px; max-width: 480px; margin: 0 auto; padding: 32px; box-shadow: 0 2px 8px rgba(0,0,0,0.08); }
    .logo { text-align: center; margin-bottom: 24px; }
    .logo img { width: 120px; }
    h2 { font-size: 20px; margin: 0 0 4px 0; }
    .ref { font-size: 13px; color: #999; margin: 0 0 24px 0; }
    .info-table { width: 100%; border-collapse: collapse; margin-bottom: 24px; font-size: 13px; }
    .info-table td { padding: 6px 0; vertical-align: top; }
    .info-table td:first-child { color: #888; width: 110px; }
    .info-table td:last-child { color: #222; }
    .divider { border: none; border-top: 1px solid #eee; margin: 16px 0; }
    label { display: block; font-size: 13px; font-weight: 500; margin-bottom: 6px; }
    .prefix-input { display: flex; border: 1px solid #ccc; border-radius: 6px; }
    .prefix-input span { background: #f0f0f0; padding: 10px 12px; font-size: 15px; color: #555; border-right: 1px solid #ccc; border-radius: 6px 0 0 6px; flex-shrink: 0; }
    .prefix-input input { border: none; outline: none; padding: 10px 12px; font-size: 15px; width: 100%; border-radius: 0 6px 6px 0; min-width: 0; }
    button { margin-top: 20px; width: 100%; background: #000; color: #fff; border: none; border-radius: 6px; padding: 14px; font-size: 15px; font-weight: 500; cursor: pointer; }
    button:hover { background: #222; }
    .notes-box { background: #f9f9f9; border-left: 3px solid #fc7d27; padding: 10px 14px; font-size: 13px; color: #444; margin-bottom: 0; white-space: pre-wrap; }
    .hint { font-size: 12px; color: #999; margin-top: 6px; }
    .opt-label { font-size: 12px; color: #999; font-weight: 400; }
  </style>
</head>
<body>
  <div class="card">
    <div class="logo"><img src="https://cdn.shopify.com/s/files/1/0775/8322/0993/files/Timanti_Logo_Black.jpg?v=1766506323" alt="Timanti"></div>
    <h2>Set Repair Estimate</h2>
    <p class="ref">${d.name}</p>
    <table class="info-table">
      <tr><td>Customer</td><td>${customerName}</td></tr>
      <tr><td>Email</td><td>${customerEmail}</td></tr>
      ${customerPhone ? `<tr><td>Phone</td><td>${customerPhone}</td></tr>` : ''}
      <tr><td>Item</td><td>${itemDesc}</td></tr>
    </table>
    ${notes ? `<hr class="divider"><label>Staff Notes</label><div class="notes-box">${notes.replace(/\n/g, '<br>')}</div><hr class="divider">` : '<hr class="divider">'}
    <form method="POST" action="/repairs/set-estimate">
      <input type="hidden" name="draftId" value="${draftId}">
      <input type="hidden" name="token" value="${hmacToken}">
      <div id="amountWrap"${alreadyFree ? ' style="opacity:0.35;"' : ''}>
        <label for="amount">Estimate Amount (₹)</label>
        <div class="prefix-input"${alreadyFree ? ' style="background:#f0f0f0;"' : ''} id="amountBox">
          <span>₹</span>
          <input id="amount" name="amount" type="text" inputmode="decimal" placeholder="e.g. 1500"
                 ${alreadyFree ? 'value="0" readonly tabindex="-1" style="background:#f0f0f0; cursor:not-allowed;"' : 'required'}>
        </div>
        <p class="hint" id="freeHint"${alreadyFree ? '' : ' style="display:none;"'}>Complimentary repair — there is nothing to charge, so the amount is locked at ₹0.</p>
      </div>
      <div style="margin-top:16px;">
        <label for="skuId">SKU / Design ID <span class="opt-label">(optional — appears on repair note)</span></label>
        <input id="skuId" name="skuId" type="text" placeholder="e.g. TM-RG-001">
      </div>
      ${outsideForms.estimateBreakdownHtml({ metal: metalStr, ratePerGram })}
      <div style="margin-top:16px; padding:12px 16px; background:#fff3cd; border-radius:6px; border:1px solid #ffc107;">
        <label style="display:flex; align-items:center; gap:10px; cursor:pointer; font-size:13px; font-weight:500; margin:0;">
          <input type="checkbox" name="free" value="true" id="freeCheck" onchange="toggleFree(this)"${alreadyFree ? ' checked' : ''} style="width:16px; height:16px; cursor:pointer;">
          This repair is our mistake — mark as free (no charge to customer)
        </label>
      </div>
      <button type="submit">Send Estimate to Customer</button>
    </form>
    <script>
    function toggleFree(cb) {
      var wrap = document.getElementById('amountWrap');
      var box = document.getElementById('amountBox');
      var input = document.getElementById('amount');
      var hint = document.getElementById('freeHint');
      var btn = document.querySelector('button[type="submit"]');
      wrap.style.opacity = cb.checked ? '0.35' : '1';
      box.style.background = cb.checked ? '#f0f0f0' : '';
      // readonly, not just dimmed: a dimmed box still takes typing, and the figure typed into it
      // was reaching the draft as a real price on a repair the store had just marked free.
      input.readOnly = cb.checked;
      input.tabIndex = cb.checked ? -1 : 0;
      input.style.background = cb.checked ? '#f0f0f0' : '';
      input.style.cursor = cb.checked ? 'not-allowed' : '';
      input.required = !cb.checked;
      input.value = cb.checked ? '0' : '';
      hint.style.display = cb.checked ? '' : 'none';
      btn.textContent = cb.checked ? 'Mark as Free & Notify Customer' : 'Send Estimate to Customer';
    }
    </script>
  </div>
</body>
</html>`);
    } catch (err) {
      console.error('set-estimate GET error:', err.response?.data || err.message);
      res.status(500).send('<h2 style="font-family:sans-serif;padding:40px;">Server error — try again.</h2>');
    }
  });

  app.post('/repairs/set-estimate', async (req, res) => {
    const body = typeof req.body === 'string' ? Object.fromEntries(new URLSearchParams(req.body)) : (req.body || {});
    const { draftId, token: hmacToken, amount, free, skuId } = body;
    if (!draftId || hmacToken !== generateEstimateToken(draftId)) {
      return res.status(400).send('<h2 style="font-family:sans-serif;padding:40px;">Invalid or expired link.</h2>');
    }
    const isFree = free === 'true';
    // An itemised estimate is authoritative: the price is the sum of its rows, whatever the amount
    // box says, so the customer is never charged a figure that differs from what was itemised.
    const breakdown = isFree ? [] : outsideForms.parseBreakdown(body.costLines);
    const parsedAmount = isFree ? 0
      : breakdown.length ? outside.costTotal(breakdown)
      : parseFloat(String(amount || '').replace(/,/g, ''));
    if (!isFree && (!parsedAmount || parsedAmount <= 0)) {
      return res.status(400).send('<h2 style="font-family:sans-serif;padding:40px;">Invalid amount.</h2>');
    }
    try {
      const shopifyToken = await getShopifyToken();

      const { data: fetchData } = await axios.get(
        `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draftId}.json`,
        { headers: shopifyHeaders(shopifyToken), timeout: 10000 }
      );
      const draft       = fetchData.draft_order;
      const currentTags = (draft.tags || '').split(',').map(t => t.trim()).filter(Boolean);

      const firstItem = draft.line_items?.[0];
      let baseProps = firstItem ? (firstItem.properties || []) : [];
      if (skuId && skuId.trim()) {
        baseProps = baseProps.filter(p => p.name !== '_sku_id');
        baseProps.push({ name: '_sku_id', value: skuId.trim() });
      }
      // Always replaced, never merged: a re-sent estimate without rows must not keep printing the
      // old breakdown under a new total.
      baseProps = baseProps.filter(p => p.name !== '_cost_lines');
      if (breakdown.length) baseProps.push({ name: '_cost_lines', value: outside.formatCostLines(breakdown) });
      const lineItems = firstItem
        ? [{ id: firstItem.id, title: firstItem.title, quantity: firstItem.quantity, price: parsedAmount.toFixed(2), properties: baseProps },
           ...draft.line_items.slice(1).map(li => ({ id: li.id }))]
        : draft.line_items;

      if (isFree) {
        // Free path: add repair-free, skip GoKwik
        const newTags = currentTags.filter(t => t !== 'repair-free').concat(['repair-free']);
        await axios.put(
          `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draftId}.json`,
          { draft_order: { id: Number(draftId), line_items: lineItems, tags: newTags.join(', ') } },
          { headers: shopifyHeaders(shopifyToken), timeout: 10000 }
        );
        console.log(`✅ Free repair marked: ${draft.name} — repair-free added`);

        return res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Marked as Free</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: #f4f4f4; margin: 0; padding: 40px 20px; }
    .card { background: #fff; border-radius: 8px; max-width: 420px; margin: 0 auto; padding: 40px 32px; text-align: center; box-shadow: 0 2px 8px rgba(0,0,0,0.08); }
    .check { font-size: 48px; margin-bottom: 16px; }
    h2 { margin: 0 0 12px 0; font-size: 20px; }
    p { color: #555; font-size: 14px; line-height: 1.6; }
  </style>
</head>
<body>
  <div class="card">
    <div class="check">✅</div>
    <h2>Marked as complimentary repair</h2>
    <p>The customer will receive a "no charge" email for <strong>${draft.name}</strong> and your team will receive the "Mark Complete" link when the repair is ready.</p>
    <p style="margin-top:16px; font-size:12px; color:#999;">You can close this tab.</p>
  </div>
</body>
</html>`);
      }

      // Paid path: add repair-estimate-ready, GoKwik link fires via webhook
      const newTags = currentTags.filter(t => t !== 'repair-estimate-ready').concat(['repair-estimate-ready']);
      await axios.put(
        `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draftId}.json`,
        { draft_order: { id: Number(draftId), line_items: lineItems, tags: newTags.join(', ') } },
        { headers: shopifyHeaders(shopifyToken), timeout: 10000 }
      );
      console.log(`✅ Estimate set for ${draft.name}: ₹${parsedAmount} — repair-estimate-ready added`);

      res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Estimate Sent</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: #f4f4f4; margin: 0; padding: 40px 20px; }
    .card { background: #fff; border-radius: 8px; max-width: 420px; margin: 0 auto; padding: 40px 32px; text-align: center; box-shadow: 0 2px 8px rgba(0,0,0,0.08); }
    .check { font-size: 48px; margin-bottom: 16px; }
    h2 { margin: 0 0 12px 0; font-size: 20px; }
    p { color: #555; font-size: 14px; line-height: 1.6; }
    .amount { font-size: 28px; font-weight: 600; color: #000; margin: 16px 0; }
  </style>
</head>
<body>
  <div class="card">
    <div class="check">✅</div>
    <h2>Estimate sent to customer</h2>
    <div class="amount">&#x20B9;${Math.round(parsedAmount).toLocaleString('en-IN')}</div>
    <p>The customer will receive their estimate email and payment link for <strong>${draft.name}</strong> shortly.</p>
    <p style="margin-top:16px; font-size:12px; color:#999;">You can close this tab.</p>
  </div>
</body>
</html>`);
    } catch (err) {
      console.error('set-estimate POST error:', err.response?.data || err.message);
      res.status(500).send('<h2 style="font-family:sans-serif;padding:40px;">Server error — try again.</h2>');
    }
  });

  // ── Mark repair complete form ──────────────────────────────────────────────
  app.get('/repairs/set-complete', async (req, res) => {
    const { d: draftId, t: hmacToken } = req.query;
    if (!draftId || hmacToken !== generateCompleteToken(draftId)) {
      return res.status(400).send('<h2 style="font-family:sans-serif;padding:40px;">Invalid or expired link.</h2>');
    }
    try {
      const shopifyToken = await getShopifyToken();
      const { data } = await axios.get(
        `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draftId}.json`,
        { headers: shopifyHeaders(shopifyToken), timeout: 10000 }
      );
      const d = data.draft_order;
      const customerName = d.billing_address?.name || d.email || 'Customer';
      const itemDesc     = d.line_items?.[0]?.title || 'Repair service';
      // Pre-fill the final-cost box with the estimate so "nothing changed" is a single click.
      const estimateAmount = Math.round(parseFloat(d.total_price) || 0).toString();
      // A repair already agreed as free has no cost to revise, so the money box is locked rather
      // than merely dimmed. (On the ESTIMATE form dimming is right, because a figure quoted then can
      // still legitimately change by the time the work is done — here it cannot.)
      const isFreeRepair = /(^|,)\s*(repair-free|free-repair)\s*(,|$)/i.test(d.tags || '');
      // Outside pieces must account for every gram of change against the weight taken at intake.
      const isOutsidePiece = outside.isOutside(d.tags);
      const intakeWeight = (d.line_items?.[0]?.properties || []).find(p => p.name === '_intake_gross_wt')?.value || '';

      res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width">
  <title>Mark Complete — ${d.name}</title>
  <style>
    * { box-sizing: border-box; }
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: #f4f4f4; margin: 0; padding: 40px 20px; }
    .card { background: #fff; border-radius: 8px; max-width: 480px; margin: 0 auto; padding: 32px; box-shadow: 0 2px 8px rgba(0,0,0,0.08); }
    .logo { text-align: center; margin-bottom: 24px; }
    .logo img { width: 120px; }
    h2 { font-size: 20px; margin: 0 0 4px 0; }
    .ref { font-size: 13px; color: #999; margin: 0 0 24px 0; }
    .info-table { width: 100%; border-collapse: collapse; margin-bottom: 24px; font-size: 13px; }
    .info-table td { padding: 6px 0; vertical-align: top; }
    .info-table td:first-child { color: #888; width: 110px; }
    .info-table td:last-child { color: #222; }
    .divider { border: none; border-top: 1px solid #eee; margin: 16px 0; }
    label { display: block; font-size: 13px; font-weight: 500; margin-bottom: 6px; }
    .opt-label { font-size: 12px; color: #999; font-weight: 400; }
    input[type="text"] { border: 1px solid #ccc; border-radius: 6px; padding: 10px 12px; font-size: 15px; width: 100%; outline: none; }
    input[type="text"]:focus { border-color: #000; }
    button { margin-top: 20px; width: 100%; background: #000; color: #fff; border: none; border-radius: 6px; padding: 14px; font-size: 15px; font-weight: 500; cursor: pointer; }
    button:hover { background: #222; }
    .hint { font-size: 12px; color: #999; margin-top: 6px; }
  </style>
</head>
<body>
  <div class="card">
    <div class="logo"><img src="https://cdn.shopify.com/s/files/1/0775/8322/0993/files/Timanti_Logo_Black.jpg?v=1766506323" alt="Timanti"></div>
    <h2>Mark Repair Complete</h2>
    <p class="ref">${d.name}</p>
    <table class="info-table">
      <tr><td>Customer</td><td>${customerName}</td></tr>
      <tr><td>Item</td><td>${itemDesc}</td></tr>
    </table>
    <hr class="divider">
    <form method="POST" action="/repairs/set-complete">
      <input type="hidden" name="draftId" value="${draftId}">
      <input type="hidden" name="token" value="${hmacToken}">
      <div style="margin-bottom:16px; padding:12px 16px; background:#f0f7ff; border-radius:6px; border:1px solid #b8d4f5;">
        <label style="display:flex; align-items:center; gap:10px; cursor:pointer; font-size:13px; font-weight:500; margin:0;">
          <input type="checkbox" name="storePickup" value="true" id="storePickup" onchange="togglePickup(this)" style="width:16px; height:16px; cursor:pointer;">
          Customer will collect in-store (no shipping required)
        </label>
      </div>
      <div id="shippingSection">
        <label for="sequelId">Sequel Shipment ID <span class="opt-label">(optional)</span></label>
        <input id="sequelId" name="sequelId" type="text" placeholder="e.g. SQ123456789IN">
        <p class="hint">Leave blank if no tracking needed.</p>
      </div>
      <hr style="border:none; border-top:1px solid #eee; margin:20px 0;">
      <label for="finalCost">Final Repair Cost <span class="opt-label">${isFreeRepair ? '(complimentary repair — no charge)' : '(what the repair actually cost)'}</span></label>
      <input id="finalCost" name="finalCost" type="text" inputmode="decimal"
             value="${isFreeRepair ? '0' : estimateAmount}" placeholder="e.g. 3500"
             ${isFreeRepair ? 'readonly tabindex="-1" style="opacity:0.35; background:#f0f0f0; cursor:not-allowed;"' : ''}>
      ${isFreeRepair
        ? `<p class="hint">This repair was marked complimentary, so there is nothing to charge. The field is locked at ₹0.</p>`
        : `<p class="hint">Pre-filled with the estimate. Leave as-is if the cost did not change. Enter on the <strong>same basis as the estimate</strong> you sent the customer (inclusive or exclusive of GST — whichever you quoted).</p>`}
      <hr style="border:none; border-top:1px solid #eee; margin:20px 0;">
      <label>Post-Repair Specs <span class="opt-label">(optional — written to order metafields; pre-repair specs are unchanged)</span></label>
      <div style="display:grid; grid-template-columns:1fr 1fr; gap:12px; margin-bottom:8px;">
        <div>
          <label for="postNetWt" style="font-size:12px; color:#666; margin-bottom:4px;">Net Weight (g)</label>
          <input id="postNetWt" name="postNetWt" type="text" inputmode="decimal" placeholder="e.g. 2.10">
        </div>
        <div>
          <label for="postGrossWt" style="font-size:12px; color:#666; margin-bottom:4px;">Gross Weight (g)</label>
          <input id="postGrossWt" name="postGrossWt" type="text" inputmode="decimal" placeholder="e.g. 2.45">
        </div>
        <div>
          <label for="postDiaCts" style="font-size:12px; color:#666; margin-bottom:4px;">Diamond (cts)</label>
          <input id="postDiaCts" name="postDiaCts" type="text" inputmode="decimal" placeholder="e.g. 0.50">
        </div>
        <div>
          <label for="postGemCts" style="font-size:12px; color:#666; margin-bottom:4px;">Gemstone (cts)</label>
          <input id="postGemCts" name="postGemCts" type="text" inputmode="decimal" placeholder="e.g. 1.20">
        </div>
      </div>
      <p class="hint">Saved as order metafields (custom.gross_wt / net_wt / diamond_cts / gemstone_cts) — shows as "After repair" on the repair note.</p>
      ${isOutsidePiece ? outsideForms.completeReconcileHtml({ intakeWeight }) : ''}
      <button type="submit">Notify Customer &amp; Mark Complete</button>
    </form>
    <script>
    function togglePickup(cb) {
      var sec = document.getElementById('shippingSection');
      var inp = document.getElementById('sequelId');
      sec.style.opacity = cb.checked ? '0.35' : '1';
      inp.disabled = cb.checked;
      if (cb.checked) inp.value = '';
    }
    </script>
  </div>
</body>
</html>`);
    } catch (err) {
      console.error('set-complete GET error:', err.response?.data || err.message);
      res.status(500).send('<h2 style="font-family:sans-serif;padding:40px;">Server error — try again.</h2>');
    }
  });

  app.post('/repairs/set-complete', async (req, res) => {
    const body = typeof req.body === 'string' ? Object.fromEntries(new URLSearchParams(req.body)) : (req.body || {});
    const { draftId, token: hmacToken, sequelId, storePickup, finalCost, postNetWt, postGrossWt, postDiaCts, postGemCts } = body;
    if (!draftId || hmacToken !== generateCompleteToken(draftId)) {
      return res.status(400).send('<h2 style="font-family:sans-serif;padding:40px;">Invalid or expired link.</h2>');
    }
    const isStorePickup = storePickup === 'true';
    try {
      const shopifyToken = await getShopifyToken();

      const { data: fetchData } = await axios.get(
        `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draftId}.json`,
        { headers: shopifyHeaders(shopifyToken), timeout: 10000 }
      );
      const draft       = fetchData.draft_order;
      const currentTags = (draft.tags || '').split(',').map(t => t.trim()).filter(Boolean);

      // Outside piece: refuse BEFORE writing anything if the weight change is not accounted for,
      // so a bounced form leaves the draft exactly as it was.
      let wtReconcile = null;
      if (outside.isOutside(currentTags)) {
        const intakeWeight = (draft.line_items?.[0]?.properties || []).find(p => p.name === '_intake_gross_wt')?.value;
        const rc = outsideForms.parseCompleteReconcile(body, intakeWeight);
        if (rc.error) {
          return res.status(400).send(`<h2 style="font-family:sans-serif;padding:40px;">${rc.error}<br><small style="color:#888;font-weight:400;">Go back, correct it and submit again.</small></h2>`);
        }
        wtReconcile = rc.line;
      }

      // Process metafields (timanti namespace) — written before repair-complete tag so webhook sees them
      const completeMf = {};
      if (!isStorePickup && sequelId && sequelId.trim()) completeMf.repair_tracking_id  = sequelId.trim();
      if (isStorePickup)                                  completeMf.repair_store_pickup = 'true';
      // Final cost as entered by HQ at completion. Recorded on the SAME basis as the estimate
      // (see the form hint), so the delta against payment_amount is a like-for-like comparison
      // and stays correct whichever GST basis the estimate was quoted on.
      // "0" is recorded as 0 (nothing to charge); only a blank box is left unrecorded.
      const enteredFinal = parseEnteredAmount(finalCost);
      if (enteredFinal !== null) {
        completeMf.repair_final_cost = String(Math.round(enteredFinal));
      }
      if (Object.keys(completeMf).length > 0) {
        await writeDraftOrderMetafields(draft.id, completeMf, shopifyToken);
      }

      // Post-repair specs → existing custom.* metafield definitions on draft order
      const postSpecs = {};
      if (postGrossWt?.trim()) postSpecs.gross_weight_g     = postGrossWt.trim();
      if (postNetWt?.trim())   postSpecs.net_metal_weight_g = postNetWt.trim();
      if (postDiaCts?.trim())  postSpecs.totaldiamondweight = postDiaCts.trim();
      if (postGemCts?.trim())  postSpecs.gemstone_weight    = postGemCts.trim();
      if (Object.keys(postSpecs).length > 0) {
        await writeDraftOrderMetafields(draft.id, postSpecs, shopifyToken, 'custom');
        // Mirror onto the line item as well. The repair note reads the metafield first and falls
        // back to these; Order Printer has been seen rendering draft-order metafields as empty at
        // print time, and a property is part of the line itself so it prints whenever the line does.
        const postProps = {};
        if (postSpecs.gross_weight_g)     postProps._post_gross_wt = postSpecs.gross_weight_g;
        if (postSpecs.net_metal_weight_g) postProps._post_net_wt   = postSpecs.net_metal_weight_g;
        if (postSpecs.totaldiamondweight) postProps._post_dia_cts  = postSpecs.totaldiamondweight;
        if (postSpecs.gemstone_weight)    postProps._post_gem_cts  = postSpecs.gemstone_weight;
        if (wtReconcile)                  postProps._wt_reconcile  = wtReconcile;
        try {
          await mergeLineItemProps(draft, postProps, shopifyToken);
        } catch (err) {
          console.warn(`⚠️  post-spec property mirror failed for ${draft.name}: ${err.message}`);
        }
      }

      const newTags    = currentTags.filter(t => t !== 'repair-complete').concat(['repair-complete']);
      await axios.put(
        `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draftId}.json`,
        { draft_order: { id: Number(draftId), tags: newTags.join(', ') } },
        { headers: shopifyHeaders(shopifyToken), timeout: 10000 }
      );

      const specLog = Object.keys(postSpecs).length ? ` specs: ${Object.keys(postSpecs).join(', ')}` : '';
      console.log(`✅ Repair complete marked: ${draft.name}${isStorePickup ? ' [store pickup]' : sequelId ? ` Sequel: ${sequelId.trim()}` : ''}${specLog}`);

      const trackingLine = isStorePickup
        ? `<p>The customer will receive a "please collect at store" email for <strong>${draft.name}</strong>.</p>`
        : (sequelId && sequelId.trim()
          ? `<p>Sequel shipment ID <strong>${sequelId.trim()}</strong> has been saved — the customer will receive a tracking link.</p>`
          : `<p>The customer will receive a "repair is ready" email for <strong>${draft.name}</strong>.</p>`);

      res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Marked Complete</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: #f4f4f4; margin: 0; padding: 40px 20px; }
    .card { background: #fff; border-radius: 8px; max-width: 420px; margin: 0 auto; padding: 40px 32px; text-align: center; box-shadow: 0 2px 8px rgba(0,0,0,0.08); }
    .check { font-size: 48px; margin-bottom: 16px; }
    h2 { margin: 0 0 12px 0; font-size: 20px; }
    p { color: #555; font-size: 14px; line-height: 1.6; }
  </style>
</head>
<body>
  <div class="card">
    <div class="check">✅</div>
    <h2>Repair marked as complete</h2>
    ${trackingLine}
    <p style="margin-top:16px; font-size:12px; color:#999;">You can close this tab.</p>
  </div>
</body>
</html>`);
    } catch (err) {
      console.error('set-complete POST error:', err.response?.data || err.message);
      res.status(500).send('<h2 style="font-family:sans-serif;padding:40px;">Server error — try again.</h2>');
    }
  });

  // ── Approve and pay at store ──────────────────────────────────────────────
  // ── Refund to wallet ───────────────────────────────────────────────────────
  // Customer clicks "Refund to my Timanti wallet" on the ready+final email.
  //
  // The SHEET stays the system of record: this route does not mint anything
  // itself. It gathers what only the draft knows — store code, delta, customer,
  // source order — and posts a voucher-issue request to Apps Script, which
  // appends the CN Log row, allocates the VCH number and calls /api/cn-email to
  // send the customer their voucher. Store code is custom.state_code on the
  // draft, i.e. the store that received the repair.
  app.get('/repairs/refund-wallet', async (req, res) => {
    const { d: draftId, t: hmacToken } = req.query;
    if (!draftId || hmacToken !== generateRefundWalletToken(draftId)) {
      return res.status(400).send('<h2 style="font-family:sans-serif;padding:40px;">Invalid or expired link.</h2>');
    }
    const page = (title, body) => `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
      <title>${title}</title></head>
      <body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#f4f4f4;margin:0;padding:40px 20px;">
      <div style="background:#fff;border-radius:8px;max-width:460px;margin:0 auto;padding:32px;box-shadow:0 2px 8px rgba(0,0,0,.08);text-align:center;">
      ${body}</div></body></html>`;

    try {
      const token = await getShopifyToken();
      const { data } = await axios.get(
        `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draftId}.json`,
        { headers: shopifyHeaders(token), timeout: 10000 }
      );
      const draft = data.draft_order;
      const tags  = (draft.tags || '').split(',').map(t => t.trim()).filter(Boolean);

      if (tags.includes('repair-refund-requested')) {
        return res.send(page('Already requested',
          `<h2 style="font-size:20px;margin:0 0 10px;">Already requested</h2>
           <p style="font-size:14px;color:#555;line-height:1.6;margin:0;">We have your refund request for <strong>${draft.name}</strong> and your voucher is on its way. No need to click again.</p>`));
      }

      // Everything the sheet cannot work out on its own.
      const { data: mfData } = await axios.get(
        `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draftId}/metafields.json`,
        { headers: shopifyHeaders(token), timeout: 10000 }
      );
      const mf = {};
      for (const m of (mfData.metafields || [])) mf[`${m.namespace}.${m.key}`] = m.value;

      const paid      = parseFloat(mf['timanti.payment_amount']    || '0');
      const finalCost = parseFloat(mf['timanti.repair_final_cost']  || '0');
      const delta     = Math.round(paid - finalCost);
      // Store that received the repair. Compound code, e.g. KA-HSR.
      const storeCode = mf['custom.state_code'] || null;
      const sourceOrder = mf['custom.repair_order_reference'] || draft.name;

      if (!(delta > 0)) {
        return res.send(page('Nothing to refund',
          `<h2 style="font-size:20px;margin:0 0 10px;">Nothing to refund</h2>
           <p style="font-size:14px;color:#555;line-height:1.6;margin:0;">Our records show no refundable amount on <strong>${draft.name}</strong>. Please contact us and we will check for you.</p>`));
      }
      if (!storeCode) {
        console.error(`refund-wallet: no custom.state_code on ${draft.name} — cannot issue a voucher without a store code`);
        return res.send(page('We are on it',
          `<h2 style="font-size:20px;margin:0 0 10px;">We have your request</h2>
           <p style="font-size:14px;color:#555;line-height:1.6;margin:0;">Our team will confirm your voucher shortly.</p>`));
      }
      // Deliberately NOT APPS_SCRIPT_URL — that is the PO Tracker web app, which only handles
      // append/update and would swallow an issue_voucher post without complaint. The CN Log lives
      // in the Exchange Calculator, a different Apps Script project with its own web app URL.
      // No fallback: posting a voucher request to the PO sheet fails silently, which is worse than
      // not sending it at all.
      if (!process.env.EXCHANGE_APPS_SCRIPT_URL) {
        console.error('refund-wallet: EXCHANGE_APPS_SCRIPT_URL not set — cannot reach the Exchange Calculator sheet that owns the CN Log');
        return res.send(page('We are on it',
          `<h2 style="font-size:20px;margin:0 0 10px;">We have your request</h2>
           <p style="font-size:14px;color:#555;line-height:1.6;margin:0;">Our team will confirm your voucher shortly.</p>`));
      }

      await axios.post(process.env.EXCHANGE_APPS_SCRIPT_URL, {
        action:         'issue_voucher',
        source:         'repair-refund',
        draft_ref:      draft.name,
        store_code:     storeCode,
        value:          delta,
        customer_name:  draft.billing_address?.name || draft.email,
        customer_email: draft.email,
        source_order:   sourceOrder
      }, { headers: { 'Content-Type': 'application/json' }, timeout: 15000 });

      await updateDraftOrderTags(draft.id, [...tags, 'repair-refund-requested', 'repair-refund-wallet'], token);
      await writeDraftOrderMetafields(draft.id, {
        repair_refund_choice:       'wallet',
        repair_refund_requested_at: new Date().toISOString()
      }, token);

      console.log(`✅ Wallet refund requested: ${draft.name} — Rs.${delta} @ ${storeCode} → sheet`);
      return res.send(page('Refund requested',
        `<h2 style="font-size:20px;margin:0 0 10px;">Your voucher is on its way</h2>
         <p style="font-size:14px;color:#555;line-height:1.6;margin:0 0 12px;">We are issuing a Timanti voucher for <strong>Rs.${delta}</strong> against <strong>${draft.name}</strong>.</p>
         <p style="font-size:13px;color:#888;line-height:1.6;margin:0;">You will receive it by email shortly. It is valid for 365 days and can be used online or in store.</p>`));
    } catch (err) {
      console.error('refund-wallet error:', err.response?.data || err.message);
      return res.status(200).send(page('We are on it',
        `<h2 style="font-size:20px;margin:0 0 10px;">We have your request</h2>
         <p style="font-size:14px;color:#555;line-height:1.6;margin:0;">Something went wrong at our end, but your request is logged. Our team will be in touch to confirm your voucher.</p>`));
    }
  });

  app.get('/repairs/approve-store', async (req, res) => {
    const { d: draftId, t: hmacToken } = req.query;
    if (!draftId || hmacToken !== generateStoreApproveToken(draftId)) {
      return res.status(400).send('<h2 style="font-family:sans-serif;padding:40px;">Invalid or expired link.</h2>');
    }
    try {
      const shopifyToken = await getShopifyToken();
      const { data } = await axios.get(
        `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draftId}.json`,
        { headers: shopifyHeaders(shopifyToken), timeout: 10000 }
      );
      const d = data.draft_order;
      const existingTags = (d.tags || '').split(',').map(t => t.trim()).filter(Boolean);
      const amount = Math.round(parseFloat(d.total_price)).toLocaleString('en-IN');

      if (existingTags.includes('repair-store-approved')) {
        return res.send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Already Confirmed</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#f4f4f4;margin:0;padding:40px 20px;}
.card{background:#fff;border-radius:8px;max-width:420px;margin:0 auto;padding:40px 32px;text-align:center;box-shadow:0 2px 8px rgba(0,0,0,0.08);}
h2{margin:0 0 12px;font-size:20px;}p{color:#555;font-size:14px;line-height:1.6;}</style>
</head><body><div class="card">
  <div style="font-size:48px;margin-bottom:16px;">✅</div>
  <h2>Already confirmed</h2>
  <p>Your repair <strong>${d.name}</strong> has already been approved. Our team is on it.</p>
  <p style="margin-top:16px;font-size:12px;color:#999;">You can close this tab.</p>
</div></body></html>`);
      }

      res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width">
  <title>Approve Repair — ${d.name}</title>
  <style>
    * { box-sizing: border-box; }
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: #f4f4f4; margin: 0; padding: 40px 20px; }
    .card { background: #fff; border-radius: 8px; max-width: 480px; margin: 0 auto; padding: 32px; box-shadow: 0 2px 8px rgba(0,0,0,0.08); }
    .logo { text-align: center; margin-bottom: 24px; }
    .logo img { width: 120px; }
    h2 { font-size: 20px; margin: 0 0 8px 0; }
    p { color: #555; font-size: 14px; line-height: 1.6; margin: 0 0 16px 0; }
    .amount-box { background: #f9f9f9; border: 1px solid #e0e0e0; border-radius: 8px; padding: 20px; text-align: center; margin: 20px 0; }
    .amount-box .label { font-size: 12px; color: #999; margin-bottom: 4px; }
    .amount-box .amount { font-size: 28px; font-weight: 600; color: #000; }
    .note { background: #f0f7ff; border-left: 4px solid #007bff; padding: 12px 16px; font-size: 13px; color: #444; margin: 16px 0; border-radius: 0 6px 6px 0; }
    button { width: 100%; background: #000; color: #fff; border: none; border-radius: 6px; padding: 14px; font-size: 15px; font-weight: 500; cursor: pointer; }
    button:hover { background: #222; }
  </style>
</head>
<body>
  <div class="card">
    <div class="logo"><img src="https://cdn.shopify.com/s/files/1/0775/8322/0993/files/Timanti_Logo_Black.jpg?v=1766506323" alt="Timanti"></div>
    <h2>Approve Repair — Pay at Store</h2>
    <p>By confirming below, you agree to proceed with the repair for <strong>${d.name}</strong> and settle payment when you collect your jewellery.</p>
    <div class="amount-box">
      <div class="label">Amount due at collection</div>
      <div class="amount">&#x20B9;${amount}</div>
    </div>
    <div class="note">Our team will begin the repair immediately. You'll receive a notification when your piece is ready.</div>
    <form method="POST" action="/repairs/approve-store">
      <input type="hidden" name="draftId" value="${draftId}">
      <input type="hidden" name="token" value="${hmacToken}">
      <button type="submit">Confirm — I'll Pay at the Store</button>
    </form>
  </div>
</body>
</html>`);
    } catch (err) {
      console.error('approve-store GET error:', err.response?.data || err.message);
      res.status(500).send('<h2 style="font-family:sans-serif;padding:40px;">Server error — try again.</h2>');
    }
  });

  app.post('/repairs/approve-store', async (req, res) => {
    const body = typeof req.body === 'string' ? Object.fromEntries(new URLSearchParams(req.body)) : (req.body || {});
    const { draftId, token: hmacToken } = body;
    if (!draftId || hmacToken !== generateStoreApproveToken(draftId)) {
      return res.status(400).send('<h2 style="font-family:sans-serif;padding:40px;">Invalid or expired link.</h2>');
    }
    try {
      const shopifyToken = await getShopifyToken();
      const { data: fetchData } = await axios.get(
        `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draftId}.json`,
        { headers: shopifyHeaders(shopifyToken), timeout: 10000 }
      );
      const draft       = fetchData.draft_order;
      const currentTags = (draft.tags || '').split(',').map(t => t.trim()).filter(Boolean);

      if (!currentTags.includes('repair-store-approved')) {
        await axios.put(
          `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/draft_orders/${draftId}.json`,
          { draft_order: { id: Number(draftId), tags: [...currentTags, 'repair-store-approved'].join(', ') } },
          { headers: shopifyHeaders(shopifyToken), timeout: 10000 }
        );
      }

      console.log(`✅ Repair store-approval confirmed by customer: ${draft.name}`);

      res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Approved</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: #f4f4f4; margin: 0; padding: 40px 20px; }
    .card { background: #fff; border-radius: 8px; max-width: 420px; margin: 0 auto; padding: 40px 32px; text-align: center; box-shadow: 0 2px 8px rgba(0,0,0,0.08); }
    .check { font-size: 48px; margin-bottom: 16px; }
    h2 { margin: 0 0 12px 0; font-size: 20px; }
    p { color: #555; font-size: 14px; line-height: 1.6; }
  </style>
</head>
<body>
  <div class="card">
    <div class="check">✅</div>
    <h2>Repair confirmed</h2>
    <p>We've noted that you'll pay at the store. Our team will begin the repair on <strong>${draft.name}</strong> and you'll receive an email when it's ready to collect.</p>
    <p style="margin-top:16px; font-size:12px; color:#999;">You can close this tab.</p>
  </div>
</body>
</html>`);
    } catch (err) {
      console.error('approve-store POST error:', err.response?.data || err.message);
      res.status(500).send('<h2 style="font-family:sans-serif;padding:40px;">Server error — try again.</h2>');
    }
  });

  // ── CN issued email — flag-gated ──────────────────────────────────────────
  app.post('/webhooks/shopify/order-updated', async (req, res) => {
    res.status(200).send('OK');

    if (process.env.CN_EMAIL_ENABLED !== 'true') return;

    const hmac = req.headers['x-shopify-hmac-sha256'];
    if (hmac && !verifyShopifyHmac(req.rawBody, hmac)) {
      console.warn('CN webhook: invalid Shopify HMAC — rejected');
      return;
    }

    try {
      const order = req.body;
      const tags  = (order.tags || '').split(',').map(t => t.trim());
      if (!tags.includes('cn-issued'))       return;
      if (tags.includes('cn-email-sent'))    return;

      const token = await getShopifyToken();
      const { data: mfData } = await axios.get(
        `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/orders/${order.id}/metafields.json`,
        { headers: { 'X-Shopify-Access-Token': token }, timeout: 10000 }
      );

      const mf = {};
      for (const m of (mfData.metafields || [])) {
        if (m.namespace === 'timanti') mf[m.key] = m.value;
      }

      if (!mf.cn_number) {
        console.error(`CN email: no cn_number metafield on order ${order.name} — Apps Script may not have written it yet`);
        return;
      }

      await sendEmail({
        to:      order.email,
        subject: `Your Timanti Credit Note — ${mf.cn_number}`,
        html:    buildVoucherV2Html({
          customerName:  order.billing_address?.name || order.email,
          cnNumber:      mf.cn_number,
          creditValue:   mf.cn_value,
          validUntil:    mf.cn_expiry,
          originalOrder: order.name
        })
      });

      // Tag order so this handler never fires twice for same CN
      const allTags = [...tags, 'cn-email-sent'].join(', ');
      await axios.put(
        `${process.env.SHOPIFY_STORE_URL}/admin/api/2024-01/orders/${order.id}.json`,
        { order: { id: order.id, tags: allTags } },
        { headers: shopifyHeaders(token), timeout: 10000 }
      );

      console.log(`✅ CN email sent: ${mf.cn_number} → ${order.email}`);
    } catch (err) {
      console.error('CN order webhook error:', err.response?.data || err.message);
    }
  });
}

module.exports = {
  registerRepairRoutes, handleRepairPayment, handleRepairDraftUpdate,
  // Exported for repair_items.test.js only. These two are the whole multi-piece contract: what a
  // selection means, and how the delimited spec lists unpack back into rows. Both are pure.
  parseRepairItemIds, repairItemsFromDraft, SPEC_SEP,
  // Exported for outside/outside.test.js: the branch between copying specs and reading them back.
  resolveRepairSpecs,
  // Exported for repair_completion.test.js: the ready+final money branch table.
  resolveRepairCompletion, parseEnteredAmount,
};
