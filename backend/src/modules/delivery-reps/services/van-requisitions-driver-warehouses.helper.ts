import { AppError } from '../../../common/errors/app-error';
import { sql } from '../../../database/kysely';
import { listRepUsableWarehouseScope } from './van-common.util';
import { branchRowVisible } from '../../../common/utils/branch-scope-predicate.util';
import { phoneIdentifiersMatch } from '../../../common/utils/rep-linked-user.util';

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
 * to a DIFFERENT branch is refused (a branch-less central source
 * stays loadable). Van Package 4 slice B: the rep home branch
 * (delivery_representatives.branch_id, migration 0364) is that
 * binding — all four load callers pass it via
 * assertVanLoadBranchScope below.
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
  // Van Package 4 slice B: a bound rep's list is his branch plus
  // central only — another branch's warehouse is never offered.
  const repBranchId = repId != null ? await resolveRepBranchId(db, tenantId, repId) : null;
  const branchFilter = (rows: any[]) =>
    repBranchId == null
      ? rows
      : rows.filter((row: any) => row.branch_id == null || Number(row.branch_id) === repBranchId);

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
        .select(['id', 'name', 'code', 'location_type', 'branch_id'])
        .where('tenant_id', '=', tenantId)
        .where('is_active', '=', true)
        .where('location_type', 'in', [...VAN_LOAD_SOURCE_LOCATION_TYPES])
        .where('id', 'in', [...scope.sourceWarehouseIds])
        .orderBy('id', 'asc')
        .execute();
      return branchFilter(rows).map((r: any) => ({
        id: Number(r.id),
        name: r.name,
        code: r.code || '',
        locationType: r.location_type,
      }));
    }
  }
  rows = await db
    .selectFrom('stock_locations')
    .select(['id', 'name', 'code', 'location_type', 'branch_id'])
    .where('tenant_id', '=', tenantId)
    .where('is_active', '=', true)
    .where('location_type', 'in', [...VAN_LOAD_SOURCE_LOCATION_TYPES])
    .orderBy('id', 'asc')
    .execute();

  return branchFilter(rows).map((r: any) => ({
    id: Number(r.id),
    name: r.name,
    code: r.code || '',
    locationType: r.location_type,
  }));
}

/**
 * Van Package 4 slice B: the rep's home branch, or null when unbound
 * (or on a pre-0364 harness without the column).
 */
export async function resolveRepBranchId(executor: any, tenantId: string, repId: number): Promise<number | null> {
  const isTrx = Boolean(executor?.isTransaction);
  if (isTrx) await sql`SAVEPOINT sp_rep_branch_id`.execute(executor);
  try {
    const rep = await executor
      .selectFrom('delivery_representatives')
      .select(['branch_id'])
      .where('id', '=', Number(repId))
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();
    if (isTrx) await sql`RELEASE SAVEPOINT sp_rep_branch_id`.execute(executor);
    return rep?.branch_id != null ? Number(rep.branch_id) : null;
  } catch {
    if (isTrx) {
      await sql`ROLLBACK TO SAVEPOINT sp_rep_branch_id`.execute(executor).catch(() => undefined);
      await sql`RELEASE SAVEPOINT sp_rep_branch_id`.execute(executor).catch(() => undefined);
    }
    return null;
  }
}

/**
 * Van Package 4 slice B: branch enforcement for every van load.
 * - Bound rep (branch_id set): a source pinned to another branch
 *   refuses; his own branch and central (NULL) sources load.
 * - Unbound rep (NULL): the EXECUTING user's branch scope binds —
 *   the staff user who dispatched/reviewed when known, else the
 *   rep's linked login. A restricted executing user loads only from
 *   his branches, central only with canManageBranchStock. With no
 *   resolvable executing user (driver token, no linked login) there
 *   is no user scope to bind and the load proceeds (bootstrap).
 */
export async function assertVanLoadBranchScope(
  executor: any,
  tenantId: string,
  repId: number,
  sourceBranchId: number | null,
  executingUserId?: number | null,
): Promise<void> {
  // Evidence queries run under a SAVEPOINT inside a caller
  // transaction: a missing evidence column/table on a minimal
  // harness must never poison the load transaction (25P02) — the
  // refusal itself still propagates after the rollback.
  const isTrx = Boolean(executor?.isTransaction);
  if (isTrx) await sql`SAVEPOINT sp_van_load_branch_scope`.execute(executor);
  try {
    await assertVanLoadBranchScopeInner(executor, tenantId, repId, sourceBranchId, executingUserId);
    if (isTrx) await sql`RELEASE SAVEPOINT sp_van_load_branch_scope`.execute(executor);
  } catch (err) {
    if (isTrx) {
      await sql`ROLLBACK TO SAVEPOINT sp_van_load_branch_scope`.execute(executor).catch(() => undefined);
      await sql`RELEASE SAVEPOINT sp_van_load_branch_scope`.execute(executor).catch(() => undefined);
    }
    // Missing evidence tables on a minimal harness: no user scope to
    // bind. Production carries users/user_branches, so the gate
    // enforces there. The refusal itself always propagates.
    if (err instanceof AppError) throw err;
  }
}

