import { Kysely, sql, type Transaction } from '../../../database/kysely';
import { insertBatchRow, updateBatchRow } from '../../../common/utils/batch-ledger-writer';
import type { Database } from '../../../database/database.types';
import { AppError } from '../../../common/errors/app-error';
import { resolveBusinessDateKey } from '../../accounting/engines/accounting-date.engine';

/*
 * INV-VAN-GENERIC-FEFO (P9): the van-side generic batch ledger —
 * pure trx-first mirrors of moveVanPharmacyBatches /
 * deductVanSalePharmacyBatches (van-sales.service.ts) over
 * inventory_batches, plus the van-return restore (mirror of
 * restoreReturnedPharmacyBatches in returns.service.ts).
 *
 * Same rules as the pharmacy twins, with the same two deliberate
 * differences as the shop mirror (deductInventoryBatchesFefo):
 * 1. PRECEDENCE: the pharmacy ledger wins — a drug-linked product, or
 *    a product whose pharmacy rows still hold stock, never touches the
 *    generic ledger.
 * 2. NULL expiry is consumed LAST (explicit NULLS LAST), never skipped,
 *    never expired.
 *
 * These are pure functions (no `this`) so VanSalesService binds them
 * through thin wrappers and the van slices receive them as deps — the
 * file-size ratchet forbids growing van-sales.service.ts by the full
 * bodies (1927 lines, at its exact baseline).
 */

type Trx = Kysely<Database> | Transaction<Database>;
type Scope = { tenantId: string; accountId: string };

async function tableExists(trx: Trx, tableName: string): Promise<boolean> {
  try {
    const row = await sql<{ reg: string | null }>`select to_regclass(${`public.${tableName}`}) as reg`.execute(trx);
    return Boolean(row.rows?.[0]?.reg);
  } catch {
    return false;
  }
}

async function hasPharmacyPrecedence(trx: Trx, productId: number, scope: Scope): Promise<boolean> {
  if (await tableExists(trx, 'pharmacy_drugs')) {
    const drug = await trx
      .selectFrom('pharmacy_drugs')
      .select('id')
      .where('product_id', '=', productId)
      .where('tenant_id', '=', scope.tenantId)
      .executeTakeFirst();
    if (drug) return true;
  }
  if (await tableExists(trx, 'pharmacy_batches')) {
    const activePharmacy = await trx
      .selectFrom('pharmacy_batches')
      .select('id')
      .where('product_id', '=', productId)
      .where('tenant_id', '=', scope.tenantId)
      .where('status', '=', 'active')
      .where('quantity', '>', 0)
      .executeTakeFirst();
    if (activePharmacy) return true;
  }
  return false;
}

/**
 * Soft FEFO move of pharmacy_batches between two locations (e.g. inter-van transfers).
 * Mirrors VanSalesService.moveVanPharmacyBatches so FEFO batches travel with stock.
 */
