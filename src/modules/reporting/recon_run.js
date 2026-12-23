'use strict';

/**
 * One recon run, end to end: files + memory + live Shopify → payments, refunds, payouts, checks.
 *
 * Gateway files are the only thing a person supplies. Orders and drafts come straight from the same
 * builder as the Sales report, so the two tabs cannot disagree about what was recorded.
 */

const recon = require('./recon');
const store = require('./recon_store');
const reports = require('./reports');
const creditInstruments = require('../adjustments/credit_instruments');

const DAY = 86400000;
const day = (t) => new Date(t).toISOString().slice(0, 10);

// Shopify holds a year of history cheaply, and an advance can precede its order by months.
const LOOKBACK_DAYS = 180;

function earliest(data) {
  const ts = ['pine_txn', 'gk_txn'].flatMap(k => Object.values(data[k])).map(t => t.date && t.date.getTime()).filter(Boolean);
  return ts.length ? Math.min(...ts) : Date.now();
}

async function runRecon({ src, supabase, axios, storeUrl, token, useStore = false, overrides = {}, ignore = [] }) {
  const memory = useStore ? await store.load(supabase) : { ready: false, error: 'not signed in with the sheet secret', records: {}, overrides: {} };
  const fresh = src ? recon.parseFiles(src) : {};
  const data = recon.mergeData(memory.records, fresh);

  const sent = Object.fromEntries(Object.entries(overrides).map(([k, v]) => [String(k), String(v || '').trim()]).filter(([, v]) => v));
  const decided = { ...memory.overrides, ...sent };
  for (const [k, v] of Object.entries(decided)) if (/^auto$/i.test(v)) delete decided[k];

  const [sales, instruments] = await Promise.all([
    reports.buildSalesReport({ axios, storeUrl, token, supabase, withMeta: true },
      { from: day(earliest(data) - LOOKBACK_DAYS * DAY), to: day(Date.now() + DAY) }),
    creditInstruments.fetchAll(supabase, {}),
  ]);
  const { docs, ignored } = recon.docsFromSales(sales, { ledger: instruments, ignore, archived: Object.values(memory.records.doc || {}) });
  const fileNames = src ? src.list('') : [];
  const out = recon.reconcile({ data, docs, ignored, overrides: decided, instruments, fileNames });

  let saved = false, saveError = memory.ready ? '' : memory.error || '';
  if (memory.ready) {
    try {
      await store.saveOverrides(supabase, sent);
      const paidDocs = Object.fromEntries(docs.filter(d => d.paid > 0 && !d.archived && d.type !== 'refunded draft').map(d => [d.ref, d]));
      await store.saveRecords(supabase, { ...fresh, doc: paidDocs });
      saved = true;
    } catch (e) { saveError = e.message; }
  }
  return { ...out, count: out.rows.length, saved, saveError };
}

// Refund standing per document for the Sales and Adjustments reports, from memory alone. Those
// reports take no files, so until recon has been run and saved once this is null and they say nothing.
async function refundStanding({ supabase, sales }) {
  const memory = await store.load(supabase);
  if (!memory.ready || !Object.keys(memory.records).length) return null;
  const instruments = await creditInstruments.fetchAll(supabase, {});
  const { docs, ignored } = recon.docsFromSales(sales || [], { ledger: instruments, archived: Object.values(memory.records.doc || {}) });
  const out = recon.reconcile({ data: recon.mergeData(memory.records, {}), docs, ignored, overrides: memory.overrides, instruments });
  return recon.refundIndex(out.refunds);
}

module.exports = { runRecon, refundStanding };
