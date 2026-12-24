import { Kysely, sql } from '../../../database/kysely';
import { Database } from '../../../database/database.types';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../../core/auth/utils/tenant-boundary';
import {
  isSellableLocationType,
  NEVER_SELLABLE_LOCATION_TYPES,
} from '../../../common/engines/branch-sellable-locations.engine';
import {
  loadOperationalSellableStockMap,
  type OperationalSellableStockSnapshot,
} from '../../../common/utils/operational-sellable-stock';
import { runReadOnlyReport } from '../../../common/utils/read-only-report-tx';
import { isBranchRestricted, reportBranchPredicate } from '../../../common/utils/report-branch-scope.util';
import { ReportRangeQueryDto } from '../dto/report-query.dto';
import { buildPagination } from './reports-range.helper';
import { buildReportListState, buildTenantPredicate } from './reports-query.helper';
import {
  buildInventoryLocationHighlights,
  buildInventoryReportItems,
  buildInventorySummary,
  type InventoryLocationBreakdownRow,
  type InventoryLocationHighlightRow,
  type InventoryReportProductRow,
} from './reports-inventory.helper';

/**
 * Executes `/api/reports/inventory` inside a READ ONLY transaction with bounded
 * `statement_timeout`. Preserves full backwards compatibility on `stock` / `stockQty`
 * while enriching every item and summary with operational sellable metrics
 * (`operationalSellableQty`, `operationalOnHandQty`, `nonSellableQty`, `reservedQty`)
 * excluding `NEVER_SELLABLE_TYPES` (`damaged`, `in_transit`, `quarantine`, `van_stock`)
 * when `locationId` is not explicitly specified.
 */
