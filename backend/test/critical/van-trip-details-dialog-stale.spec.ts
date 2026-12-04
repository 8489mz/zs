// eslint-disable-next-line @typescript-eslint/ban-ts-comment -- this spec runs under plain Node (ESM) with .ts-extension imports the backend tsconfig rejects (TS5097); it cannot be type-checked, so @ts-nocheck is load-bearing (see the header below).
// @ts-nocheck
/*
 * Trip-details dialog stale (INV-VAN-TRIP-DETAILS-DIALOG-FRESH, Round 9 P2 #14, last item).
 *
 * THE GAP (supervisor retest 15:58 EET): the trip #10 details dialog
 * still showed loaded 3,440 after the REQ-261203-0005 dispatch raised
 * it to 4,210, while the trips list and the van-stock page agreed on
 * the new value. The dialog reads the cached
 * ['van-trip-admin-details', tripId] query and nothing ever
 * invalidates it on dispatch: the dispatch mutation invalidates the
 * trips list, the pending badge and the permit stats — but not the
 * details query — and the dialog query never refetches on open.
 *
 * WHY THE CACHE SURVIVES A REOPEN: the app QueryClient
 * (frontend/src/app/providers.tsx) sets a 5-minute staleTime and
 * refetchOnWindowFocus: false, so a details fetch stays fresh for
 * five minutes and reopening the dialog (or switching back to the
 * window) serves the pre-dispatch value with no network fetch.
 *
 * THE RULE: (1) a load dispatch invalidates the trip-details query
 * for the dispatched trip on success, so an already-open dialog
 * refetches the new loaded amount; (2) the dialog's details query
 * refetches on mount, so reopening the dialog always shows the
 * server value even inside the fresh window. The trips-list,
 * pending-badge and permit-stats invalidations on dispatch are
 * unchanged, and the details query is still gated on a selected
 * trip. Display freshness only: no engine, gate or amount changes.
 *
 * HARNESS: source pins on the real files
 * (frontend/src/features/delivery-reps/components/van-load-requisitions/
 * use-requisition-mutations.ts and
 * frontend/src/features/delivery-reps/components/VanTripsTab.tsx)
 * plus the app QueryClient defaults. No DOM, no React render, no
 * DB: the staleness is a missing invalidation plus a missing
 * refetch flag, pinned by the exact call text. The live behaviour
 * (dispatch refreshes an open dialog; reopening the dialog shows
 * the post-dispatch loaded amount) is verified by the frontend
 * suite in CI.
 *
 * NOTE on the @ts-nocheck above: this spec runs under plain Node,
 * not ts-node, because it lives next to specs that import the
 * frontend tree under ESM ("type": "module") and ts-node's CJS
 * loader refuses it — so its imports MUST carry the explicit `.ts`
 * extensions Node ESM resolution needs. The backend tsconfig
 * (CommonJS, no allowImportingTsExtensions) rejects exactly those
 * extensions (TS5097), so type-checking this file would fail the
 * repo typecheck on import syntax alone. The file's value is its
 * runtime assertions; a passing run proves it, no type checking of
 * the spec file itself is needed. Do NOT "fix" this by dropping
 * the extensions (plain Node would fail to resolve) or by moving
 * the spec under ts-node (CJS require of the ESM helper fails).
 *
 * Run with plain Node from `backend/` (NOT ts-node):
 *   `node test/critical/van-trip-details-dialog-stale.spec.ts`
 * Node >= 23.6 strips the erasable TS types natively. It is not in
 * the `test:critical` chain in package.json.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// Plain Node ESM has no __dirname — derive it from the module URL.
const __dirname = dirname(fileURLToPath(import.meta.url));

const NEW_INV = 'INV-VAN-TRIP-DETAILS-DIALOG-FRESH';

async function main(): Promise<void> {
  const mutations = readFileSync(
    resolve(
      __dirname,
      '../../../frontend/src/features/delivery-reps/components/van-load-requisitions/use-requisition-mutations.ts',
    ),
    'utf8',
  );
  const tripsTab = readFileSync(
    resolve(__dirname, '../../../frontend/src/features/delivery-reps/components/VanTripsTab.tsx'),
    'utf8',
  );
  const providers = readFileSync(resolve(__dirname, '../../../frontend/src/app/providers.tsx'), 'utf8');

  // The dispatch mutation block: from its declaration to the reject
  // mutation that follows it. Every dispatch assertion below is
  // scoped to this block, so a details invalidation anywhere else
  // in the file cannot satisfy it.
  const dispatchStart = mutations.indexOf('const dispatchMutation');
  assert.ok(dispatchStart >= 0, 'the dispatch mutation must exist');
  const dispatchEnd = mutations.indexOf('const rejectMutation', dispatchStart);
  assert.ok(dispatchEnd > dispatchStart, 'the reject mutation must follow dispatch');
  const dispatchBlock = mutations.slice(dispatchStart, dispatchEnd);

  // 1. Dispatch invalidates the trip-details query for the
  // dispatched trip. RED: pre-fix the onSuccess invalidated the
  // trips list, the badge and the stats — but never the details
  // query — so an open dialog kept the pre-dispatch loaded amount.
  assert.ok(
    dispatchBlock.includes(`queryClient.invalidateQueries({ queryKey: ['van-trip-admin-details', data.tripId] })`),
    'dispatch onSuccess must invalidate the trip-details query for the dispatched trip',
  );
  assert.ok(
    dispatchBlock.indexOf(`['van-trip-admin-details', data.tripId]`) >
      dispatchBlock.indexOf(`['van-sales-admin-trips']`),
    'the details invalidation must sit with the other dispatch invalidations',
  );

  // 2. The dialog's details query refetches on mount, so reopening
  // the dialog always shows the server value. RED: pre-fix the
  // useQuery carried no refetch flag, so a reopen inside the fresh
  // window served the cached pre-dispatch value.
  const detailsKeyAt = tripsTab.indexOf(`queryKey: ['van-trip-admin-details', selectedTripId]`);
  assert.ok(detailsKeyAt >= 0, 'the details query must keep its trip-details key');
  const detailsEnd = tripsTab.indexOf('});', detailsKeyAt);
  assert.ok(detailsEnd > detailsKeyAt, 'the details useQuery must close');
  const detailsBlock = tripsTab.slice(detailsKeyAt, detailsEnd);
  assert.ok(
    detailsBlock.includes(`refetchOnMount: 'always'`),
    'the trip-details query must refetch on mount so a reopened dialog shows the server value',
  );

  // 3. Why the refetch flag is load-bearing, not cosmetic: the app
  // QueryClient keeps queries fresh for a positive staleTime and
  // never refetches on window focus — without the flag (and the
  // invalidation) a reopen serves the stale cached value.
  assert.ok(
    providers.includes('staleTime:') && !providers.includes('staleTime: 0'),
    'the app QueryClient must keep a positive staleTime (a reopen can serve cache)',
  );
  assert.ok(
    providers.includes('refetchOnWindowFocus: false'),
    'the app QueryClient must not refetch on window focus (a focus switch cannot rescue the dialog)',
  );

  // 4. The existing dispatch invalidations are untouched: the list
  // (which is what agreed with the van-stock page live), the
  // pending badge and the permit stats still invalidate.
  for (const key of [
    `['van-admin-load-requisitions']`,
    `['van-sales-admin-trips']`,
    `['van-admin-pending-requisitions-badge']`,
    `['van-admin-load-requisitions-all-stats']`,
  ]) {
    assert.ok(
      dispatchBlock.includes(`queryClient.invalidateQueries({ queryKey: ${key} })`),
      `dispatch onSuccess must still invalidate ${key}`,
    );
  }

  // 5. The details query gating is unchanged: still keyed by the
  // selected trip and still enabled only when a trip is selected.
  assert.ok(
    detailsBlock.includes('enabled: Boolean(selectedTripId)'),
    'the trip-details query must stay enabled only when a trip is selected',
  );
  assert.ok(
    detailsBlock.includes('vanSalesApi.getTripDetails(selectedTripId!)'),
    'the trip-details query must still fetch through getTripDetails for the selected trip',
  );

  // 6. Invariant pin — the new INV once in ARCHITECTURE_INVARIANTS.md.
  // (No guard.tail pin here: the guard tail holds only the newest id
  // and the sweep re-pins it, so this orphan spec pins its own INV
  // the way the P1 #11 spec does.)
  {
    const invariants = readFileSync(resolve(__dirname, '../../../ARCHITECTURE_INVARIANTS.md'), 'utf8');
    const invCount = (invariants.match(new RegExp(NEW_INV, 'g')) || []).length;
    assert.equal(invCount, 1, 'the new INV must appear exactly once in ARCHITECTURE_INVARIANTS.md');
  }

  console.log('van-trip-details-dialog-stale: all cases passed');
}

main()
  .then(async () => {
    console.log('van-trip-details-dialog-stale: all cases passed');
    // Let the piped stdout flush before exiting (process.exit discards it).
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    process.exit(0);
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
