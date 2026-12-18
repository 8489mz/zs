// eslint-disable-next-line @typescript-eslint/ban-ts-comment -- plain Node ESM spec, see header.
// @ts-nocheck
/*
 * Rejected requisition preview shows zero approved qty
 * (INV-VAN-LOAD-REQUISITION-REJECTED-APPROVED-QTY-ZERO).
 *
 * Live emad trial 2026-12-07/08: opening the preview of a rejected
 * load requisition showed "المعتمد للصرف: 1 كرتونة" and a footer of
 * "1 وحدة". The backend seeds approved_items from the requested
 * items at submit and reject never clears them, so the preview fell
 * back to approvedItems (which equal the requested items) and
 * rendered the requested qty as approved. A rejected requisition
 * approves nothing: openReviewModal zeroes the approved side of
 * every review line (qty, cartons, pieces and the approved packing
 * text) when the requisition status is 'rejected', and the footer
 * total follows because it sums the review lines. Pending previews
 * are untouched (the approved qty stays the supervisor's editable
 * draft) and dispatched previews keep the real approved qty. The
 * stored approved_items are left as-is (audit record); only the
 * preview zeroes the display.
 *
 * This spec pins the real path and the wiring:
 *  1. the hook: the zeroing is keyed on status === 'rejected' only,
 *     it zeroes qty, cartons and pieces and clears the approved
 *     packing text, and nothing in the hook keys a zeroing on
 *     dispatched. The modal footer sums the review lines.
 *  2. the backend truth: submit seeds approved_items from the
 *     requested items (both insert sites), and reject sets status
 *     'rejected' without touching approved_items.
 *  3. the invariant entry exists exactly once, and the guard tail
 *     (moved by this package) holds the new INV exactly once.
 *  4. wiring: this spec is present in both critical lists (presence
 *     only — no hand-written count and no last-entry pin, so a later
 *     package cannot turn this guard red by appending). The spec is
 *     inserted just before rep-product-edit-gate-f12.spec.ts, which
 *     stays the last entry.
 *  5. stale sweep: no critical spec may still pin the old guard INV
 *     in a guard.match assertion.
 *
 * The render itself is pinned by the vitest spec in
 * frontend/src/features/delivery-reps/components/VanLoadRequisitionsAdminTab.spec.tsx
 * (rejected REQ-261203-0005 shows 0 approved and a 0 footer total
 * with the requested column intact, dispatched REQ-261203-0001 keeps
 * its real approved qty, pending keeps its draft).
 *
 * Run with plain Node from backend/:
 *   node test/critical/requisition-rejected-approved-qty-zero.spec.ts
 */
import assert from 'node:assert/strict';
import { GUARD_TAIL_INV } from '../pins.ts';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const read = (path: string) => readFileSync(resolve(__dirname, path), 'utf8');

const NEW_INV = 'INV-VAN-LOAD-REQUISITION-REJECTED-APPROVED-QTY-ZERO';
const NEW_SPEC = 'requisition-rejected-approved-qty-zero.spec.ts';
// This package moves the guard tail to the new INV.

