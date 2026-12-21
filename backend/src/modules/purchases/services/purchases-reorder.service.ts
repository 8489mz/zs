import { Inject, Injectable } from '@nestjs/common';
import { Type } from 'class-transformer';
import { ArrayMinSize, IsArray, IsInt, IsNumber, IsOptional, IsString, Min, ValidateNested } from 'class-validator';
import { randomUUID } from 'node:crypto';
import { Kysely, sql } from '../../../database/kysely';
import { AppError } from '../../../common/errors/app-error';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../../core/auth/utils/tenant-boundary';
import { KYSELY_DB } from '../../../database/database.constants';
import { Database } from '../../../database/database.types';
import { formatDailyDocumentNumber } from '../../../common/utils/document-number.util';
import { getTenantTimezone } from '../../../common/utils/tenant-timezone.util';
import {
  collectPackagingUnits,
  pickDefaultPackagingUnit,
  type PackagingUnit,
} from '../../../common/utils/packaging-units.util';
import {
  buildSmartReplenishmentPlan,
  classifyOperationalLocations,
  compareExternalPurchasePriority,
  groupExternalPurchasesBySupplier,
  INBOUND_SUPPLY_MOVEMENT_TYPES,
  NON_OPERATIONAL_LOCATION_TYPES,
  type ActiveBranchInput,
  type ExternalPurchaseItem,
  type ImminentOutItem,
  type OperationalLocationInput,
  type SmartReplenishmentProductInput,
  type WarehouseTripPlan,
} from '../../../common/utils/smart-replenishment.engine';
import type {
  ReorderAnalysisResult,
  ReorderItemSuggestion,
  SupplierReorderGroup,
  BuildReorderOptions,
} from '../helpers/purchases-reorder.helper';
import { PurchasesWriteService } from './purchases-write.service';
import { tenantBaseCurrency } from '../../accounting/accounting-currency';
import { currencyMoneyDigits, roundMoney } from '../../accounting/engines/money-minor-units.engine';

export class GenerateDraftOrdersItemDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  productId!: number;

  @Type(() => Number)
  @IsNumber()
  qty!: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  quantity?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  cost?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  costPrice?: number;

  @IsOptional()
  @IsString()
  name?: string;

  @IsOptional()
  @IsString()
  productName?: string;
}

export class GenerateDraftOrdersGroupDto {
  @Type(() => Number)
  @IsInt()
  @Min(1)
  supplierId!: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  locationId?: number;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsString()
  note?: string;

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => GenerateDraftOrdersItemDto)
  items!: GenerateDraftOrdersItemDto[];
}

export class GenerateDraftOrdersDto {
  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => GenerateDraftOrdersGroupDto)
  orders!: GenerateDraftOrdersGroupDto[];

  @IsOptional()
  @IsString()
  notes?: string;
}

export interface UnifiedReorderItemSuggestion extends ReorderItemSuggestion {
  shopAvailStock: number;
  reserveAvailStock: number;
  incomingPoQty: number;
  forecastedStock: number;
  coversDays: number | null;
  isTracked: boolean;
  isUntrackedZeroStock: boolean;
}

export interface UnifiedReorderAnalysisResult extends ReorderAnalysisResult {
  inventoryMode: 'tracked' | 'untracked_inventory_mode';
  untrackedInventoryMode: boolean;
  warehouseTrips: WarehouseTripPlan[];
  imminentWatch: ImminentOutItem[];
  shopLocations: Array<{ id: number; name: string }>;
  reserveWarehouses: Array<{ id: number; name: string }>;
  summary: ReorderAnalysisResult['summary'] & {
    untrackedInventoryMode: boolean;
    excludedUntrackedZeroCount: number;
    warehouseTripsCount: number;
    urgentTransferItemsCount: number;
    coLoadTransferItemsCount: number;
    totalTransferQty: number;
    imminentCount: number;
    targetCoverDays: number;
  };
}

const INCOMING_PO_STATUSES = ['pending_approval', 'confirmed', 'partially_received'];
const REORDER_READ_TIMEOUT_MS = 2_000;

