import { sql, type Kysely, type Transaction } from '../../../database/kysely';
import type { Database } from '../../../database/database.types';
import { AppError } from '../../../common/errors/app-error';
import { insertBatchRow, updateBatchRow } from '../../../common/utils/batch-ledger-writer';
import { getTenantTimezone, todayTenantDate } from '../../../common/utils/tenant-timezone.util';
import { roundQty } from '../../../common/utils/financial-integrity';
import {
  assertSerialLocationBalance,
  countActiveSerialsAtLocation,
  lockSerialLocationBalance,
  resolveSerialLocationId,
} from '../../../common/utils/serial-location-balance.helper';


type Trx = Kysely<Database> | Transaction<Database>;
export interface ManufacturingScope {
  tenantId: string;
  accountId: string;
}

async function tableExists(trx: Trx, table: string): Promise<boolean> {
  const row = await sql<{ reg: string | null }>`select to_regclass(${`public.${table}`}) as reg`.execute(trx);
  return Boolean(row.rows[0]?.reg);
}

async function serialTracked(trx: Trx, tenantId: string, productId: number): Promise<boolean> {
  if (!(await tableExists(trx, 'product_serials'))) return false;
  const product = await sql<{ tracked: string | null }>`
    select to_jsonb(p)->>'track_serials' as tracked from products p
    where tenant_id = ${tenantId} and id = ${productId}
  `.execute(trx);
  if (product.rows[0]?.tracked === 'true') return true;
  const serial = await trx
    .selectFrom('product_serials')
    .select('id')
    .where('tenant_id', '=', tenantId)
    .where('product_id', '=', productId)
    .limit(1)
    .executeTakeFirst();
  return Boolean(serial);
}

type BatchLedger = 'pharmacy' | 'inventory';

async function batchLedger(trx: Trx, tenantId: string, productId: number): Promise<BatchLedger | null> {
  if (await tableExists(trx, 'pharmacy_batches')) {
    if (await tableExists(trx, 'pharmacy_drugs')) {
      const drug = await trx
        .selectFrom('pharmacy_drugs')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('product_id', '=', productId)
        .limit(1)
        .executeTakeFirst();
      if (drug) return 'pharmacy';
    }
    const holding = await trx
      .selectFrom('pharmacy_batches')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('product_id', '=', productId)
      .where('quantity', '>', 0)
      .limit(1)
      .executeTakeFirst();
    if (holding) return 'pharmacy';
  }
  if (await tableExists(trx, 'inventory_batches')) {
    const generic = await trx
      .selectFrom('inventory_batches')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('product_id', '=', productId)
      .limit(1)
      .executeTakeFirst();
    if (generic) return 'inventory';
  }
  if (await tableExists(trx, 'pharmacy_batches')) {
    const any = await trx
      .selectFrom('pharmacy_batches')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('product_id', '=', productId)
      .limit(1)
      .executeTakeFirst();
    if (any) return 'pharmacy';
  }
  return null;
}

interface BatchRow {
  id: number;
  quantity: string;
  expiry_date: string | null;
  location_id: number | null;
  status: string;
}

async function batchRows(trx: Trx, ledger: BatchLedger, tenantId: string, productId: number): Promise<BatchRow[]> {
  const table = ledger === 'pharmacy' ? 'pharmacy_batches' : 'inventory_batches';
  const rows = await sql<BatchRow>`
    select id, quantity::text as quantity, to_jsonb(b)->>'expiry_date' as expiry_date,
           location_id, status
    from ${sql.table(table)} b
    where tenant_id = ${tenantId} and product_id = ${productId}
    order by id asc
    for update
  `.execute(trx);
  return rows.rows;
}

function isUnexpired(expiry: string | null, todayKey: string): boolean {
  const exp = String(expiry || '')
    .trim()
    .slice(0, 10);
  if (!exp) return true;
  return exp.length === 7 ? exp >= todayKey.slice(0, 7) : exp >= todayKey;
}

/**
 * Prompt 8 [I18] consumption side (complete components, unbuild finished
 * product): serial-tracked units are scrapped oldest-first and
 * batch-tracked quantities are deducted FEFO, never from an expired or
 * non-active batch. Insufficient tracked stock fails closed instead of
 * letting the pooled balance drift away from the registers.
 */
