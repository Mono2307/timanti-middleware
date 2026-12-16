process.env.SUPABASE_URL         ||= 'https://savings-plan-test.invalid';
process.env.SUPABASE_SERVICE_KEY ||= 'not-a-real-key';
process.env.SHOPIFY_STORE_URL    ||= 'https://savings-plan-test.invalid';

const assert = require('assert');
const X = require('./redeem');

let n = 0;
const t = async (name, fn) => { await fn(); n++; console.log('  ok  ' + name); };

// A fake ledger + uses table + Shopify discount + plan side, for settleUse.
function world(inst) {
  const w = { inst: { ...inst }, uses: [], redeemed: [], deleted: [], made: [], plan: [] };
  const table = (name) => {
    const q = { name, filters: {} };
    q.insert = async (row) => {
      if (w.uses.some(u => u.serial_code === row.serial_code && u.order_id === row.order_id)) return { error: { code: '23505', message: 'dup' } };
      w.uses.push(row); return { error: null };
    };
    q.update = (patch) => ({ eq: () => ({ eq: async () => { Object.assign(w.inst, patch); return { error: null }; } }) });
    return q;
  };
  const deps = {
    supabase: { from: table },
    creditInstruments: {
      getBySerial: async () => w.inst,
      redeem: async (db, p) => { w.redeemed.push(p.targetOrderName); w.inst.status = 'redeemed'; },
    },
    discount: {
      deleteDiscount: async (id) => { w.deleted.push(id); },
      makeDiscount: async ({ amount }) => { w.made.push(amount); return `rule-${w.made.length}`; },
    },
    plans: {
      voucherBalance: async (code, left) => w.plan.push(`balance:${left}`),
      voucherSpent: async () => w.plan.push('spent'),
    },
    priorUses: async () => w.uses.map(u => u.amount),
    today: w.today || '2026-12-01',
    planOf: async () => ({ end_kind: w.endKind || 'full' }),
  };
  return { w, deps };
}
const SSV = { serial_code: 'SSV27-KAHSR-0001', value: 22000, remaining: 22000, status: 'open', price_rule_id: 'rule-0', customer_id: '55', expires_at: '2027-11-12T23:59:59+05:30' };