function mapExternalToLegacyItem(item: ExternalPurchaseItem): UnifiedReorderItemSuggestion {
  return {
    productId: item.productId,
    name: item.productName,
    barcode: item.barcode,
    categoryName: item.categoryName,
    currentStock: item.currentOperationalStock,
    minStock: item.minStock,
    costPrice: item.unitCost,
    retailPrice: item.retailPrice,
    qtySoldPeriod: item.netSoldInWindow,
    dailyRunRate: item.dailyVelocity,
    // Keep `null` when zero velocity so UI displays `—` (never `365`).
    daysRemaining: item.daysRemaining as unknown as number,
    leadTimeDays: item.leadTimeDays,
    leadTimeDemand: item.leadTimeDemand,
    safetyStock: item.safetyStock,
    reorderPoint: item.reorderPoint,
    urgency: item.urgency,
    needsReorder: item.needsReorder,
    suggestedQty: item.suggestedQty,
    estimatedTotalCost: item.estimatedTotalCost,
    supplierId: item.supplierId,
    supplierName: item.supplierName,
    supplierPhone: item.supplierPhone,
    defaultLocationId: item.defaultLocationId,
    shopAvailStock: item.shopAvailStock,
    reserveAvailStock: item.reserveAvailStock,
    incomingPoQty: item.incomingPoQty,
    forecastedStock: item.forecastedStock,
    coversDays: item.coversDays,
    isTracked: item.isTracked,
    isUntrackedZeroStock: item.isUntrackedZeroStock,
  };
}

@Injectable()
export class PurchasesReorderService {
  constructor(
    @Inject(KYSELY_DB) private readonly db: Kysely<Database>,
    private readonly writeService: PurchasesWriteService,
  ) {}

