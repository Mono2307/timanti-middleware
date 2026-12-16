// Delivery challan admin action — what must be in place before a number is drawn.

const assert = require('assert');
const { missingForMake, STORES, isDemo } = require('./rules');

const addr = { name: 'A Customer', line: '1 Road, Pune, MH', province: 'MH' };
const base = { origin: 'KA-HSR', deliveryCode: 'MH-HQ', shipOutside: false, address: null, productLines: 1 };
let n = 0;
const ok = (name, fn) => { fn(); n++; console.log('  ok  ' + name); };

ok('the template knows exactly two stores', () => assert.deepStrictEqual(Object.keys(STORES).sort(), ['KA-HSR', 'MH-HQ']));
ok('store to store with everything set', () => assert.deepStrictEqual(missingForMake(base), []));
ok('no From store blocks it', () => assert.strictEqual(missingForMake({ ...base, origin: '' }).length, 1));
ok('an unknown From store blocks it (KAHSR would draw from a different counter)', () =>
  assert.match(missingForMake({ ...base, origin: 'KAHSR' })[0], /not KA-HSR or MH-HQ/));
ok('no destination blocks it', () => assert.deepStrictEqual(missingForMake({ ...base, deliveryCode: '' }), ['the destination store']));
ok('a store cannot send to itself', () => assert.match(missingForMake({ ...base, deliveryCode: 'KA-HSR' })[0], /different/));
ok('ship outside needs a customer address', () => assert.match(missingForMake({ ...base, shipOutside: true })[0], /customer/));
ok('ship outside ignores the destination store', () =>
  assert.deepStrictEqual(missingForMake({ ...base, shipOutside: true, deliveryCode: '', address: addr }), []));
ok('an empty draft blocks it', () => assert.match(missingForMake({ ...base, productLines: 0 })[0], /product line/));

ok('the demo store KA-TEST can send', () => assert.deepStrictEqual(missingForMake({ ...base, origin: 'KA-TEST' }), []));
ok('the demo store can never receive', () => assert.deepStrictEqual(missingForMake({ ...base, deliveryCode: 'KA-TEST' }), ['the destination store']));
ok('the demo store is not a real store', () => { assert.ok(isDemo('KA-TEST')); assert.ok(!STORES['KA-TEST']); assert.ok(!isDemo('KA-HSR')); });

console.log(`challan: ${n} passed`);

// ── B2B sale (same form, tax invoice) ──
const { gstinProblem, customerSaleSigns, docOfType, DOCS } = require('./rules');
const out = { ...base, kind: 'b2b', shipOutside: true, deliveryCode: '', address: addr };
ok('our own two GSTINs pass, whatever the case or spacing', () => {
  assert.strictEqual(gstinProblem('27ABBCA3309B1ZB', ['MH']), '');
  assert.strictEqual(gstinProblem(' 29abbca3309b1z7 ', ['KA']), '');
});
ok('a mistyped GSTIN is caught by its check digit', () => assert.match(gstinProblem('27ABBCA3390B1ZB', ['MH']), /check digit/));
ok('a short GSTIN is refused', () => assert.match(gstinProblem('27ABBCA3309B1', ['MH']), /15-character/));
ok('a GSTIN from another state than the address is refused', () => assert.match(gstinProblem('29ABBCA3309B1Z7', ['MH']), /same state/));
ok('the billing state is enough when goods ship elsewhere', () => assert.strictEqual(gstinProblem('29ABBCA3309B1Z7', ['MH', 'KA']), ''));
ok('B2B to an outside buyer needs the GSTIN', () => assert.deepStrictEqual(missingForMake(out), ["the buyer's GSTIN"]));
ok('B2B to an outside buyer with a good GSTIN', () => assert.deepStrictEqual(missingForMake({ ...out, gstin: '27ABBCA3309B1ZB' }), []));
ok('a challan to a customer still needs no GSTIN', () => assert.deepStrictEqual(missingForMake({ ...out, kind: 'challan' }), []));
ok('B2B store to store needs no GSTIN typed', () => assert.deepStrictEqual(missingForMake({ ...base, kind: 'b2b' }), []));
ok('a clean new draft shows no customer sale', () =>
  assert.deepStrictEqual(customerSaleSigns(['state:KA-HSR', 'dc-issued'], { state_code: 'KA-HSR', amount_paid: '0', amount_to_be_collected: '5000' }), []));
ok('payments, vouchers, repairs and plans mark a customer sale', () => {
  assert.strictEqual(customerSaleSigns([], { installment_1_value: '5000' }).length, 1);
  assert.strictEqual(customerSaleSigns(['vch-num:VCH27-KAHSR-0001'], {}).length, 1);
  assert.strictEqual(customerSaleSigns(['repair-intake'], {}).length, 1);
  assert.strictEqual(customerSaleSigns(['buy-plan', 'savings-plan'], {}).length, 2);
});
ok('each document maps to its own number series', () => {
  assert.strictEqual(docOfType('b2b'), DOCS.b2b); assert.strictEqual(docOfType('delivery_challan'), DOCS.challan);
});
console.log(`challan + B2B: ${n} passed`);
