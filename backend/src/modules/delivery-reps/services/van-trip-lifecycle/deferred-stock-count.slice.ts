import { sql } from '../../../../database/kysely';
import { AppError } from '../../../../common/errors/app-error';
import { AccountingPostingService, tenantBaseCurrency, currencyMoneyDigits, roundMoney } from '../van-common.util';
import type { VanTripLifecycleDeps } from './van-trip-types';
import { resolveSettlementBranchId } from './settlement-helpers.service';
import { auditSettleStockCounts } from './van-stock-count-ceiling.slice';
import { allocateVehicleReturnToPermits, allocationMarkers } from '../van-load-return-allocation.helper';

/**
 * INV-VAN-DEFERRED-STOCK-COUNT (client order 2026-12-26): morning
 * resolution of a count deferred at last night's cash-only close.
 * The count reconciles against the book snapshot stamped on the
 * settled trip — shortage deducts van stock and books Dr 1160
 * (pending on the rep, supervisor decides) / Cr 1140, overage adds
 * stock Dr 1140 / Cr 7100, exactly like the settle-night audit.
 * Disposition after counting: keep all in the vehicle (load more on
 * top), return all to the source warehouse, or return part per
 * item. INV-VAN-DEFERRED-STOCK-COUNT (owner 2026-12-27): the
 * count never blocks work — loading on top and selling carry on,
 * the pending count stays cumulative against the vehicle's CURRENT
 * book stock (old remainder + new loads - sales), and rep or
 * supervisor may count whenever they choose. A later settle that
 * counts (or defers again with a fresh cumulative snapshot)
 * supersedes every older pending count.
 */
export interface DeferredCountDeps {
  db: any;
  accountingPosting: AccountingPostingService;
  moveVanStock: VanTripLifecycleDeps['moveVanStock'];
  moveVanPharmacyBatches: VanTripLifecycleDeps['moveVanPharmacyBatches'];
  moveVanInventoryBatches: VanTripLifecycleDeps['moveVanInventoryBatches'];
  deductVanSalePharmacyBatches: VanTripLifecycleDeps['deductVanSalePharmacyBatches'];
  deductVanSaleInventoryBatches: VanTripLifecycleDeps['deductVanSaleInventoryBatches'];
  resolveSystemAuthContext: VanTripLifecycleDeps['resolveSystemAuthContext'];
}

/**
 * Settle-night gate: deferral is legal only while goods stay in the
 * vehicle overnight; unloading counts at the warehouse door.
 * Returns the book snapshot JSON to stamp on the settled trip, or
 * null when this settle counts tonight as usual.
 */
export function evaluateDeferredCount(
  payload: { deferStockCount?: boolean; unloadRemainingToWarehouse: boolean; nightStockApproved?: boolean },
  remainingStocks: Array<{ productId: unknown; name?: unknown; qty?: unknown; costPrice?: unknown }>,
): string | null {
  if (!payload.deferStockCount || remainingStocks.length === 0) return null;
  if (payload.unloadRemainingToWarehouse) {
    throw new AppError(
      'لا يمكن تأجيل الجرد مع تفريغ البضاعة للمستودع — البضاعة الداخلة للمستودع تُجرد عند الاستلام',
      'VAN_DEFER_COUNT_WITH_UNLOAD',
      422,
    );
  }
  if (!payload.nightStockApproved) {
    throw new AppError(
      'تأجيل الجرد لبكرة الصبح يتطلب إقرار إبقاء البضاعة في السيارة لليوم التالي',
      'VAN_DEFER_COUNT_NEEDS_NIGHT_STOCK',
      422,
    );
  }
  return JSON.stringify(
    remainingStocks.map((r) => ({
      productId: Number(r.productId),
      productName: String(r.name || ''),
      expectedQty: Number(r.qty || 0),
      costPrice: Number(r.costPrice || 0),
    })),
  );
}

