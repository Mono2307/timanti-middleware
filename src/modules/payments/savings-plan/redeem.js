'use strict';

// Savings plan — spending a Savings Scheme Voucher, possibly over several purchases (HQ, 10 Nov 2026:
// "part use allowed, the balance stays on the voucher").
//
// An ordinary voucher is single-use: applied whole, redeemed when its draft converts, its Shopify code
// deleted. A Savings Scheme Voucher (SSV…) differs in three places, and only there:
//
//   apply (in store, server.js handleApplyVoucherTag)
//       only what the bill needs is applied: min(balance, the bill after other credits). The draft's
//       voucher_value is that amount, so the invoice and the collect figures are right as they are.
//   conversion (server.js, the draft-completed lock) / online order (serialization/routes.js freeze)
//       settleUse(): one row in savings_voucher_uses per order (its unique key makes a replayed webhook
//       a no-op), then the balance goes down by what was used.
//         balance left → the ledger row is OPEN again with credit_instruments.remaining = the balance,
//                        and the Shopify code is re-made for the balance (same code, same expiry), so
//                        the customer can use it online again
//         nothing left → redeemed as usual, the code deleted, and the plan's draft moves to
//                        savings-redeemed (the plan row status 'redeemed')
//
// The customer is emailed the balance after every part use.
//
// THE 90-DAY BONUS WINDOW (founder, 28 Nov 2026). Timanti cannot keep the customer's own money, so:
//   - up to day 90 after issue (BONUS_DAYS, issue day + 90, inclusive) the voucher works as above: any
//     number of purchases, the full bonus included.
//   - every rupee spent is split into principal and bonus: the bonus part of a purchase is the bonus
//     RATE (bonus / money paid, 10% on a Rs1,00,000 + Rs10,000 voucher) of the amount, never more than
//     the bonus still unspent; the rest is principal. Rs60,000 spent = Rs54,000 principal + Rs6,000 bonus.
//     The split of each purchase goes on the draft / order (ssv_principal, ssv_bonus) for the invoice.
//   - from day 91 the unspent bonus is gone and the balance is the PRINCIPAL not yet spent (Rs46,000 in
//     the example; Rs1,00,000 if nothing was spent). It is SINGLE USE: one bill takes all of it, so the
//     store refuses it on a smaller studded bill and the online code needs a basket of at least the
//     balance. It stays valid until the voucher's expiry (12 months from issue).
//   - SINGLE USE FROM THE START (founder, 3 Dec 2026): a plan that ended any way other than being seen
//     through to the end (redeemed early, closed for late payments, stopped, taken before maturity on a
//     plan paid ahead) pays a voucher for ONE purchase. Its bonus, if any, still ends after day 90. Like
//     the day-91 balance, one bill takes all of it and a smaller bill is refused. Nothing is stored for
//     this: it is the plan's end_kind (isSingleUsePlan), so it holds for every voucher already issued.
//   - the savings sweep (expireBonuses) makes the day-91 change in the ledger and re-makes the online
//     code; apply and settle work it out themselves too, so nothing depends on the sweep having run.

const { supabase } = require('../../../core/supabase');
const { postJson, deleteJson } = require('../../../core/shopify');
const { log } = require('../../../core/logger');
const { config } = require('../../../core/config');
const creditInstruments = require('../../adjustments/credit_instruments');

const USES = 'savings_voucher_uses';
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const BONUS_DAYS = 90;
const istDay = (ts) => new Date(new Date(ts).getTime() + 5.5 * 3600e3).toISOString().slice(0, 10);
const plusDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400e3).toISOString().slice(0, 10);
// The last day the bonus can be spent (issue day + 90), or null for a row with no issue date.
const bonusUntil = (inst) => (inst && inst.issued_at ? plusDays(istDay(inst.issued_at), BONUS_DAYS) : null);

// Pure: only a plan seen through to the end ('full') pays a voucher that can be spent in parts.
const isSingleUsePlan = (plan) => Boolean(plan && plan.end_kind && plan.end_kind !== 'full');

// The ledger row with single_use set from its plan. Throws if the plan cannot be read.
async function withUseRule(inst, deps = {}) {
  if (!inst) return inst;
  const plan = await (deps.planOf || require('./store').getPlanByVoucher)(inst.serial_code);
  return { ...inst, single_use: isSingleUsePlan(plan) };
}

