'use strict';
const assert = require('assert');
const g = require('./conversion_guard');

let n = 0;
const ok = (name, fn) => Promise.resolve().then(fn).then(() => { n++; console.log(`  ✓ ${name}`); });
const NEW = '2026-12-24T12:00:00+05:30';
const OLD = '2026-12-20T12:00:00+05:30';

(async () => {
  console.log('conversion guard');
  await ok('protects issued and cancelled DC and B2B tags', () => {
    for (const t of ['dc-issued', 'dc-cancelled', 'b2b-issued', 'b2b-cancelled']) assert.strictEqual(g.protectedTag(`state:KA-HSR, ${t}`), t);
    assert.strictEqual(g.protectedTag('state:KA-HSR, sync-payment'), null);
    assert.strictEqual(g.protectedTag(['B2B-Issued']), 'b2b-issued');
  });
  await ok('cancels a new order converted from a protected draft', () => {
    assert.deepStrictEqual(g.decide({ id: 1, tags: 'dc-issued', created_at: NEW }).cancel, true);
  });
  await ok('leaves ordinary, old, cancelled and already-blocked orders alone', () => {
    assert.strictEqual(g.decide({ id: 1, tags: 'state:KA-HSR', created_at: NEW }).cancel, false);
    assert.strictEqual(g.decide({ id: 1, tags: 'b2b-issued', created_at: OLD }).cancel, false);
    assert.strictEqual(g.decide({ id: 1, tags: 'b2b-issued', created_at: NEW, cancelled_at: NEW }).cancel, false);
    assert.strictEqual(g.decide({ id: 1, tags: 'b2b-issued, conversion-blocked', created_at: NEW }).cancel, false);
    assert.strictEqual(g.decide({ id: 1, tags: 'b2b-issued' }).cancel, false);
  });
  await ok('guardOrder cancels, tags and alerts once, with no customer email', async () => {
    const calls = [], mails = [];
    const deps = {
      graphql: async (q, v) => { calls.push({ q, v }); return q.includes('orderCancel') ? { orderCancel: { orderCancelUserErrors: [] } } : {}; },
      sendEmail: async (m) => { mails.push(m); }, alertTo: ['store@x.in'], log: { info() {}, warn() {}, error() {} },
    };
    const order = { id: 77, name: '#1200', tags: 'dc-issued', created_at: NEW, total_price: '5000', total_outstanding: '5000' };
    const [a, b] = await Promise.all([g.guardOrder(order, deps), g.guardOrder(order, deps)]);
    assert.strictEqual([a, b].filter(r => r.acted).length, 1);
    const cancel = calls.find(c => c.q.includes('orderCancel'));
    assert.ok(/notifyCustomer: false/.test(cancel.q) && /restock: true/.test(cancel.q) && /refund: false/.test(cancel.q));
    assert.strictEqual(cancel.v.id, 'gid://shopify/Order/77');
    assert.deepStrictEqual(calls.find(c => c.q.includes('tagsAdd')).v.tags, ['conversion-blocked']);
    assert.strictEqual(mails.length, 1); assert.strictEqual(mails[0].internal, true);
    assert.ok(/Blocked/.test(mails[0].subject) && !/payment of/.test(mails[0].html));
  });
  await ok('a failed cancel still alerts, and flags a recorded payment', async () => {
    const mails = [];
    const deps = {
      graphql: async (q) => { if (q.includes('orderCancel')) return { orderCancel: { orderCancelUserErrors: [{ message: 'nope' }] } }; return {}; },
      sendEmail: async (m) => { mails.push(m); }, alertTo: ['store@x.in'], log: { info() {}, warn() {}, error() {} },
    };
    const r = await g.guardOrder({ id: 78, name: '#1201', tags: 'b2b-issued', created_at: NEW, total_price: '5000', total_outstanding: '0' }, deps);
    assert.strictEqual(r.cancelled, false);
    assert.ok(/ACTION NEEDED/.test(mails[0].subject) && /FAILED/.test(mails[0].html) && /5000\.00/.test(mails[0].html));
  });
  console.log(`  ${n} passed`);
})().catch(e => { console.error(e); process.exit(1); });