/** Settle-night audit, skipped entirely when the count is deferred. */
export async function auditUnlessDeferred(
  trx: any,
  args: {
    defer: boolean;
    tenantId: string;
    tripId: number;
    vanLocationId: number;
    openedAt: string | Date | null;
    remainingStocks: any[];
    countedStock?: { productId: number; countedQty: number }[];
  },
): Promise<{ result: any; shortageCost: number; overageCost: number }> {
  if (args.defer) return { result: null, shortageCost: 0, overageCost: 0 };
  const digits = currencyMoneyDigits(await tenantBaseCurrency(trx, args.tenantId));
  const { defer: _defer, ...auditArgs } = args;
  const result = await auditSettleStockCounts(trx, { ...auditArgs, digits });
  return { result, shortageCost: result?.totalStockShortageCost ?? 0, overageCost: result?.totalStockOverageCost ?? 0 };
}

/**
 * A settle that counts tonight, unloads at the door, or defers
 * again with a fresh cumulative snapshot resolves every older
 * pending count for the rep — one cumulative count is ever owed.
 */
export async function clearSupersededDeferredCounts(
  trx: any,
  tenantId: string,
  repId: number,
  exceptTripId: number,
  actorUserId?: number | null,
): Promise<void> {
  // Query-builder form (not raw sql``.execute): recording-mock DBs in
  // settle specs implement selectFrom but have no executorProvider.
  const col = await trx
    .selectFrom('information_schema.columns')
    .select(['column_name'])
    .where('table_name', '=', 'van_sales_trips')
    .where('column_name', '=', 'stock_count_deferred_at')
    .execute();
  if (!col?.length) return;
  await trx
    .updateTable('van_sales_trips')
    .set({
      stock_count_resolved_at: sql`NOW()`,
      stock_count_resolved_by: actorUserId || null,
      updated_at: sql`NOW()`,
    })
    .where('tenant_id', '=', tenantId)
    .where('rep_id', '=', repId)
    .where('id', '!=', exceptTripId)
    .where('stock_count_deferred_at', 'is not', null)
    .where('stock_count_resolved_at', 'is', null)
    .execute();
}

export async function settleDeferredAudit(
  trx: any,
  payload: any,
  remainingStocks: any[],
  tenantId: string,
  vanLocationId: number,
  openedAt: any,
) {
  const deferredSnapshot = evaluateDeferredCount(payload, remainingStocks);
  const audit = await auditUnlessDeferred(trx, {
    defer: deferredSnapshot !== null,
    tenantId,
    tripId: payload.tripId,
    vanLocationId,
    openedAt,
    remainingStocks,
    countedStock: payload.countedStock,
  });
  return { deferredSnapshot, ...audit };
}

/** Pending cumulative count for rep screens (current book merged). */
export async function loadPendingDeferredCount(db: any, tenantId: string, repId: number, blind: boolean) {
  const row = await db
    .selectFrom('van_sales_trips')
    .select(['id', 'van_location_id', 'stock_count_deferred_at', 'stock_count_snapshot'])
    .where('tenant_id', '=', tenantId)
    .where('rep_id', '=', repId)
    .where('stock_count_deferred_at', 'is not', null)
    .where('stock_count_resolved_at', 'is', null)
    .orderBy('id', 'desc')
    .executeTakeFirst()
    .catch(() => null);
  if (!row) return null;
  const snap =
    (typeof row.stock_count_snapshot === 'string' ? JSON.parse(row.stock_count_snapshot) : row.stock_count_snapshot) ||
    [];
  const current = await db
    .selectFrom('product_location_stock as pls')
    .innerJoin('products as p', (join: any) =>
      join.onRef('p.id', '=', 'pls.product_id').onRef('p.tenant_id', '=', 'pls.tenant_id'),
    )
    .select([
      'pls.product_id as productId',
      sql<number>`cast(coalesce(pls.qty, 0) as numeric)`.as('qty'),
      sql<string>`coalesce(p.name, '')`.as('name'),
    ])
    .where('pls.location_id', '=', Number(row.van_location_id))
    .where('pls.tenant_id', '=', tenantId)
    .where(sql<boolean>`cast(pls.qty as numeric) <> 0`)
    .execute()
    .catch(() => []);
  const byId = new Map<number, any>();
  for (const i of snap)
    byId.set(Number(i.productId), {
      productId: Number(i.productId),
      productName: String(i.productName || ''),
      expectedQty: 0,
    });
  for (const r of current)
    byId.set(Number(r.productId), {
      productId: Number(r.productId),
      productName: String(r.name || ''),
      expectedQty: Number(r.qty || 0),
    });
  return {
    tripId: Number(row.id),
    deferredAt: String(row.stock_count_deferred_at),
    items: [...byId.values()].map((i: any) => ({
      productId: i.productId,
      productName: i.productName,
      ...(blind ? {} : { expectedQty: i.expectedQty }),
    })),
  };
}

