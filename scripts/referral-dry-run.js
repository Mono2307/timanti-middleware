// Run ON the Fly machine from /app: node scripts/referral-dry-run.js <draftId>  (scripts/ is in the image after the next deploy)
// READ-ONLY dry run: "if this draft were converted and fully paid now, would the referrer earn?"
// Writes nothing (no Shopify PUT, no Supabase insert).
const R = require('./src/modules/loyalty/referral');
const { getJson } = require('./src/core/shopify');
const { loadConfig } = require('./src/modules/loyalty/config');
(async () => {
  const id = process.argv[2];
  const { draft_order: d } = await getJson(`draft_orders/${id}.json`);
  const cfg = await loadConfig();
  const out = { draft: d.name, customer: d.customer && `${d.customer.first_name || ''} ${d.customer.last_name || ''} (${d.customer.id})`, tags: d.tags };
  out.panel = await R.draftPanel(d);
  const order = { ...d, id: 'DRYRUN-' + d.id, name: d.name + ' (dry run)', created_at: new Date().toISOString(),
    tags: (d.tags ? d.tags + ', ' : '') + 'deposit:fully-paid', source_name: 'shopify_draft_order', financial_status: 'paid' };
  const attr = R.attributionFrom(order, (cfg.referral || {}).session_days || 14);
  if (!attr) { out.result = 'NO REFERRAL on this draft (no referred:<CODE> tag) - nothing would be earned'; }
  else {
    const q = await R.qualify(order, attr, cfg);
    out.attribution = attr;
    out.result = q.ok ? `WOULD EARN: reward for referrer ${q.referrerId}, ${cfg.referral.pct}% off diamond on one later bill, expires ${R.expiryFrom(new Date().toISOString(), cfg.referral.reward_months)}`
                      : `WOULD BE REJECTED: ${q.reason}`;
  }
  console.log(JSON.stringify(out, null, 2));
})().catch(e => { console.error('ERR', e.message); process.exit(1); });
