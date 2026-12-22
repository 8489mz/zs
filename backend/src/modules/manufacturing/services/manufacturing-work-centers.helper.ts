import { sql, type Kysely } from '../../../database/kysely';
import type { Database } from '../../../database/database.types';
import type { AuditService } from '../../../core/audit/audit.service';
import type { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../../core/auth/utils/tenant-boundary';
import type { UpsertWorkCenterDto } from '../dto/manufacturing.dto';

/**
 * Work-center CRUD extracted from ManufacturingService (Prompt 8) so the
 * service stays under its file-size baseline. Behaviour unchanged.
 */

export async function listWorkCenters(db: Kysely<Database>, audit: AuditService, auth: AuthContext) {
  const scope = requireTenantScope(auth);
  const workCenters = await db
    .selectFrom('manufacturing_work_centers')
    .selectAll()
    .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
    .orderBy('code', 'asc')
    .execute();
  return { ok: true, workCenters };
}

export async function upsertWorkCenter(
  db: Kysely<Database>,
  audit: AuditService,
  id: number | null,
  dto: UpsertWorkCenterDto,
  auth: AuthContext,
) {
  const scope = requireTenantScope(auth);
  if (id) {
    const updated = await db
      .updateTable('manufacturing_work_centers')
      .set({
        code: dto.code.trim(),
        name: dto.name.trim(),
        cost_per_hour: dto.costPerHour ?? 0,
        capacity: dto.capacity ?? 1,
        time_efficiency: dto.timeEfficiency ?? 100,
        status: dto.status || 'active',
        notes: dto.notes ?? null,
        updated_at: sql`NOW()`,
      })
      .where('id', '=', id)
      .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
      .returningAll()
      .executeTakeFirstOrThrow();

    await audit.log('تعديل مركز عمل', `تم تعديل مركز العمل ${dto.name} (${dto.code})`, auth);
    return { ok: true, workCenter: updated };
  }

  const inserted = await db
    .insertInto('manufacturing_work_centers')
    .values({
      tenant_id: scope.tenantId,
      account_id: scope.accountId,
      code: dto.code.trim(),
      name: dto.name.trim(),
      cost_per_hour: dto.costPerHour ?? 0,
      capacity: dto.capacity ?? 1,
      time_efficiency: dto.timeEfficiency ?? 100,
      status: dto.status || 'active',
      notes: dto.notes ?? null,
    })
    .returningAll()
    .executeTakeFirstOrThrow();

  await audit.log('إنشاء مركز عمل', `تم إنشاء مركز العمل ${dto.name} (${dto.code})`, auth);
  return { ok: true, workCenter: inserted };
}

export async function deleteWorkCenter(db: Kysely<Database>, audit: AuditService, id: number, auth: AuthContext) {
  const scope = requireTenantScope(auth);
  await db
    .deleteFrom('manufacturing_work_centers')
    .where('id', '=', id)
    .where(sql<boolean>`tenant_id = ${scope.tenantId}`)
    .execute();

  await audit.log('حذف مركز عمل', `تم حذف مركز العمل #${id}`, auth);
  return { ok: true };
}

export async function getWorkOrderOperations(
  db: Kysely<Database>,
  audit: AuditService,
  workOrderId: number,
  auth: AuthContext,
) {
  const scope = requireTenantScope(auth);
  const operations = await db
    .selectFrom('manufacturing_wo_operations as op')
    .innerJoin('manufacturing_work_centers as wc', (join) =>
      join.onRef('wc.id', '=', 'op.work_center_id').onRef('wc.tenant_id', '=', 'op.tenant_id'),
    )
    .select([
      'op.id',
      'op.work_order_id',
      'op.work_center_id',
      'op.operation_name',
      'op.sequence',
      'op.duration_hours',
      'op.hourly_cost',
      'op.total_cost',
      'op.status',
      'op.notes',
      'op.created_at',
      'wc.name as work_center_name',
      'wc.code as work_center_code',
    ])
    .where('op.work_order_id', '=', workOrderId)
    .where(sql<boolean>`op.tenant_id = ${scope.tenantId}`)
    .orderBy('op.sequence', 'asc')
    .execute();

  return { ok: true, operations };
}
