import { sql, type Kysely } from '../../../database/kysely';
import type { Database } from '../../../database/database.types';

/**
 * Prompt 6 [I15] — zeroStock archive also zeroes batch rows and
 * retires in-stock serials, so an archived product cannot keep
 * sellable batch/serial traces after its balance hits zero.
 * Hand-DDL harnesses may lack a table: to_regclass guards each one.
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
  if (await exists('inventory_batches')) {
    await anyTrx
      .updateTable('inventory_batches')
      .set({ quantity: 0, status: 'depleted', updated_at: sql`NOW()` })
      .where('tenant_id', '=', tenantId)
      .where('product_id', '=', productId)
      .where('quantity', '!=', 0)
      .execute();
  }
  if (await exists('pharmacy_batches')) {
    await anyTrx
      .updateTable('pharmacy_batches')
      .set({ quantity: 0, status: 'depleted', updated_at: sql`NOW()` })
      .where('tenant_id', '=', tenantId)
      .where('product_id', '=', productId)
      .where('quantity', '!=', 0)
      .execute();
  }
  if (await exists('product_serials')) {
    await trx
      .updateTable('product_serials')
      .set({ status: 'scrapped', updated_at: sql`NOW()` })
      .where('tenant_id', '=', tenantId)
      .where('product_id', '=', productId)
      .where('status', '=', 'in_stock')
      .execute();
  }
}