export async function moveVanPharmacyBatchesHelper(
  trx: Kysely<Database>,
  scope: Scope,
  productId: number,
  qty: number,
  fromLocationId: number,
  toLocationId: number,
): Promise<number> {
  const trxAny = trx;
  const remaining0 = Number(Number(qty || 0).toFixed(3));
  if (remaining0 <= 0 || fromLocationId === toLocationId) return 0;
  if (!(await tableExists(trx, 'pharmacy_batches'))) return 0;

  const anyBatch = await trxAny
    .selectFrom('pharmacy_batches')
    .select('id')
    .where('product_id', '=', productId)
    .where('tenant_id', '=', scope.tenantId)
    .limit(1)
    .executeTakeFirst();
  if (!anyBatch) return 0;

  const todayIso = await resolveBusinessDateKey(trx, scope.tenantId, new Date());
  const batches = await trxAny
    .selectFrom('pharmacy_batches')
    .selectAll()
    .where('product_id', '=', productId)
    .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
    .where('location_id', '=', fromLocationId)
    .where('status', '=', 'active')
    .where('quantity', '>', 0)
    .orderBy('expiry_date', 'asc')
    .orderBy('id', 'asc')
    .forUpdate()
    .execute();

  let remaining = remaining0;
  let moved = 0;
  for (const batch of batches) {
    if (remaining <= 0) break;
    if (isExpired(batch.expiry_date, todayIso)) continue;

    const batchQty = Number(batch.quantity || 0);
    const take = Math.min(batchQty, remaining);
    const newQty = Number((batchQty - take).toFixed(3));

    const destRows = await trxAny
      .selectFrom('pharmacy_batches')
      .selectAll()
      .where('tenant_id', '=', scope.tenantId)
      .where('product_id', '=', productId)
      .where('location_id', '=', toLocationId)
      .where('batch_number', '=', batch.batch_number)
      .orderBy('id', 'asc')
      .forUpdate()
      .execute();
    if (destRows.length > 1) {
      throw new AppError(
        'تشغيلة وجهة مكررة تحتاج مصالحة قبل نقلها لسيارة التوزيع',
        'VAN_BATCH_DESTINATION_DUPLICATE',
        409,
      );
    }
    const destExpiry = String(destRows[0]?.expiry_date ?? '').slice(0, 10);
    const srcExpiry = String(batch.expiry_date ?? '').slice(0, 10);
    if (destRows.length === 1 && destExpiry !== srcExpiry) {
      throw new AppError('تاريخ صلاحية التشغيلة يختلف بين المخزنين', 'VAN_BATCH_DESTINATION_EXPIRY', 409);
    }
    if (destRows.length === 1) {
      await updateBatchRow(trxAny, 'pharmacy_batches', scope.tenantId, Number(destRows[0].id), {
        quantity: Number((Number(destRows[0].quantity) + take).toFixed(3)),
        status: 'active',
        updated_at: sql`NOW()`,
      });
    } else {
      await insertBatchRow(trxAny, 'pharmacy_batches', {
        tenant_id: scope.tenantId,
        account_id: scope.accountId,
        product_id: productId,
        drug_id: batch.drug_id ?? null,
        batch_number: batch.batch_number,
        expiry_date: batch.expiry_date ?? null,
        quantity: take,
        unit_cost: batch.unit_cost,
        location_id: toLocationId,
        supplier_name: batch.supplier_name,
        status: 'active',
      });
    }

    await updateBatchRow(trxAny, 'pharmacy_batches', scope.tenantId, Number(batch.id), {
      quantity: newQty,
      status: newQty <= 0 ? 'depleted' : 'active',
      updated_at: sql`NOW()`,
    });

    remaining = Number((remaining - take).toFixed(3));
    moved = Number((moved + take).toFixed(3));
  }
  return moved;
}

function isExpired(expiry: string | null | undefined, todayIso: string): boolean {
  const exp = String(expiry || '')
    .trim()
    .slice(0, 10);
  if (!exp) return false;
  return exp.length === 7 ? exp < todayIso.slice(0, 7) : exp < todayIso;
}

/**
 * Soft FEFO move between locations (load / unload / supplementary load):
 * earliest-expiry-first, merges into the destination row of the same batch
 * number, never throws on a shortfall — a legacy ledger gap can only block
 * the sale itself (see deductVanSaleInventoryBatches), never the load.
 * Returns the moved quantity. Products with no generic batch rows are
 * untouched.
 */
