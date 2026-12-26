'use strict';

/**
 * Every environment variable the middleware reads, in one place.
 *
 * Before this file, `process.env` was consulted from ~35 scattered call sites, so the only way
 * to know what the service needed was to grep for it — and a missing Fly secret surfaced as a
 * confusing runtime error deep in a handler rather than at boot.
 *
 * Rules:
 *   - Modules import from here; they do not read process.env directly.
 *   - Parsing and defaults happen HERE, once, so every consumer sees the same value.
 *   - Booleans go through flagOn() so "True", "1", "yes" and " on " all behave.
 *
 * `docs/ENVIRONMENT.md` is generated from the comments below — keep them accurate.
 */

/** Lenient boolean parse: True/TRUE/1/yes/on (any casing, surrounding space ok) → true. */
const flagOn = (v) => ['true', '1', 'yes', 'on'].includes(String(v || '').trim().toLowerCase());

/** Strict boolean parse, kept separate because the AUTO_* flags have always been exact-match. */
const isTrue = (v) => v === 'true';

const config = {
  // ── Runtime ────────────────────────────────────────────────────────────────
  port:            process.env.PORT || 8080,
  /** Public base URL of this service; used to build links inside emails and Shopify tags. */
  serverUrl:       process.env.SERVER_URL || process.env.MIDDLEWARE_BASE_URL || '',

  // ── Shopify ────────────────────────────────────────────────────────────────
  shopify: {
    /** e.g. https://timanti.myshopify.com — no trailing slash. */
    storeUrl:      process.env.SHOPIFY_STORE_URL,
    /** Fallback only. The live token is fetched at runtime from Supabase — see core/shopify.js. */
    accessToken:   process.env.SHOPIFY_ACCESS_TOKEN,
    clientId:      process.env.SHOPIFY_CLIENT_ID,
    clientSecret:  process.env.SHOPIFY_CLIENT_SECRET,
    webhookSecret: process.env.SHOPIFY_WEBHOOK_SECRET,
  },

  // ── Supabase (config table, ledgers, serial counters) ──────────────────────
  supabase: {
    url:           process.env.SUPABASE_URL,
    serviceKey:    process.env.SUPABASE_SERVICE_KEY,
  },

  // ── Pine Labs card terminals ───────────────────────────────────────────────
  pine: {
    /** 'production' selects PINE_LABS_API_URL; anything else uses the UAT host. */
    mode:          process.env.PINE_PAYMENT_MODE,
    apiUrl:        process.env.PINE_LABS_API_URL,
    uatApiUrl:     process.env.PINE_LABS_UAT_API_URL,
    securityToken: process.env.PINE_LABS_SECURITY_TOKEN,
  },

  // ── Gokwik payment links ───────────────────────────────────────────────────
  gokwik: {
    baseUrl:       process.env.GOKWIK_BASE_URL,
    appId:         process.env.GOKWIK_APP_ID,
    appSecret:     process.env.GOKWIK_APP_SECRET,
    /** Buy-plan refunds of money paid over the price, to the customer's GoKwik link payments
     *  (buy-plan/refund.js). Off until GoKwik confirm how a payment-link payment is refunded. */
    refundsOn:     process.env.BUY_PLAN_REFUNDS === 'on',
  },

  // ── Outbound comms ─────────────────────────────────────────────────────────
  email: {
    resendApiKey:  process.env.RESEND_API_KEY,
    hq:            process.env.HQ_EMAIL,
    hqCc:          process.env.HQ_CC_EMAIL,
    /** Second standing HQ Cc. Treated exactly like hqCc everywhere it is used. Both spellings
     *  are accepted so a secret named either way is picked up rather than silently ignored. */
    hqCc2:         process.env.HQ_CC_EMAIL_2 || process.env.HQ_CC_EMAIL2,
    store:         process.env.STORE_EMAIL,
    /** Monthly CAD-advance digest recipient. Falls back to HQ, then the store, so the alert always
     *  lands somewhere rather than being silently dropped when the var is unset. */
    accounts:      process.env.ACCOUNTS_EMAIL || process.env.HQ_EMAIL || process.env.STORE_EMAIL,
    /** Credit-note email is gated so it can be dark-launched. */
    cnEnabled:     flagOn(process.env.CN_EMAIL_ENABLED),
  },
  smsApiKey:       process.env.FAST2SMS_API_KEY,

  // ── Google Apps Script web apps (sheet integrations) ───────────────────────
  appsScript: {
    /** PO Ops sheet. */
    poOps:         process.env.APPS_SCRIPT_URL,
    /** Exchange / credit-note sheet — a different script and sheet. */
    exchange:      process.env.EXCHANGE_APPS_SCRIPT_URL,
    poQueue:       process.env.PO_QUEUE_SCRIPT_URL,
    /** Buy-plan tracker sheet (services/buy-plan-sheet), and the secret its script checks. */
    buyPlan:       process.env.BUY_PLAN_SHEET_URL,
    buyPlanSecret: process.env.BUY_PLAN_SHEET_SECRET,
  },

  // ── Serialization feature flags — wire one document type at a time ─────────
  serial: {
    customerOrder: flagOn(process.env.SERIAL_CUSTOMER_ORDER),
    repair:        flagOn(process.env.SERIAL_REPAIR),
    memoTransfer:  flagOn(process.env.SERIAL_MEMO_TRANSFER),
    po:            flagOn(process.env.SERIAL_PO),
    /**
     * Customer-order serials only mint for orders created on/after this instant (IST), so
     * July and earlier are never retro-numbered.
     */
    customerOrderStart: process.env.SERIAL_CUSTOMER_ORDER_START || '2026-08-01T00:00:00+05:30',
  },

  // ── Automation switches ────────────────────────────────────────────────────
  // Deliberately strict === 'true': these trigger money movement and customer email, so a
  // typo must fail closed rather than accidentally enable a flow.
  auto: {
    pushToTerminal:     isTrue(process.env.AUTO_PUSH_TO_TERMINAL),
    convertDraftToOrder:isTrue(process.env.AUTO_CONVERT_DRAFT_TO_ORDER),
    sendDraftInvoice:   isTrue(process.env.AUTO_SEND_DRAFT_INVOICE),
    sendDepositEmail:   isTrue(process.env.AUTO_SEND_DEPOSIT_EMAIL),
  },

  // ── Staff catalog lookbook ─────────────────────────────────────────────────
  lookbook: {
    /** Shared password for the shop-floor lookbook page. Unset ⇒ the page 503s; it never opens. */
    password:      process.env.LOOKBOOK_PASSWORD,
    /** HMAC key for the lookbook session cookie. Rotating it signs every device out. */
    sessionSecret: process.env.LOOKBOOK_SESSION_SECRET,
    /** How long a signed-in shop-floor device stays signed in. */
    sessionDays:   Number(process.env.LOOKBOOK_SESSION_DAYS || 30),
    /**
     * IST hours at which the catalog snapshot is rebuilt, comma separated. The gold-rate reprice
     * runs at 13:00 and 18:00 IST, so these sit an hour after each: building DURING a reprice
     * would capture half-updated prices. (The PDP no longer depends on this for its breakup: it
     * reads price, stock and breakup live on open - see lookbook/live.js.)
     */
    rebuildHours:  String(process.env.LOOKBOOK_REBUILD_HOURS || '14,19'),
    /**
     * Shopify customer id that "Create draft order" drafts are created against. Unset: the
     * "Lookbook Walk-in" placeholder is found by tag, or created once (see lookbook/draft.js).
     */
    draftCustomerId: process.env.LOOKBOOK_DRAFT_CUSTOMER_ID || null,
  },

  // ── Savings plan (src/modules/payments/savings-plan) ──────────────────────
  savingsPlan: {
    /**
     * Master switch: the savings-plan routes and its sweep. OFF unless set, so a deploy before the
     * Supabase tables exist (savings-plan/migration.sql) does nothing.
     */
    enabled:       flagOn(process.env.SAVINGS_PLAN_ENABLED),
    /** The store WhatsApp the customer emails link to (early redemption, questions). Digits, country code first. */
    whatsapp:      String(process.env.SAVINGS_WHATSAPP || '917710968305').replace(/[^0-9]/g, ''),
  },

  // ── Loyalty programme (src/modules/loyalty) ───────────────────────────────
  loyalty: {
    /**
     * Master switch for the whole loyalty module: earning on order webhooks, the draft step, the
     * storefront proxy and the daily sweep. OFF unless set, so a deploy before the Supabase tables
     * exist does nothing. The business switch (tiers, percentages, programme on/off) is the shop
     * metafield loyalty.program_config, not this.
     */
    enabled:       flagOn(process.env.LOYALTY_ENABLED),
    /**
     * Secrets that may sign storefront app-proxy requests (/apps/loyalty/*). Shopify signs those
     * with the client secret of the app that owns the proxy — the Metafield Manager app — so this
     * reuses MFM_CLIENT_SECRET (comma-separated, any one may match) and SHOPIFY_CLIENT_SECRET.
     */
    proxySecrets:  [
      ...String(process.env.MFM_CLIENT_SECRET || '').split(',').map(s => s.trim()),
      process.env.SHOPIFY_CLIENT_SECRET,
    ].filter(Boolean),
    /** Client id of the Metafield Manager app, for verifying the staff panel's session token. */
    mfmClientId:   process.env.MFM_CLIENT_ID || '3c0a0f5a2127842e19391c5b20ec49a0',
  },

  /**
   * Shared operator secret for maintenance endpoints. Read directly from process.env by
   * serialization/routes.js since before this file existed; surfaced here so new code has one
   * place to find it and docs/ENVIRONMENT.md can stop omitting it.
   */
  adminApiSecret:  process.env.ADMIN_API_SECRET,

  /**
   * Field encryption (src/core/secretbox.js). FIELD_ENCRYPTION_KEY: 32 random bytes as 64 hex chars
   * (or base64). Encrypts the Pine terminal security tokens in `stores`. Unset = plain-text rows
   * keep working exactly as before; encrypted rows need it. Never rotate it without decrypting first.
   */
  secrets: {
    fieldKey: process.env.FIELD_ENCRYPTION_KEY,
  },

  /**
   * Narrow secret for the two endpoints a Google Sheet calls directly (/api/serial/manual-mint and
   * /api/serial/manual-void, which number hand-raised challans and B2B invoices).
   *
   * Separate from adminApiSecret ON PURPOSE: this value has to sit in the Script Properties of a
   * spreadsheet every store staffer can open, and the admin secret also unlocks /api/serial/clear
   * and /api/serial/counter. Leaking this one costs a challan number; leaking that one costs the
   * GST series.
   */
  sheetApiSecret:  process.env.SHEET_API_SECRET,

  // ── Misc integrations ──────────────────────────────────────────────────────
  typeformWebhookSecret:   process.env.TYPEFORM_WEBHOOK_SECRET,
  priceUpdateWebhookSecret:process.env.PRICE_UPDATE_WEBHOOK_SECRET,
  catalogueUrl:            process.env.CATALOGUE_URL,
  storeMapUrl:             process.env.STORE_MAP_URL,
  sequelTrackingBase:      process.env.SEQUEL_TRACKING_BASE,
};

/**
 * Fail fast on the handful of variables without which nothing works at all.
 * Everything else degrades to a disabled feature, which is the correct behaviour.
 */
function assertRequired() {
  const missing = [];
  if (!config.supabase.url)        missing.push('SUPABASE_URL');
  if (!config.supabase.serviceKey) missing.push('SUPABASE_SERVICE_KEY');
  if (!config.shopify.storeUrl)    missing.push('SHOPIFY_STORE_URL');
  if (missing.length) {
    throw new Error(`Missing required environment variable(s): ${missing.join(', ')}`);
  }
}

module.exports = { config, flagOn, isTrue, assertRequired };
