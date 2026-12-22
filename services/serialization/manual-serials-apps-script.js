/**
 * Manual document numbering — Google Apps Script
 * ──────────────────────────────────────────────
 * Puts the next delivery-challan (DC-…) or interstore-sale (AURA-…) number into a hand-filled form
 * in Google Sheets, drawn from the SAME counter the middleware uses.
 *
 * ONE SPREADSHEET = ONE ORIGINATING STORE
 *   The series belongs to the store the document leaves FROM, so the store code is hard-coded once
 *   at the top of this file and every tab in the spreadsheet inherits it. The KA→MH book and the
 *   MH→KA book are separate spreadsheets with separate copies of this script; the only difference
 *   between the two copies is the two lines under CONFIGURATION.
 *
 *   Each tab within the spreadsheet says which SERIES it raises — delivery challan or interstore
 *   sale — because those are two different books out of the same store.
 *
 *     Spreadsheet "KA → MH"            STORE_CODE = 'KA-HSR'
 *       tab "Delivery Challan"   →   delivery_challan   →   DC-KAHSR-0007
 *       tab "Interstore Sale"    →   b2b                →   AURA-KAHSR-0003
 *
 *     Spreadsheet "MH → KA"            STORE_CODE = 'MH-HQ'
 *       tab "Delivery Challan"   →   delivery_challan   →   DC-MHHQ-0004
 *       tab "Interstore Sale"    →   b2b                →   AURA-MHHQ-0002
 *
 *   Any other KA-origin spreadsheet would draw from the same KA-HSR counters, which is correct —
 *   one store, one challan book, however many forms feed it.
 *
 * WHY IT ASKS THE SERVER AT ALL
 *   A challan written at the counter and a challan raised in Shopify are the same series. When a
 *   sheet keeps its own count, the two drift the moment anyone is busy, and the duplicate only
 *   surfaces when someone reads two printed documents side by side. So the sheet never computes a
 *   number: it asks the middleware, and that counter is the only thing that counts.
 *
 * THE TWO STEPS, AND WHY THEY ARE SEPARATE
 *   Refresh  → GET /api/serial/peek         shows what the next number WOULD be. Consumes nothing.
 *   Mint     → POST /api/serial/manual-mint draws it for real: the counter moves and a ledger row
 *                                           is written, so no other document can take it.
 *
 *   A preview is advisory. Two staff can be looking at the same "next" number at once; whoever
 *   mints first gets it, and the other is shown the number they actually got. The cell always ends
 *   up holding what the server returned, never what the preview promised — the only arrangement
 *   that cannot produce a duplicate.
 *
 * SETUP (once per spreadsheet)
 *   1. Set STORE_CODE, DEST_CODE and TABS below for this book.
 *   2. Extensions → Apps Script → paste this file → Save. Reload the sheet.
 *   3. "🔢 Serial → Set the API secret" — paste SHEET_API_SECRET (the value set as a Fly secret on
 *      the middleware). Stored in Script Properties, never in a cell: a cell travels with every
 *      copy, export and screenshot of the sheet.
 *   4. "🔢 Serial → Refresh on every open" once. Optional — refreshNextNumber can also be run from
 *      the menu or wired to an in-sheet button (Insert → Drawing → right-click → Assign script →
 *      refreshNextNumber). It only ever previews; it can never mint.
 *   5. "🔢 Serial → Diagnose" and check the store code and series it reports for each tab.
 */

// ═════════════════════════════════════════════════════════════════════════════
// CONFIGURATION — the only part that differs between the two directions
// ═════════════════════════════════════════════════════════════════════════════

/**
 * The ORIGINATING store: the one whose book these numbers come out of, and the one whose code is
 * printed in the serial (KA-HSR → DC-KAHSR-0007). Hard-coded per spreadsheet on purpose — it is a
 * property of the book, not of a tab, and not something a staff member should be able to retype.
 *
 * KA-HSR (Bengaluru HSR) or MH-HQ (Mumbai HQ).
 */
var STORE_CODE = 'KA-HSR';

/**
 * The destination store for this book. Recorded on the ledger row so the row reads as a movement;
 * it is NOT printed in the number, because the challan series belongs to the origin alone.
 */
var DEST_CODE = 'MH-HQ';

/**
 * Which series each tab raises, and where the number prints.
 *
 *   docType     'delivery_challan' (DC-…) or 'b2b' (AURA-…)
 *   label       the printed caption next to the number field, e.g. "Delivery Challan no."
 *   labelDir    'right' or 'below' — where the number sits relative to that caption
 *   numberCell  fallback cell, used only when the caption cannot be found on the tab
 *   partyCell   optional; a cell whose text is recorded against the number on the ledger
 *
 * The number field is located by its CAPTION rather than by a fixed cell reference, because
 * inserting one row at the top of a form silently moves every cell below it. That is exactly what
 * went wrong on the challan tab: the number was written to B3, which had become part of a merged
 * banner, and a merged block only ever displays its top-left cell — so the value was stored, the
 * refresh reported success, and the form stayed blank. Anchoring on the caption also means the same
 * TABS block serves both spreadsheets even when their rows do not line up.
 *
 * Tab names are matched ignoring case, spaces and any trailing "(…)" — so "Delivery Challan (KA-MH)"
 * and "Delivery Challan (MH-KA)" both match the key 'Delivery Challan', and the SAME TABS block
 * works in both spreadsheets. "Copy of Delivery Challan (KA-MH)" does NOT match, which is what keeps
 * a backup tab out of the numbering.
 *
 * Only tabs listed here are refreshed automatically. A tab that is not listed still works from the
 * menu via keyword matching on its name, and the confirmation dialog always names the series before
 * anything is drawn — so a wrong guess is visible before it costs a number.
 */
var TABS = {
  'Delivery Challan': {
    docType: 'delivery_challan',
    label: 'Delivery Challan no.', labelDir: 'right',   // the number prints to the RIGHT of this caption
    numberCell: 'B4', partyCell: ''                     // used only if the caption is not found
  },
  'Inter Store Sales': {
    docType: 'b2b',
    label: 'Invoice Number', labelDir: 'below',         // the number prints BELOW this caption
    numberCell: 'F3', partyCell: ''
  }
};

/**
 * Captions that mark the document's total, best first. The figure on that row is only SUGGESTED when a
 * number is minted: staff confirm it or type the right one, so a wrong guess here cannot be recorded
 * unseen. Add a caption if a form words its total differently.
 */
var AMOUNT_LABELS = ['Total Invoice Price', 'Total Invoice Value', 'Grand Total', 'Total Amount', 'Total Value', 'Total'];

/**
 * PACKING SLIPS — a packing slip has NO series of its own. It travels with a delivery challan or an
 * interstore sale invoice and prints THAT document's number, so the slip and its document can never
 * disagree. The "Ships with" dropdown says which one; the number is copied from that tab once it has
 * been minted, and cleared again when that tab starts a new document or voids its number.
 *
 *   label / labelDir / numberCell     where the copied number prints (caption first, cell fallback)
 *   toggleLabel / toggleDir / toggleCell   where the "Ships with" dropdown sits
 *
 * "🔢 Serial → Create the Packing Slip tab" builds a printable tab with both captions in place. A
 * hand-made layout works too, as long as it carries the two captions.
 */
var PACKING_SLIPS = {
  'Packing Slip': {
    label: 'Packing Slip no.', labelDir: 'right', numberCell: '',   // no caption: right of the dropdown
    toggleLabel: 'Ships with',  toggleDir: 'right', toggleCell: 'B3'
  }
};

/** Dropdown text → the series whose number the packing slip copies. */
var SHIPS_WITH = {
  'Delivery Challan': 'delivery_challan',
  'Interstore Sale':  'b2b'
};

