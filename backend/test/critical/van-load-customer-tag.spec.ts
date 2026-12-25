import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(__dirname, '..', '..', '..');
const read = (p: string) => readFileSync(join(root, p), 'utf8');

const dto = read('backend/src/modules/delivery-reps/dto/submit-load-requisition.dto.ts');
assert.ok(dto.includes('customerId?: number'), 'DTO whitelists optional customerId');

const svc = read('backend/src/modules/delivery-reps/services/van-requisitions.service.ts');
assert.ok(svc.includes('LOAD_CUSTOMER_NOT_FOUND'), 'tagged customer validated in tenant');
assert.ok((svc.match(/customer_id: taggedCustomerId/g) || []).length >= 2, 'both insert paths store the tag');
assert.ok(
  svc.includes("sql<string>`coalesce(cust.name, '')`.as('customerName')"),
  'supervisor list shows customer name',
);

const mig = read('backend/src/database/migrations/2040000000385_van_load_requisition_customer_tag.ts');
assert.ok(mig.includes('ADD COLUMN IF NOT EXISTS customer_id'), 'migration adds nullable tag column');

const itin = read('backend/src/modules/delivery-reps/services/van-routes/van-routes-visits.slice.ts');
assert.ok(itin.includes('loadedCustomerLoad'), 'itinerary carries loaded customer-load badge data');
assert.ok(itin.includes("where('status', '=', 'dispatched')"), 'badge only after dispatch');

console.log('van load customer tag tests passed');
