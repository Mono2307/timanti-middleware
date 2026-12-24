/**
 * Timanti Reports — Google Apps Script
 * ─────────────────────────────────────
 * One sheet, one tab per report. A single "📊 Reports" menu drives every report the middleware
 * exposes; each menu item writes to its own named tab. Filter cells live at the top of each tab
 * (labels auto-laid on every run); the result table is written below them.
 *
 * Reports:
 *   Sales          GET /api/sales-report      — stitched line-item sales (drafts + orders), GST columns
 *   Adjustments    GET /api/adjustment-report — per-order sales/adjustment breakdown, GST columns
 *   Payment Recon  POST /api/recon            — Pine/GoKwik payments ↔ recorded instalments. Also fills
 *                                               Recon Checks, Refunds, Payouts, Bank and Fees. See RECON_PROCESS.md.
 *   Credit Ledger  GET /api/recon-ledger      — voucher/exchange-note/advance/refund lifecycle
 *                                               (summary/outstanding/tieout/detail). Put `refund` in
 *                                               the Type filter to see refunds alone; that view has no
 *                                               fixed column list, so its refund fields (refunded_at,
 *                                               refund_mode, gateway_ref) appear on their own.
 *   Serial         GET /api/serial-report     — per-serial list from the serial ledger
 *   Counters       GET /api/serial-counters   — current counter per use case (next number)
 *
 * Setup (one-time): Extensions → Apps Script → paste this file → Save → reload the sheet.
 * Then pick "📊 Reports" → any report. The first run of each creates its tab and lays out the filters.
 */

const MIDDLEWARE_URL = 'https://timanti-middleware.fly.dev'; // update if the Fly URL changes