export async function moveVanInventoryBatches(
  trx: Kysely<Database>,
  scope: Scope,
  productId: number,
  qty: number,
  fromLocationId: number,
  toLocationId: number,
): Promise<number> {
  const trxAny = trx;
  const remaining0 = Number(Number(qty || 0).toFixed(3));
  if (remaining0 <= 0 || fromLocationId === toLocationId) return 0;
  if (!(await tableExists(trx, 'inventory_batches'))) return 0;
  if (await hasPharmacyPrecedence(trx, productId, scope)) return 0;
  const anyBatch = await trxAny
    .selectFrom('inventory_batches')
    .select('id')
    .where('product_id', '=', productId)
    .where('tenant_id', '=', scope.tenantId)
    .limit(1)
    .executeTakeFirst();
  if (!anyBatch) return 0;

  const todayIso = await resolveBusinessDateKey(trx, scope.tenantId, new Date());
  const batches = await trxAny
    .selectFrom('inventory_batches')
    .selectAll()
    .where('product_id', '=', productId)
    .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
    .where('location_id', '=', fromLocationId)
    .where('status', '=', 'active')
    .where('quantity', '>', 0)
    .orderBy('expiry_date', (ob: any) => ob.asc().nullsLast())
    .orderBy('id', 'asc')
    .forUpdate()
    .execute();

  let remaining = remaining0;
  let moved = 0;
  for (const batch of batches) {
    if (remaining <= 0) break;
    if (isExpired(batch.expiry_date, todayIso)) continue;

    const batchQty = Number(batch.quantity || 0);
    const take = Math.min(batchQty, remaining);
    const newQty = Number((batchQty - take).toFixed(3));

    const destRows = await trxAny
      .selectFrom('inventory_batches')
      .selectAll()
      .where('tenant_id', '=', scope.tenantId)
      .where('product_id', '=', productId)
      .where('location_id', '=', toLocationId)
      .where('batch_number', '=', batch.batch_number)
      .orderBy('id', 'asc')
      .forUpdate()
      .execute();
    if (destRows.length > 1) {
      throw new AppError(
        'تشغيلة وجهة مكررة تحتاج مصالحة قبل نقلها لسيارة التوزيع',
        'VAN_BATCH_DESTINATION_DUPLICATE',
        409,
      );
    }
    // NULL == NULL merges: both sides normalize to '' before comparing.
    const destExpiry = String(destRows[0]?.expiry_date ?? '').slice(0, 10);
    const srcExpiry = String(batch.expiry_date ?? '').slice(0, 10);
    if (destRows.length === 1 && destExpiry !== srcExpiry) {
      throw new AppError('تاريخ صلاحية التشغيلة يختلف بين المخزنين', 'VAN_BATCH_DESTINATION_EXPIRY', 409);
    }
    if (destRows.length === 1) {
      await updateBatchRow(trxAny, 'inventory_batches', scope.tenantId, Number(destRows[0].id), {
        quantity: Number((Number(destRows[0].quantity) + take).toFixed(3)),
        status: 'active',
        updated_at: sql`NOW()`,
      });
    } else {
      await insertBatchRow(trxAny, 'inventory_batches', {
        tenant_id: scope.tenantId,
        account_id: scope.accountId,
        product_id: productId,
        batch_number: batch.batch_number,
        expiry_date: batch.expiry_date ?? null,
        quantity: take,
        unit_cost: batch.unit_cost,
        location_id: toLocationId,
        supplier_name: batch.supplier_name,
        status: 'active',
      });
    }

    await updateBatchRow(trxAny, 'inventory_batches', scope.tenantId, Number(batch.id), {
      quantity: newQty,
      status: newQty <= 0 ? 'depleted' : 'active',
      updated_at: sql`NOW()`,
    });

    remaining = Number((remaining - take).toFixed(3));
    moved = Number((moved + take).toFixed(3));
  }
  return moved;
}

/**
 * A field sale deducts the van location's generic batches
 * earliest-expiry-first. Like the pharmacy twin, the sale FAILS CLOSED
 * on a shortfall (failClosed=true); the settlement shortage leg passes
 * failClosed=false and deducts whatever cover exists. Allocation rows
 * are written by the caller once the sale items exist; this helper only
 * returns them.
 */
export async function deductVanSaleInventoryBatches(
  trx: Kysely<Database>,
  productId: number,
  qty: number,
  scope: Scope,
  vanLocationId: number,
  failClosed = true,
): Promise<Array<{ inventoryBatchId: number; quantity: number }>> {
  const trxAny = trx;
  if (await hasPharmacyPrecedence(trx, productId, scope)) return [];
  const linkedBatch = await trxAny
    .selectFrom('inventory_batches')
    .select('id')
    .where('product_id', '=', productId)
    .where('tenant_id', '=', scope.tenantId)
    .executeTakeFirst();
  if (!linkedBatch) return [];

  const todayIso = await resolveBusinessDateKey(trx, scope.tenantId, new Date());
  let remaining = Number(Number(qty || 0).toFixed(3));
  const allocations: Array<{ inventoryBatchId: number; quantity: number }> = [];
  const batches = await trxAny
    .selectFrom('inventory_batches')
    .selectAll()
    .where('product_id', '=', productId)
    .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
    .where('status', '=', 'active')
    .where('quantity', '>', 0)
    .where((eb: any) => eb.or([eb('location_id', '=', vanLocationId), eb('location_id', 'is', null)]))
    .orderBy('expiry_date', (ob: any) => ob.asc().nullsLast())
    .orderBy('id', 'asc')
    .forUpdate()
    .execute();
  for (const batch of batches) {
    if (remaining <= 0) break;
    if (isExpired(batch.expiry_date, todayIso)) continue;

    const batchQty = Number(batch.quantity || 0);
    const alloc = Math.min(batchQty, remaining);
    const newQty = Number((batchQty - alloc).toFixed(3));
    const nextStatus = newQty <= 0 ? 'depleted' : 'active';

    await updateBatchRow(trxAny, 'inventory_batches', scope.tenantId, Number(batch.id), {
      quantity: newQty,
      status: nextStatus,
      updated_at: sql`NOW()`,
    });
    allocations.push({ inventoryBatchId: Number(batch.id), quantity: alloc });

    remaining = Number((remaining - alloc).toFixed(3));
  }
  if (remaining > 0 && failClosed) {
    throw new AppError(
      'لا توجد كمية كافية من تشغيلة سارية الصلاحية في سيارة التوزيع',
      'INVENTORY_FEFO_STOCK_UNAVAILABLE',
      422,
    );
  }
  return allocations;
}

