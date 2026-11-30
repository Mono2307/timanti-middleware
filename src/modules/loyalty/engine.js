'use strict';

/**
 * Loyalty rules engine — pure functions, no I/O.
 *
 * Every number the programme produces comes from here, online and in-store alike, so the two
 * channels cannot disagree about what a customer is owed. Callers fetch the data (customer, lines,
 * config) and hand it in; nothing below talks to Shopify or Supabase.
 *
 * THE PROGRAMME (founder's spec, 2026-10-07 — loyalty/planning/LOYALTY_PLAN_A_MIDDLEWARE.md)
 *   ₹1 of order value = 1 point. Points only measure lifetime spend toward a tier; they are never
 *   spent and never expire. Tiers (editable in config, founder 2026-10-24):
 *     ₹2L  →  5% off DIAMOND + 15% off MAKING, the making cut capped at ₹2,000 a transaction
 *     ₹5L  →  7% off DIAMOND + 20% off MAKING, capped at ₹5,000
 *     ₹10L → 10% off DIAMOND + 30% off MAKING, capped at ₹10,000
 *   The caps are pre-tax rupees across the whole transaction; any number of transactions get them.
 *   +2% on the DIAMOND in the birthday or anniversary month (once, even if both fall in the same
 *   month), on ONE transaction that month, and only for a customer who has reached a tier.
 *   A tier is reached 1% short of its threshold (₹1,98,000 is Silver) — config tier_tolerance_pct.
 *   Loyalty stacks with the campaign (automatic diamond) discount and with manual per-line cuts;
 *   only an order-level discount code blocks it. Vouchers and exchange notes are tender, not
 *   discounts, and are unaffected.
 *
 * UNITS
 *   Diamond values here are PRE-TAX rupees, as every `Diamond` line prop and every
 *   `custom.price_breakup_diamond` variant metafield already is. The in-store reprice takes the
 *   percentage off that pre-tax figure itself. Online, Shopify discounts a GST-inclusive price, so
 *   the rupee amount handed to a Shopify code is grossed up by the GST factor (see onlineAmount).
 */

const GST_FACTOR = 1.03;
const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

// ── Tiers ───────────────────────────────────────────────────────────────────────────────────────

/** Tiers sorted by threshold, lowest first. */
function sortedTiers(cfg) {
  return [...((cfg && cfg.tiers) || [])].sort((a, b) => a.min - b.min);
}

/**
 * Points at which a tier is actually granted: its threshold less the tolerance (1% by default, so
 * ₹2,000 short of Silver, ₹5,000 of Gold, ₹10,000 of Platinum still qualifies).
 */
function qualifyingMin(tier, cfg) {
  const tol = Math.max(0, Number(cfg && cfg.tier_tolerance_pct) || 0);
  return Math.ceil(tier.min * (1 - tol / 100));
}

/**
 * The tier a lifetime points total qualifies for, or null below the first threshold.
 * Also reports the next tier and the gap to it, for the account page and the panel. The gap is to
 * the published threshold, not the tolerance line: the tolerance is a quiet grace, not the target.
 */
function tierFor(points, cfg) {
  const pts = Math.max(0, Math.floor(Number(points) || 0));
  const tiers = sortedTiers(cfg);
  let current = null;
  let next = null;
  for (const t of tiers) {
    if (pts >= qualifyingMin(t, cfg)) current = t;
    else { next = t; break; }
  }
  return {
    tier: current,
    next,
    gapToNext: next ? next.min - pts : 0,
    points: pts,
  };
}

// ── Birthday / anniversary ──────────────────────────────────────────────────────────────────────

/**
 * Month (1-12) of a date-ish value: "1990-03-14", "1990-03-14T00:00:00Z", or a Date. Null when it
 * cannot be read. Parsed from the string itself, not through Date, so a bare date is never shifted
 * a day by a timezone conversion.
 */