export async function consumeTrackedStock(
  trx: Trx,
  scope: ManufacturingScope,
  input: { productId: number; qty: number; locationId: number | null; note: string },
): Promise<void> {
  const qty = roundQty(Number(input.qty));
  if (qty <= 0) return;
  if (await serialTracked(trx, scope.tenantId, input.productId)) {
    // I11 closure: produced serials need a destination location
    // (explicit, or the single active default; else reject).
    input.locationId = await resolveSerialLocationId(trx, scope.tenantId, input.locationId);
    if (!Number.isSafeInteger(qty)) {
      throw new AppError('Serial-tracked stock moves in whole units only', 'MANUFACTURING_SERIAL_QTY_INVALID', 400);
    }
    const serials = await trx
      .selectFrom('product_serials')
      .select(['id', 'location_id'])
      .where('tenant_id', '=', scope.tenantId)
      .where('product_id', '=', input.productId)
      .where('status', '=', 'in_stock')
      .orderBy('id', 'asc')
      .forUpdate()
      .execute();
    const eligible = serials.filter(
      (row) =>
        input.locationId == null || row.location_id == null || Number(row.location_id) === Number(input.locationId),
    );
    if (eligible.length < qty) {
      throw new AppError(
        'Insufficient in-stock serials for tracked manufacturing consumption',
        'MANUFACTURING_TRACKED_STOCK_INSUFFICIENT',
        409,
      );
    }
    for (const row of eligible.slice(0, qty)) {
      await trx
        .updateTable('product_serials')
        .set({ status: 'scrapped', location_id: null, branch_id: null, notes: input.note, updated_at: sql`NOW()` })
        .where('tenant_id', '=', scope.tenantId)
        .where('id', '=', row.id)
        .execute();
    }
  }
  const ledger = await batchLedger(trx, scope.tenantId, input.productId);
  if (!ledger) return;
  const todayKey = todayTenantDate(await getTenantTimezone(trx, scope.tenantId), new Date());
  const rows = (await batchRows(trx, ledger, scope.tenantId, input.productId))
    .filter(
      (row) =>
        row.status === 'active' &&
        Number(row.quantity) > 0 &&
        isUnexpired(row.expiry_date, todayKey) &&
        (input.locationId == null || row.location_id == null || Number(row.location_id) === Number(input.locationId)),
    )
    .sort((a, b) => {
      const ea = String(a.expiry_date || '9999-12-31');
      const eb = String(b.expiry_date || '9999-12-31');
      return ea === eb ? Number(a.id) - Number(b.id) : ea < eb ? -1 : 1;
    });
  let remaining = qty;
  for (const row of rows) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, Number(row.quantity));
    const next = roundQty(Number(row.quantity) - take);
    await updateBatchRow(
      trx,
      ledger === 'pharmacy' ? 'pharmacy_batches' : 'inventory_batches',
      scope.tenantId,
      Number(row.id),
      {
        quantity: next,
        status: next === 0 ? 'depleted' : 'active',
        updated_at: sql`NOW()`,
      },
    );
    remaining = roundQty(remaining - take);
  }
  if (remaining > 0) {
    throw new AppError(
      'Insufficient unexpired batch quantity for tracked manufacturing consumption',
      'MANUFACTURING_TRACKED_STOCK_INSUFFICIENT',
      409,
    );
  }
}

/**
 * Prompt 8 [I18] production side (complete finished/by-products, unbuild
 * recovered components): register the produced serials (caller-supplied
 * or deterministic generated) and the produced batch, so the registers
 * move with the pooled balance. A pharmacy-ledger batch needs a real
 * supplied expiry and always lands as its own row.
 */
