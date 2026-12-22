import { sql, type Kysely } from 'kysely';
import { AppError } from '../../common/errors/app-error';

/**
 * Central IDOR guard (Core Pack 3 Axis 5).
 *
 * Every foreign id that arrives from a caller (DTO body, query, route
 * param) and is written into — or read through — a tenant-owned row must
 * be proven to belong to the caller's tenant BEFORE the write. Filtering
 * the main table by tenant_id is not enough: a cross-tenant customer /
 * product / branch id stored on an own-tenant row leaks the other
 * tenant's name/phone/price through every later JOIN.
 *
 * Usage:
 *   await assertTenantOwnsIds(trx, scope.tenantId, [
 *     { table: 'customers', ids: [dto.customerId] },
 *     { table: 'products', ids: lines.map((l) => l.productId) },
 *   ]);
 *
 * Null/undefined/empty ids are skipped (optional refs). A missing or
 * foreign id throws the same 404 either way, so existence of another
 * tenant's row is never confirmed to the caller.
 */
export interface TenantOwnedRef {
  /** Tenant-owned table name (must have tenant_id + id columns). */
  table: string;
  ids: ReadonlyArray<number | string | null | undefined>;
  /** Id column when it is not `id` (e.g. string-keyed quality tables). */
  column?: string;
}

const SAFE_IDENTIFIER = /^[a-z_][a-z0-9_]*$/;

function normalizeIds(ids: TenantOwnedRef['ids']): Array<number | string> {
  const seen = new Set<string>();
  const out: Array<number | string> = [];
  for (const raw of ids) {
    if (raw === null || raw === undefined) continue;
    const trimmed = typeof raw === 'string' ? raw.trim() : raw;
    // Numeric ids compare against bigint columns; string-keyed ids
    // (e.g. quality_control_points `qcp_<uuid>`) stay strings.
    const value = typeof trimmed === 'string' && /^\d+$/.test(trimmed) ? Number(trimmed) : trimmed;
    if (value === '' || value === 0) continue;
    const key = String(value);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
}

export async function assertTenantOwnsIds(
  trx: Kysely<any>,
  tenantId: string,
  refs: ReadonlyArray<TenantOwnedRef>,
): Promise<void> {
  const cleanTenantId = String(tenantId || '').trim();
  if (!cleanTenantId) {
    throw new AppError('Tenant scope is required', 'TENANT_SCOPE_REQUIRED', 403);
  }
  for (const ref of refs) {
    const ids = normalizeIds(ref.ids);
    if (!ids.length) continue;
    const column = ref.column || 'id';
    if (!SAFE_IDENTIFIER.test(ref.table) || !SAFE_IDENTIFIER.test(column)) {
      throw new AppError('Invalid tenant reference', 'TENANT_REF_INVALID', 400);
    }
    const rows = await sql<{ id: number | string }>`
      SELECT DISTINCT ${sql.ref(column)} AS id
      FROM ${sql.table(ref.table)}
      WHERE tenant_id = ${cleanTenantId}
        AND ${sql.ref(column)} IN (${sql.join(ids)})
    `.execute(trx);
    // Set comparison, never row count: duplicate rows for one id must
    // not mask a second id that is missing or foreign (C27).
    const found = new Set(rows.rows.map((row) => String(row.id)));
    if (ids.some((id) => !found.has(String(id)))) {
      // Same answer for "does not exist" and "belongs to another tenant".
      throw new AppError('Referenced record not found', 'TENANT_REF_NOT_FOUND', 404, {
        table: ref.table,
      });
    }
  }
}
