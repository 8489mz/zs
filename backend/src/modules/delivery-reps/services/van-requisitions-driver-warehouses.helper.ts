import { AppError } from '../../../common/errors/app-error';
import { listRepUsableWarehouseScope } from './van-common.util';

/*
 * Driver warehouse list, extracted verbatim from VanRequisitionsService
 * (file-size guard). Behaviour unchanged; the service delegates.
 *
 * Package 3 slice C: this file also owns the ONE load-source
 * whitelist and its assertion, shared by submit, review and both
 * load executors (trip-open-load), so the driver list, the permit
 * default and every explicit/per-item source can never drift apart.
 * A van loads ONLY from an operational warehouse — never from
 * damaged/quarantine (unsellable custody), in_transit (transfer
 * clearing) or another van_stock (that is the inter-van transfer
 * path, with its own acceptance and journal).
 */
export const VAN_LOAD_SOURCE_LOCATION_TYPES = ['branch_stock', 'internal_warehouse', 'external_warehouse'] as const;

/**
 * Refuses a load source that does not exist in the tenant, is
 * inactive, or is not an operational warehouse type. The error
 * names the actual location type so the rep/supervisor sees why
 * the source was refused, never a generic failure.
 *
 * Branch scope: when the caller supplies branchId, a source pinned
 * to a DIFFERENT branch is refused (a branch-less source such as an
 * external warehouse stays loadable). No caller passes branchId
 * today because no rep/van branch binding exists in the schema —
 * delivery_representatives has no branch column and the van
 * location's branch_id is only the default-branch stamp written at
 * creation (getOrCreateVanLocation), not an assignment. Enforcing
 * that stamp would refuse legitimate central-warehouse loads.
 */
export async function assertVanLoadSourceLocation(
  executor: any,
  tenantId: string,
  locationId: number,
  branchId?: number | null,
): Promise<{ id: number; name: string; locationType: string; branchId: number | null }> {
  const id = Number(locationId);
  if (!Number.isInteger(id) || id <= 0) {
    throw new AppError(
      'مصدر التحميل غير محدد؛ اختر مخزناً تشغيلياً (فرع أو مخزن داخلي أو خارجي) لتحميل السيارة',
      'INVALID_SOURCE_WAREHOUSE',
      400,
    );
  }
  const location = await executor
    .selectFrom('stock_locations')
    .select(['id', 'name', 'location_type', 'branch_id', 'is_active'])
    .where('id', '=', id)
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst();
  if (!location) {
    throw new AppError(
      `مصدر التحميل #${id} غير موجود في هذه المنشأة؛ اختر مخزناً تشغيلياً لتحميل السيارة`,
      'INVALID_SOURCE_WAREHOUSE',
      400,
    );
  }
  const locationType = String(location.location_type || '');
  if (!location.is_active) {
    throw new AppError(
      `مصدر التحميل "${location.name || id}" (${locationType || 'بدون نوع'}) غير نشط؛ اختر مخزناً تشغيلياً نشطاً لتحميل السيارة`,
      'INVALID_SOURCE_WAREHOUSE',
      400,
    );
  }
  if (!(VAN_LOAD_SOURCE_LOCATION_TYPES as readonly string[]).includes(locationType)) {
    throw new AppError(
      `لا يمكن تحميل السيارة من "${location.name || id}" لأنه من نوع ${locationType || 'غير معروف'}؛ التحميل يكون فقط من مخزن فرع أو مخزن داخلي أو مخزن خارجي`,
      'INVALID_SOURCE_WAREHOUSE',
      400,
    );
  }
  const locationBranchId = location.branch_id != null ? Number(location.branch_id) : null;
  if (branchId != null && locationBranchId != null && locationBranchId !== Number(branchId)) {
    throw new AppError(
      `مصدر التحميل "${location.name || id}" (${locationType}) تابع لفرع آخر (#${locationBranchId}) غير فرع السيارة (#${Number(branchId)})`,
      'INVALID_SOURCE_WAREHOUSE',
      400,
    );
  }
  return { id, name: location.name || '', locationType, branchId: locationBranchId };
}

export async function getDriverWarehouses(db: any, tenantId: string, repId?: number) {
  // INV-REP-SCOPED-DRIVER-READS (M19/D10): a driver call carries
  // repId and sees only the operational warehouses he has loaded
  // from (his trips' / requisitions' source warehouses). A rep with
  // no load history yet falls back to the full list — see
  // listRepUsableWarehouseScope — because no assignment source
  // exists to restrict him to. Staff calls (no repId) are unchanged.
  // Package 3 slice C: both branches list ONLY the load-source
  // whitelist (previously "not van_stock", which offered damaged,
  // quarantine and in_transit locations as load sources).
  let rows: any[];
  if (repId != null) {
    const scope = await listRepUsableWarehouseScope(db, tenantId, repId);
    if (scope.hasLoadHistory) {
      rows = await db
        .selectFrom('stock_locations')
        .select(['id', 'name', 'code', 'location_type'])
        .where('tenant_id', '=', tenantId)
        .where('is_active', '=', true)
        .where('location_type', 'in', [...VAN_LOAD_SOURCE_LOCATION_TYPES])
        .where('id', 'in', [...scope.sourceWarehouseIds])
        .orderBy('id', 'asc')
        .execute();
      return rows.map((r: any) => ({
        id: Number(r.id),
        name: r.name,
        code: r.code || '',
        locationType: r.location_type,
      }));
    }
  }
  rows = await db
    .selectFrom('stock_locations')
    .select(['id', 'name', 'code', 'location_type'])
    .where('tenant_id', '=', tenantId)
    .where('is_active', '=', true)
    .where('location_type', 'in', [...VAN_LOAD_SOURCE_LOCATION_TYPES])
    .orderBy('id', 'asc')
    .execute();

  return rows.map((r: any) => ({
    id: Number(r.id),
    name: r.name,
    code: r.code || '',
    locationType: r.location_type,
  }));
}