// Each report: the tab it writes to, its endpoint, the filter cells it reads (label + query param,
// laid out top-to-bottom from row 1), and an explicit column order (omit → derive from the JSON keys).
const REPORTS = {
  sales: {
    tab: 'Sales', endpoint: '/api/sales-report',
    filters: [
      { label: 'From (YYYY-MM-DD)', param: 'from', required: true },
      { label: 'To (YYYY-MM-DD)',   param: 'to',   required: true },
      { label: 'State (opt)',       param: 'state' },
      { label: 'Stage (opt)',       param: 'paymentStatus' },
    ],
    cols: ['stage','payment_type',
           // Gold value lock / Equal on every line of a buy-plan document — filter on it.
           'buy_plan',
           'draft_name','order_name','day','customer',
           // Who raised the sale (custom.employee_name).
           'sales_staff',
           'place_of_supply','shipping_state',
           // category is the Shopify product type; option_1..3 are the variant option values split
           // out of variant_title so they can be filtered and pivoted.
           'product_title','category','variant_title','option_1','option_2','option_3',
           'sku','hsn','qty','gross_sales','discount','net_sales',
           // Must mirror SALES_COLS in services/reporting/reports.js — a column missing here is
           // silently dropped from the sheet rather than erroring.
           'taxable_value','igst','sgst','cgst','custom_serial',
           // Money movement leg by leg, spread rightward — i* is money in, r* money out. Replaces the
           // old advance/final two-slot framing. r*_ref is the gateway UTR. No per-leg date or type:
           // `day` is the date this report is keyed on, and the mode carries the tender.
           'i1_value','i1_mode',
           'i2_value','i2_mode',
           'i3_value','i3_mode',
           'i4_value','i4_mode',
           'i5_value','i5_mode',   // buy plans only
           'i6_value','i6_mode',
           'r1_value','r1_mode','r1_ref',
           'r2_value','r2_mode','r2_ref',
           // Which piece a refund was for, and refunds only Shopify knows about.
           'refund_this_piece','refund_piece_unknown','refund_only_in_shopify',
           // Totals, to the right of the legs they are computed from. amount_paid is GROSS collected
           // and amount_refunded what went back; net_collected is the figure to sum for a collections
           // total. All three ride along so a refund can be reconciled against the legs.
           'amount_paid','amount_refunded','refund_settled','refund_check','net_collected','amount_pending','net_to_collect',
           'payment_mode','installments',
           // Buy plan standing — same wording as the Buy Plan Tracker sheet.
           'plan_status','plan_installments','plan_total','plan_paid','plan_balance',
           'plan_next_due','plan_next_amount','plan_closes_on','plan_voucher'],
  },
  adjustments: {
    tab: 'Adjustments', endpoint: '/api/adjustment-report', totals: true,
    filters: [
      { label: 'From (YYYY-MM-DD)', param: 'from', required: true },
      { label: 'To (YYYY-MM-DD)',   param: 'to',   required: true },
    ],
    cols: ['name','created_at','customer','place_of_supply','shipping_state','custom_serial','hsn',
           'qty','gross_value','discount_applied','taxable_value','igst','sgst','cgst','voucher_value',
           // refund_value is money OUT and is deliberately NOT part of any sales sum — it sits in its
           // own column so the existing totals keep meaning exactly what they meant before.
           // document_state is only populated on refund rows whose draft never became an order.
           'exchange_note_value','old_gold_value','advance','amount_to_be_collected','amount_paid','total_price',
           'refund_value','refund_only_in_shopify','refund_pieces','refund_settled','refund_check','document_state','instruments_issued','instruments_redeemed'],
  },
  recon: {
    tab: 'Payment Recon', endpoint: '/api/recon', extraQp: 'format=json',
    // B1 is the PARENT folder: it holds one folder per month ("2026-11"), each with that month's four
    // gateway exports. Run by runRecon_, not generate_.
    filters: [
      { label: 'Drive folder ID', param: 'folderId' },
      { label: 'Test customers to ignore (comma separated)', param: 'ignore' },
      { label: 'Last run', param: 'status' },
    ],
  },
  ledger: {
    tab: 'Credit Ledger', endpoint: '/api/recon-ledger',
    filters: [
      { label: 'View (detail|summary|outstanding|tieout)', param: 'view' },
      { label: 'Type (opt)', param: 'type' },
      { label: 'From (opt)', param: 'from' },
      { label: 'To (opt)',   param: 'to' },
    ],
  },
  serial: {
    tab: 'Serial', endpoint: '/api/serial-report',
    filters: [
      { label: 'Doc Type (opt)', param: 'docType' },
      { label: 'State (opt)',    param: 'state' },
      { label: 'Status (opt)',   param: 'status' },
      { label: 'From (opt)',     param: 'from' },
      { label: 'To (opt)',       param: 'to' },
    ],
    cols: ['resource','name','created_at','customer','total','document_type','state_code',
           'serial_no','serial_code','serial_display','status','cancelled_at',
           'taxable_value','gst_amount','from_code','to_code','party','item_count','items'],
  },
  counters: {
    tab: 'Counters', endpoint: '/api/serial-counters',
    filters: [
      { label: 'State (opt)',    param: 'state' },
      { label: 'Doc Type (opt)', param: 'docType' },
    ],
    cols: ['use_case','doc_type','store_code','fy','code_prefix','current_value','next_value',
           'minted_count','cancelled_count','last_minted_at'],
  },
};

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('📊 Reports')
    .addItem('Sales', 'reportSales')
    .addItem('Adjustments', 'reportAdjustments')
    .addItem('Payment Recon', 'reportRecon')
    .addItem('Credit Ledger', 'reportLedger')
    .addItem('Serial', 'reportSerial')
    .addItem('Counters', 'reportCounters')
    .addSeparator()
    .addItem('Recon: set the API secret', 'setReconSecret')
    .addItem('Recon: run every morning', 'installReconDaily')
    .addToUi();
}

function reportSales()       { generate_('sales'); }
function reportAdjustments() { generate_('adjustments'); }
function reportRecon()       { runRecon_(true); }
function reconDaily()        { runRecon_(false); }   // the time trigger
function reportLedger()      { generate_('ledger'); }
function reportSerial()      { generate_('serial'); }
function reportCounters()    { generate_('counters'); }

function fmtDate_(v) {
  if (!v) return '';
  if (Object.prototype.toString.call(v) === '[object Date]') {
    return Utilities.formatDate(v, Session.getScriptTimeZone() || 'Asia/Kolkata', 'yyyy-MM-dd');
  }
  return String(v).trim();
}

