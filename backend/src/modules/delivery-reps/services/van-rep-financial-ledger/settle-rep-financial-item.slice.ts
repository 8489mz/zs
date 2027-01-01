import { Kysely, sql } from '../../../../database/kysely';
import { AuditService } from '../../../../core/audit/audit.service';
import { AppError } from '../../../../common/errors/app-error';
import { formatDailyDocumentNumber } from '../../../../common/utils/document-number.util';
import { getTenantTimezone } from '../../../../common/utils/tenant-timezone.util';
import { Database } from '../../../../database/database.types';
import {
  AccountingPostingService,
  tenantBaseCurrency,
  currencyMoneyDigits,
  roundMoney,
  type MoneyDigits,
} from '../../../accounting/accounting-door';
export { AccountingPostingService, tenantBaseCurrency, currencyMoneyDigits, roundMoney };
export type { MoneyDigits };
import { AuthContext } from '../../../../core/auth/interfaces/auth-context.interface';
import type { VanRepFinancialLedgerDeps } from './van-rep-financial-ledger.types';

export type SettleRepFinancialItemBoundDeps = {
  assertRepWaiverApproval(
    trxAny: any,
    tenantId: string,
    accountId: string,
    item: { rep_id?: number | null; trip_id?: number | null; amount?: number | string | null },
    payload: { reason?: string; notes?: string; waiverReasonCode?: string; supervisorPin?: string },
    actorUserId: number | null,
    auth: AuthContext,
  ): Promise<{ soloOverrideUsed: boolean; settledWithSharedPin: boolean; waiverAmount: number }>;
  assertRepStockShortageCustodyLeg(
    trx: any,
    tenantId: string,
    item: { trip_id?: number | null },
    amount: number,
    bookDigits: MoneyDigits,
  ): Promise<void>;
  resolveRepShortageReceivingShift(
    trx: any,
    params: {
      tenantId: string;
      actorUserId: number | null;
      tripId: number | null;
    },
  ): Promise<{ id: number; branch_id: number | null; location_id: number | null }>;
  insertRepShortageCashRow(
    trx: any,
    params: {
      tenantId: string;
      accountId: string;
      settlementItemId: number;
      repName: string;
      amount: number;
      shift: { id: number; branch_id: number | null; location_id: number | null };
      createdBy: number | null;
      auth?: AuthContext;
      bookDigits?: MoneyDigits;
    },
  ): Promise<void>;
  repShortageCustodyStanding(trx: any, tenantId: string, item: { trip_id?: number | null }): Promise<number>;
  assertRepExpenseReimbursementCreditLeg(
    trx: any,
    tenantId: string,
    item: { trip_id?: number | null },
    amount: number,
    bookDigits: MoneyDigits,
  ): Promise<void>;
  insertRepReimbursementCashRow(
    trx: any,
    params: {
      tenantId: string;
      accountId: string;
      settlementItemId: number;
      repName: string;
      amount: number;
      shift: { id: number; branch_id: number | null; location_id: number | null };
      createdBy: number | null;
    },
  ): Promise<void>;
};

export class SettleRepFinancialItemSlice {
  private readonly db: Kysely<Database>;
  private readonly audit: AuditService;
  private readonly accountingPosting: AccountingPostingService;
  private readonly ownerAlerts: VanRepFinancialLedgerDeps['ownerAlerts'];
  private readonly bound: SettleRepFinancialItemBoundDeps;

  constructor(deps: VanRepFinancialLedgerDeps, bound: SettleRepFinancialItemBoundDeps) {
    this.db = deps.db;
    this.audit = deps.audit;
    this.accountingPosting = deps.accountingPosting;
    this.ownerAlerts = deps.ownerAlerts;
    this.bound = bound;
  }

