import { sql, type Kysely, type Transaction } from '../../../database/kysely';
import type { Database } from '../../../database/database.types';
import { AppError } from '../../../common/errors/app-error';

type Trx = Kysely<Database> | Transaction<Database>;

async function tableExists(trx: Trx, table: string): Promise<boolean> {
  const row = await sql<{ reg: string | null }>`select to_regclass(${`public.${table}`}) as reg`.execute(trx);
  return Boolean(row.rows[0]?.reg);
}

/**
 * Prompt 8 [I20]: a manufacturing location must belong to the tenant and
 * its branch (when set) must belong to the same tenant. By-product
 * locations additionally stay in the destination branch: production
 * output must not teleport across branches. Columns are read through
 * to_jsonb so hand-DDL harnesses without branch_id keep old behaviour.
 */
export async function assertManufacturingLocations(
  trx: Trx,
  tenantId: string,
  locationIds: Array<number | null | undefined>,
  sameBranchAs?: number | null,
): Promise<void> {
  const ids = [...new Set(locationIds.filter((id): id is number => id != null && Number(id) > 0).map(Number))];
  if (!ids.length) return;
  const rows = await sql<{ id: number; branch_id: string | null }>`
    select id, to_jsonb(l)->>'branch_id' as branch_id
    from stock_locations l
    where tenant_id = ${tenantId} and id in (${sql.join(ids)})
  `.execute(trx);
  const byId = new Map(rows.rows.map((row) => [Number(row.id), row.branch_id ? Number(row.branch_id) : null]));
  if (ids.some((id) => !byId.has(id))) {
    throw new AppError('Referenced record not found', 'TENANT_REF_NOT_FOUND', 404, { table: 'stock_locations' });
  }
  const branchIds = [...new Set([...byId.values()].filter((id): id is number => id != null))];
  if (branchIds.length && (await tableExists(trx, 'branches'))) {
    const branches = await sql<{ id: number }>`
      select id from branches where tenant_id = ${tenantId} and id in (${sql.join(branchIds)})
    `.execute(trx);
    const found = new Set(branches.rows.map((row) => Number(row.id)));
    if (branchIds.some((id) => !found.has(id))) {
      throw new AppError('Referenced record not found', 'TENANT_REF_NOT_FOUND', 404, { table: 'branches' });
    }
  }
  if (sameBranchAs != null && byId.has(Number(sameBranchAs))) {
    const expected = byId.get(Number(sameBranchAs));
    if (
      expected != null &&
      ids.some((id) => id !== Number(sameBranchAs) && byId.get(id) != null && byId.get(id) !== expected)
    ) {
      throw new AppError(
        'By-product location branch does not match the destination branch',
        'MANUFACTURING_LOCATION_BRANCH_MISMATCH',
        400,
      );
    }
  }
}

/**
 * Prompt 8 [I21]: an MTO work order binds a real tenant sales order that
 * actually contains the product, and a BOM that belongs to that product.
 * Returns the validated BOM id (resolving the active BOM when omitted).
 */
export async function validateMtoBinding(
  db: Kysely<Database>,
  tenantId: string,
  payload: { salesOrderId: number; productId: number; bomId?: number },
): Promise<number> {
  const product = await db
    .selectFrom('products')
    .select('id')
    .where('tenant_id', '=', tenantId)
    .where('id', '=', payload.productId)
    .executeTakeFirst();
  if (!product) throw new AppError('Product not found in tenant', 'PRODUCT_NOT_FOUND', 404);
  if (await tableExists(db, 'sales_orders')) {
    const order = await db
      .selectFrom('sales_orders')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', payload.salesOrderId)
      .executeTakeFirst();
    if (!order) throw new AppError('Sales order not found in tenant', 'SALES_ORDER_NOT_FOUND', 404);
    if (await tableExists(db, 'sales_order_items')) {
      const line = await db
        .selectFrom('sales_order_items')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('sales_order_id', '=', payload.salesOrderId)
        .where('product_id', '=', payload.productId)
        .limit(1)
        .executeTakeFirst();
      if (!line) {
        throw new AppError(
          'Sales order does not contain the manufactured product',
          'MTO_SALES_ORDER_PRODUCT_MISMATCH',
          400,
        );
      }
    }
  }
  if (payload.bomId) {
    const bom = await db
      .selectFrom('manufacturing_boms')
      .select(['id', 'product_id'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', payload.bomId)
      .executeTakeFirst();
    if (!bom) throw new AppError('BOM not found in tenant', 'BOM_NOT_FOUND', 404);
    if (Number(bom.product_id) !== Number(payload.productId)) {
      throw new AppError('BOM does not belong to the manufactured product', 'BOM_PRODUCT_MISMATCH', 400);
    }
    return Number(bom.id);
  }
  const activeBom = await db
    .selectFrom('manufacturing_boms')
    .select(['id'])
    .where('product_id', '=', payload.productId)
    .where('is_active', '=', true)
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .executeTakeFirst();
  if (!activeBom) {
    throw new AppError('لا توجد شجرة مكونات (BOM) نشطة لهذا الصنف المصنّع', 'BOM_NOT_FOUND', 404);
  }
  return Number(activeBom.id);
}
