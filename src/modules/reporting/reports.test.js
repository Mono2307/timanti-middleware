const assert = require('assert');
const { lineMoney, legColumns, legsFromTags, optionColumns, optionValuesFromVariantTitle,
        SALES_COLS } = require('./reports');
const { readInstallments } = require('../payments/installments');
const { readRefunds } = require('../payments/refunds');

let n = 0;
const t = (name, fn) => { fn(); n++; console.log('  ok  ' + name); };

console.log('lineMoney — the discount is PRE-TAX');
t('taxable = gross/1.03 - discount, never (gross-discount)/1.03', () => {
  // 103000 tax-inclusive gross, 10000 pre-tax discount.
  const m = lineMoney({ grossValue: 103000, discount: 10000, storeState: 'KA', shipState: 'KA' });
  assert.strictEqual(m.taxable_value, 90000);
  // The old formula gave 90291.26 — 291.26 of taxable value that never existed.
  assert.notStrictEqual(m.taxable_value, 90291.26);
});
t('GST follows the corrected taxable, not the inflated one', () => {
  const m = lineMoney({ grossValue: 103000, discount: 10000, storeState: 'KA', shipState: 'KA' });
  assert.strictEqual(m.cgst + m.sgst + m.igst, 2700);
});
t('agrees with the adjustment report formula for any discount', () => {
  for (const [gross, disc] of [[103000, 10000], [51500, 0], [206000, 25000], [10300, 300]]) {
    const m = lineMoney({ grossValue: gross, discount: disc, storeState: 'KA', shipState: 'KA' });
    const adjustmentReportFormula = Math.round(Math.max(0, gross / 1.03 - disc) * 100) / 100;
    assert.strictEqual(m.taxable_value, adjustmentReportFormula, `gross=${gross} disc=${disc}`);
  }
});
t('a discount larger than the pre-tax value floors at zero, never negative tax', () => {
  const m = lineMoney({ grossValue: 1030, discount: 5000, storeState: 'KA', shipState: 'KA' });
  assert.strictEqual(m.taxable_value, 0);
  assert.strictEqual(m.igst + m.cgst + m.sgst, 0);
});
t('an explicit Taxable Value line property still wins', () => {
  const m = lineMoney({ grossValue: 103000, discount: 10000, taxableProp: 88888, storeState: 'KA', shipState: 'KA' });
  assert.strictEqual(m.taxable_value, 88888);
});
t('net_sales is the invoice total: taxable plus tax, with the pre-tax discount taken off before tax', () => {
  const m = lineMoney({ grossValue: 103000, discount: 10000, storeState: 'KA', shipState: 'KA' });
  assert.strictEqual(m.net_sales, 92700);
  const o = lineMoney({ grossValue: 75961.19, discount: 5890, taxableProp: 67858.73, storeState: 'KA', shipState: 'KA' });
  assert.strictEqual(o.net_sales, 69894.49);
});

console.log('legColumns — legs spread rightward');
t('every slot gets four columns, empty when absent', () => {
  const c = legColumns([], []);
  assert.strictEqual(Object.keys(c).length, 10 * 2 + 2 * 3);  // 10 installment slots (buy plans use 5-6, savings plans 7-10), 2 refund
  assert.strictEqual(c.i1_value, '');
  assert.strictEqual(c.r2_ref, '');
});
t('places each leg in its own slot columns', () => {
  const mf = {
    installment_1_value: '50000', installment_1_mode: 'cash', installment_1_date: '2026-08-28',
    installment_2_value: '60000', installment_2_mode: 'upi',  installment_2_date: '2026-09-02',
    refund_1_value: '10000', refund_1_mode: 'upi', refund_1_date: '2026-08-30', refund_1_ref: 'UTR9',
  };
  const c = legColumns(readInstallments(mf), readRefunds(mf));
  assert.strictEqual(c.i1_value, 50000);
  assert.strictEqual(c.i1_mode, 'cash');
  assert.strictEqual(c.i2_value, 60000);
  assert.strictEqual(c.r1_value, 10000);
  assert.strictEqual(c.r1_ref, 'UTR9');
  assert.strictEqual(c.i3_value, '');
});
t('is sparse-safe — a leg in slot 3 lands in slot 3, not slot 1', () => {
  const c = legColumns(readInstallments({ installment_3_value: '900', installment_3_mode: 'card' }), []);
  assert.strictEqual(c.i1_value, '');
  assert.strictEqual(c.i3_value, 900);
  assert.strictEqual(c.i3_mode, 'card');
});
t('legs still CARRY their type — it is just not a report column', () => {
  const legs = readInstallments({ installment_1_value: '5000', installment_1_type: 'cad_advance' });
  assert.strictEqual(legs[0].type, 'cad_advance');
  const c = legColumns(legs, []);
  assert.ok(!Object.keys(c).some(k => k.endsWith('_type')), 'no _type column may be emitted');
});

