// eslint-disable-next-line @typescript-eslint/ban-ts-comment -- this spec runs under plain Node (ESM) with .ts-extension imports the backend tsconfig rejects (TS5097); it cannot be type-checked, so @ts-nocheck is load-bearing (see the header below).
// @ts-nocheck
/*
 * New file: backend/test/critical/users-tab-badge-unknown-while-loading.spec.ts
 * Pins INV-USERS-TAB-BADGE-UNKNOWN-WHILE-LOADING, driving the REAL
 * shared gate in frontend/src/shared/utils/count-badge.ts (imported
 * from production code; Round 10 P2-4 extracted it from the
 * users-tab badge gate, which now delegates to it) plus source pins
 * on that delegation and on the user-management section that
 * renders the badge. The delegating module itself cannot be
 * runtime-imported here: its extensionless relative import is
 * bundler resolution, which plain Node ESM refuses — so the
 * mapping is pinned by its exact source expression (§8) and the
 * decision it delegates to is executed directly (§1-§7).
 *
 * NOTE on the @ts-nocheck above: this spec runs under plain Node, not
 * ts-node, because the frontend package is ESM ("type": "module") and
 * ts-node's CJS loader refuses it — so its imports MUST carry the
 * explicit `.ts` extensions Node ESM resolution needs. The backend
 * tsconfig (CommonJS, no allowImportingTsExtensions) rejects exactly
 * those extensions (TS5097), so type-checking this file would fail
 * the repo typecheck on import syntax alone. The file's value is its
 * runtime assertions (it imports the real gate and executes it); a
 * passing run proves it, no type checking of the spec file itself is
 * needed. Do NOT "fix" this by dropping the extensions (plain Node
 * would fail to resolve) or by moving the spec under ts-node (CJS
 * require of the ESM helper fails).
 *
 * WHAT THE SUPERVISOR SWEEP FOUND (live, Round 9 P2 #9): the
 * ERP-users tab badge showed 0. The server count query is correct —
 * an unfiltered COUNT over all tenant users — but the summary
 * defaults every count to 0 while the query data is still undefined,
 * and the badge sits outside the loading/error feedback that covers
 * the list below it, so the first paint (and any failed load) claimed
 * the tenant had no users at all.
 *
 * WHAT THIS PINS:
 * Shared gate truth table (isUnknown, count) — the users wrapper
 * maps (hasResolvedData, isError, totalItems) onto it as
 * isUnknown = !hasResolvedData || isError, count = totalItems
 * (pinned exactly in §8), so:
 * 1. unresolved (unknown, 0) -> '—': THE BUG — the query has not
 *    resolved yet, so the count is unknown, never 0.
 * 2. first-load error (unknown, 0) -> '—': never claims 0.
 * 3. resolved zero (known, 0) -> 0: a genuinely measured zero
 *    still shows 0.
 * 4. resolved one (known, 1) -> 1: a settled count of one shows 1.
 * 5. resolved five (known, 5) -> 5: a settled count shows as-is.
 * 6. error after settle (unknown, 5) -> '—': the stale count is
 *    not presented as if it were current.
 * 7. error with zero summary (unknown, 0) -> '—': unknown, not 0.
 * Section (source pins — the section itself is a React component, so
 * the wiring is pinned by reading its source):
 * 8. The section imports the gate and calls it with the query state
 *    (resolved data presence, error flag, summary total); the old
 *    unconditional `{userSummary.totalItems || 0}` badge is gone.
 * 9. The badge carries an error title when the query errored, so the
 *    failure is surfaced at the badge itself, not only in the list
 *    body below it.
 * 10. The users page query keeps previous data across refetches, so
 *    a refetch shows the previous count instead of flashing unknown.
 * 11. The server summary is an unfiltered COUNT over all tenant
 *     users (the count query itself was never the defect).
 * 12. The invariant entry exists exactly once in
 *     ARCHITECTURE_INVARIANTS.md.
 *
 * RED: run this spec BEFORE the helper exists — the import fails
 * (the module does not exist). After the helper lands, the gate
 * cases pass but §8 still fails until the section is reworked; only
 * the full fix turns the spec green.
 *
 * Run with plain Node from `backend/` (NOT ts-node: the frontend
 * package is ESM, so ts-node's CJS loader refuses it):
 *   `node test/critical/users-tab-badge-unknown-while-loading.spec.ts`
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

const NEW_INV = 'INV-USERS-TAB-BADGE-UNKNOWN-WHILE-LOADING';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.join(HERE, '../../..');
const SECTION = path.join(REPO_ROOT, 'frontend/src/features/settings/components/UserManagementSection.tsx');
const USERS_BADGE = path.join(REPO_ROOT, 'frontend/src/features/settings/components/user-management/users-tab-badge.ts');
const USERS_QUERY = path.join(REPO_ROOT, 'frontend/src/features/settings/hooks/useSettingsUsersPageQuery.ts');
const USERS_SERVICE = path.join(REPO_ROOT, 'backend/src/modules/users/users.service.ts');
const INVARIANTS = path.join(REPO_ROOT, 'ARCHITECTURE_INVARIANTS.md');

function main(): void {
  // §1-§7: gate truth table.
  assert.equal(
    resolveCountBadge({ isUnknown: true, count: 0 }),
    '—',
    'unresolved query shows an unknown badge, never 0 — the bug',
  );
  assert.equal(
    resolveCountBadge({ isUnknown: true, count: 0 }),
    '—',
    'a first-load error never claims 0 users',
  );
  assert.equal(
    resolveCountBadge({ isUnknown: false, count: 0 }),
    0,
    'a genuinely measured zero still shows as 0',
  );
  assert.equal(
    resolveCountBadge({ isUnknown: false, count: 1 }),
    1,
    'a settled count of one shows as 1',
  );
  assert.equal(
    resolveCountBadge({ isUnknown: false, count: 5 }),
    5,
    'a settled count shows as-is',
  );
  assert.equal(
    resolveCountBadge({ isUnknown: true, count: 5 }),
    '—',
    'an error after a settled count does not keep showing the stale count',
  );
  assert.equal(
    resolveCountBadge({ isUnknown: true, count: 0 }),
    '—',
    'an error with a zero summary is unknown, not 0',
  );
  console.log('  gate truth table passed');

  // §8-§9: delegation + section source pins.
  const usersBadgeSrc = fs.readFileSync(USERS_BADGE, 'utf8');
  assert.ok(
    usersBadgeSrc.includes("from '../../../../shared/utils/count-badge'"),
    'the users badge gate must import the shared count-badge gate',
  );
  assert.ok(
    usersBadgeSrc.includes(
      'return resolveCountBadge({ isUnknown: !input.hasResolvedData || input.isError, count: input.totalItems });',
    ),
    'the users badge gate must map unresolved-or-errored onto the shared unknown decision',
  );
  const sectionSrc = fs.readFileSync(SECTION, 'utf8');
  assert.ok(
    sectionSrc.includes("from '@/features/settings/components/user-management/users-tab-badge'"),
    'the section must import the badge gate',
  );
  assert.ok(sectionSrc.includes('resolveUsersTabBadge({'), 'the section must render the badge through the gate');
  assert.ok(
    sectionSrc.includes('hasResolvedData: usersQuery.data !== undefined'),
    'the gate must see whether the users query has resolved at least once',
  );
  assert.ok(sectionSrc.includes('isError: usersQuery.isError'), 'the gate must see the users query error flag');
  assert.ok(sectionSrc.includes('totalItems: userSummary.totalItems'), 'the gate must see the summary total');
  assert.ok(
    !sectionSrc.includes('{userSummary.totalItems || 0}'),
    'the old unconditional badge expression must be gone',
  );
  assert.ok(
    sectionSrc.includes('تعذّر تحميل عدد المستخدمين'),
    'the badge must surface the load failure with an error title',
  );
  console.log('  section source pins passed');

  // §10: the users page query keeps previous data across refetches.
  const usersQuerySrc = fs.readFileSync(USERS_QUERY, 'utf8');
  assert.ok(
    usersQuerySrc.includes('placeholderData: (previous) => previous'),
    'the users page query must keep previous data across refetches',
  );
  console.log('  previous-data pin passed');

  // §11: the server summary is an unfiltered COUNT over all tenant users.
  const usersServiceSrc = fs.readFileSync(USERS_SERVICE, 'utf8');
  assert.ok(usersServiceSrc.includes('COUNT(*) AS total_items'), 'the users summary must count all tenant users');
  assert.ok(usersServiceSrc.includes('the summary is over ALL'), 'the users summary must stay unfiltered');
  console.log('  server summary pin passed');

  // §12: the invariant entry exists exactly once in
  // ARCHITECTURE_INVARIANTS.md (never quote another INV id
  // literally — the exactly-once guard counts occurrences).
  const invariants = fs.readFileSync(INVARIANTS, 'utf8');
  const invCount = (invariants.match(new RegExp(NEW_INV, 'g')) || []).length;
  assert.equal(invCount, 1, 'ARCHITECTURE_INVARIANTS.md must carry the new INV exactly once');
  console.log('  invariant pin passed');

  console.log('users tab badge unknown-while-loading checks passed');
}

main();
