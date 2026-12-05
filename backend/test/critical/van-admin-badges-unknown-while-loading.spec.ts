// eslint-disable-next-line @typescript-eslint/ban-ts-comment -- this spec runs under plain Node (ESM) with .ts-extension imports the backend tsconfig rejects (TS5097); it cannot be type-checked, so @ts-nocheck is load-bearing (see the header below).
// @ts-nocheck
/*
 * New file: backend/test/critical/van-admin-badges-unknown-while-loading.spec.ts
 * Pins INV-USERS-TAB-BADGE-UNKNOWN-WHILE-LOADING for the van-admin
 * spots (Round 10 P2-4), driving the REAL shared gate in
 * frontend/src/shared/utils/count-badge.ts (imported from
 * production code) plus source pins on the screens that render
 * the counts.
 *
 * NOTE on the @ts-nocheck above: this spec runs under plain Node,
 * not ts-node, because the frontend package is ESM
 * ("type": "module") and ts-node's CJS loader refuses it — so its
 * imports MUST carry the explicit `.ts` extensions Node ESM
 * resolution needs. The backend tsconfig (CommonJS, no
 * allowImportingTsExtensions) rejects exactly those extensions
 * (TS5097), so type-checking this file would fail the repo
 * typecheck on import syntax alone. Do NOT "fix" this by dropping
 * the extensions (plain Node would fail to resolve) or by moving
 * the spec under ts-node (CJS require of the ESM helper fails).
 *
 * WHAT ROUND 10 FOUND (live): count/KPI badges showed 0 while
 * loading, then filled. Two confirmed spots in the van centre:
 * (1) the drivers tab badge rendered vanDrivers.length
 * unconditionally — 0 until the reps query resolved, even though
 * the page already had isRepsLoading and the nav-tabs component
 * simply had no loading prop; (2) the four damaged-swaps KPI
 * cards rendered their lengths/quantity directly while isLoading
 * only gated the list below them, so first paint claimed
 * 0/0/0/0. The latent pending-shortages count stays hidden behind
 * its > 0 guard, and the reports KPIs already show skeletons —
 * neither is touched here.
 *
 * WHAT THIS PINS:
 * Gate truth table (isUnknown, count):
 * 1. (true, 0) -> '—': THE BUG — still loading, count unknown,
 *    never 0.
 * 2. (true, 5) -> '—': unknown wins over any placeholder value.
 * 3. (false, 0) -> 0: a genuinely measured zero still shows 0.
 * 4. (false, 3) -> 3: a settled count shows as-is.
 * Wiring (source pins — the screens are React components, so the
 * wiring is pinned by reading their source):
 * 5. AdminNavTabs takes an isRepsLoading prop and renders the
 *    drivers badge through the gate; the old unconditional
 *    vanDrivers.length count is gone.
 * 6. The van-admin page passes its isRepsLoading into
 *    AdminNavTabs (not only into the drivers tab body).
 * 7. All four damaged-swaps KPI cards render through the gate
 *    with isLoading; none renders its raw length/quantity.
 * 8. The ERP-users badge gate delegates to the same shared
 *    helper, so the extraction keeps one implementation.
 * 9. The invariant entry exists exactly once in
 *    ARCHITECTURE_INVARIANTS.md and covers both van spots.
 *
 * RED: run this spec BEFORE the helper exists — the import fails
 * (the module does not exist). After the helper lands, the gate
 * cases pass but §5-§9 still fail until the screens are rewired;
 * only the full fix turns the spec green.
 *
 * Run with plain Node from `backend/` (NOT ts-node: the frontend
 * package is ESM, so ts-node's CJS loader refuses it):
 *   `node test/critical/van-admin-badges-unknown-while-loading.spec.ts`
 * Node >= 23.6 strips the erasable TS types natively; the `.ts`
 * extensions on the imports below are what ESM resolution needs.
 * It is not in the `test:critical` chain in package.json: wiring
 * is a separate later step, like the other unwired van specs.
 */

import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveCountBadge } from '../../../frontend/src/shared/utils/count-badge.ts';

const INV = 'INV-USERS-TAB-BADGE-UNKNOWN-WHILE-LOADING';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.join(HERE, '../../..');
const NAV_TABS = path.join(REPO_ROOT, 'frontend/src/features/delivery-reps/pages/van-admin/admin-nav-tabs.tsx');
const ADMIN_PAGE = path.join(REPO_ROOT, 'frontend/src/features/delivery-reps/pages/VanSalesAdminManagementPage.tsx');
const DAMAGED_SWAPS = path.join(REPO_ROOT, 'frontend/src/features/delivery-reps/components/VanDamagedSwapsAdminTab.tsx');
const USERS_BADGE = path.join(REPO_ROOT, 'frontend/src/features/settings/components/user-management/users-tab-badge.ts');
const INVARIANTS = path.join(REPO_ROOT, 'ARCHITECTURE_INVARIANTS.md');

