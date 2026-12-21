// The packing slip in the Google Sheet script, run against a fake copy of the KA-MH spreadsheet's three tabs
// (layout as read on 2026-12-21): it carries the number, date and item lines of the chosen minted document,
// and never replaces lines staff typed unless asked.
const assert = require('assert'), fs = require('fs'), vm = require('vm'), path = require('path');
const src = fs.readFileSync(path.join(__dirname, '../services/serialization/manual-serials-apps-script.js'), 'utf8');

const col = (n) => String.fromCharCode(64 + n);
function makeSheet(name, id, rows) {
  const grid = rows.map(r => r.slice());
  const width = () => Math.max(...grid.map(r => r.length), 1);
  const get = (r, c) => (grid[r - 1] || [])[c - 1];
  const set = (r, c, v) => { while (grid.length < r) grid.push([]); grid[r - 1][c - 1] = v; };
  const show = (v) => (v == null ? '' : Object.prototype.toString.call(v) === '[object Date]' ? 'DATE' : String(v));
  const range = (r, c, h = 1, w = 1) => ({
    getSheet: () => sheet, getRow: () => r, getLastColumn: () => c + w - 1, getA1Notation: () => col(c) + r,
    isPartOfMerge: () => false, getMergedRanges: () => [],
    getDisplayValues: () => Array.from({ length: h }, (_, i) => Array.from({ length: w }, (_, j) => show(get(r + i, c + j)))),
    getDisplayValue: () => show(get(r, c)), getValue: () => get(r, c),
    setValue(v) { set(r, c, v); return this; }, setNote(n) { sheet.notes[col(c) + r] = n; return this; }, clearNote() { return this; },
    setFontColor() { return this; }, setFontStyle() { return this; }, setFontWeight() { return this; },
  });
  const sheet = {
    notes: {}, grid,
    getName: () => name, getSheetId: () => id,
    getLastRow: () => grid.length, getLastColumn: width, getMaxRows: () => 200, getMaxColumns: () => 26,
    getRange: (a, b, h, w) => (typeof a === 'string' ? range(+a.slice(1), a.charCodeAt(0) - 64) : range(a, b, h, w)),
    cell: (a1) => get(+a1.slice(1), a1.charCodeAt(0) - 64),
  };
  return sheet;
}

const blank = (n) => Array.from({ length: n }, () => []);
function spreadsheet({ choice = 'Delivery Challan', slipLines = [], dcMinted = true, slipState = null } = {}) {
  const dc = makeSheet('Delivery Challan (KA-MH)', 1, [
    ['DELIVERY CHALLAN'], [], [], ['Delivery Challan no.', 'DC-KAHSR-0013'], ...blank(14),
    ['S.No.', 'Description of Goods', '', 'Design Code', 'Original Inv No', 'Gross Weight (Gms)', 'Stone weight (Cts)', 'Net Weight (Gms)', 'Value of Goods'],
    ['1', '18kt jewellery', '', '7111319', '', '', '', '', '₹300,000.00'],
    [], [], [],
    ['', 'Total', '', '', '', '0.00', '', '0.00', '₹300,000.00'],
    ['Total Value (in words)', 'Rupees Three Lakh Only'],
  ]);
  const head = ['S. No.', 'Item Description', 'HSN Code', 'Qty', 'Gross Wt (g)', 'Rate per g', 'Gross Value', 'Rate', 'Value', 'Discount', 'Value after Discount'];
  const iss = makeSheet('Inter Store Sales (KA-MH)', 2, [
    [], ['', '', '', '', '', 'Invoice Number'], ['', '', '', '', '', 'AURA-KAHSR-0003'], ...blank(11),
    head, head,
    ['1', 'Necklace', '7111319', '1', '  4.854 ', '', '', '', '₹54,727.00', '', '₹54,727.00'],
    [], [], [], ['', '', '', '', '', '', '', '', '', '', '', '', '12'],
    ['', 'Taxable Value', '', '', '', '', '', '', '', '', '₹ 54,727.00'],
    ['', 'IGST  @ 3%', '3%', '', '', '', '', '', '', '', '₹ 1,641.81'],
  ]);
  const numbered = Array.from({ length: 15 }, (_, i) => [String(i + 1), ...(slipLines[i] || [])]);
  const slip = makeSheet('Packing Slip', 3, [
    [], ['PACKING SLIP'], [], ['Ships with', choice, ''], ['Date', ''], [],
    ['From (KA-HSR)', '', 'To (MH-HQ)'], ['Auracarat'], ['No.2634'], ['29 Karnataka'], [],
    ['S.No', 'SKU', 'Description', 'Qty', 'Gross wt (g)', 'Net wt (g)', 'Value (INR)'],
    ...numbered,
  ]);
  const props = {
    'serial.state.1': JSON.stringify(dcMinted ? { phase: 'minted', serial_code: 'DC-KAHSR-0013', minted_at: '2026-12-17T11:23:43Z' } : { phase: 'new' }),
    'serial.state.2': JSON.stringify({ phase: 'minted', serial_code: 'AURA-KAHSR-0003', minted_at: '2026-12-17T11:14:57Z' }),
  };
  if (slipState) props['serial.state.3'] = JSON.stringify(slipState);
  const alerts = [];
  const answers = [];
  const ui = { Button: { YES: 'YES', OK: 'OK' }, ButtonSet: {}, alert: (...a) => { alerts.push(a.join('\n')); return a.length > 2 ? (answers.shift() || 'NO') : 'OK'; } };
  const store = { getProperty: k => props[k] ?? null, setProperty: (k, v) => { props[k] = v; } };
  const ctx = {
    SpreadsheetApp: { getUi: () => ui, getActive: () => ({ getSheets: () => [dc, iss, slip] }), getActiveSheet: () => slip },
    PropertiesService: { getDocumentProperties: () => store, getScriptProperties: () => store },
    Utilities: { formatDate: () => '17 Dec 2026 16:53', getUuid: () => 'x' },
  };
  vm.createContext(ctx); vm.runInContext(src, ctx);
  const choose = (v) => { slip.getRange('B4').setValue(v); ctx.onEdit({ range: slip.getRange('B4') }); };
  const row = (n) => slip.grid[12 + n - 1].slice(1, 7);  // slip line n: SKU … Value
  return { ctx, dc, iss, slip, alerts, answers, choose, row, state: () => JSON.parse(props['serial.state.3'] || '{}') };
}

