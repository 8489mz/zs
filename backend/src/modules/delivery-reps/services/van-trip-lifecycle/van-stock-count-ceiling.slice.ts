import { sql } from '../../../../database/kysely';
import { AppError } from '../../../../common/errors/app-error';
import type { MoneyDigits } from '../../../accounting/engines/money-minor-units.engine';
import { reconcileVanStockAudit } from '../../van-trip-reconciliation.engine';
import type { VanStockAuditResult } from '../../van-trip-reconciliation/van-trip-reconciliation.types';

/**
 * INV-VAN-SETTLE-COUNT-CEILING (2026-12-04): the physical ceiling
 * for a counted van-stock qty. A counted qty of 999,999 used to be
 * accepted and booked — phantom units to van stock, journaled
 * Dr 1140 / Cr 7100, and transferred to the warehouse when "unload
 * remaining" was ticked. The ceiling is the van's opening qty for
 * the product plus the qty loaded on this trip, both read from the
 * van stock movements since the trip opened:
 *
 * - loaded = the 'van_load_in' delta at the van location in the
 *   window (created_at >= opened_at). The open-load writes
 *   reference_id 0 (the trip does not exist yet when it is written) and the supplementary load writes
 *   the trip id, so the window — not the reference — is what ties
 *   a load to the trip. The open-load movements share the trip
 *   insert's transaction timestamp (both default to NOW()), so the
 *   `>= opened_at` window includes them.
 * - opening = system qty minus the net movement delta in the
 *   window (every van stock change goes through the movement
 *   writer, so the net delta is the trip's whole stock history).
 *   Clamped at 0: inconsistent history can only understate the
 *   opening, never overstate the ceiling past the floor below.
 * - ceiling = max(system qty, opening + loaded): an exact count
 *   always settles, even on inconsistent history.
 *
 * A trip whose opened_at is missing falls back to all movement
 * history (no lower bound): the fallback can only loosen the
 * ceiling, never refuse a legitimate settle.
 *
 * The ceiling never invents a tolerance: any counted qty above it
 * is refused with 422 VAN_STOCK_COUNT_IMPLAUSIBLE, and any counted
 * qty inside it settles exactly as before — including the small
 * legitimate overages. Negative counts are rejected at the DTO
 * edge; this slice is the service backstop for direct callers.
 */

export interface VanStockCountCeilingInput {
  /** Net movement delta (all types) at the van location in the window. */
  netDelta: number;
  /** 'van_load_in' delta at the van location in the window. */
  loadedQty: number;
}

export interface VanStockCountCeiling {
  openingQty: number;
  loadedQty: number;
  ceilingQty: number;
}

const toQty = (value: number): number => Number((Number(value) || 0).toFixed(4));

/** Pure ceiling math: opening + loaded, floored at the system qty. */
export function physicalCountCeiling(systemQty: number, input?: VanStockCountCeilingInput): VanStockCountCeiling {
  const system = toQty(systemQty);
  const netDelta = toQty(input?.netDelta ?? 0);
  const loaded = toQty(input?.loadedQty ?? 0);
  const opening = Math.max(0, toQty(system - netDelta));
  return {
    openingQty: opening,
    loadedQty: loaded,
    ceilingQty: Math.max(system, toQty(opening + loaded)),
  };
}

/**
 * One aggregate read over the van stock movements in the trip
 * window, grouped by product. Read inside the settle transaction,
 * under the trip row lock, so a load landing between the read and
 * the commit cannot widen the ceiling after the check.
 */
export async function loadVanStockCountCeilingInputs(
  anyDb: any,
  opts: {
    tenantId: string;
    vanLocationId: number;
    openedAt: string | Date | null;
  },
): Promise<Map<number, VanStockCountCeilingInput>> {
  let query = anyDb
    .selectFrom('stock_movements')
    .select([
      'product_id as productId',
      sql<number>`cast(coalesce(sum(qty), 0) as numeric)`.as('netDelta'),
      sql<number>`cast(coalesce(sum(case when movement_type = 'van_load_in' then qty else 0 end), 0) as numeric)`.as(
        'loadedQty',
      ),
    ])
    .where('tenant_id', '=', opts.tenantId)
    .where('location_id', '=', opts.vanLocationId)
    .groupBy('product_id');
  // A missing opened_at reads all history (fail-open fallback, see
  // the header): without a window start there is no honest bound.
  if (opts.openedAt) {
    query = query.where('created_at', '>=', new Date(opts.openedAt));
  }
  const rows = await query.execute();
  const byProduct = new Map<number, VanStockCountCeilingInput>();
  for (const row of rows || []) {
    byProduct.set(Number(row.productId), {
      netDelta: Number(row.netDelta || 0),
      loadedQty: Number(row.loadedQty || 0),
    });
  }
  return byProduct;
}