function monthOf(value) {
  if (!value) return null;
  if (value instanceof Date) return isNaN(value) ? null : value.getUTCMonth() + 1;
  const m = String(value).trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (!m) return null;
  const month = parseInt(m[2], 10);
  return month >= 1 && month <= 12 ? month : null;
}

/** Today's calendar month in IST (UTC+5:30), whatever the server's clock zone. */
function istMonth(now = new Date()) {
  const ist = new Date(now.getTime() + 330 * 60 * 1000);
  return ist.getUTCMonth() + 1;
}

/** First instant of the current IST month, as an ISO string — the birthday/anniversary window. */
function istMonthStartIso(now = new Date()) {
  return `${istDate(now).slice(0, 7)}-01T00:00:00+05:30`;
}

/** Today's date in IST as YYYY-MM-DD. */
function istDate(now = new Date()) {
  return new Date(now.getTime() + 330 * 60 * 1000).toISOString().slice(0, 10);
}

/**
 * The occasion bonus in force for a customer today.
 * Returns { pct, occasions: ['birthday'|'anniversary', ...] }. With occasion_bonus_stacks false
 * (the default) two occasions in one month still give one bonus — the larger.
 */
function occasionBonus({ birthday, anniversary } = {}, now = new Date(), cfg = {}) {
  const month = istMonth(now);
  const hits = [];
  const b = cfg.birthday || {};
  const a = cfg.anniversary || {};
  if (Number(b.pct) > 0 && monthOf(birthday) === month) hits.push({ name: 'birthday', pct: Number(b.pct) });
  if (Number(a.pct) > 0 && monthOf(anniversary) === month) hits.push({ name: 'anniversary', pct: Number(a.pct) });
  if (!hits.length) return { pct: 0, occasions: [] };
  const pct = cfg.occasion_bonus_stacks
    ? hits.reduce((s, h) => s + h.pct, 0)
    : Math.max(...hits.map(h => h.pct));
  return { pct, occasions: hits.map(h => h.name) };
}

// ── Line eligibility ────────────────────────────────────────────────────────────────────────────

const lc = (s) => String(s || '').trim().toLowerCase();
const listLc = (xs) => (Array.isArray(xs) ? xs : []).map(lc).filter(Boolean);

/**
 * Whether one line can carry the loyalty discount, and why not when it can't.
 *
 * line: { sku, productType, tags: [], collections: [] (handles or ids), jewelCode, diamond,
 *         isExchange, isNegativeDiscount }
 *
 * Exclude rules always beat include rules. An empty include block means "everything not excluded".
 */
function lineEligibility(line, cfg) {
  const el = (cfg && cfg.eligibility) || {};
  const inc = el.include || {};
  const exc = el.exclude || {};
  if (line.isExchange) return { eligible: false, reason: 'exchange note line' };
  if (line.isNegativeDiscount) return { eligible: false, reason: 'discount line' };

  const sku = lc(line.sku);
  // Catalogue SKUs are pipe-separated attribute strings ("SCOIN|S|999|NA|H|…"); a rule may name the
  // whole SKU or just its leading design code ("SCOIN").
  const skuCode = sku.split('|')[0].trim();
  const skuHit = (list) => !!sku && (list.includes(sku) || list.includes(skuCode));
  const tags = listLc(line.tags);
  const cols = listLc(line.collections);
  const jc = lc(line.jewelCode);

  if (skuHit(listLc(exc.skus))) return { eligible: false, reason: `SKU ${line.sku} excluded` };
  const exTag = listLc(exc.tags).find(t => tags.includes(t));
  if (exTag) return { eligible: false, reason: `tag ${exTag} excluded` };
  const exCol = listLc(exc.collections).find(c => cols.includes(c));
  if (exCol) return { eligible: false, reason: `collection ${exCol} excluded` };
  if (listLc(exc.product_types).includes(lc(line.productType)) && lc(line.productType)) {
    return { eligible: false, reason: `product type ${line.productType} excluded` };
  }
  const exPrefix = listLc(exc.jewel_code_prefixes).find(p => jc && jc.startsWith(p));
  if (exPrefix) return { eligible: false, reason: `jewel code ${line.jewelCode} excluded` };

  const incTypes = listLc(inc.product_types);
  const incTags = listLc(inc.tags);
  const incCols = listLc(inc.collections);
  const incSkus = listLc(inc.skus);
  const hasInclude = incTypes.length || incTags.length || incCols.length || incSkus.length;
  if (hasInclude) {
    const hit = incTypes.includes(lc(line.productType)) ||
      incTags.some(t => tags.includes(t)) ||
      incCols.some(c => cols.includes(c)) ||
      skuHit(incSkus);
    if (!hit) return { eligible: false, reason: 'not in the included products' };
  }

  if (el.require_diamond_value !== false && !(Number(line.diamond) > 0)) {
    return { eligible: false, reason: 'no diamond value' };
  }
  return { eligible: true, reason: '' };
}

