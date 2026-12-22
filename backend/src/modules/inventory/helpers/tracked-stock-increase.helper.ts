import { Kysely, sql } from '../../../database/kysely';
import { insertBatchRow, updateBatchRow } from '../../../common/utils/batch-ledger-writer';
import { Database } from '../../../database/database.types';
import { AppError } from '../../../common/errors/app-error';
import { formatLocalCalendarDay } from '../../../common/utils/tenant-timezone.util';
import { resolveBusinessDateKey } from '../../accounting/engines/accounting-date.engine';
import { resolveBatchLedger } from './inventory-tracked-stock.helper';
import {
  assertSerialLocationBalance,
  countActiveSerialsAtLocation,
  lockSerialLocationBalance,
  resolveSerialLocationId,
} from '../../../common/utils/serial-location-balance.helper';


export type TrackedIncreaseBatchAllocation = {
  batchId?: number;
  batchNumber?: string;
  expiryDate?: string;
  qty: number;
};

const roundQty = (value: number) => Math.round(value * 1000) / 1000;
function preciseQty(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || Math.abs(n - roundQty(n)) > 1e-7) {
    throw new AppError('كمية التتبع غير صالحة', 'ADJUSTMENT_TRACE_QTY_INVALID', 400);
  }
  return roundQty(n);
}

/**
 * INV-TRANSFER-DISPATCH-FEFO, applied to increases: a batch is
 * increaseable only while it is 'active' and unexpired — a 7-char
 * expiry (YYYY-MM) must not precede the current month, a full date
 * must not precede today, and a missing expiry never qualifies.
 *
 * A Date input is a stored calendar day at host-local midnight (the
 * shape node-postgres delivers for a pg DATE), so it is keyed from
 * the LOCAL calendar parts: the UTC slice renders the previous day
 * on any host east of UTC and would let an expired batch gain
 * quantity. (pharmacy_batches.expiry_date is varchar(30) today, so
 * the live path is the string branch below and is unchanged; the
 * Date branch is hardening for a pg DATE input.)
 */
export function expiryIso(value: unknown): string {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return '';
    return formatLocalCalendarDay(value);
  }
  return String(value || '')
    .trim()
    .slice(0, 10);
}

function isIncreaseableBatch(
  batch: { expiry_date?: unknown; status?: unknown },
  todayIso: string,
  currentMonthIso: string,
  allowNullExpiry = false,
): boolean {
  if (batch.status !== 'active') return false;
  const exp = expiryIso(batch.expiry_date);
  if (!exp) return allowNullExpiry;
  if (exp.length === 7) return exp >= currentMonthIso;
  return exp >= todayIso;
}

/**
 * INV-SPIRIT-TRACKED-INCREASE: a tracked-stock increase recorded as a
 * documented adjustment. The caller names the specific serials and/or
 * batches being added; no full tracked count is required. Serial and
 * batch uniqueness and duplicate guards stay exactly as the count
 * path enforces them: a serial already registered anywhere in the
 * tenant is rejected, a batch number already registered at the
 * location must be named by its internal id, and an expired or
 * non-active batch can never gain quantity. Called after the product
 * row has been locked and before any quantity movement, inside the
 * same transaction as the stock write, so a failed adjustment records
 * no trace rows.
 */
