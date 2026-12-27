import { Kysely } from '../../../database/kysely';
import { Database } from '../../../database/database.types';
import { AppError } from '../../../common/errors/app-error';
import { listBatchLots, productBatchPresence } from '../../inventory/helpers/inventory-tracked-stock.helper';
import { UpsertPurchaseDto } from '../dto/upsert-purchase.dto';
import { roundBaseQty } from '../../../common/utils/unit-base-qty.util';

type PurchaseItemRow = {
  product_id: number | null;
  product_name?: string | null;
  qty: number | string;
  unit_multiplier?: number | string | null;
  location_id?: number | null;
  batch_number?: string | null;
};

function baseQty(qty: number | string, unitMultiplier: number | string | null | undefined): number {
  return roundBaseQty(Number(qty || 0), Number(unitMultiplier ?? 1));
}

function batchEditBlocked(detail: string): AppError {
  return new AppError(
    `لا يمكن تعديل سطر مرتبط بتشغيلة: ${detail}. تغيير الصنف أو الكمية أو رقم التشغيلة أو تاريخ الصلاحية أو المخزن يفصل رصيد التشغيلة عن المخزون؛ استخدم مرتجع شراء أو مستند تصحيح (Cannot edit a batch-tracked purchase line: ${detail}; use a purchase return or correction document)`,
    'PURCHASE_EDIT_BATCH_LINE_LOCKED',
    409,
  );
}

/**
 * Purchase batch parity (edit): updatePurchase reverses and reapplies
 * pooled stock and rewrites purchase_items, but it never touches either
 * batch ledger (pharmacy_batches / inventory_batches). Editing a
 * batch-tracked line's product, base quantity, batch number, expiry or
 * location would therefore silently desync the batch ledger from pooled
 * stock, and the rewrite used to drop batch_number provenance entirely.
 *
 * Fail closed on any such change, naming the line. A batch line carried
 * through unchanged (price/note/supplier edits; the edit dialog sends
 * no batchNumber/locationId, so absence means "unchanged") keeps its
 * batch_number and location: this guard stamps them onto the payload
 * line so the rewrite preserves provenance and pooled stock returns to
 * the batch's location. Introducing a batch number/expiry on a line
 * that had none is also blocked — the edit path creates no batch row,
 * so it would be silently dropped. Non-batch lines are untouched.
 */
export async function assertPurchaseEditKeepsBatchLines(args: {
  trx: Kysely<Database>;
  tenantId: string;
  purchaseLocationId: number | null;
  oldItems: PurchaseItemRow[];
  payloadItems: UpsertPurchaseDto['items'];
  serviceProductIds: Set<number>;
}): Promise<void> {
  const { trx, tenantId, oldItems, payloadItems } = args;
  const unmatched = new Set(payloadItems.map((_, index) => index));

  for (const oldItem of oldItems) {
    if (!oldItem.product_id || args.serviceProductIds.has(Number(oldItem.product_id))) continue;
    const productId = Number(oldItem.product_id);
    const oldBatch = String(oldItem.batch_number || '').trim();
    const presence = await productBatchPresence(trx, { tenantId }, productId);
    if (!oldBatch && !presence.drug && !presence.pharmacy && !presence.inventory) continue;

    const oldBaseQty = baseQty(oldItem.qty, oldItem.unit_multiplier);
    const oldLocationId = oldItem.location_id ?? args.purchaseLocationId;
    const label = `${oldItem.product_name || `product #${productId}`}${oldBatch ? ` / تشغيلة ${oldBatch}` : ''}`;

    let matchedIndex: number | undefined;
    for (const index of unmatched) {
      const item = payloadItems[index];
      if (Number(item.productId) !== productId) continue;
      if (baseQty(item.qty, item.unitMultiplier) !== oldBaseQty) continue;
      const newBatch = String(item.batchNumber || '').trim();
      if (newBatch && newBatch !== oldBatch) continue;
      if (item.locationId != null && Number(item.locationId) !== Number(oldLocationId ?? -1)) continue;
      const newExpiry = String(item.expiryDate || '').trim();
      if (newExpiry) {
        if (!oldBatch) continue;
        const lots = [
          ...(await listBatchLots(trx, { tenantId }, 'pharmacy', {
            productId,
            locationId: oldLocationId,
            batchNumber: oldBatch,
          })),
          ...(await listBatchLots(trx, { tenantId }, 'inventory', {
            productId,
            locationId: oldLocationId,
            batchNumber: oldBatch,
          })),
        ];
        if (!lots.some((lot) => (lot.expiryDate || '') === newExpiry)) continue;
      }
      matchedIndex = index;
      break;
    }

    if (matchedIndex === undefined) {
      const attempted = payloadItems.filter((item) => Number(item.productId) === productId);
      const attemptedQty = attempted.length
        ? attempted.map((item) => baseQty(item.qty, item.unitMultiplier)).join(' + ')
        : 'محذوف';
      throw batchEditBlocked(
        `${label}: الكمية الأصلية ${oldBaseQty} والكمية المعدلة ${attemptedQty} (original base qty ${oldBaseQty}, edited ${attemptedQty})`,
      );
    }

    unmatched.delete(matchedIndex);
    const matched = payloadItems[matchedIndex];
    if (oldBatch && !String(matched.batchNumber || '').trim()) matched.batchNumber = oldBatch;
    if (matched.locationId == null && oldLocationId != null) matched.locationId = Number(oldLocationId);
  }

  for (const index of unmatched) {
    const item = payloadItems[index];
    const newBatch = String(item.batchNumber || '').trim();
    const newExpiry = String(item.expiryDate || '').trim();
    if (newBatch || newExpiry) {
      throw batchEditBlocked(
        `product #${item.productId}: إضافة تشغيلة ${newBatch || newExpiry} أثناء التعديل غير مدعومة (adding a batch during edit is not supported)`,
      );
    }
  }
}