console.log('legsFromTags — the drafts side rebuilds the same table');
t('parses the writer tag format', () => {
  const { inst, refunds } = legsFromTags(['i1:50000@cash@2026-08-28', 'r1:10000@upi@2026-08-30']);
  assert.deepStrictEqual(inst,    [{ slot: 1, value: 50000, mode: 'cash', date: '2026-08-28', type: 'payment' }]);
  assert.deepStrictEqual(refunds, [{ slot: 1, value: 10000, mode: 'upi',  date: '2026-08-30' }]);
});
t('the trailing @c is still parsed as a cad_advance leg', () => {
  // Not a report column any more, but the parser must keep understanding the tag format — the
  // invoice reads the same encoding, and dropping it here would silently change what a leg means.
  const { inst } = legsFromTags(['i2:5000@CAD Advance@2026-08-20@c']);
  assert.strictEqual(inst[0].type, 'cad_advance');
  assert.strictEqual(inst[0].mode, 'CAD Advance');   // a mode containing a space survives
});
t('ignores every unrelated tag', () => {
  const { inst, refunds } = legsFromTags(['deposit:partial', 'paid:Rs50000', 'pmodes:cash/upi', 'invoice:x']);
  assert.deepStrictEqual(inst, []);
  assert.deepStrictEqual(refunds, []);
});
t('drops a zero or unparseable leg rather than emitting a phantom row', () => {
  const { inst } = legsFromTags(['i1:0@cash@2026-08-28', 'i2:@upi@', 'i3:abc@upi@']);
  assert.deepStrictEqual(inst, []);
});
t('a missing mode or date yields empty strings, not undefined', () => {
  const { inst } = legsFromTags(['i1:1000']);
  assert.strictEqual(inst[0].mode, '');
  assert.strictEqual(inst[0].date, '');
});
t('legs still CARRY their dates — they are just not report columns', () => {
  const { inst, refunds } = legsFromTags(['i1:5000@cash@2026-08-28', 'r1:1000@upi@2026-08-30']);
  assert.strictEqual(inst[0].date, '2026-08-28');
  assert.strictEqual(refunds[0].date, '2026-08-30');
  const cols = legColumns(inst, refunds);
  assert.ok(!Object.keys(cols).some(k => k.endsWith('_date')), 'no _date column may be emitted');
});
t('drafts and orders agree: the same document reads identically both ways', () => {
  // What the tag writer emits for this document, vs what the metafields say.
  const mf = {
    installment_1_value: '50000', installment_1_mode: 'cash', installment_1_date: '2026-08-28',
    refund_1_value: '10000', refund_1_mode: 'upi', refund_1_date: '2026-08-30', refund_1_ref: 'UTR9',
  };
  const fromMf   = legColumns(readInstallments(mf), readRefunds(mf));
  const tagSide  = legsFromTags(['i1:50000@cash@2026-08-28', 'r1:10000@upi@2026-08-30']);
  const fromTags = legColumns(tagSide.inst, tagSide.refunds);
  // Everything matches except the gateway ref, which has no room in a 40-char tag.
  for (const k of Object.keys(fromMf)) {
    if (k === 'r1_ref') continue;
    assert.strictEqual(fromTags[k], fromMf[k], `column ${k}`);
  }
  assert.strictEqual(fromTags.r1_ref, '');
});