async function main(): Promise<void> {
  // 1) The hook zeroes the approved side for rejected only.
  const hook = read(
    '../../../frontend/src/features/delivery-reps/components/van-load-requisitions/use-admin-requisition-review.ts',
  );
  assert.ok(hook.includes("req.status === 'rejected'"), 'the review opener must gate on status === rejected');
  const openStart = hook.indexOf('const openReviewModal');
  const openEnd = hook.indexOf('const handleUpdateLineApprovedQty');
  assert.ok(openStart >= 0 && openEnd > openStart, 'openReviewModal must be findable in the hook');
  const openBody = hook.slice(openStart, openEnd);
  assert.ok(openBody.includes('approvedQty: isRejected ? 0 : appQty'), 'a rejected line must show approved qty 0');
  assert.ok(
    openBody.includes('approvedCartons: isRejected ? 0 : appCartons'),
    'a rejected line must show approved cartons 0',
  );
  assert.ok(
    openBody.includes('approvedPieces: isRejected ? 0 : appPieces'),
    'a rejected line must show approved pieces 0',
  );
  assert.ok(
    openBody.includes('packingText: isRejected ? undefined : it.packingText'),
    'a rejected line must not keep the approved packing text',
  );
  const zeroCount = (openBody.match(/isRejected \? 0/g) || []).length;
  assert.equal(zeroCount, 3, 'exactly the three approved qty fields are zeroed for rejected');
  assert.ok(!hook.includes("=== 'dispatched'"), 'nothing in the hook may key a zeroing on dispatched');
  // The footer total follows the zeroed lines because it sums them.
  const modal = read(
    '../../../frontend/src/features/delivery-reps/components/van-load-requisitions/review-dispatch-modal.tsx',
  );
  assert.ok(
    modal.includes('reviewLines.reduce((acc, l) => acc + (l.approvedQty || 0), 0)'),
    'the footer total must sum the review lines approved qty',
  );

  // 2) The backend truth behind the preview: submit seeds
  // approved_items from the requested items, and reject never
  // clears them — that is why the preview must zero them itself.
  const service = read('../../../backend/src/modules/delivery-reps/services/van-requisitions.service.ts');
  assert.ok(
    service.includes('approved_items: JSON.stringify(payload.items.map((it) => ({ ...it, sourceWarehouseId })))'),
    'submit must seed approved_items from the requested items (single-warehouse path)',
  );
  assert.ok(
    service.includes('approved_items: JSON.stringify(groupItems)'),
    'submit must seed approved_items from the requested items (per-warehouse path)',
  );
  const rejectStart = service.indexOf('async rejectLoadRequisition(');
  const rejectEnd = service.indexOf('async deleteLoadRequisition(', rejectStart);
  assert.ok(rejectStart >= 0 && rejectEnd > rejectStart, 'rejectLoadRequisition must be findable in the service');
  const rejectBody = service.slice(rejectStart, rejectEnd);
  assert.ok(rejectBody.includes("status: 'rejected'"), 'reject must set status rejected');
  assert.ok(
    !rejectBody.includes('approved_items'),
    'reject must not touch approved_items (the stored record stays as-is)',
  );

  // 3) The invariant entry exists exactly once, and the guard tail
  // holds the new INV exactly once.
  const invariants = read('../../../ARCHITECTURE_INVARIANTS.md');
  const invCount = (invariants.match(new RegExp(NEW_INV, 'g')) || []).length;
  assert.equal(invCount, 1, `${NEW_INV} must appear exactly once in ARCHITECTURE_INVARIANTS.md`);
  const guard = read('../../../backend/test/critical/architecture-guard.spec.ts');
  const guardCount = (invariants.match(new RegExp(GUARD_TAIL_INV, 'g')) || []).length;
  assert.ok(guard.includes('GUARD_TAIL_INV'), 'architecture-guard.spec.ts must take the guard tail from pins');
  assert.equal(guardCount, 1, 'architecture-guard.spec.ts must carry the newest INV exactly once');

  // 4) Wiring: this spec is present in both critical lists (presence
  // only — no hand-written count and no last-entry pin).
  const specsJson = JSON.parse(read('../../../backend/scripts/critical-specs.json')) as {
    specs: string[];
  };
  const pkg = JSON.parse(read('../../../backend/package.json')) as {
    scripts: { 'test:critical:serial': string };
  };
  const chain = pkg.scripts['test:critical:serial']
    .split('&&')
    .map((part) => part.trim().replace(/^ts-node\s+/, ''))
    .filter((part) => part.endsWith('.spec.ts'));
  assert.ok(specsJson.specs.includes(`test/critical/${NEW_SPEC}`), 'critical-specs.json must list this spec');
  assert.ok(chain.includes(`test/critical/${NEW_SPEC}`), 'the serial chain must list this spec');
  assert.deepEqual(
    [...specsJson.specs].sort(),
    [...chain].sort(),
    'critical-specs.json and the serial chain must list the same specs',
  );

  // 5) Stale sweep: no critical spec may still pin the old guard INV
  // in a guard.match assertion. (The old id is built by
  // concatenation so this block's own source never contains the
  // pattern it scans for.)
  const oldInv = 'INV-VAN-LOAD-REQUISITION-' + 'DISPATCHED-LINE';
  const staleGuard: string[] = [];
  for (const file of readdirSync(join(__dirname))) {
    if (!file.endsWith('.spec.ts')) continue;
    const src = readFileSync(join(__dirname, file), 'utf8');
    if (src.includes(`guard.match(/${oldInv}/g)`)) staleGuard.push(file);
  }
  assert.deepEqual(staleGuard, [], 'no critical spec may still pin the old guard INV');

  console.log('requisition-rejected-approved-qty-zero: all cases passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
