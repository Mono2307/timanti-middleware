// Bank statement and fee checks. Every reference, name and amount here is invented.
const assert = require('assert');
const XLSX = require('xlsx');
process.env.SUPABASE_URL         ||= 'https://recon-bank.invalid';
process.env.SUPABASE_SERVICE_KEY ||= 'not-a-real-key';
const { loadBank, matchBank, covered, bankDate, parseStatement } = require('./recon_bank');
const { checkFee, feeSummary } = require('./recon_fees');
const recon = require('./recon');

let n = 0;
const t = (name, fn) => { fn(); n++; console.log('  ok  ' + name); };
const D = (s) => new Date(s + 'T00:00:00Z');
const book = (aoa) => { const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), 'Sheet1'); return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }); };
const HEAD = ['S.NO', 'Transaction Date', 'Particulars', 'Amount(INR)', 'Debit/Credit'];
const PINE = 'AURACARAT PRIVATE LIMITED', GK = (u) => `NEFT/${u}/EASEBUZZ PVT LTD PA ESCROW A/YES BANK/X1`;
const src = (aoa, name = 'bank statement.xlsx') => recon.memorySource([{ name, buffer: Buffer.isBuffer(aoa) ? aoa : book(aoa) }]);
const credits = (s) => Object.values(loadBank(s).bank_credit);

console.log('bank statement');
t('keeps gateway credits only, but every line counts towards the days covered', () => {
  const b = loadBank(src([HEAD, ['1', '02/03/2030', GK('YESF0000000001'), '1,01,800.10', 'CR'], ['2', '05/03/2030', 'NEFT/ASHA VERMA', '5,000.00', 'CR'],
    ['3', '06/03/2030', PINE, '900.00', 'DR'], ['4', '09/03/2030', 'TAX REFUND', '10.00', 'CR']]));
  assert.deepStrictEqual(Object.values(b.bank_credit).map(c => [c.source, c.amount]), [['GoKwik', 101800.1]]);
  assert.ok(!/ASHA|TAX/.test(JSON.stringify(b)));
  assert.deepStrictEqual(Object.keys(b.bank_span), ['2030-03-02_2030-03-09']);
  assert.ok(covered(Object.values(b.bank_span), D('2030-03-06')) && !covered(Object.values(b.bank_span), D('2030-03-10')));
});
t('reads a CSV with title lines and a separate credit column', () => {
  const s = parseStatement(Buffer.from(`Account statement\n\nDate,Narration,Withdrawal Amt,Deposit Amt\n02-Mar-30,${PINE},,"36,519.50"\n03-Mar-30,RENT,"10,000.00",\n`), true);
  assert.deepStrictEqual(s.credits.map(c => [c.amount, c.source]), [[36519.5, 'Pine Labs']]);
});
t('day comes before month', () => assert.strictEqual(bankDate('02/11/2026').toISOString().slice(0, 10), '2026-11-02'));
t('two identical credits on one day are two; the same file twice is still two', () => {
  const rows = [HEAD, ['1', '02/03/2030', PINE, '500', 'CR'], ['2', '02/03/2030', PINE, '500', 'CR']];
  const two = recon.memorySource([{ name: 'bank a.xlsx', buffer: book(rows) }, { name: 'bank b.xlsx', buffer: book(rows) }]);
  assert.strictEqual(credits(two).length, 2);
});
const B = (utr, source, date, amount) => ({ utr, source, date: D(date), amount });
t('GoKwik by UTR, and a short payment shows its difference', () => {
  const c = credits(src([HEAD, ['1', '02/03/2030', GK('YESF0000000001'), '990', 'CR']]));
  const r = matchBank([B('YESF0000000001', 'GoKwik', '2030-03-02', 1000)], c).found.get('YESF0000000001');
  assert.deepStrictEqual([r.by, r.diff], ['UTR', -10]);
});
t('Pine by exact amount and date, never from the other gateway or a distant date', () => {
  const c = credits(src([HEAD, ['1', '03/03/2030', PINE, '1000', 'CR'], ['2', '03/03/2030', GK('YESF0000000009'), '2000', 'CR'], ['3', '30/03/2030', PINE, '3000', 'CR']]));
  const r = matchBank([B('CB1', 'Pine Labs', '2030-03-02', 1000), B('CB2', 'Pine Labs', '2030-03-02', 2000), B('CB3', 'Pine Labs', '2030-03-02', 3000)], c);
  assert.deepStrictEqual([...r.found.keys()], ['CB1']);
  assert.strictEqual(r.extra.length, 2);
});
t('two batches of one amount and one credit: neither is claimed', () => {
  const c = credits(src([HEAD, ['1', '03/03/2030', PINE, '1000', 'CR']]));
  assert.strictEqual(matchBank([B('CB1', 'Pine Labs', '2030-03-02', 1000), B('CB2', 'Pine Labs', '2030-03-03', 1000)], c).found.size, 0);
});

