import { type Kysely, type Transaction } from '../../../database/kysely';
import { Database } from '../../../database/database.types';

/**
 * The tenant's POS discount threshold settings, JSON-parsed, ready for
 * resolvePriceListDiscountCap. Read by the sale path (prepare-sale-items)
 * and by the price-list save gate (price-lists.service).
 */
export async function loadPosDiscountCapSettings(
  db: Kysely<Database> | Transaction<Database>,
  tenantId: string,
): Promise<Map<string, unknown>> {
  const rows = await db
    .selectFrom('settings')
    .select(['key', 'value'])
    .where('tenant_id', '=', tenantId)
    .where('key', 'in', [
      'posMaxDiscountThresholdEnabled',
      'posMaxDiscountThresholdType',
      'posMaxDiscountThresholdValue',
    ])
    .execute()
    .catch(() => []);
  const settings = new Map<string, unknown>();
  for (const row of rows) {
    let value: unknown = row.value;
    if (typeof value === 'string') {
      try {
        value = JSON.parse(value);
      } catch {
        value = row.value;
      }
    }
    settings.set(String(row.key), value);
  }
  return settings;
}