let n = 0; const ok = (name, fn) => { fn(); n++; console.log('  ok  ' + name); };

ok('Delivery Challan: the number, the mint date and the challan line land on an empty slip', () => {
  const s = spreadsheet(); s.choose('Delivery Challan');
  assert.strictEqual(s.slip.cell('C4'), 'DC-KAHSR-0013');           // right of the dropdown: this book has no "Packing Slip no." caption
  assert.strictEqual(Object.prototype.toString.call(s.slip.cell('B5')), '[object Date]');
  assert.deepStrictEqual(s.row(1), ['7111319', '18kt jewellery', '', '', '', 300000]);
  assert.deepStrictEqual(s.row(2), ['', '', '', '', '', '']);
});

ok('Interstore Sale: the AURA number and the invoice line replace lines the script copied itself', () => {
  const s = spreadsheet(); s.choose('Delivery Challan'); s.choose('Interstore Sale');
  assert.strictEqual(s.slip.cell('C4'), 'AURA-KAHSR-0003');
  // The value after discount, not before; a heading repeated by a merge is not a line.
  assert.deepStrictEqual(s.row(1), ['', 'Necklace', 1, 4.854, '', 54727]);
  assert.deepStrictEqual(s.row(2), ['', '', '', '', '', '']);
});

ok('the dropdown is read by its words: "Inter Store Sale", "AURA" and "DC" pick the right document', () => {
  for (const [v, want] of [['Inter Store Sale', 'AURA-KAHSR-0003'], ['AURA', 'AURA-KAHSR-0003'], ['DC', 'DC-KAHSR-0013'], ['Interstore Sales', 'AURA-KAHSR-0003']]) {
    const s = spreadsheet(); s.choose(v); assert.strictEqual(s.slip.cell('C4'), want, v);
  }
});

ok('lines staff typed are never replaced by the dropdown: only the number follows it', () => {
  const s = spreadsheet(); s.choose('Delivery Challan');
  s.slip.getRange('C14').setValue('14kt bangles, 2 pcs');            // staff add detail
  s.choose('Interstore Sale');
  assert.strictEqual(s.slip.cell('C4'), 'AURA-KAHSR-0003');
  assert.strictEqual(s.slip.cell('C13'), '18kt jewellery');
  assert.strictEqual(s.slip.cell('C14'), '14kt bangles, 2 pcs');
  assert.match(s.slip.notes.C4, /Lines left as they are/);
});

ok('from the menu, typed lines are replaced only when staff say yes', () => {
  const lines = [['Bangles', '14kt bangles', '2', '', '', '100000']];
  const no = spreadsheet({ slipLines: lines }); no.ctx.copyPackingSlipNumber();
  assert.strictEqual(no.slip.cell('C13'), '14kt bangles');
  const yes = spreadsheet({ slipLines: lines }); yes.answers.push('YES'); yes.ctx.copyPackingSlipNumber();
  assert.strictEqual(yes.slip.cell('C13'), '18kt jewellery');
  assert.match(yes.alerts[0], /typed by hand/);
});

ok("today's slip (DC-13, four lines typed, saved by the old script) is left exactly as it is", () => {
  const lines = [['Bangles', '14kt bangles, B', '2', '', '', '100000'], ['Bangles', '14kt bangle B', '2', '', '', '100000'],
    ['Neklace', '14kt Neklace', '1', '', '', '50000'], ['Pendent', '18 kt pendent', '1', '', '', '50000']];
  const s = spreadsheet({ slipLines: lines, slipState: { phase: 'packing-slip', serial_code: 'DC-KAHSR-0013' } });
  const before = JSON.stringify(s.slip.grid.slice(12));
  s.ctx.syncPackingSlipsQuietly_();
  assert.strictEqual(JSON.stringify(s.slip.grid.slice(12)), before);
  assert.strictEqual(s.slip.cell('C4'), 'DC-KAHSR-0013');
});

ok('a document not yet minted clears the number but keeps the lines', () => {
  const s = spreadsheet({ dcMinted: false, slipLines: [['X', 'kept', '1', '', '', '5']] }); s.choose('Delivery Challan');
  assert.strictEqual(s.slip.cell('C4'), '');
  assert.strictEqual(s.slip.cell('C13'), 'kept');
  assert.match(s.slip.notes.C4, /Waiting for the Delivery Challan/);
});

console.log(`packing slip sheet: ${n} passed`);