console.log('through the whole recon');
const csv = (o) => Buffer.from([Object.keys(o[0]).join(','), ...o.map(r => Object.values(r).join(','))].join('\n'));
const gk = (id, utr, credit, day, fee = '25', tax = '4.5') => ({ 'Transaction Type': 'Payment', 'Payment Id': id, Tax: tax, Fee: fee, Credit: credit, 'Platform Order Id': '#7', 'Settlement UTR': utr, 'Settlement Date': `${day}/3/2030 05:30 AM`, 'Payment Method': 'upi' });
const run = (settle, bank) => {
  const files = [{ name: '2030-03/settlement_v2.csv', buffer: csv(settle) },
    { name: '2030-03/transaction-report.csv', buffer: csv(settle.map(s => ({ Status: 'success', Amount: '1000', 'Payment ID': s['Payment Id'], 'Order Number': '', 'Created At': '1/3/2030 02:00 PM', 'Payment Mode': 'upi' }))) },
    { name: '2030-03/Bank March.xlsx', buffer: book([HEAD, ...bank]) }];
  const s = recon.memorySource(files);
  return recon.reconcile({ data: recon.mergeData(JSON.parse(JSON.stringify(recon.parseFiles(s))), {}), docs: [], fileNames: s.list('') });
};
t('a batch in the bank is dated on its payments; a missing batch and a stray credit are reported', () => {
  const r = run([gk('K1', 'YESF0000000001', '970.50', 2), gk('K2', 'YESF0000000002', '970.50', 4)],
    [['1', '02/03/2030', GK('YESF0000000001'), '970.50', 'CR'], ['2', '08/03/2030', PINE, '777', 'CR']]);
  assert.deepStrictEqual(r.payouts.map(p => [p.SettlementUTR, p.Status, p.BankStatus]), [['YESF0000000002', 'Check against bank', 'NOT IN THE BANK'], ['YESF0000000001', 'OK', 'In the bank']]);
  assert.strictEqual(r.rows.find(x => x.TxnID === 'K1').BankDate, '2030-03-02');
  assert.deepStrictEqual(r.checks.filter(c => /bank/i.test(c.Check)).map(c => c.Check), ['Payout not in the bank statement', 'Bank credit with no payout']);
});
t('a gateway charging above the agreed rate is reported with the amount', () => {
  const r = run([gk('K1', 'YESF0000000001', '964.60', 2, '30', '5.4')], [['1', '02/03/2030', GK('YESF0000000001'), '964.60', 'CR']]);
  assert.strictEqual(r.rows[0].FeeCheck, 'Over by 5.90');
  assert.strictEqual(r.fees[0].Status, 'OVERCHARGED');
  assert.ok(r.checks.some(c => c.Check === 'Fee above the agreed rate' && c.Amount === '5.90'));
});

console.log('agreed rates');
const pine = (o) => checkFee({ source: 'Pine Labs', amount: 10000, fee: 0, date: D('2026-10-01'), instrument: 'CREDIT CARD', network: 'VISA', category: '', region: 'Domestic', ...o });
t('each kind of Pine payment is held to its own rate', () => {
  assert.strictEqual(pine({ fee: 241.9 }).status, 'OK (rate to confirm)');
  assert.strictEqual(pine({ fee: 348.1 }).status, 'Over by 106.20');
  assert.strictEqual(pine({ fee: 312.7, network: 'AMEX' }).status, 'OK');
  assert.strictEqual(pine({ fee: 348.1, category: 'Corporate' }).status, 'OK');
  assert.strictEqual(pine({ fee: 324.5, region: 'Foreign' }).status, 'OK');
  assert.strictEqual(pine({ instrument: 'DEBIT CARD', network: 'RUPAY', fee: 5 }).status, 'Over by 5.00');
  assert.strictEqual(pine({ instrument: 'DEBIT CARD', fee: 100 }).status, 'Below agreed rate');
  assert.strictEqual(pine({ instrument: 'EMI', fee: 100 }).status, 'Rate not agreed');
});
t('a rate can start on a date', () => {
  assert.strictEqual(pine({ instrument: 'UPI', amount: 60000, fee: 1.42 }).status, 'Over by 1.42');
  assert.strictEqual(pine({ instrument: 'UPI', amount: 60000, fee: 1.42, date: D('2026-11-06') }).status, 'OK (rate to confirm)');
});
t('undercharging on one payment never hides overcharging on another', () => {
  const a = { source: 'GoKwik', amount: 1000, fee: 35.4 }, b = { source: 'GoKwik', amount: 1000, fee: 10 };
  const s = feeSummary([a, b].map(x => ({ ...x, check: checkFee({ ...x, instrument: 'upi', network: '' }) })));
  assert.deepStrictEqual([s[0].Overcharged, s[0].Status], ['5.90', 'OVERCHARGED']);
});
console.log(`\n${n} assertions passed`);
