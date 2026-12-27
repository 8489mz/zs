import { type Kysely, sql } from '../../database/kysely';
import { Database } from '../../database/database.types';
import { discountedSaleSql } from './sales-discount-filter.helper';
import { todayTenantDate } from './tenant-timezone.util';
import { isBranchRestricted, reportBranchPredicate } from './report-branch-scope.util';
import { exactBaseQty } from './unit-base-qty.util';
export interface VanReturnsScopeQuery {
  branchId?: number;
  locationId?: number;
  userId?: number;
  deliveryRepId?: number;
  discountedOnly?: boolean;
}

export interface ApprovedVanFieldReturnsSummary {
  count: number;
  total: number;
  /** Proportional tax share of the approved returns (see below). */
  taxTotal: number;
  returnedCogs: number;
  byDay: Array<{ bucket: string; total: number }>;
}

type VanFieldReturnItemJson = {
  productId?: number | string | null;
  qty?: number | string | null;
  saleItemId?: number | string | null;
  unitMultiplier?: number | string | null;
  costPrice?: number | string | null;
};

function parseItemsJson(raw: unknown): VanFieldReturnItemJson[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw as VanFieldReturnItemJson[];
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as VanFieldReturnItemJson[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * INV-VAN-FIELD-RETURNS-IN-REPORTS: computes approved van field returns
 * (`van_field_returns.status = 'approved'`) for a tenant & date range, using
 * the exact same scope filters (`branchId`, `locationId`, `userId`,
 * `deliveryRepId`, `discountedOnly`) as `buildReportSummaryAggregates`.
 *
 * Returned COGS mirrors `postVanFieldReturn` / `buildReportSummaryAggregates`:
 * frozen `sale_items.cost_price` (already per sold unit) when matched via
 * `saleItemId` or unique `(sale_id, product_id)`, else `products.cost_price *
 * unitMultiplier`. Uses batched Map lookups (zero N+1 scans) and checks
 * `to_regclass` so minimal unit-test harnesses without `van_field_returns`
 * safely get zero.
 */
export async function fetchApprovedVanFieldReturnsSummary(args: {
  db: Kysely<Database>;
  tenantId: string;
  fromDate: Date;
  toDate: Date;
  query?: VanReturnsScopeQuery;
  branchId?: number;
  timezone?: string;
}): Promise<ApprovedVanFieldReturnsSummary> {
  const { db, tenantId, fromDate, toDate, query, timezone } = args;
  const empty: ApprovedVanFieldReturnsSummary = { count: 0, total: 0, taxTotal: 0, returnedCogs: 0, byDay: [] };
  const anyDb = db as unknown as Kysely<Record<string, Record<string, unknown>>> & { executeQuery?: unknown };
  if (typeof anyDb?.executeQuery !== 'function') return empty;

  const reg = await sql<{ tbl: string | null }>`
    select to_regclass('public.van_field_returns')::text as tbl
  `.execute(db);
  if (!reg.rows?.[0]?.tbl) return empty;

  const branchIdNum =
    args.branchId != null && Number(args.branchId) > 0
      ? Number(args.branchId)
      : query?.branchId != null && Number(query.branchId) > 0
        ? Number(query.branchId)
        : null;
  const locationIdNum = query?.locationId != null && Number(query.locationId) > 0 ? Number(query.locationId) : null;
  const rawUserId = query?.userId ?? (query as Record<string, unknown> | undefined)?.createdBy;
  const userIdNum = rawUserId != null && Number(rawUserId) > 0 ? Number(rawUserId) : null;
  const repIdNum = query?.deliveryRepId != null && Number(query.deliveryRepId) > 0 ? Number(query.deliveryRepId) : null;
  const discountedOnly = query?.discountedOnly === true;

  let qb = anyDb
    .selectFrom('van_field_returns as vfr')
    .leftJoin('sales as s', (j: any) => j.onRef('s.id', '=', 'vfr.sale_id').onRef('s.tenant_id', '=', 'vfr.tenant_id'))
    .leftJoin('van_sales_trips as vt', (j: any) =>
      j.onRef('vt.id', '=', 'vfr.trip_id').onRef('vt.tenant_id', '=', 'vfr.tenant_id'),
    )
    .leftJoin('stock_locations as van_loc', (j: any) =>
      j.onRef('van_loc.id', '=', 'vt.van_location_id').onRef('van_loc.tenant_id', '=', 'vfr.tenant_id'),
    )
    .select([
      'vfr.id',
      'vfr.sale_id',
      'vfr.total_amount',
      's.total as sale_total',
      's.tax_amount as sale_tax_amount',
      'vfr.items_json',
      sql<Date>`coalesce(vfr.approved_at, vfr.created_at)`.as('effective_at'),
    ])
    .where('vfr.tenant_id', '=', tenantId)
    .where('vfr.status', '=', 'approved')
    .where(sql<boolean>`coalesce(vfr.approved_at, vfr.created_at) >= ${fromDate}`)
    .where(sql<boolean>`coalesce(vfr.approved_at, vfr.created_at) <= ${toDate}`);

  if (branchIdNum != null || isBranchRestricted(query)) {
    qb = qb.where(
      reportBranchPredicate({ ...query, branchId: branchIdNum }, sql`coalesce(s.branch_id, van_loc.branch_id)`),
    );
  }
  if (locationIdNum != null) {
    qb = qb.where(sql<boolean>`coalesce(s.location_id, vt.van_location_id) = ${locationIdNum}`);
  }
  if (userIdNum != null) {
    qb = qb.where('s.created_by', '=', userIdNum);
  }
  if (repIdNum != null) {
    qb = qb.where(sql<boolean>`(vfr.rep_id = ${repIdNum} or s.delivery_rep_id = ${repIdNum})`);
  }
  if (discountedOnly) {
    qb = qb.where('s.id', 'is not', null).where(discountedSaleSql('s'));
  }

  const rows = (await qb.execute()) as Array<{
    id: unknown;
    sale_id: unknown;
    total_amount: unknown;
    sale_total: unknown;
    sale_tax_amount: unknown;
    items_json: unknown;
    effective_at: Date | string;
  }>;

  if (!rows.length) return empty;

  let total = 0;
  let taxTotal = 0;
  const dayMap = new Map<string, number>();
  const parsedByRow: Array<{ saleId: number | null; items: VanFieldReturnItemJson[] }> = [];
  const saleIds = new Set<number>();
  const productIds = new Set<number>();

  for (const r of rows) {
    const amt = Number(r.total_amount || 0);
    total += amt;
    // Same proportional tax share the van-return journal reverses
    // and Van Reports V1 reads (return total x sale tax / sale
    // total, zero without a linked taxable sale), so the general
    // reports' net-before-tax matches V1 to the millime instead of
    // deducting the tax-inclusive return total from a before-tax
    // figure.
    const saleTotal = Number(r.sale_total || 0);
    const saleTax = Number(r.sale_tax_amount || 0);
    if (saleTotal > 0 && saleTax > 0) taxTotal += (amt * saleTax) / saleTotal;
    if (timezone && r.effective_at) {
      const dt = r.effective_at instanceof Date ? r.effective_at : new Date(r.effective_at);
      if (!Number.isNaN(dt.getTime())) {
        const key = todayTenantDate(timezone, dt);
        dayMap.set(key, (dayMap.get(key) || 0) + amt);
      }
    }
    const saleId = Number(r.sale_id || 0) > 0 ? Number(r.sale_id) : null;
    const items = parseItemsJson(r.items_json);
    parsedByRow.push({ saleId, items });
    if (saleId) saleIds.add(saleId);
    for (const it of items) {
      const pid = Number(it.productId || 0);
      if (pid > 0) productIds.add(pid);
    }
  }

  const saleItemById = new Map<number, { productId: number; costPrice: number }>();
  const saleItemsBySaleAndProduct = new Map<string, Array<{ costPrice: number }>>();
  if (saleIds.size > 0) {
    const saleItemRows = await anyDb
      .selectFrom('sale_items')
      .select(['id', 'sale_id', 'product_id', 'cost_price'])
      .where('tenant_id', '=', tenantId)
      .where('sale_id', 'in', [...saleIds])
      .execute();
    for (const si of saleItemRows as Array<Record<string, unknown>>) {
      const id = Number(si.id);
      const sId = Number(si.sale_id);
      const pId = Number(si.product_id);
      const costPrice = Number(si.cost_price || 0);
      saleItemById.set(id, { productId: pId, costPrice });
      const key = `${sId}:${pId}`;
      const list = saleItemsBySaleAndProduct.get(key);
      if (list) list.push({ costPrice });
      else saleItemsBySaleAndProduct.set(key, [{ costPrice }]);
    }
  }

  const productCostById = new Map<number, number>();
  if (productIds.size > 0) {
    const prodRows = await anyDb
      .selectFrom('products')
      .select(['id', 'cost_price'])
      .where('tenant_id', '=', tenantId)
      .where('id', 'in', [...productIds])
      .execute();
    for (const p of prodRows as Array<Record<string, unknown>>) {
      productCostById.set(Number(p.id), Number(p.cost_price || 0));
    }
  }

  let returnedCogs = 0;
  for (const entry of parsedByRow) {
    for (const item of entry.items) {
      const qty = Number(item.qty || 0);
      if (!(qty > 0)) continue;
      const pid = Number(item.productId || 0);
      const saleItemId = Number(item.saleItemId || 0);
      const multiplier = Number(item.unitMultiplier || 1) > 0 ? Number(item.unitMultiplier || 1) : 1;

      if (saleItemId > 0) {
        const matched = saleItemById.get(saleItemId);
        if (matched && matched.productId === pid) {
          returnedCogs += qty * matched.costPrice;
          continue;
        }
      }
      if (entry.saleId && pid > 0) {
        const candidates = saleItemsBySaleAndProduct.get(`${entry.saleId}:${pid}`);
        if (candidates && candidates.length === 1) {
          returnedCogs += qty * candidates[0].costPrice;
          continue;
        }
      }
      const fallbackPieceCost =
        item.costPrice != null && Number.isFinite(Number(item.costPrice))
          ? Number(item.costPrice)
          : productCostById.get(pid) || 0;
      returnedCogs += exactBaseQty(qty, multiplier) * fallbackPieceCost;
    }
  }

  return {
    count: rows.length,
    total,
    taxTotal,
    returnedCogs,
    byDay: [...dayMap.entries()].map(([bucket, dayTotal]) => ({ bucket, total: dayTotal })),
  };
}

/**
 * Sold units of one sale line (`si`, of sale `s`) returned through approved
 * van field returns. A line without saleItemId matches by product and is
 * counted once, on the first line of that product.
 */
export function vanReturnedQtyForSaleLineSql(hasVanFieldReturns: boolean) {
  return hasVanFieldReturns
    ? sql<number>`coalesce((
        select sum(coalesce(nullif(it->>'qty', '')::numeric, 0))
        from van_field_returns vfr
        cross join lateral jsonb_array_elements(
          case when jsonb_typeof(vfr.items_json) = 'array' then vfr.items_json else '[]'::jsonb end
        ) as it
        where vfr.tenant_id = si.tenant_id
          and vfr.status = 'approved'
          and vfr.sale_id = s.id
          and (
            nullif(it->>'saleItemId', '')::bigint = si.id
            or (nullif(it->>'saleItemId', '') is null and nullif(it->>'productId', '')::bigint = si.product_id
              and si.id = (select min(x.id) from sale_items x where x.tenant_id = si.tenant_id
                and x.sale_id = si.sale_id and x.product_id = si.product_id))
          )
      ), 0)`
    : sql<number>`0`;
}

/** Sold units of one sale line (`si`, of sale `s`) returned through return documents. */
export function documentReturnedQtyForSaleLineSql() {
  return sql<number>`coalesce((select sum(ri.qty)
    from return_items ri join return_documents rd
      on rd.id = ri.return_document_id and rd.tenant_id = ri.tenant_id
    where ri.tenant_id = si.tenant_id and ri.sale_item_id = si.id
      and rd.return_type = 'sale' and rd.invoice_id = s.id), 0)`;
}