// Pure: each purchase split into principal and bonus, in order. amounts: what each use took.
function splitUses(inst, amounts) {
  const paid = Number(inst && inst.paid_part) || 0;
  const bonus = Number(inst && inst.bonus_part) || 0;
  const rate = paid > 0 ? bonus / paid : 0;
  let left = bonus;
  return (amounts || []).map((a) => {
    const amount = r2(a);
    const b = r2(Math.max(0, Math.min(left, amount * rate)));
    left = r2(left - b);
    return { amount, principal: r2(amount - b), bonus: b };
  });
}

// Pure: where the voucher stands on `today` after the purchases in `amounts` (oldest first).
//   inWindow, bonusUntil, principalUsed, bonusUsed, principalLeft, bonusLeft,
//   balance     what can be spent now (in the window: what is left; after it: the principal left)
//   singleUse   one bill takes the whole balance: after the window, or inst.single_use (withUseRule)
function position(inst, amounts, today) {
  const parts = splitUses(inst, amounts);
  const principalUsed = r2(parts.reduce((s, x) => s + x.principal, 0));
  const bonusUsed = r2(parts.reduce((s, x) => s + x.bonus, 0));
  const paid = inst && inst.paid_part != null ? Number(inst.paid_part) : Number(inst && inst.value) || 0;
  const bonus = Number(inst && inst.bonus_part) || 0;
  const until = bonusUntil(inst);
  const inWindow = !until || !(bonus > 0) || String(today) <= until;
  const principalLeft = r2(Math.max(0, paid - principalUsed));
  const remaining = remainingOf(inst);
  return {
    inWindow, bonusUntil: until, principalUsed, bonusUsed, principalLeft, bonusLeft: r2(Math.max(0, bonus - bonusUsed)),
    balance: inWindow ? remaining : r2(Math.min(remaining, principalLeft)),
    singleUse: !inWindow || Boolean(inst && inst.single_use),
  };
}

const isSavingsCode = (code) => /^SSV/i.test(String(code || '').trim());
// What is left on the voucher. Rows issued before part use existed have no `remaining`: their value.
const remainingOf = (inst) => r2(inst && inst.remaining !== null && inst.remaining !== undefined ? inst.remaining : inst && inst.value);
// How much of the voucher a bill of `billNet` (after every other credit) takes. pos (position()) when
// known: a single-use voucher (position().singleUse) is all or nothing.
function usableOn(inst, billNet, pos = null) {
  const bill = Number(billNet) || 0;
  if (pos && pos.singleUse) return bill + 0.5 >= pos.balance ? r2(pos.balance) : 0;
  const bal = pos ? pos.balance : remainingOf(inst);
  return r2(Math.max(0, Math.min(bal, bill)));
}

// The purchases already made on a voucher, oldest first (amounts).
async function usedAmounts(db, code) {
  const { data, error } = await db.from(USES).select('amount, used_at').eq('serial_code', code).order('used_at');
  if (error) throw new Error(`${USES} read: ${error.message}`);
  return (data || []).map(u => Number(u.amount) || 0);
}

// The principal / bonus split of a purchase of `amount` made now, after `prior` purchases.
const splitOfNext = (inst, prior, amount) => splitUses(inst, [...(prior || []), amount]).pop();

// Pure: what one use does to the voucher. { used, left, closes }.
function afterUse(inst, used) {
  const take = r2(Math.min(remainingOf(inst), Math.max(0, Number(used) || 0)));
  const left = r2(remainingOf(inst) - take);
  return { used: take, left, closes: left < 1 };
}

