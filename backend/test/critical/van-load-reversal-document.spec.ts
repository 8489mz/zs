/*
 * INV-VAN-LOAD-REVERSAL-DOCUMENT (revised 2026-12-28): vehicle
 * returns live in ONE place (مخزن السيارة والجرد) and auto-allocate
 * LIFO to load permits — the per-permit return button, dialog, API
 * client and backend endpoint are gone. Allocation behaviour itself
 * is pinned on the real service in van-vehicle-stock-admin.spec.ts.
 */
import { strict as assert } from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';

const ROOT = path.resolve(__dirname, '../../..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const modal = read('frontend/src/features/delivery-reps/components/van-load-requisitions/review-dispatch-modal.tsx');
assert.ok(!modal.includes('onReturnItem'), 'permit preview has no return action');
assert.ok(modal.includes('المصروف:'), 'permit line shows issued');
assert.ok(modal.includes('أُرجع:'), 'permit line shows returned');
assert.ok(modal.includes('المتبقي:'), 'permit line shows remaining');
assert.ok(
  !fs.existsSync(
    path.join(ROOT, 'frontend/src/features/delivery-reps/components/van-load-requisitions/return-load-item-dialog.tsx'),
  ),
  'return dialog deleted',
);
const controller = read('backend/src/modules/delivery-reps/van-sales-admin.controller.ts');
assert.ok(!controller.includes('return-item'), 'per-permit return endpoint removed');
const helper = read('backend/src/modules/delivery-reps/services/van-load-return-allocation.helper.ts');
assert.ok(helper.includes("orderBy('id', 'desc')"), 'LIFO: latest permit first');
const invariants = read('ARCHITECTURE_INVARIANTS.md');
assert.equal(invariants.split('INV-VAN-LOAD-REVERSAL-DOCUMENT').length - 1, 1);
console.log('van-load-reversal-document: all cases passed');