// ── The benefit ─────────────────────────────────────────────────────────────────────────────────

/**
 * Everything loyalty gives this customer on these lines today.
 *
 * input: { points, birthday, anniversary, lines: [{ ...lineEligibility fields, diamond (pre-tax Rs,
 *          already × quantity) }], now, cfg, occasionUsed }
 *   occasionUsed: the redemption that already took this month's birthday/anniversary bonus
 *   ({ order_name, channel }), or null. When set the bonus is withheld and reported as
 *   occasion.used, so the panel can say where it went.
 *   Each line may also carry making (pre-tax Rs, already × quantity) for the making discount.
 * Returns { ok, reason, tier, rate, basePct, occasion, makingPct, makingCap, perLine: [{ idx,
 *           eligible, reason, diamond, discount, making, makingDiscount }], diamondTotal,
 *           makingTotal, total }
 *   discount is the DIAMOND cut, PRE-TAX rupees, capped at the line's diamond value. makingDiscount
 *   is the making cut, scaled down across the lines so their sum stays within makingCap.
 *   total = diamondTotal + makingTotal.
 */
function computeLoyalty({ points, birthday, anniversary, lines = [], now = new Date(), cfg, occasionUsed = null } = {}) {
  const t = tierFor(points, cfg);
  const empty = (reason) => ({
    ok: false, reason, tier: t.tier, next: t.next, gapToNext: t.gapToNext, points: t.points,
    rate: 0, basePct: 0, occasion: { pct: 0, occasions: [] }, makingPct: 0, makingCap: 0,
    perLine: [], diamondTotal: 0, makingTotal: 0, total: 0,
  });
  if (!cfg || cfg.enabled === false) return empty('loyalty programme is switched off');
  if (!t.tier) return empty('below the first tier');

  let occasion = occasionBonus({ birthday, anniversary }, now, cfg);
  // One transaction a month gets the bonus (founder, 2026-10-21); the tier rate itself is uncapped.
  if (occasion.pct > 0 && occasionUsed) occasion = { pct: 0, occasions: [], used: { occasions: occasion.occasions, by: occasionUsed } };
  const rate = Number(t.tier.pct) + occasion.pct;
  const makingPct = Math.max(0, Number(t.tier.making_pct) || 0);
  const makingCap = Math.max(0, Number(t.tier.making_cap) || 0);
  const perLine = lines.map((line, idx) => {
    const e = lineEligibility(line, cfg);
    const diamond = Math.max(0, Number(line.diamond) || 0);
    const making = Math.max(0, Number(line.making) || 0);
    const discount = e.eligible ? Math.min(diamond, r2(diamond * rate / 100)) : 0;
    const mkRaw = e.eligible ? Math.min(making, making * makingPct / 100) : 0;
    return { idx, eligible: e.eligible, reason: e.reason, diamond: r2(diamond), discount, making: r2(making), mkRaw };
  });
  const scale = makingScale(perLine.reduce((s, l) => s + l.mkRaw, 0), makingCap);
  for (const l of perLine) { l.makingDiscount = floor2(l.mkRaw * scale); delete l.mkRaw; }
  const diamondTotal = r2(perLine.reduce((s, l) => s + l.discount, 0));
  const makingTotal = r2(perLine.reduce((s, l) => s + l.makingDiscount, 0));
  const total = r2(diamondTotal + makingTotal);
  const rates = { rate, basePct: Number(t.tier.pct), occasion, makingPct, makingCap };
  if (!perLine.some(l => l.eligible)) {
    return { ...empty('no eligible pieces'), tier: t.tier, ...rates, perLine };
  }
  return {
    ok: true, reason: '', tier: t.tier, next: t.next, gapToNext: t.gapToNext, points: t.points,
    ...rates, perLine, diamondTotal, makingTotal, total,
  };
}

