'use strict';

/**
 * Loyalty programme configuration.
 *
 * Lives in ONE shop metafield, `loyalty.program_config` (JSON), so tiers, percentages and the
 * include/exclude rules can be changed in Shopify admin → Settings → Custom data without a deploy.
 * Read through a 5-minute cache. A broken edit never takes the programme down: the last good copy
 * keeps serving (or the defaults, before any good copy was seen), and the problem is logged.
 */

const { graphql } = require('../../core/shopify');
const { log } = require('../../core/logger');

const NAMESPACE = 'loyalty';
const KEY = 'program_config';
const TTL_MS = 5 * 60 * 1000;

/** The founder's grid. Also what /api/loyalty/setup seeds the metafield with. */
const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  // pct: % off the DIAMOND value. making_pct: % off MAKING, and making_cap the most that making cut
  // can take off one transaction (pre-tax rupees; any number of transactions). Founder, 2026-10-24.
  tiers: [
    { key: 'T1', name: 'Silver',   min: 200000,  pct: 5,  making_pct: 15, making_cap: 2000 },
    { key: 'T2', name: 'Gold',     min: 500000,  pct: 7,  making_pct: 20, making_cap: 5000 },
    { key: 'T3', name: 'Platinum', min: 1000000, pct: 10, making_pct: 30, making_cap: 10000 },
  ],
  // A tier is granted this % short of its threshold: ₹1,98,000 is Silver (founder, 2026-10-21).
  tier_tolerance_pct: 1,
  birthday:    { pct: 2, window: 'month' },
  anniversary: { pct: 2, window: 'month' },
  occasion_bonus_stacks: false,
  // The campaign the automatic diamond discount runs under. LABEL ONLY: it names the "Campaign" row of
  // the staff discount breakup ("Dussehra 2026 (21/10/26-08/11/26)") and is stamped on each auto entry
  // when it is applied. It does not switch the auto discount on or off. Dates are YYYY-MM-DD, IST.
  campaign: { name: 'Dussehra 2026', start: '2026-10-21', end: '2026-11-08' },
  eligibility: {
    include: { product_types: [], tags: [], collections: [], skus: [] },
    exclude: { skus: ['SCOIN', 'GCOIN'], tags: ['no-loyalty'], collections: [], product_types: [], jewel_code_prefixes: [] },
    require_diamond_value: true,
  },
  online: { code_prefix: 'LOY-', code_ttl_minutes: 120 },
  // Customer emails, all off until the founder signs off the copy. online_live switches the "how to
  // use it" line from store-only to cart + store once the online benefit is live.
  emails: { tier_change: false, occasion: false, online_live: false, referral_reward: false },
  // Which orders earn. Orders before #1038 are pre-programme / test history (founder, 2026-10-10).
  // superseded_orders: an invoice replaced by a later one with no exchange-note record linking them —
  // the earlier one earns nothing. Vandana Reddy's #1052 was re-invoiced as #1057.
  earning: { min_order_number: 1038, superseded_orders: { '#1052': '#1057' } },
  // Promo codes that take a % off the DIAMOND value only (custom.price_breakup_diamond). The customer
  // types the code in the cart drawer; the server turns it into a one-time Shopify code (promo.js).
  // starts_at / ends_at are ISO dates in UTC. ISB10 runs 23 Oct 2026 12:00 AM IST to 30 Nov 2026 11:59:59 PM IST.
  promos: { ISB10: { pct: 10, active: true, starts_at: '2026-10-22T18:30:00Z', ends_at: '2026-11-30T18:29:59Z', require_login: false } },
  // Referral (founder, 2026-11-12; referral.js): a friend's first fully paid order earns the referrer
  // pct % off the diamond value of one later bill, usable for reward_months. Never with loyalty: the
  // bill gets whichever saves more. Every tier takes part (founder, 2026-11-25: Platinum is no longer
  // excluded; their tier benefit always wins the best-of, so their rewards are logged and stay banked).
  // enabled:false switches the whole programme off without a deploy.
  // session_days: a referral link counts for this many days after it is opened (founder, 2026-11-25).
  // 28 Nov 2026: a reward is valid 6 months (was 12), and takes at most Rs5,000 (pre-tax) off one bill.
  referral: { enabled: true, pct: 10, reward_months: 6, max_amount: 5000, session_days: 14, link_base: 'https://timanti.in/' },
});

