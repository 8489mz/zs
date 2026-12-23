/*
 * Driver available-products read (extracted from
 * VanRequisitionsService for the file-size baseline; pure move,
 * no behaviour change).
 */
import { sql } from '../../../database/kysely';
import { listRepUsableWarehouseScope, assertWarehouseInRepScope } from './van-common.util';
import {
  computeLocationAvailability,
  computeStockDriftQty,
  computeVanLoadAvailableQty,
} from '../../../common/utils/location-stock-ledger';
import {
  groupPendingHoldsByProduct,
  queryReservedHoldsGrouped,
  reservedHoldsFor,
  summarizeProductBalances,
  type ProductBalanceSummary,
  type VanLoadPendingHold,
} from './van-load-availability.helper';
import { evaluateBatchExpiryStatus } from '../rep-target.engine';
import { VAN_LOAD_SOURCE_LOCATION_TYPES } from './van-requisitions-driver-warehouses.helper';
import {
  collectPackagingUnits,
  pickDefaultPackagingUnit,
  type PackagingUnit,
} from '../../../common/utils/packaging-units.util';

export async function getDriverAvailableProducts(db: any, tenantId: string, warehouseId?: number, repId?: number) {
  // INV-REP-SCOPED-DRIVER-READS (M19/D10): a driver call carries
  // repId and sees stock only in his own usable warehouses (same
  // evidence scope as getDriverWarehouses); an explicitly requested
  // warehouse outside that scope is refused with a specific 403.
  // The per-warehouse breakdown (warehouseStocks) is restricted the
  // same way — previously it listed every warehouse even when a
  // single warehouse was requested. Staff calls (no repId) keep the
  // full-tenant behaviour.
  let repScope: Awaited<ReturnType<typeof listRepUsableWarehouseScope>> | null = null;
  if (repId != null) {
    repScope = await listRepUsableWarehouseScope(db, tenantId, repId);
    if (warehouseId && Number(warehouseId) > 0) {
      assertWarehouseInRepScope(repScope, Number(warehouseId));
    }
  }

  const products = await db
    .selectFrom('products as p')
    .leftJoin('suppliers as s', (join: any) =>
      join.onRef('s.id', '=', 'p.supplier_id').onRef('s.tenant_id', '=', 'p.tenant_id'),
    )
    .leftJoin('product_categories as pc', (join: any) =>
      join.onRef('pc.id', '=', 'p.category_id').onRef('pc.tenant_id', '=', 'p.tenant_id'),
    )
    .select([
      'p.id',
      'p.name',
      'p.barcode',
      'p.retail_price',
      'p.stock_qty',
      'p.reserved_qty',
      'p.is_active',
      'p.supplier_id',
      's.name as supplier_name',
      'p.category_id',
      'pc.name as category_name',
      'p.metadata',
    ])
    .where('p.tenant_id', '=', tenantId)
    .where('p.is_active', '=', true)
    .orderBy('p.name', 'asc')
    .execute();

  let stockQuery = db
    .selectFrom('product_location_stock as pls')
    .innerJoin('stock_locations as sl', (join: any) =>
      join.onRef('sl.id', '=', 'pls.location_id').onRef('sl.tenant_id', '=', 'pls.tenant_id'),
    )
    .select([
      'pls.product_id',
      'pls.location_id',
      'sl.name as location_name',
      sql<number>`cast(coalesce(pls.qty, 0) as numeric)`.as('qty'),
      sql<number>`cast(coalesce(pls.reserved_qty, 0) as numeric)`.as('reservedQty'),
    ])
    .where('pls.tenant_id', '=', tenantId)
    .where('sl.is_active', '=', true)
    // Package 3 slice C: loadable stock only — damaged/quarantine/
    // in_transit balances are not load sources and must not be
    // offered to the driver as available load qty.
    .where('sl.location_type', 'in', [...VAN_LOAD_SOURCE_LOCATION_TYPES]);

  // INV-REP-SCOPED-DRIVER-READS (M19/D10): stock rows only from the
  // rep's own usable warehouses (bootstrap: no history yet means no
  // restriction — see listRepUsableWarehouseScope).
  if (repScope?.hasLoadHistory) {
    stockQuery = stockQuery.where('sl.id', 'in', [...repScope.sourceWarehouseIds]);
  }

  const stockRows = await stockQuery.execute();

  const stockMap = new Map<
    number,
    Array<{ warehouseId: number; warehouseName: string; qty: number; reservedQty: number }>
  >();
  for (const row of stockRows) {
    const pid = Number(row.product_id);
    const qty = Number(row.qty || 0);
    const reservedQty = Number(row.reservedQty || 0);
    // A warehouse with zero on-hand but a reservation still counts:
    // it is the warehouse the gate would refuse a load from.
    if (qty > 0 || reservedQty > 0) {
      const list = stockMap.get(pid) || [];
      list.push({
        warehouseId: Number(row.location_id),
        warehouseName: row.location_name,
        qty,
        reservedQty,
      });
      stockMap.set(pid, list);
    }
  }

  const productIds = products.map((p: any) => Number(p.id));
  const unitsMap = new Map<
    number,
    {
      baseUnitName: string;
      packagingUnit?: { name: string; multiplier: number };
      packagingUnits: PackagingUnit[];
      units: Array<{
        name: string;
        multiplier: number;
        isBaseUnit: boolean;
        isSaleUnitDefault: boolean;
        isPurchaseUnitDefault: boolean;
      }>;
      isWeight: boolean;
    }
  >();
  const fefoBatchMap = new Map<number, { batchNumber: string | null; expiryDate: string }>();
  // INV-VAN-LOAD-AVAILABLE-QTY (F10): per-product balance detail for
  // the canonical available (all locations, so the signed drift
  // figure matches the ledger; the pool leg itself is excluded
  // from loadable qty), and the pending load permits that will
  // draw from the same stock.
  const balanceByProduct = new Map<number, ProductBalanceSummary>();
  const holdsByProduct = new Map<number, VanLoadPendingHold[]>();
  let reservedHoldsByProduct: Map<number, any> = new Map();

  if (productIds.length > 0) {
    const [unitRows, batchRows, genericBatchRows, balanceRows, pendingReqRows] = await Promise.all([
      db
        .selectFrom('product_units')
        .select([
          'product_id',
          'name',
          'multiplier',
          'is_base_unit',
          'is_sale_unit_default',
          'is_purchase_unit_default',
        ])
        .where('tenant_id', '=', tenantId)
        .where('product_id', 'in', productIds)
        .orderBy('multiplier', 'desc')
        .execute(),
      db
        .selectFrom('pharmacy_batches')
        .select(['product_id', 'batch_number', 'expiry_date', 'quantity', 'location_id'])
        .where('tenant_id', '=', tenantId)
        .where('product_id', 'in', productIds)
        .where(sql<boolean>`cast(coalesce(quantity, 0) as numeric) > 0`)
        .orderBy('expiry_date', 'asc')
        .execute()
        .catch(() => []),
      // INV-VAN-GENERIC-FEFO: the generic ledger feeds the same
      // display. NULL expiry sorts LAST (dated rows win the slot);
      // a NULL-expiry row claims it only when no dated row exists.
      db
        .selectFrom('inventory_batches')
        .select(['product_id', 'batch_number', 'expiry_date', 'quantity', 'location_id'])
        .where('tenant_id', '=', tenantId)
        .where('product_id', 'in', productIds)
        .where(sql<boolean>`cast(coalesce(quantity, 0) as numeric) > 0`)
        .orderBy('expiry_date', (ob: any) => ob.asc().nullsLast())
        .orderBy('id', 'asc')
        .execute()
        .catch(() => []),
      db
        .selectFrom('product_location_stock')
        .select(['product_id', 'location_id', 'branch_id', 'qty', 'reserved_qty'])
        .where('tenant_id', '=', tenantId)
        .where('product_id', 'in', productIds)
        .execute()
        .catch(() => []),
      db
        .selectFrom('van_load_requisitions as vlr')
        .leftJoin('delivery_representatives as dr', (join: any) =>
          join.onRef('dr.id', '=', 'vlr.rep_id').onRef('dr.tenant_id', '=', 'vlr.tenant_id'),
        )
        .select([
          'vlr.doc_no as docNo',
          'vlr.rep_id as repId',
          sql<string>`coalesce(dr.name, '')`.as('repName'),
          'vlr.source_warehouse_id as sourceWarehouseId',
          'vlr.requested_items as requestedItems',
          'vlr.approved_items as approvedItems',
        ])
        .where('vlr.tenant_id', '=', tenantId)
        .where('vlr.status', '=', 'pending')
        .orderBy('vlr.id', 'asc')
        .execute()
        .catch(() => []),
    ]);

    for (const b of batchRows || []) {
      const pid = Number(b.product_id);
      if (!pid || !b.expiry_date) continue;
      if (warehouseId && b.location_id && Number(b.location_id) !== Number(warehouseId)) continue;
      if (repScope?.hasLoadHistory && b.location_id && !repScope.sourceWarehouseIds.has(Number(b.location_id)))
        continue;
      if (!fefoBatchMap.has(pid)) {
        fefoBatchMap.set(pid, {
          batchNumber: b.batch_number ? String(b.batch_number) : null,
          expiryDate: String(b.expiry_date),
        });
      }
    }

    // Generic rows fill only products the pharmacy query did not claim:
    // the pharmacy ledger wins the display, same as the deduct.
    for (const b of genericBatchRows || []) {
      const pid = Number(b.product_id);
      if (!pid || fefoBatchMap.has(pid)) continue;
      if (warehouseId && b.location_id && Number(b.location_id) !== Number(warehouseId)) continue;
      if (repScope?.hasLoadHistory && b.location_id && !repScope.sourceWarehouseIds.has(Number(b.location_id)))
        continue;
      fefoBatchMap.set(pid, {
        batchNumber: b.batch_number ? String(b.batch_number) : null,
        expiryDate: b.expiry_date ? String(b.expiry_date) : '',
      });
    }

    for (const u of unitRows) {
      const pid = Number(u.product_id);
      let entry = unitsMap.get(pid);
      if (!entry) {
        entry = { baseUnitName: 'قطعة', isWeight: false, packagingUnits: [], units: [] };
        unitsMap.set(pid, entry);
      }
      const mult = Number(u.multiplier || 1);
      const name = (u.name || '').trim();
      const isBase = Boolean(u.is_base_unit) || mult === 1;
      // The load screen orders units from the item's own imported
      // flags (sale-default first), so every unit row reaches the
      // client with its base/sale/purchase flags, not just packs.
      entry.units.push({
        name: name || (isBase ? 'قطعة' : 'كرتونة'),
        multiplier: mult,
        isBaseUnit: isBase,
        isSaleUnitDefault: Boolean(u.is_sale_unit_default),
        isPurchaseUnitDefault: Boolean(u.is_purchase_unit_default),
      });

      if (isBase) {
        entry.baseUnitName = name || 'قطعة';
        const lower = name.toLowerCase();
        if (
          lower.includes('كجم') ||
          lower.includes('كيلو') ||
          lower.includes('جرام') ||
          lower.includes('جم') ||
          lower.includes('طن') ||
          lower.includes('kg') ||
          lower.includes('gram')
        ) {
          entry.isWeight = true;
        }
      } else if (mult > 1) {
        // INV-VAN-PACKAGING-UNITS-ALL: keep every packaging level;
        // the legacy single unit is derived after the loop.
        entry.packagingUnits.push({
          name: name || 'كرتونة',
          multiplier: mult,
          isSaleUnitDefault: Boolean(u.is_sale_unit_default),
        });
      }
    }

    for (const entry of unitsMap.values()) {
      entry.packagingUnits = collectPackagingUnits(entry.packagingUnits);
      entry.packagingUnit = pickDefaultPackagingUnit(entry.packagingUnits);
    }

    for (const [pid, entry] of summarizeProductBalances(balanceRows || [])) {
      balanceByProduct.set(pid, entry);
    }

    for (const [pid, holds] of groupPendingHoldsByProduct(pendingReqRows || [])) {
      holdsByProduct.set(pid, holds);
    }
  }

  reservedHoldsByProduct = await queryReservedHoldsGrouped(db, tenantId, productIds);

  const targetWhId = warehouseId && Number(warehouseId) > 0 ? Number(warehouseId) : undefined;
  const nowRef = new Date();

  return products.map((p: any) => {
    const pId = Number(p.id);
    // INV-REP-SCOPED-DRIVER-READS (M19/D10): the breakdown lists only
    // the requested warehouse when one was requested — previously it
    // listed every warehouse's stock even for a single-warehouse
    // request. (The rep scope above already filtered stockMap.)
    const allWhStocks = stockMap.get(pId) || [];
    // INV-VAN-LOAD-AVAILABLE-QTY (F10): the form shows the SAME
    // canonical available the dispatch pre-check and the stock gate
    // enforce — on-hand minus reserved, capped by the global leg —
    // never the raw on-hand qty. totalStock keeps its on-hand
    // meaning so the two numbers stay distinguishable (problem 32).
    const bal = balanceByProduct.get(pId);
    const globalStock = Number(p.stock_qty || 0);
    const globalReserved = Number(p.reserved_qty || 0);
    const driftQty = computeStockDriftQty(globalStock, bal?.locatedSum || 0);
    const canonicalFor = (locationQty: number, locationReserved: number): number =>
      computeVanLoadAvailableQty(
        computeLocationAvailability({
          locationQty,
          locationReserved,
          unassignedQty: bal?.unassignedQty || 0,
          unassignedReserved: bal?.unassignedReserved || 0,
          globalStock,
          globalReserved,
          poolExcluded: true,
        }),
      );
    const whStocks = (targetWhId ? allWhStocks.filter((w) => w.warehouseId === targetWhId) : allWhStocks).map((w) => ({
      ...w,
      availableQty: canonicalFor(w.qty, w.reservedQty),
    }));
    const totalStock = targetWhId ? whStocks[0]?.qty || 0 : whStocks.reduce((sum, w) => sum + w.qty, 0);
    // One requested warehouse: the canonical number for that
    // warehouse row alone (a missing row loads zero — pool/drift
    // units do not sit in this warehouse). No filter: the
    // per-warehouse source legs (each floored at zero), capped by
    // the global leg; the pool leg never joins a van load.
    const targetRow = targetWhId ? allWhStocks.find((w) => w.warehouseId === targetWhId) : undefined;
    const availableQty = targetWhId
      ? canonicalFor(targetRow?.qty || 0, targetRow?.reservedQty || 0)
      : Math.min(
          whStocks.reduce((sum, w) => sum + Math.max(0, w.qty - w.reservedQty), 0),
          Math.max(0, globalStock - globalReserved),
        );
    const reservedQty = targetWhId ? targetRow?.reservedQty || 0 : whStocks.reduce((sum, w) => sum + w.reservedQty, 0);
    const pendingHolds = (holdsByProduct.get(pId) || []).filter(
      (h) => targetWhId === undefined || h.sourceWarehouseId === targetWhId,
    );
    const unitInfo = unitsMap.get(pId);
    const baseUnit = unitInfo?.baseUnitName || 'قطعة';
    const isWeight = Boolean(unitInfo?.isWeight || /كجم|كيلو|جرام|جم|وزن|kg/i.test(p.name || ''));

    let metaObj: any = null;
    if (p.metadata) {
      if (typeof p.metadata === 'string') {
        try {
          metaObj = JSON.parse(p.metadata);
        } catch {
          metaObj = null;
        }
      } else if (typeof p.metadata === 'object') {
        metaObj = p.metadata;
      }
    }

    const fefoBatch = fefoBatchMap.get(pId);
    const rawExpiry = fefoBatch?.expiryDate || metaObj?.expiry_date || metaObj?.expiryDate || null;
    const rawBatchNo = fefoBatch?.batchNumber || metaObj?.batch_number || metaObj?.batchNumber || null;
    const expiryInfo = evaluateBatchExpiryStatus(rawExpiry, nowRef, 60);

    return {
      id: pId,
      name: p.name,
      barcode: p.barcode || '',
      sku: p.barcode || '',
      retailPrice: Number(p.retail_price || 0),
      unit: baseUnit,
      packagingUnit: unitInfo?.packagingUnit,
      packagingUnits: unitInfo?.packagingUnits || [],
      units: unitInfo?.units || [],
      isWeight,
      totalStock,
      onHandQty: totalStock,
      availableQty,
      reservedQty,
      driftQty,
      pendingHolds,
      reservedHolds: reservedHoldsFor(reservedHoldsByProduct, pId, targetWhId),
      warehouseStocks: whStocks,
      supplierId: p.supplier_id ? Number(p.supplier_id) : undefined,
      supplierName: (p.supplier_name || '').trim() || 'الشركة العامة',
      categoryId: p.category_id ? Number(p.category_id) : undefined,
      categoryName: (p.category_name || '').trim() || undefined,
      earliestExpiryDate: expiryInfo.earliestExpiryDate,
      batchNumber: rawBatchNo ? String(rawBatchNo) : null,
      expiryStatus: expiryInfo.status,
      daysToExpiry: expiryInfo.daysRemaining,
    };
  });
}