// ── Referral reward ─────────────────────────────────────────────────────────────────────────────

/** The referral reward, as it appears wherever a loyalty tier would (code titles, panel, ledger). */
const REFERRAL_TIER = Object.freeze({ key: 'REF', name: 'Referral reward' });

/**
 * One referral reward on these lines: pct % off the DIAMOND value of each eligible line, no making
 * cut, no cap (founder, 2026-11-12). Same eligibility rules as loyalty. Returns the SAME shape as
 * computeLoyalty, so every path that turns a loyalty result into a code or a draft entry takes it
 * unchanged; kind 'referral' tells them apart.
 */
function computeReferral({ lines = [], cfg, pct } = {}) {
  const rate = Number(pct != null ? pct : (cfg && cfg.referral && cfg.referral.pct)) || 0;
  const perLine = lines.map((line, idx) => {
    const e = lineEligibility(line, cfg);
    const diamond = Math.max(0, Number(line.diamond) || 0);
    const making = Math.max(0, Number(line.making) || 0);
    const discount = e.eligible ? Math.min(diamond, r2(diamond * rate / 100)) : 0;
    return { idx, eligible: e.eligible, reason: e.reason, diamond: r2(diamond), discount, making: r2(making), makingDiscount: 0 };
  });
  // At most cfg.referral.max_amount (Rs5,000 pre-tax) for the whole bill, however many pieces (founder,
  // 28 Nov 2026). Every line scaled by the same factor, rounded down, so the lines never pass the cap.
  const cap = Number(cfg && cfg.referral && cfg.referral.max_amount) || 0;
  const raw = perLine.reduce((s, l) => s + l.discount, 0);
  if (cap > 0 && raw > cap) for (const l of perLine) l.discount = floor2(l.discount * cap / raw);
  const diamondTotal = r2(perLine.reduce((s, l) => s + l.discount, 0));
  const ok = rate > 0 && perLine.some(l => l.eligible) && diamondTotal > 0;
  return {
    ok, reason: ok ? '' : (rate > 0 ? 'no eligible pieces' : 'referral reward is switched off'), kind: 'referral',
    tier: { ...REFERRAL_TIER, pct: rate, making_pct: 0, making_cap: 0 },
    rate, basePct: rate, occasion: { pct: 0, occasions: [] }, makingPct: 0, makingCap: 0, cap,
    perLine, diamondTotal, makingTotal: 0, total: diamondTotal,
  };
}

/**
 * Loyalty OR the referral reward, never both (founder, 2026-11-12): whichever takes more rupees off
 * this bill, diamond plus capped making counted. A tie keeps loyalty, so the reward stays banked for
 * a bill where it does win. loyalty may be a refusal (below tier / no eligible pieces); referral may
 * be a refusal too. reward is the referral_rewards row that would be used (null = none open). The
 * referral winner carries `reward` and `loyaltyTotal`; a loyalty winner carries `referralTotal`.
 *
 * others: the rupees the campaign discount and manual / other per-line cuts take off this bill. The
 * referral reward stands alone (founder, 28 Nov 2026): when it applies, those come off, so it has to
 * beat loyalty AND them together.
 */
