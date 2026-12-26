import { AppError } from '../../../common/errors/app-error';
import type { Kysely } from '../../../database/kysely';
import type { Database } from '../../../database/database.types';
import type { RawBuilder } from 'kysely';

export const DEFAULT_PRODUCTION_LOCATION_KEY = 'manufacturing.default_production_location';

/** Empty clears the default; anything else must be a location of this tenant. */
export async function assertProductionLocationSetting(
  db: Kysely<Database>,
  tenantPredicate: RawBuilder<boolean>,
  payload: Record<string, unknown>,
): Promise<void> {
  if (!(DEFAULT_PRODUCTION_LOCATION_KEY in payload)) return;
  const raw = String(payload[DEFAULT_PRODUCTION_LOCATION_KEY] ?? '').trim();
  payload[DEFAULT_PRODUCTION_LOCATION_KEY] = raw;
  if (!raw) return;
  const id = Number(raw);
  const location =
    Number.isInteger(id) && id > 0
      ? await db
          .selectFrom('stock_locations')
          .select(['id'])
          .where('id', '=', id)
          .where(tenantPredicate)
          .executeTakeFirst()
      : null;
  if (!location) {
    throw new AppError('موقع الإنتاج الافتراضي المحدد غير موجود', 'INVALID_PRODUCTION_LOCATION', 400);
  }
}
