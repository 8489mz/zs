import { Kysely, Transaction } from '../../../database/kysely';
import { Database } from '../../../database/database.types';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { AppError } from '../../../common/errors/app-error';
import { loadAntiTheftSettings } from '../../../common/utils/anti-theft-settings.util';
import { assertWriteOffManagerPassword } from './inventory-loss-prevention.helper';

/**
 * Prompt 6 [I1] — bin quick-audit variance approval, tied to the same
 * stocktake-variance / anti-theft controls: a non-zero variance needs
 * an identified manager approval when anti-theft requires a manager
 * for write-offs, or when the variance value reaches the write-off
 * alert threshold. Admin/super_admin acting directly is the approval;
 * anyone else presents a manager password (shared PIN never counts).
 * Zero variance never needs approval.
 */
export async function assertQuickAuditVarianceApproval(
  trx: Kysely<Database> | Transaction<Database>,
  params: {
    tenantId: string;
    auth: AuthContext;
    variance: number;
    unitCost: number;
    managerPin?: string;
  },
): Promise<{ approvedById: number | null; varianceValue: number }> {
  const varianceValue = Math.abs(Number(params.variance || 0) * Number(params.unitCost || 0));
  if (!params.variance) return { approvedById: null, varianceValue: 0 };
  const antiTheft = await loadAntiTheftSettings(trx, params.tenantId);
  const needsApproval = antiTheft.requireManagerForWriteOff || varianceValue >= antiTheft.writeOffAlertThreshold;
  if (!needsApproval) return { approvedById: null, varianceValue };
  if (params.auth.role === 'admin' || params.auth.role === 'super_admin') {
    return { approvedById: params.auth.userId ?? null, varianceValue };
  }
  const approval = await assertWriteOffManagerPassword(trx, params.auth, params.managerPin, {
    requiredMsg: 'فروق جرد الرف تتطلب اعتماداً بكلمة مرور مدير محدد (درع منع السرقة)',
    requiredCode: 'BIN_AUDIT_MANAGER_APPROVAL_REQUIRED',
    passwordOnlyMsg: 'رمز المدير المشترك لا يكفي؛ اعتماد فروق الجرد يتطلب كلمة مرور حساب مدير محدد',
    passwordOnlyCode: 'BIN_AUDIT_MANAGER_PASSWORD_REQUIRED',
  });
  return { approvedById: approval.authorizedById, varianceValue };
}
