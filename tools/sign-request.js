#!/usr/bin/env node
'use strict';
/**
 * Make a signed admin request header (src/core/secretbox.js). The secret never leaves this machine.
 *
 *   ADMIN_API_SECRET=... node tools/sign-request.js GET /api/test-db
 *   ADMIN_API_SECRET=... node tools/sign-request.js POST /api/admin/pine/encrypt-tokens
 *
 * Prints a ready curl command. The header is valid for 5 minutes, for that method and path only.
 */
const crypto = require('crypto');
const [method = 'GET', path = '/api/test-db', base = 'https://timanti-middleware.fly.dev'] = process.argv.slice(2);
const secret = process.env.ADMIN_API_SECRET;
if (!secret) { console.error('Set ADMIN_API_SECRET in this shell first.'); process.exit(1); }
const t = Math.floor(Date.now() / 1000);
const p = path.split('?')[0];
const v1 = crypto.createHmac('sha256', secret).update(`${t}.${method.toUpperCase()}.${p}`).digest('hex');
console.log(`curl -s -X ${method.toUpperCase()} -H "x-timanti-signature: t=${t},v1=${v1}" "${base}${path}"`);
