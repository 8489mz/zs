import { type Kysely } from '../../../database/kysely';
import { Database } from '../../../database/database.types';

export type ReportDeliverySettings = {
  deliveryFeeMode: 'freelance_courier' | 'store_fleet';
  storeFleetCommissionRate: number;
};

/**
 * The tenant delivery-fee settings every profit figure depends on: they decide
 * whether an unmarked delivery fee is a courier pass-through or store revenue.
 */
export async function resolveReportDeliverySettings(
  db: Kysely<Database>,
  tenantId: string,
): Promise<ReportDeliverySettings> {
  const read = (key: string) =>
    db
      .selectFrom('settings')
      .select(['value'])
      .where('key', '=', key)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();
  const [modeRow, rateRow] = await Promise.all([read('deliveryFeeMode'), read('storeFleetCommissionRate')]);

  let deliveryFeeMode: ReportDeliverySettings['deliveryFeeMode'] = 'freelance_courier';
  if (modeRow?.value) {
    try {
      const parsed = typeof modeRow.value === 'string' ? JSON.parse(modeRow.value) : modeRow.value;
      deliveryFeeMode = parsed === 'store_fleet' ? 'store_fleet' : 'freelance_courier';
    } catch {
      deliveryFeeMode = String(modeRow.value).includes('store_fleet') ? 'store_fleet' : 'freelance_courier';
    }
  }

  let storeFleetCommissionRate = 0;
  if (rateRow?.value) {
    try {
      const parsed = typeof rateRow.value === 'string' ? JSON.parse(rateRow.value) : rateRow.value;
      storeFleetCommissionRate = Number(parsed || 0);
    } catch {
      storeFleetCommissionRate = Number(rateRow.value || 0);
    }
  }

  return { deliveryFeeMode, storeFleetCommissionRate };
}
