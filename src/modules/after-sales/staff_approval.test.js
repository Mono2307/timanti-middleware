const assert = require('assert');

// Enough env to construct the module graph; nothing here dials out.
process.env.SUPABASE_URL         ||= 'https://staff-approval-test.invalid';
process.env.SUPABASE_SERVICE_KEY ||= 'not-a-real-key';
process.env.SHOPIFY_STORE_URL    ||= 'https://staff-approval-test.invalid';
const { approvalState, approvedTags } = require('./staff_approval');

let n = 0;
const t = (name, fn) => { fn(); n++; console.log('  ok  ' + name); };
const draft = (tags, extra = {}) => ({ name: '#D9', status: 'open', tags, ...extra });

// The point of this file: staff can only say yes for a customer who has actually been quoted and
// has not already said yes (or paid). Approving earlier would mail a "charges confirmed" email for
// an estimate the customer never saw; approving twice would mail it twice.

t('estimate sent, nothing approved yet → allowed', () => {
  assert.deepStrictEqual(approvalState(draft('repair-intake, repair-hq-notified, repair-estimate-ready, repair-estimate-sent')), { ok: true });
});
t('no estimate sent yet → refused', () => {
  const s = approvalState(draft('repair-intake, repair-hq-notified, repair-estimate-ready'));
  assert.strictEqual(s.ok, false); assert.match(s.error, /no estimate sent/);
});
t('customer already approved store payment → refused', () => {
  const s = approvalState(draft('repair-estimate-sent, repair-store-approved'));
  assert.strictEqual(s.ok, false); assert.match(s.error, /by the customer/);
});
t('already approved by staff → refused, and says so', () => {
  const s = approvalState(draft('repair-estimate-sent, repair-store-approved, repair-staff-approved'));
  assert.strictEqual(s.ok, false); assert.match(s.error, /by staff/);
});
t('paid online (estimate-sent tag removed by that path) → refused as paid', () => {
  const s = approvalState(draft('repair-intake, repair-paid'));
  assert.strictEqual(s.ok, false); assert.match(s.error, /paid online/);
});
t('free repair → refused', () => {
  for (const tag of ['free-repair', 'repair-free']) assert.strictEqual(approvalState(draft(`${tag}, repair-estimate-sent`)).ok, false);
});
t('repair already complete → refused', () => {
  assert.strictEqual(approvalState(draft('repair-estimate-sent, repair-complete')).ok, false);
});
t('completed draft → refused', () => {
  assert.strictEqual(approvalState(draft('repair-estimate-sent', { status: 'completed' })).ok, false);
});
t('approval adds the customer-approval tag (fires Trigger 0c) plus the audit tag, keeps the rest', () => {
  assert.deepStrictEqual(approvedTags(['repair-intake', 'repair-estimate-sent']),
    ['repair-intake', 'repair-estimate-sent', 'repair-store-approved', 'repair-staff-approved']);
  assert.deepStrictEqual(approvedTags(['repair-store-approved']), ['repair-store-approved', 'repair-staff-approved']);
});

console.log(`staff_approval: ${n} passed`);
