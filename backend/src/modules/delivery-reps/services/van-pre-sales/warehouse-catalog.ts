import { resolveRepBranchId } from '../van-requisitions-driver-warehouses.helper';
import { Kysely, sql } from '../../../../database/kysely';
import { Database } from '../../../../database/database.types';
import { getTenantTimezone, normalizePgDateOnly, todayTenantDate } from '../../../../common/utils/tenant-timezone.util';
import { listRepUsableWarehouseScope, assertWarehouseInRepScope } from '../van-common.util';
import { queryReservedHoldsGrouped, reservedHoldsFor } from '../van-load-availability.helper';
import type { ListWarehouseCatalogQuery, ListWarehouseCatalogResult, PreSalesCatalogItem } from './van-pre-sales-types';
import { collectPackagingUnits, pickDefaultPackagingUnit } from '../../../../common/utils/packaging-units.util';
import {
  computeLocationAvailability,
  computeVanLoadAvailableQty,
} from '../../../../common/utils/location-stock-ledger';

export class WarehouseCatalogSlice {
  constructor(private readonly db: Kysely<Database>) {}

  private get anyDb(): any {
    return this.db;
  }
  /**
   * Resolves the primary warehouse location for Pre-Sales booking.
   * Priority:
   * 1. Explicit preferredLocationId (if active and operational)
   * 2. If productIds are provided, the operational warehouse with the highest stock for these items
   * 3. Main internal warehouse (`location_type = 'internal_warehouse'`)
   * 4. Branch's default stock location (`b.default_stock_location_id`)
   * 5. Any operational warehouse location (excluding van_stock, damaged, in_transit)
   */
  async resolveDefaultWarehouseLocationId(
    tenantId: string,
    preferredLocationId?: number,
    productIds?: number[],
    repId?: number,
  ): Promise<number | null> {
    // Van Package 4 slice B: a bound rep's default warehouse is his
    // branch's (then central) — another branch's warehouse is never
    // the silent default, and an explicit preferred warehouse of
    // another branch is not honoured for him.
    const repBranchId = repId != null ? await resolveRepBranchId(this.anyDb, tenantId, repId) : null;
    if (preferredLocationId && preferredLocationId > 0) {
      const explicit = await this.anyDb
        .selectFrom('stock_locations')
        .select(['id', 'branch_id'])
        .where('id', '=', preferredLocationId)
        .where('tenant_id', '=', tenantId)
        .where('is_active', '=', true)
        .where('location_type', 'not in', ['van_stock', 'damaged', 'in_transit', 'quarantine'])
        .executeTakeFirst();
      if (
        explicit &&
        (repBranchId == null || explicit.branch_id == null || Number(explicit.branch_id) === repBranchId)
      ) {
        return Number(explicit.id);
      }
    }

    // Bound rep: his branch warehouse first, then central — another
    // branch's warehouse is never his silent default.
    if (repBranchId != null) {
      const branchRows = await this.anyDb
        .selectFrom('stock_locations')
        .select(['id', 'branch_id'])
        .where('tenant_id', '=', tenantId)
        .where('is_active', '=', true)
        .where('location_type', 'not in', ['van_stock', 'damaged', 'in_transit', 'quarantine'])
        .orderBy('id', 'asc')
        .execute();
      const own = branchRows.find((row: any) => Number(row.branch_id) === repBranchId);
      if (own) return Number(own.id);
      const central = branchRows.find((row: any) => row.branch_id == null);
      return central ? Number(central.id) : null;
    }

    // 1. If productIds are provided, check which operational warehouse has actual stock for these products!
    if (productIds && productIds.length > 0) {
      const locWithStock = await this.anyDb
        .selectFrom('product_location_stock as pls')
        .innerJoin('stock_locations as sl', (join: any) =>
          join.onRef('sl.id', '=', 'pls.location_id').onRef('sl.tenant_id', '=', 'pls.tenant_id'),
        )
        .select(['sl.id', sql<number>`sum(coalesce(pls.qty, 0))`.as('total_qty')])
        .where('pls.product_id', 'in', productIds)
        .where('pls.tenant_id', '=', tenantId)
        .where('sl.is_active', '=', true)
        .where('sl.location_type', 'not in', ['van_stock', 'damaged', 'in_transit', 'quarantine'])
        .groupBy('sl.id')
        .orderBy('total_qty', 'desc')
        .executeTakeFirst();
      if (locWithStock && Number(locWithStock.total_qty || 0) > 0) {
        return Number(locWithStock.id);
      }
    }

    // 2. Main internal warehouse (internal_warehouse)
    const internalWh = await this.anyDb
      .selectFrom('stock_locations')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .where('is_active', '=', true)
      .where('location_type', '=', 'internal_warehouse')
      .orderBy('id', 'asc')
      .executeTakeFirst();
    if (internalWh) return Number(internalWh.id);

    // 3. Branch's default stock location
    const branchDefault = await this.anyDb
      .selectFrom('branches as b')
      .innerJoin('stock_locations as sl', (join: any) =>
        join.onRef('sl.id', '=', 'b.default_stock_location_id').onRef('sl.tenant_id', '=', 'b.tenant_id'),
      )
      .select(['sl.id'])
      .where('b.tenant_id', '=', tenantId)
      .where('sl.is_active', '=', true)
      .where('sl.location_type', 'not in', ['van_stock', 'damaged', 'in_transit', 'quarantine'])
      .orderBy('b.id', 'asc')
      .executeTakeFirst();
    if (branchDefault) return Number(branchDefault.id);

    // 4. Any operational warehouse location (excluding van_stock, damaged, in_transit)
    const operationalWh = await this.anyDb
      .selectFrom('stock_locations')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .where('is_active', '=', true)
      .where('location_type', 'not in', ['van_stock', 'damaged', 'in_transit', 'quarantine'])
      .orderBy('id', 'asc')
      .executeTakeFirst();
    if (operationalWh) return Number(operationalWh.id);

    return null;
  }

