// The real challan / B2B pricing function, lifted out of server.js (which cannot be required without
// starting the server). Guards the one rule that differs between the two documents: GST.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const src = fs.readFileSync(path.join(__dirname, '../../../server.js'), 'utf8').replace(/\r\n/g, '\n');
const start = src.indexOf('async function computeChallanReprice(');
const end = src.indexOf('\n}\n', start) + 3;
assert.ok(start > 0 && end > start, 'computeChallanReprice not found in server.js');
const compute = new Function('isExcLine', 'fetchItemMeta', 'DISCOUNT_SPLIT_PROPS', `${src.slice(start, end)}; return computeChallanReprice;`)(
  () => false, async () => ({ varMf: {} }), ['Diamond Discount']);

const P = (o) => Object.entries(o).map(([name, value]) => ({ name, value }));
const props = (li) => Object.fromEntries(li.properties.map(p => [p.name, p.value]));
// Gold 60,000 + making 20,000 in full, diamond 40,000 at half = 1,00,000.
const item = { id: 1, title: 'Ring', quantity: 1, price: '123600', variant_id: 7, properties: P({ Gold: 'Rs60000', Diamond: 'Rs40000', Making: 'Rs20000', 'Gross Value': 'Rs123600', GST: 'Rs3600' }) };
let n = 0;
const at = async (name, fn) => { await fn(); n++; console.log('  ok  ' + name); };

(async () => {
  await at('challan: 1,00,000 with no tax anywhere', async () => {
    const { allLineItems: [li] } = await compute({ line_items: [item] }, 't');
    assert.strictEqual(li.price, '100000.00'); assert.strictEqual(props(li).GST, undefined); assert.strictEqual(props(li)['Gross Value'], 'Rs100000.00');
  });
  await at('B2B: the same 1,00,000 plus 3,000 GST', async () => {
    const { allLineItems: [li], preview } = await compute({ line_items: [item] }, 't', { gst: true });
    const p = props(li);
    assert.strictEqual(li.price, '103000.00'); assert.strictEqual(p['Taxable Value'], 'Rs100000.00');
    assert.strictEqual(p.GST, 'Rs3000.00'); assert.strictEqual(p['Gross Value'], 'Rs103000.00'); assert.strictEqual(preview[0].challan, 100000);
  });
  await at('B2B: a discount comes off before GST', async () => {
    const { allLineItems: [li] } = await compute({ line_items: [item], applied_discount: { amount: '10000' } }, 't', { gst: true });
    assert.strictEqual(li.price, '92700.00'); assert.strictEqual(props(li)['Taxable Value'], 'Rs90000.00');
  });
  await at('B2B: repricing an already priced line gives the same figures', async () => {
    const first = await compute({ line_items: [item] }, 't', { gst: true });
    const again = await compute({ line_items: [{ ...item, ...first.allLineItems[0] }] }, 't', { gst: true });
    assert.strictEqual(again.allLineItems[0].price, '103000.00');
  });
  console.log(`challan pricing: ${n} passed`);
})().catch((e) => { console.error(e); process.exit(1); });