/**
 * Van-return restore (mirror of restoreReturnedPharmacyBatches): restores
 * to the ORIGINAL batch, newest allocation first, skipping quantities
 * already restored by earlier approved returns. A NULL-expiry batch is
 * never expired — it restores to 'active'. Fail-closed: a sale with
 * generic batch rows but no allocations needs reconciliation, and a
 * return beyond the allocated quantity is refused.
 */
export async function restoreReturnedInventoryBatches(
  trx: Kysely<Database>,
  saleId: number,
  saleItemId: number,
  productId: number,
  previousReturnedBaseQty: number,
  returnBaseQty: number,
  scope: Scope,
): Promise<void> {
  const trxAny = trx;
  const allocations = await trxAny
    .selectFrom('sale_inventory_batch_allocations')
    .selectAll()
    .where('tenant_id', '=', scope.tenantId)
    .where('sale_id', '=', saleId)
    .where('sale_item_id', '=', saleItemId)
    .where('product_id', '=', productId)
    .orderBy('id', 'desc')
    .forUpdate()
    .execute();
  if (!allocations.length) {
    const anyBatch = await trxAny
      .selectFrom('inventory_batches')
      .select('id')
      .where('tenant_id', '=', scope.tenantId)
      .where('product_id', '=', productId)
      .limit(1)
      .executeTakeFirst();
    if (anyBatch) {
      throw new AppError(
        'الفاتورة بلا تخصيص تشغيلة رغم وجود سجل تشغيلات للصنف؛ يلزم مصالحة قبل المرتجع',
        'INVENTORY_BATCH_RECONCILIATION_REQUIRED',
        422,
      );
    }
    return;
  }
  let skip = Number(previousReturnedBaseQty.toFixed(3));
  let remaining = Number(returnBaseQty.toFixed(3));
  const today = await resolveBusinessDateKey(trx, scope.tenantId, new Date());
  for (const allocation of allocations) {
    const sold = Number(allocation.quantity);
    const previouslyRestored = Math.min(sold, skip);
    skip = Number((skip - previouslyRestored).toFixed(3));
    const restore = Math.min(Number((sold - previouslyRestored).toFixed(3)), remaining);
    if (restore <= 0) continue;
    const batch = await trxAny
      .selectFrom('inventory_batches')
      .select(['id', 'quantity', 'expiry_date'])
      .where('tenant_id', '=', scope.tenantId)
      .where('id', '=', Number(allocation.inventory_batch_id))
      .forUpdate()
      .executeTakeFirstOrThrow();
    const expired = isExpired(batch.expiry_date, today);
    await updateBatchRow(trxAny, 'inventory_batches', scope.tenantId, Number(batch.id), {
      quantity: Number((Number(batch.quantity) + restore).toFixed(3)),
      status: expired ? 'expired' : 'active',
      updated_at: sql`NOW()`,
    });
    remaining = Number((remaining - restore).toFixed(3));
    if (remaining <= 0) break;
  }
  if (remaining > 0) throw new AppError('كمية المرتجع تتجاوز التشغيلة المباعة', 'INVENTORY_BATCH_RETURN_EXCEEDED', 422);
}

