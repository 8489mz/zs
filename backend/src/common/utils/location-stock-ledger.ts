import { Kysely, sql } from '../../database/kysely';
import { AppError } from '../errors/app-error';
import { Database } from '../../database/database.types';
import { ensureNonNegativeStock } from './financial-integrity';
import { canonicalLockIds } from './canonical-lock-order';
import {
  computeStockDriftQty,
  loadReadOnlyStockState,
  matchLocationBalanceRow,
  matchPoolBalanceRow,
  requireStockTenantScope,
  roundStockQty,
  shrinkBinAllocationsOnLocationDecrease,
  type RequiredTenantStockScope,
  type TenantStockScope,
} from './location-stock-ledger.helper';

export { computeStockDriftQty } from './location-stock-ledger.helper';

type LockedProductRow = {
  id: number;
  name: string;
  stock_qty: number | string | null;
  reserved_qty?: number | string | null;
};

type StockBalanceRow = {
  id: number;
  product_id: number;
  branch_id: number | null;
  location_id: number | null;
  qty: number | string | null;
  reserved_qty?: number | string | null;
};

export type StockReservationItem = {
  productId: number;
  qty: number;
};

export type StockLocationReservationParams = TenantStockScope & {
  branchId?: number | null;
  locationId?: number | null;
  items: StockReservationItem[];
  allowOutOfStock?: boolean;
};

export type StockReservationResultItem = {
  productId: number;
  qty: number;
  locationReservedBefore: number;
  locationReservedAfter: number;
  globalReservedBefore: number;
  globalReservedAfter: number;
};

export type StockReservationResult = {
  branchId: number | null;
  locationId: number | null;
  items: StockReservationResultItem[];
};

type StockScopeParams = TenantStockScope & {
  productId: number;
  branchId?: number | null;
  locationId?: number | null;
};

export type StockDeltaParams = StockScopeParams & {
  delta: number;
  errorCode?: string;
  errorMessage?: string;
  allowNegative?: boolean;
  skipGlobalUpdate?: boolean;
  disableAutoDrain?: boolean;
};

export type StockSetParams = StockScopeParams & {
  nextQty: number;
  errorCode?: string;
  errorMessage?: string;
  /** Preserve explicitly counted/traceable warehouse inventory; never drain unassigned stock. */
  disableAutoDrain?: boolean;
};

export type StockTransferParams = TenantStockScope & {
  productId: number;
  qty: number;
  fromBranchId?: number | null;
  fromLocationId: number;
  toBranchId?: number | null;
  toLocationId: number;
  errorCode?: string;
  errorMessage?: string;
};

type StockTransitParams = TenantStockScope & {
  productId: number;
  qty: number;
  branchId?: number | null;
  locationId: number | null;
  errorCode?: string;
  errorMessage?: string;
};

export type StockDeltaResult = {
  globalBefore: number;
  globalAfter: number;
  scopeBefore: number;
  scopeAfter: number;
  /** Signed global-minus-located drift after the movement; surfaced, never plugged. */
  driftQty: number;
};

export type StockTransferResult = {
  globalBefore: number;
  globalAfter: number;
  sourceBefore: number;
  sourceAfter: number;
  targetBefore: number;
  targetAfter: number;
  /** Signed global-minus-located drift after the movement; surfaced, never plugged. */
  driftQty: number;
};

type LockedState = {
  scope: RequiredTenantStockScope;
  product: LockedProductRow;
  globalQty: number;
  balances: StockBalanceRow[];
};

function driftQtyOf(state: LockedState, globalQty: number): number {
  const locatedSum = roundStockQty(state.balances.reduce((sum, row) => sum + Number(row.qty || 0), 0));
  return computeStockDriftQty(globalQty, locatedSum);
}

function withDriftNote(message: string, driftQty: number): string {
  return Math.abs(driftQty) > 0.001 ? `${message} (فرق مخزني غير مخصص drift: ${driftQty})` : message;
}

/** Acquire every product lock before any location balance lock, in one global order. */
export async function lockStockProducts(
  db: Kysely<Database>,
  params: TenantStockScope & { productIds: number[] },
): Promise<void> {
  const scope = requireStockTenantScope(params);
  const ids = canonicalLockIds(params.productIds.map(Number));
  if (!ids.length) return;
  const rows = await db
    .selectFrom('products')
    .select('id')
    .where('id', 'in', ids)
    .where('tenant_id', '=', scope.tenantId)
    .where('account_id', '=', scope.accountId)
    .orderBy('id', 'asc')
    .forUpdate()
    .execute();
  if (rows.length !== ids.length) {
    const foundIds = new Set(rows.map((r) => Number(r.id)));
    const missing = ids.filter((id) => !foundIds.has(id));
    throw new AppError(
      `الصنف رقم #${missing.join(', ')} غير موجود أو ليس لديك صلاحية للوصول إليه`,
      'PRODUCT_NOT_FOUND',
      404,
    );
  }
}

