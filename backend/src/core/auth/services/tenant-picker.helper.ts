import type { Kysely } from 'kysely';
import type { Database } from '../../../database/database.types';

export interface TenantPickerRow {
  id: string;
  slug: string | null;
  business_name: string | null;
  status: string | null;
}

/*
 * Login tenant picker rows + archived set. An archived tenant is
 * suspended with a tenantArchiveRetention record; it must never
 * appear in the picker. A missing settings table (older schema)
 * reads as no archived tenants rather than breaking login.
 */
export async function loadTenantPickerRows(
  db: Kysely<Database>,
  candidateTenantIds: string[],
): Promise<{ tenantRows: TenantPickerRow[]; archivedTenantIds: Set<string> }> {
  let tenantRows: TenantPickerRow[] = [];
  let archivedTenantIds = new Set<string>();
  try {
    tenantRows = await db
      .selectFrom('tenants')
      .select(['id', 'slug', 'business_name', 'status'])
      .where('id', 'in', candidateTenantIds)
      .execute();
    const suspendedIds = tenantRows.filter((t) => t.status === 'suspended').map((t) => t.id);
    if (suspendedIds.length > 0) {
      const archiveRows = await db
        .selectFrom('settings')
        .select(['tenant_id'])
        .where('tenant_id', 'in', suspendedIds)
        .where('key', '=', 'tenantArchiveRetention')
        .execute()
        .catch(() => [] as Array<{ tenant_id: string }>);
      archivedTenantIds = new Set(archiveRows.map((r) => String(r.tenant_id)));
    }
  } catch {
    tenantRows = [];
  }
  return { tenantRows, archivedTenantIds };
}
