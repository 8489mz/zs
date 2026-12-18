import { Kysely, sql } from '../../../database/kysely';
import { Database } from '../../../database/database.types';
import { AppError } from '../../../common/errors/app-error';
import { ensureNonNegativeStock } from '../../../common/utils/financial-integrity';
import {
  previewAssignedLocationOnHandQty,
  previewAssignedLocationStockQty,
} from '../../../common/utils/location-stock-ledger';

export type StockCountProductSnapshot = {
  id?: number | string;
  name?: string | null;
  stock_qty?: number | string | null;
};

export type StockCountInputItem = {
  productId: number;
  countedQty?: number | string | null;
  reason?: string | null;
  note?: string | null;
};

export type StockCountStoredItem = {
  product_id: number;
  expected_qty?: number | string | null;
  counted_qty?: number | string | null;
  variance_qty?: number | string | null;
  reason?: string | null;
  note?: string | null;
};

export type StockCountSessionScope = {
  branch_id?: number | string | null;
  location_id?: number | string | null;
};

export type DamagedStockPayloadLike = {
  productId: number;
  qty?: number | string | null;
  reason?: string | null;
  note?: string | null;
};

export type InventoryLocationScope = {
  id: number;
  branchId?: number | null;
};

export function assertInventoryLocationBranchMatch(
  selectedBranchId: number | string | null | undefined,
  locationBranchId: number | null | undefined,
): void {
  if (selectedBranchId && locationBranchId && Number(selectedBranchId) !== Number(locationBranchId)) {
    throw new AppError('Location does not belong to the selected branch', 'LOCATION_BRANCH_MISMATCH', 400);
  }
}

export function buildStockCountSessionDocNo(now = Date.now(), sessionId?: number): string {
  const d = new Date(now);
  const yy = String(d.getFullYear()).slice(-2);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const suffix = sessionId == null ? String(now).slice(-4) : String(sessionId).padStart(6, '0');
  return `ZSC-${yy}${mm}${dd}-${suffix}`;
}

export function buildStockCountItemValues(
  product: StockCountProductSnapshot,
  item: StockCountInputItem,
  sessionId: number,
) {
  // P1-19: expected is the SIGNED location balance. A negative book
  // balance stays negative here (never clamped to zero), so the
  // variance below is the signed counted-minus-expected correction:
  // expected -5 / counted 0 is a +5 gain that needs approval, a
  // movement and a journal -- not a silent zero-variance session.
  const expectedQty = Number((Number(product.stock_qty || 0) + Number.EPSILON).toFixed(3));
  const countedQty = Number(item.countedQty || 0);
  if (!Number.isFinite(expectedQty)) {
    throw new AppError('الرصيد الدفتري للجرد غير صالح', 'STOCK_COUNT_EXPECTED_INVALID', 409);
  }
  if (
    !Number.isFinite(countedQty) ||
    countedQty < 0 ||
    Math.abs(countedQty * 1000 - Math.round(countedQty * 1000)) > 0.000001
  ) {
    throw new AppError(
      'الكمية الفعلية للجرد يجب أن تكون موجبة أو صفر وبدقة ثلاث خانات عشرية',
      'STOCK_COUNT_QUANTITY_INVALID',
      400,
    );
  }
  const varianceQty = Number((countedQty - expectedQty).toFixed(3));

  return {
    session_id: sessionId,
    product_id: item.productId,
    product_name: String(product.name || ''),
    expected_qty: expectedQty,
    counted_qty: countedQty,
    variance_qty: varianceQty,
    reason: String(item.reason || ''),
    note: String(item.note || ''),
  };
}