async function loadLockedState(
  db: Kysely<Database>,
  params: TenantStockScope & { productId: number },
): Promise<LockedState> {
  const scope = requireStockTenantScope(params);
  const product = await db
    .selectFrom('products')
    .select(['id', 'name', 'stock_qty', sql<number | null>`COALESCE(reserved_qty, 0)`.as('reserved_qty')])
    .where('id', '=', params.productId)
    .where('tenant_id', '=', scope.tenantId)
    .where('account_id', '=', scope.accountId)
    .forUpdate()
    .executeTakeFirst();
  if (!product)
    throw new AppError(
      `الصنف رقم #${params.productId} غير موجود أو ليس لديك صلاحية للوصول إليه`,
      'PRODUCT_NOT_FOUND',
      404,
    );
  let balancesQuery = db
    .selectFrom('product_location_stock')
    .select([
      'id',
      'product_id',
      'branch_id',
      'location_id',
      'qty',
      sql<number | null>`COALESCE(reserved_qty, 0)`.as('reserved_qty'),
    ])
    .where('product_id', '=', product.id)
    .where('tenant_id', '=', scope.tenantId)
    .where('account_id', '=', scope.accountId);
  if (typeof balancesQuery.orderBy === 'function') {
    balancesQuery = balancesQuery.orderBy('id', 'asc');
  }
  const balances = await balancesQuery.forUpdate().execute();
  return {
    scope,
    product: {
      id: Number(product.id),
      name: String(product.name || ''),
      stock_qty: product.stock_qty,
      reserved_qty: product.reserved_qty ?? 0,
    },
    globalQty: roundStockQty(product.stock_qty),
    balances: balances.map((row: any) => ({
      id: Number(row.id),
      product_id: Number(row.product_id),
      branch_id: row.branch_id == null ? null : Number(row.branch_id),
      location_id: row.location_id == null ? null : Number(row.location_id),
      qty: row.qty,
      reserved_qty: row.reserved_qty ?? 0,
    })),
  };
}

async function insertBalanceRow(
  db: Kysely<Database>,
  scope: RequiredTenantStockScope,
  productId: number,
  branchId: number | null,
  locationId: number | null,
  qty: number,
  reservedQty: number = 0,
): Promise<StockBalanceRow> {
  const inserted = await db
    .insertInto('product_location_stock')
    .values({
      product_id: productId,
      branch_id: branchId,
      location_id: locationId,
      qty: roundStockQty(qty),
      reserved_qty: roundStockQty(reservedQty),
      tenant_id: scope.tenantId,
      account_id: scope.accountId,
    })
    .returning([
      'id',
      'product_id',
      'branch_id',
      'location_id',
      'qty',
      sql<number | null>`COALESCE(reserved_qty, 0)`.as('reserved_qty'),
    ])
    .executeTakeFirstOrThrow();

  return {
    id: Number(inserted.id),
    product_id: Number(inserted.product_id),
    branch_id: inserted.branch_id == null ? null : Number(inserted.branch_id),
    location_id: inserted.location_id == null ? null : Number(inserted.location_id),
    qty: inserted.qty,
    reserved_qty: inserted.reserved_qty ?? 0,
  };
}

async function ensureUnassignedBalance(db: Kysely<Database>, state: LockedState): Promise<StockBalanceRow> {
  // Pool row provisioned at zero only: discrepancy is drift to
  // surface, never units to mint into the pool (either sign).
  const existing = matchPoolBalanceRow(state.balances);
  if (existing) return existing;
  const inserted = await insertBalanceRow(db, state.scope, state.product.id, null, null, 0);
  state.balances.push(inserted);
  return inserted;
}

async function ensureLocationBalance(
  db: Kysely<Database>,
  state: LockedState,
  locationId: number | null,
  branchId: number | null,
): Promise<StockBalanceRow> {
  const searchLocationId = locationId == null ? null : Number(locationId);
  const searchBranchId = branchId == null ? null : Number(branchId);

  let existing: (typeof state.balances)[0] | undefined;

  if (searchLocationId !== null) {
    existing = state.balances.find(
      (row) => (row.location_id == null ? null : Number(row.location_id)) === searchLocationId,
    );
  } else if (searchBranchId !== null) {
    existing =
      state.balances.find(
        (row) => (row.branch_id == null ? null : Number(row.branch_id)) === searchBranchId && row.location_id == null,
      ) || state.balances.find((row) => row.location_id == null);
  } else {
    existing =
      state.balances.find((row) => row.location_id == null && row.branch_id == null) ||
      state.balances.find((row) => row.location_id == null);
  }

  if (existing) {
    if (branchId != null && existing.branch_id == null) {
      await db
        .updateTable('product_location_stock')
        .set({ branch_id: branchId, updated_at: sql`NOW()` })
        .where('id', '=', existing.id)
        .where('tenant_id', '=', state.scope.tenantId)
        .where('account_id', '=', state.scope.accountId)
        .execute();
      existing.branch_id = branchId;
    }
    return existing;
  }
  const inserted = await insertBalanceRow(db, state.scope, state.product.id, branchId, locationId, 0);
  state.balances.push(inserted);
  return inserted;
}