/** The diamond % per tier before the 2026-10-24 grid — see the upgrade in normalizeConfig. */
const LEGACY_GRID = Object.freeze({ T1: 3, T2: 5, T3: 7 });

/**
 * Validate and normalise a parsed config. Throws with a readable message on anything that would
 * make the engine misbehave — a tier without a number, a percentage over 100.
 */
function normalizeConfig(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('config is not an object');
  const tiers = Array.isArray(raw.tiers) ? raw.tiers : [];
  if (!tiers.length) throw new Error('config has no tiers');
  // A config still on the ORIGINAL grid (T1 3% / T2 5% / T3 7%, no making on any tier) is read as the
  // 2026-10-24 grid (rates matched by tier key; names and thresholds kept), so the deploy moves the
  // live rates without a hand edit of the metafield. Any other hand-edited grid is left exactly as
  // typed. POST /api/loyalty/setup writes the upgraded tiers back.
  const legacy = tiers.every(t => t && t.making_pct == null && LEGACY_GRID[String(t.key || '').trim()] === Number(t.pct));
  const grid = (key) => {
    const d = DEFAULT_CONFIG.tiers.find(x => x.key === String(key || '').trim());
    return d ? { pct: d.pct, making_pct: d.making_pct, making_cap: d.making_cap } : {};
  };
  const keys = new Set();
  const norm = (legacy ? tiers.map(t => ({ ...t, ...grid(t.key) })) : tiers).map((t, i) => {
    const min = Number(t.min);
    const pct = Number(t.pct);
    const key = String(t.key || `T${i + 1}`).trim();
    if (!(min >= 0)) throw new Error(`tier ${key}: min must be a number`);
    if (!(pct > 0 && pct <= 100)) throw new Error(`tier ${key}: pct must be between 0 and 100`);
    if (keys.has(key)) throw new Error(`tier key ${key} is repeated`);
    keys.add(key);
    const makingPct = Number(t.making_pct || 0);
    const makingCap = Number(t.making_cap || 0);
    if (!(makingPct >= 0 && makingPct <= 100)) throw new Error(`tier ${key}: making_pct must be between 0 and 100`);
    // 0 / missing cap = no cap.
    if (!(makingCap >= 0)) throw new Error(`tier ${key}: making_cap must be a number`);
    return { key, name: String(t.name || key), min, pct, making_pct: makingPct, making_cap: makingCap };
  }).sort((a, b) => a.min - b.min);

  const pctOf = (o) => {
    const p = Number((o || {}).pct || 0);
    if (!(p >= 0 && p <= 100)) throw new Error('occasion pct must be between 0 and 100');
    return { pct: p, window: 'month' };
  };
  const el = raw.eligibility || {};
  const arr = (x) => (Array.isArray(x) ? x.map(String) : []);
  return {
    enabled: raw.enabled !== false,
    tiers: norm,
    birthday: pctOf(raw.birthday),
    anniversary: pctOf(raw.anniversary),
    occasion_bonus_stacks: !!raw.occasion_bonus_stacks,
    // Missing from a config saved before these existed → the defaults.
    tier_tolerance_pct: (() => {
      const v = raw.tier_tolerance_pct == null ? DEFAULT_CONFIG.tier_tolerance_pct : Number(raw.tier_tolerance_pct);
      if (!(v >= 0 && v <= 10)) throw new Error('tier_tolerance_pct must be between 0 and 10');
      return v;
    })(),
    campaign: (() => {
      const c = raw.campaign || DEFAULT_CONFIG.campaign;
      const d = (x) => (/^\d{4}-\d{2}-\d{2}$/.test(String(x || '')) ? String(x) : '');
      return { name: String(c.name || '').trim(), start: d(c.start), end: d(c.end) };
    })(),
    eligibility: {
      include: {
        product_types: arr((el.include || {}).product_types),
        tags: arr((el.include || {}).tags),
        collections: arr((el.include || {}).collections),
        skus: arr((el.include || {}).skus),
      },
      exclude: {
        skus: arr((el.exclude || {}).skus),
        tags: arr((el.exclude || {}).tags),
        collections: arr((el.exclude || {}).collections),
        product_types: arr((el.exclude || {}).product_types),
        jewel_code_prefixes: arr((el.exclude || {}).jewel_code_prefixes),
      },
      require_diamond_value: el.require_diamond_value !== false,
    },
    online: {
      code_prefix: String((raw.online || {}).code_prefix || 'LOY-'),
      code_ttl_minutes: Math.max(10, Number((raw.online || {}).code_ttl_minutes) || 120),
    },
    emails: {
      tier_change: !!(raw.emails || {}).tier_change,
      occasion: !!(raw.emails || {}).occasion,
      online_live: !!(raw.emails || {}).online_live,
      referral_reward: !!(raw.emails || {}).referral_reward,
    },
    // Missing from a config saved before the programme existed → the defaults.
    referral: (() => {
      const r = raw.referral || DEFAULT_CONFIG.referral;
      const pct = r.pct == null ? DEFAULT_CONFIG.referral.pct : Number(r.pct);
      if (!(pct >= 0 && pct <= 100)) throw new Error('referral pct must be between 0 and 100');
      return {
        enabled: r.enabled !== false,
        pct,
        reward_months: Math.max(1, parseInt(r.reward_months, 10) || DEFAULT_CONFIG.referral.reward_months),
        session_days: Math.max(1, parseInt(r.session_days, 10) || DEFAULT_CONFIG.referral.session_days),
        max_amount: r.max_amount == null ? DEFAULT_CONFIG.referral.max_amount : Math.max(0, Number(r.max_amount) || 0),
        link_base: String(r.link_base || DEFAULT_CONFIG.referral.link_base),
      };
    })(),
    // Promo codes on the diamond value. Missing -> the defaults; {} -> none. A bad entry is skipped
    // (and logged) instead of failing the whole config, so a typo here can never touch the tiers.
    promos: (() => {
      const src = raw.promos || DEFAULT_CONFIG.promos;
      const out = {};
      for (const [k, v] of Object.entries(src)) {
        const code = String(k).trim().toUpperCase();
        const pct = Number((v || {}).pct);
        if (!code || !(pct > 0 && pct <= 100)) { log.warn('loyalty', `promo ${code || '(blank)'} skipped: pct must be between 0 and 100`); continue; }
        out[code] = { pct, active: v.active !== false, starts_at: v.starts_at || null, ends_at: v.ends_at || null, require_login: !!v.require_login };
      }
      return out;
    })(),
    // Missing from a config saved before this existed → the defaults, so the rules never silently lapse.
    earning: (() => {
      const er = raw.earning || DEFAULT_CONFIG.earning;
      const sup = {};
      for (const [k, v] of Object.entries(er.superseded_orders || {})) sup[String(k).trim()] = String(v).trim();
      return { min_order_number: Math.max(0, parseInt(er.min_order_number, 10) || 0), superseded_orders: sup };
    })(),
  };
}

