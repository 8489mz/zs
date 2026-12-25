import { Kysely, sql } from 'kysely';
import { Database } from '../../../database/database.types';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../../core/auth/utils/tenant-boundary';
import { branchRowVisible, isUnrestrictedBranchActor } from '../../../common/utils/branch-scope-predicate.util';

/**
 * The branches a kitchen user is limited to, or null for no limit: an unrestricted
 * role, or a restricted user with no branch assigned at all (single-branch kitchens
 * that never assigned one keep their view).
 */
export async function loadKdsBranchIds(db: Kysely<Database>, auth: AuthContext): Promise<number[] | null> {
  if (isUnrestrictedBranchActor(auth)) return null;
  const { tenantId } = requireTenantScope(auth);
  const ids = new Set<number>();
  const user = await db
    .selectFrom('users')
    .select(['default_branch_id'])
    .where('id', '=', auth.userId)
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .executeTakeFirst();
  if (user?.default_branch_id) ids.add(Number(user.default_branch_id));
  const rows = await db
    .selectFrom('user_branches')
    .select(['branch_id'])
    .where('user_id', '=', auth.userId)
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();
  for (const row of rows) if (Number(row.branch_id) > 0) ids.add(Number(row.branch_id));
  return ids.size ? Array.from(ids) : null;
}

/** An order without a branch stays visible to every kitchen, like the shared printers: hiding it would lose it. */
export function kdsBranchVisible(auth: AuthContext, branchIds: number[] | null, branchId: unknown): boolean {
  if (!branchIds || branchId === null || branchId === undefined) return true;
  return branchRowVisible(auth, branchIds, Number(branchId));
}
