import type { Transaction } from 'kysely';
import { sql } from '../../database/kysely';
import type { Database } from '../../database/database.types';

/**
 * Ids of the given products that are services. A service line never moves
 * stock, so restore and COGS paths must skip it. item_type is read through
 * to_jsonb so minimal schemas without the column still work.
 */
export async function loadServiceProductIds(
  trx: Transaction<Database>,
  tenantId: string,
  productIds: Array<number | string | null | undefined>,
): Promise<Set<number>> {
  const ids = [...new Set(productIds.map((id) => Number(id || 0)).filter((id) => id > 0))];
  if (ids.length === 0) return new Set();
  const rows = await trx
    .selectFrom('products')
    .select(['id', sql<string | null>`to_jsonb(products)->>'item_type'`.as('item_type')])
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .where('id', 'in', ids)
    .execute();
  return new Set(rows.filter((row) => row.item_type === 'service').map((row) => Number(row.id)));
}
