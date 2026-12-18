// eslint-disable-next-line @typescript-eslint/ban-ts-comment -- plain Node ESM spec, see header.
// @ts-nocheck
/*
 * Requisition preview issued-and-loaded line (INV-VAN-LOAD-REQUISITION-DISPATCHED-LINE).
 *
 * Live emad trial 2026-12-07: opening the preview of rejected
 * REQ-261203-0004 showed "تم اعتماد وصرف البضاعة وتحميلها لسيارة
 * المندوب" above the items table. The review modal rendered that line
 * for every non-pending status, so a rejected requisition claimed its
 * goods were approved, issued and loaded onto the rep's van. The line
 * now keys on status === 'dispatched' only: the backend flips
 * pending -> dispatched atomically with trip_id in the same dispatch
 * transaction, and never writes 'approved' for a load requisition,
 * so keying on "not pending" was false on rejected rows and keying
 * on 'approved' alone would never show the line at all.
 *
 * This spec pins the real path and the wiring:
 *  1. the modal: the s62 line sits behind a dispatched check, and no
 *     "not pending" gate remains in the modal.
 *  2. the backend truth: dispatch sets status 'dispatched' with
 *     trip_id from 'pending' only, reject sets 'rejected', and no
 *     requisition service writes status 'approved'.
 *  3. the invariant entry exists exactly once, and the guard tail
 *     (moved on with later packages) holds the newest INV exactly once.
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
 * (rejected REQ-261203-0004 shows no line, dispatched REQ-261203-0001
 * shows it, pending shows the edit hint instead).
 *
 * Run with plain Node from backend/:
 *   node test/critical/requisition-dispatched-line.spec.ts
 */
import assert from 'node:assert/strict';
import { GUARD_TAIL_INV } from '../pins.ts';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const read = (path: string) => readFileSync(resolve(__dirname, path), 'utf8');

const NEW_INV = 'INV-VAN-LOAD-REQUISITION-DISPATCHED-LINE';
const NEW_SPEC = 'requisition-dispatched-line.spec.ts';
// The guard tail moved on with later packages; this const tracks the
// newest tail id (re-pinned by each tail move).

async function main(): Promise<void> {
  // 1) The modal gates the s62 line on dispatched only.
  const modal = read(
    '../../../frontend/src/features/delivery-reps/components/van-load-requisitions/review-dispatch-modal.tsx',
  );
  assert.ok(!modal.includes("status !== 'pending'"), 'the modal must not gate anything on "not pending"');
  const s61 = modal.indexOf('s61');
  const s62 = modal.indexOf('s62');
  assert.ok(s61 >= 0 && s62 > s61, 'the edit hint (s61) must come before the issued line (s62)');
  const branch = modal.slice(s61, s62);
  assert.ok(
    branch.includes("selectedReq.status === 'dispatched'"),
    'the s62 line must sit behind a status === dispatched check',
  );
  assert.ok(
    modal.includes('تم اعتماد وصرف البضاعة وتحميلها لسيارة المندوب'),
    'the issued-and-loaded line text must stay verbatim',
  );

  // 2) The backend truth behind the gate: dispatch is the only path
  // that proves approval AND issue, and it carries the trip id.
  const service = read('../../../backend/src/modules/delivery-reps/services/van-requisitions.service.ts');
  const dispatch = read('../../../backend/src/modules/delivery-reps/services/van-requisition-dispatch.service.ts');
  assert.ok(service.includes("status: 'dispatched'"), 'dispatch must set status dispatched');
  assert.ok(service.includes('trip_id: tripId'), 'dispatch must record the trip id with the flip');
  assert.ok(service.includes(".where('status', '=', 'pending')"), 'the dispatched flip must start from pending only');
  assert.ok(service.includes("status: 'rejected'"), 'reject must set status rejected');
  assert.ok(!service.includes("status: 'approved'"), 'no requisition service may write status approved');
  assert.ok(!dispatch.includes("status: 'approved'"), 'no dispatch service may write status approved');
  assert.ok(
    dispatch.includes("flip status -> 'dispatched'"),
    'the dispatch service must document the atomic dispatched flip',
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

  console.log('requisition-dispatched-line: all cases passed');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