function pickBenefit(loyalty, referral, reward, others = 0) {
  const loyTotal = loyalty && loyalty.ok ? Number(loyalty.total) || 0 : 0;
  const rest = Math.max(0, Number(others) || 0);
  if (!referral || !referral.ok || !reward || !(Number(referral.total) > loyTotal + rest)) {
    return loyalty ? { ...loyalty, kind: 'loyalty', referralTotal: reward && referral && referral.ok ? referral.total : 0, othersTotal: rest } : loyalty;
  }
  return { ...referral, reward: { id: reward.id, expires_at: reward.expires_at || null }, loyaltyTotal: loyTotal, othersTotal: rest };
}

/** Paise rounded DOWN, so lines scaled to a cap never add up to a paisa over it. */
function floor2(v) {
  return Math.floor((Number(v) || 0) * 100 + 1e-6) / 100;
}

/** Factor (≤ 1) that brings a transaction's raw making cut within the tier cap. Cap 0 = no cap. */
function makingScale(rawTotal, cap) {
  return cap > 0 && rawTotal > cap ? cap / rawTotal : 1;
}

/** A pre-tax rupee discount expressed on Shopify's GST-inclusive prices (for an online code). */
function onlineAmount(preTax) {
  return r2(preTax * GST_FACTOR);
}

// ── Earning ─────────────────────────────────────────────────────────────────────────────────────

/** Same test the pricing engine uses (server.js isExcLine): exchange-note lines are tender. */
function isExchangeLine(li) {
  return String(li.title || '').startsWith('Exchange Note ') ||
    (li.properties || []).some(p => p && p.name === '_exc_ref');
}

/**
 * Points an order earns: what the customer actually spent on it, in whole rupees.
 *
 *   order total (GST-inclusive, after real discounts such as loyalty or a promo)
 *   + tender that Shopify books as a reduction but is really payment — online VCH voucher codes,
 *     and exchange-note lines in-store
 *   − refunds (Shopify refund transactions, or the middleware's custom.amount_refunded, whichever
 *     is larger — in-store refunds are only recorded in the metafield)
 *
 * Cancelled orders earn nothing. Points are counted when the ORDER exists — a draft's installment
 * entries never earn on their own (founder's rule, 2026-10-07).
 */
function orderEarnValue(order, { amountRefunded = 0 } = {}) {
  if (!order || order.cancelled_at) return 0;
  const total = Number(order.total_price) || 0;

  // VCH voucher codes reduce total_price online but are tender. Add them back.
  let voucherTender = 0;
  const apps = order.discount_applications || [];
  const lines = order.line_items || [];
  apps.forEach((app, i) => {
    const ident = String(app.code || app.title || '');
    if (!/^VCH/i.test(ident)) return;
    for (const li of lines) for (const al of (li.discount_allocations || [])) {
      if (Number(al.discount_application_index) === i) voucherTender += Number(al.amount) || 0;
    }
  });

  // Exchange-note lines are negative custom lines: add their absolute value back.
  const exchangeTender = lines.filter(isExchangeLine)
    .reduce((s, li) => s + Math.abs((Number(li.price) || 0) * (Number(li.quantity) || 1)), 0);

  let shopifyRefunds = 0;
  for (const rf of (order.refunds || [])) {
    for (const tx of (rf.transactions || [])) {
      if (String(tx.kind) === 'refund' && String(tx.status) === 'success') shopifyRefunds += Number(tx.amount) || 0;
    }
  }
  const refunds = Math.max(shopifyRefunds, Number(amountRefunded) || 0);
  return Math.max(0, Math.floor(total + voucherTender + exchangeTender - refunds));
}

/** The order's number, from its name ("#1057" → 1057). Null if the name carries none. */
function orderNumber(order) {
  const m = String((order && order.name) || '').match(/(\d+)/);
  return m ? parseInt(m[1], 10) : null;
}