  async getReorderSuggestions(
    auth: AuthContext,
    query: Record<string, unknown>,
  ): Promise<UnifiedReorderAnalysisResult> {
    const scope = requireTenantScope(auth);
    const tenantId = scope.tenantId;
    const moneyDigits = currencyMoneyDigits(await tenantBaseCurrency(this.db, tenantId));

    const daysAnalysis = Math.max(1, Number(query.daysAnalysis || 14));
    const targetCoverageDays = Math.max(1, Number(query.targetCoverageDays || 30));
    const stockTargetCoverDays = Math.max(2, Math.min(14, Number(query.stockTargetCoverDays || 4)));
    const defaultLeadTimeDays = Math.max(1, Number(query.defaultLeadTimeDays || 3));
    const supplierId = query.supplierId ? Number(query.supplierId) : undefined;
    const shopLocationId = query.shopLocationId ? Number(query.shopLocationId) : undefined;
    const urgencyFilter = (query.urgencyFilter as BuildReorderOptions['urgencyFilter']) || 'needs_reorder';
    const search = typeof query.search === 'string' ? query.search.trim().toLowerCase() : '';
    const includeUntrackedZeroStock =
      query.includeUntrackedZeroStock === true ||
      query.includeUntrackedZeroStock === 'true' ||
      query.includeUntrackedZeroStock === '1';

    const now = new Date();
    const startDate = new Date(now.getTime() - daysAnalysis * 24 * 60 * 60 * 1000);

    // Bounded read-only transaction (`SET TRANSACTION READ ONLY` + `statement_timeout = 2000ms`)
    const data = await this.db.transaction().execute(async (trx) => {
      await sql`SET TRANSACTION READ ONLY`.execute(trx);
      await sql.raw(`SET LOCAL statement_timeout = ${REORDER_READ_TIMEOUT_MS}`).execute(trx);

      // Probe optional tables/columns once via pg_catalog so minimal PGlite test harnesses remain compatible
      const tableSetRes = await sql<{ tablename: string }>`
        SELECT tablename FROM pg_tables WHERE schemaname = 'public'
      `.execute(trx);
      const existingTables = new Set(tableSetRes.rows.map((r) => String(r.tablename)));

      const prodColsRes = await sql<{ column_name: string }>`
        SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'products'
      `.execute(trx);
      const prodCols = new Set(prodColsRes.rows.map((r) => String(r.column_name)));
      const hasItemType = prodCols.has('item_type');
      const hasReservedQty = prodCols.has('reserved_qty');

      // 1. Active products (strictly physical products when `item_type` exists)
      const rawProductsRes = await sql<Record<string, unknown>>`
        SELECT p.id, p.name, p.barcode, p.stock_qty, p.min_stock_qty,
               p.cost_price, p.retail_price, p.supplier_id, p.category_id, p.default_location_id,
               ${hasReservedQty ? sql`COALESCE(p.reserved_qty, 0)` : sql`0`} AS reserved_qty,
               ${hasItemType ? sql`p.item_type` : sql`'product'`} AS item_type,
               pc.name AS category_name
        FROM products p
        LEFT JOIN product_categories pc ON pc.id = p.category_id AND pc.tenant_id = p.tenant_id
        WHERE p.tenant_id = ${tenantId}
          AND p.is_active = TRUE
          ${hasItemType ? sql`AND p.item_type = 'product'` : sql``}
          ${supplierId ? sql`AND p.supplier_id = ${supplierId}` : sql``}
        ORDER BY p.id ASC
      `.execute(trx);
      const rawProducts = rawProductsRes.rows;

      // 2. Locations & branches (when tables exist)
      const locations: OperationalLocationInput[] = existingTables.has('stock_locations')
        ? (
            await sql<Record<string, unknown>>`
              SELECT id, name, code, branch_id, location_type, is_active
              FROM stock_locations
              WHERE tenant_id = ${tenantId} AND is_active = TRUE
              ORDER BY id ASC
            `.execute(trx)
          ).rows.map((r) => ({
            id: Number(r.id),
            name: String(r.name || `موقع #${r.id}`),
            code: r.code ? String(r.code) : null,
            branchId: r.branch_id != null ? Number(r.branch_id) : null,
            locationType: String(r.location_type || 'internal_warehouse'),
            isActive: r.is_active !== false,
          }))
        : [];

      const branches: ActiveBranchInput[] = existingTables.has('branches')
        ? (
            await sql<Record<string, unknown>>`
              SELECT id, name, default_stock_location_id, is_active
              FROM branches
              WHERE tenant_id = ${tenantId} AND is_active = TRUE
              ORDER BY id ASC
            `.execute(trx)
          ).rows.map((r) => ({
            id: Number(r.id),
            name: String(r.name || ''),
            defaultStockLocationId: r.default_stock_location_id != null ? Number(r.default_stock_location_id) : null,
            isActive: r.is_active !== false,
          }))
        : [];

      // 3. Per-location stock (available = qty - reserved_qty)
      const locStockByProd = new Map<number, Array<{ locationId: number; qty: number; reservedQty: number }>>();
      if (existingTables.has('product_location_stock') && rawProducts.length > 0) {
        const plsRes = await sql<Record<string, unknown>>`
          SELECT product_id, location_id, qty, COALESCE(reserved_qty, 0) AS reserved_qty
          FROM product_location_stock
          WHERE tenant_id = ${tenantId} AND location_id IS NOT NULL
        `.execute(trx);
        for (const r of plsRes.rows) {
          const pid = Number(r.product_id);
          const list = locStockByProd.get(pid) || [];
          list.push({
            locationId: Number(r.location_id),
            qty: Number(r.qty || 0),
            reservedQty: Number(r.reserved_qty || 0),
          });
          locStockByProd.set(pid, list);
        }
      }

      // 4. Posted sales in the analysis window (uses idx_sales_tenant_created_desc)
      const salesMap = new Map<number, number>();
      if (existingTables.has('sales') && existingTables.has('sale_items') && rawProducts.length > 0) {
        const salesRes = await sql<Record<string, unknown>>`
          SELECT si.product_id, COALESCE(SUM(si.qty), 0) AS qty_sold
          FROM sales s
          INNER JOIN sale_items si ON si.sale_id = s.id AND si.tenant_id = s.tenant_id
          WHERE s.tenant_id = ${tenantId}
            AND s.status = 'posted'
            AND s.created_at >= ${startDate}
            AND s.created_at <= ${now}
            AND si.product_id IS NOT NULL
          GROUP BY si.product_id
        `.execute(trx);
        for (const row of salesRes.rows) {
          salesMap.set(Number(row.product_id), Number(row.qty_sold || 0));
        }
      }

      // 5. Sale returns in the same analysis window (subtracted for true net velocity)
      const returnsMap = new Map<number, number>();
      if (existingTables.has('return_documents') && existingTables.has('return_items') && rawProducts.length > 0) {
        const retRes = await sql<Record<string, unknown>>`
          SELECT ri.product_id, COALESCE(SUM(ri.qty), 0) AS qty_returned
          FROM return_documents rd
          INNER JOIN return_items ri ON ri.return_document_id = rd.id AND ri.tenant_id = rd.tenant_id
          WHERE rd.tenant_id = ${tenantId}
            AND rd.return_type = 'sale'
            AND rd.created_at >= ${startDate}
            AND rd.created_at <= ${now}
            AND ri.product_id IS NOT NULL
          GROUP BY ri.product_id
        `.execute(trx);
        for (const row of retRes.rows) {
          returnsMap.set(Number(row.product_id), Number(row.qty_returned || 0));
        }
      }

      // 6. Active reordering rules & open incoming purchase orders
      const ruleMap = new Map<
        number,
        { minQty: number; maxQty: number; qtyMultiple: number; warehouseId: number | null }
      >();
      if (existingTables.has('reordering_rules') && rawProducts.length > 0) {
        const rulesRes = await sql<Record<string, unknown>>`
          SELECT product_id, warehouse_id, min_qty, max_qty, qty_multiple
          FROM reordering_rules
          WHERE tenant_id = ${tenantId} AND is_active = TRUE
          ORDER BY id DESC
        `.execute(trx);
        for (const r of rulesRes.rows) {
          const pid = Number(r.product_id);
          if (!ruleMap.has(pid)) {
            ruleMap.set(pid, {
              minQty: Number(r.min_qty || 0),
              maxQty: Number(r.max_qty || 0),
              qtyMultiple: Math.max(1, Number(r.qty_multiple || 1)),
              warehouseId: r.warehouse_id != null ? Number(r.warehouse_id) : null,
            });
          }
        }
      }

      const incomingMap = new Map<number, number>();
      if (
        existingTables.has('purchase_orders') &&
        existingTables.has('purchase_order_items') &&
        rawProducts.length > 0
      ) {
        const incomingRes = await sql<Record<string, unknown>>`
          SELECT poi.product_id,
                 COALESCE(SUM(GREATEST(0, CAST(poi.quantity AS numeric) - CAST(poi.received_quantity AS numeric))), 0) AS incoming_qty
          FROM purchase_orders po
          INNER JOIN purchase_order_items poi ON poi.purchase_order_id = po.id AND poi.tenant_id = po.tenant_id
          WHERE po.tenant_id = ${tenantId}
            AND po.status IN (${sql.join(INCOMING_PO_STATUSES.map((s) => sql`${s}`))})
            AND poi.product_id IS NOT NULL
          GROUP BY poi.product_id
        `.execute(trx);
        for (const r of incomingRes.rows) {
          incomingMap.set(Number(r.product_id), Number(r.incoming_qty || 0));
        }
      }

      // 7. Packaging units (for carton rounding in warehouse pickup plans)
      const packUnitMap = new Map<number, { name: string; multiplier: number }>();
      if (existingTables.has('product_units') && rawProducts.length > 0) {
        const unitsRes = await sql<Record<string, unknown>>`
          SELECT product_id, name, multiplier, is_sale_unit_default
          FROM product_units
          WHERE tenant_id = ${tenantId} AND multiplier > 1
          ORDER BY multiplier ASC
        `.execute(trx);
        const byProd = new Map<number, PackagingUnit[]>();
        for (const u of unitsRes.rows) {
          const pid = Number(u.product_id);
          const list = byProd.get(pid) || [];
          list.push({
            name: String(u.name || 'كرتونة'),
            multiplier: Number(u.multiplier || 1),
            isSaleUnitDefault: Boolean(u.is_sale_unit_default),
          });
          byProd.set(pid, list);
        }
        for (const [pid, units] of byProd) {
          const chosen = pickDefaultPackagingUnit(collectPackagingUnits(units));
          if (chosen) packUnitMap.set(pid, chosen);
        }
      }

      // 8. Indexed DISTINCT ON last supplier & last purchase cost for unassigned products (no unbounded scan!)
      const unassignedIds = rawProducts.filter((p) => !p.supplier_id).map((p) => Number(p.id));
      const lastPurchaseMap = new Map<number, { supplierId: number | null; unitCost: number | null }>();
      if (unassignedIds.length > 0 && existingTables.has('purchase_items') && existingTables.has('purchases')) {
        const lpRes = await sql<Record<string, unknown>>`
          SELECT DISTINCT ON (pi.product_id)
                 pi.product_id, pu.supplier_id, pi.unit_cost
          FROM purchase_items pi
          INNER JOIN purchases pu ON pu.id = pi.purchase_id AND pu.tenant_id = pi.tenant_id
          WHERE pi.tenant_id = ${tenantId}
            AND pi.product_id IN (${sql.join(unassignedIds.map((id) => sql`${id}`))})
            AND COALESCE(pu.status, '') <> 'cancelled'
          ORDER BY pi.product_id, pi.id DESC
        `.execute(trx);
        for (const r of lpRes.rows) {
          lastPurchaseMap.set(Number(r.product_id), {
            supplierId: r.supplier_id != null ? Number(r.supplier_id) : null,
            unitCost: r.unit_cost != null ? Number(r.unit_cost) : null,
          });
        }
      }

      // 9. Active suppliers
      const suppliersMap = new Map<number, { id: number; name: string; phone: string; leadTimeDays: number | null }>();
      if (existingTables.has('suppliers')) {
        const supRes = await sql<Record<string, unknown>>`
          SELECT id, name, phone, metadata
          FROM suppliers
          WHERE tenant_id = ${tenantId} AND is_active = TRUE
        `.execute(trx);
        for (const s of supRes.rows) {
          let leadTime: number | null = null;
          if (s.metadata && typeof s.metadata === 'object') {
            const md = s.metadata as Record<string, unknown>;
            const parsed = Number(md.leadTimeDays || md.lead_time_days || 0);
            if (Number.isFinite(parsed) && parsed > 0) leadTime = parsed;
          }
          suppliersMap.set(Number(s.id), {
            id: Number(s.id),
            name: String(s.name || ''),
            phone: String(s.phone || ''),
            leadTimeDays: leadTime,
          });
        }
      }

      // 10. Single indexed prior-supply lookup for zero-stock products with min=0 (uses idx_stock_mov_tenant_type_created)
      const priorSupplyIds = new Set<number>();
      const opLocIds = classifyOperationalLocations(locations, branches).operationalLocationIds;
      let hasAnyPositiveOrTracked = ruleMap.size > 0;
      let hasZeroStockWithoutMin = false;
      for (const p of rawProducts) {
        const pid = Number(p.id);
        const locRows = locStockByProd.get(pid);
        let opAvail = 0;
        if (locRows && locRows.length > 0) {
          for (const lr of locRows) {
            if (opLocIds.has(lr.locationId)) opAvail += Math.max(0, lr.qty - Math.max(0, lr.reservedQty));
          }
        } else {
          opAvail = Math.max(0, Number(p.stock_qty || 0) - Math.max(0, Number(p.reserved_qty || 0)));
        }
        const effMin =
          (ruleMap.get(pid)?.minQty ?? 0) > 0
            ? Number(ruleMap.get(pid)?.minQty)
            : Math.max(0, Number(p.min_stock_qty || 0));
        if (opAvail > 0 || effMin > 0) hasAnyPositiveOrTracked = true;
        if (opAvail <= 0 && effMin <= 0) hasZeroStockWithoutMin = true;
      }
      if (hasAnyPositiveOrTracked && hasZeroStockWithoutMin) {
        if (existingTables.has('stock_movements')) {
          const supplyRes = await sql<Record<string, unknown>>`
            SELECT DISTINCT product_id
            FROM stock_movements
            WHERE tenant_id = ${tenantId}
              AND movement_type IN (${sql.join(INBOUND_SUPPLY_MOVEMENT_TYPES.map((t) => sql`${t}`))})
              AND qty > 0
              AND product_id IS NOT NULL
          `.execute(trx);
          for (const r of supplyRes.rows) priorSupplyIds.add(Number(r.product_id));
        } else if (existingTables.has('purchase_items') && existingTables.has('purchases')) {
          const supplyRes = await sql<Record<string, unknown>>`
            SELECT DISTINCT pi.product_id
            FROM purchase_items pi
            INNER JOIN purchases pu ON pu.id = pi.purchase_id AND pu.tenant_id = pi.tenant_id
            WHERE pi.tenant_id = ${tenantId}
              AND pi.product_id IS NOT NULL
              AND COALESCE(pu.status, '') <> 'cancelled'
          `.execute(trx);
          for (const r of supplyRes.rows) priorSupplyIds.add(Number(r.product_id));
        }
      }

      const productInputs: SmartReplenishmentProductInput[] = rawProducts.map((p) => {
        const pid = Number(p.id);
        const lastP = lastPurchaseMap.get(pid);
        const resolvedSupplierId = p.supplier_id ? Number(p.supplier_id) : (lastP?.supplierId ?? null);
        const supplier = resolvedSupplierId ? suppliersMap.get(resolvedSupplierId) : undefined;
        return {
          productId: pid,
          productName: String(p.name || `صنف #${pid}`),
          barcode: p.barcode ? String(p.barcode) : null,
          categoryName: p.category_name ? String(p.category_name) : null,
          itemType: String(p.item_type || 'product'),
          isActive: true,
          globalStockQty: Number(p.stock_qty || 0),
          globalReservedQty: Number(p.reserved_qty || 0),
          minStockQty: Number(p.min_stock_qty || 0),
          costPrice: Number(p.cost_price || 0),
          lastPurchaseCost: lastP?.unitCost ?? null,
          retailPrice: Number(p.retail_price || 0),
          defaultLocationId: p.default_location_id != null ? Number(p.default_location_id) : null,
          supplierId: resolvedSupplierId,
          supplierName: supplier?.name ?? null,
          supplierPhone: supplier?.phone ?? null,
          supplierLeadTimeDays: supplier?.leadTimeDays ?? null,
          locationStocks: locStockByProd.get(pid) || [],
          reorderingRule: ruleMap.get(pid) || null,
          incomingPoQty: incomingMap.get(pid) || 0,
          grossSoldInWindow: salesMap.get(pid) || 0,
          returnedInWindow: returnsMap.get(pid) || 0,
          packUnit: packUnitMap.get(pid) || null,
          hasPriorSupply: priorSupplyIds.has(pid),
        };
      });

      return { productInputs, locations, branches, hasAnyActiveReorderingRule: ruleMap.size > 0 };
    });

    // Run unified Single Source of Truth pure engine
    const plan = buildSmartReplenishmentPlan(data.productInputs, data.locations, data.branches, {
      windowDays: daysAnalysis,
      targetCoverDays: stockTargetCoverDays,
      purchaseTargetCoverDays: targetCoverageDays,
      defaultLeadTimeDays,
      moneyDigits,
      focusShopLocationId: shopLocationId ?? null,
      includeUntrackedZeroStock,
      hasAnyActiveReorderingRule: data.hasAnyActiveReorderingRule,
    });

    // Apply urgency filter on evaluated products for the Purchase Orders tab
    let filteredPurchaseItems = plan.allEvaluatedProducts;
    if (!includeUntrackedZeroStock) {
      filteredPurchaseItems = filteredPurchaseItems.filter((i) => !i.isUntrackedZeroStock);
    }
    if (urgencyFilter === 'needs_reorder') {
      filteredPurchaseItems = filteredPurchaseItems.filter((i) => i.needsReorder);
    } else if (urgencyFilter === 'out_of_stock') {
      filteredPurchaseItems = filteredPurchaseItems.filter((i) => i.urgency === 'out_of_stock');
    } else if (urgencyFilter === 'critical') {
      filteredPurchaseItems = filteredPurchaseItems.filter((i) => i.urgency === 'critical');
    } else if (urgencyFilter === 'warning') {
      filteredPurchaseItems = filteredPurchaseItems.filter((i) => i.urgency === 'warning');
    }

    // Apply search filter consistently across both tabs
    let warehouseTrips = plan.warehouseTrips;
    if (search) {
      filteredPurchaseItems = filteredPurchaseItems.filter(
        (s) => s.productName.toLowerCase().includes(search) || (s.barcode && s.barcode.toLowerCase().includes(search)),
      );
      warehouseTrips = warehouseTrips
        .map((trip) => {
          const urgentItems = trip.urgentItems.filter(
            (i) => i.productName.toLowerCase().includes(search) || i.barcode.toLowerCase().includes(search),
          );
          const coLoadItems = trip.coLoadItems.filter(
            (i) => i.productName.toLowerCase().includes(search) || i.barcode.toLowerCase().includes(search),
          );
          return {
            ...trip,
            urgentItems,
            coLoadItems,
            totalItemsCount: urgentItems.length + coLoadItems.length,
            totalSuggestedQty:
              urgentItems.reduce((s, i) => s + i.suggestedQty, 0) + coLoadItems.reduce((s, i) => s + i.suggestedQty, 0),
          };
        })
        .filter((trip) => trip.totalItemsCount > 0);
    }

    filteredPurchaseItems.sort((a, b) => {
      if (a.needsReorder !== b.needsReorder) return a.needsReorder ? -1 : 1;
      return compareExternalPurchasePriority(a, b);
    });

    const grouped = groupExternalPurchasesBySupplier(filteredPurchaseItems, moneyDigits);
    const mappedGroups: SupplierReorderGroup[] = grouped.map((g) => ({
      supplierId: g.supplierId,
      supplierName: g.supplierName,
      supplierPhone: g.supplierPhone,
      leadTimeDays: g.leadTimeDays,
      itemsCount: g.itemsCount,
      criticalCount: g.criticalCount,
      totalSuggestedQty: g.totalSuggestedQty,
      totalEstimatedCost: g.totalEstimatedCost,
      items: g.items.map(mapExternalToLegacyItem),
    }));

    const totalEstimatedProcurementCost = roundMoney(
      mappedGroups.reduce((sum, g) => sum + g.totalEstimatedCost, 0),
      moneyDigits,
    );

    return {
      inventoryMode: plan.inventoryMode,
      untrackedInventoryMode: plan.untrackedInventoryMode,
      summary: {
        untrackedInventoryMode: plan.summary.untrackedInventoryMode,
        excludedUntrackedZeroCount: plan.summary.excludedUntrackedZeroCount,
        totalMonitoredProducts: plan.summary.totalMonitoredProducts,
        needsReorderCount: plan.summary.needsReorderCount,
        outOfStockCount: plan.summary.outOfStockCount,
        criticalCount: plan.summary.criticalCount,
        warningCount: plan.summary.warningCount,
        healthyCount: plan.summary.healthyCount,
        overstockedCount: plan.summary.overstockedCount,
        totalEstimatedProcurementCost,
        suppliersCount: mappedGroups.length,
        daysAnalysis,
        targetCoverageDays,
        warehouseTripsCount: warehouseTrips.length,
        urgentTransferItemsCount: warehouseTrips.reduce((s, t) => s + t.urgentItems.length, 0),
        coLoadTransferItemsCount: warehouseTrips.reduce((s, t) => s + t.coLoadItems.length, 0),
        totalTransferQty: warehouseTrips.reduce((s, t) => s + t.totalSuggestedQty, 0),
        imminentCount: plan.imminentWatch.length,
        targetCoverDays: stockTargetCoverDays,
      },
      supplierGroups: mappedGroups,
      allSuggestions: filteredPurchaseItems.map(mapExternalToLegacyItem),
      warehouseTrips,
      imminentWatch: plan.imminentWatch,
      shopLocations: plan.classifiedLocations.shopLocations.map((l) => ({ id: l.id, name: l.name })),
      reserveWarehouses: plan.classifiedLocations.reserveWarehouses.map((l) => ({ id: l.id, name: l.name })),
    };
  }

