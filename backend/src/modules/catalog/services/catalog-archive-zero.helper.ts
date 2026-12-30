import { sql, type Kysely } from '../../../database/kysely';
import type { Database } from '../../../database/database.types';
import { updateBatchRowsByIds, type BatchLedgerTable } from '../../../common/utils/batch-ledger-writer';
import { assertWriteOffApproval, writeOffUnitValue } from '../../../common/utils/anti-theft-settings.util';
import type { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';

/**
 * Prompt 6 [I15] — zeroStock archive also zeroes batch rows and
 * retires in-stock serials, so an archived product cannot keep
 * sellable batch/serial traces after its balance hits zero.
 * Batch writes go through the central batch-ledger writer;
 * hand-DDL harnesses may lack a table: to_regclass guards each one.
 */
export async function zeroProductBatchesAndSerials(
  trx: Kysely<Database>,
  tenantId: string,
  productId: number,
): Promise<void> {
  const exists = async (table: string) => {
    const row = await sql<{ reg: string | null }>`select to_regclass(${table})::text as reg`
      .execute(trx)
      .then((r) => r.rows[0])
      .catch(() => null);
    return Boolean(row?.reg);
  };
  const anyTrx = trx as unknown as Kysely<Record<string, Record<string, unknown>>>;
  for (const table of ['inventory_batches', 'pharmacy_batches'] as BatchLedgerTable[]) {
    if (!(await exists(table))) continue;
    const rows = await anyTrx
      .selectFrom(table)
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('product_id', '=', productId)
      .where('quantity', '!=', 0)
      .execute();
    await updateBatchRowsByIds(
      trx,
      table,
      tenantId,
      rows.map((row) => Number(row.id)),
      { quantity: 0, status: 'depleted' },
    );
  }
  if (await exists('product_serials')) {
    await trx
      .updateTable('product_serials')
      .set({ status: 'scrapped' })
      .where('tenant_id', '=', tenantId)
      .where('product_id', '=', productId)
      .where('status', '=', 'in_stock')
      .execute();
  }
}

/**
 * Bulk-archive zeroing pre-gate: the anti-theft write-off gate runs on
 * the SUM across the whole call before anything is archived, so many
 * small products cannot slice under the threshold; each per-product
 * toggle re-checks its own product with the same credential. Each
 * product is measured at max(global, positive location sum) — the
 * same quantity the single-archive gate uses. Runs inside a
 * transaction so the cumulative gate's advisory lock applies.
 */
export async function assertBulkArchiveZeroingGate(params: {
  db: Kysely<Database>;
  tenantId: string;
  actor: AuthContext;
  ids: number[];
  existingRows: Array<{
    id: number | string;
    stock_qty?: number | string | null;
    cost_price?: number | string | null;
    retail_price?: number | string | null;
    is_active?: boolean | null;
  }>;
  managerPin?: string | null;
}): Promise<void> {
  const locationRows = await params.db
    .selectFrom('product_location_stock')
    .select(['product_id', 'qty'])
    .where(sql<boolean>`product_id = ANY(${params.ids}::bigint[])`)
    .where('tenant_id', '=', params.tenantId)
    .execute();
  const positiveLocationQtyByProduct = new Map<number, number>();
  for (const locRow of locationRows) {
    const productId = Number(locRow.product_id);
    positiveLocationQtyByProduct.set(
      productId,
      (positiveLocationQtyByProduct.get(productId) || 0) + Math.max(0, Number(locRow.qty || 0)),
    );
  }
  let lossValue = 0;
  let valueKnown = true;
  let hasLoss = false;
  for (const row of params.existingRows) {
    if (!row.is_active) continue;
    const qty = Math.max(
      Math.max(0, Number(row.stock_qty || 0)),
      positiveLocationQtyByProduct.get(Number(row.id)) || 0,
    );
    if (qty <= 0) continue;
    hasLoss = true;
    const value = writeOffUnitValue(row.cost_price, row.retail_price);
    if (!value.valueKnown) valueKnown = false;
    lossValue += qty * value.unitValue;
  }
  await params.db.transaction().execute((trx) =>
    assertWriteOffApproval(trx, {
      tenantId: params.tenantId,
      auth: params.actor,
      lossValue,
      hasLoss,
      valueKnown,
      managerPin: params.managerPin ?? undefined,
      requiredMsg: 'تصفير أرصدة الأصناف عند الأرشفة الجماعية يتطلب اعتماداً بكلمة مرور مدير محدد (درع منع السرقة)',
      requiredCode: 'WRITE_OFF_MANAGER_APPROVAL_REQUIRED',
      passwordOnlyMsg: 'رمز المدير المشترك لا يكفي؛ اعتماد تصفير الأرشفة يتطلب كلمة مرور حساب مدير محدد',
      passwordOnlyCode: 'WRITE_OFF_MANAGER_PASSWORD_REQUIRED',
    }),
  );
}
