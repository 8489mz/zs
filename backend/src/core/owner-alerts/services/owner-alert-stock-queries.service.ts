import { Inject, Injectable } from '@nestjs/common';
import { KYSELY_DB } from '../../../database/database.constants';
import { sql, type Kysely } from '../../../database/kysely';
import type { Database } from '../../../database/database.types';
import {
  buildSmartReplenishmentPlan,
  classifyOperationalLocations,
  INBOUND_SUPPLY_MOVEMENT_TYPES,
  type ActiveBranchInput,
  type OperationalLocationInput,
  type SmartReplenishmentOptions,
  type SmartReplenishmentPlanResult,
  type SmartReplenishmentProductInput,
} from '../../../common/utils/smart-replenishment.engine';
import {
  collectPackagingUnits,
  pickDefaultPackagingUnit,
  type PackagingUnit,
} from '../../../common/utils/packaging-units.util';
import { num, runBoundedReadOnly } from './owner-alert-sql.util';

type Row = Record<string, unknown>;

const INCOMING_PO_STATUSES = ['pending_approval', 'confirmed', 'partially_received'];

/**
 * Read-only smart inventory & multi-warehouse replenishment query service for Owner Radar.
 *
 * Guarantees:
 * - Zero writes, zero impact on POS hot-path.
 * - Runs inside `SET TRANSACTION READ ONLY` + `SET LOCAL statement_timeout = 2000ms`.
 * - Uses the exact same pure `buildSmartReplenishmentPlan()` engine as `/purchases/reorder`
 *   so Web and Telegram figures match 100%.
 * - Enriches last supplier & last purchase cost via indexed `DISTINCT ON` ONLY for the top 10
 *   external purchase items.
 */
@Injectable()
export class OwnerAlertStockQueriesService {
  constructor(@Inject(KYSELY_DB) private readonly db: Kysely<Database>) {}