export function buildStockCountPostingMovement(
  item: StockCountStoredItem,
  sessionId: number,
  userId: number,
  actualDelta?: number,
) {
  const expectedQty = Number(item.expected_qty || 0);
  const countedQty = Number(item.counted_qty || 0);
  const varianceQty = Number(item.variance_qty || 0);
  // INV-STOCK-COUNT-ACTUAL-DELTA: the posted quantity is the actual
  // scoped delta (scopeAfter - scopeBefore), not the frozen
  // available-basis variance. Callers that do not pass it keep the
  // old variance behaviour (helper-level default only).
  const qty = actualDelta ?? varianceQty;

  return {
    product_id: item.product_id,
    movement_type: qty > 0 || (qty === 0 && varianceQty > 0) ? 'stock_count_gain' : 'stock_count_loss',
    qty,
    before_qty: expectedQty,
    after_qty: countedQty,
    reason: item.reason || 'inventory_count',
    note: item.note || '',
    reference_type: 'stock_count_session' as const,
    reference_id: sessionId,
    created_by: userId,
  };
}

export function shouldCreateDamageRecordFromCount(
  item: Pick<StockCountStoredItem, 'reason' | 'variance_qty'>,
): boolean {
  return String(item.reason || '').toLowerCase() === 'damage' && Number(item.variance_qty || 0) < -0.0001;
}

export function buildDamageRecordFromCount(
  item: StockCountStoredItem,
  session: StockCountSessionScope,
  userId: number,
  actualDelta?: number,
) {
  const varianceQty = actualDelta ?? Number(item.variance_qty || 0);
  return {
    product_id: item.product_id,
    branch_id: session.branch_id == null ? null : Number(session.branch_id),
    location_id: session.location_id == null ? null : Number(session.location_id),
    qty: Math.abs(Math.min(varianceQty, 0)) || Math.abs(varianceQty),
    reason: 'damage',
    note: item.note || 'جلسة جرد',
    created_by: userId,
  };
}

export function assertDamagedStockNote(note: string | null | undefined): void {
  if (!String(note || '').trim()) {
    throw new AppError('اكتب سبب التالف', 'DAMAGE_NOTE_REQUIRED', 400);
  }
}

export function buildDamagedStockWriteModels(
  product: StockCountProductSnapshot,
  payload: DamagedStockPayloadLike,
  location: InventoryLocationScope,
  userId: number,
) {
  const beforeQty = Number(product.stock_qty || 0);
  const damageQty = Number(payload.qty || 0);
  const afterQty = beforeQty - damageQty;
  ensureNonNegativeStock(afterQty, 'INSUFFICIENT_STOCK', 'Cannot mark more damaged stock than current stock');

  return {
    nextStockQty: afterQty,
    stockMovement: {
      product_id: payload.productId,
      movement_type: 'damaged' as const,
      qty: -damageQty,
      before_qty: beforeQty,
      after_qty: afterQty,
      reason: payload.reason || 'damage',
      note: payload.note || '',
      reference_type: 'damaged_stock' as const,
      reference_id: payload.productId,
      created_by: userId,
    },
    damagedRecord: {
      product_id: payload.productId,
      branch_id: location.branchId ?? null,
      location_id: location.id,
      qty: damageQty,
      reason: payload.reason || 'damage',
      note: payload.note || '',
      created_by: userId,
    },
  };
}

/**
 * P1-19: the signed physical balance of one product at one location,
 * read raw from product_location_stock. The ledger previews clamp at
 * zero (and cap at the global counter), which froze a -5 location
 * balance as expected 0: counted 0 then looked like zero variance --
 * no approval, no movement, no journal, and the negative balance
 * survived the count meant to correct it. Stocktake
 * expected/variance/posting use this signed read, never a clamped
 * preview. Callers inside a transaction pass lock=true after
 * lockStockProducts (canonical order: products before
 * product_location_stock); a missing balance row reads as 0.
 */
