// Payment recon. Every name, id and amount here is invented.
const assert = require('assert');
const XLSX = require('xlsx');
process.env.SUPABASE_URL         ||= 'https://recon-test.invalid';
process.env.SUPABASE_SERVICE_KEY ||= 'not-a-real-key';
const { matchAll, paidBy } = require('./recon_match');
const recon = require('./recon');

let n = 0;
const t = (name, fn) => { fn(); n++; console.log('  ok  ' + name); };
const D = (s) => new Date(s + 'T00:00:00Z');
let id = 0;
const pay = (amount, date, o = {}) => ({ id: o.id || `T${++id}`, source: 'Pine Labs', paymentMode: 'UPI', amount, date: D(date), name: '', vpa: '', cardLast4: '', ref: '', ...o });
const doc = (ref, legs, o = {}) => ({ ref, draftRef: '', type: 'order', customer: 'Asha Verma', date: D('2030-03-05'), draftDate: D('2030-03-01'),
  paid: legs.reduce((a, l) => a + l[0], 0), net: legs.reduce((a, l) => a + l[0], 0), mode: '', refunds: [],
  legs: legs.map(([value, mode, date], i) => ({ slot: i + 1, value, mode, date: date ? D(date) : null })), ...o });
const run = (txns, docs, o = {}) => { const r = matchAll({ txns, docs, ...o }); return { ...r, ref: (x) => { const l = r.links.get(x.id); return l && l.parts.length ? l.parts.map(p => p.doc.ref).join(' + ') : 'UNLINKED'; }, how: (x) => (r.links.get(x.id) || {}).method }; };

