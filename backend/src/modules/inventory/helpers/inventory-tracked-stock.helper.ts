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

/**
 * Purchase batch parity: which ledgers track one product at all. A drug
 * link or any pharmacy row tracks it on the pharmacy ledger; any
 * generic row tracks it on inventory_batches. Unlike resolveBatchLedger
 * (one winning ledger for FEFO), purchase cancel/return/edit must see
 * BOTH: the original receipt line's batch may live in the generic
 * ledger even while drained legacy pharmacy rows still exist.
 */
export interface ProductBatchPresence {
  drug: boolean;
  pharmacy: boolean;
  inventory: boolean;
}

export async function productBatchPresence(
  trx: Kysely<Database>,
  scope: { tenantId: string },
  productId: number,
): Promise<ProductBatchPresence> {
  const drug = await trx
    .selectFrom('pharmacy_drugs')
    .select('id')
    .where('tenant_id', '=', scope.tenantId)
    .where('product_id', '=', productId)
    .limit(1)
    .executeTakeFirst();
  const pharmacy = await trx
    .selectFrom('pharmacy_batches')
    .select('id')
    .where('tenant_id', '=', scope.tenantId)
    .where('product_id', '=', productId)
    .limit(1)
    .executeTakeFirst();
  let inventory = false;
  if (await tableExists(trx, 'inventory_batches')) {
    const generic = await trx
      .selectFrom('inventory_batches')
      .select('id')
      .where('tenant_id', '=', scope.tenantId)
      .where('product_id', '=', productId)
      .limit(1)
      .executeTakeFirst();
    inventory = Boolean(generic);
  }
  return { drug: Boolean(drug), pharmacy: Boolean(pharmacy), inventory };
}

export interface BatchLotRow {
  id: number;
  quantity: number;
  batchNumber: string;
  expiryDate: string | null;
  notes: string | null;
  locationId: number | null;
}

/** Lots of one product in one ledger, optionally pinned to a location/batch. */
export async function listBatchLots(
  trx: Kysely<Database>,
  scope: { tenantId: string },
  ledger: BatchLedger,
  filter: { productId: number; locationId?: number | null; batchNumber?: string; forUpdate?: boolean },
): Promise<BatchLotRow[]> {
  const pinLocation = filter.locationId !== undefined;
  if (ledger === 'inventory') {
    if (!(await tableExists(trx, 'inventory_batches'))) return [];
    let query = trx
      .selectFrom('inventory_batches')
      .select(['id', 'quantity', 'batch_number', 'expiry_date', 'notes', 'location_id'])
      .where('tenant_id', '=', scope.tenantId)
      .where('product_id', '=', filter.productId);
    if (filter.batchNumber !== undefined) query = query.where('batch_number', '=', filter.batchNumber);
    if (pinLocation) {
      query =
        filter.locationId == null
          ? query.where('location_id', 'is', null)
          : query.where('location_id', '=', filter.locationId);
    }
    if (filter.forUpdate) query = query.forUpdate();
    const rows = await query.orderBy('id', 'asc').execute();
    return rows.map((row) => ({
      id: Number(row.id),
      quantity: Number(row.quantity),
      batchNumber: String(row.batch_number || ''),
      expiryDate: row.expiry_date ? String(row.expiry_date).slice(0, 10) : null,
      notes: row.notes,
      locationId: row.location_id == null ? null : Number(row.location_id),
    }));
  }
  let query = trx
    .selectFrom('pharmacy_batches')
    .select(['id', 'quantity', 'batch_number', 'expiry_date', 'notes', 'location_id'])
    .where('tenant_id', '=', scope.tenantId)
    .where('product_id', '=', filter.productId);
  if (filter.batchNumber !== undefined) query = query.where('batch_number', '=', filter.batchNumber);
  if (pinLocation) {
    query =
      filter.locationId == null
        ? query.where('location_id', 'is', null)
        : query.where('location_id', '=', filter.locationId);
  }
  if (filter.forUpdate) query = query.forUpdate();
  const rows = await query.orderBy('id', 'asc').execute();
  return rows.map((row) => ({
    id: Number(row.id),
    quantity: Number(row.quantity),
    batchNumber: String(row.batch_number || ''),
    expiryDate: row.expiry_date ? String(row.expiry_date).slice(0, 10) : null,
    notes: row.notes,
    locationId: row.location_id == null ? null : Number(row.location_id),
  }));
}

export async function setBatchLotQuantity(
  trx: Kysely<Database>,
  scope: { tenantId: string },
  ledger: BatchLedger,
  lotId: number,
  quantity: number,
): Promise<void> {
  if (ledger === 'inventory') {
    await trx
      .updateTable('inventory_batches')
      .set({ quantity, updated_at: sql`NOW()` })
      .where('tenant_id', '=', scope.tenantId)
      .where('id', '=', lotId)
      .execute();
    return;
  }
  await trx
    .updateTable('pharmacy_batches')
    .set({ quantity, updated_at: sql`NOW()` })
    .where('tenant_id', '=', scope.tenantId)
    .where('id', '=', lotId)
    .execute();
}
