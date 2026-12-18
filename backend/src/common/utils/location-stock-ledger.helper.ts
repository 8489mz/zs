import { Kysely, sql } from '../../database/kysely';
import { AppError } from '../errors/app-error';
import { Database } from '../../database/database.types';

/*
 * Helpers owned by location-stock-ledger.ts (split out only because the
 * ledger file sits at its file-size baseline): the read-only stock
 * snapshot the preview/availability reads share, the signed drift
 * arithmetic, and the bin-allocation shrink that follows a location
 * decrease. No balance writes live here except the bin shrink, which
 * the ledger calls from its single balance-update choke point.
 */

export function roundStockQty(value: number | string | null | undefined): number {
  return Number((Number(value || 0) + Number.EPSILON).toFixed(3));
}

export type TenantStockScope = {
  tenantId?: string | null;
  accountId?: string | null;
};

export type RequiredTenantStockScope = {
  tenantId: string;
  accountId: string;
};

export function requireStockTenantScope(params: TenantStockScope): RequiredTenantStockScope {
  const tenantId = String(params.tenantId || '').trim();
  const accountId = String(params.accountId || '').trim();
  if (!tenantId || !accountId) {
    throw new AppError('Tenant/account scope is required for stock ledger operations', 'TENANT_SCOPE_REQUIRED', 403);
  }
  return { tenantId, accountId };
}

/**
 * Signed stock drift: the global counter minus the sum of every
 * location balance (pool row included). Positive means units exist in
 * the global counter with no location home; negative means location
 * rows hold more than the global counter admits. Drift is surfaced,
 * never plugged into the pool and never silently re-based away.
 */
export function computeStockDriftQty(
  globalQty: number | string | null | undefined,
  locatedSumQty: number | string | null | undefined,
): number {
  return roundStockQty(Number(globalQty || 0) - Number(locatedSumQty || 0));
}

export type ReadOnlyStockBalanceRow = {
  id: number;
  product_id: number;
  branch_id: number | null;
  location_id: number | null;
  qty: number;
  reserved_qty: number;
};

export type ReadOnlyStockState = {
  scope: RequiredTenantStockScope;
  product: { id: number; name: string; stock_qty: number; reserved_qty: number };
  globalQty: number;
  balances: ReadOnlyStockBalanceRow[];
  locatedSumQty: number;
  driftQty: number;
};

/**
 * Plain-select snapshot for preview/availability reads: no FOR UPDATE,
 * no ensure* provisioning, no writes of any kind. A missing balance
 * row reads as absent (callers treat it as zero in memory); a drifted
 * product stays exactly as drifted after the read.
 */
export async function loadReadOnlyStockState(
  db: Kysely<Database>,
  params: TenantStockScope & { productId: number },
): Promise<ReadOnlyStockState> {
  const scope = requireStockTenantScope(params);
  const product = await db
    .selectFrom('products')
    .select(['id', 'name', 'stock_qty', sql<number | null>`COALESCE(reserved_qty, 0)`.as('reserved_qty')])
    .where('id', '=', params.productId)
    .where('tenant_id', '=', scope.tenantId)
    .where('account_id', '=', scope.accountId)
    .executeTakeFirst();
  if (!product) {
    throw new AppError(
      `الصنف رقم #${params.productId} غير موجود أو ليس لديك صلاحية للوصول إليه`,
      'PRODUCT_NOT_FOUND',
      404,
    );
  }
  const balances = await db
    .selectFrom('product_location_stock')
    .select([
      'id',
      'product_id',
      'branch_id',
      'location_id',
      'qty',
      sql<number | null>`COALESCE(reserved_qty, 0)`.as('reserved_qty'),
    ])
    .where('product_id', '=', Number(product.id))
    .where('tenant_id', '=', scope.tenantId)
    .where('account_id', '=', scope.accountId)
    .orderBy('id', 'asc')
    .execute();
  const rows: ReadOnlyStockBalanceRow[] = balances.map((row: any) => ({
    id: Number(row.id),
    product_id: Number(row.product_id),
    branch_id: row.branch_id == null ? null : Number(row.branch_id),
    location_id: row.location_id == null ? null : Number(row.location_id),
    qty: roundStockQty(row.qty),
    reserved_qty: roundStockQty(row.reserved_qty),
  }));
  const globalQty = roundStockQty(product.stock_qty);
  const locatedSumQty = roundStockQty(rows.reduce((sum, row) => sum + row.qty, 0));
  return {
    scope,
    product: {
      id: Number(product.id),
      name: String(product.name || ''),
      stock_qty: globalQty,
      reserved_qty: roundStockQty(product.reserved_qty),
    },
    globalQty,
    balances: rows,
    locatedSumQty,
    driftQty: computeStockDriftQty(globalQty, locatedSumQty),
  };
}