console.log('matching to recorded instalments');
t('a payment equal to an instalment links even though the order total is far larger', () => {
  const p = pay(21519.5, '2030-03-02');
  const r = run([p], [doc('#1', [[21519.5, 'upi']], { total: 151946 })]);
  assert.strictEqual(r.ref(p), '#1');
});
t('a fully explained order cannot absorb another payment', () => {
  const a = pay(25044, '2030-03-02'), b = pay(35358.56, '2030-03-05'), c = pay(50456, '2030-03-02'), d = pay(15000, '2030-03-03');
  const r = run([a, b, c, d], [doc('#1', [[25044, 'upi'], [35358.56, 'upi']])]);
  assert.deepStrictEqual([a, b, c, d].map(r.ref), ['#1', '#1', 'UNLINKED', 'UNLINKED']);
});
t('two orders with the same amount: the recorded payment date decides', () => {
  const p = pay(5000, '2030-03-02');
  const r = run([p], [doc('#1', [[5000, 'upi', '2030-03-25']], { date: D('2030-03-26') }), doc('#2', [[5000, 'upi', '2030-03-02']])]);
  assert.strictEqual(r.ref(p), '#2');
});
t('two orders that cannot be told apart stay unlinked, with both suggested', () => {
  const p = pay(5000, '2030-03-02');
  const r = run([p], [doc('#1', [[5000, 'upi']]), doc('#2', [[5000, 'upi']], { customer: 'Ravi Rao' })]);
  assert.strictEqual(r.ref(p), 'UNLINKED');
  assert.ok(/#1/.test(r.suggestions.get(p.id)) && /#2/.test(r.suggestions.get(p.id)));
});
t('payment mode separates same-amount instalments', () => {
  const card = pay(15000, '2030-03-02', { paymentMode: 'CARD' }), link = pay(15000, '2030-03-02', { source: 'GoKwik' });
  const r = run([card, link], [doc('#1', [[15000, 'online_link']]), doc('#2', [[15000, 'card']])]);
  assert.deepStrictEqual([r.ref(card), r.ref(link)], ['#2', '#1']);
});
t('the payer named in a UPI ID beats a same-amount rival', () => {
  const p = pay(20000, '2030-03-02', { source: 'GoKwik', vpa: 'ravirao@okbank' });
  const r = run([p], [doc('#1', [[20000, 'online_link']]), doc('#2', [[20000, 'online_link']], { customer: 'Ravi Rao' })]);
  assert.strictEqual(r.ref(p), '#2');
});
t('a payment long before the draft existed is not its advance', () => {
  const p = pay(25000, '2029-11-01');
  assert.strictEqual(run([p], [doc('#1', [[25000, 'upi']])]).ref(p), 'UNLINKED');
});
const dropped = (o = {}) => [doc('#D1', [[55000, 'online_link']], { type: 'draft', date: D('2030-01-22'), draftDate: D('2030-01-22'), ...o }),
  doc('#9', [[55000, 'online_link', '2030-06-10'], [7710, 'upi']], { date: D('2030-04-04'), draftDate: D('2030-03-29') })];
const link = (amount, date, o = {}) => pay(amount, date, { source: 'GoKwik', ...o });
t('money paid on a dropped draft goes to the order that replaced it, to be confirmed once', () => {
  for (const ref of ['', '#D1']) {
    const a = link(30000, '2030-01-22', { ref }), b = link(25000, '2030-01-22', { ref });
    const r = run([a, b], dropped());
    assert.deepStrictEqual([a, b].map(r.ref), ['#9', '#9']);
    assert.ok([a, b].every(x => r.how(x) === 'CARRIED' && r.links.get(x.id).check));
    assert.deepStrictEqual(r.openSlots.map(s => s.value), [7710]);
  }
});
t('a draft and an order each paid for keep their own payment', () => {
  const a = link(55000, '2030-01-22'), b = link(55000, '2030-06-10');
  const r = run([a, b], dropped());
  assert.deepStrictEqual([a, b].map(r.ref), ['#D1', '#9']);
});
t('another customer, or another mode, is not the same money', () => {
  for (const o of [{ customer: 'Ravi Rao' }, { legs: [{ slot: 1, value: 55000, mode: 'cash', date: null }] }]) {
    const a = link(55000, '2030-01-22', { ref: '#D1' });
    assert.strictEqual(run([a], dropped(o)).ref(a), '#D1');
  }
});
t('with no payment found, the order says which draft to look at and the draft is not listed too', () => {
  const s = run([], dropped()).openSlots;
  assert.strictEqual(s.find(x => x.doc.ref === '#9' && x.value === 55000).twin.doc.ref, '#D1');
  assert.ok(s.find(x => x.doc.ref === '#D1').movedTo);
});
t('cash instalments are never expected from a gateway', () => {
  const p = pay(20000, '2030-03-02');
  assert.strictEqual(run([p], [doc('#1', [[20000, 'cash']])]).ref(p), 'UNLINKED');
});

t('no proof: the only possible home is linked, but for a person to confirm', () => {
  const p = pay(55000, '2030-03-03', { paymentMode: 'CARD', name: 'SOMEONE ELSE' });
  const r = run([p], [doc('#1', [[55000, 'card']])]);
  assert.deepStrictEqual([r.ref(p), r.how(p), r.links.get(p.id).check], ['#1', 'ONLY_FIT', true]);
});
t('two payments wanting one instalment: neither gets it', () => {
  const a = pay(5000, '2030-03-02'), b = pay(5000, '2030-03-02');
  const r = run([a, b], [doc('#1', [[5000, 'upi', '2030-03-02']])]);
  assert.deepStrictEqual([a, b].map(r.ref), ['UNLINKED', 'UNLINKED']);
});
t('the payer outranks the date, whatever else agrees', () => {
  const p = pay(50000, '2030-03-02', { source: 'GoKwik', vpa: 'ravirao@okbank' });
  const r = run([p], [doc('#1', [[50000, 'online_link', '2030-03-02']]), doc('#2', [[50000, 'online_link']], { customer: 'Ravi Rao' })]);
  assert.strictEqual(r.ref(p), '#2');
});
t('with no recorded date, the day the draft was raised proves the advance', () => {
  const p = pay(55000, '2030-03-01', { paymentMode: 'CARD', name: 'SOMEONE ELSE' });
  const later = doc('#2', [[55000, 'card']], { customer: 'Ravi Rao', draftDate: D('2030-02-10'), date: D('2030-03-20') });
  const r = run([p], [doc('#1', [[55000, 'card']]), later]);
  assert.deepStrictEqual([r.ref(p), r.how(p), r.links.get(p.id).check], ['#1', 'INSTALMENT', false]);
});
t('a date staff recorded outranks a draft day', () => {
  const p = pay(5000, '2030-03-01');
  const r = run([p], [doc('#1', [[5000, 'upi']]), doc('#2', [[5000, 'upi', '2030-03-01']], { customer: 'Ravi Rao' })]);
  assert.strictEqual(r.ref(p), '#2');
});
t('advance on the draft day plus balance on the order day is the amount paid', () => {
  const docs = () => [doc('#1', [[26968 + 10000, 'upi']], { draftDate: D('2030-03-01'), date: D('2030-03-08') })];
  const a = pay(10000, '2030-03-01'), b = pay(26968, '2030-03-08'), mid = pay(26968, '2030-03-05');
  const r = run([a, b], docs());
  assert.deepStrictEqual([r.ref(a), r.ref(b), r.links.get(a.id).check, r.links.get(a.id).proof], ['#1', '#1', false, 'Date']);
  assert.ok(run([a, mid], docs()).links.get(mid.id).check);      // a part on neither day still needs a person
});
t('who paid is described and never blocks a link', () => {
  const d = { customer: 'Rashmi Iyer' };
  assert.strictEqual(paidBy({ name: 'RASHMI IYER' }, d), 'Customer');
  assert.strictEqual(paidBy({ name: 'RAVI RAO' }, d), 'Paid by someone else: RAVI RAO');
  assert.strictEqual(paidBy({ name: 'null', vpa: 'ra*****@okbank' }, d), 'Hidden (starts "ra", fits the name)');
  assert.strictEqual(paidBy({ name: 'null', vpa: 'so*****@okbank' }, d), 'Hidden by the gateway');
  assert.strictEqual(paidBy({ vpa: '9000000001@ybl' }, d), 'UPI ID 9000000001@ybl, no name in it');
  assert.strictEqual(paidBy({ name: 'null', vpa: '' }, d), 'Not shown by the gateway');
});
t('a bill refused at the terminal and then paid in parts belongs to one order', () => {
  const at = D('2030-03-02').getTime() / 60000 + 1073;
  const a = pay(60000, '2030-03-02', { at: at + 2 }), b = pay(2975, '2030-03-02', { at: at + 3 });
  const docs = [doc('#1', [[60000, 'upi', '2030-03-02'], [2970, 'upi', '2030-03-02'], [5, 'cash', '2030-03-02']])];
  const r = run([a, b], docs, { attempts: [{ id: 'X', amount: 62975, at }] });
  assert.deepStrictEqual([r.ref(b), r.how(b)], ['#1', 'BILL']);
  assert.ok(/62975 at 17:53/.test(r.links.get(a.id).notes));
});
t('a refused bill explains a mistyped instalment: linked, for a person to correct', () => {
  const at = D('2030-03-02').getTime() / 60000 + 1040;
  const a = pay(50456, '2030-03-02', { at: at + 4 }), b = pay(25000, '2030-03-02', { at: at + 7, source: 'GoKwik' });
  const r = run([a, b], [doc('#D1', [[75546, 'card', '2030-03-02']], { type: 'draft' })], { attempts: [{ id: 'X', amount: 75456, at }, { id: 'Y', amount: 75456, at: at + 1 }] });
  assert.deepStrictEqual([a, b].map(r.ref), ['#D1', '#D1']);
  for (const x of [a, b]) { const l = r.links.get(x.id); assert.ok(l.check && /two digits swapped from 75456/.test(l.notes)); }
});
t('a refused bill still belongs to the order after a later instalment is paid on it (a buy plan)', () => {
  const at = D('2030-03-02').getTime() / 60000 + 1040;
  const a = pay(50456, '2030-03-02', { at: at + 4 }), b = pay(25000, '2030-03-02', { at: at + 7, source: 'GoKwik' });
  const d = doc('#D1', [[75456, 'card', '2030-03-02'], [15000, 'online_link', '2030-04-12']], { type: 'draft' });
  const r = run([a, b], [d], { attempts: [{ id: 'X', amount: 75456, at }] });
  assert.deepStrictEqual([a, b].map(x => [r.ref(x), r.how(x), r.links.get(x.id).check]), [['#D1', 'BILL', false], ['#D1', 'BILL', false]]);
  assert.deepStrictEqual(r.openSlots.map(x => x.value), [15000]);
});

console.log('one-to-many and many-to-one');
t('one payment recorded as two instalments', () => {
  const p = pay(2975, '2030-03-02');
  const r = run([p], [doc('#1', [[2970, 'upi', '2030-03-02'], [5, 'cash', '2030-03-02']])]);
  assert.deepStrictEqual([r.ref(p), r.how(p)], ['#1', 'INSTALMENTS']);
  // No recorded date and nobody named: not enough.
  assert.strictEqual(run([p], [doc('#1', [[2970, 'upi'], [5, 'cash']])]).ref(p), 'UNLINKED');
});
t('two payments recorded as one figure, one payer known', () => {
  const a = pay(20000, '2030-03-02', { source: 'GoKwik' }), b = pay(6862.77, '2030-03-05', { paymentMode: 'CARD', name: 'ASHA VERMA' });
  const r = run([a, b], [doc('#1', [[26862.77, 'online_link']])]);
  assert.deepStrictEqual([a, b].map(r.ref), ['#1', '#1']);
  assert.strictEqual(r.links.get(a.id).check, false);      // the sum agrees to the paisa and one part names the customer
});
t('two anonymous round payments never add up to an instalment', () => {
  const a = pay(5000, '2030-03-02'), b = pay(5000, '2030-03-04');
  const r = run([a, b], [doc('#1', [[10000, 'card']])]);
  assert.deepStrictEqual([a, b].map(r.ref), ['UNLINKED', 'UNLINKED']);
});
t('one swipe over two documents needs one customer who is also the payer', () => {
  const docs = () => [doc('#1', [[77394, 'card']]), doc('#2', [[25000, 'card'], [16340, 'card']])];
  const mine = pay(102394, '2030-03-02', { paymentMode: 'CARD', name: 'VERMA ASHA' }), other = pay(102394, '2030-03-02', { paymentMode: 'CARD', name: 'RAVI RAO' });
  assert.strictEqual(run([mine], docs()).ref(mine), '#1 + #2');
  assert.strictEqual(run([other], docs()).ref(other), 'UNLINKED');
});
t('a mistyped instalment is found through the balance due, and flagged for correction', () => {
  const a = pay(40000, '2030-03-02', { source: 'GoKwik' }), b = pay(42338.04, '2030-03-05', { paymentMode: 'CARD' });
  const r = run([a, b], [doc('#1', [[40000, 'online_link'], [423338.04, '']], { net: 82338.04 })]);
  assert.strictEqual(r.ref(b), '#1');
  assert.ok(r.links.get(b.id).fix && /correct it in Shopify/.test(r.links.get(b.id).notes));
});
t('swapped digits without the recorded date are suggested, never linked', () => {
  const p = pay(75456, '2030-03-02');
  const r = run([p], [doc('#1', [[75546, 'card']])]);
  assert.strictEqual(r.ref(p), 'UNLINKED');
  assert.ok(/swapped/.test(r.suggestions.get(p.id)));
});

console.log('corrections and references');
t('a correction wins, frees the instalment it used, and an unlink holds', () => {
  const a = pay(15000, '2030-03-02'), b = pay(15000, '2030-03-02');
  const docs = [doc('#1', [[15000, 'upi']]), doc('#2', [[15000, 'upi']], { customer: 'Ravi Rao' })];
  const r = run([a, b], docs, { overrides: { [a.id]: '#2' } });
  assert.deepStrictEqual([a, b].map(r.ref), ['#2', '#1']);
  const u = run([a, b], docs, { overrides: { [a.id]: 'UNLINKED' } });
  assert.strictEqual(u.ref(a), 'UNLINKED');
  assert.strictEqual(u.how(a), 'MANUAL');
});
t('a draft named by the gateway, or typed by hand, means the order it became', () => {
  const a = pay(9999, '2030-03-02', { ref: '#D7' }), b = pay(111, '2030-03-02');
  const r = run([a, b], [doc('#1', [[9999, 'upi']], { draftRef: '#D7' })], { overrides: { [b.id]: 'd7' } });
  assert.deepStrictEqual([a, b].map(r.ref), ['#1', '#1']);
});

console.log('files, refunds and payouts');
const csv = (rows) => { const h = Object.keys(rows[0]); return [h, ...rows.map(r => h.map(k => r[k]))].map(l => l.join(',')).join('\n'); };
const file = (name, body) => ({ name, buffer: Buffer.from(body) });
const pineRow = (o) => ({ 'Txn Status': 'success', Type: 'SALE', Amount: '', 'Transaction ID': '', 'Customer Payment Mode ID': '', Name: '', 'Payment Mode': 'CARD', Date: '', 'Bill Invoice': '', ...o });
const mpr = (sales, refunds, summary) => {
  const wb = XLSX.utils.book_new();
  const add = (name, aoa) => XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), name);
  add('Summary report', [['title'], ['Total', 'Refund', 'Risk Release', 'Final payout to ME A/C', 'UTR No.', 'UTR amount', 'Payout Date'], ...summary]);
  add('Trxn details', [['x'], ['Trxn type', 'Transaction Id', 'Total Fee (including Taxes)', 'Paid to Merchant A/c', 'UTR No', 'Settlement Date', 'Txn Date', 'Gross Txn Amount', 'Instrument Type'], ...sales]);
  add('Recovery adjustment report', [['title'], ['Adjustment Type', 'Reference Id', 'Raised Date', 'Adjustment Date', 'CR/DR', 'Total Amount', 'Adjusted Amount', 'UTR No.', 'Parent Txn Id'], ...refunds]);
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
};
const saleRow = (o, m) => ({ order_name: o, draft_name: '', customer: 'Asha Verma', amount_paid: m.paid, net_to_collect: m.paid, net_sales: m.paid, taxable_value: 0, igst: 0, sgst: 0, cgst: 0,
  _meta: { createdAt: '2030-03-02T10:00:00Z', legs: m.legs || [], refunds: m.refunds || [] } });