async function updateBalanceQty(
  db: Kysely<Database>,
  scope: RequiredTenantStockScope,
  row: StockBalanceRow,
  nextQty: number,
  branchId?: number | null,
): Promise<void> {
  const payload: Record<string, unknown> = { qty: roundStockQty(nextQty), updated_at: sql`NOW()` };
  if (branchId !== undefined && branchId !== row.branch_id) {
    payload.branch_id = branchId;
    row.branch_id = branchId ?? null;
  }
  const previousQty = roundStockQty(row.qty);
  await db
    .updateTable('product_location_stock')
    .set(payload)
    .where('id', '=', row.id)
    .where('tenant_id', '=', scope.tenantId)
    .where('account_id', '=', scope.accountId)
    .execute();
  row.qty = roundStockQty(nextQty);
  if (row.location_id != null && roundStockQty(nextQty) < previousQty) {
    await shrinkBinAllocationsOnLocationDecrease(
      db,
      scope,
      row.product_id,
      Number(row.location_id),
      previousQty,
      roundStockQty(nextQty),
    );
  }
}

async function updateGlobalQty(
  db: Kysely<Database>,
  scope: RequiredTenantStockScope,
  productId: number,
  nextQty: number,
): Promise<void> {
  await db
    .updateTable('products')
    .set({ stock_qty: roundStockQty(nextQty), updated_at: sql`NOW()` })
    .where('id', '=', productId)
    .where('tenant_id', '=', scope.tenantId)
    .where('account_id', '=', scope.accountId)
    .execute();
}

/** INV-DIRECT-MUTATION-ALLOWLIST-LEDGER-ONLY: bulk zero for tenant wipe (deletes trail & reserved_qty). */
export async function resetTenantStockToZero(db: Kysely<Database>, tenantId: string): Promise<number> {
  const result = await db
    .updateTable('products')
    .set({ stock_qty: 0, reserved_qty: 0, updated_at: sql`NOW()` })
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst();
  return Number((result as unknown as { numUpdatedRows?: bigint | number }).numUpdatedRows ?? 0);
}

/**
 * Clears residual location drift rows after archive zeroing has brought
 * products.stock_qty to 0 with zero reservations. The location sum may
 * still carry the historical drift the archive zeroing exists to
 * eliminate (the residual leg drives one row negative by exactly the
 * drift); zeroing every row here is that elimination, not a plug.
 */
export async function clearZeroSumLocationDrift(
  db: Kysely<Database>,
  params: TenantStockScope & { productId: number },
): Promise<void> {
  const state = await loadLockedState(db, params);
  const hasReserved =
    Math.abs(Number(state.product.reserved_qty || 0)) > 0.0001 ||
    state.balances.some((row) => Math.abs(Number(row.reserved_qty || 0)) > 0.0001);
  if (Math.abs(state.globalQty) > 0.0001 || hasReserved) {
    throw new AppError(
      'لا يمكن تصفية فروقات مواقع الصنف طالما الرصيد الإجمالي أو المحجوز غير صفري',
      'STOCK_DRIFT_CLEAR_FORBIDDEN',
      409,
    );
  }
  for (const row of state.balances) {
    if (row.location_id != null && roundStockQty(row.qty) > 0) {
      await shrinkBinAllocationsOnLocationDecrease(
        db,
        state.scope,
        state.product.id,
        Number(row.location_id),
        roundStockQty(row.qty),
        0,
      );
    }
  }
  await db
    .updateTable('product_location_stock')
    .set({ qty: 0, updated_at: sql`NOW()` })
    .where('product_id', '=', state.product.id)
    .where('tenant_id', '=', state.scope.tenantId)
    .where('account_id', '=', state.scope.accountId)
    .execute();
}

export async function deleteEmptyLocationStockRow(
  db: Kysely<Database>,
  params: TenantStockScope & { productId: number; locationId: number },
): Promise<void> {
  const scope = requireStockTenantScope(params);
  await lockStockProducts(db, { ...scope, productIds: [params.productId] });
  const stock = await db
    .selectFrom('product_location_stock')
    .select(['qty', 'reserved_qty'])
    .where('location_id', '=', params.locationId)
    .where('product_id', '=', params.productId)
    .where('tenant_id', '=', scope.tenantId)
    .where('account_id', '=', scope.accountId)
    .forUpdate()
    .executeTakeFirst();
  if (!stock) throw new AppError('Stock not found in this location', 'NOT_FOUND', 404);
  if (Math.abs(Number(stock.qty || 0)) > 0.0001 || Math.abs(Number(stock.reserved_qty || 0)) > 0.0001) {
    throw new AppError(
      'لا يمكن إزالة الصنف من المخزن طالما يوجد به رصيد فعلي أو سالب أو محجوز. يجب تسوية الرصيد أولاً',
      'BAD_REQUEST',
      400,
    );
  }
  await db
    .deleteFrom('product_location_stock')
    .where('location_id', '=', params.locationId)
    .where('product_id', '=', params.productId)
    .where('tenant_id', '=', scope.tenantId)
    .where('account_id', '=', scope.accountId)
    .execute();
}