export type DeferredReturnMode = 'keep' | 'return_all' | 'return_part';

export async function resolveDeferredStockCount(
  deps: DeferredCountDeps,
  repId: number,
  tenantId: string,
  accountId: string,
  payload: {
    countedStock: { productId: number; countedQty: number }[];
    returnMode: DeferredReturnMode;
    returnStock?: { productId: number; qty: number }[];
    actorUserId?: number | null;
  },
) {
  const systemAuth = await deps.resolveSystemAuthContext(tenantId, accountId);
  let result: any = null;
  await deps.db.transaction().execute(async (trx: any) => {
    const trxAny: any = trx;
    const pendingTrips = await trxAny
      .selectFrom('van_sales_trips')
      .select(['id', 'van_location_id', 'source_warehouse_id', 'stock_count_snapshot', 'stock_count_deferred_at'])
      .where('tenant_id', '=', tenantId)
      .where('rep_id', '=', repId)
      .where('stock_count_deferred_at', 'is not', null)
      .where('stock_count_resolved_at', 'is', null)
      .orderBy('id', 'desc')
      .forUpdate()
      .execute();
    const trip = pendingTrips[0];
    if (!trip) {
      throw new AppError('لا يوجد جرد معلّق لهذا المندوب', 'VAN_NO_DEFERRED_COUNT', 404);
    }
    // Cumulative: expected is the vehicle's CURRENT book stock, so
    // loads added on top and sales since the deferral are already
    // in the number being counted against. Snapshot items sold out
    // stay on the list at expected 0 (found units are overage).
    const snapshotById = new Map<number, any>();
    for (const t of [...pendingTrips].reverse()) {
      const rows =
        typeof t.stock_count_snapshot === 'string' ? JSON.parse(t.stock_count_snapshot) : t.stock_count_snapshot || [];
      for (const r of rows) snapshotById.set(Number(r.productId), r);
    }
    const currentStock = await trxAny
      .selectFrom('product_location_stock as pls')
      .innerJoin('products as p', (join: any) =>
        join.onRef('p.id', '=', 'pls.product_id').onRef('p.tenant_id', '=', 'pls.tenant_id'),
      )
      .select([
        'pls.product_id as productId',
        sql<number>`cast(coalesce(pls.qty, 0) as numeric)`.as('qty'),
        sql<string>`coalesce(p.name, '')`.as('name'),
        sql<number>`cast(coalesce(p.cost_price, 0) as numeric)`.as('costPrice'),
      ])
      .where('pls.location_id', '=', Number(trip.van_location_id))
      .where('pls.tenant_id', '=', tenantId)
      .where(sql<boolean>`cast(pls.qty as numeric) <> 0`)
      .execute();
    const currentById = new Map<number, any>(currentStock.map((r: any) => [Number(r.productId), r]));
    const snapshot: Array<{ productId: number; productName: string; expectedQty: number; costPrice: number }> = [
      ...new Set([...snapshotById.keys(), ...currentById.keys()]),
    ].map((productId) => {
      const cur: any = currentById.get(productId);
      const snap: any = snapshotById.get(productId);
      return {
        productId,
        productName: String(cur?.name || snap?.productName || ''),
        expectedQty: Number(cur?.qty || 0),
        costPrice: Number(cur?.costPrice ?? snap?.costPrice ?? 0),
      };
    });
    const countedMap = new Map((payload.countedStock || []).map((c) => [Number(c.productId), Number(c.countedQty)]));
    const missing = snapshot.filter(
      (s) => !countedMap.has(Number(s.productId)) || !(countedMap.get(Number(s.productId))! >= 0),
    );
    if (missing.length > 0) {
      throw new AppError(
        `الجرد ناقص: لم تُعدّ الأصناف التالية — ${missing.map((m) => m.productName).join('، ')}`,
        'VAN_DEFERRED_COUNT_INCOMPLETE',
        422,
      );
    }
    const vanLocationId = Number(trip.van_location_id);
    const warehouseId = Number(trip.source_warehouse_id);
    const digits = currencyMoneyDigits(await tenantBaseCurrency(trxAny, tenantId));
    let shortageCost = 0;
    let overageCost = 0;
    const variances: any[] = [];
    for (const item of [...snapshot].sort((a, b) => a.productId - b.productId)) {
      const counted = countedMap.get(Number(item.productId))!;
      const varianceQty = counted - Number(item.expectedQty);
      if (varianceQty === 0) continue;
      const varianceCost = roundMoney(Math.abs(varianceQty) * Number(item.costPrice || 0), digits);
      variances.push({ ...item, countedQty: counted, varianceQty, varianceCost });
      if (varianceQty < 0) {
        shortageCost = roundMoney(shortageCost + varianceCost, digits);
        await deps.moveVanStock(trx, {
          productId: item.productId,
          delta: varianceQty,
          locationId: vanLocationId,
          tenantId,
          accountId,
          userId: payload.actorUserId || null,
          movementType: 'van_stock_shortage',
          note: `عجز جرد مؤجل - رحلة #${trip.id}`,
          referenceType: 'van_sales_trip',
          referenceId: Number(trip.id),
          skipGlobalUpdate: false,
          unitCost: item.costPrice,
        });
        await deps.deductVanSalePharmacyBatches(
          trx,
          item.productId,
          Math.abs(varianceQty),
          { tenantId, accountId },
          vanLocationId,
          false,
        );
        await deps.deductVanSaleInventoryBatches(
          trx,
          item.productId,
          Math.abs(varianceQty),
          { tenantId, accountId },
          vanLocationId,
          false,
        );
      } else {
        overageCost = roundMoney(overageCost + varianceCost, digits);
        await deps.moveVanStock(trx, {
          productId: item.productId,
          delta: varianceQty,
          locationId: vanLocationId,
          tenantId,
          accountId,
          userId: payload.actorUserId || null,
          movementType: 'van_stock_overage',
          note: `زيادة جرد مؤجل - رحلة #${trip.id}`,
          referenceType: 'van_sales_trip',
          referenceId: Number(trip.id),
          skipGlobalUpdate: false,
          unitCost: item.costPrice,
        });
      }
    }
    // Disposition: keep all / return all / return part to warehouse.
    const returnMap = new Map<number, number>();
    if (payload.returnMode === 'return_all') {
      for (const item of snapshot) returnMap.set(Number(item.productId), countedMap.get(Number(item.productId))!);
    } else if (payload.returnMode === 'return_part') {
      for (const r of payload.returnStock || []) {
        const qty = Number(r.qty || 0);
        const counted = countedMap.get(Number(r.productId));
        if (counted === undefined || qty < 0 || qty > counted) {
          throw new AppError('كمية الإرجاع للمستودع أكبر من المعدود فعلياً', 'VAN_DEFERRED_RETURN_EXCEEDS_COUNT', 422);
        }
        if (qty > 0) returnMap.set(Number(r.productId), qty);
      }
    }
    const allocations = await allocateVehicleReturnToPermits(
      trxAny,
      tenantId,
      Number(repId),
      [...returnMap.entries()].map(([productId, qty]) => ({ productId, qty })),
    );
    let returnedCost = 0;
    let returnedItems = 0;
    for (const item of [...snapshot].sort((a, b) => a.productId - b.productId)) {
      const qty = returnMap.get(Number(item.productId)) || 0;
      if (qty <= 0) continue;
      returnedCost = roundMoney(returnedCost + qty * Number(item.costPrice || 0), digits);
      returnedItems++;
      await deps.moveVanStock(trx, {
        productId: item.productId,
        delta: -qty,
        locationId: vanLocationId,
        tenantId,
        accountId,
        userId: payload.actorUserId || null,
        movementType: 'van_unload_out',
        note: `إرجاع للمستودع بعد الجرد المؤجل - رحلة #${trip.id} ${allocationMarkers(allocations, item.productId)}`.trim(),
        referenceType: 'van_sales_trip',
        referenceId: Number(trip.id),
        skipGlobalUpdate: false,
        unitCost: item.costPrice,
      });
      await deps.moveVanPharmacyBatches(trx, { tenantId, accountId }, item.productId, qty, vanLocationId, warehouseId);
      await deps.moveVanInventoryBatches(trx, { tenantId, accountId }, item.productId, qty, vanLocationId, warehouseId);
      await deps.moveVanStock(trx, {
        productId: item.productId,
        delta: qty,
        locationId: warehouseId,
        tenantId,
        accountId,
        userId: payload.actorUserId || null,
        movementType: 'van_unload_in',
        note: `استلام من سيارة التوزيع بعد الجرد المؤجل - رحلة #${trip.id}`,
        referenceType: 'van_sales_trip',
        referenceId: Number(trip.id),
        skipGlobalUpdate: false,
        unitCost: item.costPrice,
      });
    }
    const branchId = await resolveSettlementBranchId(trxAny, tenantId, vanLocationId, warehouseId);
    if (shortageCost > 0 || overageCost > 0) {
      await deps.accountingPosting.postVanTripSettlement(
        trx,
        Number(trip.id),
        {
          expectedCash: 0,
          countedCash: 0,
          branchId,
          locationId: vanLocationId,
          stockShortageAmount: shortageCost,
          stockOverageAmount: overageCost,
          chargeStockVarianceToRep: true,
          repId: Number(repId),
          journalSourceType: 'van_deferred_stock_count',
        },
        systemAuth,
      );
    }
    if (returnedCost > 0) {
      await deps.accountingPosting.postVanStockTransfer(
        trx,
        Number(trip.id),
        {
          sourceLocationId: vanLocationId,
          targetLocationId: warehouseId,
          totalCost: returnedCost,
          branchId,
          type: 'unload',
          repId: Number(repId),
          journalSourceType: 'van_deferred_count_return',
        },
        systemAuth,
      );
    }
    if (shortageCost > 0) {
      await trxAny
        .insertInto('van_rep_financial_settlements')
        .values({
          tenant_id: tenantId,
          account_id: accountId,
          rep_id: repId,
          trip_id: Number(trip.id),
          entry_type: 'stock_shortage',
          amount: shortageCost,
          status: 'pending',
          notes: `عجز جرد مؤجل رحلة #${trip.id} (محمل على المندوب)`,
          created_at: sql`NOW()`,
          updated_at: sql`NOW()`,
        })
        .execute();
    }
    if (overageCost > 0) {
      await trxAny
        .insertInto('van_rep_financial_settlements')
        .values({
          tenant_id: tenantId,
          account_id: accountId,
          rep_id: repId,
          trip_id: Number(trip.id),
          entry_type: 'stock_overage',
          amount: overageCost,
          status: 'settled',
          settled_at: sql`NOW()`,
          settlement_method: 'stock_audit',
          notes: `زيادة جرد مؤجل رحلة #${trip.id}`,
          created_at: sql`NOW()`,
          updated_at: sql`NOW()`,
        })
        .execute();
    }
    await trxAny
      .updateTable('van_sales_trips')
      .set({
        stock_count_resolved_at: sql`NOW()`,
        stock_count_resolved_by: payload.actorUserId || null,
        stock_variance_amount: shortageCost,
        stock_variance_details: variances.length ? JSON.stringify(variances) : null,
        updated_at: sql`NOW()`,
      })
      .where(
        'id',
        'in',
        pendingTrips.map((t: any) => Number(t.id)),
      )
      .where('tenant_id', '=', tenantId)
      .execute();
    result = {
      ok: true,
      tripId: Number(trip.id),
      shortageCost,
      overageCost,
      returnedItems,
      returnedCost,
      returnMode: payload.returnMode,
      variances,
    };
  });
  return result;
}