const files = [
  file('2030-03/All transactions.csv', csv([
    pineRow({ 'Transaction ID': '501', Amount: '40000', Date: '02/03/2030 01:00:00 PM', Name: 'ASHA VERMA' }),
    pineRow({ 'Transaction ID': '502', Amount: '60000', Date: '20/03/2030 01:00:00 PM' }),
    pineRow({ 'Transaction ID': '503', Amount: '40000', Date: '18/03/2030 01:00:00 PM', Type: 'REFUND' }),
  ])),
  { name: '2030-03/MPR.xlsx', buffer: mpr(
    [['SALE', '501', 1000, 39000, 'U1', '3-Mar-30', '2-Mar-30', 40000, 'CARD'], ['SALE', '502', 1500, 58500, 'U2', '21-Mar-30', '20-Mar-30', 60000, 'CARD']],
    [['REFUND', '9', '18-Mar-30', '21-Mar-30', 'DEBIT', 40000, 40000, 'U2', '501']],
    [[39000, 0, 0, 39000, 'U1', 39000, '3-Mar-30'], [58500, 40000, 0, 18500, 'U2', 18500, '21-Mar-30']]) },
  file('2030-03/settlement_v2.csv', csv([{ 'Transaction Type': 'Refund', 'Payment Id': 'RKWIK1', 'Order Id': 'KWIK77', Debit: '450', Credit: '0', 'Platform Order Id': '#5', 'Settlement UTR': 'G1', 'Settlement Date': '4/3/2030 05:30 AM' }])),
];
const sales = [saleRow('#1', { paid: 40000, legs: [{ slot: 1, value: 40000, mode: 'card' }], refunds: [{ value: 40000, mode: 'card', date: '2030-03-18' }] }),
  saleRow('#2', { paid: 7000, legs: [{ slot: 1, value: 7000, mode: 'cash' }], refunds: [{ value: 7000, mode: 'cash', date: '2030-03-10' }] }),
  saleRow('#3', { paid: 9000, legs: [{ slot: 1, value: 9000, mode: 'card' }], refunds: [{ value: 9000, mode: 'card', date: '2030-03-05' }] })];