export async function executeInventoryReport(
  rootDb: Kysely<Database>,
  query: ReportRangeQueryDto,
  auth: AuthContext,
  fetchLocationBreakdown?: (db: Kysely<Database>, productIds: number[]) => Promise<InventoryLocationBreakdownRow[]>,
): Promise<Record<string, unknown>> {
  const scope = requireTenantScope(auth);
  const tenantId = scope.tenantId;
  const tenantPredicate = (alias?: string) => buildTenantPredicate(tenantId, alias);
  const { search, searchPattern, filter, page, pageSize } = buildReportListState(query, 20, { includeRange: false });

  const byBranch = Number(query.branchId || 0) > 0 || isBranchRestricted(query);
  // Per-location stock reads only; product-level totals (products.stock_qty) stay tenant-wide.
  const scopeStock = (qb: any) => (byBranch ? qb.where(reportBranchPredicate(query, 'pls.branch_id')) : qb);

  return runReadOnlyReport(rootDb, async (db) => {
    const canExecuteRawSql = typeof (db as unknown as { getExecutor?: unknown })?.getExecutor === 'function';

    let countQuery: any = db
      .selectFrom('products as p')
      .leftJoin('product_categories as c', (join: any) =>
        join.onRef('c.id', '=', 'p.category_id').onRef('c.tenant_id', '=', 'p.tenant_id'),
      )
      .leftJoin('suppliers as s', (join: any) =>
        join.onRef('s.id', '=', 'p.supplier_id').onRef('s.tenant_id', '=', 'p.tenant_id'),
      )
      .where('p.is_active', '=', true)
      .where(tenantPredicate('p'));

    let rowsQuery: any = db
      .selectFrom('products as p')
      .leftJoin('product_categories as c', (join: any) =>
        join.onRef('c.id', '=', 'p.category_id').onRef('c.tenant_id', '=', 'p.tenant_id'),
      )
      .leftJoin('suppliers as s', (join: any) =>
        join.onRef('s.id', '=', 'p.supplier_id').onRef('s.tenant_id', '=', 'p.tenant_id'),
      )
      .select([
        'p.id',
        'p.name',
        query.locationId ? sql<number>`coalesce(pls.qty, 0)`.as('stock_qty') : 'p.stock_qty',
        'p.min_stock_qty',
        'p.retail_price',
        'p.cost_price',
        'c.name as category_name',
        's.name as supplier_name',
      ])
      .where('p.is_active', '=', true)
      .where(tenantPredicate('p'));

    if (query.locationId) {
      countQuery = countQuery
        .leftJoin('product_location_stock as pls', (join: any) =>
          join.onRef('pls.product_id', '=', 'p.id').onRef('pls.tenant_id', '=', 'p.tenant_id'),
        )
        .where('pls.location_id', '=', query.locationId);
      countQuery = scopeStock(countQuery);
      rowsQuery = rowsQuery
        .leftJoin('product_location_stock as pls', (join: any) =>
          join.onRef('pls.product_id', '=', 'p.id').onRef('pls.tenant_id', '=', 'p.tenant_id'),
        )
        .where('pls.location_id', '=', query.locationId);
      rowsQuery = scopeStock(rowsQuery);
    }

    if (search) {
      countQuery = countQuery.where((eb: any) =>
        eb.or([
          eb(sql`lower(p.name)`, 'like', searchPattern!),
          eb(sql`lower(coalesce(c.name, ''))`, 'like', searchPattern!),
          eb(sql`lower(coalesce(s.name, ''))`, 'like', searchPattern!),
        ]),
      );
      rowsQuery = rowsQuery.where((eb: any) =>
        eb.or([
          eb(sql`lower(p.name)`, 'like', searchPattern!),
          eb(sql`lower(coalesce(c.name, ''))`, 'like', searchPattern!),
          eb(sql`lower(coalesce(s.name, ''))`, 'like', searchPattern!),
        ]),
      );
    }

    if (filter === 'attention') {
      if (query.locationId) {
        countQuery = countQuery.whereRef('pls.qty', '<=', 'p.min_stock_qty');
        rowsQuery = rowsQuery.whereRef('pls.qty', '<=', 'p.min_stock_qty');
      } else {
        countQuery = countQuery.whereRef('p.stock_qty', '<=', 'p.min_stock_qty');
        rowsQuery = rowsQuery.whereRef('p.stock_qty', '<=', 'p.min_stock_qty');
      }
    }
    if (filter === 'out') {
      if (query.locationId) {
        countQuery = countQuery.where('pls.qty', '<=', 0);
        rowsQuery = rowsQuery.where('pls.qty', '<=', 0);
      } else {
        countQuery = countQuery.where('p.stock_qty', '<=', 0);
        rowsQuery = rowsQuery.where('p.stock_qty', '<=', 0);
      }
    }
    if (filter === 'low') {
      if (query.locationId) {
        countQuery = countQuery.where('pls.qty', '>', 0).whereRef('pls.qty', '<=', 'p.min_stock_qty');
        rowsQuery = rowsQuery.where('pls.qty', '>', 0).whereRef('pls.qty', '<=', 'p.min_stock_qty');
      } else {
        countQuery = countQuery.where('p.stock_qty', '>', 0).whereRef('p.stock_qty', '<=', 'p.min_stock_qty');
        rowsQuery = rowsQuery.where('p.stock_qty', '>', 0).whereRef('p.stock_qty', '<=', 'p.min_stock_qty');
      }
    }
    if (filter === 'dead') {
      const days = Math.max(7, Math.min(365, Number(query.days || 60)));
      const cutoffDate = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
      const deadCondition = sql<boolean>`NOT EXISTS (
        SELECT 1 FROM sale_items si
        INNER JOIN sales sa ON sa.id = si.sale_id AND si.tenant_id = sa.tenant_id
        WHERE si.product_id = p.id
          AND sa.status = 'posted'
          AND sa.created_at >= ${cutoffDate}
          AND sa.tenant_id = ${tenantId}
      )`;
      if (query.locationId) {
        countQuery = countQuery.where('pls.qty', '>', 0).where(deadCondition);
        rowsQuery = rowsQuery.where('pls.qty', '>', 0).where(deadCondition);
      } else {
        countQuery = countQuery.where('p.stock_qty', '>', 0).where(deadCondition);
        rowsQuery = rowsQuery.where('p.stock_qty', '>', 0).where(deadCondition);
      }
    }

    const totalRow = await countQuery.select(sql<number>`count(*)`.as('count')).executeTakeFirst();
    const totalItems = Number((totalRow as { count?: number | string | null } | undefined)?.count || 0);
    const pagination = buildPagination(page, pageSize, totalItems);
    const rows = await rowsQuery
      .orderBy(query.locationId ? 'pls.qty' : 'p.stock_qty', 'asc')
      .orderBy('p.id', 'asc')
      .limit(pageSize)
      .offset((pagination.page - 1) * pageSize)
      .execute();

    const productIds = rows.map((row: any) => Number(row.id || 0)).filter((value: number) => value > 0);

    let locationBreakdownRows: InventoryLocationBreakdownRow[] = [];
    if (productIds.length) {
      if (fetchLocationBreakdown) {
        locationBreakdownRows = await fetchLocationBreakdown(db, productIds);
      } else {
        let locationBreakdownQuery = db
          .selectFrom('product_location_stock as pls')
          .leftJoin('stock_locations as l', (join: any) =>
            join.onRef('l.id', '=', 'pls.location_id').onRef('l.tenant_id', '=', 'pls.tenant_id'),
          )
          .leftJoin('branches', (join: any) =>
            join.onRef('branches.id', '=', 'pls.branch_id').onRef('branches.tenant_id', '=', 'pls.tenant_id'),
          )
          .select([
            'pls.product_id',
            'pls.location_id',
            'pls.branch_id',
            'pls.qty',
            'l.name as location_name',
            sql<string | null>`NULLIF(to_jsonb(l)->>'location_type', '')`.as('location_type'),
            sql<
              boolean | null
            >`CASE WHEN l.id IS NULL THEN TRUE ELSE COALESCE((to_jsonb(l)->>'is_active')::boolean, TRUE) END`.as(
              'is_active',
            ),
            'branches.name as branch_name',
          ])
          .where('pls.product_id', 'in', productIds)
          .where(tenantPredicate('pls'));

        if (query.locationId) {
          locationBreakdownQuery = locationBreakdownQuery.where('pls.location_id', '=', query.locationId);
        }
        locationBreakdownQuery = scopeStock(locationBreakdownQuery);

        locationBreakdownRows = (await locationBreakdownQuery
          .orderBy('pls.product_id', 'asc')
          .orderBy('pls.qty', 'desc')
          .execute()) as InventoryLocationBreakdownRow[];
      }
    }

    let operationalStockMap: Map<number, OperationalSellableStockSnapshot> | undefined;
    if (!query.locationId && canExecuteRawSql && productIds.length > 0) {
      operationalStockMap = await loadOperationalSellableStockMap(db, tenantId, productIds);
    }

    let trackedLocations = 0;
    let locationHighlights: Array<Record<string, unknown>> = [];

    if (canExecuteRawSql) {
      const locationCondition = query.locationId ? sql`and pls.location_id = ${query.locationId}` : sql``;
      const locationHighlightsResult = await sql<{
        location_id: number;
        location_name: string | null;
        location_type: string | null;
        is_active: boolean | null;
        branch_id: number | null;
        branch_name: string | null;
        total_qty: number;
        tracked_products: number;
        attention_items: number;
        low_stock_items: number;
        out_of_stock_items: number;
        tracked_locations: number;
      }>`
        select pls.location_id, l.name as location_name,
               NULLIF(to_jsonb(l)->>'location_type', '') as location_type,
               COALESCE((to_jsonb(l)->>'is_active')::boolean, TRUE) as is_active,
               pls.branch_id, b.name as branch_name,
               sum(pls.qty) as total_qty, count(*)::int as tracked_products,
               count(*) filter (where pls.qty <= p.min_stock_qty)::int as attention_items,
               count(*) filter (where pls.qty > 0 and pls.qty <= p.min_stock_qty)::int as low_stock_items,
               count(*) filter (where pls.qty <= 0)::int as out_of_stock_items,
               count(*) over()::int as tracked_locations
        from product_location_stock pls
        join products p on p.id = pls.product_id and p.tenant_id = pls.tenant_id
        left join stock_locations l on l.id = pls.location_id and l.tenant_id = pls.tenant_id
        left join branches b on b.id = pls.branch_id and b.tenant_id = pls.tenant_id
        where pls.tenant_id = ${tenantId} and pls.location_id is not null and p.is_active = true
        ${locationCondition}
        ${byBranch ? sql`and ${reportBranchPredicate(query, 'pls.branch_id')}` : sql``}
        group by pls.location_id, l.name, to_jsonb(l)->>'location_type', (to_jsonb(l)->>'is_active')::boolean, pls.branch_id, b.name
        order by attention_items desc, total_qty desc, location_name asc
        limit 5
      `.execute(db);

      trackedLocations = Number(locationHighlightsResult.rows[0]?.tracked_locations || 0);
      locationHighlights = locationHighlightsResult.rows.map((row) => ({
        locationId: String(row.location_id),
        locationName: row.location_name || `الموقع #${row.location_id}`,
        ...(row.location_type ? { locationType: row.location_type } : {}),
        isSellable: row.is_active !== false && isSellableLocationType(row.location_type),
        branchId: row.branch_id ? String(row.branch_id) : '',
        branchName: row.branch_name || '',
        totalQty: Number(row.total_qty || 0),
        trackedProducts: Number(row.tracked_products || 0),
        attentionItems: Number(row.attention_items || 0),
        lowStockItems: Number(row.low_stock_items || 0),
        outOfStockItems: Number(row.out_of_stock_items || 0),
      }));
    } else {
      const built = buildInventoryLocationHighlights(locationBreakdownRows as InventoryLocationHighlightRow[]);
      trackedLocations = built.trackedLocations;
      locationHighlights = built.highlights as unknown as Array<Record<string, unknown>>;
    }

    const items = buildInventoryReportItems(
      rows as InventoryReportProductRow[],
      locationBreakdownRows as InventoryLocationBreakdownRow[],
      operationalStockMap,
    );

    let outOfStockQuery: any = db
      .selectFrom('products as p')
      .select(sql<number>`count(*)`.as('count'))
      .where('p.is_active', '=', true)
      .where(tenantPredicate('p'));

    if (query.locationId) {
      outOfStockQuery = outOfStockQuery
        .leftJoin('product_location_stock as pls', (join: any) =>
          join.onRef('pls.product_id', '=', 'p.id').onRef('pls.tenant_id', '=', 'p.tenant_id'),
        )
        .where('pls.location_id', '=', query.locationId)
        .where((eb: any) => eb.or([eb('pls.qty', '<=', 0), eb('pls.qty', 'is', null)]));
      outOfStockQuery = scopeStock(outOfStockQuery);
    } else {
      outOfStockQuery = outOfStockQuery.where('p.stock_qty', '<=', 0);
    }
    const outOfStockRow = await outOfStockQuery.executeTakeFirst();

    let lowStockQuery: any = db
      .selectFrom('products as p')
      .select(sql<number>`count(*)`.as('count'))
      .where('p.is_active', '=', true)
      .where(tenantPredicate('p'));

    if (query.locationId) {
      lowStockQuery = lowStockQuery
        .innerJoin('product_location_stock as pls', (join: any) =>
          join.onRef('pls.product_id', '=', 'p.id').onRef('pls.tenant_id', '=', 'p.tenant_id'),
        )
        .where('pls.location_id', '=', query.locationId)
        .where('pls.qty', '>', 0)
        .whereRef('pls.qty', '<=', 'p.min_stock_qty');
      lowStockQuery = scopeStock(lowStockQuery);
    } else {
      lowStockQuery = lowStockQuery.where('p.stock_qty', '>', 0).whereRef('p.stock_qty', '<=', 'p.min_stock_qty');
    }
    const lowStockRow = await lowStockQuery.executeTakeFirst();

    let totalActiveQuery: any = db
      .selectFrom('products as p')
      .select(sql<number>`count(*)`.as('count'))
      .where('p.is_active', '=', true)
      .where(tenantPredicate('p'));

    if (query.locationId) {
      totalActiveQuery = totalActiveQuery
        .innerJoin('product_location_stock as pls', (join: any) =>
          join.onRef('pls.product_id', '=', 'p.id').onRef('pls.tenant_id', '=', 'p.tenant_id'),
        )
        .where('pls.location_id', '=', query.locationId);
      totalActiveQuery = scopeStock(totalActiveQuery);
    }
    const totalActiveRow = await totalActiveQuery.executeTakeFirst();

    const outOfStock = Number((outOfStockRow as { count?: number | string | null } | undefined)?.count || 0);
    const lowStock = Number((lowStockRow as { count?: number | string | null } | undefined)?.count || 0);
    const totalActive = Number((totalActiveRow as { count?: number | string | null } | undefined)?.count || 0);

    let operationalSummary:
      { operationalOutOfStock: number; operationalLowStock: number; totalNonSellableQty: number } | undefined;

    if (!query.locationId && canExecuteRawSql) {
      const excludedTypes = sql.join(NEVER_SELLABLE_LOCATION_TYPES.map((t) => sql`${t}`));
      const opSummaryRow = (
        await sql<{
          operational_out_of_stock: number;
          operational_low_stock: number;
          total_non_sellable_qty: number;
        }>`
          WITH non_sellable AS (
            SELECT
              pls.product_id,
              COALESCE(SUM(pls.qty), 0)::numeric AS non_sellable_qty
            FROM product_location_stock pls
            JOIN stock_locations sl
              ON sl.id = pls.location_id
             AND sl.tenant_id = pls.tenant_id
            WHERE pls.tenant_id = ${tenantId}
              AND pls.location_id IS NOT NULL
              AND (
                COALESCE((to_jsonb(sl)->>'is_active')::boolean, TRUE) = FALSE
                OR COALESCE(to_jsonb(sl)->>'location_type', '') IN (${excludedTypes})
              )
            GROUP BY pls.product_id
          ),
          evaluated AS (
            SELECT
              p.id,
              p.min_stock_qty,
              COALESCE(ns.non_sellable_qty, 0)::numeric AS non_sellable_qty,
              GREATEST(
                0::numeric,
                COALESCE(p.stock_qty, 0) - COALESCE(ns.non_sellable_qty, 0)
                  - GREATEST(0::numeric, COALESCE(NULLIF(to_jsonb(p)->>'reserved_qty', '')::numeric, 0))
              ) AS op_sellable_qty
            FROM products p
            LEFT JOIN non_sellable ns ON ns.product_id = p.id
            WHERE p.tenant_id = ${tenantId}
              AND p.is_active = TRUE
          )
          SELECT
            COUNT(*) FILTER (WHERE op_sellable_qty <= 0)::int AS operational_out_of_stock,
            COUNT(*) FILTER (WHERE op_sellable_qty > 0 AND op_sellable_qty <= COALESCE(min_stock_qty, 0))::int AS operational_low_stock,
            COALESCE(SUM(non_sellable_qty), 0)::numeric AS total_non_sellable_qty
          FROM evaluated
        `.execute(db)
      ).rows[0];

      if (opSummaryRow) {
        operationalSummary = {
          operationalOutOfStock: Number(opSummaryRow.operational_out_of_stock || 0),
          operationalLowStock: Number(opSummaryRow.operational_low_stock || 0),
          totalNonSellableQty: Number(opSummaryRow.total_non_sellable_qty || 0),
        };
      }
    }

    return {
      items,
      pagination,
      summary: {
        ...buildInventorySummary(totalItems, outOfStock, lowStock, totalActive, trackedLocations),
        ...(operationalSummary || {}),
      },
      locationHighlights,
      scope,
    };
  });
}
