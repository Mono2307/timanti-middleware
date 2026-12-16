'use strict';

// Savings plan — how a plan ends. Two steps, as on the buy plan: the system decides that a plan can
// end, and a person issues the voucher.
//
//   terminatePlan  the sweep, two instalments in a row late (rules.js): status terminated, the draft tagged,
//                  open links cancelled, the customer and the store told. No voucher yet.
//   issueVoucher   staff, on the draft's savings screen: 'full' (every instalment paid), 'early'
//                  (a 10-month plan on its month-6 / month-8 step, after the customer asked), 'stopped'
//                  (the customer gives up the plan), or a terminated plan's voucher. Writes the outcome
//                  onto the plan row, the draft's metafields and tags (design §5b), and emails the voucher.
//
// The draft is never deleted when a voucher is issued (HQ, 12 Nov 2026): it is the record while the
// voucher is open. It never becomes an order either (convert.js refuses it).

const { log } = require('../../../core/logger');
const { supabase } = require('../../../core/supabase');
const { cancelOpenLinks } = require('../buy-plan/links');
const R = require('./rules');
const store = require('./store');
const notify = require('./notify');
const { issueSavingsVoucher } = require('./voucher');
const { tagsFor, writeTags, outcomeMetafields, writeMetafields } = require('./draft');

const refuse = (message, status = 400) => Object.assign(new Error(message), { status });
const CLAIM = 'ISSUING';
// Only a plan seen through to the end pays a voucher that can be spent in parts (redeem.js).
const ONE_PURCHASE = ' — for one purchase only';

async function terminatePlan(plan, d, st, today, reason) {
  await store.updatePlan(plan.id, { status: 'terminated', end_kind: 'terminated', closed_at: new Date().toISOString(), closed_reason: reason, late_count: st.lateCount });
  plan.status = 'terminated';
  await cancelOpenLinks(plan.draft_order_id).catch(e => log.error('savings-plan', `${plan.draft_name}: cancel links: ${e.message}`));
  if (d) {
    await writeTags(d, tagsFor(d, 'terminated')).catch(e => log.error('savings-plan', `${plan.draft_name}: tags: ${e.message}`));
    await writeMetafields(d, { savings_status: 'terminated' });
  }
  await notify.sendTerminated(plan, d, st).catch(e => log.error('savings-plan', `${plan.draft_name}: terminated email: ${e.message}`));
  const due = R.payoutFor(plan, st, 'terminated');
  const rs = (v) => `Rs${Number(v || 0).toLocaleString('en-IN')}`;
  await notify.toStore(plan, d, {
    subject: 'closed — issue the voucher', heading: 'plan closed for non-payment',
    body: `The plan closed for non-payment: ${notify.closedWhy(st)} (two late payments in a row). Check the payments on the draft, then open the savings plan screen and press Issue voucher. `
      + (due.bonus > 0
        ? `The voucher is the money paid plus the ${due.pct}% bonus the plan had already earned (${rs(due.bonus)}). `
        : 'The voucher is the money paid, with no bonus. ')
      + 'It is for one purchase only, within 1 year. Do not delete the draft.',
    facts: [{ label: 'Paid', value: rs(st.paid) }, ...(due.bonus > 0 ? [{ label: 'Bonus kept', value: rs(due.bonus) }] : []), { label: 'Voucher due', value: rs(due.value) }],
  }).catch(e => log.error('savings-plan', `${plan.draft_name}: store email: ${e.message}`));
  await store.markSent(plan.id, st.n, 'staff', 'terminated');
  log.info('savings-plan', `${plan.draft_name}: terminated (${reason}), Rs${due.value} owed as a voucher (bonus Rs${due.bonus})`);
}