function main(): void {
  // §1-§4: gate truth table.
  assert.equal(
    resolveCountBadge({ isUnknown: true, count: 0 }),
    '—',
    'still loading shows an unknown badge, never 0 — the bug',
  );
  assert.equal(
    resolveCountBadge({ isUnknown: true, count: 5 }),
    '—',
    'unknown wins over any placeholder value',
  );
  assert.equal(
    resolveCountBadge({ isUnknown: false, count: 0 }),
    0,
    'a genuinely measured zero still shows as 0',
  );
  assert.equal(
    resolveCountBadge({ isUnknown: false, count: 3 }),
    3,
    'a settled count shows as-is',
  );
  console.log('  gate truth table passed');

  // §5: the drivers badge renders through the gate.
  const navTabsSrc = fs.readFileSync(NAV_TABS, 'utf8');
  assert.ok(
    navTabsSrc.includes("from '@/shared/utils/count-badge'"),
    'admin nav tabs must import the shared count-badge gate',
  );
  assert.ok(
    navTabsSrc.includes('isRepsLoading: boolean;'),
    'AdminNavTabsProps must carry the reps loading flag',
  );
  assert.ok(
    navTabsSrc.includes(
      'count: resolveCountBadge({ isUnknown: isRepsLoading, count: vanDrivers.length })',
    ),
    'the drivers badge must render unknown while the reps query loads',
  );
  assert.ok(
    !navTabsSrc.includes('count: vanDrivers.length,'),
    'the old unconditional drivers count must be gone',
  );
  console.log('  drivers badge pins passed');

  // §6: the page passes isRepsLoading into AdminNavTabs itself.
  const adminPageSrc = fs.readFileSync(ADMIN_PAGE, 'utf8');
  const navTabsBlock = adminPageSrc.slice(
    adminPageSrc.indexOf('<AdminNavTabs'),
    adminPageSrc.indexOf('/>', adminPageSrc.indexOf('<AdminNavTabs')),
  );
  assert.ok(
    navTabsBlock.includes('isRepsLoading={isRepsLoading}'),
    'the van-admin page must pass isRepsLoading into AdminNavTabs',
  );
  console.log('  page wiring pin passed');

  // §7: all four damaged-swaps KPI cards render through the gate.
  const damagedSrc = fs.readFileSync(DAMAGED_SWAPS, 'utf8');
  assert.ok(
    damagedSrc.includes("from '@/shared/utils/count-badge'"),
    'damaged swaps tab must import the shared count-badge gate',
  );
  for (const expr of [
    'resolveCountBadge({ isUnknown: isLoading, count: pendingSwaps.length })',
    'resolveCountBadge({ isUnknown: isLoading, count: pendingReplacementQty })',
    'resolveCountBadge({ isUnknown: isLoading, count: approvedSwaps.length })',
    'resolveCountBadge({ isUnknown: isLoading, count: rejectedSwaps.length })',
  ]) {
    assert.ok(damagedSrc.includes(expr), `KPI card must render through the gate: ${expr}`);
  }
  for (const raw of [
    '{pendingSwaps.length}',
    '{pendingReplacementQty}',
    '{approvedSwaps.length}',
    '{rejectedSwaps.length}',
  ]) {
    assert.ok(!damagedSrc.includes(raw), `KPI card must not render its raw value: ${raw}`);
  }
  console.log('  damaged-swaps KPI pins passed');

  // §8: the ERP-users badge gate delegates to the shared helper.
  const usersBadgeSrc = fs.readFileSync(USERS_BADGE, 'utf8');
  assert.ok(
    usersBadgeSrc.includes("from '../../../../shared/utils/count-badge'"),
    'the users badge gate must import the shared helper',
  );
  assert.ok(
    usersBadgeSrc.includes(
      'return resolveCountBadge({ isUnknown: !input.hasResolvedData || input.isError, count: input.totalItems });',
    ),
    'the users badge gate must delegate its unknown decision to the shared helper',
  );
  console.log('  users badge delegation pin passed');

  // §9: the invariant entry exists exactly once and covers both
  // van spots (never quote another INV id literally inside an INV
  // entry — the exactly-once guard counts occurrences).
  const invariants = fs.readFileSync(INVARIANTS, 'utf8');
  const invCount = (invariants.match(new RegExp(INV, 'g')) || []).length;
  assert.equal(invCount, 1, 'ARCHITECTURE_INVARIANTS.md must carry the INV exactly once');
  const invLine = invariants.split('\n').find((line) => line.startsWith(`- ${INV}`));
  assert.ok(invLine, 'the invariant entry line must exist');
  assert.ok(invLine.includes('drivers badge'), 'the invariant must cover the van drivers badge');
  assert.ok(invLine.includes('damaged-swaps KPI'), 'the invariant must cover the damaged-swaps KPI cards');
  console.log('  invariant pin passed');

  console.log('van admin badges unknown-while-loading checks passed');
}

main();