/** The unassigned pool row: neither a location nor a branch. */
export function matchPoolBalanceRow<T extends { location_id: number | null; branch_id: number | null }>(
  rows: T[],
): T | undefined {
  return rows.find((row) => row.location_id == null && row.branch_id == null);
}

/**
 * In-memory twin of the ledger's ensureLocationBalance matching,
 * without the provisioning write: an explicit location matches its own
 * row only; a branch-only scope falls back to the branch row, then to
 * any null-location row; no scope falls back to the pool row, then to
 * any null-location row.
 */
export function matchLocationBalanceRow<T extends { location_id: number | null; branch_id: number | null }>(
  rows: T[],
  locationId: number | null | undefined,
  branchId: number | null | undefined,
): T | undefined {
  const searchLocationId = locationId == null ? null : Number(locationId);
  const searchBranchId = branchId == null ? null : Number(branchId);
  if (searchLocationId !== null) {
    return rows.find((row) => (row.location_id == null ? null : Number(row.location_id)) === searchLocationId);
  }
  if (searchBranchId !== null) {
    return (
      rows.find(
        (row) => (row.branch_id == null ? null : Number(row.branch_id)) === searchBranchId && row.location_id == null,
      ) || rows.find((row) => row.location_id == null)
    );
  }
  return matchPoolBalanceRow(rows) || rows.find((row) => row.location_id == null);
}

/**
 * Bin allocations are a sub-ledger of one location balance: when that
 * balance decreases, allocations at bins of the same location shrink
 * so the bin sum does not keep claiming units the location no longer
 * holds. Total shrink is min(|delta|, bin sum above the new location
 * qty) — a pre-existing bin excess larger than this delta is reduced
 * by the delta only, not silently rewritten in one movement. Order is
 * deterministic: bin_id DESC, then allocation id DESC; no allocation
 * goes below zero. Minimal test schemas without the bin tables skip
 * cleanly (to_regclass probe, same pattern as operational-sellable).
 */
export async function shrinkBinAllocationsOnLocationDecrease(
  db: Kysely<Database>,
  scope: RequiredTenantStockScope,
  productId: number,
  locationId: number,
  previousQty: number,
  nextQty: number,
): Promise<number> {
  const prev = roundStockQty(previousQty);
  const next = roundStockQty(nextQty);
  if (!(next < prev)) return 0;
  const flags = (
    await sql<{ has_bins: boolean; has_allocs: boolean }>`
      SELECT
        (to_regclass('warehouse_bins') IS NOT NULL) AS has_bins,
        (to_regclass('product_bin_allocations') IS NOT NULL) AS has_allocs
    `.execute(db)
  ).rows[0];
  if (!flags?.has_bins || !flags?.has_allocs) return 0;
  const rows = (
    await sql<{ id: number | string; bin_id: number | string; quantity: number | string | null }>`
      SELECT pba.id, pba.bin_id, pba.quantity
      FROM product_bin_allocations pba
      JOIN warehouse_bins wb
        ON wb.id = pba.bin_id
       AND wb.tenant_id = pba.tenant_id
      WHERE pba.tenant_id = ${scope.tenantId}
        AND pba.account_id = ${scope.accountId}
        AND pba.product_id = ${productId}
        AND wb.location_id = ${locationId}
      ORDER BY pba.bin_id DESC, pba.id DESC
      FOR UPDATE OF pba
    `.execute(db)
  ).rows;
  if (!rows.length) return 0;
  const binSum = roundStockQty(rows.reduce((sum, row) => sum + Math.max(0, Number(row.quantity || 0)), 0));
  const excessAboveNext = roundStockQty(binSum - next);
  let remaining = roundStockQty(Math.min(roundStockQty(prev - next), Math.max(0, excessAboveNext)));
  if (!(remaining > 0)) return 0;
  let shrunk = 0;
  for (const row of rows) {
    if (!(remaining > 0)) break;
    const qty = roundStockQty(row.quantity);
    if (!(qty > 0)) continue;
    const take = roundStockQty(Math.min(qty, remaining));
    await db
      .updateTable('product_bin_allocations')
      .set({ quantity: roundStockQty(qty - take), updated_at: sql`NOW()` })
      .where('id', '=', Number(row.id))
      .where('tenant_id', '=', scope.tenantId)
      .where('account_id', '=', scope.accountId)
      .execute();
    remaining = roundStockQty(remaining - take);
    shrunk = roundStockQty(shrunk + take);
  }
  return shrunk;
}