/**
 * Points an order earns under the programme's rules: orderEarnValue, less the vouchers and exchange
 * notes issued against it that have been REDEEMED (redeemedAgainst, from the credit-instrument
 * ledger — see after_sales.js; tags are never read), and nothing at all for an order before the
 * programme's first order or one the config marks as replaced by a later invoice.
 * Returns { points, excluded: reason|'' }.
 */
function earnPoints(order, cfg, { amountRefunded = 0, redeemedAgainst = 0 } = {}) {
  const e = (cfg && cfg.earning) || {};
  const num = orderNumber(order);
  if (e.min_order_number && num != null && num < e.min_order_number) return { points: 0, excluded: `before #${e.min_order_number}` };
  const sup = (e.superseded_orders || {})[String(order.name || '')];
  if (sup) return { points: 0, excluded: `replaced by ${sup}` };
  const gross = orderEarnValue(order, { amountRefunded });
  return { points: Math.max(0, Math.floor(gross - (Number(redeemedAgainst) || 0))), excluded: '' };
}

// ── Draft-order discount state ──────────────────────────────────────────────────────────────────

/** Parse custom.loyalty_applied (JSON). Null when absent or unreadable. */
function readApplied(raw) {
  if (!raw) return null;
  try {
    const v = typeof raw === 'string' ? JSON.parse(raw) : raw;
    return v && Number(v.rate) > 0 ? v : null;
  } catch { return null; }
}

/**
 * Does the draft carry a discount loyalty cannot sit beside? Only an ORDER-LEVEL code (FNF5 and the
 * like): the reprice drops an order-level code on every line that carries per-line entries, and
 * loyalty is a per-line entry, so the two together would silently lose the code.
 *
 * Per-line discounts stack with loyalty (founder, 2026-10-21): the campaign's automatic diamond
 * discount (src auto-dia) and cuts staff type in by hand. Vouchers, exchange notes, old gold and
 * CAD advances are tender and never count. The autoDiaTagged option is accepted and ignored, for
 * callers written when the auto discount was the one per-line entry allowed through.
 */
function otherDiscountOnDraft(mfMap = {}) {
  if (Number(mfMap.discount_rate) > 0) return 'a discount code is already applied';
  const code = String(mfMap.discount_code || '').trim();
  if (code) return `discount ${code} is already applied`;
  try {
    const codes = mfMap.discount_codes ? JSON.parse(mfMap.discount_codes) : [];
    if (Array.isArray(codes) && codes.length) return 'a discount code is already applied';
  } catch { /* unreadable list counts as none */ }
  return '';
}

/**
 * Add the loyalty entry to each eligible product line's per-line discount list.
 *
 * lineDiscArr is custom.line_discounts parsed (indexed by product-line position); productItems is
 * the reprice's product-line list in the same order. Eligibility was decided when loyalty was
 * applied and is stored BY VARIANT, so a reordered or re-added line keeps its discount and a line
 * the step has not yet checked gets none. Returns a NEW array; the input is not touched.
 */
function withLoyaltyEntries(lineDiscArr, productItems, applied) {
  if (!applied || !(Number(applied.rate) > 0)) return lineDiscArr;
  const eligible = new Set((applied.eligible_variants || []).map(String));
  // The referral reward rides in loyalty's slot (the two never combine) but is its own breakup source.
  const src = applied.kind === 'referral' ? 'referral' : 'loyalty';
  const out = (productItems || []).map((_, i) => (Array.isArray(lineDiscArr[i]) ? [...lineDiscArr[i]] : []));
  (productItems || []).forEach((item, i) => {
    if (!item || !item.variant_id || !eligible.has(String(item.variant_id))) return;
    out[i] = out[i].filter(e => !(e && (e.src === 'loyalty' || e.src === 'referral')));
    // The referral entry carries the bill's rupee cap; capReferral enforces it across lines.
    out[i].push({ t: 'dia', m: 'pct', v: Number(applied.rate), src, ...(src === 'referral' && Number(applied.cap) > 0 ? { cap: Number(applied.cap) } : {}) });
    // The making cut carries the tier's per-transaction cap; capLoyaltyMaking enforces it across lines.
    if (Number(applied.mk) > 0) out[i].push({ t: 'mk', m: 'pct', v: Number(applied.mk), src: 'loyalty', cap: Number(applied.mkcap) || 0 });
  });
  return out;
}

