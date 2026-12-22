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
 *   Payment Recon  GET /api/recon             — bank↔order payment reconciliation (Pine/GoKwik)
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
           // Totals, to the right of the legs they are computed from. amount_paid is GROSS collected
           // and amount_refunded what went back; net_collected is the figure to sum for a collections
           // total. All three ride along so a refund can be reconciled against the legs.
           'amount_paid','amount_refunded','net_collected','amount_pending','net_to_collect',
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
           'refund_value','document_state','instruments_issued','instruments_redeemed'],
  },
  recon: {
    tab: 'Payment Recon', endpoint: '/api/recon', extraQp: 'format=json',
    // Put the gateway/Shopify exports in a Drive folder and paste its ID in B1. The script
    // uploads whatever is in that folder and the server reconciles those files directly, so
    // refreshing the month is a file drop — no commit, no deploy. Leave B1 blank to fall
    // back to the CSVs baked into the server image (which only change on a deploy).
    driveUpload: true,
    filters: [
      { label: 'Drive folder ID (blank = server copy)', param: 'folderId' },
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
    .addToUi();
}

function reportSales()       { generate_('sales'); }
function reportAdjustments() { generate_('adjustments'); }
function reportRecon()       { generate_('recon'); }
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

// Read every .csv/.xlsx in a Drive folder as base64, for POST /api/recon. Uses your own
// Drive access — no service account or extra credentials to configure.
function readDriveFiles_(folderId) {
  const out = [];
  const folder = DriveApp.getFolderById(String(folderId).trim());
  const it = folder.getFiles();
  while (it.hasNext()) {
    const f = it.next();
    const name = f.getName();
    if (!/\.(csv|xlsx)$/i.test(name)) continue;
    out.push({ name: name, contentBase64: Utilities.base64Encode(f.getBlob().getBytes()) });
  }
  return out;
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

  // Recon can POST the month's exports straight from a Drive folder — see driveUpload above.
  let request = { method: 'get', muteHttpExceptions: true };
  let fetchUrl = url;
  if (cfg.driveUpload && params.folderId) {
    const files = readDriveFiles_(params.folderId);
    if (!files.length) { ui.alert('No .csv/.xlsx files found in that Drive folder.'); return; }
    fetchUrl = MIDDLEWARE_URL + cfg.endpoint;
    request = {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      payload: JSON.stringify({ files: files, format: 'json' }),
    };
  }

  let body;
  try {
    const res = UrlFetchApp.fetch(fetchUrl, request);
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
