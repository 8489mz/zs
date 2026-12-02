import assert from 'node:assert/strict';
import {
  readTypedCustomerCode,
  resolveEffectiveCustomerCode,
} from '../../src/modules/partners/helpers/customer-code.helper';
import { normalizeCustomerCode } from '../../src/modules/delivery-reps/services/van-common.util';

// INV-CUSTOMER-CODE-HONORED-ON-CREATE (supervisor-sweep bug 7, live trial
// emad 2026-12-02): a code typed on create ("CUST-TEST-99") must be stored
// and displayed verbatim — the old code dropped it on create, overwrote it
// with the generated C-<id>, and mangled it into C-<trailing digits> on
// every display ("CUST-TEST-99" -> "C-0099" in the routes table,
// "#C-3070" on the customers page). Only a missing/blank code falls back
// to the generated C-<id>.

assert.equal(readTypedCustomerCode({ customer_code: 'CUST-TEST-99' }), 'CUST-TEST-99');
assert.equal(readTypedCustomerCode({ code: '  #CUST-7 ' }), 'CUST-7');
assert.equal(readTypedCustomerCode({ customer_code: '   ' }), '');
assert.equal(readTypedCustomerCode({}), '');
assert.equal(readTypedCustomerCode(undefined), '');
assert.equal(readTypedCustomerCode({ customer_code: 42 }), '');

assert.equal(resolveEffectiveCustomerCode('CUST-TEST-99', 'C-3070'), 'CUST-TEST-99');
assert.equal(resolveEffectiveCustomerCode('', 'C-3070'), 'C-3070');

assert.equal(normalizeCustomerCode('CUST-TEST-99', 3070), 'CUST-TEST-99');
assert.equal(normalizeCustomerCode('#CUST-7', 3070), 'CUST-7');
assert.equal(normalizeCustomerCode('C-3070', 3070), 'C-3070');
assert.equal(normalizeCustomerCode(undefined, 3070), 'C-3070');
assert.equal(normalizeCustomerCode('', 3070), 'C-3070');

console.log('customer code honored checks passed');