// ── Payment recon ────────────────────────────────────────────────────────────
// Reads the folder, sends the files, writes six tabs. A bank statement is any file with "bank" in its name. The accountant corrects a link by typing in the
// OrderRef column: "#1078", "#1067 + #1070", UNLINKED, or AUTO to hand it back. Typing OK in Review
// confirms a link. Both are picked up on the next run and kept from then on.

var RECON_FILE = /(all transactions|mpr|transaction-report|settlement_v2|bank|statement).*\.(csv|xlsx?)$/i;

// The parent folder's own files plus one level of month folders. Pine downloads as a .zip: opened here.
function readReconFiles_(folderId) {
  const out = [];
  const add = function (prefix, folder) {
    const it = folder.getFiles();
    while (it.hasNext()) {
      const f = it.next();
      const blobs = /\.zip$/i.test(f.getName()) ? Utilities.unzip(f.getBlob().setContentType('application/zip')) : [f.getBlob().setName(f.getName())];
      blobs.forEach(function (b) {
        const name = String(b.getName()).split('/').pop();
        if (RECON_FILE.test(name)) out.push({ name: prefix + name, contentBase64: Utilities.base64Encode(b.getBytes()) });
      });
    }
  };
  const root = DriveApp.getFolderById(folderId);
  add('', root);
  const subs = root.getFolders();
  while (subs.hasNext()) { const s = subs.next(); add(s.getName() + '/', s); }
  return out;
}

// What the accountant changed since the last run. Rows already set by hand are sent again, so a
// correction survives even if the server could not save it.
function readCorrections_(sh, headRow) {
  const out = {};
  if (sh.getLastRow() <= headRow) return out;
  const v = sh.getRange(headRow, 1, sh.getLastRow() - headRow + 1, sh.getLastColumn()).getDisplayValues();
  const at = function (name) { return v[0].indexOf(name); };
  const id = at('TxnID'), ref = at('OrderRef'), sys = at('SystemRef'), rev = at('Review'), sysRev = at('SystemReview'), how = at('MatchMethod');
  if (id < 0 || ref < 0 || sys < 0) return out;   // a tab from before this version: nothing to compare with
  for (let i = 1; i < v.length; i++) {
    const r = v[i], now = r[ref].trim();
    if (!r[id]) continue;
    const confirmed = rev >= 0 && /^ok$/i.test(r[rev].trim()) && r[sysRev] !== 'OK';
    if (now !== r[sys]) out[r[id]] = now || 'AUTO';
    else if (confirmed || (how >= 0 && r[how] === 'MANUAL')) out[r[id]] = now;
  }
  return out;
}

function writeTable_(sh, startRow, rows) {
  const width = Math.max(sh.getLastColumn(), 1);
  if (sh.getLastRow() >= startRow) sh.getRange(startRow, 1, sh.getLastRow() - startRow + 1, width).clearContent();
  if (!rows.length) { sh.getRange(startRow, 1).setValue('Nothing to show.'); return; }
  const cols = Object.keys(rows[0]);
  const text = /ID$|UTR$|^Ref$|OrderRef|SystemRef|Date|CardLast4|RecordedOn/;
  const numeric = /^(GrossAmount|Fee|NetPaid|OrderTotal|NetToCollect|TaxableValue|IGST|SGST|CGST|Amount|OriginalAmount|Gross|Fees|Refunds|OtherDeductions|ExpectedPayout|PaidToBank|Difference|Credit|Charged|Agreed|Overcharged)$/;
  // IDs as text: Sheets would turn a long payment number into 7.38967E+09.
  cols.forEach(function (c, i) { if (text.test(c)) sh.getRange(startRow + 1, i + 1, rows.length, 1).setNumberFormat('@'); });
  const body = rows.map(function (r) { return cols.map(function (c) {
    const x = r[c]; return x == null || x === '' ? '' : numeric.test(c) ? Number(x) : x; }); });
  sh.getRange(startRow, 1, 1, cols.length).setValues([cols]).setFontWeight('bold');
  sh.getRange(startRow + 1, 1, body.length, cols.length).setValues(body);
}

