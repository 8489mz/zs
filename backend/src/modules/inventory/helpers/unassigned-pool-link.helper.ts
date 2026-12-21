import { Kysely } from '../../../database/kysely';
import { Database } from '../../../database/database.types';
import { recordStockMovement } from '../../../common/utils/stock-movement-writer';

/**
 * Stage 2: deduct the unassigned pool through the unified movement
 * writer, paired with the destination stock_assign leg in
 * internalTransferProducts. The pool balance and its movement ledger
 * move together, so custody/drift reports see both sides instead of
 * a lone +qty at the destination. Same movement_type / reference /
 * reason and skipGlobalUpdate as the receive leg — the units were
 * already counted in global stock, so neither leg touches it and
 * the integrity ledger (which excludes stock_assign) stays at zero
 * drift. Delta semantics are byte-identical to the old row-less
 * applyStockDelta call (no disableAutoDrain added).
 */
export async function recordUnassignedPoolDeduct(
  trx: Kysely<Database>,
  scope: { tenantId: string; accountId: string },
  product: { id: number; name: string },
  qty: number,
  to: { id: number; name: string },
  note: string | undefined,
  createdBy: number,
  moneyDigits: 2 | 3,
): Promise<void> {
  await recordStockMovement(trx, {
    tenantId: scope.tenantId,
    accountId: scope.accountId,
    productId: product.id,
    branchId: null,
    locationId: null,
    delta: -qty,
    skipGlobalUpdate: true,
    errorCode: 'INSUFFICIENT_STOCK',
    errorMessage: `الرصيد غير كافٍ للصنف ${product.name}`,
    movementType: 'stock_assign',
    referenceType: 'location_assign',
    referenceId: to.id,
    reason: 'unassigned_stock_link',
    note: note || `ربط الرصيد العائم بمخزن ${to.name}`,
    createdBy,
    moneyDigits,
  });
}
