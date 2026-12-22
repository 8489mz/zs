import { Kysely, sql } from '../../database/kysely';
import { AppError } from '../../common/errors/app-error';
import { Database } from '../../database/database.types';
import type { AuthContext } from '../../core/auth/interfaces/auth-context.interface';
import { isPlatformTenantId } from '../../core/auth/utils/tenant-boundary';
import { generatePhoneSearchVariants, validateAndNormalizePhone } from '../../core/utils/phone-utils';
import type { UpsertUserDto } from './dto/upsert-user.dto';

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

// INV-USER-PEER-ADMIN-ACTIONS: an actor may reset the password of, or
// change the active state of, only a user whose stored role ranks
// strictly BELOW their own. A peer-or-higher target fails closed
// (403), so a delegated admin can neither take over a fellow admin's
// account nor disable/enable one. The check fires only on a real
// password reset or a real active-state change: an omitted isActive
// writes true, so re-enabling a disabled peer by omitting the field
// is a status change too. Liquidation 5-2 extends the same rank rule
// to the login identity itself (username + phone): renaming a peer
// or moving their login phone is an account-takeover step, so only
// the user themself or a strictly higher rank may do it. Returns
// whether the target ranks at or above the actor, so the caller can
// also refuse to revoke (kick) a peer's sessions on a neutral edit.
export async function assertPeerAdminActionAllowed(
  trx: Kysely<Database>,
  existing: { role: unknown; is_active: unknown; permissions_json?: unknown; username?: unknown; phone?: unknown },
  payload: UpsertUserDto,
  actor: AuthContext,
  tenantId: string,
): Promise<boolean> {
  const isPasswordReset = Boolean(payload.password);
  const writtenActive = payload.isActive !== false;
  const storedActive = existing.is_active !== false && existing.is_active !== 0;
  const isStatusChange = writtenActive !== storedActive;
  const effectiveRole = payload.role === 'super_admin' && !isPlatformTenantId(tenantId) ? 'admin' : payload.role;
  const isRoleChange = Boolean(effectiveRole) && effectiveRole !== existing.role;
  const writtenPermissions = new Set(payload.permissions ?? []);
  const isPermissionDowngrade = parseStoredPermissions(existing.permissions_json).some(
    (permission) => !writtenPermissions.has(permission),
  );
  const isUsernameChange =
    String(payload.username || '')
      .trim()
      .toLowerCase() !==
    String(existing.username || '')
      .trim()
      .toLowerCase();
  let isPhoneChange = false;
  if (payload.phone !== undefined && String(payload.phone || '').trim()) {
    const normalized = validateAndNormalizePhone(payload.phone, payload.countryCode);
    if (normalized.isValid) {
      const storedVariants = new Set(generatePhoneSearchVariants(String(existing.phone || '')));
      isPhoneChange = !generatePhoneSearchVariants(normalized.normalized).some((variant) =>
        storedVariants.has(variant),
      );
    }
  }
  const isLoginIdentityChange = isUsernameChange || isPhoneChange;
  const peerOrHigher = roleRank(existing.role) >= (await actorRoleRank(trx, actor, tenantId));
  if (
    peerOrHigher &&
    (isPasswordReset || isStatusChange || isRoleChange || isPermissionDowngrade || isLoginIdentityChange)
  ) {
    const [message, code] = isPasswordReset
      ? ['You cannot reset the password of a user at your rank or above', 'PASSWORD_RESET_TARGET_RANK_FORBIDDEN']
      : isStatusChange
        ? ['You cannot change the active state of a user at your rank or above', 'STATUS_CHANGE_TARGET_RANK_FORBIDDEN']
        : isRoleChange
          ? ['You cannot change the role of a user at your rank or above', 'ROLE_CHANGE_TARGET_RANK_FORBIDDEN']
          : isPermissionDowngrade
            ? [
                'You cannot remove permissions from a user at your rank or above',
                'PERMISSION_DOWNGRADE_TARGET_RANK_FORBIDDEN',
              ]
            : [
                'You cannot change the username or phone of a user at your rank or above',
                'LOGIN_IDENTITY_CHANGE_TARGET_RANK_FORBIDDEN',
              ];
    throw new AppError(message, code, 403);
  }
  return peerOrHigher;
}