export async function produceTrackedStock(
  trx: Trx,
  scope: ManufacturingScope,
  input: {
    productId: number;
    qty: number;
    locationId: number | null;
    unitCost: number;
    serialPrefix: string;
    serials?: string[];
    batchNumber?: string;
    batchExpiry?: string;
    note: string;
  },
): Promise<void> {
  const qty = roundQty(Number(input.qty));
  if (qty <= 0) return;
  if (await serialTracked(trx, scope.tenantId, input.productId)) {
    // I11 closure: produced serials need a destination location
    // (explicit, or the single active default; else reject).
    input.locationId = await resolveSerialLocationId(trx, scope.tenantId, input.locationId);
    if (!Number.isSafeInteger(qty)) {
      throw new AppError('Serial-tracked stock moves in whole units only', 'MANUFACTURING_SERIAL_QTY_INVALID', 400);
    }
    const supplied = (input.serials || []).map((serial) => String(serial).trim()).filter(Boolean);
    if (supplied.length && supplied.length !== qty) {
      throw new AppError(
        'Supplied serials must match the produced quantity exactly',
        'MANUFACTURING_SERIAL_QTY_INVALID',
        400,
      );
    }
    const serials = supplied.length
      ? supplied
      : Array.from({ length: qty }, (_, index) => `${input.serialPrefix}-${index + 1}`);
    if (new Set(serials.map((serial) => serial.toLowerCase())).size !== serials.length) {
      throw new AppError('Duplicate produced serial', 'MANUFACTURING_SERIAL_DUPLICATE', 409);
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
        throw new AppError('Produced serial already registered', 'MANUFACTURING_SERIAL_DUPLICATE', 409);
      }
    }
    const branchId =
      input.locationId == null
        ? null
        : ((
            await sql<{ branch_id: string | null }>`
              select to_jsonb(l)->>'branch_id' as branch_id from stock_locations l
              where tenant_id = ${scope.tenantId} and id = ${input.locationId}
            `.execute(trx)
          ).rows[0]?.branch_id ?? null);
    const balance = await lockSerialLocationBalance(trx, {
      tenantId: scope.tenantId,
      productId: input.productId,
      locationId: input.locationId,
    });
    assertSerialLocationBalance({
      mode: 'post-movement',
      existingActive: await countActiveSerialsAtLocation(trx, {
        tenantId: scope.tenantId,
        productId: input.productId,
        locationId: input.locationId,
      }),
      newCount: serials.length,
      balance: balance == null ? null : balance + qty,
    });
    await trx
      .insertInto('product_serials')
      .values(
        serials.map((serial) => ({
          tenant_id: scope.tenantId,
          account_id: scope.accountId,
          product_id: input.productId,
          serial_number: serial,
          imei_2: null,
          status: 'in_stock' as const,
          branch_id: branchId ? Number(branchId) : null,
          location_id: input.locationId,
          cost_price: input.unitCost,
          purchase_id: null,
          purchase_item_id: null,
          sale_id: null,
          sale_item_id: null,
          warranty_end_date: null,
          notes: input.note,
        })),
      )
      .execute();
  }
  // Liquidation 2 [I18]: a first production run has no batch ledger
  // yet — batchLedger only finds a ledger from existing rows. When
  // the caller explicitly sent a batch number or expiry, that is the
  // batch-tracking signal: open the generic inventory ledger with
  // this production instead of silently dropping the batch.
  const explicitBatch = Boolean(String(input.batchNumber || '').trim() || String(input.batchExpiry || '').trim());
  const ledger =
    (await batchLedger(trx, scope.tenantId, input.productId)) ??
    (explicitBatch && (await tableExists(trx, 'inventory_batches')) ? 'inventory' : null);
  if (!ledger) return;
  const table = ledger === 'pharmacy' ? 'pharmacy_batches' : 'inventory_batches';
  const todayKey = todayTenantDate(await getTenantTimezone(trx, scope.tenantId), new Date());
  const batchNumber = String(input.batchNumber || input.serialPrefix).trim();
  const expiry = String(input.batchExpiry || '').trim();
  // Liquidation 2 [I18]: a pharmacy batch is never silently merged
  // into the oldest active batch — that would relabel fresh
  // production with another batch's expiry. Expiry is always
  // required on the pharmacy ledger and every production inserts
  // its own batch row.
  if (ledger === 'pharmacy' && !expiry) {
    throw new AppError(
      'A pharmacy-tracked produced batch requires a real expiry date',
      'MANUFACTURING_BATCH_EXPIRY_REQUIRED',
      422,
    );
  }
  if (expiry && !isUnexpired(expiry, todayKey)) {
    throw new AppError('Produced batch expiry is already past', 'MANUFACTURING_BATCH_EXPIRY_INVALID', 422);
  }
  await insertBatchRow(trx, table, {
    tenant_id: scope.tenantId,
    account_id: scope.accountId,
    product_id: input.productId,
    ...(ledger === 'pharmacy' ? { drug_id: null } : {}),
    batch_number: batchNumber,
    expiry_date: expiry || null,
    quantity: qty,
    unit_cost: input.unitCost,
    location_id: input.locationId,
    supplier_name: null,
    status: 'active',
    notes: input.note,
  });
}