(async () => {
  console.log('which codes');
  await t('SSV codes are savings vouchers; VCH and others are not', () => {
    assert.ok(X.isSavingsCode('SSV27-KAHSR-0001') && X.isSavingsCode(' ssv27-kahsr-0002'));
    assert.ok(!X.isSavingsCode('VCH27-KAHSR-0001') && !X.isSavingsCode(''));
  });

  console.log('how much a bill takes');
  await t('a ₹15,000 bill takes ₹15,000 of a ₹22,000 voucher; a ₹30,000 bill takes all of it', () => {
    assert.strictEqual(X.usableOn(SSV, 15000), 15000);
    assert.strictEqual(X.usableOn(SSV, 30000), 22000);
  });
  await t('the balance is what is left, not the issued value', () => {
    assert.strictEqual(X.usableOn({ ...SSV, remaining: 7000 }, 30000), 7000);
  });
  await t('a row with no balance recorded counts its full value', () => {
    assert.strictEqual(X.remainingOf({ value: 13000, remaining: null }), 13000);
  });
  await t('a bill already covered by other credits takes nothing', () => {
    assert.strictEqual(X.usableOn(SSV, -500), 0);
  });
  await t('afterUse: used, left, and whether it closes', () => {
    assert.deepStrictEqual(X.afterUse(SSV, 15000), { used: 15000, left: 7000, closes: false });
    assert.deepStrictEqual(X.afterUse({ ...SSV, remaining: 7000 }, 7000), { used: 7000, left: 0, closes: true });
    assert.deepStrictEqual(X.afterUse({ ...SSV, remaining: 7000 }, 9000), { used: 7000, left: 0, closes: true });
  });

  console.log('settling a use');
  await t('part use in store: balance kept, row open again, code re-made for the balance, customer told', async () => {
    const { w, deps } = world(SSV);
    const r = await X.settleUse({ code: SSV.serial_code, used: 15000, orderId: '1', orderName: '#1001', channel: 'store', deps });
    assert.deepStrictEqual([r.used, r.left, r.closed], [15000, 7000, false]);
    assert.deepStrictEqual([w.inst.status, w.inst.remaining, w.inst.target_order_id], ['open', 7000, null]);
    assert.deepStrictEqual([w.deleted, w.made, w.inst.price_rule_id], [['rule-0'], [7000], 'rule-1']);
    assert.deepStrictEqual(w.plan, ['balance:7000']);
    assert.strictEqual(w.redeemed.length, 0);
  });
  await t('the same order delivered twice is settled once', async () => {
    const { w, deps } = world(SSV);
    await X.settleUse({ code: SSV.serial_code, used: 15000, orderId: '1', orderName: '#1001', channel: 'store', deps });
    const again = await X.settleUse({ code: SSV.serial_code, used: 15000, orderId: '1', orderName: '#1001', channel: 'store', deps });
    assert.deepStrictEqual(again, { duplicate: true });
    assert.strictEqual(w.inst.remaining, 7000);
    assert.strictEqual(w.uses.length, 1);
  });
  await t('the last of the balance: redeemed, code deleted, plan moves to redeemed', async () => {
    const { w, deps } = world({ ...SSV, remaining: 7000 });
    const r = await X.settleUse({ code: SSV.serial_code, used: 7000, orderId: '2', orderName: '#1002', channel: 'online', deps });
    assert.strictEqual(r.closed, true);
    assert.deepStrictEqual([w.inst.status, w.inst.remaining, w.redeemed, w.deleted, w.made, w.plan], ['redeemed', 0, ['#1002'], ['rule-0'], [], ['spent']]);
  });
  await t('two uses in a row: 22,000 → 7,000 → 0', async () => {
    const { w, deps } = world(SSV);
    await X.settleUse({ code: SSV.serial_code, used: 15000, orderId: '1', orderName: '#1001', channel: 'store', deps });
    await X.settleUse({ code: SSV.serial_code, used: 7000, orderId: '2', orderName: '#1002', channel: 'online', deps });
    assert.deepStrictEqual(w.uses.map(u => [u.order_name, u.amount, u.balance_after, u.channel]),
      [['#1001', 15000, 7000, 'store'], ['#1002', 7000, 0, 'online']]);
    assert.strictEqual(w.inst.status, 'redeemed');
  });
  await t('a use of nothing does nothing', async () => {
    const { w, deps } = world(SSV);
    assert.strictEqual(await X.settleUse({ code: SSV.serial_code, used: 0, orderId: '1', channel: 'store', deps }), null);
    assert.strictEqual(w.uses.length, 0);
  });
  await t('the code failing to re-make never loses the balance in the ledger', async () => {
    const { w, deps } = world(SSV);
    deps.discount.makeDiscount = async () => { throw new Error('Shopify down'); };
    const r = await X.settleUse({ code: SSV.serial_code, used: 5000, orderId: '1', orderName: '#1001', channel: 'store', deps });
    assert.deepStrictEqual([r.left, w.inst.status, w.inst.remaining], [17000, 'open', 17000]);
  });

  console.log('studded only');
  await t('the studded share of a bill: lines with a diamond value, in proportion', async () => {
    assert.strictEqual(X.studdedBill([{ amount: 60000, diamond: 30000 }, { amount: 40000, diamond: 0 }], 103000), 61800);
    assert.strictEqual(X.studdedBill([{ amount: 40000, diamond: 0 }], 41200), 0);
    assert.strictEqual(X.studdedBill([{ amount: 50000, diamond: 1 }], 51500), 51500);
    assert.strictEqual(X.studdedBill([], 0), 0);
  });
  await t('on a draft: variant diamond values are read; custom lines and plain gold count for nothing', async () => {
    const graphql = async (q, v) => ({ nodes: v.ids.map(g => ({ legacyResourceId: g.split('/').pop(), metafield: g.endsWith('/11') ? { value: '25000.5' } : { value: '0' } })) });
    const draft = { total_price: '82400.00', line_items: [
      { variant_id: 11, price: '60000.00', quantity: 1 },
      { variant_id: 22, price: '15000.00', quantity: 1 },
      { variant_id: null, title: 'Engraving', price: '5000.00', quantity: 1 },
    ] };
    assert.strictEqual(await X.studdedBillOnDraft(draft, { graphql }), 61800);
    const plain = { total_price: '15450.00', line_items: [{ variant_id: 22, price: '15000.00', quantity: 1 }] };
    assert.strictEqual(await X.studdedBillOnDraft(plain, { graphql }), 0);
  });
  await t('a line discount comes off the line before the share', async () => {
    const graphql = async (q, v) => ({ nodes: v.ids.map(g => ({ legacyResourceId: g.split('/').pop(), metafield: { value: g.endsWith('/11') ? '1' : '0' } })) });
    const draft = { total_price: '100000', line_items: [
      { variant_id: 11, price: '60000', quantity: 1, applied_discount: { amount: '10000' } },
      { variant_id: 22, price: '50000', quantity: 1 },
    ] };
    assert.strictEqual(await X.studdedBillOnDraft(draft, { graphql }), 50000);
  });
  await t('the studded collection is found by its handle', async () => {
    const graphql = async () => ({ collections: { nodes: [{ legacyResourceId: '777', handle: X.STUDDED_HANDLE }] } });
    assert.strictEqual(await X.studdedCollectionId({ graphql }), '777');
    assert.strictEqual(await X.studdedCollectionId({ graphql: async () => ({ collections: { nodes: [] } }) }), null);
  });

  console.log('90-day bonus window (founder, 28 Nov 2026)');
  // Rs1,00,000 paid + Rs10,000 bonus, issued 1 Dec 2026: bonus until 1 Mar 2027 (issue + 90).
  const BIG = { serial_code: 'SSV27-KAHSR-0009', value: 110000, remaining: 110000, paid_part: 100000, bonus_part: 10000,
    status: 'open', price_rule_id: 'rule-0', customer_id: '55', issued_at: '2026-12-01T10:00:00+05:30', expires_at: '2027-12-01T23:59:59+05:30' };
  await t('bonus window: issue day + 90', () => {
    assert.strictEqual(X.bonusUntil(BIG), '2027-03-01');
  });
  await t('Rs60,000 spent = Rs54,000 principal + Rs6,000 bonus; Rs50,000 left to spend in the window', () => {
    assert.deepStrictEqual(X.splitUses(BIG, [60000]), [{ amount: 60000, principal: 54000, bonus: 6000 }]);
    const pos = X.position({ ...BIG, remaining: 50000 }, [60000], '2027-02-15');
    assert.deepStrictEqual([pos.inWindow, pos.balance, pos.singleUse], [true, 50000, false]);
  });
  await t('day 91: the balance is the principal left (Rs46,000), single use', () => {
    const pos = X.position({ ...BIG, remaining: 50000 }, [60000], '2027-03-02');
    assert.deepStrictEqual([pos.inWindow, pos.balance, pos.principalLeft, pos.bonusLeft, pos.singleUse], [false, 46000, 46000, 4000, true]);
  });
  await t('nothing spent in 90 days: Rs1,00,000 single use from day 91', () => {
    assert.strictEqual(X.position(BIG, [], '2027-03-02').balance, 100000);
  });
  await t('the bonus never goes over what was given: the whole Rs1,10,000 spent', () => {
    const parts = X.splitUses(BIG, [60000, 50000]);
    assert.deepStrictEqual(parts.map(x => x.bonus), [6000, 4000]);
    assert.strictEqual(parts.reduce((a, x) => a + x.principal, 0), 100000);
  });
  await t('single use: a smaller bill is refused, a big enough one takes all of it', () => {
    const pos = X.position({ ...BIG, remaining: 50000 }, [60000], '2027-03-02');
    assert.strictEqual(X.usableOn(BIG, 30000, pos), 0);
    assert.strictEqual(X.usableOn(BIG, 80000, pos), 46000);
  });
  await t('in the window it still part-uses', () => {
    const pos = X.position({ ...BIG, remaining: 50000 }, [60000], '2027-02-15');
    assert.strictEqual(X.usableOn(BIG, 30000, pos), 30000);
  });
  await t('settling after day 90 closes the voucher on the principal left', async () => {
    const { w, deps } = world({ ...BIG, remaining: 50000 });
    w.uses.push({ serial_code: BIG.serial_code, order_id: '1', amount: 60000 });
    deps.today = '2027-03-05';
    const r = await X.settleUse({ code: BIG.serial_code, used: 46000, orderId: '2', orderName: '#1002', channel: 'store', deps });
    assert.deepStrictEqual([r.used, r.left, r.closed, r.split.principal, r.split.bonus], [46000, 0, true, 46000, 0]);
    assert.strictEqual(w.inst.status, 'redeemed');
  });
  await t('a voucher issued before the split existed (no bonus recorded) is all principal, no window', () => {
    const pos = X.position({ value: 13000, remaining: 13000, issued_at: '2026-01-01' }, [], '2027-03-05');
    assert.deepStrictEqual([pos.inWindow, pos.balance], [true, 13000]);
  });

  console.log('single use when the plan ended before its end (founder, 3 Dec 2026)');
  const EARLY = { ...BIG, value: 51250, remaining: 51250, paid_part: 50000, bonus_part: 1250 };
  await t('only a plan seen through to the end is multi-use', async () => {
    assert.deepStrictEqual(['full', 'early', 'stopped', 'terminated', null].map(end_kind => X.isSingleUsePlan({ end_kind })), [false, true, true, true, false]);
    assert.strictEqual((await X.withUseRule(EARLY, { planOf: async () => ({ end_kind: 'early' }) })).single_use, true);
    assert.strictEqual((await X.withUseRule(EARLY, { planOf: async () => ({ end_kind: 'full' }) })).single_use, false);
  });
  await t('inside the 90 days: the whole Rs51,250 on one bill, a smaller bill refused', () => {
    const pos = X.position({ ...EARLY, single_use: true }, [], '2026-12-20');
    assert.deepStrictEqual([pos.inWindow, pos.singleUse, pos.balance], [true, true, 51250]);
    assert.strictEqual(X.usableOn(EARLY, 51000, pos), 0);
    assert.strictEqual(X.usableOn(EARLY, 90000, pos), 51250);
  });
  await t('after the 90 days: the Rs50,000 saved, still one bill', () => {
    const pos = X.position({ ...EARLY, single_use: true }, [], '2027-03-02');
    assert.deepStrictEqual([pos.singleUse, pos.balance], [true, 50000]);
  });
  await t('a voucher with no bonus stays at its value, one bill, all year', () => {
    const pos = X.position({ ...BIG, value: 10000, remaining: 10000, paid_part: 10000, bonus_part: 0, single_use: true }, [], '2027-11-01');
    assert.deepStrictEqual([pos.singleUse, pos.balance], [true, 10000]);
  });
  await t('settling one use closes it, and the bonus part is kept for the invoice', async () => {
    const { w, deps } = world(EARLY);
    w.endKind = 'early';
    const r = await X.settleUse({ code: EARLY.serial_code, used: 51250, orderId: '1', orderName: '#1001', channel: 'store', deps });
    assert.deepStrictEqual([r.closed, r.left, r.split.principal, r.split.bonus], [true, 0, 50000, 1250]);
    assert.deepStrictEqual([w.inst.status, w.made, w.plan], ['redeemed', [], ['spent']]);
  });
  await t('past uses are read by used_at, the column the table has', async () => {
    const seen = [];
    const q = { select: (c) => { seen.push(c); return q; }, eq: () => q, order: async (c) => { seen.push(c); return { data: [{ amount: '1200' }], error: null }; } };
    assert.deepStrictEqual(await X.usedAmounts({ from: () => q }, 'SSV'), [1200]);
    assert.deepStrictEqual(seen, ['amount, used_at', 'used_at']);
  });
  await t('the voucher email carries its terms, for each kind', () => {
    const { voucherTerms } = require('./notify');
    const v = { value: 51250, paid: 50000, bonus: 1250, validUntil: '2027-12-01', bonusUntil: '2027-03-01' };
    const one = voucherTerms({ ...v, singleUse: true }).join(' ');
    assert.ok(/one purchase only/.test(one) && /1,250/.test(one) && !/as many purchases/.test(one));
    assert.ok(!/bonus/.test(voucherTerms({ ...v, bonus: 0, singleUse: true }).join(' ')));
    assert.ok(/as many purchases/.test(voucherTerms({ ...v, singleUse: false }).join(' ')));
  });

  console.log(`\n${n} savings-voucher part-use tests passed`);
})().catch((e) => { console.error(e); process.exit(1); });
