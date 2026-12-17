// The Google Sheet numbering script, run against a fake spreadsheet: no number without an amount.
const assert = require('assert'), fs = require('fs'), vm = require('vm'), path = require('path');
const src = fs.readFileSync(path.join(__dirname, '../services/serialization/manual-serials-apps-script.js'), 'utf8');
const run = ({ grid, answers, confirm = 'YES', failOnce = false }) => {
  const log = { sent: [], alerts: [], prompts: [] }, props = { SHEET_API_SECRET: 'x' };
  const W = Math.max(...grid.map(r => r.length));
  const cell = (r, c) => ({ isPartOfMerge: () => false, getA1Notation: () => String.fromCharCode(64 + c) + r, setValue(v) { grid[r - 1][c - 1] = v; return this; }, setNote(n) { log.note = n; return this; }, setFontColor() { return this; }, setFontStyle() { return this; }, setFontWeight() { return this; } });
  const sheet = {
    getName: () => 'Delivery Challan (KA-MH)', getSheetId: () => 1, getLastRow: () => grid.length, getLastColumn: () => W, getMaxRows: () => 100, getMaxColumns: () => 26,
    getRange: (a, b, h) => (typeof a === 'string' ? cell(+a.slice(1), a.charCodeAt(0) - 64) : h ? { getDisplayValues: () => grid.map(r => Array.from({ length: W }, (_, i) => String(r[i] ?? ''))) } : cell(a, b)),
  };
  const ui = { Button: { YES: 'YES', OK: 'OK' }, ButtonSet: {}, alert: (...a) => { log.alerts.push(a.join('\n')); return a.length > 1 ? confirm : 'OK'; },
    prompt: (t, m) => { log.prompts.push(m); const v = answers.shift(); return { getSelectedButton: () => (v === null ? 'CANCEL' : 'OK'), getResponseText: () => v }; } };
  const store = { getProperty: k => props[k] ?? null, setProperty: (k, v) => { props[k] = v; } };
  const ctx = { SpreadsheetApp: { getUi: () => ui, getActiveSheet: () => sheet, getActive: () => ({ getSheets: () => [sheet] }) }, LockService: { getDocumentLock: () => ({ waitLock() {}, releaseLock() {} }) },
    PropertiesService: { getDocumentProperties: () => store, getScriptProperties: () => store }, Utilities: { getUuid: () => 'ref-1', formatDate: () => 'now' },
    UrlFetchApp: { fetch: (u, o) => { log.sent.push(JSON.parse(o.payload)); if (failOnce) { failOnce = false; throw new Error('timeout'); } return { getResponseCode: () => 200, getContentText: () => JSON.stringify({ success: true, serial_code: 'DC-KAHSR-0015', serial_no: 15 }) }; } } };
  vm.createContext(ctx); vm.runInContext(src, ctx);
  return { log, grid, ctx, mint: () => ctx.mintThisNumber() };
};
const form = () => [['Delivery Challan no.', ''], ['Item', 'Qty', 'Value'], ['Ring', '1', '₹1,25,000.00'], ['Total', '1', '₹1,25,000.00']];
let n = 0; const ok = (name, fn) => { fn(); n++; console.log('  ok  ' + name); };
ok('the total on the form is suggested, and OK records it', () => { const t = run({ grid: form(), answers: [''] }); t.mint();
  assert.match(t.log.prompts[0], /Rs 1,25,000\n/); assert.strictEqual(t.log.sent[0].label, 'KA-HSR → MH-HQ · Rs 1,25,000'); assert.strictEqual(t.grid[0][1], 'DC-KAHSR-0015'); });
ok('a typed amount replaces the suggestion', () => { const t = run({ grid: form(), answers: ['Rs. 98,500.50'] }); t.mint(); assert.match(t.log.sent[0].label, /Rs 98,500\.50$/); });
ok('no total on the form and nothing typed: no number drawn', () => { const t = run({ grid: [['Delivery Challan no.', '']], answers: [''] }); t.mint(); assert.strictEqual(t.log.sent.length, 0); });
ok('text, zero or a negative is refused', () => { for (const v of ['tbc', '0', '-500']) { const t = run({ grid: form(), answers: [v] }); t.mint(); assert.strictEqual(t.log.sent.length, 0, v); } });
ok('cancelling either box draws nothing', () => { for (const o of [{ answers: [null] }, { answers: [''], confirm: 'NO' }]) { const t = run({ grid: form(), ...o }); t.mint(); assert.strictEqual(t.log.sent.length, 0); } });
ok('a retry after a timeout keeps the same reference and amount, without asking again', () => { const t = run({ grid: form(), answers: ['5000'], failOnce: true }); t.mint(); t.mint();
  assert.strictEqual(t.log.prompts.length, 1); assert.deepStrictEqual(t.log.sent[0], t.log.sent[1]); });
ok('Grand Total wins over Total; large figures group the Indian way', () => { const t = run({ grid: [...form(), ['Grand Total (₹):', '', '12345678']], answers: [''] }); t.mint(); assert.match(t.log.sent[0].label, /Rs 1,23,45,678$/); });
console.log(`manual serials sheet: ${n} passed`);
