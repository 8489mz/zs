import { Kysely, sql } from '../../database/kysely';
import { Database } from '../../database/database.types';
import { AppError } from '../errors/app-error';

/**
 * I11 closure — one atomic location+balance gate for every serial
 * insert path. A serial always lands at a concrete stock location:
 * an explicit locationId, or the tenant's single active location
 * (branch-scoped when a branch is known) as the unambiguous default;
 * anything else rejects explicitly instead of registering an
 * unlocated serial. The product_location_stock row(s) are locked
 * FOR UPDATE in the caller's transaction (to_regclass guard keeps
 * hand-DDL harnesses without the balance table working — location
 * stays mandatory there too), and the balance invariant matches the
 * path's timing:
 *  - 'catalog': existing active at location + new <= location qty
 *    (no stock movement accompanies catalog registration);
 *  - 'post-movement': active at location after insert <= balance
 *    (receipt/produce/increase/count already moved the quantity, or
 *    move it in the same transaction after this gate — callers pass
 *    the balance the movement will produce via expectedBalance).
 */

export function requireSerialLocationId(locationId: unknown): number {
  const id = Number(locationId);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new AppError('تسجيل السيريال يتطلب تحديد موقع المخزون', 'SERIAL_LOCATION_REQUIRED', 422);
  }
  return id;
}

export async function resolveSerialLocationId(
  trx: Kysely<Database>,
  tenantId: string,
  locationId: number | null | undefined,
  branchId?: number | null,
): Promise<number> {
  if (locationId != null && Number(locationId) > 0) {
    const id = requireSerialLocationId(locationId);
    const reg = await sql<{ reg: string | null }>`SELECT to_regclass('stock_locations')::text AS reg`.execute(trx);
    if (reg.rows[0]?.reg) {
      const row = await trx
        .selectFrom('stock_locations')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', id)
        .executeTakeFirst();
      if (!row) {
        throw new AppError('موقع المخزون المحدد للسيريال غير موجود', 'SERIAL_LOCATION_NOT_FOUND', 422);
      }
    }
    return id;
  }
  const reg = await sql<{ reg: string | null }>`SELECT to_regclass('stock_locations')::text AS reg`.execute(trx);
  if (reg.rows[0]?.reg) {
    let query = trx
      .selectFrom('stock_locations')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where(sql<boolean>`coalesce(to_jsonb(stock_locations)->>'is_active', 'true') in ('true', 't', '1')`);
    if (branchId != null) query = query.where('branch_id', '=', branchId);
    const rows = await query.orderBy('id', 'asc').limit(2).execute();
    if (rows.length === 1) return Number(rows[0].id);
  }
  throw new AppError('تسجيل السيريال يتطلب تحديد موقع المخزون صراحة', 'SERIAL_LOCATION_REQUIRED', 422);
}

export async function lockSerialLocationBalance(
  trx: Kysely<Database>,
  params: { tenantId: string; productId: number; locationId: number },
): Promise<number | null> {
  const reg = await sql<{ reg: string | null }>`SELECT to_regclass('product_location_stock')::text AS reg`.execute(trx);
  if (!reg.rows[0]?.reg) return null;
  const rows = await trx
    .selectFrom('product_location_stock')
    .select('qty')
    .where('tenant_id', '=', params.tenantId)
    .where('product_id', '=', params.productId)
    .where('location_id', '=', params.locationId)
    .forUpdate()
    .execute();
  return rows.reduce((sum, row) => sum + Number(row.qty || 0), 0);
}

export async function countActiveSerialsAtLocation(
  trx: Kysely<Database>,
  params: { tenantId: string; productId: number; locationId: number },
): Promise<number> {
  const row = await trx
    .selectFrom('product_serials')
    .select(sql<number>`count(*)::int`.as('n'))
    .where('tenant_id', '=', params.tenantId)
    .where('product_id', '=', params.productId)
    .where('status', '=', 'in_stock')
    .where('location_id', '=', params.locationId)
    .executeTakeFirst();
  return Number(row?.n || 0);
}

