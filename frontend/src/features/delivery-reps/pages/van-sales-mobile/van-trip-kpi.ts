// Portal KPI strip — apply a just-completed sale to the cached
// active-trip row at once (INV-VAN-PORTAL-KPI-STRIP-LAG).
//
// The strip reads the stored trip row (salesAmount / cashCollected /
// creditSales) through the active-trip query, which refetches on a
// 60s interval — so after a successful online sale the strip showed
// the pre-sale totals until the next refetch, one sale behind the
// invoice log. The sale-success invalidation only asks for a
// refetch; when that refetch misses, the strip stays behind. This
// pure helper applies the sale result to the cached row immediately
// in onSuccess, before the invalidation refetches to confirm it.
//
// The bump is keyed on the money the result says moved
// (cashPaid + creditOwed), never the bare total:
// - a server-deduped reply reports the original total but zero
//   moved money, so it changes nothing (no double count);
// - a card / wallet sale moves no cash and no credit, so it changes
//   nothing (the refetch covers it — the strip must never guess the
//   total into cash or credit);
// - an offline sale changes nothing here, because recordOfflineSale
//   already bumped the snapshot the strip reads while offline.
// The helper is pure arithmetic on the sale result: no device clock,
// no I/O, no mutation of the previous cache object. The caller also
// writes the bumped row to the offline snapshot, so a refetch that
// falls back to the snapshot still shows the sale.

export interface TripKpiSaleResult {
  ok?: boolean;
  isOffline?: boolean;
  saleId?: number;
  docNo?: string;
  total?: number;
  paymentMethod?: string;
  customerName?: string;
  cashPaid?: number;
  creditOwed?: number;
}

export interface TripKpiRow {
  salesAmount?: number;
  cashCollected?: number;
  creditSales?: number;
}

export interface TripKpiCache {
  // No index signature here on purpose: one would make a concrete
  // cache type such as VanActiveTripResponse unassignable to this
  // constraint (TS2345 at the useVanSale call site).
  trip?: TripKpiRow | null;
}

export function applySaleToTripCache<T extends TripKpiCache>(
  prev: T | undefined,
  res: TripKpiSaleResult | null | undefined,
): T | undefined {
  if (!prev?.trip) return prev;
  if (!res || res.isOffline) return prev;
  const cashPaid = Number(res.cashPaid || 0);
  const creditOwed = Number(res.creditOwed || 0);
  const moved = cashPaid + creditOwed;
  if (!(moved > 0)) return prev;
  return {
    ...prev,
    trip: {
      ...prev.trip,
      salesAmount: Number(prev.trip.salesAmount || 0) + moved,
      cashCollected: Number(prev.trip.cashCollected || 0) + cashPaid,
      creditSales: Number(prev.trip.creditSales || 0) + creditOwed,
    },
  };
}
