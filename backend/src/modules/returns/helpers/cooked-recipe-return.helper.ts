import { Kysely, sql } from '../../../database/kysely';
import { Database } from '../../../database/database.types';
import { getIndustryProfile } from '../../../core/tenant/industry-profiles';
import {
  detectPreparedWasteSale,
  isKitchenConsumedStage,
  readKitchenStage,
} from '../../../common/utils/prepared-waste.util';

/**
 * The products of this sale whose returned units are a cooked recipe meal:
 * an active BOM on a sale that cancel and edit would treat as prepared
 * waste. A sale is stored as 'takeaway' by default, so the age rule alone
 * would also catch manufactured retail goods: without a consumed kitchen
 * ticket, it applies only to restaurant/cafe tenants.
 */
export async function loadCookedRecipeProductIds(
  trx: Kysely<Database>,
  sale: { id: number; order_type?: string | null; created_at?: Date | string | null },
  tenantId: string,
  productIds: number[],
): Promise<Set<number>> {
  const none = new Set<number>();
  if (!productIds.length || !['dine_in', 'takeaway', 'delivery'].includes(String(sale.order_type || ''))) return none;
  const registered = await sql<{
    tbl: string | null;
  }>`select to_regclass('public.manufacturing_boms')::text as tbl`.execute(trx);
  if (!registered.rows?.[0]?.tbl) return none;
  const recipes = await trx
    .selectFrom('manufacturing_boms')
    .select('product_id')
    .where('tenant_id', '=', tenantId)
    .where('product_id', 'in', productIds)
    .where('is_active', '=', true)
    .execute();
  if (!recipes.length) return none;
  if (!(await detectPreparedWasteSale(trx, sale, tenantId))) return none;
  if (!isKitchenConsumedStage(await readKitchenStage(trx, Number(sale.id), tenantId))) {
    const tenant = await sql<{ activity_type: string | null }>`
      select to_jsonb(t)->>'activity_type' as activity_type from tenants t where t.id = ${tenantId}`.execute(trx);
    if (getIndustryProfile(tenant.rows?.[0]?.activity_type).subVertical !== 'restaurant') return none;
  }
  return new Set(recipes.map((row) => Number(row.product_id)));
}
