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

// Both lists are deduplicated before comparing: a duplicated entry
// (['sales', 'sales'] against a stored ['sales', 'canManageUsers'])
// must never fake a same-length match and wipe the peer's other
// permissions.
export function samePermissionSet(a: string[], b: string[]): boolean {
  const setA = new Set(a);
  const setB = new Set(b);
  if (setA.size !== setB.size) return false;
  return [...setB].every((item) => setA.has(item));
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

// Closure 5-2: a peer-or-higher target (actorRank <= targetRank,
// another user) may receive ONLY a neutral display-name edit. Any
// change to password, active state, role, permissions (add OR
// remove), branchIds, defaultBranchId, must_change_password,
// username, phone or email requires a strictly higher rank and
// fails closed 403 here. Unsent fields are not changes: the update
// path preserves every unsent field's stored value for every actor,
// so omitting a field can never wipe permissions, reactivate,
// clear must_change_password, or overwrite the display name.
// Returns whether the target ranks at or above the actor, so the
// caller can also refuse to revoke (kick) a peer's sessions on a
// neutral edit.
export async function assertPeerAdminActionAllowed(
  trx: Kysely<Database>,
  existing: {
    id?: unknown;
    role: unknown;
    is_active: unknown;
    permissions_json?: unknown;
    username?: unknown;
    phone?: unknown;
    default_branch_id?: unknown;
    must_change_password?: unknown;
  },
  payload: UpsertUserDto,
  actor: AuthContext,
  tenantId: string,
): Promise<boolean> {
  const peerOrHigher = roleRank(existing.role) >= (await actorRoleRank(trx, actor, tenantId));
  if (!peerOrHigher) return false;

  const isPasswordReset = Boolean(payload.password);
  const storedActive = existing.is_active !== false && existing.is_active !== 0;
  const isStatusChange = payload.isActive !== undefined && payload.isActive !== storedActive;
  const effectiveRole = payload.role === 'super_admin' && !isPlatformTenantId(tenantId) ? 'admin' : payload.role;
  const isRoleChange = Boolean(effectiveRole) && effectiveRole !== existing.role;
  const isPermissionChange =
    payload.permissions !== undefined &&
    !samePermissionSet(parseStoredPermissions(existing.permissions_json), payload.permissions);
  const isUsernameChange =
    payload.username !== undefined &&
    String(payload.username || '')
      .trim()
      .toLowerCase() !==
      String(existing.username || '')
        .trim()
        .toLowerCase();
  let isPhoneChange = false;
  if (payload.phone !== undefined) {
    if (!String(payload.phone || '').trim()) {
      isPhoneChange = true;
    } else {
      const normalized = validateAndNormalizePhone(payload.phone, payload.countryCode);
      if (normalized.isValid) {
        const storedVariants = new Set(generatePhoneSearchVariants(String(existing.phone || '')));
        isPhoneChange = !generatePhoneSearchVariants(normalized.normalized).some((variant) =>
          storedVariants.has(variant),
        );
      } else {
        isPhoneChange = true;
      }
    }
  }
  // No email column exists on users; a sent email is an identity
  // change attempt a peer may not make (higher ranks preserve the
  // stored state, which carries no email).
  const isEmailChange = payload.email !== undefined && String(payload.email || '').trim() !== '';
  const storedMustChange = existing.must_change_password === true || existing.must_change_password === 1;
  const isMustChangePasswordChange =
    payload.mustChangePassword !== undefined && payload.mustChangePassword !== storedMustChange;
  const isDefaultBranchChange =
    payload.defaultBranchId !== undefined &&
    Number(payload.defaultBranchId || 0) !== Number(existing.default_branch_id || 0);
  let isBranchChange = false;
  if (payload.branchIds !== undefined && existing.id != null) {
    const storedRows = await trx
      .selectFrom('user_branches')
      .select(['branch_id'])
      .where('user_id', '=', Number(existing.id))
      .where(sql<boolean>`tenant_id = ${tenantId}`)
      .execute()
      .catch(() => []);
    const stored = new Set(storedRows.map((row) => Number(row.branch_id)));
    const written = new Set(payload.branchIds.map((branchId) => Number(branchId)).filter((branchId) => branchId > 0));
    isBranchChange = stored.size !== written.size || [...written].some((branchId) => !stored.has(branchId));
  }

  const [message, code]: [string, string] | [null, null] = isPasswordReset
    ? ['You cannot reset the password of a user at your rank or above', 'PASSWORD_RESET_TARGET_RANK_FORBIDDEN']
    : isStatusChange
      ? ['You cannot change the active state of a user at your rank or above', 'STATUS_CHANGE_TARGET_RANK_FORBIDDEN']
      : isRoleChange
        ? ['You cannot change the role of a user at your rank or above', 'ROLE_CHANGE_TARGET_RANK_FORBIDDEN']
        : isPermissionChange
          ? ['You cannot change permissions of a user at your rank or above', 'PERMISSION_CHANGE_TARGET_RANK_FORBIDDEN']
          : isBranchChange || isDefaultBranchChange
            ? ['You cannot change branches of a user at your rank or above', 'BRANCH_CHANGE_TARGET_RANK_FORBIDDEN']
            : isMustChangePasswordChange
              ? [
                  'You cannot change the password-change flag of a user at your rank or above',
                  'MUST_CHANGE_PASSWORD_TARGET_RANK_FORBIDDEN',
                ]
              : isUsernameChange || isPhoneChange || isEmailChange
                ? [
                    'You cannot change the username, phone or email of a user at your rank or above',
                    'LOGIN_IDENTITY_CHANGE_TARGET_RANK_FORBIDDEN',
                  ]
                : [null, null];
  if (message && code) throw new AppError(message, code, 403);
  return true;
}
