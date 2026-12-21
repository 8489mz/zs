import { Kysely, sql } from '../../database/kysely';
import { AppError } from '../../common/errors/app-error';
import { Database } from '../../database/database.types';
import type { AuthContext } from '../../core/auth/interfaces/auth-context.interface';

/*
 * Rank guards extracted from UsersService (file-size cap) with
 * behaviour unchanged: the role-rank ordering behind the grant
 * ceiling and the peer-admin actions, the actor's stored rank, the
 * last-active-manager protection, and the stored-permissions parsing
 * those guards compare against. Callers pass the executor and the
 * tenant scope explicitly; nothing here reads service state.
 */

export function parseStoredPermissions(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map(String);
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

export function samePermissionSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((item) => set.has(item));
}

// INV-USER-GRANT-SUBSET: role rank for the grant ceiling. The DTO allows
// exactly three roles; the ordering is evidenced by the existing
// super_admin-to-admin demotion outside the platform tenant and by the
// demotion/session-revocation handling of super_admin/admin as the
// elevated roles. Unknown role strings rank 0 (fail closed).
export function roleRank(role: unknown): number {
  if (role === 'super_admin') return 3;
  if (role === 'admin') return 2;
  if (role === 'cashier') return 1;
  return 0;
}

// INV-USER-PEER-ADMIN-ACTIONS: the actor's stored role rank (same
// authoritative read as the grant guard; the AuthContext role is only
// the fallback when no actor row exists).
export async function actorRoleRank(executor: Kysely<Database>, actor: AuthContext, tenantId: string): Promise<number> {
  const actorRow = await executor
    .selectFrom('users')
    .select('role')
    .where('id', '=', actor.userId)
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .executeTakeFirst();
  return roleRank(actorRow ? String(actorRow.role) : actor.role);
}

// Last active manager (admin/super_admin) in the tenant must never be
// disabled or demoted out of a manager role — the tenant would be left
// with nobody able to administer it. Counted inside the caller's
// transaction, so a bulk sync disabling/demoting managers one by one
// is stopped at the final one.
export async function assertNotLastActiveManager(
  trx: Kysely<Database>,
  existing: { id?: unknown; role: unknown; is_active: unknown },
  next: { role?: string; isActive: boolean },
  tenantId: string,
): Promise<void> {
  const storedActive = existing.is_active !== false && existing.is_active !== 0;
  const isManager = existing.role === 'admin' || existing.role === 'super_admin';
  if (!storedActive || !isManager) return;
  const staysManager = next.isActive && (next.role === 'admin' || next.role === 'super_admin');
  if (staysManager) return;
  const rows = await trx
    .selectFrom('users')
    .select(['id'])
    .where('role', 'in', ['admin', 'super_admin'])
    .where('is_active', '=', true)
    .where(sql<boolean>`tenant_id = ${tenantId}`)
    .execute();
  const others = rows.filter((row) => Number(row.id) !== Number(existing.id));
  if (!others.length) {
    throw new AppError(
      'لا يمكن تعطيل أو تخفيض رتبة آخر مدير فعّال في المنشأة. عيّن مديراً آخر أولاً.',
      'LAST_ACTIVE_MANAGER_PROTECTED',
      403,
    );
  }
}
