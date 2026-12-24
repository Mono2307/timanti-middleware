'use strict';
/**
 * Old-gold prompt — tells the store, once, that a converted retail sale carries old gold whose
 * B2B invoice (KA → MH) has to be raised.
 *
 * Founder rule (2026-12-24): the old-gold invoice is NEVER raised automatically. Staff raise it with
 * More actions → Old gold invoice (routes.js). What they need is a nudge: a banner on the draft
 * (extensions/issued-draft-guard) and this one email when the draft converts.
 *
 * Called from the draft-completed branch of /api/shopify-draft-updated, after the draft's metafields
 * have been copied to the order. That branch runs on EVERY later update of a completed draft too, so
 * the email is sent once: an in-memory set covers the burst, and the order metafield
 * custom.old_gold_prompt_sent covers restarts. An order that already has its invoice is never prompted.
 */

const { getJson, postJson } = require('../../core/shopify');
const { originAllowed, num } = require('./rules');

const MARK_SENT = 'old_gold_prompt_sent';
const SKIP_TAGS = ['old-gold-invoice', 'dc-issued', 'dc-cancelled', 'b2b-issued', 'b2b-cancelled'];
const _seen = new Set();

const tagList = (tags) => String(tags || '').split(',').map(t => t.trim().toLowerCase()).filter(Boolean);
const customMf = (list = []) => Object.fromEntries(list.filter(m => m.namespace === 'custom').map(m => [m.key, m.value]));

/** The old gold a draft carries, or null when it carries none (or is not a store's retail sale). Pure. */
function oldGoldOf(draftTags, mf) {
  if (tagList(draftTags).some(t => SKIP_TAGS.includes(t))) return null;
  if (!originAllowed(mf.state_code)) return null;
  const purity = num(mf.old_gold_purity), weight = num(mf.old_gold_weight), value = num(mf.old_gold_value);
  if (!(weight > 0) && !(value > 0)) return null;
  return { purity, weight, value, store: String(mf.state_code).trim().toUpperCase() };
}

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const inr = (n) => `₹${Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

function describe(g) {
  return [g.purity ? `${g.purity}K` : null, g.weight > 0 ? `${g.weight} g` : null, g.value > 0 ? inr(g.value) : null]
    .filter(Boolean).join(', ');
}

function emailHtml({ orderName, draftName, g }) {
  return [
    `<p>Order <b>${esc(orderName)}</b> (from draft ${esc(draftName)}) has just been converted and carries <b>old gold</b>: ${esc(describe(g))}.</p>`,
    `<p>Raise its old-gold invoice (${esc(g.store)} → MH-HQ) now: open order ${esc(orderName)} in Shopify → <b>More actions → Old gold invoice</b>, check the figures, and press raise.</p>`,
    `<p>Nothing has been raised automatically. If this old gold should not be invoiced (for example it went against a voucher), ignore this email.</p>`,
  ].join('\n');
}

/**
 * Email the store once if the converted draft carries old gold. Never throws.
 * deps: { sendEmail, storeEmail, log }
 */
async function onDraftConverted(draft, orderId, orderName, deps) {
  const { sendEmail, storeEmail, log } = deps;
  const key = String(orderId);
  if (_seen.has(key)) return { sent: false, reason: 'already handled' };
  try {
    const { metafields: dmf = [] } = await getJson(`draft_orders/${draft.id}/metafields.json`);
    const g = oldGoldOf(draft.tags, customMf(dmf));
    if (!g) { _seen.add(key); return { sent: false, reason: 'no old gold' }; }

    const { metafields: omf = [] } = await getJson(`orders/${orderId}/metafields.json`);
    const o = customMf(omf);
    if (o[MARK_SENT] || o.old_gold_invoice) { _seen.add(key); return { sent: false, reason: 'already prompted or invoiced' }; }

    _seen.add(key);
    await sendEmail({
      to: storeEmail, internal: true,
      subject: `Raise the old-gold invoice for order ${orderName}`,
      html: emailHtml({ orderName, draftName: draft.name, g }),
    });
    await postJson(`orders/${orderId}/metafields.json`, { metafield: {
      namespace: 'custom', key: MARK_SENT, type: 'single_line_text_field', value: new Date().toISOString(),
    } }).catch(e => log.warn('old-gold-prompt', `marker on ${orderName}: ${e.message}`));
    log.info('old-gold-prompt', `store prompted for ${orderName} (${describe(g)})`);
    return { sent: true };
  } catch (e) {
    _seen.delete(key);
    log.warn('old-gold-prompt', `${orderName || orderId}: ${e.message}`);
    return { sent: false, reason: e.message };
  }
}

module.exports = { oldGoldOf, onDraftConverted, emailHtml, MARK_SENT };
