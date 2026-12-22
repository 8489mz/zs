/**
 * Prompt 6 [I13] — price-change detection covers every tier plus
 * offers and customer prices, so canEditPrice cannot be bypassed by
 * editing only half-wholesale / credit / consumer / an offer.
 */
export function tierChanged(next: number | null | undefined, current: unknown): boolean {
  return next !== undefined && next !== (current == null ? null : Number(current));
}

export function offersSignature(offers: Array<Record<string, unknown>>): string {
  const key = (o: Record<string, unknown>) =>
    [
      o.type ?? o.offer_type,
      Number(o.value || 0),
      Number(o.minQty ?? o.min_qty ?? 1),
      String(o.from ?? o.start_date ?? ''),
      String(o.to ?? o.end_date ?? ''),
    ].join('|');
  return offers.map(key).sort().join(';');
}

export function customerPricesSignature(
  rows: Array<{ customerId?: number; customer_id?: number; price?: number }>,
): string {
  return rows
    .map((r) => `${r.customerId ?? r.customer_id}|${Number(r.price || 0)}`)
    .sort()
    .join(';');
}