export interface SettleStockAuditRow {
  productId: number;
  name: string;
  qty: number;
  costPrice: number;
  retailPrice: number;
}

/**
 * Build the settle stock audit with a ceiling on every item and
 * reconcile it. A counted item with no system stock row is audited
 * at system 0 against the same ceiling instead of being silently
 * dropped — a phantom count on a fully-sold product used to pass
 * through unexamined. An over-ceiling count throws 422
 * VAN_STOCK_COUNT_IMPLAUSIBLE naming the product, the counted qty
 * and its ceiling (opening + loaded); the caller runs this inside
 * the settle transaction, before any stock move, journal, or trip
 * update, so the refused trip stays open and untouched.
 */
export async function auditSettleStockCounts(
  trxAny: any,
  opts: {
    tenantId: string;
    tripId: number;
    vanLocationId: number;
    openedAt: string | Date | null;
    remainingStocks: SettleStockAuditRow[];
    countedStock?: { productId: number; countedQty: number }[];
    digits: MoneyDigits;
  },
): Promise<VanStockAuditResult> {
  const inputs = await loadVanStockCountCeilingInputs(trxAny, {
    tenantId: opts.tenantId,
    vanLocationId: opts.vanLocationId,
    openedAt: opts.openedAt,
  });
  const remainingByProduct = new Map<number, SettleStockAuditRow>();
  for (const row of opts.remainingStocks) {
    remainingByProduct.set(Number(row.productId), row);
  }
  const auditItems: Array<{
    productId: number;
    productName: string;
    systemQty: number;
    countedQty?: number;
    costPrice: number;
    retailPrice: number;
    ceilingQty: number;
  }> = opts.remainingStocks.map((rs) => {
    const countedMatch = opts.countedStock?.find((cs) => Number(cs.productId) === Number(rs.productId));
    const ceiling = physicalCountCeiling(Number(rs.qty), inputs.get(Number(rs.productId)));
    return {
      productId: Number(rs.productId),
      productName: rs.name,
      systemQty: Number(rs.qty),
      countedQty: countedMatch ? Number(countedMatch.countedQty) : undefined,
      costPrice: Number(rs.costPrice),
      retailPrice: Number(rs.retailPrice),
      ceilingQty: ceiling.ceilingQty,
    };
  });
  const missingCounted = (opts.countedStock || []).filter((cs) => !remainingByProduct.has(Number(cs.productId)));
  if (missingCounted.length > 0) {
    const missingIds = [...new Set(missingCounted.map((cs) => Number(cs.productId)))];
    const prodRows = await trxAny
      .selectFrom('products')
      .select([
        'id',
        'name',
        sql<number>`cast(coalesce(cost_price, 0) as numeric)`.as('costPrice'),
        sql<number>`cast(coalesce(retail_price, 0) as numeric)`.as('retailPrice'),
      ])
      .where('tenant_id', '=', opts.tenantId)
      .where('id', 'in', missingIds)
      .execute();
    const prodById = new Map<number, any>();
    for (const row of prodRows || []) {
      prodById.set(Number(row.id), row);
    }
    for (const cs of missingCounted) {
      const pid = Number(cs.productId);
      const prod = prodById.get(pid);
      const ceiling = physicalCountCeiling(0, inputs.get(pid));
      auditItems.push({
        productId: pid,
        productName: prod?.name ? String(prod.name) : `#${pid}`,
        systemQty: 0,
        countedQty: Number(cs.countedQty),
        costPrice: Number(prod?.costPrice || 0),
        retailPrice: Number(prod?.retailPrice || 0),
        ceilingQty: ceiling.ceilingQty,
      });
    }
  }
  const result = reconcileVanStockAudit(auditItems, opts.digits);
  if (result.hasImplausibleCounts) {
    const details = result.implausibleItems
      .map((item) => {
        const ceiling = physicalCountCeiling(item.systemQty, inputs.get(item.productId));
        return (
          `${item.productName} (#${item.productId}) — المعدود ${item.countedQty} يتجاوز السقف المادي ` +
          `${item.ceilingQty} (رصيد السيارة الافتتاحي ${ceiling.openingQty} + المحمّل في هذه الرحلة ${ceiling.loadedQty})`
        );
      })
      .join('، ');
    throw new AppError(
      `العدّ المادي غير منطقي ولا يمكن تصفية الرحلة به: ${details}. راجع العدّ الفعلي ثم أعد التصفية.`,
      'VAN_STOCK_COUNT_IMPLAUSIBLE',
      422,
    );
  }
  return result;
}