  /**
   * Lists catalog items from the warehouse with live available stock, pricing tiers, and active offers.
   */
  async listWarehouseCatalog(
    tenantId: string,
    warehouseLocationId?: number,
    query?: ListWarehouseCatalogQuery,
    repId?: number,
  ): Promise<ListWarehouseCatalogResult> {
    // Pack 4: the catalog shows the retail price only for EVERY
    // caller — cost/wholesale/credit/consumer prices are never
    // selected by this slice at all (not conditionally hidden), so
    // no staff read can leak them to a rep screen either. A driver
    // call carries repId (driver controller) and its stock resolves
    // to a warehouse he loads from.
    // No rep<->category assignment exists anywhere in the schema, so
    // hiding "categories not assigned to the rep" is NOT possible
    // without inventing an assignment source; the price hiding above
    // plus the warehouse scoping below are the scopable parts.
    let effectiveWarehouseLocationId = warehouseLocationId;
    if (repId != null) {
      const scope = await listRepUsableWarehouseScope(this.anyDb, tenantId, repId);
      if (effectiveWarehouseLocationId) {
        assertWarehouseInRepScope(scope, Number(effectiveWarehouseLocationId));
      } else if (scope.hasLoadHistory && scope.mostRecentSourceWarehouseId) {
        effectiveWarehouseLocationId = scope.mostRecentSourceWarehouseId;
      }
    }

    let qb = this.anyDb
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
        'p.stock_qty',
        'p.reserved_qty',
        'p.retail_price',
        'p.category_id',
        'p.supplier_id',
        's.name as supplier_name',
        'pc.name as category_name',
      ])
      .where('p.tenant_id', '=', tenantId)
      .where('p.is_active', '=', true);

    if (query?.search?.trim()) {
      const search = `%${query.search.trim().toLowerCase()}%`;
      qb = qb.where((eb: any) => eb.or([eb('p.name', 'ilike', search), eb('p.barcode', 'ilike', search)]));
    }

    if (query?.categoryId) {
      qb = qb.where('p.category_id', '=', Number(query.categoryId));
    }

    const limit = query?.limit ? Math.min(Number(query.limit), 1000) : 500;
    const offset = query?.offset ? Number(query.offset) : 0;

    const rawProducts = await qb.orderBy('p.name', 'asc').limit(limit).offset(offset).execute();
    if (!rawProducts.length) {
      return { items: [], total: 0 };
    }

    const productIds = rawProducts.map((p: any) => Number(p.id));
    const reservedHoldsByProduct = await queryReservedHoldsGrouped(this.anyDb, tenantId, productIds);

    // Fetch units
    const units = await this.anyDb
      .selectFrom('product_units')
      .select(['id', 'product_id', 'name', 'multiplier', 'is_base_unit', 'is_sale_unit_default'])
      .where('product_id', 'in', productIds)
      .where('tenant_id', '=', tenantId)
      .execute();

    const unitsByProduct = new Map<number, any[]>();
    for (const u of units) {
      const pid = Number(u.product_id);
      if (!unitsByProduct.has(pid)) unitsByProduct.set(pid, []);
      unitsByProduct.get(pid)!.push({
        id: Number(u.id),
        name: u.name,
        multiplier: Number(u.multiplier || 1),
        isBaseUnit: Boolean(u.is_base_unit),
        isSaleUnitDefault: Boolean(u.is_sale_unit_default),
      });
    }

    // Fetch active offers — the offer day is the TENANT day (P7,
    // single-server-clock rule), never the host-local day.
    const nowIso = todayTenantDate(await getTenantTimezone(this.anyDb, tenantId));
    const offers = await this.anyDb
      .selectFrom('product_offers')
      .select(['id', 'product_id', 'offer_type', 'value', 'min_qty', 'start_date', 'end_date'])
      .where('product_id', 'in', productIds)
      .where('tenant_id', '=', tenantId)
      .where('is_active', '=', true)
      .execute();

    const offersByProduct = new Map<number, any[]>();
    for (const off of offers) {
      const pid = Number(off.product_id);
      const start = normalizePgDateOnly(off.start_date);
      const end = normalizePgDateOnly(off.end_date);
      if ((!start || start <= nowIso) && (!end || end >= nowIso)) {
        if (!offersByProduct.has(pid)) offersByProduct.set(pid, []);
        offersByProduct.get(pid)!.push({
          id: Number(off.id),
          offerType: off.offer_type,
          value: Number(off.value || 0),
          minQty: Number(off.min_qty || 1),
          startDate: start,
          endDate: end,
        });
      }
    }

    // Resolve target warehouse location consistently
    const targetWhId = await this.resolveDefaultWarehouseLocationId(
      tenantId,
      effectiveWarehouseLocationId,
      productIds,
      repId,
    );

    // Source-row stock only: pre-sales availability is what the named
    // warehouse physically holds. The unassigned pool and any
    // global-vs-located drift are never counted as warehouse stock.
    const locationStockMap = new Map<number, number>();
    const locationReservedMap = new Map<number, number>();
    if (targetWhId) {
      const locStocks = await this.anyDb
        .selectFrom('product_location_stock')
        .select([
          'product_id',
          sql<number>`cast(coalesce(qty, 0) as numeric)`.as('qty'),
          sql<number>`cast(coalesce(reserved_qty, 0) as numeric)`.as('reserved_qty'),
        ])
        .where('product_id', 'in', productIds)
        .where('location_id', '=', targetWhId)
        .where('tenant_id', '=', tenantId)
        .execute();
      for (const ls of locStocks) {
        locationStockMap.set(Number(ls.product_id), Number(ls.qty || 0));
        locationReservedMap.set(Number(ls.product_id), Number(ls.reserved_qty || 0));
      }
    }

    const items: PreSalesCatalogItem[] = rawProducts.map((p: any) => {
      const pid = Number(p.id);
      let stock = 0;
      let reserved = 0;
      let available = 0;

      const globalStock = Number(p.stock_qty || 0);
      const globalReserved = Number(p.reserved_qty || 0);

      if (targetWhId) {
        const locQty = locationStockMap.get(pid) ?? 0;
        const locReserved = locationReservedMap.get(pid) ?? 0;
        available = computeVanLoadAvailableQty(
          computeLocationAvailability({
            locationQty: locQty,
            locationReserved: locReserved,
            unassignedQty: 0,
            unassignedReserved: 0,
            globalStock,
            globalReserved,
            poolExcluded: true,
          }),
        );
        stock = locQty;
        reserved = locReserved;
      }
      // No resolved source warehouse: nothing is loadable/bookable
      // from a warehouse that does not exist — the global counter
      // alone is not warehouse stock, so all three figures stay 0.

      const retail = Number(p.retail_price || 0);

      const productUnits = (
        unitsByProduct.get(pid) || [{ id: 0, name: 'قطعة', multiplier: 1, isBaseUnit: true, isSaleUnitDefault: true }]
      ).map((u) => ({
        ...u,
        isBase: u.isBaseUnit,
        isSaleDefault: u.isSaleUnitDefault,
      }));
      const activeOffers = offersByProduct.get(pid) || [];
      // INV-VAN-PACKAGING-UNITS-ALL: every packaging level, not the first.
      const packagingUnits = collectPackagingUnits(productUnits);
      const packagingUnit = pickDefaultPackagingUnit(packagingUnits) ?? null;

      return {
        id: pid,
        name: p.name,
        barcode: p.barcode || null,
        stockQty: stock,
        warehouseStock: stock,
        reservedQty: reserved,
        warehouseReserved: reserved,
        availableQty: available,
        warehouseAvailable: available,
        reservedHolds: reservedHoldsFor(reservedHoldsByProduct, pid, targetWhId),
        retailPrice: retail,
        supplierId: p.supplier_id ? Number(p.supplier_id) : null,
        supplierName: (p.supplier_name || '').trim() || 'الشركة العامة',
        categoryId: p.category_id ? Number(p.category_id) : null,
        categoryName: (p.category_name || '').trim() || 'عام',
        packagingUnit,
        packagingUnits,
        units: productUnits,
        activeOffers,
        offers: activeOffers,
      };
    });

    return { ok: true, items, products: items, total: items.length, targetWarehouseId: targetWhId };
  }
}