  async computeSmartStockPlan(
    tenantId: string,
    options: SmartReplenishmentOptions = {},
    now = new Date(),
  ): Promise<SmartReplenishmentPlanResult> {
    const windowDays = Math.max(1, Number(options.windowDays ?? 14));
    const windowStart = new Date(now.getTime() - windowDays * 24 * 60 * 60 * 1000);

    return runBoundedReadOnly(this.db, async (trx) => {
      const tableRes = await sql<{ tablename: string }>`
        SELECT tablename FROM pg_tables WHERE schemaname = 'public'
      `.execute(trx);
      const tables = new Set(tableRes.rows.map((r) => String(r.tablename)));

      const prodColsRes = await sql<{ column_name: string }>`
        SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'products'
      `.execute(trx);
      const prodCols = new Set(prodColsRes.rows.map((r) => String(r.column_name)));

      const locations: OperationalLocationInput[] = tables.has('stock_locations')
        ? (
            await sql<Row>`
              SELECT id, name, code, branch_id, location_type, is_active
              FROM stock_locations
              WHERE tenant_id = ${tenantId} AND is_active = TRUE
              ORDER BY id ASC
            `.execute(trx)
          ).rows.map((r) => ({
            id: num(r.id),
            name: String(r.name || `موقع #${num(r.id)}`),
            code: r.code ? String(r.code) : null,
            branchId: r.branch_id != null ? num(r.branch_id) : null,
            locationType: String(r.location_type || 'internal_warehouse'),
            isActive: r.is_active !== false,
          }))
        : [];

      const branches: ActiveBranchInput[] = tables.has('branches')
        ? (
            await sql<Row>`
              SELECT id, name, default_stock_location_id, is_active
              FROM branches
              WHERE tenant_id = ${tenantId} AND is_active = TRUE
              ORDER BY id ASC
            `.execute(trx)
          ).rows.map((r) => ({
            id: num(r.id),
            name: String(r.name || ''),
            defaultStockLocationId: r.default_stock_location_id != null ? num(r.default_stock_location_id) : null,
            isActive: r.is_active !== false,
          }))
        : [];

      const hasCategories = tables.has('product_categories') && prodCols.has('category_id');
      const hasSuppliers = tables.has('suppliers') && prodCols.has('supplier_id');

      const prodRes = await sql<Row>`
        SELECT p.id, p.name,
               ${prodCols.has('barcode') ? sql`p.barcode` : sql`NULL`} AS barcode,
               p.stock_qty,
               ${prodCols.has('reserved_qty') ? sql`COALESCE(p.reserved_qty, 0)` : sql`0`} AS reserved_qty,
               p.min_stock_qty,
               ${prodCols.has('cost_price') ? sql`COALESCE(p.cost_price, 0)` : sql`0`} AS cost_price,
               ${prodCols.has('retail_price') ? sql`COALESCE(p.retail_price, 0)` : sql`0`} AS retail_price,
               ${prodCols.has('supplier_id') ? sql`p.supplier_id` : sql`NULL`} AS supplier_id,
               ${prodCols.has('default_location_id') ? sql`p.default_location_id` : sql`NULL`} AS default_location_id,
               ${prodCols.has('item_type') ? sql`p.item_type` : sql`'product'`} AS item_type,
               p.is_active,
               ${hasCategories ? sql`pc.name` : sql`NULL`} AS category_name,
               ${hasSuppliers ? sql`s.name` : sql`NULL`} AS supplier_name,
               ${hasSuppliers ? sql`s.phone` : sql`NULL`} AS supplier_phone,
               ${hasSuppliers ? sql`s.metadata` : sql`NULL`} AS supplier_metadata
        FROM products p
        ${hasCategories ? sql`LEFT JOIN product_categories pc ON pc.id = p.category_id AND pc.tenant_id = p.tenant_id` : sql``}
        ${hasSuppliers ? sql`LEFT JOIN suppliers s ON s.id = p.supplier_id AND s.tenant_id = p.tenant_id` : sql``}
        WHERE p.tenant_id = ${tenantId} AND p.is_active = TRUE
          ${prodCols.has('item_type') ? sql`AND p.item_type = 'product'` : sql``}
        ORDER BY p.id ASC
      `.execute(trx);

      if (prodRes.rows.length === 0) {
        return buildSmartReplenishmentPlan([], locations, branches, options);
      }

      const locStockByProd = new Map<number, Array<{ locationId: number; qty: number; reservedQty: number }>>();
      if (tables.has('product_location_stock')) {
        const locStockRes = await sql<Row>`
          SELECT product_id, location_id, qty, COALESCE(reserved_qty, 0) AS reserved_qty
          FROM product_location_stock
          WHERE tenant_id = ${tenantId} AND location_id IS NOT NULL
        `.execute(trx);
        for (const r of locStockRes.rows) {
          const pid = num(r.product_id);
          const list = locStockByProd.get(pid) || [];
          list.push({ locationId: num(r.location_id), qty: num(r.qty), reservedQty: num(r.reserved_qty) });
          locStockByProd.set(pid, list);
        }
      }

      const soldMap = new Map<number, number>();
      if (tables.has('sales') && tables.has('sale_items')) {
        const salesRes = await sql<Row>`
          SELECT si.product_id, COALESCE(SUM(si.qty), 0) AS sold_qty
          FROM sales s
          INNER JOIN sale_items si ON si.sale_id = s.id AND si.tenant_id = s.tenant_id
          WHERE s.tenant_id = ${tenantId}
            AND s.status = 'posted'
            AND s.created_at >= ${windowStart}
            AND s.created_at <= ${now}
            AND si.product_id IS NOT NULL
          GROUP BY si.product_id
        `.execute(trx);
        for (const r of salesRes.rows) soldMap.set(num(r.product_id), num(r.sold_qty));
      }

      const retMap = new Map<number, number>();
      if (tables.has('return_documents') && tables.has('return_items')) {
        const returnsRes = await sql<Row>`
          SELECT ri.product_id, COALESCE(SUM(ri.qty), 0) AS returned_qty
          FROM return_documents rd
          INNER JOIN return_items ri ON ri.return_document_id = rd.id AND ri.tenant_id = rd.tenant_id
          WHERE rd.tenant_id = ${tenantId}
            AND rd.return_type = 'sale'
            AND rd.created_at >= ${windowStart}
            AND rd.created_at <= ${now}
            AND ri.product_id IS NOT NULL
          GROUP BY ri.product_id
        `.execute(trx);
        for (const r of returnsRes.rows) retMap.set(num(r.product_id), num(r.returned_qty));
      }

      const ruleMap = new Map<
        number,
        { minQty: number; maxQty: number; qtyMultiple: number; warehouseId: number | null }
      >();
      if (tables.has('reordering_rules')) {
        const rulesRes = await sql<Row>`
          SELECT product_id, warehouse_id, min_qty, max_qty, qty_multiple
          FROM reordering_rules
          WHERE tenant_id = ${tenantId} AND is_active = TRUE
          ORDER BY id DESC
        `.execute(trx);
        for (const r of rulesRes.rows) {
          const pid = num(r.product_id);
          if (!ruleMap.has(pid)) {
            ruleMap.set(pid, {
              minQty: num(r.min_qty),
              maxQty: num(r.max_qty),
              qtyMultiple: Math.max(1, num(r.qty_multiple)),
              warehouseId: r.warehouse_id != null ? num(r.warehouse_id) : null,
            });
          }
        }
      }

      const incomingMap = new Map<number, number>();
      if (tables.has('purchase_orders') && tables.has('purchase_order_items')) {
        const incomingRes = await sql<Row>`
          SELECT poi.product_id,
                 COALESCE(SUM(GREATEST(0, CAST(poi.quantity AS numeric) - CAST(poi.received_quantity AS numeric))), 0) AS incoming_qty
          FROM purchase_orders po
          INNER JOIN purchase_order_items poi ON poi.purchase_order_id = po.id AND poi.tenant_id = po.tenant_id
          WHERE po.tenant_id = ${tenantId}
            AND po.status IN (${sql.join(INCOMING_PO_STATUSES.map((s) => sql`${s}`))})
            AND poi.product_id IS NOT NULL
          GROUP BY poi.product_id
        `.execute(trx);
        for (const r of incomingRes.rows) incomingMap.set(num(r.product_id), num(r.incoming_qty));
      }

      const packByProd = new Map<number, PackagingUnit[]>();
      if (tables.has('product_units')) {
        const unitsRes = await sql<Row>`
          SELECT product_id, name, multiplier, is_sale_unit_default
          FROM product_units
          WHERE tenant_id = ${tenantId} AND multiplier > 1
          ORDER BY multiplier ASC
        `.execute(trx);
        for (const r of unitsRes.rows) {
          const pid = num(r.product_id);
          const list = packByProd.get(pid) || [];
          list.push({
            name: String(r.name || 'كرتونة'),
            multiplier: num(r.multiplier),
            isSaleUnitDefault: Boolean(r.is_sale_unit_default),
          });
          packByProd.set(pid, list);
        }
      }

      // Single indexed query to detect zero-stock products that previously had genuine inbound stock
      // (skipped entirely for untracked/negative-stock tenants or when no zero-stock product has min=0).
      const priorSupplyIds = new Set<number>();
      const opLocIds = classifyOperationalLocations(locations, branches).operationalLocationIds;
      let hasAnyPositiveOrTracked = ruleMap.size > 0;
      let hasZeroStockWithoutMin = false;
      for (const p of prodRes.rows) {
        const pid = num(p.id);
        const locRows = locStockByProd.get(pid);
        let opAvail = 0;
        if (locRows && locRows.length > 0) {
          for (const lr of locRows) {
            if (opLocIds.has(lr.locationId)) opAvail += Math.max(0, lr.qty - Math.max(0, lr.reservedQty));
          }
        } else {
          opAvail = Math.max(0, num(p.stock_qty) - Math.max(0, num(p.reserved_qty)));
        }
        const effMin =
          (ruleMap.get(pid)?.minQty ?? 0) > 0 ? Number(ruleMap.get(pid)?.minQty) : Math.max(0, num(p.min_stock_qty));
        if (opAvail > 0 || effMin > 0) hasAnyPositiveOrTracked = true;
        if (opAvail <= 0 && effMin <= 0) hasZeroStockWithoutMin = true;
      }
      if (hasAnyPositiveOrTracked && hasZeroStockWithoutMin) {
        if (tables.has('stock_movements')) {
          // Uses idx_stock_mov_tenant_type_created (tenant_id, movement_type, created_at DESC)
          const supplyRes = await sql<Row>`
            SELECT DISTINCT product_id
            FROM stock_movements
            WHERE tenant_id = ${tenantId}
              AND movement_type IN (${sql.join(INBOUND_SUPPLY_MOVEMENT_TYPES.map((t) => sql`${t}`))})
              AND qty > 0
              AND product_id IS NOT NULL
          `.execute(trx);
          for (const r of supplyRes.rows) priorSupplyIds.add(num(r.product_id));
        } else if (tables.has('purchase_items') && tables.has('purchases')) {
          // Fallback for minimal test harnesses without stock_movements (uses idx_purchase_items_tenant_product_desc)
          const supplyRes = await sql<Row>`
            SELECT DISTINCT pi.product_id
            FROM purchase_items pi
            INNER JOIN purchases pu ON pu.id = pi.purchase_id AND pu.tenant_id = pi.tenant_id
            WHERE pi.tenant_id = ${tenantId}
              AND pi.product_id IS NOT NULL
              AND COALESCE(pu.status, '') <> 'cancelled'
          `.execute(trx);
          for (const r of supplyRes.rows) priorSupplyIds.add(num(r.product_id));
        }
      }

      const productInputs: SmartReplenishmentProductInput[] = prodRes.rows.map((p) => {
        const pid = num(p.id);
        let leadTime: number | null = null;
        if (p.supplier_metadata && typeof p.supplier_metadata === 'object') {
          const md = p.supplier_metadata as Record<string, unknown>;
          const parsed = Number(md.leadTimeDays || md.lead_time_days || 0);
          if (Number.isFinite(parsed) && parsed > 0) leadTime = parsed;
        }
        const units = packByProd.get(pid);
        const chosenPack = units ? pickDefaultPackagingUnit(collectPackagingUnits(units)) : null;

        return {
          productId: pid,
          productName: String(p.name || `صنف #${pid}`),
          barcode: p.barcode ? String(p.barcode) : null,
          categoryName: p.category_name ? String(p.category_name) : null,
          itemType: String(p.item_type || 'product'),
          isActive: p.is_active !== false,
          globalStockQty: num(p.stock_qty),
          globalReservedQty: num(p.reserved_qty),
          minStockQty: num(p.min_stock_qty),
          costPrice: num(p.cost_price),
          retailPrice: num(p.retail_price),
          defaultLocationId: p.default_location_id != null ? num(p.default_location_id) : null,
          supplierId: p.supplier_id != null ? num(p.supplier_id) : null,
          supplierName: p.supplier_name ? String(p.supplier_name) : null,
          supplierPhone: p.supplier_phone ? String(p.supplier_phone) : null,
          supplierLeadTimeDays: leadTime,
          locationStocks: locStockByProd.get(pid) || [],
          reorderingRule: ruleMap.get(pid) || null,
          incomingPoQty: incomingMap.get(pid) || 0,
          grossSoldInWindow: soldMap.get(pid) || 0,
          returnedInWindow: retMap.get(pid) || 0,
          packUnit: chosenPack,
          hasPriorSupply: priorSupplyIds.has(pid),
        };
      });

      const plan = buildSmartReplenishmentPlan(productInputs, locations, branches, {
        ...options,
        windowDays,
        hasAnyActiveReorderingRule: ruleMap.size > 0,
      });

      // Bounded post-ranking enrichment: DISTINCT ON last supplier & cost ONLY for top 10 purchase items
      const top10Ids = plan.externalPurchases.slice(0, 10).map((i) => i.productId);
      if (top10Ids.length > 0 && tables.has('purchase_items') && tables.has('purchases')) {
        const lastPurchRes = await sql<Row>`
          SELECT DISTINCT ON (pi.product_id)
                 pi.product_id, pi.unit_cost, pu.supplier_id,
                 ${tables.has('suppliers') ? sql`s.name` : sql`NULL`} AS supplier_name,
                 ${tables.has('suppliers') ? sql`s.phone` : sql`NULL`} AS supplier_phone
          FROM purchase_items pi
          INNER JOIN purchases pu ON pu.id = pi.purchase_id AND pu.tenant_id = pi.tenant_id
          ${tables.has('suppliers') ? sql`LEFT JOIN suppliers s ON s.id = pu.supplier_id AND s.tenant_id = pu.tenant_id` : sql``}
          WHERE pi.tenant_id = ${tenantId}
            AND pi.product_id IN (${sql.join(top10Ids.map((id) => sql`${id}`))})
            AND COALESCE(pu.status, '') <> 'cancelled'
          ORDER BY pi.product_id, pi.id DESC
        `.execute(trx);

        const lastMap = new Map<
          number,
          { unitCost: number; supplierId: number | null; supplierName: string; supplierPhone: string }
        >();
        for (const r of lastPurchRes.rows) {
          lastMap.set(num(r.product_id), {
            unitCost: num(r.unit_cost),
            supplierId: r.supplier_id != null ? num(r.supplier_id) : null,
            supplierName: r.supplier_name ? String(r.supplier_name) : '',
            supplierPhone: r.supplier_phone ? String(r.supplier_phone) : '',
          });
        }

        for (const item of plan.externalPurchases.slice(0, 10)) {
          const last = lastMap.get(item.productId);
          if (!last) continue;
          if (!item.supplierId && last.supplierId) {
            item.supplierId = last.supplierId;
            item.supplierName = last.supplierName || item.supplierName;
            item.supplierPhone = last.supplierPhone || item.supplierPhone;
          }
          if (last.unitCost > 0) {
            item.unitCost = last.unitCost;
          }
        }
      }

      return plan;
    });
  }
}
