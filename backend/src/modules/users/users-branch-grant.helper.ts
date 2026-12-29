import { AppError } from '../../common/errors/app-error';
import { normalizeBranchIds } from './helpers/users.helper';
import type { UpsertUserDto } from './dto/upsert-user.dto';
import type { AuthContext } from '../../core/auth/interfaces/auth-context.interface';

/*
 * Van Package 4 slice B (P1-47): branch grants are grants too.
 * Extracted from UsersService (file-size cap) with behaviour
 * unchanged: a non-unrestricted actor may grant only branches he
 * himself holds (user_branches + his default), the granted default
 * branch must be one of the granted branches, and a restricted
 * actor cannot widen his own branch scope through the self-edit
 * path.
 */

export async function assertBranchGrantWithinActorScope(
  trx: any,
  args: {
    payload: UpsertUserDto;
    actor: AuthContext;
    tenantId: string;
    actorRole: string;
    actorPermissions: string[];
    actorDefaultBranchId?: unknown;
    targetUserId?: number;
  },
): Promise<void> {
  const { payload, actor, tenantId, actorRole, actorPermissions, targetUserId } = args;
  const scope = { tenantId };
  const actorRow = { default_branch_id: args.actorDefaultBranchId };
  // Van Package 4 slice B (P1-47): branch grants are grants too.
  // A non-unrestricted actor may grant only branches he himself
  // holds (user_branches + his default), and the granted default
  // branch must be one of the granted branches — a default outside
  // branchIds silently widened scope through branchScope()'s union.
  const grantedBranchIds = payload.branchIds !== undefined ? normalizeBranchIds(payload.branchIds) : undefined;
  const grantedDefault =
    payload.defaultBranchId !== undefined && payload.defaultBranchId !== null && payload.defaultBranchId !== ''
      ? Number(payload.defaultBranchId)
      : undefined;
  const isUnrestrictedActor = ['owner', 'admin', 'super_admin'].includes(actorRole) || actorPermissions.includes('*');
  if (!isUnrestrictedActor && (grantedBranchIds !== undefined || grantedDefault !== undefined)) {
    const actorBranchRows = await trx
      .selectFrom('user_branches')
      .select(['branch_id'])
      .where('user_id', '=', actor.userId)
      .where('tenant_id', '=', scope.tenantId)
      .execute()
      .catch(() => []);
    const actorBranchIds = new Set(
      (actorBranchRows || []).map((row: any) => Number(row.branch_id)).filter((id: number) => id > 0),
    );
    const actorDefault = Number((actorRow as any)?.default_branch_id || 0);
    if (actorDefault > 0) actorBranchIds.add(actorDefault);
    const requested = [...(grantedBranchIds || []), ...(grantedDefault ? [grantedDefault] : [])];
    const outside = requested.find((branchId) => !actorBranchIds.has(branchId));
    if (outside !== undefined) {
      throw new AppError(
        `لا يمكنك منح صلاحية الفرع #${outside} لعدم شموله ضمن نطاق فروع حسابك.`,
        'GRANT_BRANCH_EXCEEDS_ACTOR',
        403,
      );
    }
  }
  if (grantedDefault !== undefined && Number.isInteger(grantedDefault) && grantedDefault > 0) {
    // Tenant ownership first: a foreign/nonexistent default branch must
    // refuse as cross-tenant (CORE-007), not be masked by the
    // branchIds-membership refusal below.
    await assertValidDefaultBranch(trx, grantedDefault, tenantId, trx);
    let effectiveBranchIds = grantedBranchIds;
    if (effectiveBranchIds === undefined && targetUserId) {
      const targetRows = await trx
        .selectFrom('user_branches')
        .select(['branch_id'])
        .where('user_id', '=', targetUserId)
        .where('tenant_id', '=', scope.tenantId)
        .execute()
        .catch(() => []);
      effectiveBranchIds = (targetRows || []).map((row: any) => Number(row.branch_id));
    }
    if (!(effectiveBranchIds || []).includes(grantedDefault)) {
      throw new AppError(
        'الفرع الافتراضي يجب أن يكون واحداً من الفروع الممنوحة للمستخدم (branchIds)',
        'DEFAULT_BRANCH_NOT_IN_BRANCHES',
        400,
      );
    }
  }
}

export async function assertNoSelfBranchGrant(
  trx: any,
  args: {
    payload: UpsertUserDto;
    actor: AuthContext;
    tenantId: string;
    existingRole: unknown;
    existingDefaultBranchId?: unknown;
    userId: number;
  },
): Promise<void> {
  const { payload, actor, userId: id } = args;
  const guardScope = { tenantId: args.tenantId };
  const existing = { role: args.existingRole, default_branch_id: args.existingDefaultBranchId };
  // Van Package 4 slice B (P1-47): no self branch grant. A
  // restricted actor cannot widen his own branch scope (or move
  // his default) through the self-edit path; an unrestricted
  // admin already holds every branch, so his default move is not
  // an escalation. Re-saving the same branches is unaffected.
  const selfPerms = Array.isArray(actor.permissions) ? actor.permissions : [];
  const selfUnrestricted =
    ['owner', 'admin', 'super_admin'].includes(String(existing.role || '')) || selfPerms.includes('*');
  if (!selfUnrestricted) {
    const storedBranchRows = await trx
      .selectFrom('user_branches')
      .select(['branch_id'])
      .where('user_id', '=', id)
      .where('tenant_id', '=', guardScope.tenantId)
      .execute()
      .catch(() => []);
    const storedBranchIds = (storedBranchRows || [])
      .map((row: any) => Number(row.branch_id))
      .sort((a: number, b: number) => a - b);
    const writtenBranchIds =
      payload.branchIds !== undefined ? normalizeBranchIds(payload.branchIds).sort((a, b) => a - b) : undefined;
    const branchesChanged =
      writtenBranchIds !== undefined &&
      (writtenBranchIds.length !== storedBranchIds.length ||
        writtenBranchIds.some((branchId, index) => branchId !== storedBranchIds[index]));
    const defaultChanged =
      payload.defaultBranchId !== undefined &&
      Number(payload.defaultBranchId || 0) !== Number((existing as any).default_branch_id || 0);
    if (branchesChanged || defaultChanged) {
      throw new AppError(
        'لا يمكنك تغيير فروع حسابك بنفسك؛ اطلب من الإدارة تعديل فروعك',
        'SELF_BRANCH_GRANT_FORBIDDEN',
        403,
      );
    }
  }
}

export async function assertValidDefaultBranch(
  db: any,
  branchId: number | string | null | undefined,
  tenantId: string,
  trx: any = db,
): Promise<number | null> {
  if (branchId === null || branchId === undefined || branchId === '') {
    return null;
  }
  const numId = Number(branchId);
  if (!Number.isInteger(numId) || numId <= 0) {
    return null;
  }

  const branch = await trx
    .selectFrom('branches')
    .select('id')
    .where('id', '=', numId)
    .where('tenant_id', '=', tenantId)
    .executeTakeFirst();

  if (!branch) {
    throw new AppError(
      'الفرع الافتراضي المحدد غير موجود أو لا يتبع لهذه المنشأة',
      'CROSS_TENANT_BRANCH_FORBIDDEN',
      400,
    );
  }

  return numId;
}