  private async assertRepWaiverApproval(
    trxAny: any,
    tenantId: string,
    accountId: string,
    item: { rep_id?: number | null; trip_id?: number | null; amount?: number | string | null },
    payload: { reason?: string; notes?: string; waiverReasonCode?: string; supervisorPin?: string },
    actorUserId: number | null,
    auth: AuthContext,
  ): Promise<{ soloOverrideUsed: boolean; settledWithSharedPin: boolean; waiverAmount: number }> {
    return this.bound.assertRepWaiverApproval(trxAny, tenantId, accountId, item, payload, actorUserId, auth);
  }

  private async assertRepStockShortageCustodyLeg(
    trx: any,
    tenantId: string,
    item: { trip_id?: number | null },
    amount: number,
    bookDigits: MoneyDigits,
  ): Promise<void> {
    return this.bound.assertRepStockShortageCustodyLeg(trx, tenantId, item, amount, bookDigits);
  }

  private async resolveRepShortageReceivingShift(
    trx: any,
    params: {
      tenantId: string;
      actorUserId: number | null;
      tripId: number | null;
    },
  ): Promise<{ id: number; branch_id: number | null; location_id: number | null }> {
    return this.bound.resolveRepShortageReceivingShift(trx, params);
  }

  private async repShortageCustodyStanding(
    trx: any,
    tenantId: string,
    item: { trip_id?: number | null },
  ): Promise<number> {
    return this.bound.repShortageCustodyStanding(trx, tenantId, item);
  }

  private async assertRepExpenseReimbursementCreditLeg(
    trx: any,
    tenantId: string,
    item: { trip_id?: number | null },
    amount: number,
    bookDigits: MoneyDigits,
  ): Promise<void> {
    return this.bound.assertRepExpenseReimbursementCreditLeg(trx, tenantId, item, amount, bookDigits);
  }

  private async insertRepReimbursementCashRow(
    trx: any,
    params: {
      tenantId: string;
      accountId: string;
      settlementItemId: number;
      repName: string;
      amount: number;
      shift: { id: number; branch_id: number | null; location_id: number | null };
      createdBy: number | null;
      auth?: AuthContext;
      bookDigits?: MoneyDigits;
    },
  ): Promise<void> {
    return this.bound.insertRepReimbursementCashRow(trx, params);
  }

  private async insertRepShortageCashRow(
    trx: any,
    params: {
      tenantId: string;
      accountId: string;
      settlementItemId: number;
      repName: string;
      amount: number;
      shift: { id: number; branch_id: number | null; location_id: number | null };
      createdBy: number | null;
    },
  ): Promise<void> {
    return this.bound.insertRepShortageCashRow(trx, params);
  }

