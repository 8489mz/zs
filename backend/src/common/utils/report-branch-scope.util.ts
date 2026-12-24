import type { Kysely, RawBuilder } from 'kysely';
import { sql } from '../../database/kysely';
import { Database } from '../../database/database.types';
import { AuthContext } from '../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../core/auth/utils/tenant-boundary';
import { AppError } from '../errors/app-error';
import { canAccessCentralBranchScope, isUnrestrictedBranchActor } from './branch-scope-predicate.util';

/**
 * INV-REPORTS-BRANCH-SCOPE: reports and dashboards read only the branches
 * assigned to a branch-restricted user (user_branches + default branch).
 *
 * - owner/admin/super_admin: unrestricted.
 * - The assigned set covers every tenant branch: unrestricted.
 * - Asking for a branch outside the assigned set: 403, never silent data.
 * - No branch assigned at all: unchanged (tenant-wide). Such users are
 *   typically head-office accountants; restricting them is an owner decision.
 *
 * `branchScopeIds` / `branchScopeCentral` are server-only: scopeReportQuery
 * always overwrites them, so a client-supplied value is never trusted.
 */
export interface ReportBranchScope {
  /** undefined = unrestricted. */
  branchScopeIds?: number[];
  /** Restricted user may also read rows without a branch (central). */
  branchScopeCentral?: boolean;
}

type BranchFilterable = ReportBranchScope & { branchId?: number | string | null };

export async function resolveReportBranchScope(db: Kysely<Database>, auth: AuthContext): Promise<ReportBranchScope> {
  if (isUnrestrictedBranchActor(auth)) return {};
  const { tenantId } = requireTenantScope(auth);
  const result = await sql<{ id: number | string; assigned: boolean }>`
    select b.id,
      (exists (
        select 1 from user_branches ub
        where ub.branch_id = b.id and ub.user_id = ${auth.userId} and ub.tenant_id = ${tenantId}
      ) or exists (
        select 1 from users u
        where u.id = ${auth.userId} and u.tenant_id = ${tenantId} and u.default_branch_id = b.id
      )) as assigned
    from branches b
    where b.tenant_id = ${tenantId}
  `.execute(db);
  const assigned = result.rows.filter((row) => row.assigned).map((row) => Number(row.id));
  if (!assigned.length || assigned.length === result.rows.length) return {};
  return {
    branchScopeIds: assigned.sort((a, b) => a - b),
    branchScopeCentral: canAccessCentralBranchScope(auth),
  };
}

/** Returns a copy of the query carrying the caller's enforced branch scope. */
export async function scopeReportQuery<T extends object>(
  db: Kysely<Database>,
  auth: AuthContext,
  query: T,
): Promise<T & ReportBranchScope> {
  const scope = await resolveReportBranchScope(db, auth);
  const requested = Number((query as BranchFilterable).branchId || 0);
  if (scope.branchScopeIds && requested > 0 && !scope.branchScopeIds.includes(requested)) {
    throw new AppError('لا تملك صلاحية عرض تقارير هذا الفرع', 'BRANCH_SCOPE_FORBIDDEN', 403);
  }
  return { ...query, branchScopeIds: scope.branchScopeIds, branchScopeCentral: scope.branchScopeCentral };
}

export function isBranchRestricted(query: BranchFilterable | null | undefined): boolean {
  return Array.isArray(query?.branchScopeIds);
}

/**
 * One SQL predicate for the requested branch plus the enforced scope.
 * `column` is a trusted column expression such as 's.branch_id'; the
 * predicate is `true` when nothing restricts the read.
 */
export function reportBranchPredicate(
  query: BranchFilterable,
  column: string | RawBuilder<unknown>,
): RawBuilder<boolean> {
  const col = typeof column === 'string' ? sql.ref(column) : column;
  const requested = Number(query.branchId || 0);
  if (requested > 0) return sql<boolean>`${col} = ${requested}`;
  if (!query.branchScopeIds) return sql<boolean>`true`;
  if (query.branchScopeCentral)
    return sql<boolean>`(${col} is null or ${col} = any(${query.branchScopeIds}::bigint[]))`;
  return sql<boolean>`${col} = any(${query.branchScopeIds}::bigint[])`;
}

/** In-memory twin of reportBranchPredicate. */
export function reportBranchRowVisible(query: BranchFilterable, branchId: number | string | null | undefined): boolean {
  const requested = Number(query.branchId || 0);
  if (requested > 0) return Number(branchId || 0) === requested;
  if (!query.branchScopeIds) return true;
  if (branchId === null || branchId === undefined || branchId === '') return Boolean(query.branchScopeCentral);
  return query.branchScopeIds.includes(Number(branchId));
}

/** Stable cache-key fragment; two users with different scopes never share an entry. */
export function reportBranchScopeKey(query: BranchFilterable): string {
  const scope = query.branchScopeIds ? `${query.branchScopeIds.join(',')}${query.branchScopeCentral ? '+c' : ''}` : '*';
  return `${query.branchId || ''}|${scope}`;
}
