/*
 * INV-SALE-CANCEL-PASSWORD (2026-12-28, owner: invoice cancel dialog
 * asked only a reason — admin cancelled with no password): cancel,
 * edit and payment-adjustment of a posted sale require supervisor
 * password/PIN server-side for EVERY actor, admin included; the
 * frontend always shows the password field and always sends it.
 * Source pins: the admin exemption must never return.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(__dirname, '..', '..', '..');
const read = (p: string) => readFileSync(join(root, p), 'utf8');

const cancel = read('backend/src/modules/sales/services/sales-edit-and-cancel/cancel-sale.service.ts');
const update = read('backend/src/modules/sales/services/sales-edit-and-cancel/update-sale.service.ts');
const adjust = read('backend/src/modules/sales/services/sales-edit-and-cancel/adjust-sale-payments.service.ts');
for (const [name, src] of [
  ['cancel', cancel],
  ['update', update],
  ['adjust', adjust],
] as const) {
  assert.ok(!src.includes('if (!isAdmin || managerPin)'), `${name}: admin exemption returned`);
  assert.ok(!src.includes('!isAdmin && !managerPin'), `${name}: admin may skip password`);
  assert.ok(src.includes('authorizeDiscountOverride(managerPin'), `${name}: password verified server-side`);
}
assert.ok(cancel.includes('approvedByName: cancelApproval.authorizedByName'), 'cancel audit names real approver');

const workspace = read('frontend/src/features/sales/components/SalesWorkspace.tsx');
assert.ok(
  workspace.includes('managerPinRequired\n') || workspace.includes('managerPinRequired '),
  'cancel dialog always requires password',
);
assert.ok(!workspace.includes('managerPinRequired={!isAdminUser}'), 'cancel dialog admin exemption returned');
const edit = read('frontend/src/features/sales/components/SaleEditDialog.tsx');
assert.ok(!edit.includes("managerPin: isAdminUser ? ''"), 'edit dialog must send password for admin too');

const adminModal = read('frontend/src/features/delivery-reps/components/AdminSettleTripModal.tsx');
assert.ok(adminModal.includes('setUnloadRemaining(false)'), 'admin settle defaults keep goods');
assert.ok(adminModal.includes('setNightStockApproved(true)'), 'admin settle defaults night-stock tick');
const repSettle = read('frontend/src/features/delivery-reps/pages/van-sales-mobile/useVanSettle.tsx');
assert.ok(repSettle.includes('useState<boolean>(false)'), 'rep settle defaults keep goods');

const vehicle = read('backend/src/modules/delivery-reps/services/van-vehicle-stock-admin.service.ts');
assert.ok(!vehicle.includes('VAN_OPEN_TRIP_RETURN_REFUSED'), 'vehicle return anytime, incl mid-trip');
assert.ok(vehicle.includes('loaded_amount'), 'mid-trip return reduces loaded amount');
const shortageCase = read(
  'backend/src/modules/delivery-reps/services/van-rep-financial-ledger/van-shortage-case.service.ts',
);
assert.ok(!shortageCase.includes('vt.settled_at'), 'van_sales_trips has no settled_at column');
assert.ok(shortageCase.includes("'vt.closed_at as settledAt'"), 'shortage case reads trip closed_at as settledAt');
console.log('sale-cancel-password: all cases passed');