const full = (o = {}) => {
  const src = recon.memorySource(files);
  const { docs, ignored } = recon.docsFromSales(sales, o);
  return recon.reconcile({ data: recon.mergeData(o.stored, recon.parseFiles(src)), docs, ignored, fileNames: src.list(''), instruments: o.instruments || [] });
};
t('a refund taken out of a payout is found, tied to its payment and order, and counted once', () => {
  const r = full();
  const x = r.refunds.filter(z => z.OrderRef === '#1');
  assert.strictEqual(x.length, 1);
  assert.deepStrictEqual([x[0].Status, x[0].GatewayUTR, x[0].OriginalTxnID], ['Matched', 'U2', '501']);
  const line = r.rows.filter(z => z.TxnType === 'REFUND' && z.OrderRef === '#1');
  assert.deepStrictEqual(line.map(z => z.NetPaid), ['-40000.00']);
});
t('the payout reconciles once the refund is taken off', () => {
  const p = full().payouts.find(z => z.SettlementUTR === 'U2');
  assert.deepStrictEqual([p.Refunds, p.ExpectedPayout, p.PaidToBank, p.Status], ['40000.00', '18500.00', '18500.00', 'OK']);
});
t('cash refunds, unseen refunds and unrecorded refunds are told apart', () => {
  const s = Object.fromEntries(full().refunds.map(z => [z.OrderRef, z.Status]));
  assert.strictEqual(s['#2'], 'Paid back outside the gateway');
  assert.strictEqual(s['#3'], 'Recorded, not seen in gateway');
  assert.strictEqual(s['#5'], 'Not recorded in Shopify');
});
t('a refunded draft that left Shopify still claims its payment, through the refund ledger', () => {
  const led = [{ instrument_type: 'refund', status: 'refunded', source_order_name: '#D9', customer_name: 'Asha Verma', value: '40000', refund_mode: 'card', refunded_at: '2030-03-18' }];
  const { docs, ignored } = recon.docsFromSales(sales.slice(1), { ledger: led });
  const r = recon.reconcile({ data: recon.mergeData(null, recon.parseFiles(recon.memorySource(files))), docs, ignored });
  assert.strictEqual(r.rows.find(z => z.TxnID === '501').OrderRef, '#D9');
  assert.strictEqual(r.refunds.find(z => z.OrderRef === '#D9').Status, 'Matched');
});
t('test customers are left out entirely', () => {
  assert.strictEqual(full({ ignore: ['asha  VERMA'] }).rows.find(z => z.TxnID === '501').OrderRef, 'UNLINKED');
});
t('a month no longer uploaded still counts, from memory, and re-uploading never doubles it', () => {
  const stored = JSON.parse(JSON.stringify(recon.parseFiles(recon.memorySource(files))));
  const { docs } = recon.docsFromSales(sales);
  const only = recon.reconcile({ data: recon.mergeData(stored, {}), docs });
  assert.strictEqual(only.rows.find(z => z.TxnID === '501').OrderRef, '#1');
  assert.strictEqual(full({ stored }).rows.length, only.rows.length);
});
t('a month folder missing one of its four files is reported', () => {
  const miss = full().checks.filter(c => c.Check === 'File missing');
  assert.deepStrictEqual(miss.map(c => c.Detail), ['Folder 2030-03 has no GoKwik transaction-report file']);
});

