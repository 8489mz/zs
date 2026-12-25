import { Kysely } from '../../database/kysely';
import { Database } from '../../database/database.types';

const KITCHEN_CONSUMED_STAGES = ['cooking', 'ready', 'served'];

/** The stored kitchen stage of a sale; an unreadable state reads as not started. */
export async function readKitchenStage(
  trx: Kysely<Database>,
  saleId: number,
  tenantId: string,
): Promise<string | undefined> {
  const kitchenRecord = await trx
    .selectFrom('settings')
    .select('value')
    .where('tenant_id', '=', tenantId)
    .where('key', '=', 'kds_tickets_runtime_state')
    .executeTakeFirst();
  try {
    const parsed = kitchenRecord?.value ? JSON.parse(String(kitchenRecord.value)) : null;
    return parsed?.tickets?.[String(saleId)]?.status;
  } catch {
    return 'pending';
  }
}

export function isKitchenConsumedStage(stage: string | undefined): boolean {
  return stage !== undefined && KITCHEN_CONSUMED_STAGES.includes(stage);
}

/**
 * Prepared-waste detection shared by cancelSale, updateSale and the sale
 * return: a dine-in/takeaway/delivery sale is prepared waste when it has
 * a consumed-ingredient allocation or a recipe meal AND the kitchen
 * state shows the food was consumed (KDS cooking/ready/served, or a
 * non-pending stage on a sale older than 14h / with an unreadable date).
 */
export async function detectPreparedWasteSale(
  trx: Kysely<Database>,
  sale: { id: number; order_type?: string | null; created_at?: Date | string | null },
  tenantId: string,
): Promise<boolean> {
  const saleId = Number(sale.id);
  if (!['dine_in', 'takeaway', 'delivery'].includes(String(sale.order_type || ''))) return false;
  const consumedIngredient = await trx
    .selectFrom('sale_line_stock_allocations as a')
    .innerJoin('sale_items as i', (join) =>
      join.onRef('i.id', '=', 'a.sale_line_id').onRef('i.tenant_id', '=', 'a.tenant_id'),
    )
    .select('a.id')
    .where('a.tenant_id', '=', tenantId)
    .where('i.sale_id', '=', saleId)
    .whereRef('a.product_id', '!=', 'i.product_id')
    .limit(1)
    .executeTakeFirst();
  const recipeMeal = await trx
    .selectFrom('sale_items as i')
    .innerJoin('manufacturing_boms as b', (join) =>
      join.onRef('b.product_id', '=', 'i.product_id').onRef('b.tenant_id', '=', 'i.tenant_id'),
    )
    .select('i.id')
    .where('i.tenant_id', '=', tenantId)
    .where('i.sale_id', '=', saleId)
    .where('b.is_active', '=', true)
    .limit(1)
    .executeTakeFirst();
  if (!consumedIngredient && !recipeMeal) return false;
  const stage = await readKitchenStage(trx, saleId, tenantId);
  const createdMs = sale.created_at ? new Date(sale.created_at).getTime() : NaN;
  return (
    isKitchenConsumedStage(stage) ||
    (stage !== 'pending' && (!Number.isFinite(createdMs) || Date.now() - createdMs > 14 * 60 * 60 * 1000))
  );
}