  /**
   * Generates real Draft Purchase Orders in `purchase_orders` (`PO-YYMMDD-XXXX`) grouped by supplier,
   * with per-tenant advisory lock + Draft Quench (skipping products already sitting in an open draft PO
   * at the same warehouse) so `/purchases/reorder` integrates 100% with `/purchases/orders` and
   * `ReorderingRulesService`.
   */
  async generateDraftPurchaseOrders(
    auth: AuthContext,
    payload: GenerateDraftOrdersDto,
  ): Promise<{
    ok: boolean;
    count: number;
    skippedAlreadyInDraftCount: number;
    createdOrders: Array<Record<string, unknown>>;
    orders: Array<Record<string, unknown>>;
  }> {
    const scope = requireTenantScope(auth);
    const tenantId = scope.tenantId;
    const accountId = scope.accountId;

    if (!payload?.orders || !Array.isArray(payload.orders) || payload.orders.length === 0) {
      throw new AppError('يجب تحديد مورد واحد على الأقل لإنشاء أمر الشراء', 'ORDERS_REQUIRED', 400);
    }

    const moneyDigits = currencyMoneyDigits(await tenantBaseCurrency(this.db, tenantId));

    return this.db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtext(${'reorder-evaluation:' + tenantId}))`.execute(trx);

      // Resolve default receiving location (excluding non-operational locations)
      const defaultLocSetting = await trx
        .selectFrom('settings')
        .select('value')
        .where('key', '=', 'default_receiving_location_id')
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst();
      let defaultLocationId = defaultLocSetting?.value ? Number(defaultLocSetting.value) : null;

      const activeLocations = await trx
        .selectFrom('stock_locations')
        .select(['id', 'name', 'location_type'])
        .where('tenant_id', '=', tenantId)
        .where('is_active', '=', true)
        .orderBy('id', 'asc')
        .execute();

      const operationalLocations = activeLocations.filter(
        (l) => !NON_OPERATIONAL_LOCATION_TYPES.has(String(l.location_type || '')),
      );
      const locationNameMap = new Map<number, string>();
      for (const l of operationalLocations) locationNameMap.set(Number(l.id), String(l.name || 'المخزن الرئيسي'));

      if (!defaultLocationId || !locationNameMap.has(defaultLocationId)) {
        const preferredWh =
          operationalLocations.find((l) => l.location_type === 'internal_warehouse') ?? operationalLocations[0];
        defaultLocationId = preferredWh ? Number(preferredWh.id) : null;
      }

      // Draft Quench: existing open draft PO items for this tenant
      const existingDrafts = await trx
        .selectFrom('purchase_order_items as poi')
        .innerJoin('purchase_orders as po', (j) =>
          j.onRef('po.id', '=', 'poi.purchase_order_id').onRef('po.tenant_id', '=', 'poi.tenant_id'),
        )
        .select(['poi.product_id', 'po.warehouse_id'])
        .where('po.tenant_id', '=', tenantId)
        .where('po.status', '=', 'draft')
        .execute();

      const draftKeys = new Set<string>(
        existingDrafts.map(
          (row) => `${Number(row.product_id)}__${row.warehouse_id != null ? Number(row.warehouse_id) : '*'}`,
        ),
      );
      const hasOpenDraft = (productId: number, warehouseId: number | null): boolean =>
        draftKeys.has(`${productId}__*`) || (warehouseId != null && draftKeys.has(`${productId}__${warehouseId}`));

      // Supplier lookup for denormalized PO headers
      const supplierIds = Array.from(new Set(payload.orders.map((g) => Number(g.supplierId)).filter((id) => id > 0)));
      const supplierRows =
        supplierIds.length > 0
          ? await trx
              .selectFrom('suppliers')
              .select(['id', 'name', 'phone'])
              .where('tenant_id', '=', tenantId)
              .where('id', 'in', supplierIds)
              .execute()
          : [];
      const supplierMap = new Map<number, { name: string; phone: string | null }>();
      for (const s of supplierRows) {
        supplierMap.set(Number(s.id), { name: String(s.name || `مورد #${s.id}`), phone: s.phone || null });
      }

      const tenantTz = await getTenantTimezone(trx, tenantId);
      const createdOrders: Array<Record<string, unknown>> = [];
      let skippedAlreadyInDraftCount = 0;

      for (const group of payload.orders) {
        if (!group.supplierId || !Array.isArray(group.items)) continue;
        const warehouseId = group.locationId || defaultLocationId || null;
        const warehouseName = warehouseId
          ? locationNameMap.get(warehouseId) || `مخزن #${warehouseId}`
          : 'المخزن الرئيسي';

        const validItems: Array<{ productId: number; name: string; qty: number; unitCost: number; total: number }> = [];
        for (const rawItem of group.items) {
          const productId = Number(rawItem.productId);
          const qty = Number(rawItem.qty ?? rawItem.quantity ?? 0);
          if (productId <= 0 || qty <= 0) continue;

          if (hasOpenDraft(productId, warehouseId)) {
            skippedAlreadyInDraftCount += 1;
            continue;
          }

          const unitCost = Number(rawItem.cost ?? rawItem.costPrice ?? 0);
          const total = roundMoney(qty * unitCost, moneyDigits);
          validItems.push({
            productId,
            name: String(rawItem.name || rawItem.productName || `صنف #${productId}`),
            qty,
            unitCost,
            total,
          });
          draftKeys.add(`${productId}__${warehouseId ?? '*'}`);
        }

        if (validItems.length === 0) continue;

        const supplierInfo = supplierMap.get(Number(group.supplierId)) ?? {
          name: `مورد #${group.supplierId}`,
          phone: null,
        };
        const subtotal = roundMoney(
          validItems.reduce((sum, it) => sum + it.total, 0),
          moneyDigits,
        );
        // Fixed note/notes mismatch: accept both `group.note` (sent by SmartReorderPage) and `group.notes`
        const resolvedNote =
          String(group.note || group.notes || payload.notes || '').trim() ||
          'مسودة أمر شراء ذكية - مقترح إعادة الطلب الذكي';

        const insertedOrder = await trx
          .insertInto('purchase_orders')
          .values({
            tenant_id: tenantId,
            account_id: accountId,
            order_number: `PO-TMP-${randomUUID()}`,
            supplier_id: Number(group.supplierId),
            supplier_name: supplierInfo.name,
            supplier_phone: supplierInfo.phone,
            warehouse_id: warehouseId,
            warehouse_name: warehouseName,
            subtotal,
            tax_amount: 0,
            discount_amount: 0,
            total_amount: subtotal,
            status: 'draft',
            notes: resolvedNote,
            created_by: auth.userId ? Number(auth.userId) : null,
          })
          .returningAll()
          .executeTakeFirstOrThrow();

        const orderNumber = formatDailyDocumentNumber('PO', Number(insertedOrder.id), new Date(), 4, tenantTz);
        await trx
          .updateTable('purchase_orders')
          .set({ order_number: orderNumber })
          .where('id', '=', Number(insertedOrder.id))
          .where('tenant_id', '=', tenantId)
          .execute();

        for (const item of validItems) {
          await trx
            .insertInto('purchase_order_items')
            .values({
              tenant_id: tenantId,
              account_id: accountId,
              purchase_order_id: Number(insertedOrder.id),
              product_id: item.productId,
              product_name: item.name,
              quantity: item.qty,
              received_quantity: 0,
              unit_cost: item.unitCost,
              tax_rate: 0,
              discount: 0,
              total: item.total,
              notes: resolvedNote,
            })
            .execute();
        }

        createdOrders.push({
          id: Number(insertedOrder.id),
          docNo: orderNumber,
          orderNumber,
          supplierId: Number(group.supplierId),
          supplierName: supplierInfo.name,
          total: subtotal,
          itemsCount: validItems.length,
          status: 'draft',
          lifecycleStatus: 'purchase_order',
        });
      }

      return {
        ok: true,
        count: createdOrders.length,
        skippedAlreadyInDraftCount,
        createdOrders,
        orders: createdOrders,
      };
    });
  }
}
