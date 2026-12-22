import { Kysely, sql, Transaction } from '../../../database/kysely';
import { Database } from '../../../database/database.types';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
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
 *
 * Liquidation 2 [I1] — the single-audit value is not the whole
 * control: slicing one large write-off into repeated small bin
 * audits, or auditing a product whose unit cost is zero (variance
 * value always 0), must not walk under the threshold. Approval is
 * therefore also required when the unit cost is not positive, when
 * any prior non-zero bin-audit adjustment for the same
 * tenant/product/location landed in the last 24 hours, or when the
 * prior 24h audit value plus this variance reaches the threshold.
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
): Promise<{ approvedById: number | null; varianceValue: number }> {
  const varianceValue = Math.abs(Number(params.variance || 0) * Number(params.unitCost || 0));
  if (!params.variance) return { approvedById: null, varianceValue: 0 };
  const antiTheft = await loadAntiTheftSettings(trx, params.tenantId);
  let needsApproval =
    antiTheft.requireManagerForWriteOff ||
    varianceValue >= antiTheft.writeOffAlertThreshold ||
    !(Number(params.unitCost) > 0);
  if (!needsApproval && params.productId != null && params.locationId != null) {
    const prior = await trx
      .selectFrom('stock_movements')
      .select([
        sql<number>`count(*)::int`.as('n'),
        sql<number>`coalesce(sum(abs(qty * coalesce(unit_cost, 0))), 0)`.as('prior_value'),
      ])
      .where('tenant_id', '=', params.tenantId)
      .where('product_id', '=', params.productId)
      .where('location_id', '=', params.locationId)
      .where('reference_type', '=', 'bin_audit')
      .where('movement_type', '=', 'adjust')
      .where('qty', '!=', 0)
      .where(sql<boolean>`created_at >= NOW() - INTERVAL '24 hours'`)
      .executeTakeFirst();
    needsApproval =
      Number(prior?.n || 0) >= 1 || Number(prior?.prior_value || 0) + varianceValue >= antiTheft.writeOffAlertThreshold;
  }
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
