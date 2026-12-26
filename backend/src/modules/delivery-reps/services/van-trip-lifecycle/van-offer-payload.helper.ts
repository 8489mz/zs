import { normalizePgDateOnly } from '../../../../common/utils/tenant-timezone.util';
import type { VanStockOffer } from './van-trip-types';

/**
 * The offers the rep phone needs to price a cart line the way the sale
 * writer does. Rows arrive newest first; they are emitted oldest first,
 * the order the writer's unsorted read normally yields, so full ties in
 * offer selection resolve the same way. The week-1 BOGO lock applies.
 */
export function buildVanOffersByProduct(rows: any[], bogoEnabled: boolean): Map<number, VanStockOffer[]> {
  const byProduct = new Map<number, VanStockOffer[]>();
  for (const off of [...rows].reverse()) {
    if (!bogoEnabled && off.offer_type === 'bogo') continue;
    const pid = Number(off.product_id);
    const list = byProduct.get(pid) ?? [];
    list.push({
      offerType: String(off.offer_type || ''),
      value: Number(off.value || 0),
      minQty: Number(off.min_qty || 1),
      startDate: normalizePgDateOnly(off.start_date) || null,
      endDate: normalizePgDateOnly(off.end_date) || null,
      bogoBuyQty: off.bogo_buy_qty != null ? Number(off.bogo_buy_qty) : null,
      bogoGetQty: off.bogo_get_qty != null ? Number(off.bogo_get_qty) : null,
      bogoDiscountPercent: off.bogo_discount_percent != null ? Number(off.bogo_discount_percent) : null,
      happyHourStart: off.happy_hour_start || null,
      happyHourEnd: off.happy_hour_end || null,
      daysOfWeek: off.days_of_week || null,
    });
    byProduct.set(pid, list);
  }
  return byProduct;
}
