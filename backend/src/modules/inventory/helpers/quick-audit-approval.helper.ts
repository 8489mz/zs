import { Kysely, sql, Transaction } from '../../../database/kysely';
import { Database } from '../../../database/database.types';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { AppError } from '../../../common/errors/app-error';
import { loadAntiTheftSettings } from '../../../common/utils/anti-theft-settings.util';
import { assertWriteOffManagerPassword } from './inventory-loss-prevention.helper';

/**
 * I1 closure — bin quick-audit variance approval, cumulative and
 * persisted. Approval is required when anti-theft requires a manager
 * for write-offs, when the unit cost is not positive (variance value
 * would always read 0), or when the user's prior UNAPPROVED bin-audit
 * variance for this tenant+product — across ALL locations, with NO
 * time window, since the last manager-approved movement — plus this
 * variance reaches the write-off alert threshold. Slicing a large
 * write-off across locations, days or small audits no longer walks
 * under the threshold; only a manager approval settles the
 * accumulation, and it is persisted on the movement row
 * (stock_movements.approved_by) by the caller.
 *
 * The check runs under an advisory transaction lock keyed by
 * tenant+product+user (the product row FOR UPDATE in the caller is
 * the other half), so concurrent audits cannot both read the same
 * prior sum. A null user fails closed. Admin/super_admin acting
 * directly is the approval; anyone else presents a manager password
 * (shared PIN never counts). Zero variance never needs approval.
 */
export async function assertQuickAuditVarianceApproval(
  trx: Kysely<Database> | Transaction<Database>,
  params: {
    tenantId: string;
    auth: AuthContext;
    variance: number;
    unitCost: number;
    managerPin?: string;
    productId?: number;
    locationId?: number | null;
  },
): Promise<{ approvedById: number | null; varianceValue: number; priorUnapprovedValue: number }> {
  const varianceValue = Math.abs(Number(params.variance || 0) * Number(params.unitCost || 0));
  if (!params.variance) return { approvedById: null, varianceValue: 0, priorUnapprovedValue: 0 };
  const userId = Number(params.auth.userId || 0);
  if (!(userId > 0) || params.productId == null) {
    throw new AppError(
      'فروق جرد الرف تتطلب مستخدماً محدداً وصنفاً محدداً لاعتمادها',
      'BIN_AUDIT_ACTOR_REQUIRED',
      403,
    );
  }
  if ((trx as { isTransaction?: boolean }).isTransaction !== true) {
    throw new AppError(
      'اعتماد فروق جرد الرف يجب أن يعمل داخل معاملة',
      'BIN_AUDIT_TRANSACTION_REQUIRED',
      500,
    );
  }
  await sql`select pg_advisory_xact_lock(hashtext(${`bin_audit:${params.tenantId}:${params.productId}:${userId}`}))`.execute(
    trx,
  );
  const antiTheft = await loadAntiTheftSettings(trx, params.tenantId);
  const prior = await sql<{ prior_value: string | number | null }>`
    select coalesce(sum(abs(qty * coalesce(unit_cost, 0))), 0) as prior_value
    from stock_movements
    where tenant_id = ${params.tenantId}
      and product_id = ${params.productId}
      and created_by = ${userId}
      and reference_type = 'bin_audit'
      and movement_type = 'adjust'
      and qty != 0
      and (to_jsonb(stock_movements)->>'approved_by') is null
      and id > coalesce((
        select max(id) from stock_movements
        where tenant_id = ${params.tenantId}
          and product_id = ${params.productId}
          and created_by = ${userId}
          and reference_type = 'bin_audit'
          and movement_type = 'adjust'
          and (to_jsonb(stock_movements)->>'approved_by') is not null
      ), 0)
  `.execute(trx);
  const priorUnapprovedValue = Number(prior.rows[0]?.prior_value || 0);
  const needsApproval =
    antiTheft.requireManagerForWriteOff ||
    !(Number(params.unitCost) > 0) ||
    priorUnapprovedValue + varianceValue >= antiTheft.writeOffAlertThreshold;
  if (!needsApproval) return { approvedById: null, varianceValue, priorUnapprovedValue };
  if (params.auth.role === 'admin' || params.auth.role === 'super_admin') {
    return { approvedById: userId, varianceValue, priorUnapprovedValue };
  }
  const approval = await assertWriteOffManagerPassword(trx, params.auth, params.managerPin, {
    requiredMsg: 'فروق جرد الرف تتطلب اعتماداً بكلمة مرور مدير محدد (درع منع السرقة)',
    requiredCode: 'BIN_AUDIT_MANAGER_APPROVAL_REQUIRED',
    passwordOnlyMsg: 'رمز المدير المشترك لا يكفي؛ اعتماد فروق الجرد يتطلب كلمة مرور حساب مدير محدد',
    passwordOnlyCode: 'BIN_AUDIT_MANAGER_PASSWORD_REQUIRED',
  });
  return { approvedById: approval.authorizedById, varianceValue, priorUnapprovedValue };
}