/**
 * Van-load batch-cover gate (trip-open-load call sites only; unload /
 * settlement / inter-van moves keep the soft move). The batch moves
 * return how much actually travelled; the load caller must pass that
 * total here instead of ignoring it. A batch-tracked product whose
 * source batch cover is below the load quantity is REFUSED
 * (VAN_LOAD_BATCH_SHORTFALL) — loading pooled quantity onto the van
 * with no batch rows behind it would strand the rep at sale time,
 * where FEFO fails closed.
 *
 * Narrow legacy exception: the shortfall may load when the product
 * has pooled (no-batch-number) purchase receipts at the source
 * covering the shortfall AND the physical pooled balance at the
 * source (location stock before the load minus batch quantities at
 * the source) still covers it — receipts alone could have been sold
 * long ago, physical balance alone could be an unexplained ledger
 * gap. Exception use is audit-logged in the same transaction.
 * Throws inside the load transaction, so a refusal rolls the whole
 * load back (stock legs and batch moves included).
 */
export async function assertVanLoadBatchCover(
  trx: Kysely<Database>,
  scope: Scope,
  input: {
    productId: number;
    qty: number;
    movedQty: number;
    fromLocationId: number;
    toLocationId: number;
  },
): Promise<{ shortfall: number; pooledException: boolean }> {
  const qty = Number(Number(input.qty || 0).toFixed(3));
  const moved = Number(Number(input.movedQty || 0).toFixed(3));
  if (qty <= 0 || input.fromLocationId === input.toLocationId) return { shortfall: 0, pooledException: false };
  const shortfall = Number((qty - moved).toFixed(3));
  if (shortfall <= 0) return { shortfall: 0, pooledException: false };

  const tracked = await isBatchTrackedForVanLoad(trx, scope, input.productId);
  if (!tracked) return { shortfall: 0, pooledException: false };

  const pooledReceiptQty = await pooledReceiptQtyAtSource(trx, scope, input.productId, input.fromLocationId);
  const physicalPooledQty = await physicalPooledQtyAtSource(trx, scope, input);
  if (pooledReceiptQty + 1e-7 >= shortfall && physicalPooledQty + 1e-7 >= shortfall) {
    if (await tableExists(trx, 'audit_logs')) {
      await trx
        .insertInto('audit_logs')
        .values({
          tenant_id: scope.tenantId,
          account_id: scope.accountId,
          action: 'تحميل سيارة توزيع باستثناء رصيد مجمع بدون تشغيلة',
          details: JSON.stringify({
            productId: input.productId,
            loadQty: qty,
            batchMovedQty: moved,
            shortfall,
            pooledReceiptQty,
            physicalPooledQty,
            fromLocationId: input.fromLocationId,
            toLocationId: input.toLocationId,
          }),
          event_code: 'VAN_LOAD_POOLED_BATCH_EXCEPTION',
          target_tenant_id: null,
          created_by: null,
        })
        .execute();
    }
    return { shortfall, pooledException: true };
  }

  throw new AppError(
    `رصيد التشغيلات في المستودع المصدر لا يكفي لتحميل الصنف #${input.productId}: المطلوب ${qty}، المتاح بتشغيلات سارية ${moved}، العجز ${shortfall} بلا استلامات مجمعة بدون رقم تشغيلة تغطيه في المصدر`,
    'VAN_LOAD_BATCH_SHORTFALL',
    422,
  );
}

async function isBatchTrackedForVanLoad(trx: Trx, scope: Scope, productId: number): Promise<boolean> {
  if (await tableExists(trx, 'pharmacy_drugs')) {
    const drug = await trx
      .selectFrom('pharmacy_drugs')
      .select('id')
      .where('product_id', '=', productId)
      .where('tenant_id', '=', scope.tenantId)
      .executeTakeFirst();
    if (drug) return true;
  }
  for (const table of ['pharmacy_batches', 'inventory_batches'] as const) {
    if (!(await tableExists(trx, table))) continue;
    const row = await trx
      .selectFrom(table)
      .select('id')
      .where('product_id', '=', productId)
      .where('tenant_id', '=', scope.tenantId)
      .limit(1)
      .executeTakeFirst();
    if (row) return true;
  }
  return false;
}

/**
 * Pooled receipts = non-cancelled purchase-bill lines for the product
 * with no batch number, received at the source location (the line's
 * location, falling back to the bill's). Base quantity is
 * qty * unit_multiplier. GRN-only pooled receipts are not counted:
 * a GRN line that later bills would double-count, so the exception
 * stays narrow and fail-closed for GRN-only stock.
 */