function runRecon_(interactive) {
  const cfg = REPORTS.recon, ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheetByName(cfg.tab) || ss.insertSheet(cfg.tab);
  const layOut = function () {
    cfg.filters.forEach(function (f, i) { sh.getRange(i + 1, 1).setValue(f.label).setFontWeight('bold'); });
    ready = true;
  };
  // Until the new layout is in place, row 3 still belongs to the old table: write nothing there.
  let ready = false;
  const say = function (msg) {
    if (ready) sh.getRange(3, 2).setValue(Utilities.formatDate(new Date(), 'Asia/Kolkata', 'd MMM yyyy, HH:mm') + ': ' + msg);
    if (interactive) SpreadsheetApp.getUi().alert(msg);
  };
  const lock = LockService.getDocumentLock();
  if (!lock.tryLock(1000)) { if (interactive) SpreadsheetApp.getUi().alert('A recon run is already going. Try again in a minute.'); return; }
  try {
    // Find the table before touching the filter rows: the older layout had it two rows higher.
    const firstCol = sh.getRange(1, 1, 8, 1).getDisplayValues().map(function (r) { return r[0]; });
    const old = firstCol.indexOf('Source') + 1;
    const corrections = old ? readCorrections_(sh, old) : {};
    const oldLayout = old > 0 && old < 5;
    if (!oldLayout) layOut();

    const folderId = String(sh.getRange(1, 2).getDisplayValue()).trim();
    if (!folderId) { say('Put the Drive folder ID in B1 first.'); return; }
    const ignore = oldLayout ? [] : String(sh.getRange(2, 2).getDisplayValue()).split(',').map(function (s) { return s.trim(); }).filter(String);
    const files = readReconFiles_(folderId);
    if (!files.length) { say('No Pine or GoKwik files found in that folder.'); return; }

    const secret = PropertiesService.getScriptProperties().getProperty('SHEET_API_SECRET');
    const res = UrlFetchApp.fetch(MIDDLEWARE_URL + cfg.endpoint, {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true, headers: secret ? { 'x-sheet-secret': secret } : {},
      payload: JSON.stringify({ files: files, overrides: corrections, ignore: ignore, format: 'json' }),
    });
    if (res.getResponseCode() !== 200) { say('Recon failed (' + res.getResponseCode() + '): ' + res.getContentText().slice(0, 300)); return; }
    const body = JSON.parse(res.getContentText());
    if (!body.checks) { say('The server is still on the old version. Deploy it, then run this again.'); return; }

    // Only now, with an answer in hand, is anything already on the tab replaced.
    if (oldLayout) {
      sh.getRange(2, 1, Math.max(sh.getLastRow() - 1, 1), Math.max(sh.getLastColumn(), 1)).clearContent();
      layOut();
    }
    writeTable_(sh, cfg.filters.length + 2, body.rows);
    [['Recon Checks', body.checks], ['Refunds', body.refunds], ['Payouts', body.payouts], ['Bank', body.bank], ['Fees', body.fees]].forEach(function (t) {
      if (!t[1]) return;
      writeTable_(ss.getSheetByName(t[0]) || ss.insertSheet(t[0]), 1, t[1]);
    });
    const todo = body.rows.filter(function (r) { return r.Review === 'TO DO'; }).length;
    const check = body.rows.filter(function (r) { return r.Review === 'CHECK'; }).length;
    say(body.rows.length + ' lines from ' + files.length + ' files. ' + todo + ' to link, ' + check + ' to confirm, ' + body.checks.length + ' checks.'
      + (body.saved ? '' : ' NOT SAVED: ' + (body.saveError || 'unknown reason')));
  } catch (e) { say('Recon failed: ' + e.message); }
  finally { lock.releaseLock(); }
}

// Kept in Script Properties, never in a cell.
function setReconSecret() {
  const ui = SpreadsheetApp.getUi();
  const r = ui.prompt('Recon secret', 'Paste the SHEET_API_SECRET value (the same one the Serial sheet uses).', ui.ButtonSet.OK_CANCEL);
  if (r.getSelectedButton() !== ui.Button.OK || !r.getResponseText().trim()) return;
  PropertiesService.getScriptProperties().setProperty('SHEET_API_SECRET', r.getResponseText().trim());
  ui.alert('Saved.');
}

