// eslint-disable-next-line @typescript-eslint/ban-ts-comment -- this spec runs under plain Node (ESM) with .ts-extension imports the backend tsconfig rejects (TS5097); it cannot be type-checked, so @ts-nocheck is load-bearing (see the header below).
// @ts-nocheck
/*
 * Portal KPI strip lag (INV-VAN-PORTAL-KPI-STRIP-LAG, Round 9 P1 #11).
 *
 * THE GAP: the portal KPI strip reads the stored trip row through the
 * active-trip query (60s interval), so after a successful online sale
 * it showed the pre-sale totals until the next refetch — the
 * supplementary test saw sales 2580 / cash 2120 while the invoice
 * log already showed 3440 / 2580 (log right, 4 x 860; the strip was
 * exactly one sale behind). The sale-success invalidation exists in
 * useVanSale onSuccess, but it only ASKS for a refetch: when that
 * refetch misses, the strip stays behind for up to 60s.
 *
 * THE RULE: on sale success the just-completed sale is applied to
 * the cached trip row at once, from the sale result itself — cash
 * collected plus credit owed, never the bare total — so a
 * server-deduped reply (cashPaid 0 / creditOwed 0) changes nothing,
 * a card/wallet sale (0 / 0) changes nothing, and an offline sale
 * changes nothing (the offline record already bumped the snapshot).
 * The bumped row is also written to the offline snapshot, so a
 * refetch that falls back to the snapshot still shows the sale. The
 * existing invalidation then refetches and the server row confirms
 * or corrects the bump. The strip keeps reading the stored trip row:
 * it is the only source that captures split-sale cash/credit parts,
 * card and wallet sales, and collections — the sales list carries no
 * split paid amounts and is capped at 100 rows.
 *
 * HARNESS: the real pure helper (no DOM, no React, no clock — the
 * bump is pure arithmetic on the sale result) imported from the
 * frontend tree, plus source pins for the hook wiring. No PGlite:
 * the server already updates the trip row inside the sale
 * transaction (execute-field-sale-internal.ts), so the server side
 * needs no change and no new endpoint.
 *
 * NOTE on the @ts-nocheck above: this spec runs under plain Node,
 * not ts-node, because the frontend package is ESM ("type":
 * "module") and ts-node's CJS loader refuses it — so its imports
 * MUST carry the explicit `.ts` extensions Node ESM resolution
 * needs. The backend tsconfig (CommonJS, no
 * allowImportingTsExtensions) rejects exactly those extensions
 * (TS5097), so type-checking this file would fail the repo
 * typecheck on import syntax alone. The file's value is its runtime
 * assertions (it imports the real helper and executes it); a passing
 * run proves it, no type checking of the spec file itself is needed.
 * Do NOT "fix" this by dropping the extensions (plain Node would
 * fail to resolve) or by moving the spec under ts-node (CJS require
 * of the ESM helper fails).
 *
 * Run with plain Node from `backend/` (NOT ts-node):
 *   `node test/critical/van-portal-kpi-strip-lag.spec.ts`
 * Node >= 23.6 strips the erasable TS types natively. It is not in
 * the `test:critical` chain in package.json.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applySaleToTripCache } from '../../../frontend/src/features/delivery-reps/pages/van-sales-mobile/van-trip-kpi.ts';

// Plain Node ESM has no __dirname — derive it from the module URL.
const __dirname = dirname(fileURLToPath(import.meta.url));

const NEW_INV = 'INV-VAN-PORTAL-KPI-STRIP-LAG';

// The observed trip at the 15:24 supplementary test: 3 sales booked
// (2 cash + 1 credit) + a 400 collection — strip 2580 / 2120 / 860.
function observedTrip() {
  return {
    hasActiveTrip: true,
    inventory: [],
    customers: [],
    recentSales: [],
    sales: [],
    trip: {
      id: 10,
      repId: 7,
      repName: 'مندوب الاختبار',
      vanLocationId: 1,
      vanLocationName: 'الفرع الرئيسي',
      sourceWarehouseId: 1,
      sourceWarehouseName: 'الفرع الرئيسي',
      status: 'open' as const,
      openedAt: '2026-12-03T08:00:00.000Z',
      loadedAmount: 3440,
      salesAmount: 2580,
      cashCollected: 2120,
      creditSales: 860,
      returnsAmount: 0,
      variance: 0,
    },
  };
}

async function main(): Promise<void> {
  // 1. The observed lag: a cash sale of 860 lands on the strip at
  // once — sales 2580 -> 3440, cash 2120 -> 2980, credit untouched.
  {
    const prev = observedTrip();
    const next = applySaleToTripCache(prev, {
      ok: true,
      saleId: 104,
      docNo: '#VAN-261203-0004',
      total: 860,
      paymentMethod: 'cash',
      customerName: 'عميل نقدي',
      cashPaid: 860,
      creditOwed: 0,
    });
    assert.ok(next);
    assert.equal(next.trip?.salesAmount, 3440, 'cash sale must raise strip sales to 3440');
    assert.equal(next.trip?.cashCollected, 2980, 'cash sale must raise strip cash to 2980');
    assert.equal(next.trip?.creditSales, 860, 'cash sale must not move strip credit');
  }

  // 2. A credit sale moves sales + credit, never cash.
  {
    const prev = observedTrip();
    const next = applySaleToTripCache(prev, {
      ok: true,
      saleId: 105,
      docNo: '#VAN-261203-0005',
      total: 860,
      paymentMethod: 'credit',
      customerName: 'محل آجل',
      cashPaid: 0,
      creditOwed: 860,
    });
    assert.ok(next);
    assert.equal(next.trip?.salesAmount, 3440);
    assert.equal(next.trip?.cashCollected, 2120, 'credit sale must not move strip cash');
    assert.equal(next.trip?.creditSales, 1720, 'credit sale must raise strip credit to 1720');
  }

  // 3. A split sale splits exactly: cash part to cash, credit part
  // to credit, the full total to sales.
  {
    const prev = observedTrip();
    const next = applySaleToTripCache(prev, {
      ok: true,
      saleId: 106,
      docNo: '#VAN-261203-0006',
      total: 860,
      paymentMethod: 'split',
      customerName: 'محل مجزأ',
      cashPaid: 500,
      creditOwed: 360,
    });
    assert.ok(next);
    assert.equal(next.trip?.salesAmount, 3440);
    assert.equal(next.trip?.cashCollected, 2620, 'split cash part must raise strip cash by 500');
    assert.equal(next.trip?.creditSales, 1220, 'split credit part must raise strip credit by 360');
  }

  // 4. A server-deduped reply reports the original total but zero
  // moved money (cashPaid 0 / creditOwed 0) — it must NOT bump the
  // strip, or the same sale would count twice.
  {
    const prev = observedTrip();
    const next = applySaleToTripCache(prev, {
      ok: true,
      saleId: 104,
      docNo: '#VAN-261203-0004',
      total: 860,
      paymentMethod: 'cash',
      customerName: 'عميل نقدي',
      cashPaid: 0,
      creditOwed: 0,
    });
    assert.ok(next);
    assert.equal(next.trip?.salesAmount, 2580, 'deduped reply must not re-raise strip sales');
    assert.equal(next.trip?.cashCollected, 2120, 'deduped reply must not re-raise strip cash');
    assert.equal(next.trip?.creditSales, 860, 'deduped reply must not move strip credit');
  }

  // 5. A card / wallet sale moves no cash and no credit (0 / 0) —
  // the strip stays until the refetch confirms it; it must never
  // guess the total into cash or credit.
  {
    const prev = observedTrip();
    const next = applySaleToTripCache(prev, {
      ok: true,
      saleId: 107,
      docNo: '#VAN-261203-0007',
      total: 860,
      paymentMethod: 'card',
      customerName: 'عميل شبكة',
      cashPaid: 0,
      creditOwed: 0,
    });
    assert.ok(next);
    assert.equal(next.trip?.salesAmount, 2580, 'card sale must not move strip sales before refetch');
    assert.equal(next.trip?.cashCollected, 2120, 'card sale must not move strip cash');
    assert.equal(next.trip?.creditSales, 860, 'card sale must not move strip credit');
  }

  // 6. An offline sale changes nothing here — recordOfflineSale
  // already bumped the snapshot the strip reads while offline, so
  // bumping again would count the sale twice.
  {
    const prev = observedTrip();
    const next = applySaleToTripCache(prev, {
      ok: true,
      isOffline: true,
      saleId: -Date.now(),
      docNo: 'VAN-261203-OFF-0001',
      total: 860,
      paymentMethod: 'cash',
      customerName: 'عميل نقدي',
      cashPaid: 860,
      creditOwed: 0,
    });
    assert.ok(next);
    assert.equal(next.trip?.salesAmount, 2580, 'offline sale must not bump the cached row again');
    assert.equal(next.trip?.cashCollected, 2120, 'offline sale must not bump cached cash again');
  }

  // 7. No trip in the cache (or no cache at all) passes through
  // untouched — the bump never invents a trip row.
  {
    const noTrip = { hasActiveTrip: false, inventory: [], customers: [], recentSales: [], sales: [] };
    assert.equal(
      applySaleToTripCache(noTrip as never, { ok: true, total: 860, cashPaid: 860, creditOwed: 0 }),
      noTrip,
      'a cache with no trip must pass through untouched',
    );
    assert.equal(
      applySaleToTripCache(undefined, { ok: true, total: 860, cashPaid: 860, creditOwed: 0 }),
      undefined,
      'an empty cache must pass through untouched',
    );
  }

  // 8. The helper never mutates the previous cache object — the
  // bump returns a new object and the old row keeps 2580 / 2120.
  {
    const prev = observedTrip();
    const before = JSON.stringify(prev.trip);
    const next = applySaleToTripCache(prev, {
      ok: true,
      saleId: 104,
      docNo: '#VAN-261203-0004',
      total: 860,
      paymentMethod: 'cash',
      customerName: 'عميل نقدي',
      cashPaid: 860,
      creditOwed: 0,
    });
    assert.ok(next);
    assert.notEqual(next, prev, 'the bump must return a new cache object');
    assert.equal(JSON.stringify(prev.trip), before, 'the previous cache object must be untouched');
    assert.equal(next.trip?.salesAmount, 3440);
  }

  // 9. Source pins: the sale-success path applies the bump BEFORE
  // invalidating (so the strip updates even when the refetch
  // misses), writes the bumped row to the offline snapshot (so a
  // refetch that falls back to the snapshot still shows the sale),
  // and keeps the existing invalidation (the refetch confirms the
  // bump from the server row). The helper itself uses no device
  // clock — the bump is arithmetic on the sale result only.
  {
    const saleSrc = readFileSync(
      resolve(__dirname, '../../../frontend/src/features/delivery-reps/pages/van-sales-mobile/useVanSale.tsx'),
      'utf8',
    );
    const onSuccess = saleSrc.slice(saleSrc.indexOf('onSuccess: (res: any) => {'));
    assert.ok(onSuccess.length > 0, 'useVanSale must have an onSuccess handler');
    const bumpAt = onSuccess.indexOf('applySaleToTripCache');
    assert.ok(bumpAt > 0, 'onSuccess must apply the sale to the trip cache');
    assert.ok(
      onSuccess.includes("queryClient.setQueryData(['van-sales-active-trip']"),
      'onSuccess must write the bumped row back into the trip query cache',
    );
    assert.ok(
      onSuccess.includes('vanOfflineDb.saveSnapshot('),
      'onSuccess must write the bumped row to the offline snapshot',
    );
    const invalidateAt = onSuccess.indexOf("queryClient.invalidateQueries({ queryKey: ['van-sales-active-trip'] })");
    assert.ok(invalidateAt > 0, 'onSuccess must still invalidate the trip query');
    assert.ok(bumpAt < invalidateAt, 'the cache bump must run before the invalidation');
    const helperSrc = readFileSync(
      resolve(__dirname, '../../../frontend/src/features/delivery-reps/pages/van-sales-mobile/van-trip-kpi.ts'),
      'utf8',
    );
    assert.ok(!helperSrc.includes('new Date'), 'the bump helper must not read the device clock');
    assert.ok(!helperSrc.includes('Date.now'), 'the bump helper must not read the device clock');
    const tripSrc = readFileSync(
      resolve(__dirname, '../../../frontend/src/features/delivery-reps/pages/van-sales-mobile/useVanTrip.tsx'),
      'utf8',
    );
    assert.ok(tripSrc.includes('data.trip?.salesAmount'), 'the KPI strip must keep reading the stored trip row');
    assert.ok(tripSrc.includes('getOfflineActiveTrip()'), 'the trip query must keep its offline snapshot fallback');
  }

  // 10. Invariant pin — the new INV once in ARCHITECTURE_INVARIANTS.md.
  // (No guard.tail pin here: the guard tail holds only the newest id
  // and the sweep re-pins it, so this orphan spec pins its own INV
  // the way the P1 #10 spec does.)
  {
    const invariants = readFileSync(resolve(__dirname, '../../../ARCHITECTURE_INVARIANTS.md'), 'utf8');
    const invCount = (invariants.match(new RegExp(NEW_INV, 'g')) || []).length;
    assert.equal(invCount, 1, 'the new INV must appear exactly once in ARCHITECTURE_INVARIANTS.md');
  }

  console.log('van-portal-kpi-strip-lag: all cases passed');
}

main()
  .then(async () => {
    console.log('van-portal-kpi-strip-lag: all cases passed');
    // Let the piped stdout flush before exiting (process.exit discards it).
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    process.exit(0);
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