export async function signedLocationBalance(
  db: Kysely<Database>,
  params: { productId: number; locationId: number | null; tenantId: string; accountId: string; lock?: boolean },
): Promise<{ qty: number; reservedQty: number }> {
  if (!(Number(params.locationId) > 0)) return { qty: 0, reservedQty: 0 };
  let query = db
    .selectFrom('product_location_stock')
    .select(['qty', sql<number | null>`COALESCE(reserved_qty, 0)`.as('reserved_qty')])
    .where('product_id', '=', params.productId)
    .where('location_id', '=', Number(params.locationId))
    .where('tenant_id', '=', params.tenantId)
    .where('account_id', '=', params.accountId);
  if (params.lock) query = query.forUpdate() as typeof query;
  const rows = await query.execute();
  const round3 = (v: number) => Number((v + Number.EPSILON).toFixed(3));
  return {
    qty: round3(rows.reduce((sum, row) => sum + Number(row.qty || 0), 0)),
    reservedQty: round3(rows.reduce((sum, row) => sum + Number(row.reserved_qty || 0), 0)),
  };
}

/**
 * P1-19: does posting this session need an identified manager
 * approval? Decided from the items that would actually post: an item
 * whose stock moved since the count started is skipped at posting, so
 * a stale variance never demands approval for a posting that will not
 * happen. The gate is the SIGNED correction -- counted minus the
 * current signed location balance -- never the stored variance alone:
 * a legacy clamped draft (expected 0 / variance 0 over a -5 balance,
 * counted 0) demands approval for its real +5 correction, while a
 * stored available-basis variance whose counted quantity already
 * equals the signed balance writes nothing and needs none
 * (INV-SPIRIT-COUNT-POSTING). A serial/batch trace always needs
 * approval. Unchanged is judged on ANY basis the frozen row could
 * carry (signed, clamped on-hand, available): the stored row carries
 * no basis marker, and a real physical move changes every basis.
 * The in-transaction gate in postStockCountSession stays
 * authoritative against races.
 */
export async function stockCountSessionNeedsApproval(
  db: Kysely<Database>,
  params: {
    sessionId: number;
    branchId: number | null;
    locationId: number | null;
    tenantId: string;
    accountId: string;
  },
): Promise<boolean> {
  const unposted = await db
    .selectFrom('stock_count_items')
    .select(['id', 'product_id', 'expected_qty', 'counted_qty', 'variance_qty', 'counted_serials', 'batch_counts'])
    .where('session_id', '=', params.sessionId)
    .where('tenant_id', '=', params.tenantId)
    .where('posted_at', 'is', null)
    .execute();
  for (const item of unposted) {
    const serialData =
      typeof item.counted_serials === 'string' ? JSON.parse(item.counted_serials) : item.counted_serials;
    const batchData = typeof item.batch_counts === 'string' ? JSON.parse(item.batch_counts) : item.batch_counts;
    const hasTrace =
      (Array.isArray(serialData) && serialData.length > 0) || (Array.isArray(batchData) && batchData.length > 0);
    const currentSigned = (
      await signedLocationBalance(db, {
        productId: Number(item.product_id),
        locationId: params.locationId,
        tenantId: params.tenantId,
        accountId: params.accountId,
      })
    ).qty;
    const effectiveVariance = Number((Number(item.counted_qty || 0) - currentSigned).toFixed(3));
    if (Math.abs(effectiveVariance) < 0.001 && !hasTrace) continue;
    const previewParams = {
      productId: Number(item.product_id),
      branchId: params.branchId,
      locationId: params.locationId,
      tenantId: params.tenantId,
      accountId: params.accountId,
    };
    const currentOnHand = await previewAssignedLocationOnHandQty(db, previewParams);
    const currentAvailable = await previewAssignedLocationStockQty(db, previewParams);
    const expectedQty = Number(item.expected_qty || 0);
    if (
      Math.abs(currentSigned - expectedQty) < 0.001 ||
      Math.abs(currentOnHand - expectedQty) < 0.001 ||
      Math.abs(currentAvailable - expectedQty) < 0.001
    ) {
      return true;
    }
  }
  return false;
}