async function pooledReceiptQtyAtSource(
  trx: Trx,
  scope: Scope,
  productId: number,
  fromLocationId: number,
): Promise<number> {
  if (!(await tableExists(trx, 'purchase_items')) || !(await tableExists(trx, 'purchases'))) return 0;
  const row = await sql<{ qty: string | number | null }>`
    SELECT COALESCE(SUM(pi.qty * COALESCE(pi.unit_multiplier, 1)), 0) AS qty
    FROM purchase_items pi
    JOIN purchases p ON p.id = pi.purchase_id AND p.tenant_id = pi.tenant_id
    WHERE pi.tenant_id = ${scope.tenantId}
      AND pi.product_id = ${productId}
      AND (pi.batch_number IS NULL OR btrim(pi.batch_number) = '')
      AND COALESCE(pi.location_id, p.location_id) = ${fromLocationId}
      AND p.status <> 'cancelled'
      AND p.cancelled_at IS NULL
  `.execute(trx);
  return Number(Number(row.rows?.[0]?.qty || 0).toFixed(3));
}

/**
 * Physical pooled balance at the source before this load: the caller
 * has already moved stock out (-qty) and moved `movedQty` of batches,
 * so pre-load location stock = current + qty and pre-load batch
 * quantity at the source = current batch sum + movedQty.
 */
async function physicalPooledQtyAtSource(
  trx: Trx,
  scope: Scope,
  input: { productId: number; qty: number; movedQty: number; fromLocationId: number },
): Promise<number> {
  let locationQty = 0;
  if (await tableExists(trx, 'product_location_stock')) {
    const row = await sql<{ qty: string | number | null }>`
      SELECT COALESCE(SUM(qty), 0) AS qty FROM product_location_stock
      WHERE tenant_id = ${scope.tenantId} AND product_id = ${input.productId} AND location_id = ${input.fromLocationId}
    `.execute(trx);
    locationQty = Number(row.rows?.[0]?.qty || 0);
  }
  let batchQty = 0;
  for (const table of ['pharmacy_batches', 'inventory_batches'] as const) {
    if (!(await tableExists(trx, table))) continue;
    const row = await sql<{ qty: string | number | null }>`
      SELECT COALESCE(SUM(GREATEST(quantity, 0)), 0) AS qty FROM ${sql.table(table)}
      WHERE tenant_id = ${scope.tenantId} AND product_id = ${input.productId} AND location_id = ${input.fromLocationId}
    `.execute(trx);
    batchQty += Number(row.rows?.[0]?.qty || 0);
  }
  const preLoadLocationQty = locationQty + Number(input.qty || 0);
  const preLoadBatchQty = batchQty + Number(input.movedQty || 0);
  return Number((preLoadLocationQty - preLoadBatchQty).toFixed(3));
}