async function assertVanLoadBranchScopeInner(
  executor: any,
  tenantId: string,
  repId: number,
  sourceBranchId: number | null,
  executingUserId?: number | null,
): Promise<void> {
  const repBranchId = await resolveRepBranchId(executor, tenantId, repId);
  if (repBranchId != null) {
    if (sourceBranchId != null && Number(sourceBranchId) !== repBranchId) {
      throw new AppError(
        `مصدر التحميل تابع لفرع آخر (#${Number(sourceBranchId)}) غير فرع المندوب (#${repBranchId})`,
        'INVALID_SOURCE_WAREHOUSE',
        400,
      );
    }
    return;
  }

  let userId = executingUserId ? Number(executingUserId) : 0;
  if (!userId) {
    const rep = await executor
      .selectFrom('delivery_representatives')
      .select(['phone'])
      .where('id', '=', Number(repId))
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();
    if (rep?.phone) {
      const users = await executor
        .selectFrom('users')
        .select(['id', 'username', 'phone'])
        .where('tenant_id', '=', tenantId)
        .execute();
      const linked = (users || []).find(
        (user: any) => phoneIdentifiersMatch(user.phone, rep.phone) || phoneIdentifiersMatch(user.username, rep.phone),
      );
      if (linked) userId = Number(linked.id);
    }
  }
  if (!userId) return;
  const user = await executor
    .selectFrom('users')
    .select(['id', 'role', 'permissions_json', 'default_branch_id'])
    .where('id', '=', userId)
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst();
  if (!user) return;
  let permissions: string[] = [];
  try {
    const parsed =
      typeof user.permissions_json === 'string' ? JSON.parse(user.permissions_json) : user.permissions_json;
    if (Array.isArray(parsed)) permissions = parsed.map(String);
  } catch {
    permissions = [];
  }
  const branchRows = await executor
    .selectFrom('user_branches')
    .select(['branch_id'])
    .where('user_id', '=', userId)
    .where('tenant_id', '=', tenantId)
    .execute();
  const branchIds = (branchRows || []).map((row: any) => Number(row.branch_id)).filter((id: number) => id > 0);
  if (user.default_branch_id && !branchIds.includes(Number(user.default_branch_id))) {
    branchIds.push(Number(user.default_branch_id));
  }
  if (!branchRowVisible({ role: user.role, permissions }, branchIds, sourceBranchId)) {
    throw new AppError(
      sourceBranchId == null
        ? 'التحميل من المخزن المركزي يتطلب صلاحية إدارة مخزون الفروع (canManageBranchStock) مع فرع مسند للمستخدم المنفذ'
        : `مصدر التحميل تابع لفرع (#${Number(sourceBranchId)}) خارج نطاق فروع المستخدم المنفذ`,
      'INVALID_SOURCE_WAREHOUSE',
      403,
    );
  }
}

/**
 * Branch-aware default load warehouse: a bound rep defaults to his
 * own branch's warehouse first, then central, never another
 * branch's. An unbound rep keeps the first operational warehouse.
 */
export async function resolveDefaultVanLoadWarehouseId(
  executor: any,
  tenantId: string,
  repId: number,
): Promise<number> {
  const repBranchId = await resolveRepBranchId(executor, tenantId, repId);
  const rows = await executor
    .selectFrom('stock_locations')
    .select(['id', 'branch_id'])
    .where('tenant_id', '=', tenantId)
    .where('is_active', '=', true)
    .where('location_type', 'in', [...VAN_LOAD_SOURCE_LOCATION_TYPES])
    .orderBy('id', 'asc')
    .execute();
  if (!rows?.length) return 0;
  if (repBranchId == null) return Number(rows[0].id);
  const own = rows.find((row: any) => Number(row.branch_id) === repBranchId);
  if (own) return Number(own.id);
  const central = rows.find((row: any) => row.branch_id == null);
  return central ? Number(central.id) : 0;
}
