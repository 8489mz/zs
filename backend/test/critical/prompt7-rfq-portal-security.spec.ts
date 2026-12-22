import 'reflect-metadata';
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
const read = (rel: string) => fs.readFileSync(path.join(__dirname, rel), 'utf8');
const has = (rel: string, needle: string, label: string) => assert.ok(read(rel).includes(needle), label);

import {
  hashCarrierToken,
  stripBidSecrets,
} from '../../src/modules/maritime-freight/maritime-rfq-carrier-token.helper';
function main(): void {
  assert.notEqual(hashCarrierToken('a'), hashCarrierToken('b'));
  assert.deepEqual(stripBidSecrets({ token: 'x', oceanFreight: 5 }), { oceanFreight: 5 });
  has(
    '../../src/modules/maritime-freight/maritime-freight-rfq-bids.service.ts',
    'maritime_rfq_carrier_tokens',
    'X10 per-carrier token',
  );
  has(
    '../../src/modules/maritime-freight/maritime-freight-public-portal.service.ts',
    'resolveCarrierToken',
    'X10 token identity',
  );
  has(
    '../../src/modules/maritime-freight/maritime-freight-public-portal.service.ts',
    'stripBidSecrets(dto)',
    'X10 raw strip',
  );
  has('../../src/modules/maritime-freight/maritime-customer-portal.controller.ts', 'HttpOnly', 'F4 cookie');
  const fe = read(
    '../../../frontend/src/features/maritime-freight/api/maritime-freight/maritime-freight-portal-api.ts',
  );
  assert.ok(!fe.includes("setItem('zs_freight_portal_token'"), 'F4 no localStorage token');
  console.log('prompt7-rfq-portal-security.spec: ok');
}
main();
