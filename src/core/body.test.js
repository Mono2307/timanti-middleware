const assert = require('assert');
const express = require('express');
const { mountBodyParsers } = require('./body');

(async () => {
  const app = express();
  mountBodyParsers(app);
  app.post('/api/recon', express.json({ limit: '25mb' }), (req, res) => res.json({ n: req.body.files && req.body.files.length }));
  app.post('/hook', (req, res) => res.json({ body: req.body, raw: req.rawBody || null }));
  app.post('/photo', express.raw({ type: 'image/*', limit: '10mb' }), (req, res) => res.json({ bytes: Buffer.isBuffer(req.body) ? req.body.length : -1 }));
  const srv = app.listen(0);
  const send = async (p, body, type) => { const r = await fetch(`http://127.0.0.1:${srv.address().port}${p}`, { method: 'POST', headers: { 'content-type': type }, body }); return { status: r.status, body: r.ok ? await r.json() : null }; };
  const J = 'application/json';
  try {
    for (const kb of [1, 300, 5000]) assert.deepStrictEqual(await send('/api/recon', JSON.stringify({ files: ['x'.repeat(kb * 1024)] }), J), { status: 200, body: { n: 1 } });
    console.log('  ok  a recon upload reaches its route, small or large');
    assert.deepStrictEqual((await send('/hook', '{"a": 1}', J)).body, { body: { a: 1 }, raw: '{"a": 1}' });
    assert.strictEqual((await send('/hook', JSON.stringify({ a: 'x'.repeat(200000) }), J)).status, 413);
    console.log('  ok  other JSON is parsed, keeps its raw text for signatures, and keeps the 100kb limit');
    assert.strictEqual((await send('/hook', 'hello', 'text/plain')).body.body, 'hello');
    assert.strictEqual((await send('/photo', Buffer.alloc(300000), 'image/jpeg')).body.bytes, 300000);
    console.log('  ok  text arrives as text; images are left to their own route');
  } finally { srv.close(); }
})().catch(e => { console.error(e); process.exit(1); });