export async function recordTrackedStockIncrease(
  trx: Kysely<Database>,
  scope: { tenantId: string; accountId: string },
  input: {
    productId: number;
    qty: number;
    unitCost: number;
    serials?: string[];
    batchAllocations?: TrackedIncreaseBatchAllocation[];
    reason: string;
  },
  locationId: number,
  branchId: number | null,
): Promise<void> {
  const productId = Number(input.productId);
  // I11 closure: the increase lands at a concrete location.
  locationId = await resolveSerialLocationId(trx, scope.tenantId, locationId, branchId);
  const qty = preciseQty(input.qty);
  if (qty <= 0) throw new AppError('كمية الزيادة يجب أن تكون موجبة', 'ADJUSTMENT_TRACE_QTY_INVALID', 400);

  const product = await trx
    .selectFrom('products')
    .select(['track_serials'])
    .where('tenant_id', '=', scope.tenantId)
    .where('id', '=', productId)
    .executeTakeFirstOrThrow();
  const anySerial = await trx
    .selectFrom('product_serials')
    .select('id')
    .where('tenant_id', '=', scope.tenantId)
    .where('product_id', '=', productId)
    .limit(1)
    .executeTakeFirst();
  const batchLedger = await resolveBatchLedger(trx, scope, productId);
  const drug =
    batchLedger === 'pharmacy'
      ? await trx
          .selectFrom('pharmacy_drugs')
          .select('id')
          .where('tenant_id', '=', scope.tenantId)
          .where('product_id', '=', productId)
          .executeTakeFirst()
      : undefined;
  const serialTracked = Boolean(product.track_serials || anySerial);
  const batchTracked = batchLedger != null;

  const serials = (input.serials || []).map((s) => String(s).trim());
  if (serialTracked) {
    if (!Number.isSafeInteger(qty)) {
      throw new AppError('الصنف التسلسلي يزيد بوحدات صحيحة فقط', 'ADJUSTMENT_SERIAL_QTY', 400);
    }
    if (
      serials.length !== qty ||
      serials.some((s) => !s) ||
      new Set(serials.map((s) => s.toLowerCase())).size !== serials.length
    ) {
      throw new AppError(
        'سمِّ كل سيريال مضاف بحيث يساوي عددها كمية الزيادة دون تكرار',
        'ADJUSTMENT_TRACKED_INCREASE_UNDOCUMENTED',
        422,
      );
    }
    for (const serial of serials) {
      const occupied = await trx
        .selectFrom('product_serials')
        .select('id')
        .where('tenant_id', '=', scope.tenantId)
        .where(sql<boolean>`lower(serial_number) = lower(${serial})`)
        .limit(1)
        .executeTakeFirst();
      if (occupied) {
        throw new AppError(
          'السيريال موجود في سجل سابق؛ يلزم تسوية مكانه قبل إضافته',
          'ADJUSTMENT_SERIAL_DUPLICATE',
          409,
        );
      }
    }
    const balance = await lockSerialLocationBalance(trx, { tenantId: scope.tenantId, productId, locationId });
    assertSerialLocationBalance({
      mode: 'post-movement',
      existingActive: await countActiveSerialsAtLocation(trx, { tenantId: scope.tenantId, productId, locationId }),
      newCount: serials.length,
      balance: balance == null ? null : balance + qty,
    });
    await trx
      .insertInto('product_serials')
      .values(
        serials.map((serial) => ({
          tenant_id: scope.tenantId,
          account_id: scope.accountId,
          product_id: productId,
          serial_number: serial,
          imei_2: null,
          status: 'in_stock' as const,
          branch_id: branchId,
          location_id: locationId,
          cost_price: input.unitCost,
          purchase_id: null,
          purchase_item_id: null,
          sale_id: null,
          sale_item_id: null,
          warranty_end_date: null,
          notes: `زيادة تسوية موثقة: ${input.reason}`,
        })),
      )
      .execute();
  } else if (serials.length) {
    throw new AppError('الصنف غير مسجل بالسيريالات', 'ADJUSTMENT_UNEXPECTED_SERIAL_INPUT', 400);
  }

  const allocations = input.batchAllocations || [];
  if (batchTracked) {
    if (
      !allocations.length ||
      Math.abs(roundQty(allocations.reduce((sum, a) => sum + preciseQty(a.qty), 0)) - qty) > 1e-7 ||
      allocations.some((a) => preciseQty(a.qty) <= 0)
    ) {
      throw new AppError(
        'حدد توزيع كمية الزيادة على التشغيلات بدقة بحيث يساوي مجموعها كمية الزيادة',
        'ADJUSTMENT_TRACKED_INCREASE_UNDOCUMENTED',
        422,
      );
    }
    const ids = allocations.filter((a) => a.batchId != null).map((a) => Number(a.batchId));
    const newNames = allocations
      .filter((a) => a.batchId == null)
      .map((a) =>
        String(a.batchNumber || '')
          .trim()
          .toLowerCase(),
      );
    if (new Set(ids).size !== ids.length || new Set(newNames).size !== newNames.length) {
      throw new AppError('التشغيلة مكررة في التسوية', 'ADJUSTMENT_BATCH_DUPLICATE', 400);
    }
    const todayIso = await resolveBusinessDateKey(trx, scope.tenantId, new Date());
    const currentMonthIso = todayIso.slice(0, 7);
    const isGeneric = batchLedger === 'inventory';
    const stored = isGeneric
      ? await trx
          .selectFrom('inventory_batches')
          .select(['id', 'batch_number', 'expiry_date', 'quantity', 'status'])
          .where('tenant_id', '=', scope.tenantId)
          .where('product_id', '=', productId)
          .where('location_id', '=', locationId)
          .orderBy('id', 'asc')
          .forUpdate()
          .execute()
      : await trx
          .selectFrom('pharmacy_batches')
          .select(['id', 'batch_number', 'expiry_date', 'quantity', 'status'])
          .where('tenant_id', '=', scope.tenantId)
          .where('product_id', '=', productId)
          .where('location_id', '=', locationId)
          .orderBy('id', 'asc')
          .forUpdate()
          .execute();
    const addToLot = async (lotId: number, currentQty: number, amount: number) => {
      if (isGeneric) {
        await updateBatchRow(trx, 'inventory_batches', scope.tenantId, lotId, {
          quantity: roundQty(currentQty + amount),
          unit_cost: input.unitCost,
          status: 'active',
          updated_at: sql`NOW()`,
        });
      } else {
        await updateBatchRow(trx, 'pharmacy_batches', scope.tenantId, lotId, {
          quantity: roundQty(currentQty + amount),
          unit_cost: input.unitCost,
          status: 'active',
          updated_at: sql`NOW()`,
        });
      }
    };
    for (const allocation of allocations) {
      const amount = preciseQty(allocation.qty);
      if (allocation.batchId != null) {
        const batch = stored.find((lot) => Number(lot.id) === Number(allocation.batchId));
        const suppliedExpiry = String(allocation.expiryDate || '')
          .trim()
          .slice(0, 10);
        if (
          !batch ||
          !isIncreaseableBatch(batch, todayIso, currentMonthIso, isGeneric) ||
          (suppliedExpiry && expiryIso(batch.expiry_date) !== suppliedExpiry)
        ) {
          throw new AppError(
            'تشغيلة غير موجودة أو منتهية أو غير نشطة في المخزن؛ لا يجوز زيادتها',
            'ADJUSTMENT_BATCH_NOT_AVAILABLE',
            409,
          );
        }
        await addToLot(Number(batch.id), Number(batch.quantity || 0), amount);
        batch.quantity = roundQty(Number(batch.quantity || 0) + amount);
      } else {
        const batchNumber = String(allocation.batchNumber || '').trim();
        const expiryDate = String(allocation.expiryDate || '').trim();
        // Generic expiry is optional (absent stores NULL, never
        // expired); when present it must be valid YYYY-MM(-DD) and
        // not past, mirroring generic intake. Pharmacy new lots keep
        // requiring a full, unexpired expiry date.
        const expiryInvalid = isGeneric
          ? Boolean(
              expiryDate &&
              (!/^\d{4}-\d{2}(?:-\d{2})?$/.test(expiryDate) ||
                Number.isNaN(Date.parse(expiryDate.length === 7 ? `${expiryDate}-01` : expiryDate)) ||
                (expiryDate.length === 7 ? expiryDate < currentMonthIso : expiryDate < todayIso)),
            )
          : !/^\d{4}-\d{2}-\d{2}$/.test(expiryDate) || expiryDate < todayIso;
        if (!batchNumber || expiryInvalid) {
          throw new AppError(
            'زيادة تشغيلة جديدة تحتاج رقمها وتاريخ صلاحية سارياً وكمية صحيحة',
            'ADJUSTMENT_BATCH_NEW_INVALID',
            422,
          );
        }
        const existingLot = stored.find((lot) => String(lot.batch_number || '').trim() === batchNumber);
        if (existingLot && isGeneric) {
          // Same batch+location merges when expiry matches exactly
          // (NULL == NULL); a different expiry is a mismatch, and an
          // expired/non-active lot can never gain quantity.
          if (expiryIso(existingLot.expiry_date) !== expiryDate) {
            throw new AppError('تاريخ صلاحية التشغيلة لا يطابق المسجل', 'INVENTORY_BATCH_EXPIRY_MISMATCH', 422);
          }
          if (!isIncreaseableBatch(existingLot, todayIso, currentMonthIso, true)) {
            throw new AppError(
              'تشغيلة غير موجودة أو منتهية أو غير نشطة في المخزن؛ لا يجوز زيادتها',
              'ADJUSTMENT_BATCH_NOT_AVAILABLE',
              409,
            );
          }
          await addToLot(Number(existingLot.id), Number(existingLot.quantity || 0), amount);
          existingLot.quantity = roundQty(Number(existingLot.quantity || 0) + amount);
          continue;
        }
        if (existingLot) {
          throw new AppError('تشغيلة موجودة؛ استخدم رقمها الداخلي', 'ADJUSTMENT_BATCH_EXISTING_LOT', 409);
        }
        if (isGeneric) {
          await insertBatchRow(trx, 'inventory_batches', {
            tenant_id: scope.tenantId,
            account_id: scope.accountId,
            product_id: productId,
            batch_number: batchNumber,
            expiry_date: expiryDate || null,
            quantity: amount,
            unit_cost: input.unitCost,
            location_id: locationId,
            supplier_name: null,
            status: 'active',
            notes: `زيادة تسوية موثقة: ${input.reason}`,
          });
        } else {
          await insertBatchRow(trx, 'pharmacy_batches', {
            tenant_id: scope.tenantId,
            account_id: scope.accountId,
            product_id: productId,
            drug_id: drug?.id || null,
            batch_number: batchNumber,
            expiry_date: expiryDate,
            quantity: amount,
            unit_cost: input.unitCost,
            location_id: locationId,
            supplier_name: null,
            status: 'active',
            notes: `زيادة تسوية موثقة: ${input.reason}`,
          });
        }
      }
    }
  } else if (allocations.length) {
    throw new AppError('الصنف غير مرتبط بتشغيلات', 'ADJUSTMENT_UNEXPECTED_BATCH_INPUT', 400);
  }
}