// ── The sheet script, run against a tiny in-memory spreadsheet ──
console.log('the sheet script');
function sheetWorld({ grid, answer }) {
  const vm = require('vm'), fs = require('fs'), path = require('path');
  const sheets = {}, sent = [];
  const mk = (name, g = []) => {
    const s = sheets[name] = { g };
    const cell = (r, c) => (g[r - 1] || [])[c - 1] ?? '';
    s.getLastRow = () => { for (let i = g.length; i; i--) if ((g[i - 1] || []).some(v => v !== '' && v != null)) return i; return 0; };
    s.getLastColumn = () => Math.max(0, ...g.map(r => (r || []).length));
    s.getRange = (r, c, h = 1, w = 1) => { const o = {
      getDisplayValues: () => Array.from({ length: h }, (_, i) => Array.from({ length: w }, (_, j) => String(cell(r + i, c + j)))),
      getDisplayValue: () => String(cell(r, c)), getValue: () => cell(r, c),
      setValues: (v) => { v.forEach((row, i) => { const k = r + i - 1; while (g.length <= k) g.push([]); row.forEach((x, j) => { g[k][c + j - 1] = x; }); }); return o; },
      setValue: (v) => o.setValues([[v]]), setFontWeight: () => o, setNumberFormat: () => o,
      clearContent: () => o.setValues(Array.from({ length: h }, () => Array(w).fill(''))) }; return o; };
    return s;
  };
  mk('Payment Recon', grid);
  const files = [{ n: 'MPR.xlsx' }, { n: 'Sales.csv' }, { n: 'Bank March.xlsx' }];
  const it = (a) => { let i = 0; return { hasNext: () => i < a.length, next: () => a[i++] }; };
  const blob = (nm) => ({ setName: () => blob(nm), getName: () => nm, getBytes: () => [1] });
  const folder = (nm, fs2, subs) => ({ getName: () => nm, getFiles: () => it(fs2.map(f => ({ getName: () => f.n, getBlob: () => blob(f.n) }))), getFolders: () => it(subs) });
  const ctx = { console, SpreadsheetApp: { getUi: () => ({ alert() {} }), getActiveSpreadsheet: () => ({ getSheetByName: (x) => sheets[x] || null, insertSheet: (x) => mk(x) }) },
    LockService: { getDocumentLock: () => ({ tryLock: () => true, releaseLock() {} }) }, PropertiesService: { getScriptProperties: () => ({ getProperty: () => 'k' }) },
    DriveApp: { getFolderById: () => folder('root', [], [folder('2030-03', files, [])]) },
    Utilities: { base64Encode: () => 'eA==', formatDate: () => 'now' },
    UrlFetchApp: { fetch: (u, o) => { sent.push({ ...JSON.parse(o.payload), headers: o.headers }); return { getResponseCode: () => answer.code || 200, getContentText: () => JSON.stringify(answer.body || {}) }; } } };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../../../services/reporting/apps-script.js'), 'utf8'), ctx);
  return { run: () => ctx.runRecon_(true), sheets, sent };
}
const answer = { body: { rows: full().rows, refunds: full().refunds, payouts: full().payouts, bank: full().bank, fees: full().fees, checks: full().checks, saved: true } };
t('sends only gateway and bank files, with their month folder and the secret, and fills six tabs', () => {
  const w = sheetWorld({ grid: [['Drive folder ID', 'F']], answer });
  w.run();
  assert.deepStrictEqual(w.sent[0].files.map(f => f.name), ['2030-03/MPR.xlsx', '2030-03/Bank March.xlsx']);
  assert.strictEqual(w.sent[0].headers['x-sheet-secret'], 'k');
  assert.deepStrictEqual(Object.keys(w.sheets), ['Payment Recon', 'Recon Checks', 'Refunds', 'Payouts', 'Bank', 'Fees']);
  assert.strictEqual(w.sheets['Payment Recon'].g[4][0], 'Source');
});
t('a changed OrderRef, a cleared one and an OK are sent on the next run; untouched rows are not', () => {
  const w = sheetWorld({ grid: [['Drive folder ID', 'F']], answer });
  w.run();
  const g = w.sheets['Payment Recon'].g, h = g[4], c = (k) => h.indexOf(k);
  const row = (tx) => g.find(r => r[c('TxnID')] === tx);
  row('502')[c('OrderRef')] = '#3';
  w.run();
  assert.deepStrictEqual(w.sent[1].overrides, { 502: '#3' });
  const g2 = w.sheets['Payment Recon'].g;
  g2.find(r => r[c('TxnID')] === '501')[c('OrderRef')] = '';
  w.run();
  assert.deepStrictEqual(w.sent[2].overrides, { 501: 'AUTO' });
  const r3 = w.sheets['Payment Recon'].g.find(r => r[c('TxnID')] === '501');
  r3[c('SystemReview')] = 'CHECK'; r3[c('Review')] = 'ok';
  w.run();
  assert.deepStrictEqual(w.sent[3].overrides, { 501: '#1' });
});
t('a failed run leaves a tab in the old layout exactly as it was', () => {
  const old = () => [['Drive folder ID', 'F'], ['', ''], ['Source', 'TxnID', 'OrderRef'], ['Pine Labs', '1', '#1']];
  const w = sheetWorld({ grid: old(), answer: { code: 500 } });
  w.run();
  assert.deepStrictEqual(w.sheets['Payment Recon'].g, old());
});

console.log(`\n${n} assertions passed`);
