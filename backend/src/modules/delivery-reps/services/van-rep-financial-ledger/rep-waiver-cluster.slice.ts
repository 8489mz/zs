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
    payload: { reason?: string; notes?: string; waiverReasonCode?: string; supervisorPin?: string },
    actorUserId: number | null,
    auth: AuthContext,
  ): Promise<{ soloOverrideUsed: boolean; settledWithSharedPin: boolean; waiverAmount: number }> {
    const reason = String(payload.reason ?? payload.notes ?? '').trim();
    if (!reason) {
      throw new AppError(
        'سبب الإعفاء إلزامي — اكتب سبب الاعتماد الإداري قبل إعفاء البند',
        'REP_WAIVER_REASON_REQUIRED',
        400,
      );
    }
    if (reason.length < 6) {
      throw new AppError(
        'سبب الإعفاء مختصر جداً — يرجى كتابة سبب تفصيلي واضح (6 أحرف على الأقل بدلاً من كلمة واحدة)',
        'REP_WAIVER_REASON_TOO_SHORT',
        400,
      );
    }
    const bookDigits = currencyMoneyDigits(await tenantBaseCurrency(trxAny, tenantId));
    const waiverAmount = roundMoney(Number(item.amount || 0), bookDigits);

    // Configurable financial ceiling for non-admin supervisors (default 500).
    // Owners / tenant admins are never blocked by this supervisor cap.
    const isAdminActor = auth.role === 'admin' || auth.role === 'super_admin';
    if (!isAdminActor && waiverAmount > 0) {
      const capRow = await trxAny
        .selectFrom('settings')
        .select(['value'])
        .where('tenant_id', '=', tenantId)
        .where('key', '=', 'van_waiver_max_supervisor_amount')
        .executeTakeFirst()
        .catch(() => null);
      const parsedCap = capRow?.value !== undefined && capRow?.value !== null ? Number(capRow.value) : 500;
      const supervisorCap = Number.isFinite(parsedCap) && parsedCap >= 0 ? parsedCap : 500;
      if (waiverAmount > supervisorCap) {
        throw new AppError(
          `مبلغ الإعفاء (${waiverAmount}) يتجاوز الحد المسموح لصلاحية المشرف (${supervisorCap}) — يتطلب اعتماد صاحب المنشأة أو مدير النظام`,
          'REP_WAIVER_SUPERVISOR_CAP_EXCEEDED',
          403,
        );
      }
    }

    const repUserId = await this.resolveRepLinkedUserId(trxAny, tenantId, item.rep_id ? Number(item.rep_id) : null);
    let tripSettledBy: number | null = null;
    let settledWithSharedPin = false;
    if (item.trip_id) {
      const tripRow = await trxAny
        .selectFrom('van_sales_trips')
        .select(['settled_by', 'notes'])
        .where('id', '=', Number(item.trip_id))
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst();
      tripSettledBy = tripRow?.settled_by ? Number(tripRow.settled_by) : null;
      if (
        !tripSettledBy &&
        (String(tripRow?.notes || '').includes('shared_manager_pin') ||
          String(tripRow?.notes || '').includes('برمز المدير المشترك'))
      ) {
        settledWithSharedPin = true;
      }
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
    return { soloOverrideUsed, settledWithSharedPin, waiverAmount };
  }
}