/** Pharmacy twin of restoreReturnedInventoryBatches for van returns. */
export async function restoreReturnedPharmacyBatchesVan(
  trx: Kysely<Database>,
  saleId: number,
  saleItemId: number,
  productId: number,
  previousReturnedBaseQty: number,
  returnBaseQty: number,
  scope: Scope,
): Promise<void> {
  const trxAny = trx;
  if (!(await tableExists(trx, 'sale_pharmacy_batch_allocations'))) return;
  const allocations = await trxAny
    .selectFrom('sale_pharmacy_batch_allocations')
    .selectAll()
    .where('tenant_id', '=', scope.tenantId)
    .where('sale_id', '=', saleId)
    .where('sale_item_id', '=', saleItemId)
    .where('product_id', '=', productId)
    .orderBy('id', 'desc')
    .forUpdate()
    .execute();
  if (!allocations.length) {
    const drug =
      (await tableExists(trx, 'pharmacy_drugs')) &&
      (await trxAny
        .selectFrom('pharmacy_drugs')
        .select('id')
        .where('tenant_id', '=', scope.tenantId)
        .where('product_id', '=', productId)
        .executeTakeFirst());
    const anyBatch =
      (await tableExists(trx, 'pharmacy_batches')) &&
      (await trxAny
        .selectFrom('pharmacy_batches')
        .select('id')
        .where('tenant_id', '=', scope.tenantId)
        .where('product_id', '=', productId)
        .limit(1)
        .executeTakeFirst());
    if (drug || anyBatch) {
      throw new AppError(
        'الفاتورة بلا تخصيص تشغيلة رغم وجود سجل تشغيلات للصنف؛ يلزم مصالحة قبل المرتجع',
        'PHARMACY_BATCH_RECONCILIATION_REQUIRED',
        422,
      );
    }
    return;
  }
  let skip = Number(previousReturnedBaseQty.toFixed(3));
  let remaining = Number(returnBaseQty.toFixed(3));
  const today = await resolveBusinessDateKey(trx, scope.tenantId, new Date());
  for (const allocation of allocations) {
    const sold = Number(allocation.quantity);
    const previouslyRestored = Math.min(sold, skip);
    skip = Number((skip - previouslyRestored).toFixed(3));
    const restore = Math.min(Number((sold - previouslyRestored).toFixed(3)), remaining);
    if (restore <= 0) continue;
    const batch = await trxAny
      .selectFrom('pharmacy_batches')
      .select(['id', 'quantity', 'expiry_date'])
      .where('tenant_id', '=', scope.tenantId)
      .where('id', '=', Number(allocation.pharmacy_batch_id))
      .forUpdate()
      .executeTakeFirstOrThrow();
    const expiry = String(batch.expiry_date || '').slice(0, 10);
    const expired = !expiry || (expiry.length === 7 ? expiry < today.slice(0, 7) : expiry < today);
    await updateBatchRow(trxAny, 'pharmacy_batches', scope.tenantId, Number(batch.id), {
      quantity: Number((Number(batch.quantity) + restore).toFixed(3)),
      status: expired ? 'expired' : 'active',
      updated_at: sql`NOW()`,
    });
    remaining = Number((remaining - restore).toFixed(3));
    if (remaining <= 0) break;
  }
  if (remaining > 0) throw new AppError('كمية المرتجع تتجاوز التشغيلة المباعة', 'PHARMACY_BATCH_RETURN_EXCEEDED', 422);
}

/** Pharmacy FEFO deduction used when a provisional return is rejected. */
export async function deductVanPharmacyBatchesVan(
  trx: Kysely<Database>,
  productId: number,
  qty: number,
  scope: Scope,
  vanLocationId: number,
): Promise<void> {
  const trxAny = trx;
  if (!(await tableExists(trx, 'pharmacy_batches'))) return;
  const drug =
    (await tableExists(trx, 'pharmacy_drugs')) &&
    (await trxAny
      .selectFrom('pharmacy_drugs')
      .select('id')
      .where('product_id', '=', productId)
      .where('tenant_id', '=', scope.tenantId)
      .executeTakeFirst());
  const linkedBatch = await trxAny
    .selectFrom('pharmacy_batches')
    .select('id')
    .where('product_id', '=', productId)
    .where('tenant_id', '=', scope.tenantId)
    .executeTakeFirst();
  if (!drug && !linkedBatch) return;
  const today = await resolveBusinessDateKey(trx, scope.tenantId, new Date());
  let remaining = Number(Number(qty || 0).toFixed(3));
  const batches = await trxAny
    .selectFrom('pharmacy_batches')
    .selectAll()
    .where('product_id', '=', productId)
    .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
    .where('status', '=', 'active')
    .where('quantity', '>', 0)
    .where((eb: any) => eb.or([eb('location_id', '=', vanLocationId), eb('location_id', 'is', null)]))
    .orderBy('expiry_date', 'asc')
    .orderBy('id', 'asc')
    .forUpdate()
    .execute();
  for (const batch of batches) {
    if (remaining <= 0) break;
    const expiry = String(batch.expiry_date || '').slice(0, 10);
    if (!expiry || (expiry.length === 7 ? expiry < today.slice(0, 7) : expiry < today.slice(0, 10))) continue;
    const take = Math.min(Number(batch.quantity || 0), remaining);
    const nextQty = Number((Number(batch.quantity || 0) - take).toFixed(3));
    await updateBatchRow(trxAny, 'pharmacy_batches', scope.tenantId, Number(batch.id), {
      quantity: nextQty,
      status: nextQty <= 0 ? 'depleted' : 'active',
      updated_at: sql`NOW()`,
    });
    remaining = Number((remaining - take).toFixed(3));
  }
  if (remaining > 0) {
    throw new AppError(
      'لا توجد كمية كافية من تشغيلة دوائية سارية الصلاحية في سيارة التوزيع',
      'PHARMACY_FEFO_STOCK_UNAVAILABLE',
      422,
    );
  }
}