console.log('option columns');
t('splits the variant title into positional columns', () => {
  const c = optionColumns(optionValuesFromVariantTitle('18K / YG / 18"'));
  assert.strictEqual(c.option_1, '18K');
  assert.strictEqual(c.option_2, 'YG');
  assert.strictEqual(c.option_3, '18"');
});
t('a single-option product fills only option_1', () => {
  const c = optionColumns(optionValuesFromVariantTitle('22K'));
  assert.deepStrictEqual(c, { option_1: '22K', option_2: '', option_3: '' });
});
t('"Default Title" is not an option — it reads as none', () => {
  assert.deepStrictEqual(optionValuesFromVariantTitle('Default Title'), []);
  assert.deepStrictEqual(optionColumns(optionValuesFromVariantTitle('Default Title')),
    { option_1: '', option_2: '', option_3: '' });
});
t('a blank or missing variant title yields empty columns, never undefined', () => {
  for (const v of ['', null, undefined]) {
    assert.deepStrictEqual(optionColumns(optionValuesFromVariantTitle(v)),
      { option_1: '', option_2: '', option_3: '' });
  }
});
t('a fourth option is dropped rather than shifting the columns', () => {
  const c = optionColumns(optionValuesFromVariantTitle('A / B / C / D'));
  assert.deepStrictEqual(c, { option_1: 'A', option_2: 'B', option_3: 'C' });
});
t('drafts and orders agree: split title matches the real selectedOptions', () => {
  // Orders read variant.selectedOptions; drafts split variant_title. Shopify builds the title by
  // joining those same values with " / ", so the two must produce identical columns.
  const selected = [{ name: 'Metal', value: '18K' }, { name: 'Colour', value: 'YG' }, { name: 'Size', value: '18"' }];
  const fromOrder = optionColumns(selected.map(o => o.value));
  const fromDraft = optionColumns(optionValuesFromVariantTitle('18K / YG / 18"'));
  assert.deepStrictEqual(fromDraft, fromOrder);
});

console.log('SALES_COLS');
t('carries the new sales-staff, category and option columns', () => {
  for (const k of ['sales_staff', 'category', 'option_1', 'option_2', 'option_3']) {
    assert.ok(SALES_COLS.includes(k), `SALES_COLS is missing ${k}`);
  }
});
t('option columns sit beside variant_title, not off in the money block', () => {
  assert.strictEqual(SALES_COLS.indexOf('option_1'), SALES_COLS.indexOf('variant_title') + 1);
  assert.ok(SALES_COLS.indexOf('category') < SALES_COLS.indexOf('variant_title'));
  assert.ok(SALES_COLS.indexOf('option_3') < SALES_COLS.indexOf('sku'));
});
t('carries every leg column the collectors emit', () => {
  for (const k of Object.keys(legColumns([], []))) {
    assert.ok(SALES_COLS.includes(k), `SALES_COLS is missing ${k} — it would be dropped from the CSV`);
  }
});
t('totals sit to the RIGHT of the legs they are computed from', () => {
  assert.ok(SALES_COLS.indexOf('r2_ref') < SALES_COLS.indexOf('amount_paid'));
  assert.ok(SALES_COLS.indexOf('amount_paid') < SALES_COLS.indexOf('net_collected'));
});
t('has no duplicate columns', () => {
  assert.strictEqual(new Set(SALES_COLS).size, SALES_COLS.length);
});

console.log('buy plans in the sales report');
{
  const { planColumns, collectClosedPlans, PLAN_COLS } = require('./reports');
  const S = require('../payments/buy-plan/schedule');
  const plan = { id: 7, draft_order_id: '111', draft_name: '#D400', mode: 'equal', status: 'active',
    total: 60000, installments: 6, start_date: '2026-11-04',
    due_dates: ['2026-11-04', '2026-12-04', '2027-01-04', '2027-02-04', '2027-03-04', '2027-04-04'] };
  const legs = legsFromTags(['i1:10000@card@2026-11-04']).inst;

  t('a non-plan document gets blank plan columns', () => {
    const c = planColumns(null, [], '2026-11-09');
    assert.strictEqual(c.buy_plan, '');
    for (const k of PLAN_COLS) assert.strictEqual(c[k], '');
  });
  t('plan columns come from the same planState and wording as the tracker sheet', () => {
    const c = planColumns(plan, legs, '2026-11-09');
    const st = S.planState(plan, legs, '2026-11-09');
    assert.strictEqual(c.buy_plan, 'Equal');
    assert.strictEqual(c.plan_status, S.statusLabel(plan, st, true));
    assert.strictEqual(c.plan_status, 'Active: on track');
    assert.strictEqual(c.plan_paid, 10000);
    assert.strictEqual(c.plan_balance, 50000);
    assert.strictEqual(c.plan_next_due, '2026-12-04');
    assert.strictEqual(c.plan_next_amount, 10000);
    assert.strictEqual(c.plan_closes_on, '');
  });
  t('a missed installment shows overdue and its closing date', () => {
    const c = planColumns(plan, legs, '2027-01-10');
    assert.ok(/^Active: (overdue|closing)/.test(c.plan_status), c.plan_status);
    assert.ok(c.plan_closes_on, 'closes_on set once late');
  });
  t('every plan column is a sales column', () => {
    assert.ok(SALES_COLS.includes('buy_plan'));
    for (const k of PLAN_COLS) assert.ok(SALES_COLS.includes(k), `SALES_COLS is missing ${k}`);
  });
  t('a closed plan whose draft is gone still shows the money taken, once', () => {
    const closed = { ...plan, id: 8, draft_name: '#D401', status: 'forfeited', closed_reason: 'no payment 60 days',
      voucher_code: 'VCH27-KAHSR-0009', voucher_value: 10000,
      snapshot: { line_items: [{ title: 'Ring', variant_title: '18K / YG / 12', quantity: 1, price: '60000' }],
                  metafields: { installment_1_value: '10000', installment_1_mode: 'card', installment_1_date: '2026-11-04' } } };
    const rows = [];
    collectClosedPlans({ from: '2026-11-01', to: '2026-11-30' },
      rows, { all: [closed, plan], reported: new Set([plan.id]) });
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].stage, 'plan-closed');
    assert.strictEqual(rows[0].plan_status, 'Closed (voucher)');
    assert.strictEqual(rows[0].plan_voucher, 'VCH27-KAHSR-0009 (Rs10000)');
    assert.strictEqual(rows[0].gross_sales, '');          // not a sale
    for (const k of Object.keys(rows[0])) assert.ok(SALES_COLS.includes(k), `row key ${k} not in SALES_COLS`);
  });
  t('a closed plan already listed through its draft is not repeated', () => {
    const rows = [];
    collectClosedPlans({ from: '2026-11-01', to: '2026-11-30' },
      rows, { all: [{ ...plan, status: 'forfeited' }], reported: new Set([plan.id]) });
    assert.strictEqual(rows.length, 0);
  });
}

