'use strict';

/**
 * Secret box — field encryption and request signatures, kept inside the middleware.
 *
 * WHY (founder, 2026-12-26): the Pine Labs terminal security tokens sat in plain text in the
 * `stores` table and were printed by the unauthenticated /api/test-db. The fix must not change how
 * payments flow. So:
 *
 *   ENCRYPTION AT REST. encrypt() turns a value into `enc:v1:<iv>.<tag>.<ciphertext>` (AES-256-GCM,
 *   base64url). decrypt() returns anything WITHOUT that prefix unchanged — a row still in plain text
 *   keeps working exactly as before. That is what makes the rollout safe: deploy first (nothing
 *   changes), set FIELD_ENCRYPTION_KEY, then encrypt the rows (POST /api/admin/pine/encrypt-tokens).
 *   The key lives only in a Fly secret; the database alone no longer gives up a usable token.
 *
 *   SIGNED ADMIN REQUESTS. hasAdminSignature() accepts
 *     x-timanti-signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<METHOD>.<path>">
 *   keyed with ADMIN_API_SECRET, within ±5 minutes. The secret itself never travels, and a captured
 *   header is useless after five minutes or on another path. tools/sign-request.js makes the header.
 *
 * FAILS CLOSED: an `enc:v1:` value with no key (or the wrong key) throws — it never falls back to
 * sending garbage to Pine, and the Pine code then uses its account-wide token as it always has.
 */

const crypto = require('crypto');
const { config } = require('./config');

const PREFIX = 'enc:v1:';
const SKEW_SECONDS = 300;

/** 32-byte key from FIELD_ENCRYPTION_KEY: 64 hex chars or base64 of 32 bytes. null when unset/invalid. */
function key() {
  const raw = String(config.secrets?.fieldKey || '').trim();
  if (!raw) return null;
  const buf = /^[0-9a-f]{64}$/i.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
  return buf.length === 32 ? buf : null;
}

const isEncrypted = (v) => typeof v === 'string' && v.startsWith(PREFIX);
const hasKey = () => key() !== null;

function encrypt(plain) {
  if (plain === null || plain === undefined || plain === '') return plain;
  if (isEncrypted(plain)) return plain;
  const k = key();
  if (!k) throw new Error('FIELD_ENCRYPTION_KEY is not set (or is not 32 bytes)');
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', k, iv);
  const ct = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return `${PREFIX}${iv.toString('base64url')}.${c.getAuthTag().toString('base64url')}.${ct.toString('base64url')}`;
}

function decrypt(value) {
  if (!isEncrypted(value)) return value;               // plain text: unchanged, as before
  const k = key();
  if (!k) throw new Error('encrypted value but FIELD_ENCRYPTION_KEY is not set');
  const [iv, tag, ct] = value.slice(PREFIX.length).split('.');
  const d = crypto.createDecipheriv('aes-256-gcm', k, Buffer.from(iv, 'base64url'));
  d.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([d.update(Buffer.from(ct, 'base64url')), d.final()]).toString('utf8');
}

/** How a secret field looks from outside: never its value. */
const describe = (v) => (!v ? 'missing' : isEncrypted(v) ? 'set (encrypted)' : 'set (plain text)');

// ── Signatures ───────────────────────────────────────────────────────────────

function signature(secret, t, method, path) {
  return crypto.createHmac('sha256', String(secret)).update(`${t}.${String(method).toUpperCase()}.${path}`).digest('hex');
}

/** Header value for a request, e.g. for curl. */
function signHeader(secret, method, path, now = Date.now()) {
  const t = Math.floor(now / 1000);
  return `t=${t},v1=${signature(secret, t, method, path)}`;
}

function hasAdminSignature(req, now = Date.now()) {
  const secret = config.adminApiSecret;
  if (!secret) return false;
  const h = String((req.headers || {})['x-timanti-signature'] || '');
  const parts = Object.fromEntries(h.split(',').map(p => p.trim().split('=')).filter(p => p.length === 2));
  const t = Number(parts.t);
  if (!Number.isFinite(t) || !/^[0-9a-f]{64}$/i.test(parts.v1 || '')) return false;
  if (Math.abs(now / 1000 - t) > SKEW_SECONDS) return false;
  const path = String(req.originalUrl || req.url || req.path || '').split('?')[0];
  const want = Buffer.from(signature(secret, t, req.method || 'GET', path), 'hex');
  const got = Buffer.from(parts.v1, 'hex');
  return want.length === got.length && crypto.timingSafeEqual(want, got);
}

module.exports = { encrypt, decrypt, isEncrypted, hasKey, describe, signHeader, hasAdminSignature, PREFIX };
