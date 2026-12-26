'use strict';
const assert = require('assert');
const crypto = require('crypto');
const { config } = require('./config');
const sb = require('./secretbox');

let n = 0;
const ok = (name, fn) => { fn(); n++; console.log(`  ✓ ${name}`); };
const KEY = crypto.randomBytes(32).toString('hex');

console.log('secretbox');
config.secrets = { fieldKey: '' };
config.adminApiSecret = 'test-admin-secret';

ok('with no key, plain text passes through and nothing changes', () => {
  assert.strictEqual(sb.hasKey(), false);
  assert.strictEqual(sb.decrypt('ea60316f-plain'), 'ea60316f-plain');
  assert.strictEqual(sb.decrypt(null), null);
  assert.throws(() => sb.encrypt('x'), /FIELD_ENCRYPTION_KEY/);
});
ok('encrypts and decrypts with the key; ciphertext hides the value', () => {
  config.secrets.fieldKey = KEY;
  const e = sb.encrypt('ea60316f-cb72-4f9f');
  assert.ok(e.startsWith('enc:v1:') && !e.includes('ea60316f'));
  assert.notStrictEqual(sb.encrypt('ea60316f-cb72-4f9f'), e); // fresh IV each time
  assert.strictEqual(sb.decrypt(e), 'ea60316f-cb72-4f9f');
  assert.strictEqual(sb.encrypt(e), e);                        // never double-encrypts
  assert.strictEqual(sb.decrypt('still-plain'), 'still-plain'); // mixed rows keep working
});
ok('a wrong key, a tampered value or a missing key fails closed', () => {
  const e = sb.encrypt('secret');
  config.secrets.fieldKey = crypto.randomBytes(32).toString('hex');
  assert.throws(() => sb.decrypt(e));
  config.secrets.fieldKey = KEY;
  assert.throws(() => sb.decrypt(e.slice(0, -2) + (e.endsWith('A') ? 'BB' : 'AA')));
  config.secrets.fieldKey = '';
  assert.throws(() => sb.decrypt(e), /not set/);
  config.secrets.fieldKey = KEY;
});
ok('describe never reveals a value', () => {
  assert.strictEqual(sb.describe(''), 'missing');
  assert.strictEqual(sb.describe('abc'), 'set (plain text)');
  assert.strictEqual(sb.describe(sb.encrypt('abc')), 'set (encrypted)');
});
ok('a signed request is accepted for its method and path within 5 minutes only', () => {
  const now = Date.now();
  const h = sb.signHeader('test-admin-secret', 'GET', '/api/test-db', now);
  const req = (header, method = 'GET', url = '/api/test-db?x=1') => ({ method, originalUrl: url, headers: { 'x-timanti-signature': header } });
  assert.strictEqual(sb.hasAdminSignature(req(h), now), true);
  assert.strictEqual(sb.hasAdminSignature(req(h, 'POST'), now), false);
  assert.strictEqual(sb.hasAdminSignature(req(h, 'GET', '/api/other'), now), false);
  assert.strictEqual(sb.hasAdminSignature(req(h), now + 6 * 60 * 1000), false);
  assert.strictEqual(sb.hasAdminSignature(req(sb.signHeader('wrong', 'GET', '/api/test-db', now)), now), false);
  assert.strictEqual(sb.hasAdminSignature(req(''), now), false);
  config.adminApiSecret = '';
  assert.strictEqual(sb.hasAdminSignature(req(h), now), false); // unconfigured = closed
  config.adminApiSecret = 'test-admin-secret';
});
console.log(`  ${n} passed`);