console.log('savings plans in the sales report');
{
  const { savingsColumns, PLAN_COLS } = require('./reports');
  const R = require('../payments/savings-plan/rules');
  const START = '2026-11-12';
  const splan = { id: 3, draft_order_id: '900', draft_name: '#D900', months: 10, instalment: 2000, start_date: START,
    due_dates: R.dueDates(START, 10), status: 'active' };
  const legs = legsFromTags(['i1:2000@upi@2026-11-12', 'i2:2000@cash@2026-12-12']).inst;
  t('the sale kinds are columns, and savings drafts have slots 7-10', () => {
    for (const k of ['sale_kind', 'savings_plan', 'i7_value', 'i10_mode']) assert.ok(SALES_COLS.includes(k), k);
    assert.strictEqual(SALES_COLS.indexOf('sale_kind'), SALES_COLS.indexOf('stage') + 1);
  });
  t('i10: tags are read back into slot 10', () => {
    const l = legsFromTags(['i10:2000@upi@2027-08-12']).inst;
    assert.deepStrictEqual(l.map(x => [x.slot, x.value]), [[10, 2000]]);
    assert.strictEqual(legColumns(l, []).i10_value, 2000);
  });
  t('a savings draft: its plan, what is saved, what is next', () => {
    const c = savingsColumns(splan, legs, '2026-12-20');
    assert.strictEqual(c.savings_plan, '10 months x Rs2000');
    assert.deepStrictEqual([c.plan_status, c.plan_installments, c.plan_total, c.plan_paid, c.plan_balance, c.plan_next_due, c.plan_next_amount],
      ['Active: on track', 10, 20000, 4000, 16000, '2027-01-12', 2000]);
  });
  t('a late savings plan shows how late and when it closes (two late in a row: 8 days after the next due date)', () => {
    const c = savingsColumns(splan, legs, '2027-01-20');
    assert.deepStrictEqual([c.plan_status, c.plan_closes_on], ['Active: 8 days late', '2027-02-20']);
  });
  t('an ended savings plan shows its voucher', () => {
    const c = savingsColumns({ ...splan, status: 'completed', voucher_code: 'SSV27-KAHSR-0001', voucher_value: 22000 }, legs, '2027-09-12');
    assert.deepStrictEqual([c.plan_status, c.plan_voucher], ['Completed (voucher issued)', 'SSV27-KAHSR-0001 (Rs22000)']);
  });
  t('a savings draft with no plan row still says what it is, plan columns blank', () => {
    const c = savingsColumns(null, legs, '2027-01-20');
    assert.strictEqual(c.savings_plan, 'Savings plan');
    for (const k of PLAN_COLS) assert.strictEqual(c[k], '');
  });
}

console.log(`\n${n} assertions passed`);