/**
 * Addresses printed on the generated Packing Slip tab, by store code. From = STORE_CODE and
 * To = DEST_CODE: the same book codes the challan and the invoice carry.
 */
var STORE_ADDRESSES = {
  'KA-HSR': ['Auracarat Private Limited (Karnataka) — TIMANTI',
             'No.2634, Opp. Gnan Srishti School, 17th Main HSR Layout 2nd Sector, Bengaluru 560102',
             '29 Karnataka · GSTIN 29ABBCA3309B1Z7'],
  'MH-HQ':  ['Auracarat Pvt Ltd',
             '408, 1 Aerocity, Safed Pul, Saki Naka, Mumbai 400072',
             '27 Maharashtra · GSTIN 27ABBCA3309B1ZB']
};

/** Where the middleware lives. No trailing slash. */
var MIDDLEWARE_URL = 'https://timanti-middleware.fly.dev';

/** Fallback when a tab is not listed in TABS. First keyword found in the tab name wins. */
var TAB_KEYWORDS = [
  { match: 'challan',  docType: 'delivery_challan' },
  { match: 'dc',       docType: 'delivery_challan' },
  { match: 'sale',     docType: 'b2b' },
  { match: 'invoice',  docType: 'b2b' },
  { match: 'transfer', docType: 'b2b' },
  { match: 'aura',     docType: 'b2b' }
];

/**
 * Tab names carry a direction suffix — "Delivery Challan (KA-MH)" — so an exact match would force a
 * different TABS block per spreadsheet. Stripping "(…)" lets one block serve both directions.
 * "Copy of Delivery Challan (KA-MH)" survives as "copy of delivery challan" and so stays unmatched.
 */
function normalizeTabName_(name) {
  return String(name || '').replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
}

// ═════════════════════════════════════════════════════════════════════════════
// Everything below is the same in both copies
// ═════════════════════════════════════════════════════════════════════════════

/**
 * Bumped on every change to this file, and printed by Diagnose.
 *
 * Exists because a paste that did not save — or an old Code.gs left sitting beside a new file, whose
 * duplicate declarations quietly win — is indistinguishable from a bug in the script. If Diagnose
 * does not show the version you pasted, the code you are reading is not the code that is running.
 */
var SCRIPT_VERSION = '2026-12-22.1';

/** Script Property holding the middleware secret. Never put this in a cell. */
var SECRET_PROP = 'SHEET_API_SECRET';

/** The series this script is allowed to number. The server enforces the same list. */
var DOC_TYPES = {
  delivery_challan: { label: 'Delivery Challan',  example: 'DC-KAHSR-0001' },
  b2b:              { label: 'Interstore Sale',   example: 'AURA-KAHSR-0001' }
};

var TZ = 'Asia/Kolkata';

// ─────────────────────────────────────────────────────────────────────────────
// Menu and triggers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Simple onOpen. This one CANNOT call the middleware — Google runs simple triggers without
 * authorization, so UrlFetchApp is unavailable here. All it can do is build the menu and mark an
 * unrefreshed preview as stale. The on-open refresh is the installable trigger below, and
 * refreshNextNumber is always available from the menu or a button regardless.
 */
function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('🔢 Serial')
    .addItem('Refresh next number', 'refreshNextNumber')
    .addItem('Mint this number (lock it in)', 'mintThisNumber')
    .addSeparator()
    .addItem('Start a new document', 'startNewDocument')
    .addItem('Void this number', 'voidThisNumber')
    .addSeparator()
    .addItem('Packing slip: copy from the document', 'copyPackingSlipNumber')
    .addItem('Create the Packing Slip tab', 'createPackingSlipTab')
    .addSeparator()
    .addItem('Set the API secret', 'setApiSecret')
    .addItem('Refresh on every open', 'installOpenRefresh')
    .addItem('Stop refreshing on open', 'removeOpenRefresh')
    .addItem('Diagnose', 'diagnose')
    .addToUi();

  try { markStaleIfPreview_(); } catch (e) { /* not set up yet — nothing to mark */ }
}

/**
 * Installable open trigger: this one IS authorized, so it can reach the middleware. Installed once
 * by any editor; it then runs for everyone who opens the file, as the person who installed it.
 */
function installOpenRefresh() {
  var ss = SpreadsheetApp.getActive();
  removeOpenRefresh();
  ScriptApp.newTrigger('refreshOnOpen').forSpreadsheet(ss).onOpen().create();
  SpreadsheetApp.getUi().alert(
    'Done. The next number will refresh whenever anyone opens this sheet.\n\n' +
    'A document that has already been minted is never overwritten by a refresh.');
}

function removeOpenRefresh() {
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === 'refreshOnOpen') ScriptApp.deleteTrigger(triggers[i]);
  }
}