export async function deleteEmptyLocationStockByLocation(
  db: Kysely<Database>,
  params: TenantStockScope & { locationId: number },
): Promise<void> {
  const scope = requireStockTenantScope(params);
  const nonZero = await db
    .selectFrom('product_location_stock')
    .select('id')
    .where('location_id', '=', params.locationId)
    .where('tenant_id', '=', scope.tenantId)
    .where('account_id', '=', scope.accountId)
    .where(sql<boolean>`(abs(coalesce(qty, 0)) > 0.0001 or abs(coalesce(reserved_qty, 0)) > 0.0001)`)
    .limit(1)
    .executeTakeFirst();
  if (nonZero) {
    throw new AppError(
      'لا يمكن حذف المخزن طالما يوجد به رصيد فعلي أو سالب أو محجوز. يجب تسوية الرصيد أولاً',
      'LOCATION_HAS_STOCK',
      400,
    );
  }
  await db
    .deleteFrom('product_location_stock')
    .where('location_id', '=', params.locationId)
    .where('tenant_id', '=', scope.tenantId)
    .where('account_id', '=', scope.accountId)
    .execute();
}

// Preview reads are READ-ONLY (plain selects, in-memory matching,
// no ensure*/FOR UPDATE); the actual pool row is the only pooled leg.
export async function previewConsumableStockQty(db: Kysely<Database>, params: StockScopeParams): Promise<number> {
  const state = await loadReadOnlyStockState(db, params);
  const globalAvailable = roundStockQty(Math.max(0, state.globalQty - state.product.reserved_qty));
  if (!params.locationId) return globalAvailable;
  const location = matchLocationBalanceRow(state.balances, params.locationId, params.branchId ?? null);
  const pool = matchPoolBalanceRow(state.balances);
  const locationAvail = Math.max(0, Number(location?.qty || 0) - Number(location?.reserved_qty || 0));
  const poolAvail = pool && pool !== location ? Math.max(0, Number(pool.qty || 0) - Number(pool.reserved_qty || 0)) : 0;
  return Math.min(roundStockQty(locationAvail + poolAvail), globalAvailable);
}

export async function previewAssignedLocationStockQty(db: Kysely<Database>, params: StockScopeParams): Promise<number> {
  const state = await loadReadOnlyStockState(db, params);
  const globalAvailable = roundStockQty(Math.max(0, state.globalQty - state.product.reserved_qty));
  if (!params.locationId) return globalAvailable;
  const location = matchLocationBalanceRow(state.balances, params.locationId, params.branchId ?? null);
  const locationAvail = roundStockQty(Math.max(0, Number(location?.qty || 0) - Number(location?.reserved_qty || 0)));
  return Math.min(locationAvail, globalAvailable);
}

// INV-STOCK-COUNT-ADJUSTMENT / INV-STOCK-COUNT-ACTUAL-DELTA: SIGNED
// on-hand (reservations included) — never floored or global-capped.
export async function previewAssignedLocationOnHandQty(
  db: Kysely<Database>,
  params: StockScopeParams,
): Promise<number> {
  const state = await loadReadOnlyStockState(db, params);
  if (!params.locationId) return state.globalQty;
  const location = matchLocationBalanceRow(state.balances, params.locationId, params.branchId ?? null);
  return roundStockQty(location?.qty ?? 0);
}

export async function applyStockDelta(db: Kysely<Database>, params: StockDeltaParams): Promise<StockDeltaResult> {
  const delta = roundStockQty(params.delta);
  const state = await loadLockedState(db, params);
  const globalBefore = state.globalQty;
  // Global moves by exactly this delta, never re-based to SUM(locations).
  const globalAfter = roundStockQty(globalBefore + delta);
  const errorCode = params.errorCode || 'INSUFFICIENT_STOCK';
  const baseErrorMessage =
    params.errorMessage || `Insufficient stock for ${state.product.name || `#${params.productId}`}`;
  // Van/transfer/count-facing paths (disableAutoDrain) name the drift
  // in the refusal; the pooled legacy POS path keeps its message.
  const errorMessage = params.disableAutoDrain
    ? withDriftNote(baseErrorMessage, driftQtyOf(state, globalBefore))
    : baseErrorMessage;

  if (delta < 0 && !params.allowNegative && !params.skipGlobalUpdate) {
    ensureNonNegativeStock(
      roundStockQty(globalAfter - Number(state.product.reserved_qty || 0)),
      errorCode,
      errorMessage,
    );
  }

  if (!params.locationId) {
    const unassigned = await ensureUnassignedBalance(db, state);
    const scopeBefore = roundStockQty(unassigned.qty);
    const scopeAfter = roundStockQty(scopeBefore + delta);
    if (delta < 0 && !params.allowNegative)
      ensureNonNegativeStock(roundStockQty(scopeAfter - Number(unassigned.reserved_qty || 0)), errorCode, errorMessage);
    await updateBalanceQty(db, state.scope, unassigned, scopeAfter, null);
    if (!params.skipGlobalUpdate) await updateGlobalQty(db, state.scope, params.productId, globalAfter);
    const finalGlobal = params.skipGlobalUpdate ? globalBefore : globalAfter;
    return {
      globalBefore,
      globalAfter: finalGlobal,
      scopeBefore,
      scopeAfter,
      driftQty: driftQtyOf(state, finalGlobal),
    };
  }

  // Auto-drain (pooled paths only) moves the ACTUAL pool row into the
  // location; disableAutoDrain paths (van, transfer, count) never
  // touch the pool and do not even provision it.
  const unassigned = params.disableAutoDrain
    ? matchPoolBalanceRow(state.balances)
    : await ensureUnassignedBalance(db, state);
  const location = await ensureLocationBalance(db, state, params.locationId, params.branchId ?? null);
  let locationBefore = roundStockQty(location.qty);

  if (!params.disableAutoDrain && unassigned && unassigned !== location && roundStockQty(unassigned.qty) > 0.001) {
    const unassignedBefore = roundStockQty(unassigned.qty);
    const provisionedLocationQty = roundStockQty(locationBefore + unassignedBefore);
    await updateBalanceQty(db, state.scope, unassigned, 0, null);
    await updateBalanceQty(db, state.scope, location, provisionedLocationQty, params.branchId ?? null);
    locationBefore = provisionedLocationQty;
  }

  const scopeAfter = roundStockQty(locationBefore + delta);
  if (delta < 0 && !params.allowNegative)
    ensureNonNegativeStock(roundStockQty(scopeAfter - Number(location.reserved_qty || 0)), errorCode, errorMessage);

  await updateBalanceQty(db, state.scope, location, scopeAfter, params.branchId ?? null);
  if (!params.skipGlobalUpdate) await updateGlobalQty(db, state.scope, params.productId, globalAfter);
  const finalGlobal = params.skipGlobalUpdate ? globalBefore : globalAfter;
  return {
    globalBefore,
    globalAfter: finalGlobal,
    scopeBefore: locationBefore,
    scopeAfter,
    driftQty: driftQtyOf(state, finalGlobal),
  };
}