  /**
   * Settle a specific representative financial shortage/variance via cash receipt or administrative waiver.
   *
   * INV-REP-SHORTAGE-CASH-SETTLE: a cash settle is a real cash receipt, so
   * the journal, the drawer row and the status flip commit or roll back in
   * ONE transaction. The item is re-read under lock inside the transaction
   * and the status flip carries a status predicate, so a concurrent second
   * settle waits, then fails closed instead of collecting the same cash
   * twice. Cash is available for shortage items (collection) and
   * expense_reimbursement_due items (P1-33 payout, Dr 1160 /
   * Cr 1110 behind the credit-leg guard): bonuses and commissions
   * leave through payroll, never through this cash receipt.
   * A waiver of a pending shortage charged to the rep — stock or
   * cash (P1-34) — reverses the trip-settlement custody debit
   * (INV-VAN-REP-SHORTAGE-WAIVER-REVERSAL: Dr 7200 / Cr 1160) in
   * the same transaction, before the status flip, so a posting
   * failure leaves the row pending instead of stranding Dr 1160; a
   * cash shortage with no custody leg standing (historical item)
   * stays record-only with an explicit marker, and a
   * bonus/commission waiver posts nothing.
   * M4 (INV-REP-SHORTAGE-CUSTODY-GUARD): both branches first verify
   * that a Dr 1160 custody leg actually stands for this item's trip
   * (see assertRepStockShortageCustodyLeg). Migration 0225 backfilled
   * pending stock_shortage rows without recording whether the rep was
   * charged, so a backfilled row may have no Dr 1160 at all — its
   * trip journal booked Dr 7200 / Cr 1140 instead. Waiving or
   * cash-settling such a row would post a Cr 1160 reversal against
   * nothing, so the guard fails closed with
   * REP_SHORTAGE_NO_CUSTODY_LEG, posts no journal, flips no status,
   * and the blocked attempt is written to audit_logs after the
   * transaction rolls back. The row stays pending for manual review.
   * Every waiver also passes the approval gate
   * (assertRepWaiverApproval) BEFORE the M4 guard — a reason is
   * mandatory for every waiver and the acting user may not be the
   * user who settled the trip (maker-checker), excused for a solo
   * admin with a logged override. Owner decision 2026-12-24: no
   * supervisor PIN at any amount; the manager waives from his own
   * logged-in admin account. When the
   * actor is the tenant's only admin and he settled the trip
   * himself, the maker-checker legs are excused for that same person
   * with a logged override — the waived item's notes carry a stamp
   * naming who settled, who approved, the amount, and that no second
   * admin was available, plus one audit_logs row in this same
   * transaction. The cash branch is untouched: PD3 is waiver-only.
   */
  async settleRepFinancialItem(
    tenantId: string,
    accountId: string,
    id: number,
    payload: {
      method: 'cash' | 'waiver';
      notes?: string;
      reason?: string;
      waiverReasonCode?: string;
      evidenceUrl?: string;
      soloOverrideAcknowledged?: boolean;
      supervisorPin?: string;
    },
    authContext: AuthContext,
  ) {
    if (payload.method !== 'cash' && payload.method !== 'waiver') {
      throw new AppError('طريقة التسوية غير معروفة', 'SETTLEMENT_METHOD_INVALID', 400);
    }
    const actorUserId = authContext.userId ? Number(authContext.userId) : null;
    return this.db
      .transaction()
      .execute(async (trx) => {
        const trxAny = trx;
        const item = await trxAny
          .selectFrom('van_rep_financial_settlements')
          .selectAll()
          .where('id', '=', id)
          .where('tenant_id', '=', tenantId)
          .forUpdate()
          .executeTakeFirst();

        if (!item) {
          throw new AppError('بند التسوية غير موجود', 'SETTLEMENT_NOT_FOUND', 404);
        }

        if (item.status !== 'pending' && item.status !== 'under_review') {
          throw new AppError('تمت تسوية هذا البند أو إعفاؤه مسبقاً', 'ALREADY_SETTLED', 400);
        }

        const notes = payload.notes ? `${item.notes ? item.notes + ' | ' : ''}${payload.notes}` : item.notes;

        if (payload.method === 'waiver') {
          // Reason is mandatory for every waiver and the actor may
          // not be the user who settled the trip (maker-checker);
          // no supervisor PIN (owner 2026-12-24). This gate runs
          // BEFORE the M4 custody guard below: authorization is
          // decided before posting validity. The gate reports
          // whether the solo-admin override bit; the stamp (who settled,
          // who approved, the amount, no second approval required) is
          // appended to the waived item's notes only then.
          const waiverGate = await this.assertRepWaiverApproval(
            trxAny,
            tenantId,
            accountId,
            item,
            payload,
            actorUserId,
            authContext,
          );
          const waiverReason = String(payload.reason ?? payload.notes ?? '').trim();
          const waiverNotes =
            `${item.notes ? item.notes + ' | ' : ''}${waiverReason}` +
            (waiverGate.soloOverrideUsed
              ? ` — اعتماد منفرد بقرار إداري — سوّى ${authContext.username} الرحلة واعتمد إعفاء عجز ${waiverGate.waiverAmount} بنفسه`
              : '') +
            (waiverGate.settledWithSharedPin
              ? ` — تنبيه رقابي: تصفية الرحلة الأصلية تمت برمز المدير المشترك (لا مشرف فردي مسجّل على التصفية)`
              : '');
          // INV-VAN-REP-SHORTAGE-WAIVER-REVERSAL + P1-34: a pending
          // shortage charged to the rep at trip settlement (stock:
          // Dr 1160 / Cr 1140; cash: Dr 1160 against the receivable)
          // must reverse its custody debit on waiver (Dr 7200 /
          // Cr 1160) in this same transaction, BEFORE the status
          // flip, so a posting throw leaves the row pending and the
          // 1160 debit never strands. The stock path keeps the M4
          // fail-closed guard (a backfilled row with no Dr 1160 leg
          // is refused). The cash path proves the pooled custody
          // standing first: covered posts the reversal; uncovered —
          // a historical item whose trip booked no custody leg —
          // stays record-only with an explicit marker on the notes,
          // never an invented leg. Waiving an
          // expense_reimbursement_due (P1-33) reverses the other
          // way (Dr 1160 / Cr 6400) behind its credit-leg guard.
          // Bonus/commission waivers post nothing.
          // A zero (or negative) amount has nothing to reverse.
          let journalEntryId: number | null = null;
          let waiverRecordOnlyMarker = '';
          const waiverEntryType = String(item.entry_type || '');
          if (
            waiverEntryType === 'stock_shortage' ||
            waiverEntryType === 'cash_shortage' ||
            waiverEntryType === 'expense_reimbursement_due'
          ) {
            const waiverBookDigits = currencyMoneyDigits(await tenantBaseCurrency(trxAny, tenantId));
            const waiverAmount = roundMoney(Number(item.amount || 0), waiverBookDigits);
            if (waiverAmount > 0) {
              let custodyCovered = true;
              if (waiverEntryType === 'stock_shortage') {
                // M4 (INV-REP-SHORTAGE-CUSTODY-GUARD): only a shortage
                // trip settlement actually charged to the rep (Dr 1160)
                // may be waived into Dr 7200 / Cr 1160. A backfilled
                // row with no Dr 1160 leg fails closed here, before any
                // journal is posted or status flipped.
                await this.assertRepStockShortageCustodyLeg(trxAny, tenantId, item, waiverAmount, waiverBookDigits);
              } else if (waiverEntryType === 'cash_shortage') {
                const standing = await this.repShortageCustodyStanding(trxAny, tenantId, item);
                custodyCovered = standing + 10 ** -waiverBookDigits >= waiverAmount;
                if (!custodyCovered) {
                  waiverRecordOnlyMarker =
                    ' — إعفاء بلا قيد محاسبي: لا يوجد قيد مدين 1160 قائم لهذا البند (بند تاريخي قبل تحميل العهدة)';
                }
              } else {
                await this.assertRepExpenseReimbursementCreditLeg(
                  trxAny,
                  tenantId,
                  item,
                  waiverAmount,
                  waiverBookDigits,
                );
              }
              if (custodyCovered) {
                // Branch/location mirror settleTrip: the trip's van
                // location, branch from that location's row; null when
                // the trip or the location row is missing.
                let waiverLocationId: number | null = null;
                let waiverBranchId: number | null = null;
                if (item.trip_id) {
                  const waiverTrip = await trxAny
                    .selectFrom('van_sales_trips')
                    .select(['van_location_id'])
                    .where('id', '=', Number(item.trip_id))
                    .where('tenant_id', '=', tenantId)
                    .executeTakeFirst();
                  waiverLocationId = waiverTrip?.van_location_id ? Number(waiverTrip.van_location_id) : null;
                  if (waiverLocationId) {
                    const waiverVanLocRow = await trxAny
                      .selectFrom('stock_locations')
                      .select(['branch_id'])
                      .where('id', '=', waiverLocationId)
                      .where('tenant_id', '=', tenantId)
                      .executeTakeFirst();
                    waiverBranchId = waiverVanLocRow?.branch_id ? Number(waiverVanLocRow.branch_id) : null;
                  }
                }
                const dedicatedAcctSetting = await trxAny
                  .selectFrom('settings')
                  .select(['value'])
                  .where('tenant_id', '=', tenantId)
                  .where('key', '=', 'van_waiver_use_dedicated_account')
                  .executeTakeFirst()
                  .catch(() => null);
                const useDedicated7220 = String(dedicatedAcctSetting?.value || '').toLowerCase() === 'true';

                journalEntryId = await this.accountingPosting.postRepShortageWaiver(
                  trx,
                  id,
                  {
                    amount: waiverAmount,
                    entryType: waiverEntryType,
                    expenseAccountCode: useDedicated7220 ? '7220' : '7200',
                    branchId: waiverBranchId,
                    locationId: waiverLocationId,
                    repId: item.rep_id ? Number(item.rep_id) : null,
                  },
                  authContext,
                );
              }
            }
          }
          const govColsCheck = await sql<{ exists: boolean }>`
            SELECT EXISTS (
              SELECT 1 FROM information_schema.columns
              WHERE table_name = 'van_rep_financial_settlements'
                AND column_name = 'waiver_reason_code'
            ) AS exists
          `.execute(trxAny);
          const hasGovCols = govColsCheck.rows[0]?.exists === true;

          const waived = await trxAny
            .updateTable('van_rep_financial_settlements')
            .set({
              status: 'waived',
              settlement_method: 'waiver',
              settled_at: sql`NOW()`,
              settled_by: actorUserId,
              receipt_voucher_no: null,
              notes: waiverNotes + waiverRecordOnlyMarker,
              ...(hasGovCols
                ? {
                    waiver_reason_code: payload.waiverReasonCode?.trim() || null,
                    waiver_evidence_url: payload.evidenceUrl?.trim() || null,
                  }
                : {}),
              updated_at: sql`NOW()`,
            })
            .where('id', '=', id)
            .where('tenant_id', '=', tenantId)
            .where('status', 'in', ['pending', 'under_review'])
            .returning('id')
            .execute();
          if (waived.length !== 1) {
            throw new AppError('تمت تسوية هذا البند أو إعفاؤه مسبقاً', 'ALREADY_SETTLED', 400);
          }
          if (waiverGate.soloOverrideUsed) {
            // INV-SOLO-ADMIN-REP-WAIVER-OVERRIDE: the override audit row
            // commits in this same transaction, so a rolled-back waiver
            // leaves no override record behind.
            await this.audit.logWithExecutor(
              trxAny,
              'إعفاء عجز مندوب باعتماد منفرد',
              `اعتمد ${authContext.username} إعفاء عجز ${waiverGate.waiverAmount} للمندوب بعد أن سوّى الرحلة بنفسه (المسوّي ${actorUserId} / المعتمد ${actorUserId})`,
              authContext,
              { eventCode: 'REP_WAIVER_SOLO_ADMIN_OVERRIDE' },
            );
          }
          if (waiverGate.settledWithSharedPin) {
            await this.audit.logWithExecutor(
              trxAny,
              'إعفاء عجز لرحلة مصفّاة برمز مدير مشترك',
              `اعتمد ${authContext.username} إعفاء عجز #${id} بمبلغ ${waiverGate.waiverAmount} لرحلة #${item.trip_id || '-'} تم تصفيتها برمز المدير المشترك (settled_by=NULL)`,
              authContext,
              { eventCode: 'REP_WAIVER_SHARED_PIN_TRIP' },
            );
          }
          if (this.ownerAlerts) {
            const repRow = item.rep_id
              ? await trxAny
                  .selectFrom('delivery_representatives')
                  .select(['name'])
                  .where('id', '=', Number(item.rep_id))
                  .where('tenant_id', '=', tenantId)
                  .executeTakeFirst()
                  .catch(() => null)
              : null;
            const repLabel = repRow?.name ? String(repRow.name) : `مندوب #${item.rep_id || '-'}`;
            const entryLabel =
              waiverEntryType === 'cash_shortage'
                ? 'عجز نقدي'
                : waiverEntryType === 'stock_shortage'
                  ? 'عجز مخزني'
                  : waiverEntryType === 'expense_reimbursement_due'
                    ? 'مستحق مصروفات'
                    : 'بند مالي';
            const govFlags: string[] = [];
            if (waiverGate.soloOverrideUsed) govFlags.push('اعتماد منفرد للمالك');
            if (waiverGate.settledWithSharedPin) govFlags.push('تصفية أصلية برمز مشترك');
            await this.ownerAlerts.enqueueCashGovernanceAlert(trx, {
              tenantId,
              accountId,
              kind: 'rep_shortage_waiver',
              dedupeKey: `rep_shortage_waiver:${id}`,
              titleAr: `إعفاء ${entryLabel} لمندوب فان`,
              detailsAr:
                `المندوب: ${repLabel}` +
                (item.trip_id ? ` | رحلة #${item.trip_id}` : '') +
                ` | السبب: ${waiverReason}` +
                (govFlags.length ? ` (${govFlags.join(' — ')})` : ''),
              amount: waiverGate.waiverAmount,
              actorName: authContext.username || `user-${actorUserId ?? 0}`,
              severity: waiverGate.soloOverrideUsed || waiverGate.waiverAmount >= 500 ? 'critical' : 'warning',
            });
          }
          return {
            ok: true,
            id,
            status: 'waived',
            receiptVoucherNo: null,
            journalEntryId,
            soloOverrideUsed: waiverGate.soloOverrideUsed,
            settledWithSharedPin: waiverGate.settledWithSharedPin,
            waiverAmount: waiverGate.waiverAmount,
            repId: item.rep_id ? Number(item.rep_id) : null,
            tripId: item.trip_id ? Number(item.trip_id) : null,
          };
        }

        const entryType = String(item.entry_type || '');
        if (
          entryType !== 'cash_shortage' &&
          entryType !== 'stock_shortage' &&
          entryType !== 'expense_reimbursement_due'
        ) {
          throw new AppError(
            'السداد النقدي متاح لبنود العجز ومستحقات مصروفات المندوب فقط؛ المكافآت والعمولات تُرحَّل للرواتب أو تُعفى إدارياً',
            'SETTLEMENT_CASH_UNSUPPORTED',
            422,
          );
        }
        const isReimbursementPayout = entryType === 'expense_reimbursement_due';

        const bookDigits = currencyMoneyDigits(await tenantBaseCurrency(trxAny, tenantId));
        const amount = roundMoney(Number(item.amount || 0), bookDigits);
        if (!(amount > 0)) {
          throw new AppError('مبلغ بند التسوية يجب أن يكون أكبر من صفر', 'SETTLEMENT_AMOUNT_INVALID', 400);
        }

        // M4 (INV-REP-SHORTAGE-CUSTODY-GUARD): a stock shortage may
        // only be collected in cash against a Dr 1160 custody leg trip
        // settlement actually charged to the rep. A backfilled row with
        // no such leg fails closed here, before the shift is resolved
        // or any journal is posted, so the operator sees the root cause
        // instead of an incidental missing-shift error. Cash shortages
        // need no custody-leg check here — trip settlement books their
        // Dr 1160 directly, so the collection reverses it without a
        // guard (a pre-fix pending cash shortage has no 1160 leg; its
        // collection is an open follow-up, not blocked here).
        if (entryType === 'stock_shortage') {
          await this.assertRepStockShortageCustodyLeg(trxAny, tenantId, item, amount, bookDigits);
        }
        // P1-33: a reimbursement payout debits 1160 against the
        // credit trip settlement booked; prove that leg still stands
        // before any cash moves.
        if (isReimbursementPayout) {
          await this.assertRepExpenseReimbursementCreditLeg(trxAny, tenantId, item, amount, bookDigits);
        }

        const shift = await this.resolveRepShortageReceivingShift(trxAny, {
          tenantId,
          actorUserId,
          tripId: item.trip_id ? Number(item.trip_id) : null,
        });

        const journalEntryId = isReimbursementPayout
          ? await this.accountingPosting.postRepExpenseReimbursementPayout(
              trx,
              id,
              {
                amount,
                branchId: shift.branch_id ? Number(shift.branch_id) : null,
                locationId: shift.location_id ? Number(shift.location_id) : null,
                repId: item.rep_id ? Number(item.rep_id) : null,
              },
              authContext,
            )
          : await this.accountingPosting.postRepShortageCashCollection(
              trx,
              id,
              {
                amount,
                entryType,
                branchId: shift.branch_id ? Number(shift.branch_id) : null,
                locationId: shift.location_id ? Number(shift.location_id) : null,
                repId: item.rep_id ? Number(item.rep_id) : null,
              },
              authContext,
            );

        const rep = item.rep_id
          ? await trxAny
              .selectFrom('delivery_representatives')
              .select(['name'])
              .where('id', '=', Number(item.rep_id))
              .where('tenant_id', '=', tenantId)
              .executeTakeFirst()
          : null;
        const cashRowParams = {
          tenantId,
          accountId,
          settlementItemId: id,
          repName: rep?.name ? String(rep.name) : 'مندوب التوزيع',
          amount,
          shift,
          createdBy: actorUserId,
          auth: authContext,
          bookDigits,
        };
        if (isReimbursementPayout) {
          await this.insertRepReimbursementCashRow(trxAny, cashRowParams);
        } else {
          await this.insertRepShortageCashRow(trxAny, cashRowParams);
        }

        // Deterministic voucher: the settlement item id is the sequence, so a
        // retried settle can never mint a second voucher number for one item.
        // The day part is the tenant business day (Clock P3).
        const receiptVoucherNo = formatDailyDocumentNumber(
          'REC',
          id,
          new Date(),
          4,
          await getTenantTimezone(trx, tenantId),
        );

        const settled = await trxAny
          .updateTable('van_rep_financial_settlements')
          .set({
            status: 'settled',
            settlement_method: 'cash',
            settled_at: sql`NOW()`,
            settled_by: actorUserId,
            receipt_voucher_no: receiptVoucherNo,
            notes,
            updated_at: sql`NOW()`,
          })
          .where('id', '=', id)
          .where('tenant_id', '=', tenantId)
          .where('status', 'in', ['pending', 'under_review'])
          .returning('id')
          .execute();
        if (settled.length !== 1) {
          throw new AppError('تمت تسوية هذا البند أو إعفاؤه مسبقاً', 'ALREADY_SETTLED', 400);
        }

        return {
          ok: true,
          id,
          status: 'settled',
          receiptVoucherNo,
          journalEntryId,
        };
      })
      .catch(async (error: any) => {
        if (error?.code === 'REP_SHORTAGE_NO_CUSTODY_LEG') {
          // M4: the failing transaction already rolled back, so an
          // audit row written inside it would have vanished with it.
          // Record the blocked attempt AFTER the rollback, on a
          // separate committed write, so an admin can find it in the
          // audit log (event_code REP_SHORTAGE_NO_CUSTODY_LEG) while
          // the row stays pending in the ledger for manual review.
          // Best-effort only: a logging failure (a stub audit service
          // in a harness, a missing table) must never mask the
          // fail-closed error.
          try {
            await this.audit.log(
              'محاولة تسوية عجز مخزني بلا قيد عهدة',
              `تم إيقاف تسوية بند عجز مخزني #${id} بطريقة ${payload.method}: لا يوجد قيد مدين 1160 قائم لهذا البند — البند باقٍ معلق للمراجعة اليدوية`,
              authContext,
              { eventCode: 'REP_SHORTAGE_NO_CUSTODY_LEG' },
            );
          } catch {
            // The audit trail is best-effort; the fail-closed error stands.
          }
        }
        throw error;
      });
  }
}