let _cache = null;
let _cachedAt = 0;
let _lastGood = null;

/** Read the shop metafield, uncached. Returns the raw string or null. */
async function fetchRawConfig() {
  const data = await graphql(`{ shop { metafield(namespace: "${NAMESPACE}", key: "${KEY}") { value } } }`);
  return (data && data.shop && data.shop.metafield && data.shop.metafield.value) || null;
}

/** The live config. Never throws: falls back to the last good copy, then to the defaults. */
async function loadConfig({ force = false } = {}) {
  if (!force && _cache && Date.now() - _cachedAt < TTL_MS) return _cache;
  try {
    const raw = await fetchRawConfig();
    const cfg = raw ? normalizeConfig(JSON.parse(raw)) : normalizeConfig(DEFAULT_CONFIG);
    _cache = cfg; _cachedAt = Date.now(); _lastGood = cfg;
    return cfg;
  } catch (err) {
    log.error('loyalty', `config unreadable — using ${_lastGood ? 'last good copy' : 'defaults'}: ${err.message}`);
    const fallback = _lastGood || normalizeConfig(DEFAULT_CONFIG);
    _cache = fallback; _cachedAt = Date.now();
    return fallback;
  }
}

/** For tests and the setup endpoint. */
function _resetCache() { _cache = null; _cachedAt = 0; _lastGood = null; }

module.exports = { NAMESPACE, KEY, DEFAULT_CONFIG, normalizeConfig, loadConfig, fetchRawConfig, _resetCache };