export async function setScopedStockQty(db: Kysely<Database>, params: StockSetParams): Promise<StockDeltaResult> {
  const nextQty = roundStockQty(params.nextQty);
  const state = await loadLockedState(db, params);
  const errorCode = params.errorCode || 'INSUFFICIENT_STOCK';
  const baseErrorMessage =
    params.errorMessage || `Invalid stock quantity for ${state.product.name || `#${params.productId}`}`;
  const errorMessage = params.disableAutoDrain
    ? withDriftNote(baseErrorMessage, driftQtyOf(state, state.globalQty))
    : baseErrorMessage;
  const globalBefore = state.globalQty;

  ensureNonNegativeStock(nextQty, errorCode, errorMessage);

  if (!params.locationId) {
    const unassigned = await ensureUnassignedBalance(db, state);
    const scopeBefore = roundStockQty(unassigned.qty);
    const delta = roundStockQty(nextQty - scopeBefore);
    // Global moves by the scoped delta only; drift is preserved and
    // surfaced in the result, never re-based to the location sum.
    const globalAfter = roundStockQty(globalBefore + delta);
    ensureNonNegativeStock(roundStockQty(nextQty - Number(unassigned.reserved_qty || 0)), errorCode, errorMessage);
    ensureNonNegativeStock(
      roundStockQty(globalAfter - Number(state.product.reserved_qty || 0)),
      errorCode,
      errorMessage,
    );
    if (delta !== 0) {
      await updateBalanceQty(db, state.scope, unassigned, nextQty, null);
      await updateGlobalQty(db, state.scope, params.productId, globalAfter);
    }
    return { globalBefore, globalAfter, scopeBefore, scopeAfter: nextQty, driftQty: driftQtyOf(state, globalAfter) };
  }

  const unassigned = params.disableAutoDrain
    ? matchPoolBalanceRow(state.balances)
    : await ensureUnassignedBalance(db, state);
  const location = await ensureLocationBalance(db, state, params.locationId, params.branchId ?? null);
  let scopeBefore = roundStockQty(location.qty);

  if (!params.disableAutoDrain && unassigned && unassigned !== location && roundStockQty(unassigned.qty) > 0.001) {
    const unassignedBefore = roundStockQty(unassigned.qty);
    const provisionedLocationQty = roundStockQty(scopeBefore + unassignedBefore);
    await updateBalanceQty(db, state.scope, unassigned, 0, null);
    await updateBalanceQty(db, state.scope, location, provisionedLocationQty, params.branchId ?? null);
    scopeBefore = provisionedLocationQty;
  }

  const delta = roundStockQty(nextQty - scopeBefore);
  const globalAfter = roundStockQty(globalBefore + delta);
  ensureNonNegativeStock(roundStockQty(nextQty - Number(location.reserved_qty || 0)), errorCode, errorMessage);
  ensureNonNegativeStock(roundStockQty(globalAfter - Number(state.product.reserved_qty || 0)), errorCode, errorMessage);
  if (delta !== 0) {
    await updateBalanceQty(db, state.scope, location, nextQty, params.branchId ?? null);
    await updateGlobalQty(db, state.scope, params.productId, globalAfter);
  }
  return { globalBefore, globalAfter, scopeBefore, scopeAfter: nextQty, driftQty: driftQtyOf(state, globalAfter) };
}

async function moveUnassignedToLocation(
  db: Kysely<Database>,
  state: LockedState,
  qty: number,
  locationId: number | null,
  branchId: number | null,
  errorCode: string,
  errorMessage: string,
): Promise<{ unassignedBefore: number; unassignedAfter: number; locationBefore: number; locationAfter: number }> {
  const unassigned = await ensureUnassignedBalance(db, state);
  const location = await ensureLocationBalance(db, state, locationId, branchId);
  const unassignedBefore = roundStockQty(unassigned.qty);
  if (location === unassigned)
    return {
      unassignedBefore,
      unassignedAfter: unassignedBefore,
      locationBefore: unassignedBefore,
      locationAfter: unassignedBefore,
    };
  const unassignedAfter = roundStockQty(unassignedBefore - qty);
  ensureNonNegativeStock(unassignedAfter, errorCode, errorMessage);
  const locationBefore = roundStockQty(location.qty);
  const locationAfter = roundStockQty(locationBefore + qty);
  await updateBalanceQty(db, state.scope, unassigned, unassignedAfter, null);
  await updateBalanceQty(db, state.scope, location, locationAfter, branchId);
  return { unassignedBefore, unassignedAfter, locationBefore, locationAfter };
}

