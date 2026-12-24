'use strict';

const express = require('express');

/**
 * The request body parsers every route sits behind.
 *
 * LARGE lists routes that carry their own parser with a higher limit. BOTH parsers here must skip
 * them: either one would refuse the upload at express's 100kb default, or hand the route a string.
 */
const LARGE = new Set(['/api/recon']);      // months of gateway exports; express.json({ limit: '25mb' }) on the route

function mountBodyParsers(app) {
  const json = express.json({ verify: (req, _res, buf) => { req.rawBody = buf.toString('utf8'); } });
  // Every body that is not JSON arrives as text — EXCEPT images. An image read here would hit the
  // 100 KB default limit (413 on any phone photo) and, below it, be consumed as a string before
  // /api/repairs/photo's own raw parser could read the bytes.
  const text = express.text({ type: (req) => !String(req.headers['content-type'] || '').toLowerCase().startsWith('image/') });
  for (const parse of [json, text]) app.use((req, res, next) => (LARGE.has(req.path) ? next() : parse(req, res, next)));
}

module.exports = { mountBodyParsers };
