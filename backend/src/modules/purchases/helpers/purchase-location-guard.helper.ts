import { sql } from '../../../database/kysely';
import { AppError } from '../../../common/errors/app-error';
import { assertTenantOwnsIds } from '../../../core/tenant/assert-tenant-owns-ids';

/**
 * Caller-supplied branch and receiving locations are proven before any
 * purchase or stock row stores them: owned by the tenant, locations active
 * and not in transit. Missing and foreign ids get the same 404. The branch may
 * differ from the location's branch: the order form sends the paying shift's
 * branch with any warehouse.
 */
export async function assertPurchaseLocations(
  trx: any,
  tenantId: string,
  refs: { branchId?: unknown; headerLocationId?: unknown; locationIds: ReadonlyArray<unknown> },
): Promise<void> {
  const branchId = Number(refs.branchId || 0);
  const headerLocationId = Number(refs.headerLocationId || 0);
  const locationIds = [...new Set([headerLocationId, ...refs.locationIds.map((id) => Number(id || 0))])].filter(
    Boolean,
  );
  if (branchId) await assertTenantOwnsIds(trx, tenantId, [{ table: 'branches', ids: [branchId] }]);
  if (!locationIds.length) return;

  const rows = await trx
    .selectFrom('stock_locations')
    .select([
      'id',
      sql<string | null>`to_jsonb(stock_locations)->>'is_active'`.as('is_active'),
      sql<string | null>`to_jsonb(stock_locations)->>'location_type'`.as('location_type'),
    ])
    .where('tenant_id', '=', tenantId)
    .where('id', 'in', locationIds)
    .execute();
  const byId = new Map<number, any>(rows.map((row: any) => [Number(row.id), row]));
  for (const id of locationIds) {
    const location = byId.get(id);
    if (!location || String(location.is_active) === 'false' || location.location_type === 'in_transit') {
      throw new AppError('مكان الاستلام المحدد غير موجود أو غير متاح للاستلام', 'PURCHASE_LOCATION_NOT_FOUND', 404);
    }
  }
}