export async function beginLocationTransfer(
  db: Kysely<Database>,
  params: StockTransitParams,
): Promise<StockTransferResult> {
  const qty = roundStockQty(params.qty);
  const state = await loadLockedState(db, params);
  const errorCode = params.errorCode || 'INSUFFICIENT_LOCATION_STOCK';
  const errorMessage = withDriftNote(
    params.errorMessage || `Insufficient stock at source location for ${state.product.name || `#${params.productId}`}`,
    driftQtyOf(state, state.globalQty),
  );
  const source = await ensureLocationBalance(db, state, params.locationId, params.branchId ?? null);
  const unassigned = await ensureUnassignedBalance(db, state);
  const sourceBefore = roundStockQty(source.qty);
  if (source === unassigned) {
    const driftQty = driftQtyOf(state, state.globalQty);
    return {
      globalBefore: state.globalQty,
      globalAfter: state.globalQty,
      sourceBefore,
      sourceAfter: sourceBefore,
      targetBefore: sourceBefore,
      targetAfter: sourceBefore,
      driftQty,
    };
  }
  const sourceAfter = roundStockQty(sourceBefore - qty);
  ensureNonNegativeStock(sourceAfter, errorCode, errorMessage);
  const targetBefore = roundStockQty(unassigned.qty);
  const targetAfter = roundStockQty(targetBefore + qty);
  await updateBalanceQty(db, state.scope, source, sourceAfter, params.branchId ?? null);
  await updateBalanceQty(db, state.scope, unassigned, targetAfter, null);
  return {
    globalBefore: state.globalQty,
    globalAfter: state.globalQty,
    sourceBefore,
    sourceAfter,
    targetBefore,
    targetAfter,
    driftQty: driftQtyOf(state, state.globalQty),
  };
}

export async function receiveLocationTransfer(
  db: Kysely<Database>,
  params: StockTransitParams,
): Promise<StockTransferResult> {
  const qty = roundStockQty(params.qty);
  const state = await loadLockedState(db, params);
  const errorCode = params.errorCode || 'TRANSFER_TRANSIT_STOCK_INVALID';
  const errorMessage = withDriftNote(
    params.errorMessage || `Transfer stock is not available for ${state.product.name || `#${params.productId}`}`,
    driftQtyOf(state, state.globalQty),
  );
  const moved = await moveUnassignedToLocation(
    db,
    state,
    qty,
    params.locationId,
    params.branchId ?? null,
    errorCode,
    errorMessage,
  );
  return {
    globalBefore: state.globalQty,
    globalAfter: state.globalQty,
    sourceBefore: moved.unassignedBefore,
    sourceAfter: moved.unassignedAfter,
    targetBefore: moved.locationBefore,
    targetAfter: moved.locationAfter,
    driftQty: driftQtyOf(state, state.globalQty),
  };
}

export async function restoreLocationTransfer(
  db: Kysely<Database>,
  params: StockTransitParams,
): Promise<StockTransferResult> {
  return receiveLocationTransfer(db, params);
}

export async function relocateStockBetweenLocations(
  db: Kysely<Database>,
  params: StockTransferParams,
): Promise<StockTransferResult> {
  const sent = await beginLocationTransfer(db, {
    productId: params.productId,
    qty: params.qty,
    branchId: params.fromBranchId ?? null,
    locationId: params.fromLocationId,
    tenantId: params.tenantId,
    accountId: params.accountId,
    errorCode: params.errorCode,
    errorMessage: params.errorMessage,
  });
  const received = await receiveLocationTransfer(db, {
    productId: params.productId,
    qty: params.qty,
    branchId: params.toBranchId ?? null,
    locationId: params.toLocationId,
    tenantId: params.tenantId,
    accountId: params.accountId,
    errorCode: params.errorCode,
    errorMessage: params.errorMessage,
  });
  return {
    globalBefore: sent.globalBefore,
    globalAfter: received.globalAfter,
    sourceBefore: sent.sourceBefore,
    sourceAfter: sent.sourceAfter,
    targetBefore: received.targetBefore,
    targetAfter: received.targetAfter,
    driftQty: received.driftQty,
  };
}

/**
 * INV-SALES-ORDER-WAREHOUSE-SELECTION: shared availability arithmetic
 * for reserveLocationStock & getLocationAvailability. Default is the
 * pooled leg (location row + ACTUAL unassigned pool row) the POS /
 * sales-order paths consume. poolExcluded is the van-load variant:
 * the source location row alone — pool and drift never count as
 * loadable from a warehouse they do not physically sit in.
 */