// STUDDED ONLY (founder, 23 Nov 2026): a Savings Scheme Voucher is never spent on a piece with no
// diamond value (the variant metafield custom.price_breakup_diamond is 0 or missing: chains, coins,
// plain gold). No product mixes studded and plain variants (checked 23 Nov 2026), so a product-level
// rule is exact.
//   online   the Shopify code is limited to the smart collection STUDDED_HANDLE (variant diamond value
//            > 0), made once by setup-studded.js. Without it the code falls back
//            to every product, and the log says so.
//   in store the apply step caps the voucher at the studded share of the bill (studdedBillOnDraft),
//            and refuses it on a bill with no studded piece.
const STUDDED_HANDLE = 'savings-voucher-studded';
const DIAMOND_KEY = { namespace: 'custom', key: 'price_breakup_diamond' };
let studdedId = null;
async function studdedCollectionId(deps = {}) {
  if (studdedId && !deps.graphql) return studdedId;
  const gql = deps.graphql || require('../../../core/shopify').graphql;
  const r = await gql(`query($q: String!) { collections(first: 1, query: $q) { nodes { legacyResourceId handle } } }`, { q: `handle:${STUDDED_HANDLE}` });
  const hit = (r?.collections?.nodes || []).find(c => c.handle === STUDDED_HANDLE);
  if (hit && !deps.graphql) studdedId = String(hit.legacyResourceId);
  return hit ? String(hit.legacyResourceId) : null;
}

// Pure: the part of a bill on studded pieces. lines: [{ amount, diamond }] (amount after line
// discounts); billTotal: the draft's total (tax in). The bill is shared out in proportion to the lines.
function studdedBill(lines, billTotal) {
  const all = (lines || []).reduce((s, l) => s + Math.max(0, Number(l.amount) || 0), 0);
  const ok = (lines || []).filter(l => Number(l.diamond) > 0).reduce((s, l) => s + Math.max(0, Number(l.amount) || 0), 0);
  if (!(all > 0) || !(ok > 0)) return 0;
  return r2((Number(billTotal) || 0) * ok / all);
}

// The studded part of a draft's bill (REST draft payload). Throws if the diamond values cannot be read.
async function studdedBillOnDraft(draft, deps = {}) {
  const gql = deps.graphql || require('../../../core/shopify').graphql;
  const items = draft.line_items || [];
  const ids = [...new Set(items.map(li => li.variant_id).filter(Boolean).map(String))];
  const diamond = {};
  for (let i = 0; i < ids.length; i += 100) {
    const r = await gql(`query($ids: [ID!]!) { nodes(ids: $ids) { ... on ProductVariant { legacyResourceId metafield(namespace: "${DIAMOND_KEY.namespace}", key: "${DIAMOND_KEY.key}") { value } } } }`,
      { ids: ids.slice(i, i + 100).map(id => `gid://shopify/ProductVariant/${id}`) });
    for (const n of r?.nodes || []) if (n && n.legacyResourceId) diamond[String(n.legacyResourceId)] = Number(n.metafield?.value) || 0;
  }
  const lines = items.map(li => ({
    amount: (Number(li.price) || 0) * (Number(li.quantity) || 1) - (Number(li.applied_discount?.amount) || 0),
    diamond: li.variant_id ? diamond[String(li.variant_id)] || 0 : 0,
  }));
  return studdedBill(lines, draft.total_price);
}

// The Shopify side of a Savings Scheme Voucher: a customer-bound, single-use fixed discount with no
// minimum purchase (Shopify caps a fixed discount at the order's subtotal; the balance is re-made by
// settleUse), limited to studded pieces (STUDDED_HANDLE). Returns the price rule id. Used at issue (voucher.js) and after every part use.
async function makeDiscount({ code, amount, customerId, endsAt, minSubtotal = 0 }) {
  const col = await studdedCollectionId().catch(e => { log.error('savings-plan', `${code}: studded collection lookup: ${e.message}`); return null; });
  if (!col) log.warn('savings-plan', `${code}: no ${STUDDED_HANDLE} collection: the online code works on every product (run savings-plan/setup-studded.js --apply)`);
  const { price_rule: rule } = await postJson('price_rules.json', { price_rule: {
    title: code, target_type: 'line_item', allocation_method: 'across',
    ...(col ? { target_selection: 'entitled', entitled_collection_ids: [Number(col)] } : { target_selection: 'all' }),
    value_type: 'fixed_amount', value: `-${r2(amount).toFixed(2)}`,
    customer_selection: 'prerequisite', prerequisite_customer_ids: [Number(customerId)],
    starts_at: new Date().toISOString(), ends_at: endsAt, usage_limit: 1,
    // Single use after the bonus window: the basket must take the whole balance.
    ...(minSubtotal > 0 ? { prerequisite_subtotal_range: { greater_than_or_equal_to: r2(minSubtotal).toFixed(2) } } : {}),
  } });
  await postJson(`price_rules/${rule.id}/discount_codes.json`, { discount_code: { code } });
  return String(rule.id);
}

