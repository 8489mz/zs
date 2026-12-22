import { sql, type Kysely } from '../../../database/kysely';
import type { Database } from '../../../database/database.types';
import { updateBatchRowsByIds, type BatchLedgerTable } from '../../../common/utils/batch-ledger-writer';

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