/**
 * Hold loyalty's making cut within the tier cap for the WHOLE transaction. Called by the reprice
 * once it knows each line's making value (makingBases, indexed like lineDiscArr), before the lines
 * are resolved. Under the cap nothing changes. Over it, each loyalty making entry becomes a flat
 * rupee amount, all scaled by the same factor so their sum is the cap. Returns a NEW array.
 */
function capLoyaltyMaking(lineDiscArr, makingBases) {
  const hits = [];
  let raw = 0;
  let cap = 0;
  (lineDiscArr || []).forEach((entries, i) => (Array.isArray(entries) ? entries : []).forEach((e, j) => {
    if (!e || e.src !== 'loyalty' || String(e.t) !== 'mk' || String(e.m) !== 'pct') return;
    const making = Math.max(0, Number((makingBases || [])[i]) || 0);
    const rs = Math.min(making, making * Math.abs(Number(e.v) || 0) / 100);
    raw += rs;
    cap = Math.max(cap, Number(e.cap) || 0);
    hits.push([i, j, rs]);
  }));
  const scale = makingScale(raw, cap);
  if (scale === 1) return lineDiscArr;
  const out = lineDiscArr.map(x => (Array.isArray(x) ? [...x] : x));
  for (const [i, j, rs] of hits) out[i][j] = { ...out[i][j], m: 'flat', v: floor2(rs * scale) };
  return out;
}

/**
 * The referral reward stands alone (founder, 28 Nov 2026): on a bill carrying a referral entry, every
 * other per-line entry (campaign, manual, other) is left out of the price, and the referral's diamond
 * cut is held within its rupee cap for the whole bill. The other entries stay in custom.line_discounts,
 * so taking the referral off brings them straight back. diamondBases: each line's diamond value,
 * indexed like lineDiscArr. Returns a NEW array (or the same one when there is no referral entry).
 */
function capReferral(lineDiscArr, diamondBases) {
  const arr = Array.isArray(lineDiscArr) ? lineDiscArr : [];
  const has = arr.some(x => Array.isArray(x) && x.some(e => e && e.src === 'referral'));
  if (!has) return lineDiscArr;
  const out = arr.map(x => (Array.isArray(x) ? x.filter(e => e && e.src === 'referral').map(e => ({ ...e })) : x));
  let raw = 0;
  let cap = 0;
  const hits = [];
  out.forEach((entries, i) => (Array.isArray(entries) ? entries : []).forEach((e, j) => {
    if (String(e.t) !== 'dia' || String(e.m) !== 'pct') return;
    const dia = Math.max(0, Number((diamondBases || [])[i]) || 0);
    const rs = Math.min(dia, dia * Math.abs(Number(e.v) || 0) / 100);
    raw += rs;
    cap = Math.max(cap, Number(e.cap) || 0);
    hits.push([i, j, rs]);
  }));
  if (cap > 0 && raw > cap) {
    const scale = cap / raw;
    for (const [i, j, rs] of hits) out[i][j] = { ...out[i][j], m: 'flat', v: floor2(rs * scale) };
  }
  return out;
}

module.exports = {
  capReferral,
  GST_FACTOR,
  tierFor, sortedTiers, qualifyingMin,
  monthOf, istMonth, istDate, istMonthStartIso, occasionBonus,
  lineEligibility, computeLoyalty, onlineAmount,
  REFERRAL_TIER, computeReferral, pickBenefit,
  isExchangeLine, orderEarnValue, orderNumber, earnPoints,
  readApplied, otherDiscountOnDraft, withLoyaltyEntries, capLoyaltyMaking,
};