async function deleteDiscount(priceRuleId) {
  if (!priceRuleId) return;
  try { await deleteJson(`price_rules/${priceRuleId}.json`); }
  catch (e) { if (e.response?.status !== 404) throw e; }
}

// One use of a Savings Scheme Voucher on an order. channel: 'store' (draft converted) | 'online'.
// Idempotent per (code, order). Never throws into the caller's webhook: failures are logged.
async function settleUse({ code, used, orderId, orderName, channel, deps = {} }) {
  const today = deps.today || istDay(Date.now());
  const db = deps.supabase || supabase;
  const ci = deps.creditInstruments || creditInstruments;
  const discount = deps.discount || { makeDiscount, deleteDiscount };
  const plans = deps.plans || require('./plans');
  try {
    let inst = await ci.getBySerial(db, { instrumentType: 'voucher', serialCode: code });
    if (!inst) { log.warn('savings-plan', `settle ${code}: not in the ledger`); return null; }
    // The sale has happened: if the plan cannot be read, settle anyway and keep any balance.
    inst = await withUseRule(inst, deps).catch(e => { log.error('savings-plan', `${code}: single-use check: ${e.message}`); return inst; });
    const prior = deps.priorUses ? await deps.priorUses() : await usedAmounts(db, code);
    const pos = position(inst, prior, today);
    // Single use: one bill takes all of it.
    const u = pos.singleUse
      ? { used: r2(Math.min(pos.balance, Math.max(0, Number(used) || 0))), left: 0, closes: true }
      : afterUse(inst, used);
    if (!(u.used > 0)) return null;
    // After the window the bonus has lapsed: everything spent is principal.
    u.split = !pos.inWindow ? { amount: u.used, principal: u.used, bonus: 0 } : splitOfNext(inst, prior, u.used);
    if (pos.singleUse && Number(used) + 0.5 < pos.balance) {
      log.warn('savings-plan', `${code}: single-use balance Rs${pos.balance} but ${orderName || orderId} took Rs${used}; the rest lapses — check`);
    }

    // The unique (serial_code, order_id) key: a second delivery for the same order stops here.
    const { error: insErr } = await db.from(USES).insert({
      serial_code: code, order_id: String(orderId), order_name: orderName || null, amount: u.used,
      balance_after: u.left, channel,
    });
    if (insErr) {
      if (insErr.code === '23505') return { duplicate: true };
      throw new Error(`${USES} insert: ${insErr.message}`);
    }

    // The principal / bonus split on the order, for the invoice. Bookkeeping: never fails the settle.
    if (!deps.supabase) {
      require('../../../core/metafields').updateOrderMetafields(String(orderId), {
        ssv_principal: u.split.principal.toFixed(2), ssv_bonus: u.split.bonus.toFixed(2),
      }).catch(e => log.error('savings-plan', `${code}: split on ${orderName || orderId}: ${e.message}`));
    }

    if (u.closes) {
      await ci.redeem(db, { instrumentType: 'voucher', serialCode: code, targetOrderId: orderId, targetOrderName: orderName, value: inst.value });
      await db.from('credit_instruments').update({ remaining: 0, updated_at: new Date().toISOString() })
        .eq('instrument_type', 'voucher').eq('serial_code', code);
      await discount.deleteDiscount(inst.price_rule_id).catch(e => log.error('savings-plan', `${code}: delete code: ${e.message}`));
      await plans.voucherSpent(code).catch(e => log.error('savings-plan', `${code}: plan → redeemed: ${e.message}`));
      log.info('savings-plan', `${code}: Rs${u.used} used on ${orderName || orderId} — voucher used up`);
      return { ...u, closed: true };
    }

    // Balance left: the row is open again, for the balance.
    const now = new Date().toISOString();
    await db.from('credit_instruments').update({
      status: 'open', remaining: u.left, target_draft_id: null, applied_at: null,
      target_order_id: null, target_order_name: null, redeemed_at: null, updated_at: now,
    }).eq('instrument_type', 'voucher').eq('serial_code', code);
    // The online code: re-made for the balance (an online use spent the old one; a store use leaves it
    // at the old value, which would over-pay).
    try {
      await discount.deleteDiscount(inst.price_rule_id);
      const ruleId = await discount.makeDiscount({ code, amount: u.left, customerId: inst.customer_id, endsAt: inst.expires_at });
      await db.from('credit_instruments').update({ price_rule_id: ruleId, updated_at: new Date().toISOString() })
        .eq('instrument_type', 'voucher').eq('serial_code', code);
      // A re-made code loses the loyalty combine setting the issued one had (voucher.js).
      if (config.loyalty.enabled && !deps.discount) {
        await require('../../loyalty/routes').allowVoucherWithLoyalty(code)
          .catch(e => log.warn('savings-plan', `${code} loyalty combine: ${e.message}`));
      }
    } catch (e) {
      log.error('savings-plan', `${code}: the online code was not re-made for Rs${u.left} (${e.message}). It still works in store; re-make it by hand for online use.`);
    }
    await plans.voucherBalance(code, u.left, { used: u.used, orderName, expiresAt: inst.expires_at }).catch(e => log.error('savings-plan', `${code}: balance note: ${e.message}`));
    log.info('savings-plan', `${code}: Rs${u.used} used on ${orderName || orderId} (${channel}), Rs${u.left} left`);
    return { ...u, closed: false };
  } catch (e) {
    log.error('savings-plan', `settle ${code} on ${orderName || orderId}: ${e.message}`);
    return null;
  }
}

