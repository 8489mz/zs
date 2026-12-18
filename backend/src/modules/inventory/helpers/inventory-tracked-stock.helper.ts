import { Kysely, sql } from '../../../database/kysely';
import { Database } from '../../../database/database.types';
import { AppError } from '../../../common/errors/app-error';

export type BatchLedger = 'pharmacy' | 'inventory';

async function tableExists(trx: Kysely<Database>, tableName: string): Promise<boolean> {
  try {
    const row = await sql<{ reg: string | null }>`select to_regclass(${`public.${tableName}`}) as reg`.execute(trx);
    return Boolean(row.rows?.[0]?.reg);
  } catch {
    return false;
  }
}

/**
 * INV-VAN-GENERIC-FEFO precedence, one resolver for every batch
 * detection site (stocktake count trace, tracked increase, adjustment
 * detection, untracked-mutation guard, transfer/direct dispatch):
 * the pharmacy ledger wins while it owns the product — a
 * pharmacy_drugs link, or any pharmacy row still holding stock —
 * so a product's batches are never reconciled against both ledgers.
 * Once the legacy pharmacy rows have drained (quantity 0) and generic
 * inventory_batches rows exist, the generic ledger engages. A product
 * with only drained pharmacy rows and no generic rows stays on the
 * pharmacy ledger (legacy behaviour: its counts/increases still name
 * pharmacy lots); a product with no rows in either ledger and no drug
 * link is pooled (null).
 */
export async function resolveBatchLedger(
  trx: Kysely<Database>,
  scope: { tenantId: string },
  productId: number,
): Promise<BatchLedger | null> {
  const drug = await trx
    .selectFrom('pharmacy_drugs')
    .select('id')
    .where('tenant_id', '=', scope.tenantId)
    .where('product_id', '=', productId)
    .limit(1)
    .executeTakeFirst();
  if (drug) return 'pharmacy';

  const pharmacyHolding = await trx
    .selectFrom('pharmacy_batches')
    .select('id')
    .where('tenant_id', '=', scope.tenantId)
    .where('product_id', '=', productId)
    .where('quantity', '>', 0)
    .limit(1)
    .executeTakeFirst();
  if (pharmacyHolding) return 'pharmacy';

  if (await tableExists(trx, 'inventory_batches')) {
    const generic = await trx
      .selectFrom('inventory_batches')
      .select('id')
      .where('tenant_id', '=', scope.tenantId)
      .where('product_id', '=', productId)
      .limit(1)
      .executeTakeFirst();
    if (generic) return 'inventory';
  }

  const anyPharmacy = await trx
    .selectFrom('pharmacy_batches')
    .select('id')
    .where('tenant_id', '=', scope.tenantId)
    .where('product_id', '=', productId)
    .limit(1)
    .executeTakeFirst();
  return anyPharmacy ? 'pharmacy' : null;
}

/**
 * Quantity-only stock mutations must not silently diverge from the serial
 * register or either batch register (pharmacy or generic). Both need
 * identifiable units/batches and a separate, explicitly reconciled
 * workflow before changing balances.
 * Call this after locking the product row, inside the stock transaction.
 */
export async function assertUntrackedStockMutation(
  trx: Kysely<Database>,
  scope: { tenantId: string },
  productId: number,
): Promise<void> {
  const product = await trx
    .selectFrom('products')
    .select('track_serials')
    .where('tenant_id', '=', scope.tenantId)
    .where('id', '=', productId)
    .executeTakeFirst();
  if (!product) throw new AppError('Product not found', 'PRODUCT_NOT_FOUND', 404);

  const serial = await trx
    .selectFrom('product_serials')
    .select('id')
    .where('tenant_id', '=', scope.tenantId)
    .where('product_id', '=', productId)
    .limit(1)
    .executeTakeFirst();
  if (product.track_serials || serial) {
    throw new AppError(
      'الصنف مرتبط بسيريالات؛ يجب تحديد الأرقام المنقولة أو المتلفة وتسويتها قبل تعديل رصيد المخزن',
      'SERIAL_TRACKED_STOCK_REQUIRES_RECONCILIATION',
      409,
    );
  }

  if ((await resolveBatchLedger(trx, scope, productId)) != null) {
    throw new AppError(
      'الصنف مرتبط بتشغيلات وتواريخ صلاحية؛ استخدم تسوية التشغيلات قبل تعديل الكمية',
      'BATCH_TRACKED_STOCK_REQUIRES_RECONCILIATION',
      409,
    );
  }
}