/** Trigger handler. Silent: nobody wants a dialog every time they open the file. */
function refreshOnOpen() {
  try {
    refreshAllTabs_();   // each tab flags its own cell on failure
  } catch (err) {
    try { flagCell_(null, 'Could not reach the server — ' + err.message); } catch (e) {}
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// The four things staff actually do
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Menu / button: pull the current next-number from the counter and show it, greyed out.
 *
 * Previews only. There is no path from this function to a mint, which is why it is safe to wire to
 * a button anyone can press.
 */
function refreshNextNumber() {
  var ui = SpreadsheetApp.getUi();
  try {
    var r = refreshAllTabs_();
    var lines = [];
    if (r.done.length)    lines.push('Updated:\n  ' + r.done.join('\n  '));
    if (r.skipped.length) lines.push('Left alone (already minted — run "Start a new document" first):\n  ' + r.skipped.join('\n  '));
    if (r.failed.length)  lines.push('Failed:\n  ' + r.failed.join('\n  '));
    if (!lines.length) {
      lines.push('No numbering tabs found.\n\nTab names are matched against the TABS list at the top ' +
                 'of the script, ignoring anything in brackets.');
    }
    ui.alert('Next numbers', lines.join('\n\n'), ui.ButtonSet.OK);
  } catch (err) {
    ui.alert('Could not refresh: ' + err.message);
  }
}

/**
 * Menu: draw the number for real.
 *
 * The order of operations here is the safety property, not an implementation detail. The
 * idempotency reference is written to Document Properties BEFORE the request goes out, so if the
 * request times out — the number possibly drawn, the answer possibly lost — pressing Mint again
 * sends the SAME reference and the server hands back the SAME number instead of drawing a second.
 */
function mintThisNumber() {
  var ui = SpreadsheetApp.getUi();
  var cfg, sheet, state;
  try {
    cfg = config_();
    sheet = SpreadsheetApp.getActiveSheet();
    state = readState_(sheet);
  } catch (err) {
    ui.alert('Setup incomplete: ' + err.message);
    return;
  }

  if (state.phase === 'minted') {
    ui.alert('This document already holds ' + state.serial_code + '.\n\n' +
             'Run "Start a new document" first, or "Void this number" if the form was spoiled.');
    return;
  }

  var series = DOC_TYPES[cfg.docType].label;

  // The amount goes on the ledger with the number. Without it the record says only where a document
  // went, and nobody can tell later what it was for. A retry keeps the amount already confirmed.
  var amount = (state.phase === 'minting' && state.amount) ? state.amount : askAmount_(ui, sheet, series);
  if (!amount) return;

  var answer = ui.alert(
    'Mint a ' + series + ' number?',
    'Series:  ' + series + '  (' + cfg.docType + ')\n' +
    'Book:    ' + cfg.storeCode + ' → ' + cfg.destCode + '\n' +
    'Tab:     ' + sheet.getName() + '\n' +
    'Amount:  ' + formatRs_(amount) + '\n\n' +
    'This takes the next number out of the ' + cfg.storeCode + ' ' + series + ' book and records it ' +
    'as used. It will no longer be available to any other document. Only do this once the form is ' +
    'being filled in for real.',
    ui.ButtonSet.YES_NO);
  if (answer !== ui.Button.YES) return;

  // One mint at a time per spreadsheet. Two staff on the same file pressing Mint together would
  // otherwise both pass the "already minted?" check above and draw two numbers for one form.
  var lock = LockService.getDocumentLock();
  try {
    lock.waitLock(20000);
  } catch (e) {
    ui.alert('Someone else is minting a number in this sheet right now. Try again in a moment.');
    return;
  }

  try {
    state = readState_(sheet); // re-read under the lock

    // Reuse a reference left behind by an attempt that never came back; only make a new one for a
    // genuinely new document.
    var reference = state.reference || Utilities.getUuid();
    writeState_(sheet, { phase: 'minting', reference: reference, amount: amount });

    var body = {
      docType:      cfg.docType,
      storeCode:    cfg.storeCode,
      deliveryCode: cfg.destCode,
      reference:    reference,
      label:        buildLabel_(sheet, cfg, amount),
      // The figures as real ledger fields (server migration 004), not only inside the label.
      amount:       amount,
      party:        partyOf_(sheet, cfg),
      items:        itemsForLedger_(sheet)
    };

    var res = api_(cfg, 'POST', '/api/serial/manual-mint', body);

    writeState_(sheet, {
      phase:       'minted',
      reference:   reference,
      serial_code: res.serial_code,
      serial_no:   res.serial_no,
      amount:      amount,
      minted_at:   new Date().toISOString()
    });

    // Print what the SERVER returned. If someone else took the previewed number in the meantime,
    // this is where the sheet finds out, and it prints the real one.
    var cell = numberCell_(sheet, cfg);
    cell.setValue(res.serial_code);
    cell.setFontColor('#000000').setFontStyle('normal').setFontWeight('bold');
    cell.setNote('Minted ' + stamp_() + '\n' + series + ' · ' + cfg.storeCode + ' → ' + cfg.destCode +
                 '\nAmount ' + formatRs_(amount) +
                 '\nRecorded on the middleware ledger. Reference ' + reference);
    syncPackingSlipsQuietly_();

    ui.alert(res.already_held
      ? 'This document already held ' + res.serial_code + ' — returned unchanged, no second number drawn.'
      : series + ' number ' + res.serial_code + ' is yours.\n\nIt is recorded, and no other document can take it.');
  } catch (err) {
    // The reference stays in Document Properties with phase 'minting' — pressing Mint again is safe
    // and will return the same number if one was in fact drawn.
    ui.alert('Mint failed: ' + err.message +
             '\n\nIf the network dropped, a number may already have been drawn for this form. ' +
             'Press "Mint this number" again — it will return the same number rather than a new one.');
  } finally {
    lock.releaseLock();
  }
}

/** Menu: clear the form's number so the tab can be used for the next document. */
function startNewDocument() {
  var ui = SpreadsheetApp.getUi();
  var cfg, sheet, state;
  try {
    cfg = config_();
    sheet = SpreadsheetApp.getActiveSheet();
    state = readState_(sheet);
  } catch (err) {
    ui.alert('Setup incomplete: ' + err.message);
    return;
  }

  if (state.phase === 'minting' && state.reference) {
    var go = ui.alert(
      'A number may already be drawn',
      'The last mint from this tab did not confirm. Starting a new document abandons that attempt, ' +
      'and if a number WAS drawn it will sit in the ledger with no form against it.\n\n' +
      'Press "Mint this number" first to find out which number you hold. Start a new document anyway?',
      ui.ButtonSet.YES_NO);
    if (go !== ui.Button.YES) return;
  }

  // The minted number is remembered so "Void this number" still works after the form is cleared.
  writeState_(sheet, state.serial_code ? { phase: 'new', last_serial_code: state.serial_code } : { phase: 'new' });

  var cell = numberCell_(sheet, cfg);
  cell.clearNote();
  cell.setFontWeight('normal');
  try { refresh_(); } catch (e) { cell.setValue(''); }
  syncPackingSlipsQuietly_();   // a packing slip still showing the old number must clear with it
}

/**
 * Menu: retire a number that was drawn but never used on a real document.
 *
 * The number is NOT returned to the counter. A cancelled serial stays cancelled: the drift check
 * counts it as accounted for, so the series shows a gap WITH a reason. Reissuing a printed number
 * to a different document is the thing that cannot be explained afterwards.
 */
function voidThisNumber() {
  var ui = SpreadsheetApp.getUi();
  var cfg, sheet, state;
  try {
    cfg = config_();
    sheet = SpreadsheetApp.getActiveSheet();
    state = readState_(sheet);
  } catch (err) {
    ui.alert('Setup incomplete: ' + err.message);
    return;
  }

  var body = { docType: cfg.docType };
  var what;

  if (state.phase === 'minted' && state.reference) {
    body.reference = state.reference;
    what = state.serial_code;
  } else {
    var prompt = ui.prompt('Void a number',
      'Type the number to void exactly as printed (e.g. ' + DOC_TYPES[cfg.docType].example + ').' +
      (state.last_serial_code ? '\n\nLast minted from this tab: ' + state.last_serial_code : ''),
      ui.ButtonSet.OK_CANCEL);
    if (prompt.getSelectedButton() !== ui.Button.OK) return;
    what = String(prompt.getResponseText() || '').trim().toUpperCase();
    if (!what) return;
    body.serialCode = what;
  }

  var confirm = ui.alert('Void ' + what + '?',
    'The number stays used and is marked cancelled. It will never be issued again, and the series ' +
    'will show it as a voided document.\n\nVoid it?', ui.ButtonSet.YES_NO);
  if (confirm !== ui.Button.YES) return;

  try {
    var res = api_(cfg, 'POST', '/api/serial/manual-void', body);
    if (state.phase === 'minted') {
      writeState_(sheet, { phase: 'new', last_serial_code: res.serial_code });
      var cell = numberCell_(sheet, cfg);
      cell.setValue('');
      cell.setNote('VOIDED ' + res.serial_code + ' on ' + stamp_());
      cell.setFontWeight('normal');
    }
    syncPackingSlipsQuietly_();
    ui.alert(res.already_cancelled
      ? res.serial_code + ' was already voided.'
      : res.serial_code + ' is voided. It will not be issued again.');
  } catch (err) {
    ui.alert('Void failed: ' + err.message);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Refresh
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Pull the counter and show the next number, unless this tab already holds a minted one.
 *
 * That exception is the important half. A refresh runs on every open, and a form that has been
 * minted but not yet printed must never have its number replaced by "the next one" — that would
 * silently hand the same number to two documents. Checked before the network call, not after.
 */
function refresh_(sheet) {
  sheet = sheet || SpreadsheetApp.getActiveSheet();
  var cfg = config_(sheet);
  var state = readState_(sheet);

  if (state.phase === 'minted') {
    return { skipped: true, serial_code: state.serial_code };
  }

  // The lookup is per store code AND per series — the two tabs in this spreadsheet read two
  // different counters out of the same store.
  var q = '?docType=' + encodeURIComponent(cfg.docType) + '&state=' + encodeURIComponent(cfg.storeCode);
  var res = api_(cfg, 'GET', '/api/serial/peek' + q, null);

  var cell = numberCell_(sheet, cfg);
  cell.setValue(res.next_code);
  cell.setFontColor('#999999').setFontStyle('italic').setFontWeight('normal');
  cell.setNote('PREVIEW — not yours yet.\n' +
               'Next in the ' + cfg.storeCode + ' ' + DOC_TYPES[cfg.docType].label + ' book as of ' + stamp_() + '.\n' +
               'Someone else can still take it. Run "Mint this number" to claim it.');

  if (state.phase === 'minting' && state.reference) {
    cell.setNote(cell.getNote() + '\n\n⚠ A previous mint from this tab never confirmed. ' +
                 'Press "Mint this number" to find out whether a number was already drawn.');
  }
  return { skipped: false, next_code: res.next_code, tab: sheet.getName() };
}

/**
 * Refresh EVERY tab listed in TABS, not just the one that happens to be in front.
 *
 * getActiveSheet() returns a single tab, so an open-trigger that used it left the other form stale —
 * which is exactly how the challan tab sat empty while the sales tab looked fine. A spreadsheet
 * holding two forms has to refresh both or neither.
 *
 * Only listed tabs are swept. A keyword-matched tab is still usable from the menu, but nothing
 * writes into a tab automatically unless it was named on purpose.
 */
function refreshAllTabs_() {
  var ss = SpreadsheetApp.getActive();
  var sheets = ss.getSheets();
  var done = [], skipped = [], failed = [];

  for (var i = 0; i < sheets.length; i++) {
    var sheet = sheets[i];
    var wanted = normalizeTabName_(sheet.getName());
    var listed = false;
    for (var key in TABS) {
      if (TABS.hasOwnProperty(key) && normalizeTabName_(key) === wanted) { listed = true; break; }
    }
    if (!listed) continue;

    try {
      var r = refresh_(sheet);
      if (r.skipped) skipped.push(sheet.getName() + ' holds ' + r.serial_code);
      else done.push(sheet.getName() + ' → ' + r.next_code);
    } catch (err) {
      // Mark THIS tab, not whichever one happens to be in front, so a stale number never survives
      // a failed refresh by looking current.
      try { flagCell_(sheet, err.message); } catch (e) {}
      failed.push(sheet.getName() + ': ' + err.message);
    }
  }

  // Packing slips copy, they never preview: bring each one in line with its document.
  try {
    var slips = syncPackingSlips_();
    for (var j = 0; j < slips.length; j++) done.push(slips[j]);
  } catch (err) {
    failed.push('Packing slip: ' + err.message);
  }
  return { done: done, skipped: skipped, failed: failed };
}

/** Simple-trigger fallback: say the preview is unrefreshed, so nobody trusts a number from last week. */
function markStaleIfPreview_() {
  var cfg = config_();
  var sheet = SpreadsheetApp.getActiveSheet();
  if (readState_(sheet).phase === 'minted') return;
  var cell = numberCell_(sheet, cfg);
  if (!String(cell.getValue() || '').trim()) return;
  cell.setNote('PREVIEW, not refreshed yet. Run "🔢 Serial → Refresh next number" ' +
               '(or install "Refresh on every open") before trusting this.');
}

function flagCell_(sheet, message) {
  sheet = sheet || SpreadsheetApp.getActiveSheet();
  var cfg = config_(sheet);
  if (readState_(sheet).phase === 'minted') return;
  var cell = numberCell_(sheet, cfg);
  cell.setValue('');
  cell.setNote(message + '\n\nRun "🔢 Serial → Refresh next number" once the connection is back.');
}

// ─────────────────────────────────────────────────────────────────────────────
// Packing slips — copy the number of the document they ship with, never draw one
// ─────────────────────────────────────────────────────────────────────────────

/** The PACKING_SLIPS entry for this tab name, or null. Same name matching as TABS. */
function resolvePackingSlip_(name) {
  var wanted = normalizeTabName_(name);
  for (var key in PACKING_SLIPS) {
    if (PACKING_SLIPS.hasOwnProperty(key) && normalizeTabName_(key) === wanted) return PACKING_SLIPS[key];
  }
  return null;
}

/**
 * The dropdown text → series. Exact SHIPS_WITH key first, then by word, so "Inter Store Sale",
 * "Interstore Sales", "AURA" or "DC" all land on the right document instead of on nothing.
 */
function shipsWithDocType_(choice) {
  var c = String(choice || '').trim();
  if (!c) return null;
  if (SHIPS_WITH[c]) return SHIPS_WITH[c];
  var t = c.toLowerCase().replace(/[^a-z]/g, '');
  for (var key in SHIPS_WITH) {
    if (SHIPS_WITH.hasOwnProperty(key) && key.toLowerCase().replace(/[^a-z]/g, '') === t) return SHIPS_WITH[key];
  }
  if (/challan|^dc/.test(t)) return 'delivery_challan';
  if (/sale|invoice|aura|b2b/.test(t)) return 'b2b';
  return null;
}

/** The cell just right of a (possibly merged) cell. */
function cellRightOf_(sheet, a1) {
  var r = sheet.getRange(a1);
  if (r.isPartOfMerge()) {
    var m = r.getMergedRanges();
    if (m.length) r = m[0];
  }
  return sheet.getRange(r.getRow(), r.getLastColumn() + 1).getA1Notation();
}

/**
 * Where this slip's number and "Ships with" dropdown are. The number goes beside its caption; a slip
 * without that caption shows it right of the dropdown (the layout the KA-MH book uses).
 */
function packingSlipCells_(sheet, p) {
  var toggleRef = findByLabel_(sheet, p.toggleLabel, p.toggleDir) || p.toggleCell;
  if (!toggleRef) {
    throw new Error('tab "' + sheet.getName() + '" needs the caption "' + p.toggleLabel + '", or toggleCell in PACKING_SLIPS');
  }
  var numberRef = findByLabel_(sheet, p.label, p.labelDir) || p.numberCell || cellRightOf_(sheet, toggleRef);
  var dateRef = findByLabel_(sheet, p.dateLabel || 'Date', 'right');
  return { numberRef: String(numberRef).toUpperCase(), toggleRef: String(toggleRef).toUpperCase(), dateRef: dateRef };
}

/** The tab in this spreadsheet that raises the given series (from TABS), or null. */
function sourceSheetFor_(docType) {
  var sheets = SpreadsheetApp.getActive().getSheets();
  for (var key in TABS) {
    if (!TABS.hasOwnProperty(key) || TABS[key].docType !== docType) continue;
    for (var i = 0; i < sheets.length; i++) {
      if (normalizeTabName_(sheets[i].getName()) === normalizeTabName_(key)) return sheets[i];
    }
  }
  return null;
}

// ── Item lines ──────────────────────────────────────────────────────────────────
// The challan, the invoice and the slip each word their columns differently ("Description of Goods",
// "Item", "Design Code", "Gross Weight (Gms)", "Value of Goods"). Columns are found by their heading,
// never by letter, so a column added to one form does not shift what is copied.

var ITEM_FIELDS = ['sku', 'desc', 'qty', 'gross', 'net', 'value'];

/** Heading text → field, or ''. Order matters: "Gross Weight" must not be read as a value. */
function itemField_(heading) {
  var h = String(heading || '').toLowerCase().replace(/\s+/g, ' ').trim();
  if (!h) return '';
  if (/^s\.? ?no\.?$|^sr\.? ?no/.test(h)) return 'sno';
  if (/hsn|rate|disc|stone|dia/.test(h)) return '';
  if (/gross/.test(h)) return /value|amount|price/.test(h) ? '' : 'gross';
  if (/^net/.test(h)) return 'net';
  if (/qty|quantity|pcs/.test(h)) return 'qty';
  if (/design code|sku|item id|item code/.test(h)) return 'sku';
  if (/value|amount/.test(h)) return 'value';
  if (/descr|particular|^item|goods/.test(h)) return 'desc';
  return '';
}

/** Where the item table is: its heading row, the column of each field, and where it ends. */
function itemTable_(sheet) {
  var maxR = Math.min(sheet.getLastRow(), 80);
  var maxC = Math.min(sheet.getLastColumn(), 20);
  if (maxR < 1 || maxC < 1) return null;
  var v = sheet.getRange(1, 1, maxR, maxC).getDisplayValues();
  for (var r = 0; r < maxR; r++) {
    var cols = {}, found = false;
    for (var c = 0; c < maxC; c++) {
      var f = itemField_(v[r][c]);
      if (f === 'sno') found = true;
      // The last "Value" column wins: an invoice shows the value before AND after discount.
      if (f && f !== 'sno' && (!cols[f] || f === 'value')) cols[f] = c + 1;
    }
    if (!found || !(cols.desc || cols.value)) continue;
    // Rows until the totals, the amount in words or the signatures.
    var end = r + 1;
    while (end < maxR && !/^(total|taxable|rupees|amount in words|packed by|igst|cgst|grand)/.test(
      v[end].map(function (x) { return String(x).trim().toLowerCase(); }).filter(String).join(' '))) end++;
    return { headRow: r + 1, firstRow: r + 2, lastRow: end, cols: cols, values: v };
  }
  return null;
}

/** The document's item lines, as display text. Blank rows are skipped. */
function readItemLines_(sheet) {
  var t = itemTable_(sheet);
  if (!t) return [];
  var out = [];
  for (var r = t.firstRow; r <= t.lastRow; r++) {
    var row = t.values[r - 1], line = {}, any = false;
    for (var i = 0; i < ITEM_FIELDS.length; i++) {
      var col = t.cols[ITEM_FIELDS[i]];
      line[ITEM_FIELDS[i]] = col ? String(row[col - 1] || '').trim() : '';
    }
    // A heading split over two merged rows can read back as a line of its own.
    if (t.cols.desc && line.desc && line.desc === String(t.values[t.headRow - 1][t.cols.desc - 1]).trim()) continue;
    if (line.desc || line.sku || line.value) any = true;
    if (any) out.push(line);
  }
  return out;
}

/** What is in the slip's own item rows now (S.No left out: it is pre-numbered). */
function slipLinesNow_(sheet, t) {
  var out = [];
  for (var r = t.firstRow; r <= t.lastRow; r++) {
    var row = t.values[r - 1];
    for (var i = 0; i < ITEM_FIELDS.length; i++) {
      var col = t.cols[ITEM_FIELDS[i]];
      if (col) out.push(String(row[col - 1] || '').trim());
    }
  }
  return out;
}

/** A number where the cell holds one, so the slip's own SUM totals keep working. */
function cellValue_(field, text) {
  if (field === 'value') {
    var n = parseAmount_(text);
    if (n) return n;
  }
  // Weights keep every decimal (4.854 g): parseAmount_ rounds to paise.
  var w = String(text == null ? '' : text).replace(/[,\s]/g, '');
  if ((field === 'gross' || field === 'net' || field === 'qty') && /^\d+(\.\d+)?$/.test(w) && parseFloat(w) > 0) return parseFloat(w);
  return text;
}

/** Write the lines into the slip, blanking the rest of its rows. Returns how many did not fit. */
function writeSlipLines_(sheet, t, lines) {
  var room = t.lastRow - t.firstRow + 1;
  for (var k = 0; k < room; k++) {
    for (var i = 0; i < ITEM_FIELDS.length; i++) {
      var f = ITEM_FIELDS[i], col = t.cols[f];
      if (col) sheet.getRange(t.firstRow + k, col).setValue(k < lines.length ? cellValue_(f, lines[k][f]) : '');
    }
  }
  return Math.max(0, lines.length - room);
}

/**
 * Bring one packing slip in line with its document: the number, the date it was minted, and its
 * item lines. Returns a one-line summary.
 *
 * The slip is then finished by hand with more detail, so lines are only ever copied onto an EMPTY
 * table, or over lines this script copied itself and nobody has touched since. Lines someone typed
 * are never replaced from a trigger; from the menu, staff are asked first.
 *
 * Reads only this spreadsheet — no network, no secret — so it also runs from the simple onEdit
 * trigger the moment someone changes the "Ships with" dropdown.
 */
function syncPackingSlip_(sheet, p, ui) {
  var cells = packingSlipCells_(sheet, p);
  var cell = numberCell_(sheet, { cellRef: cells.numberRef });
  var choice = String(sheet.getRange(cells.toggleRef).getDisplayValue() || '').trim();
  var docType = shipsWithDocType_(choice);
  var prior = readState_(sheet);

  var show = function (value, note, bold) {
    cell.setValue(value);
    cell.setFontColor(bold ? '#000000' : '#999999').setFontStyle(bold ? 'normal' : 'italic')
        .setFontWeight(bold ? 'bold' : 'normal');
    cell.setNote(note);
  };
  // The number clears when there is nothing to copy; the lines stay, because staff may have typed them.
  var waiting = function (note, summary) {
    show('', note, false);
    writeState_(sheet, { phase: 'packing-slip', serial_code: '', lines_sig: prior.lines_sig || '' });
    return sheet.getName() + ': ' + summary;
  };

  if (!docType) {
    return waiting('Pick "Delivery Challan" or "Interstore Sale" under "' + p.toggleLabel + '". ' +
                   'The packing slip then carries that document\'s number and lines.', 'choose what it ships with');
  }

  var label = DOC_TYPES[docType].label;
  var source = sourceSheetFor_(docType);
  if (!source) return waiting('No ' + label + ' tab in this spreadsheet to copy from (see TABS at the top of the script).', 'no ' + label + ' tab found');

  var src = readState_(source);
  if (src.phase !== 'minted' || !src.serial_code) {
    return waiting('Waiting for the ' + label + '. Mint its number on the "' + source.getName() + '" tab first; ' +
                   'this slip then shows the same number and its lines. A packing slip never draws a number of its own.',
                   'waiting for ' + source.getName() + ' to be minted');
  }

  // Date: the day the document's number was minted.
  if (cells.dateRef && src.minted_at) {
    try { sheet.getRange(cells.dateRef).setValue(new Date(src.minted_at)); } catch (e) { /* a protected cell: leave it */ }
  }

  // Lines.
  var linesNote = '';
  var t = itemTable_(sheet);
  var lines = readItemLines_(source);
  if (!t) {
    linesNote = 'Lines not copied: no item table (an "S.No" heading) on this slip.';
  } else if (!lines.length) {
    linesNote = 'No item lines on the ' + label + ' to copy.';
  } else {
    var now = slipLinesNow_(sheet, t);
    var sig = JSON.stringify(now);
    var empty = now.join('') === '';
    var ours = prior.lines_sig && prior.lines_sig === sig;
    var newDoc = prior.serial_code !== src.serial_code;
    var copy = empty || (ours && newDoc);
    if (!copy && ui) {
      copy = ui.alert('Replace the lines on the packing slip?',
        'The slip already has item lines' + (ours ? ' copied from ' + prior.serial_code : ' typed by hand') + '.\n\n' +
        'Replace them with the ' + lines.length + ' line(s) of ' + src.serial_code + '?', ui.ButtonSet.YES_NO) === ui.Button.YES;
    }
    if (copy) {
      var spill = writeSlipLines_(sheet, t, lines);
      linesNote = 'Copied ' + lines.length + ' line(s) from the ' + label + '.' +
                  (spill ? ' ' + spill + ' did not fit: add rows above the totals and copy again.' : '');
      sig = JSON.stringify(slipLinesNow_(sheet, itemTable_(sheet)));
    } else {
      linesNote = 'Lines left as they are: the slip already has lines. To copy the ' + label + '\'s lines, ' +
                  'clear them, or run "🔢 Serial → Packing slip: copy from the document".';
    }
  }

  show(src.serial_code, 'Same number as the ' + label + ' on the "' + source.getName() + '" tab' +
       (src.minted_at ? ' (minted ' + Utilities.formatDate(new Date(src.minted_at), TZ, 'dd MMM yyyy HH:mm') + ')' : '') +
       '.\n' + linesNote + '\nCopied ' + stamp_() + '. A packing slip never draws a number of its own.', true);
  writeState_(sheet, { phase: 'packing-slip', serial_code: src.serial_code, from: source.getName(), lines_sig: sig || prior.lines_sig || '' });
  return sheet.getName() + ' → ' + src.serial_code + ' (from ' + source.getName() + '). ' + linesNote;
}

/** Every packing slip tab in this spreadsheet. Returns their summaries. */
function syncPackingSlips_(ui) {
  var out = [];
  var sheets = SpreadsheetApp.getActive().getSheets();
  for (var i = 0; i < sheets.length; i++) {
    var p = resolvePackingSlip_(sheets[i].getName());
    if (p) out.push(syncPackingSlip_(sheets[i], p, ui));
  }
  return out;
}

/** For the mint / new-document / void paths: a slip problem must never mask their own result. */
function syncPackingSlipsQuietly_() {
  try { syncPackingSlips_(); } catch (e) { /* the slip says what is wrong when next synced */ }
}

/** Menu: copy the number, date and lines now, and say what happened. Asks before replacing lines. */
function copyPackingSlipNumber() {
  var ui = SpreadsheetApp.getUi();
  try {
    var r = syncPackingSlips_(ui);
    ui.alert('Packing slip', r.length ? r.join('\n') :
      'No packing slip tab found. Run "Create the Packing Slip tab", or add your tab to PACKING_SLIPS.',
      ui.ButtonSet.OK);
  } catch (err) {
    ui.alert('Packing slip: ' + err.message);
  }
}

/** Simple trigger: changing the "Ships with" dropdown re-copies straight away (never replaces typed lines). */
function onEdit(e) {
  try {
    if (!e || !e.range) return;
    var sheet = e.range.getSheet();
    var p = resolvePackingSlip_(sheet.getName());
    if (!p) return;
    var cells = packingSlipCells_(sheet, p);
    if (e.range.getA1Notation().toUpperCase() !== cells.toggleRef) return;
    syncPackingSlip_(sheet, p);
  } catch (err) { /* menu "Packing slip: copy from the document" reports the problem */ }
}

/**
 * Menu: build a printable Packing Slip tab with the two captions in place. From / To are this
 * book's own store codes, the same ones its challans and invoices carry. Refuses to overwrite an
 * existing tab of that name.
 */
function createPackingSlipTab() {
  var ui = SpreadsheetApp.getUi();
  var ss = SpreadsheetApp.getActive();
  var name = 'Packing Slip';
  var p = PACKING_SLIPS[name];
  if (ss.getSheetByName(name)) {
    ui.alert('A "' + name + '" tab already exists, so nothing was changed. Delete or rename it first.');
    return;
  }

  var from = String(STORE_CODE || '').trim().toUpperCase();
  var to   = String(DEST_CODE  || '').trim().toUpperCase();
  var fromLines = STORE_ADDRESSES[from] || [from];
  var toLines   = STORE_ADDRESSES[to]   || [to];

  var sh = ss.insertSheet(name);
  sh.setColumnWidths(1, 7, 120);
  sh.setColumnWidth(3, 220);

  sh.getRange('A1:G1').merge().setValue('PACKING SLIP')
    .setFontSize(16).setFontWeight('bold').setHorizontalAlignment('center');

  sh.getRange('A3').setValue(p.toggleLabel).setFontWeight('bold');
  sh.getRange('B3').setDataValidation(SpreadsheetApp.newDataValidation()
    .requireValueInList(Object.keys(SHIPS_WITH), true).setAllowInvalid(false).build());
  sh.getRange('D3').setValue(p.label).setFontWeight('bold');
  sh.getRange('A4').setValue('Date').setFontWeight('bold');
  sh.getRange('B4').setNumberFormat('dd-mm-yyyy');

  sh.getRange('A6').setValue('From (' + from + ')').setFontWeight('bold');
  sh.getRange('D6').setValue('To (' + to + ')').setFontWeight('bold');
  for (var i = 0; i < 3; i++) {
    if (fromLines[i]) sh.getRange(7 + i, 1, 1, 3).merge().setValue(fromLines[i]).setWrap(true);
    if (toLines[i])   sh.getRange(7 + i, 4, 1, 3).merge().setValue(toLines[i]).setWrap(true);
  }

  var head = ['S.No', 'SKU', 'Description', 'Qty', 'Gross wt (g)', 'Net wt (g)', 'Value (INR)'];
  sh.getRange(11, 1, 1, 7).setValues([head]).setFontWeight('bold').setBackground('#f0f0f0');
  for (var r = 0; r < 20; r++) sh.getRange(12 + r, 1).setValue(r + 1);
  sh.getRange(11, 1, 21, 7).setBorder(true, true, true, true, true, true);
  sh.getRange(32, 3).setValue('Total').setFontWeight('bold');
  sh.getRange(32, 4).setFormula('=SUM(D12:D31)');
  sh.getRange(32, 5).setFormula('=SUM(E12:E31)');
  sh.getRange(32, 6).setFormula('=SUM(F12:F31)');
  sh.getRange(32, 7).setFormula('=SUM(G12:G31)');

  sh.getRange('A35').setValue('Packed by').setFontWeight('bold');
  sh.getRange('C35').setValue('Checked by').setFontWeight('bold');
  sh.getRange('E35').setValue('Received by').setFontWeight('bold');

  syncPackingSlip_(sh, p);
  ui.alert('Created the "' + name + '" tab.\n\nPick what it ships with in B3. Its number is copied from ' +
           'that tab once the challan or invoice has been minted.');
}

// ─────────────────────────────────────────────────────────────────────────────
// Configuration resolution
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Store code and destination come from the constants at the top — one book per spreadsheet.
 * The series comes from the active tab.
 */
function config_(sheet) {
  var storeCode = String(STORE_CODE || '').trim().toUpperCase();
  var destCode  = String(DEST_CODE  || '').trim().toUpperCase();
  if (!storeCode) throw new Error('STORE_CODE is blank at the top of the script');

  sheet = sheet || SpreadsheetApp.getActiveSheet();
  var tab = resolveTab_(sheet.getName());

  var secret = PropertiesService.getScriptProperties().getProperty(SECRET_PROP);
  if (!secret) throw new Error('API secret not set — run "🔢 Serial → Set the API secret"');

  // Caption first, configured cell second.
  var found = findByLabel_(sheet, tab.label, tab.labelDir);
  var cellRef = found || tab.numberCell;
  var cellFrom = found
    ? 'found beside the caption "' + tab.label + '"'
    : 'TABS fallback cell — caption "' + tab.label + '" not found on this tab';
  if (!cellRef) {
    throw new Error('tab "' + sheet.getName() + '" has neither a findable caption nor a numberCell in TABS');
  }

  return {
    storeCode:  storeCode,
    destCode:   destCode,
    docType:    tab.docType,
    cellRef:    cellRef,
    cellFrom:   cellFrom,
    partyRef:   tab.partyCell,
    resolvedBy: tab.resolvedBy,
    baseUrl:    String(MIDDLEWARE_URL || '').trim().replace(/\/+$/, ''),
    secret:     secret
  };
}

/**
 * Which series does this tab raise? Exact name first; keyword fallback so renaming a tab to
 * "Delivery Challan (Mumbai)" does not break it. Whichever way it resolves, the mint dialog names
 * the series before anything is drawn, so a wrong guess costs a cancelled dialog, not a number.
 */
function resolveTab_(name) {
  var wanted = normalizeTabName_(name);

  // A packing slip is never a numbering tab: Mint / Void / Refresh refuse it by name, so nobody can
  // draw a challan or invoice number from the slip by running the menu on the wrong tab.
  if (resolvePackingSlip_(name)) {
    throw new Error('tab "' + name + '" is a packing slip. It never draws a number: it copies the ' +
      'number of the document it ships with. Mint on the Delivery Challan or Interstore Sale tab, then ' +
      'run "🔢 Serial → Packing slip: copy from the document".');
  }

  for (var key in TABS) {
    if (!TABS.hasOwnProperty(key)) continue;
    if (normalizeTabName_(key) === wanted) {
      var t = TABS[key];
      if (!DOC_TYPES[t.docType]) {
        throw new Error('tab "' + name + '" is configured as "' + t.docType + '", which is not a series this sheet can number');
      }
      if (!t.numberCell && !t.label) {
        throw new Error('tab "' + name + '" has neither label nor numberCell set in TABS');
      }
      return {
        docType:    t.docType,
        label:      t.label || '',
        labelDir:   t.labelDir || 'right',
        numberCell: String(t.numberCell || '').toUpperCase(),
        partyCell:  String(t.partyCell || '').toUpperCase(),
        resolvedBy: 'listed in TABS'
      };
    }
  }

  // A tab we recognise by name but that has no entry in TABS gets a clear refusal, never a guessed
  // cell. Guessing put the number in F4 — an empty cell beside "Transportation Mode" — where it was
  // invisible on one tab and landed a row below the real field on the other. An error that names the
  // problem costs a minute; a number written into the wrong cell of a printed form costs more.
  for (var i = 0; i < TAB_KEYWORDS.length; i++) {
    if (wanted.indexOf(TAB_KEYWORDS[i].match) !== -1) {
      throw new Error('tab "' + name + '" looks like a ' + DOC_TYPES[TAB_KEYWORDS[i].docType].label +
        ' but is not in TABS, so the script does not know which cell prints the number. ' +
        'Add it to TABS at the top of the script.');
    }
  }

  var known = [];
  for (var k in TABS) if (TABS.hasOwnProperty(k)) known.push(k);
  throw new Error('tab "' + name + '" is not a numbering tab. Add it to TABS at the top of the script. ' +
                  'Configured tabs: ' + known.join(', '));
}

function numberCell_(sheet, cfg) {
  var cell;
  try {
    cell = sheet.getRange(cfg.cellRef);
  } catch (e) {
    throw new Error('"' + cfg.cellRef + '" is not a valid cell on tab "' + sheet.getName() + '"');
  }
  // A merged block displays ONLY its top-left cell. Writing to any other cell of it succeeds, stores
  // the value, and shows nothing — the failure that hid every DC number under the A3:I3 banner.
  // Refuse rather than write into the void, and name the anchor so the fix is obvious.
  if (cell.isPartOfMerge()) {
    var merged = cell.getMergedRanges();
    if (merged.length) {
      var anchor = merged[0].getCell(1, 1);
      if (anchor.getA1Notation() !== cell.getA1Notation()) {
        throw new Error(cfg.cellRef + ' is inside the merged block ' + merged[0].getA1Notation() +
          ', which only ever displays ' + anchor.getA1Notation() + '. A number written to ' +
          cfg.cellRef + ' would be stored but never shown. Point this tab at ' +
          anchor.getA1Notation() + ', or unmerge the block.');
      }
    }
  }
  return cell;
}

/**
 * Find the number field by the caption printed beside or above it, and return its A1 reference.
 * Returns null when the caption is not on the tab, leaving the configured fallback cell in play.
 *
 * Merges resolve to their top-left cell, because that is the only cell of a merged field that
 * displays anything.
 */
function findByLabel_(sheet, label, dir) {
  if (!label) return null;
  var wanted = String(label).trim().toLowerCase();
  var maxR = Math.min(sheet.getLastRow(), 40);
  var maxC = Math.min(sheet.getLastColumn(), 20);
  if (maxR < 1 || maxC < 1) return null;

  var values = sheet.getRange(1, 1, maxR, maxC).getDisplayValues();
  for (var r = 0; r < maxR; r++) {
    for (var c = 0; c < maxC; c++) {
      if (String(values[r][c]).trim().toLowerCase() !== wanted) continue;
      var tr = r + 1 + (dir === 'below' ? 1 : 0);
      var tc = c + 1 + (dir === 'below' ? 0 : 1);
      if (tr > sheet.getMaxRows() || tc > sheet.getMaxColumns()) return null;
      var target = sheet.getRange(tr, tc);
      if (target.isPartOfMerge()) {
        var m = target.getMergedRanges();
        if (m.length) target = m[0].getCell(1, 1);
      }
      return target.getA1Notation();
    }
  }
  return null;
}

/** Ask for the document's total, offering the one printed on the form. Returns 0 when cancelled. */
function askAmount_(ui, sheet, series) {
  var found = findAmount_(sheet);
  var r = ui.prompt(series + ' amount',
    (found
      ? 'Total found on this form: ' + formatRs_(found) + '\n\nLeave the box empty and press OK to use it, or type the right total.'
      : 'Type the total value of this document in rupees, e.g. 125000.') +
    '\n\nIt is saved with the number, so the record shows what the document was worth.',
    ui.ButtonSet.OK_CANCEL);
  if (r.getSelectedButton() !== ui.Button.OK) return 0;
  var typed = String(r.getResponseText() || '').trim();
  var amount = typed ? parseAmount_(typed) : found;
  if (!amount) {
    ui.alert('No number was drawn.\n\n' + (typed ? '"' + typed + '" is not an amount.' : 'An amount is needed.') +
             ' Run "Mint this number" again and type the total in rupees, e.g. 125000.');
    return 0;
  }
  return amount;
}

/** "Rs 1,25,000.50" / "₹125000" → 125000.5. Anything that is not plainly one positive amount → 0. */
function parseAmount_(v) {
  var t = String(v == null ? '' : v).replace(/₹|rs\.?|inr|[,\s]|\/-$/gi, '');
  return /^\d+(\.\d+)?$/.test(t) ? Math.round(parseFloat(t) * 100) / 100 : 0;
}

/** Indian grouping: 125000 → "Rs 1,25,000". The server reads this text back, so keep the "Rs " form. */
function formatRs_(n) {
  var parts = Number(n).toFixed(2).split('.');
  var whole = parts[0].length > 3
    ? parts[0].slice(0, -3).replace(/\B(?=(\d{2})+$)/g, ',') + ',' + parts[0].slice(-3)
    : parts[0];
  return 'Rs ' + whole + (parts[1] === '00' ? '' : '.' + parts[1]);
}

/** The last figure on the lowest row carrying one of AMOUNT_LABELS, or 0. A suggestion, never final. */
function findAmount_(sheet) {
  var maxR = Math.min(sheet.getLastRow(), 150);
  var maxC = Math.min(sheet.getLastColumn(), 30);
  if (maxR < 1 || maxC < 1) return 0;
  var values = sheet.getRange(1, 1, maxR, maxC).getDisplayValues();
  for (var i = 0; i < AMOUNT_LABELS.length; i++) {
    var wanted = AMOUNT_LABELS[i].toLowerCase();
    for (var r = maxR - 1; r >= 0; r--) {
      for (var c = 0; c < maxC; c++) {
        var caption = String(values[r][c]).toLowerCase().replace(/\([^)]*\)/g, ' ').replace(/[:₹*]/g, ' ').replace(/\s+/g, ' ').trim();
        if (caption !== wanted) continue;
        for (var k = maxC - 1; k > c; k--) {
          var amount = parseAmount_(values[r][k]);
          if (amount) return amount;
        }
      }
    }
  }
  return 0;
}

/** What the ledger row will say: the movement, the amount, and the party cell if one is set. */
function buildLabel_(sheet, cfg, amount) {
  var label = cfg.storeCode + ' → ' + cfg.destCode + ' · ' + formatRs_(amount);
  var party = partyOf_(sheet, cfg);
  return party ? (label + ' · ' + party) : label;
}

/** The party cell's text, or '' when the tab has none. */
function partyOf_(sheet, cfg) {
  if (!cfg.partyRef) return '';
  try {
    return String(sheet.getRange(cfg.partyRef).getValue() || '').trim();
  } catch (e) {
    return '';
  }
}

/** The document's item lines for the ledger. A layout the reader cannot follow sends none, never fails the mint. */
function itemsForLedger_(sheet) {
  try {
    return readItemLines_(sheet).slice(0, 100);
  } catch (e) {
    return [];
  }
}

function setApiSecret() {
  var ui = SpreadsheetApp.getUi();
  var r = ui.prompt('Middleware API secret',
    'Paste the SHEET_API_SECRET value. It is stored in Script Properties, not in a cell, so it does ' +
    'not travel with copies or exports of this sheet.',
    ui.ButtonSet.OK_CANCEL);
  if (r.getSelectedButton() !== ui.Button.OK) return;
  var v = String(r.getResponseText() || '').trim();
  if (!v) { ui.alert('Nothing saved — the box was empty.'); return; }
  PropertiesService.getScriptProperties().setProperty(SECRET_PROP, v);
  ui.alert('Saved. Try "Refresh next number".');
}

// ─────────────────────────────────────────────────────────────────────────────
// Per-tab state
// ─────────────────────────────────────────────────────────────────────────────
//
// Kept in Document Properties rather than in a cell: staff clear and reformat cells, and the
// idempotency reference is the one thing that must survive that. Keyed by sheet id, so the challan
// tab and the sale tab each track their own document independently.

function stateKey_(sheet) { return 'serial.state.' + sheet.getSheetId(); }

function readState_(sheet) {
  var raw = PropertiesService.getDocumentProperties().getProperty(stateKey_(sheet));
  if (!raw) return { phase: 'new' };
  try { return JSON.parse(raw); } catch (e) { return { phase: 'new' }; }
}

function writeState_(sheet, obj) {
  PropertiesService.getDocumentProperties().setProperty(stateKey_(sheet), JSON.stringify(obj));
}

// ─────────────────────────────────────────────────────────────────────────────
// Middleware calls
// ─────────────────────────────────────────────────────────────────────────────

function api_(cfg, method, path, body) {
  var opts = {
    method: method.toLowerCase(),
    muteHttpExceptions: true,
    headers: { 'x-sheet-secret': cfg.secret }
  };
  if (body) {
    opts.contentType = 'application/json';
    opts.payload = JSON.stringify(body);
  }

  var res = UrlFetchApp.fetch(cfg.baseUrl + path, opts);
  var code = res.getResponseCode();
  var text = res.getContentText();

  var json = null;
  try { json = JSON.parse(text); } catch (e) { /* fall through to the raw body below */ }

  if (code === 401) throw new Error('the server rejected the API secret — re-run "Set the API secret"');
  if (code === 503 && json && json.error) throw new Error(json.error);
  if (code !== 200 || !json || json.success !== true) {
    throw new Error((json && json.error) ? json.error : ('HTTP ' + code + ' — ' + text.slice(0, 200)));
  }
  return json;
}

function stamp_() {
  return Utilities.formatDate(new Date(), TZ, 'dd MMM yyyy HH:mm');
}

// ─────────────────────────────────────────────────────────────────────────────
// Diagnostics
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Shows what the script believes for the ACTIVE tab, so a wrong store code or a tab resolving to
 * the wrong series is visible before it prints a number.
 */
function diagnose() {
  var ui = SpreadsheetApp.getUi();
  var lines = [];
  try {
    var cfg = config_();
    var sheet = SpreadsheetApp.getActiveSheet();
    var state = readState_(sheet);

    lines.push('Script version ' + SCRIPT_VERSION + '   ← must match the file you pasted');
    lines.push('Book           ' + cfg.storeCode + ' → ' + cfg.destCode + '   (hard-coded in this script)');
    lines.push('Tab            ' + sheet.getName());
    lines.push('Series         ' + DOC_TYPES[cfg.docType].label + '  (' + cfg.docType + ')');
    lines.push('               ' + cfg.resolvedBy);
    lines.push('Number cell    ' + cfg.cellRef + '   (' + cfg.cellFrom + ')');
    lines.push('Party cell     ' + (cfg.partyRef || '(none)'));
    var total = findAmount_(sheet);
    lines.push('Amount found   ' + (total ? formatRs_(total) + '   (staff confirm it when minting)' : 'none — staff type it when minting'));
    lines.push('Middleware     ' + cfg.baseUrl);
    lines.push('API secret     set');
    lines.push('This document  ' + state.phase +
               (state.serial_code ? ' — ' + state.serial_code : '') +
               (state.reference ? '\n               ref ' + state.reference : ''));

    var q = '?docType=' + encodeURIComponent(cfg.docType) + '&state=' + encodeURIComponent(cfg.storeCode);
    var peek = api_(cfg, 'GET', '/api/serial/peek' + q, null);
    lines.push('');
    lines.push('Counter now at ' + (peek.current_value === null ? 'nothing issued yet' : peek.current_value));
    lines.push('Next number    ' + peek.next_code);
    lines.push('Counter key    ' + peek.counterKey);
    lines.push('Last moved     ' + (peek.updated_at || 'never'));

    var open = false;
    var triggers = ScriptApp.getProjectTriggers();
    for (var i = 0; i < triggers.length; i++) {
      if (triggers[i].getHandlerFunction() === 'refreshOnOpen') open = true;
    }
    lines.push('Refresh on open ' + (open ? 'installed' : 'NOT installed — use the menu or a button'));

    // Every tab, so a misresolving one is visible here rather than by noticing a blank form later.
    lines.push('');
    lines.push('All tabs in this spreadsheet:');
    var sheets = SpreadsheetApp.getActive().getSheets();
    for (var s2 = 0; s2 < sheets.length; s2++) {
      var nm = sheets[s2].getName();
      try {
        var c2 = config_(sheets[s2]);
        lines.push('  ' + nm + '  →  ' + c2.docType + ' in ' + c2.cellRef + '  (' + c2.cellFrom + ')');
      } catch (e2) {
        var ps = resolvePackingSlip_(nm);
        if (ps) {
          var st = readState_(sheets[s2]);
          lines.push('  ' + nm + '  →  packing slip, copies its number' +
                     (st.serial_code ? ' (now ' + st.serial_code + ' from ' + st.from + ')' : ' (none yet)'));
        } else {
          lines.push('  ' + nm + '  →  not numbered');
        }
      }
    }
  } catch (err) {
    lines.push('Script version ' + SCRIPT_VERSION);
    lines.push('Problem: ' + err.message);
  }
  ui.alert('Serial diagnostics', lines.join('\n'), ui.ButtonSet.OK);
}