// Day 91 onwards: bring the ledger balance and the online code down to the principal left, single use.
// Run by the savings sweep. Idempotent: a voucher already at its principal is left alone.
async function expireBonuses({ today = istDay(Date.now()), dryRun = false, deps = {} } = {}) {
  const db = deps.supabase || supabase;
  const discount = deps.discount || { makeDiscount, deleteDiscount };
  const { data, error } = await db.from('credit_instruments')
    .select('serial_code, value, remaining, paid_part, bonus_part, status, issued_at, expires_at, price_rule_id, customer_id')
    .eq('instrument_type', 'voucher').like('serial_code', 'SSV%').in('status', ['open', 'applied']);
  if (error) throw new Error(`savings vouchers read: ${error.message}`);
  const out = [];
  for (const inst of data || []) {
    try {
      const prior = await usedAmounts(db, inst.serial_code);
      const pos = position(inst, prior, today);   // the amounts only: single use does not matter here
      if (pos.inWindow || remainingOf(inst) <= pos.balance + 0.5) continue;
      out.push({ code: inst.serial_code, from: remainingOf(inst), to: pos.balance, bonusLapsed: pos.bonusLeft });
      if (dryRun) continue;
      await db.from('credit_instruments').update({ remaining: pos.balance, updated_at: new Date().toISOString() })
        .eq('instrument_type', 'voucher').eq('serial_code', inst.serial_code);
      if (pos.balance >= 1) {
        await discount.deleteDiscount(inst.price_rule_id);
        const ruleId = await discount.makeDiscount({ code: inst.serial_code, amount: pos.balance, customerId: inst.customer_id, endsAt: inst.expires_at, minSubtotal: pos.balance });
        await db.from('credit_instruments').update({ price_rule_id: ruleId, updated_at: new Date().toISOString() })
          .eq('instrument_type', 'voucher').eq('serial_code', inst.serial_code);
      }
      log.info('savings-plan', `${inst.serial_code}: 90-day bonus window over — balance Rs${remainingOf(inst)} → Rs${pos.balance} principal, single use (unspent bonus Rs${pos.bonusLeft} lapsed)`);
    } catch (e) {
      log.error('savings-plan', `${inst.serial_code}: day-91 change failed: ${e.message}`);
    }
  }
  return out;
}

module.exports = { isSavingsCode, remainingOf, usableOn, afterUse, settleUse, makeDiscount, deleteDiscount, USES,
  BONUS_DAYS, isSingleUsePlan, withUseRule, bonusUntil, splitUses, position, usedAmounts, splitOfNext, expireBonuses,
  STUDDED_HANDLE, studdedCollectionId, studdedBill, studdedBillOnDraft };