export function computeLocationAvailability(args: {
  locationQty: number | string | null | undefined;
  locationReserved: number | string | null | undefined;
  unassignedQty: number | string | null | undefined;
  unassignedReserved: number | string | null | undefined;
  globalStock: number | string | null | undefined;
  globalReserved: number | string | null | undefined;
  poolExcluded?: boolean;
}): { availableAtLocation: number; globalAvailable: number } {
  const locationAvail = Math.max(0, Number(args.locationQty || 0) - Number(args.locationReserved || 0));
  const poolAvail = args.poolExcluded
    ? 0
    : Math.max(0, Number(args.unassignedQty || 0) - Number(args.unassignedReserved || 0));
  return {
    availableAtLocation: roundStockQty(locationAvail + poolAvail),
    globalAvailable: roundStockQty(Math.max(0, Number(args.globalStock || 0) - Number(args.globalReserved || 0))),
  };
}

/**
 * INV-VAN-LOAD-AVAILABLE-QTY (F10): loadable qty is the SOURCE ROW
 * alone (on-hand minus reserved at that warehouse), capped by the
 * global leg. When the caller passes the source row figures they win
 * over any pooled availableAtLocation, so a pooled read can never
 * leak pool/drift units into a van load; form copies pass a
 * poolExcluded availableAtLocation instead.
 */
export function computeVanLoadAvailableQty(availability: {
  availableAtLocation: number;
  globalAvailable: number;
  locationQty?: number;
  locationReservedQty?: number;
}): number {
  const sourceAvail =
    availability.locationQty !== undefined
      ? Math.max(0, Number(availability.locationQty || 0) - Number(availability.locationReservedQty || 0))
      : Number(availability.availableAtLocation || 0);
  return roundStockQty(Math.min(sourceAvail, Number(availability.globalAvailable || 0)));
}

export type LocationAvailability = {
  productId: number;
  locationId: number | null;
  branchId: number | null;
  locationQty: number;
  locationReservedQty: number;
  unassignedQty: number;
  unassignedReservedQty: number;
  availableAtLocation: number;
  globalAvailable: number;
  /** Signed global-minus-located drift; explicit, never sellable/loadable. */
  driftQty: number;
  poolExcluded: boolean;
};

/**
 * Read-only availability (plain selects, no provisioning). Default
 * pooled path counts the ACTUAL pool row only — discrepancy is never
 * virtually added as sellable. poolExcluded (van load) counts the
 * source row alone. Neither path drains van_stock/damaged/quarantine
 * rows: only the named location row and, pooled, the null-location
 * pool row enter the arithmetic.
 */
export async function getLocationAvailability(
  db: Kysely<Database>,
  params: TenantStockScope & {
    productId: number;
    locationId?: number | null;
    branchId?: number | null;
    poolExcluded?: boolean;
  },
): Promise<LocationAvailability> {
  const state = await loadReadOnlyStockState(db, params);
  const locationId = params.locationId == null ? null : Number(params.locationId);
  const branchId = params.branchId == null ? null : Number(params.branchId);
  const locationRow = matchLocationBalanceRow(state.balances, locationId, branchId);
  const poolRow = matchPoolBalanceRow(state.balances);
  const poolExcluded = Boolean(params.poolExcluded);
  const { availableAtLocation, globalAvailable } = computeLocationAvailability({
    locationQty: locationRow?.qty ?? 0,
    locationReserved: locationRow?.reserved_qty ?? 0,
    // The pool leg is the actual pool row, counted once: when the
    // matched location row IS the pool row it is already the location
    // leg, so the pooled leg contributes nothing extra.
    unassignedQty: poolRow && poolRow !== locationRow ? poolRow.qty : 0,
    unassignedReserved: poolRow && poolRow !== locationRow ? poolRow.reserved_qty : 0,
    globalStock: state.globalQty,
    globalReserved: state.product.reserved_qty,
    poolExcluded,
  });
  return {
    productId: state.product.id,
    locationId,
    branchId,
    locationQty: locationRow?.qty ?? 0,
    locationReservedQty: locationRow?.reserved_qty ?? 0,
    unassignedQty: poolRow?.qty ?? 0,
    unassignedReservedQty: poolRow?.reserved_qty ?? 0,
    availableAtLocation,
    globalAvailable,
    driftQty: state.driftQty,
    poolExcluded,
  };
}

