'use strict';

/**
 * Recon memory (recon.migration.sql). If the tables have not been created, load() says so and the
 * run carries on with the uploaded files alone; it never half-saves in silence.
 */

const PAGE = 1000;

async function readAll(supabase, table, cols, order) {
  const out = [];
  for (let from = 0; ; from += PAGE) {
    let q = supabase.from(table).select(cols);
    for (const c of order) q = q.order(c);
    const { data, error } = await q.range(from, from + PAGE - 1);
    if (error) throw new Error(`${table}: ${error.message}`);
    out.push(...(data || []));
    if (!data || data.length < PAGE) return out;
  }
}

async function load(supabase) {
  try {
    const [recs, ovr] = await Promise.all([
      readAll(supabase, 'recon_records', 'kind,key,data', ['kind', 'key']),
      readAll(supabase, 'recon_overrides', 'txn_id,order_ref', ['txn_id']),
    ]);
    const records = {};
    for (const r of recs) (records[r.kind] = records[r.kind] || {})[r.key] = r.data;
    return { ready: true, records, overrides: Object.fromEntries(ovr.map(o => [o.txn_id, o.order_ref])) };
  } catch (e) {
    return { ready: false, error: e.message, records: {}, overrides: {} };
  }
}

async function saveRecords(supabase, byKind) {
  const now = new Date().toISOString();
  const rows = Object.entries(byKind).flatMap(([kind, recs]) =>
    Object.entries(recs).map(([key, data]) => ({ kind, key, data, updated_at: now })));
  for (let i = 0; i < rows.length; i += 500) {
    const { error } = await supabase.from('recon_records').upsert(rows.slice(i, i + 500), { onConflict: 'kind,key' });
    if (error) throw new Error(`recon_records: ${error.message}`);
  }
  return rows.length;
}

// 'AUTO' hands the payment back to the matcher.
async function saveOverrides(supabase, overrides) {
  const now = new Date().toISOString();
  const all = Object.entries(overrides);
  const drop = all.filter(([, v]) => /^auto$/i.test(v)).map(([k]) => k);
  const keep = all.filter(([, v]) => !/^auto$/i.test(v)).map(([txn_id, order_ref]) => ({ txn_id, order_ref, updated_at: now }));
  if (keep.length) {
    const { error } = await supabase.from('recon_overrides').upsert(keep, { onConflict: 'txn_id' });
    if (error) throw new Error(`recon_overrides: ${error.message}`);
  }
  if (drop.length) {
    const { error } = await supabase.from('recon_overrides').delete().in('txn_id', drop);
    if (error) throw new Error(`recon_overrides: ${error.message}`);
  }
}

module.exports = { load, saveRecords, saveOverrides };