// What staff may do now, for the screen: [{ how, value, bonus, pct, label }]. Empty when nothing.
function choices(plan, st) {
  if (plan.voucher_code && plan.voucher_code !== CLAIM) return [];
  if (plan.status === 'terminated') {
    const p = R.payoutFor(plan, st, 'terminated');
    return [{ how: 'terminated', ...p, label: (p.bonus > 0 ? `Issue the voucher (with the ${p.pct}% bonus already earned)` : 'Issue the voucher (no bonus)') + ONE_PURCHASE }];
  }
  if (plan.status !== 'active') return [];
  const out = [];
  // A prepaid plan before its maturity date: 'stopped' is the customer taking the voucher now, with no bonus.
  const stopLabel = st.fullyPaid ? 'Issue the voucher now (paid ahead: no bonus before the maturity date)' : 'Customer stops the plan (no bonus)';
  // Paid ahead, before the maturity date: say when the full voucher comes, so "Redeem early" is not a surprise.
  const fullLater = st.fullyPaid && st.redeem.kind !== 'full' && !st.terminateNow
    ? ` — paid ahead: the full voucher Rs${(st.paid + Math.round(st.A * ((R.PLANS[st.n] || {}).fullPct || 0) / 100 * st.bonusKeepPct / 100)).toLocaleString('en-IN')} comes on ${st.maturity}`
    : '';
  for (const [how, label] of [['full', 'Issue the voucher'], ['early', 'Redeem early' + fullLater], ['stopped', stopLabel + (fullLater && !st.redeem.kind.startsWith('e') ? fullLater : '')]]) {
    // On an early-redemption step, stopping pays exactly what redeeming early does: show only Redeem early.
    if (how === 'stopped' && out.some(c => c.how === 'early')) continue;
    const p = R.payoutFor(plan, st, how);
    if (p.ok) out.push({ how, ...p, label: how === 'full' ? label : label + ONE_PURCHASE });
  }
  return out;
}

async function issueVoucher(plan, d, st, { how, today, by = null }) {
  // Already issued comes first: it is the answer staff need on a second press, whatever the status now is.
  if (plan.voucher_code && plan.voucher_code !== CLAIM) throw refuse(`Voucher ${plan.voucher_code} was already issued on this plan`, 409);
  if (plan.status === 'terminated' && how !== 'terminated') throw refuse('This plan has closed for non-payment: issue its voucher with the closed-plan option');
  if (plan.status === 'active' && how === 'terminated') throw refuse('This plan is still running');
  if (!['active', 'terminated'].includes(plan.status)) throw refuse(`This savings plan is ${plan.status}`, 409);
  const p = R.payoutFor(plan, st, how);
  if (!p.ok) throw refuse(p.reason);

  // Claim the plan first, so a second press while this one runs finds it taken.
  const { data: claimed, error } = await supabase.from('savings_plans')
    .update({ voucher_code: CLAIM, updated_at: new Date().toISOString() })
    .eq('id', plan.id).is('voucher_code', null).select('id');
  if (error) throw new Error(`claim: ${error.message}`);
  if (!claimed || !claimed.length) throw refuse('A voucher is already being issued on this plan', 409);

  let voucher;
  try {
    voucher = await issueSavingsVoucher({ plan, d, paid: p.paid, bonus: p.bonus, today, how });
  } catch (e) {
    await store.updatePlan(plan.id, { voucher_code: null }).catch(() => {});
    throw e;
  }
  const status = how === 'full' || how === 'early' ? 'completed' : 'terminated';
  const patch = {
    status, end_kind: how, late_count: st.lateCount, paid_at_end: p.paid, bonus_pct: Math.round(p.pct), bonus: p.bonus,
    voucher_code: voucher.code, voucher_value: voucher.value, voucher_issued_at: new Date().toISOString(),
    closed_at: plan.closed_at || new Date().toISOString(),
    closed_reason: plan.closed_reason || (how === 'stopped' ? `stopped by the customer (${by || 'staff'})` : how === 'early' ? 'redeemed early' : 'completed'),
  };
  await store.updatePlan(plan.id, patch);
  Object.assign(plan, patch);
  await cancelOpenLinks(plan.draft_order_id).catch(e => log.error('savings-plan', `${plan.draft_name}: cancel links: ${e.message}`));
  if (d) {
    await writeTags(d, tagsFor(d, status, [`ssv:${voucher.code}`, `ssv-value:rs${voucher.value}`, `ssv-bonus:rs${voucher.bonus}`]))
      .catch(e => log.error('savings-plan', `${plan.draft_name}: tags: ${e.message}`));
    await writeMetafields(d, outcomeMetafields(plan));
  }
  await notify.sendVoucherIssued(plan, d, voucher).catch(e => log.error('savings-plan', `${plan.draft_name}: voucher email: ${e.message}`));
  log.info('savings-plan', `${plan.draft_name}: ${how} — ${voucher.code} Rs${voucher.value} issued by ${by || 'staff'}`);
  return { how, voucher, plan: { status, lateCount: st.lateCount, bonusPct: p.pct } };
}

module.exports = { terminatePlan, issueVoucher, choices, CLAIM };