export async function reserveLocationStock(
  db: Kysely<Database>,
  params: StockLocationReservationParams,
): Promise<StockReservationResult> {
  const scope = requireStockTenantScope(params);
  const sortedItems = [...(params.items || [])]
    .filter((i) => Number(i.qty) > 0)
    .sort((a, b) => Number(a.productId) - Number(b.productId));

  const resultItems: StockReservationResultItem[] = [];

  for (const item of sortedItems) {
    const qty = roundStockQty(item.qty);
    if (qty <= 0) continue;

    const state = await loadLockedState(db, {
      tenantId: scope.tenantId,
      accountId: scope.accountId,
      productId: item.productId,
    });

    const location = await ensureLocationBalance(db, state, params.locationId ?? null, params.branchId ?? null);
    const unassigned = await ensureUnassignedBalance(db, state);

    // INV-SALES-ORDER-WAREHOUSE-SELECTION: same arithmetic as the
    // display read (getLocationAvailability) — never recompute here.
    const { availableAtLocation, globalAvailable } = computeLocationAvailability({
      locationQty: location.qty,
      locationReserved: location.reserved_qty,
      // Actual pool row only, counted once (never the drift, and
      // never twice when the matched location row is the pool row).
      unassignedQty: unassigned !== location ? unassigned.qty : 0,
      unassignedReserved: unassigned !== location ? unassigned.reserved_qty : 0,
      globalStock: state.product.stock_qty,
      globalReserved: state.product.reserved_qty,
    });
    const locationReserved = Number(location.reserved_qty || 0);
    const globalReserved = Number(state.product.reserved_qty || 0);

    if (!params.allowOutOfStock) {
      if (params.locationId && availableAtLocation < qty) {
        throw new AppError(
          `عفواً، الرصيد المتاح من الصنف "${state.product.name}" في هذا المخزن هو ${availableAtLocation} فقط (المطلوب ${qty}).`,
          'INSUFFICIENT_LOCATION_STOCK',
          400,
        );
      }
      if (globalAvailable < qty) {
        throw new AppError(
          `عفواً، الرصيد المتاح من الصنف "${state.product.name}" هو ${globalAvailable} فقط (المطلوب ${qty}).`,
          'INSUFFICIENT_STOCK',
          400,
        );
      }
    }

    const nextLocationReserved = roundStockQty(locationReserved + qty);
    const nextGlobalReserved = roundStockQty(globalReserved + qty);

    await db
      .updateTable('product_location_stock')
      .set({ reserved_qty: nextLocationReserved, updated_at: sql`NOW()` })
      .where('id', '=', location.id)
      .where('tenant_id', '=', scope.tenantId)
      .where('account_id', '=', scope.accountId)
      .execute();
    await db
      .updateTable('products')
      .set({ reserved_qty: nextGlobalReserved, updated_at: sql`NOW()` })
      .where('id', '=', state.product.id)
      .where('tenant_id', '=', scope.tenantId)
      .where('account_id', '=', scope.accountId)
      .execute();

    location.reserved_qty = nextLocationReserved;
    state.product.reserved_qty = nextGlobalReserved;

    resultItems.push({
      productId: item.productId,
      qty,
      locationReservedBefore: locationReserved,
      locationReservedAfter: nextLocationReserved,
      globalReservedBefore: globalReserved,
      globalReservedAfter: nextGlobalReserved,
    });
  }

  return {
    branchId: params.branchId ?? null,
    locationId: params.locationId ?? null,
    items: resultItems,
  };
}

export async function releaseLocationStock(
  db: Kysely<Database>,
  params: StockLocationReservationParams,
): Promise<StockReservationResult> {
  const scope = requireStockTenantScope(params);
  const sortedItems = [...(params.items || [])]
    .filter((i) => Number(i.qty) > 0)
    .sort((a, b) => Number(a.productId) - Number(b.productId));

  const resultItems: StockReservationResultItem[] = [];

  for (const item of sortedItems) {
    const qty = roundStockQty(item.qty);
    if (qty <= 0) continue;

    const state = await loadLockedState(db, {
      tenantId: scope.tenantId,
      accountId: scope.accountId,
      productId: item.productId,
    });

    const location = await ensureLocationBalance(db, state, params.locationId ?? null, params.branchId ?? null);

    const locationReserved = Number(location.reserved_qty || 0);
    const globalReserved = Number(state.product.reserved_qty || 0);

    // Over-release is a bookkeeping break, not a clamp: releasing
    // more than was reserved silently freed other orders' holds and
    // hid the double-release that caused it. Fail named, roll back.
    if (qty > roundStockQty(locationReserved) + 0.0005 || qty > roundStockQty(globalReserved) + 0.0005) {
      throw new AppError(
        `لا يمكن تحرير حجز أكبر من المحجوز للصنف "${state.product.name || `#${item.productId}`}" (المطلوب تحريره ${qty}، محجوز المخزن ${roundStockQty(locationReserved)}، المحجوز الإجمالي ${roundStockQty(globalReserved)})`,
        'STOCK_RESERVATION_OVER_RELEASE',
        409,
      );
    }
    const nextLocationReserved = roundStockQty(locationReserved - qty);
    const nextGlobalReserved = roundStockQty(globalReserved - qty);

    await db
      .updateTable('product_location_stock')
      .set({ reserved_qty: nextLocationReserved, updated_at: sql`NOW()` })
      .where('id', '=', location.id)
      .where('tenant_id', '=', scope.tenantId)
      .where('account_id', '=', scope.accountId)
      .execute();
    await db
      .updateTable('products')
      .set({ reserved_qty: nextGlobalReserved, updated_at: sql`NOW()` })
      .where('id', '=', state.product.id)
      .where('tenant_id', '=', scope.tenantId)
      .where('account_id', '=', scope.accountId)
      .execute();

    location.reserved_qty = nextLocationReserved;
    state.product.reserved_qty = nextGlobalReserved;

    resultItems.push({
      productId: item.productId,
      qty,
      locationReservedBefore: locationReserved,
      locationReservedAfter: nextLocationReserved,
      globalReservedBefore: globalReserved,
      globalReservedAfter: nextGlobalReserved,
    });
  }

  return {
    branchId: params.branchId ?? null,
    locationId: params.locationId ?? null,
    items: resultItems,
  };
}