function installReconDaily() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'reconDaily') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('reconDaily').timeBased().everyDays(1).atHour(8).inTimezone('Asia/Kolkata').create();
  SpreadsheetApp.getUi().alert('Payment Recon will run every morning between 8 and 9.');
}

// The generic runner: ensure the tab, lay out filter labels, read filter values, fetch, write.
function generate_(key) {
  const cfg = REPORTS[key];
  const ui  = SpreadsheetApp.getUi();
  const ss  = SpreadsheetApp.getActiveSpreadsheet();
  const sh  = ss.getSheetByName(cfg.tab) || ss.insertSheet(cfg.tab);

  // TWO PASSES, deliberately. Pass 1 lays out EVERY filter label; pass 2 reads and validates.
  // Doing both in one loop meant that on a fresh tab the first required filter was empty, so it
  // alerted and returned before the remaining labels were ever written — you had to re-run the
  // report once per filter just to see what to fill in.
  for (let i = 0; i < cfg.filters.length; i++) {
    sh.getRange(i + 1, 1).setValue(cfg.filters[i].label).setFontWeight('bold');
  }

  const params = {};
  for (let i = 0; i < cfg.filters.length; i++) {
    const f = cfg.filters[i];
    const raw = sh.getRange(i + 1, 2).getValue();
    const val = /date|from|to/i.test(f.param) ? fmtDate_(raw) : String(raw || '').trim();
    if (f.required && !val) { ui.alert('Fill "' + f.label + '" (cell B' + (i + 1) + ') first.'); return; }
    if (val) params[f.param] = val;
  }

  const parts = Object.keys(params).map(function (k) { return k + '=' + encodeURIComponent(params[k]); });
  if (cfg.extraQp) parts.push(cfg.extraQp);
  const url = MIDDLEWARE_URL + cfg.endpoint + (parts.length ? '?' + parts.join('&') : '');

  let body;
  try {
    const res = UrlFetchApp.fetch(url, { method: 'get', muteHttpExceptions: true });
    if (res.getResponseCode() !== 200) { ui.alert('Report failed: ' + res.getResponseCode() + '\n' + res.getContentText()); return; }
    body = JSON.parse(res.getContentText());
  } catch (e) { ui.alert('Report failed: ' + e.message); return; }

  let rows = (body && body.rows) || [];
  if (cfg.totals && body && body.totals) rows = rows.concat([body.totals]);

  // Columns: explicit order when configured, else the keys of the first row.
  const cols = cfg.cols || (rows.length ? Object.keys(rows[0]) : []);
  const startRow = cfg.filters.length + 2; // one blank line between filters and the table

  const lastRow = sh.getLastRow();
  // Clear the width the tab ACTUALLY has, not the width we are about to write.
  //
  // This used to clear max(cols.length, 30). That is fine while a report only ever grows, but the
  // moment a schema SHRINKS the old columns past the new width are never cleared — so the stale tail
  // of the previous header sits there looking like duplicate columns, with stale data under it. The
  // sales report going 52 → 46 → 42 columns left ten dead columns doing exactly that
  // (…installments, amount_pending, net_to_collect, payment_mode, installments…).
  //
  // getLastColumn() is the real extent of the tab, so this clears whatever the last run left behind
  // however wide it was.
  const clearWidth = Math.max(cols.length, sh.getLastColumn(), 30);
  if (lastRow >= startRow) sh.getRange(startRow, 1, lastRow - startRow + 1, clearWidth).clearContent();

  if (!cols.length || !rows.length) {
    sh.getRange(startRow, 1).setValue('No records.');
    ui.alert('Report complete — 0 records.');
    return;
  }

  sh.getRange(startRow, 1, 1, cols.length).setValues([cols]).setFontWeight('bold');
  const matrix = rows.map(function (r) { return cols.map(function (c) { return r[c] != null ? r[c] : ''; }); });
  sh.getRange(startRow + 1, 1, matrix.length, cols.length).setValues(matrix);
  if (cfg.totals && body && body.totals) {
    sh.getRange(startRow + matrix.length, 1, 1, cols.length).setFontWeight('bold'); // TOTAL row
  }
  ui.alert('"' + cfg.tab + '" complete — ' + (body && body.count != null ? body.count : rows.length) + ' record(s).');
}