export function assertSerialLocationBalance(params: {
  mode: 'catalog' | 'post-movement';
  existingActive: number;
  newCount: number;
  balance: number | null;
  errorCode?: string;
}): void {
  if (params.balance == null) return;
  const after = params.existingActive + params.newCount;
  const limit = params.mode === 'catalog' ? Math.floor(params.balance) : params.balance;
  if (after > limit + 1e-9) {
    throw new AppError(
      'عدد السيريالات النشطة بالموقع يتجاوز رصيد المخزون بالموقع',
      params.errorCode || 'SERIAL_LOCATION_BALANCE_EXCEEDED',
      409,
    );
  }
}

/**
 * I11 closure: serials re-entering stock (sale return, sale
 * cancel/edit release) are stamped with a concrete location. Rows
 * that kept their location keep it; a null-location row derives the
 * sale's location, then the single active default, and otherwise
 * the re-entry rejects instead of recreating an unlocated serial.
 * Returns the location to stamp on null-location rows, or null when
 * every row already carries one.
 */
export async function resolveSerialReentryLocationId(
  trx: Kysely<Database>,
  tenantId: string,
  storedLocationIds: Array<number | null | undefined>,
  saleId?: number | null,
): Promise<number | null> {
  if (storedLocationIds.length === 0 || storedLocationIds.every((id) => id != null && Number(id) > 0)) {
    return null;
  }
  if (saleId != null && Number(saleId) > 0) {
    const reg = await sql<{ reg: string | null }>`SELECT to_regclass('sales')::text AS reg`.execute(trx);
    if (reg.rows[0]?.reg) {
      const row = await sql<{ location_id: string | null }>`
        select to_jsonb(sales)->>'location_id' as location_id
        from sales where tenant_id = ${tenantId} and id = ${Number(saleId)}
      `.execute(trx);
      const saleLocationId = Number(row.rows[0]?.location_id || 0);
      if (saleLocationId > 0) return saleLocationId;
    }
  }
  return resolveSerialLocationId(trx, tenantId, null);
}

/**
 * Hand-DDL harnesses may declare product_serials without the
 * location_id column the real schema has carried since migration
 * 0003. Reads go through to_jsonb (absent column reads null) and
 * the re-entry stamp is skipped there — production always stamps.
 */
export async function hasSerialLocationColumn(trx: Kysely<Database>): Promise<boolean> {
  const row = await sql<{ present: boolean }>`
    select exists (
      select 1 from information_schema.columns
      where table_name = 'product_serials' and column_name = 'location_id'
    ) as present
  `.execute(trx);
  return row.rows[0]?.present === true;
}

/**
 * I11 closure: release a sale's sold serials back to stock on
 * cancel/edit, stamping a concrete location on null-location rows
 * (stored, else the sale's, else the single active default).
 */
export async function releaseSaleSerialsToStock(
  trx: Kysely<Database>,
  saleId: number,
  tenantId: string,
): Promise<void> {
  const stored = await trx
    .selectFrom('product_serials')
    .select(sql<string | null>`to_jsonb(product_serials)->>'location_id'`.as('location_id'))
    .where('tenant_id', '=', tenantId)
    .where('sale_id', '=', saleId)
    .where('status', '=', 'sold')
    .forUpdate()
    .execute();
  if (stored.length === 0) return;
  const canStamp = await hasSerialLocationColumn(trx);
  const reentryLocationId = canStamp
    ? await resolveSerialReentryLocationId(
        trx,
        tenantId,
        stored.map((row) => (row.location_id != null ? Number(row.location_id) : null)),
        saleId,
      )
    : null;
  await trx
    .updateTable('product_serials')
    .set({
      status: 'in_stock',
      sale_id: null,
      sale_item_id: null,
      ...(reentryLocationId != null ? { location_id: sql`coalesce(location_id, ${reentryLocationId})` } : {}),
      updated_at: sql`NOW()`,
    })
    .where('tenant_id', '=', tenantId)
    .where('sale_id', '=', saleId)
    .where('status', '=', 'sold')
    .execute();
}
