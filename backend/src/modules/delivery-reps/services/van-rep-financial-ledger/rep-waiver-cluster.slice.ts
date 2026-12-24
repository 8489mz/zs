import { AppError } from '../../../../common/errors/app-error';
import { isSoloAdminOverride } from '../../../../common/utils/manager-approval';
import type { AuthContext } from '../../../../core/auth/interfaces/auth-context.interface';
import { resolveRepLinkedUserId } from '../van-common.util';
import { tenantBaseCurrency, currencyMoneyDigits, roundMoney } from '../../../accounting/accounting-door';
import type { VanRepFinancialLedgerDeps } from './van-rep-financial-ledger.types';

export class RepWaiverClusterSlice {
  // Owner decision 2026-12-24: no supervisor PIN in any van flow —
  // the manager waives from his own logged-in admin account, so the
  // deps' PIN verifier is no longer consulted here.
  constructor(_deps: VanRepFinancialLedgerDeps) {}

  /**
   * M5 (INV-REP-WAIVER-APPROVAL-RULE): the rep's linked login user id,
   * resolved by phone match
   * (delivery_representatives.phone matched against users.phone or
   * users.username). Null when the rep has no linked login — the rep
   * can then never be the actor or the approver, so there is nothing
   * to refuse on this leg. Canonical implementation lives in
   * van-common.util (shared with the M18 audit attribution).
   */
  async resolveRepLinkedUserId(dbConn: any, tenantId: string, repId: number | null): Promise<number | null> {
    return resolveRepLinkedUserId(dbConn, tenantId, repId);
  }

  /**
   * The waiver approval gate. Owner decision 2026-12-24: no
   * supervisor PIN at any amount — the manager acts from his own
   * logged-in admin account and the waiver is attributed to him.
   * Checks: (1) reason is mandatory; (2) maker-checker on the
   * ACTOR — the user waiving must differ from whoever settled the
   * trip and from the rep himself, excused for a solo admin actor
   * with a logged override (the rep leg is never excused).
   */
  async assertRepWaiverApproval(
    trxAny: any,
    tenantId: string,
    accountId: string,
    item: { rep_id?: number | null; trip_id?: number | null; amount?: number | string | null },
    payload: { reason?: string; notes?: string; supervisorPin?: string },
    actorUserId: number | null,
    auth: AuthContext,
  ): Promise<{ soloOverrideUsed: boolean; waiverAmount: number }> {
    const reason = String(payload.reason ?? payload.notes ?? '').trim();
    if (!reason) {
      throw new AppError(
        'سبب الإعفاء إلزامي — اكتب سبب الاعتماد الإداري قبل إعفاء البند',
        'REP_WAIVER_REASON_REQUIRED',
        400,
      );
    }
    const bookDigits = currencyMoneyDigits(await tenantBaseCurrency(trxAny, tenantId));
    const waiverAmount = roundMoney(Number(item.amount || 0), bookDigits);
    const repUserId = await this.resolveRepLinkedUserId(trxAny, tenantId, item.rep_id ? Number(item.rep_id) : null);
    let tripSettledBy: number | null = null;
    if (item.trip_id) {
      const tripRow = await trxAny
        .selectFrom('van_sales_trips')
        .select(['settled_by'])
        .where('id', '=', Number(item.trip_id))
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst();
      tripSettledBy = tripRow?.settled_by ? Number(tripRow.settled_by) : null;
    }
    let soloOverrideUsed = false;
    if (actorUserId && tripSettledBy && actorUserId === tripSettledBy) {
      // INV-SOLO-ADMIN-REP-WAIVER-OVERRIDE: an admin settled the
      // trip himself — he may waive alone with a logged override;
      // no second approval is required (INV-SECOND-MANAGER-PASSWORD-REMOVED).
      if (await isSoloAdminOverride(trxAny, tenantId, auth)) {
        soloOverrideUsed = true;
      } else {
        throw new AppError(
          'لا يجوز لمن اعتمد تصفية الرحلة أن يعفي عجزها بنفسه — يعتمد الإعفاء مشرف آخر (فصل المهام)',
          'REP_WAIVER_MAKER_CHECKER',
          403,
        );
      }
    }
    if (actorUserId && repUserId && actorUserId === repUserId) {
      throw new AppError(
        'لا يجوز للمندوب أن يعفي عجزه بنفسه — يعتمد الإعفاء مشرف آخر (فصل المهام)',
        'REP_WAIVER_MAKER_CHECKER',
        403,
      );
    }
    return { soloOverrideUsed, waiverAmount };
  }
}
