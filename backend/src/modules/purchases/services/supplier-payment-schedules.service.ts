import { Inject, Injectable, Optional } from '@nestjs/common';
import { Kysely, sql } from '../../../database/kysely';
import { AppError } from '../../../common/errors/app-error';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../../core/auth/utils/tenant-boundary';
import { KYSELY_DB } from '../../../database/database.constants';
import { Database } from '../../../database/database.types';
import { TransactionHelper } from '../../../database/helpers/transaction.helper';
import {
  CreateSupplierPaymentScheduleDto,
  PaySupplierScheduleInstallmentDto,
} from '../dto/supplier-payment-schedule.dto';
import {
  normalizeInstapayAddress,
  normalizeOptionalNote,
  normalizePurchaseScope,
} from '../helpers/purchases-write.helper';
import { tenantBaseCurrency } from '../../accounting/accounting-currency';
import { resolveBusinessDateKey } from '../../accounting/engines/accounting-date.engine';
import { formatLocalCalendarDay, getTenantTimezone } from '../../../common/utils/tenant-timezone.util';
import {
  checkClientBusinessDay,
  CLIENT_BUSINESS_DATE_PAST_DAYS,
  CLIENT_INSTALLMENT_SCHEDULE_YEARS,
} from '../../../common/utils/client-date-bounds.util';
import {
  currencyMoneyDigits,
  roundMoney,
  toMinorUnits,
  type MoneyDigits,
} from '../../accounting/engines/money-minor-units.engine';
import { PurchasesFinanceService } from './purchases-finance.service';
import { AccountingPostingService } from '../../accounting/accounting-posting.service';
import { CashDrawerBalancePort } from '../../../common/utils/cash-drawer-balance.port';
import { IdempotencyService } from '../../../core/idempotency/idempotency.service';
import {
  assertCashDrawerSufficientForPayout,
  resolveSupplierCashSource,
} from '../../../common/utils/cash-drawer-payout.util';
import { requireMainTreasuryAccountId } from '../../../common/utils/main-treasury-account.util';
import { assertTenantOwnsIds } from '../../../core/tenant/assert-tenant-owns-ids';

type ScheduleRow = {
  id: number;
  purchase_id: number | null;
  supplier_id: number;
  installment_no: number;
  due_date: string | Date;
  amount: number;
  paid_amount: number;
  status: string;
  note: string;
  paid_at: Date | null;
};

type SchedulePaymentLogRow = {
  id: number;
  schedule_id: number;
  supplier_id: number;
  amount: number;
  note: string;
  created_by: number | null;
  created_by_name: string;
  created_at: string | Date;
};

type OpenCashierShiftRow = {
  id: number;
  branch_id: number | null;
  location_id: number | null;
};

@Injectable()
export class SupplierPaymentSchedulesService {
  constructor(
    @Inject(KYSELY_DB) private readonly db: Kysely<Database>,
    private readonly tx: TransactionHelper,
    private readonly financeService: PurchasesFinanceService,
    private readonly accountingPosting: AccountingPostingService,
    private readonly idempotency: IdempotencyService,
    @Optional() private readonly cashDrawerService?: CashDrawerBalancePort,
  ) {}

  private scheduleDb(db: Kysely<Database>): Kysely<any> {
    return db as unknown as Kysely<any>;
  }

  private tenantScope(auth: AuthContext) {
    return requireTenantScope(auth);
  }

  private tenantPredicate(auth: AuthContext, alias?: string) {
    const scope = this.tenantScope(auth);
    return alias
      ? sql<boolean>`${sql.ref(`${alias}.tenant_id`)} = ${scope.tenantId}`
      : sql<boolean>`tenant_id = ${scope.tenantId}`;
  }

  private tenantFields(auth: AuthContext) {
    const scope = this.tenantScope(auth);
    return { tenant_id: scope.tenantId, account_id: scope.accountId };
  }

  private ensureCredit(paymentType: unknown): void {
    if (String(paymentType || '') !== 'credit')
      throw new AppError('Schedule is only available for credit purchases', 'PURCHASE_SCHEDULE_CREDIT_ONLY', 400);
  }

  private async getMoneyDigits(db: any, tenantId: string): Promise<MoneyDigits> {
    try {
      const curr = await tenantBaseCurrency(db, tenantId);
      return currencyMoneyDigits(curr);
    } catch {
      return 2;
    }
  }

  private roundCurrency(value: number, digits: MoneyDigits = 2): number {
    return roundMoney(Number(value || 0), digits);
  }

  private roundDownToStep(value: number, step: number, digits: MoneyDigits = 2): number {
    const safeStep = Number(step || 1) > 0 ? Number(step || 1) : 1;
    return this.roundCurrency(Math.floor(Number(value || 0) / safeStep) * safeStep, digits);
  }

  private addDays(date: Date, days: number): string {
    // Calendar arithmetic in UTC: the input is a UTC-midnight date from
    // parseDate, and host-local setDate/getDate shifts the day across a
    // DST transition (proven: +2d from 2026-03-28 on a Berlin host
    // returned 2026-03-29 instead of 2026-03-30).
    const next = new Date(date);
    next.setUTCDate(next.getUTCDate() + days);
    return next.toISOString().slice(0, 10);
  }

  private parseDate(value: string): Date {
    const date = new Date(`${String(value || '').slice(0, 10)}T00:00:00.000Z`);
    if (Number.isNaN(date.getTime())) throw new AppError('Invalid due date', 'INVALID_DUE_DATE', 400);
    return date;
  }

  private async purchasePayableRemaining(
    trx: Kysely<Database>,
    purchase: { id: number; total: number; paid_amount?: number | null },
    auth: AuthContext,
    digits: MoneyDigits = 2,
  ): Promise<number> {
    const previousReturns = await trx
      .selectFrom('return_documents')
      .select(['total', 'refund_allocations'])
      .where('return_type', '=', 'purchase')
      .where('invoice_id', '=', Number(purchase.id))
      .where(this.tenantPredicate(auth))
      .execute();
    const factor = 10 ** digits;
    let reversedMinor = 0;
    for (const doc of previousReturns) {
      const raw: unknown =
        typeof doc.refund_allocations === 'string' ? JSON.parse(doc.refund_allocations) : doc.refund_allocations;
      if (Array.isArray(raw)) {
        for (const allocation of raw) {
          if (allocation?.tender !== 'payable') continue;
          const amount = Number(allocation.amount);
          if (!Number.isFinite(amount) || amount < 0) {
            throw new AppError('تسوية مرتجع المورد غير صالحة', 'PURCHASE_RETURN_SETTLEMENT_INVALID', 409);
          }
          reversedMinor += Math.round(amount * factor);
        }
      } else if (raw == null) {
        // Historic credit purchase returns credited the full return to the supplier ledger.
        reversedMinor += Math.round(Number(doc.total || 0) * factor);
      } else {
        throw new AppError('تسوية مرتجع المورد غير صالحة', 'PURCHASE_RETURN_SETTLEMENT_INVALID', 409);
      }
    }
    // Liquidation 2 [P3b]: purchases.paid_amount already carries
    // every installment settlement (payInstallment moves it in the
    // same transaction; migration 0378 backfilled history), so the
    // schedule sum is no longer subtracted a second time here.
    const originalMinor = Math.round(Number(purchase.total || 0) * factor);
    const directPaidMinor = Math.round(Number(purchase.paid_amount || 0) * factor);
    return Math.max(0, originalMinor - directPaidMinor - reversedMinor) / factor;
  }

  private buildAmounts(total: number, payload: CreateSupplierPaymentScheduleDto, digits: MoneyDigits): number[] {
    const safeTotal = this.roundCurrency(total, digits);
    const step = payload.roundingStep != null && Number(payload.roundingStep) > 0 ? Number(payload.roundingStep) : null;
    if (!(safeTotal > 0)) throw new AppError('Schedule total must be greater than zero', 'INVALID_SCHEDULE_TOTAL', 400);
    const factor = 10 ** digits;
    const epsilon = 10 ** -digits / 2;
    if (payload.mode === 'count') {
      const count = Number(payload.installmentCount || 0);
      if (!Number.isSafeInteger(count) || count < 1 || count > 600 || count > Math.round(safeTotal * factor)) {
        throw new AppError(
          'يجب أن يكون عدد الأقساط بين 1 و600 وألا يتجاوز عدد القروش المستحقة',
          'INSTALLMENT_COUNT_INVALID',
          400,
        );
      }
      if (count === 1) return [safeTotal];
      const base =
        step != null
          ? this.roundDownToStep(safeTotal / count, step, digits)
          : Math.floor((safeTotal / count) * factor) / factor;
      const safeBase = base > 0 ? base : this.roundCurrency(safeTotal / count, digits);
      const amounts = Array.from({ length: count }, (_, index) => (index < count - 1 ? safeBase : 0));
      amounts[count - 1] = this.roundCurrency(
        safeTotal - amounts.slice(0, -1).reduce((sum, value) => sum + value, 0),
        digits,
      );
      return amounts;
    }
    const rawAmount = Number(payload.installmentAmount || 0);
    const amount = step != null ? this.roundDownToStep(rawAmount, step, digits) : this.roundCurrency(rawAmount, digits);
    if (!(amount > 0)) throw new AppError('Installment amount is required', 'INSTALLMENT_AMOUNT_REQUIRED', 400);
    const fullCount = Math.floor(safeTotal / amount);
    if (fullCount > 600) throw new AppError('الجدول لا يمكن أن يتجاوز 600 قسط', 'INSTALLMENT_COUNT_INVALID', 400);
    const amounts = Array.from({ length: fullCount }, () => amount);
    const remaining = this.roundCurrency(safeTotal - amounts.reduce((sum, value) => sum + value, 0), digits);
    if (remaining > epsilon) amounts.push(remaining);
    if (amounts.length > 600) throw new AppError('الجدول لا يمكن أن يتجاوز 600 قسط', 'INSTALLMENT_COUNT_INVALID', 400);
    return amounts.length ? amounts : [safeTotal];
  }

  private mapPaymentLog(row: SchedulePaymentLogRow): Record<string, unknown> {
    return {
      id: String(row.id),
      scheduleId: String(row.schedule_id),
      supplierId: String(row.supplier_id),
      amount: Number(row.amount || 0),
      note: row.note || '',
      createdBy: row.created_by == null ? '' : String(row.created_by),
      createdByName: row.created_by_name || '',
      createdAt: row.created_at,
    };
  }

  private formatIsoDate(dateValue: string | Date | null | undefined): string {
    if (!dateValue) return '';
    if (dateValue instanceof Date) {
      // due_date is a DATE column: pg returns it as a local-midnight
      // Date, so the UTC slice renders the previous day on hosts east
      // of UTC. Local parts recover the stored calendar day.
      return !Number.isNaN(dateValue.getTime()) ? formatLocalCalendarDay(dateValue) : '';
    }
    const str = String(dateValue).trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(str)) {
      return str.slice(0, 10);
    }
    const parsed = new Date(str);
    return !Number.isNaN(parsed.getTime()) ? formatLocalCalendarDay(parsed) : str.slice(0, 10);
  }

  private map(
    row: ScheduleRow,
    paymentLogs: SchedulePaymentLogRow[] = [],
    digits: MoneyDigits = 2,
    todayKey: string,
  ): Record<string, unknown> {
    const amount = Number(row.amount || 0);
    const paidAmount = Number(row.paid_amount || 0);
    const dueDate = this.formatIsoDate(row.due_date);
    const baseStatus = String(row.status || 'pending');
    const status = baseStatus === 'pending' && dueDate < todayKey ? 'overdue' : baseStatus;
    return {
      id: String(row.id),
      purchaseId: row.purchase_id == null ? '' : String(row.purchase_id),
      supplierId: String(row.supplier_id),
      installmentNo: Number(row.installment_no || 0),
      dueDate,
      amount,
      paidAmount,
      remainingAmount: this.roundCurrency(amount - paidAmount, digits),
      status,
      note: row.note || '',
      paidAt: row.paid_at,
      payments: paymentLogs.map((log) => this.mapPaymentLog(log)),
    };
  }

  private async listWithPayments(
    where: { purchaseId?: number; supplierId?: number },
    auth: AuthContext,
  ): Promise<Record<string, unknown>> {
    const scope = this.tenantScope(auth);
    const digits = await this.getMoneyDigits(this.db, scope.tenantId);
    const todayKey = await resolveBusinessDateKey(this.db, scope.tenantId, new Date());
    const db = this.scheduleDb(this.db);
    let query = db.selectFrom('supplier_payment_schedules').selectAll().where(this.tenantPredicate(auth));
    if (where.purchaseId != null) query = query.where('purchase_id', '=', where.purchaseId);
    if (where.supplierId != null)
      query = query.where('supplier_id', '=', where.supplierId).where('purchase_id', 'is', null);
    const rows = (await query.orderBy('installment_no', 'asc').execute()) as ScheduleRow[];
    const ids = rows.map((row) => Number(row.id)).filter(Boolean);
    const logs = ids.length
      ? ((await db
          .selectFrom('supplier_payment_schedule_logs')
          .selectAll()
          .where('schedule_id', 'in', ids)
          .where(this.tenantPredicate(auth))
          .orderBy('created_at', 'asc')
          .execute()) as SchedulePaymentLogRow[])
      : ([] as SchedulePaymentLogRow[]);
    const logsBySchedule = new Map<number, SchedulePaymentLogRow[]>();
    logs.forEach((log) => {
      const scheduleId = Number(log.schedule_id);
      logsBySchedule.set(scheduleId, [...(logsBySchedule.get(scheduleId) || []), log]);
    });
    return { schedules: rows.map((row) => this.map(row, logsBySchedule.get(Number(row.id)) || [], digits, todayKey)) };
  }

  async listForPurchase(purchaseId: number, auth: AuthContext): Promise<Record<string, unknown>> {
    return this.listWithPayments({ purchaseId }, auth);
  }

  async listForSupplier(supplierId: number, auth: AuthContext): Promise<Record<string, unknown>> {
    return this.listWithPayments({ supplierId }, auth);
  }

  async createForPurchase(
    purchaseId: number,
    payload: CreateSupplierPaymentScheduleDto,
    auth: AuthContext,
  ): Promise<Record<string, unknown>> {
    await this.tx.runInTransaction(this.db, async (trx) => {
      // Purchase -> supplier -> installment is the same lock order used by
      // purchase returns. Do not invert it in payment settlement.
      const purchase = await trx
        .selectFrom('purchases')
        .selectAll()
        .where('id', '=', purchaseId)
        .where(this.tenantPredicate(auth))
        .forUpdate()
        .executeTakeFirst();
      if (!purchase) throw new AppError('Purchase not found', 'PURCHASE_NOT_FOUND', 404);
      if (purchase.status !== 'posted')
        throw new AppError('Only posted purchases can be scheduled', 'PURCHASE_NOT_POSTED', 400);
      this.ensureCredit(purchase.payment_type);
      if (!purchase.supplier_id) throw new AppError('Supplier is required', 'SUPPLIER_REQUIRED', 400);
      const supplier = await trx
        .selectFrom('suppliers')
        .select(['balance'])
        .where('id', '=', Number(purchase.supplier_id))
        .where(this.tenantPredicate(auth))
        .forUpdate()
        .executeTakeFirstOrThrow();
      const db = this.scheduleDb(trx);
      const paidRow = await db
        .selectFrom('supplier_payment_schedules')
        .select('id')
        .where('purchase_id', '=', purchaseId)
        .where('paid_amount', '>', 0)
        .where(this.tenantPredicate(auth))
        .executeTakeFirst();
      if (paidRow)
        throw new AppError('Cannot reschedule after payments were recorded', 'PURCHASE_SCHEDULE_HAS_PAYMENTS', 400);
      const scope = this.tenantScope(auth);
      const digits = await this.getMoneyDigits(trx, scope.tenantId);
      const invoiceRemaining = await this.purchasePayableRemaining(trx, purchase, auth, digits);
      const otherSchedules = await trx
        .selectFrom('supplier_payment_schedules')
        .select(['amount', 'paid_amount'])
        .where('supplier_id', '=', Number(purchase.supplier_id))
        .where('tenant_id', '=', scope.tenantId)
        .where('status', '!=', 'cancelled')
        .where((eb) => eb.or([eb('purchase_id', 'is', null), eb('purchase_id', '!=', purchaseId)]))
        .execute();
      const otherReserved = otherSchedules.reduce(
        (sum, schedule) => sum + Math.max(0, Number(schedule.amount || 0) - Number(schedule.paid_amount || 0)),
        0,
      );
      const available = this.roundCurrency(
        Math.min(invoiceRemaining, Math.max(0, Number(supplier.balance || 0) - otherReserved)),
        digits,
      );
      const requested =
        payload.scheduleAmount == null ? available : this.roundCurrency(Number(payload.scheduleAmount), digits);
      const epsilon = 10 ** -digits / 2;
      if (!(available > 0) || !Number.isFinite(requested) || requested <= 0 || requested > available + epsilon) {
        throw new AppError(
          'الجدولة تتجاوز الرصيد المستحق على الفاتورة أو رصيد المورد غير المجدول',
          'PURCHASE_SCHEDULE_EXCEEDS_BALANCE',
          400,
        );
      }
      const amounts = this.buildAmounts(requested, payload, digits);
      const firstDueDate = this.parseDate(payload.firstDueDate);
      // Supplier schedule first due date: P6 installment window [today-7,
      // today+5y] on the tenant day. parseDate above still throws
      // INVALID_DUE_DATE first for garbage, unchanged.
      const firstDueCheck = checkClientBusinessDay(payload.firstDueDate, await getTenantTimezone(trx, scope.tenantId), {
        minDayOffset: -CLIENT_BUSINESS_DATE_PAST_DAYS,
        maxDayOffset: CLIENT_INSTALLMENT_SCHEDULE_YEARS * 365,
      });
      if (!firstDueCheck.ok) {
        throw new AppError(
          'تاريخ أول دفعة خارج النطاق المسموح به.',
          'SUPPLIER_SCHEDULE_FIRST_DUE_DATE_OUT_OF_RANGE',
          400,
        );
      }
      const intervalDays = Number(payload.intervalDays || 1);
      await db
        .deleteFrom('supplier_payment_schedules')
        .where('purchase_id', '=', purchaseId)
        .where(this.tenantPredicate(auth))
        .execute();
      for (let index = 0; index < amounts.length; index += 1) {
        await db
          .insertInto('supplier_payment_schedules')
          .values({
            purchase_id: purchaseId,
            supplier_id: Number(purchase.supplier_id),
            installment_no: index + 1,
            due_date: this.addDays(firstDueDate, index * intervalDays),
            amount: amounts[index],
            paid_amount: 0,
            status: 'pending',
            note: normalizeOptionalNote(payload.note),
            created_by: auth.userId,
            updated_by: auth.userId,
            ...this.tenantFields(auth),
          })
          .execute();
      }
    });
    return this.listForPurchase(purchaseId, auth);
  }

  async createForSupplier(
    supplierId: number,
    payload: CreateSupplierPaymentScheduleDto,
    auth: AuthContext,
  ): Promise<Record<string, unknown>> {
    await this.tx.runInTransaction(this.db, async (trx) => {
      const supplier = await trx
        .selectFrom('suppliers')
        .select(['id', 'balance'])
        .where('id', '=', supplierId)
        .where(this.tenantPredicate(auth))
        .forUpdate()
        .executeTakeFirst();
      if (!supplier) throw new AppError('Supplier not found', 'SUPPLIER_NOT_FOUND', 404);
      const db = this.scheduleDb(trx);

      const existingRows = await db
        .selectFrom('supplier_payment_schedules')
        .select(['amount', 'paid_amount'])
        .where('supplier_id', '=', supplierId)
        .where('status', '!=', 'cancelled')
        .where(this.tenantPredicate(auth))
        .execute();
      const existingUnpaid = existingRows.reduce((sum, r) => sum + (Number(r.amount) - Number(r.paid_amount)), 0);

      const scope = this.tenantScope(auth);
      const digits = await this.getMoneyDigits(trx, scope.tenantId);
      const balance = this.roundCurrency(Number(supplier.balance || 0), digits);
      const availableToSchedule = this.roundCurrency(balance - existingUnpaid, digits);

      const total = this.roundCurrency(Number(payload.scheduleAmount || availableToSchedule), digits);
      const epsilon = 10 ** -digits / 2;
      if (!(balance > 0)) throw new AppError('Supplier has no payable balance', 'SUPPLIER_NO_PAYABLE_BALANCE', 400);
      if (!(availableToSchedule > 0))
        throw new AppError('No unscheduled balance available to schedule', 'SUPPLIER_NO_UNSCHEDULED_BALANCE', 400);
      if (!(total > 0) || total > availableToSchedule + epsilon)
        throw new AppError(
          'Schedule amount must be within unscheduled supplier balance',
          'INVALID_SUPPLIER_SCHEDULE_AMOUNT',
          400,
        );

      const lastRow = await db
        .selectFrom('supplier_payment_schedules')
        .select('installment_no')
        .where('supplier_id', '=', supplierId)
        .where('purchase_id', 'is', null)
        .where(this.tenantPredicate(auth))
        .orderBy('installment_no', 'desc')
        .executeTakeFirst();
      const startInstallmentNo = lastRow ? Number(lastRow.installment_no) : 0;

      const amounts = this.buildAmounts(total, payload, digits);
      const firstDueDate = this.parseDate(payload.firstDueDate);
      // Same P6 installment window as createForPurchase (see above).
      const firstDueCheck = checkClientBusinessDay(payload.firstDueDate, await getTenantTimezone(trx, scope.tenantId), {
        minDayOffset: -CLIENT_BUSINESS_DATE_PAST_DAYS,
        maxDayOffset: CLIENT_INSTALLMENT_SCHEDULE_YEARS * 365,
      });
      if (!firstDueCheck.ok) {
        throw new AppError(
          'تاريخ أول دفعة خارج النطاق المسموح به.',
          'SUPPLIER_SCHEDULE_FIRST_DUE_DATE_OUT_OF_RANGE',
          400,
        );
      }
      const intervalDays = Number(payload.intervalDays || 1);

      for (let index = 0; index < amounts.length; index += 1) {
        await db
          .insertInto('supplier_payment_schedules')
          .values({
            purchase_id: null,
            supplier_id: supplierId,
            installment_no: startInstallmentNo + index + 1,
            due_date: this.addDays(firstDueDate, index * intervalDays),
            amount: amounts[index],
            paid_amount: 0,
            status: 'pending',
            note: normalizeOptionalNote(payload.note),
            created_by: auth.userId,
            updated_by: auth.userId,
            ...this.tenantFields(auth),
          })
          .execute();
      }
    });
    return this.listForSupplier(supplierId, auth);
  }

  async payInstallment(
    installmentId: number,
    payload: PaySupplierScheduleInstallmentDto,
    auth: AuthContext,
    idempotencyKey?: string,
  ): Promise<Record<string, unknown>> {
    const tenantScope = this.tenantScope(auth);
    const operationType = 'supplier_schedule_settlement';
    if (idempotencyKey) {
      const existing = await this.idempotency.reserveOperation({
        tenantId: tenantScope.tenantId,
        accountId: tenantScope.accountId,
        idempotencyKey,
        operationType,
        requestHash: this.idempotency.generateRequestHash({ installmentId, payload }),
      });
      if (existing?.status === 'committed') {
        const recorded = existing.responsePayload as { purchaseId?: number; supplierId?: number } | undefined;
        if (recorded?.purchaseId) return this.listForPurchase(recorded.purchaseId, auth);
        if (recorded?.supplierId) return this.listForSupplier(recorded.supplierId, auth);
        throw new AppError('Settlement result requires reconciliation', 'PAYMENT_RECOVERY_REQUIRED', 422);
      }
      if (existing?.status === 'processing')
        throw new AppError('Payment is currently processing', 'PAYMENT_PROCESSING', 409);
      if (existing?.status === 'failed')
        throw new AppError(existing.errorCode || 'Payment previously failed', 'PAYMENT_IDEMPOTENCY_FAILED', 400);
      if (existing?.status === 'recovery_required')
        throw new AppError('Payment requires manual recovery', 'PAYMENT_RECOVERY_REQUIRED', 422);
    }
    let purchaseId = 0;
    let supplierId = 0;
    try {
      await this.tx.runInTransaction(this.db, async (trx) => {
        const db = this.scheduleDb(trx);
        const pendingInstallment = await db
          .selectFrom('supplier_payment_schedules')
          .select(['supplier_id', 'purchase_id'])
          .where('id', '=', installmentId)
          .where(this.tenantPredicate(auth))
          .executeTakeFirst();
        if (!pendingInstallment) throw new AppError('Installment not found', 'INSTALLMENT_NOT_FOUND', 404);
        // Canonical lock order (Core Pack 4 Axis 2): document header
        // (purchase) -> supplier -> schedule -> shift -> journal
        // accounts. This invoice row lock also serializes voucher
        // allocation against installment payments to prevent the same debt being paid twice.
        const lockedPurchase = pendingInstallment.purchase_id
          ? await trx
              .selectFrom('purchases')
              .selectAll()
              .where('id', '=', Number(pendingInstallment.purchase_id))
              .where(this.tenantPredicate(auth))
              .forUpdate()
              .executeTakeFirst()
          : null;
        const supplier = await trx
          .selectFrom('suppliers')
          .select(['id', 'name', 'balance'])
          .where('id', '=', Number(pendingInstallment.supplier_id))
          .where(this.tenantPredicate(auth))
          .forUpdate()
          .executeTakeFirst();
        if (!supplier) throw new AppError('Supplier not found', 'SUPPLIER_NOT_FOUND', 404);
        await assertTenantOwnsIds(trx, tenantScope.tenantId, [
          { table: 'branches', ids: [payload.branchId] },
          { table: 'stock_locations', ids: [payload.locationId] },
        ]);
        const installment = await db
          .selectFrom('supplier_payment_schedules')
          .selectAll()
          .where('id', '=', installmentId)
          .where(this.tenantPredicate(auth))
          .forUpdate()
          .executeTakeFirst();
        if (
          !installment ||
          Number(installment.supplier_id) !== Number(supplier.id) ||
          Number(installment.purchase_id || 0) !== Number(pendingInstallment.purchase_id || 0)
        ) {
          throw new AppError('Installment changed during payment', 'INSTALLMENT_CHANGED', 409);
        }
        if (installment.status === 'cancelled' || installment.status === 'paid') {
          throw new AppError('قسط المورد ملغي أو مسدد ولا يقبل دفعة جديدة', 'INSTALLMENT_NOT_PAYABLE', 409);
        }
        await this.financeService.assertNoBlockingThreeWayMatch(trx, Number(supplier.id), tenantScope.tenantId);
        const digits = await this.getMoneyDigits(trx, tenantScope.tenantId);
        let invoiceRemainingForInstallment: number | null = null;
        if (installment.purchase_id) {
          const purchase = lockedPurchase;
          if (!purchase || purchase.status !== 'posted' || Number(purchase.supplier_id) !== Number(supplier.id)) {
            throw new AppError(
              'الفاتورة المرتبطة بالقسط غير مرحلة أو لا تتبع المورد',
              'PURCHASE_SCHEDULE_INVOICE_INVALID',
              409,
            );
          }
          this.ensureCredit(purchase.payment_type);
          purchaseId = Number(installment.purchase_id);
          const invoiceRemaining = await this.purchasePayableRemaining(trx, purchase, auth, digits);
          // Payment is checked below against the invoice, not just global supplier debt.
          // An invoice with a completed return may have no payable even if the
          // supplier owes us for a completely different purchase.
          invoiceRemainingForInstallment = invoiceRemaining;
        }
        supplierId = Number(supplier.id);
        const remaining = this.roundCurrency(
          Number(installment.amount || 0) - Number(installment.paid_amount || 0),
          digits,
        );
        const rawAmount = payload.amount == null ? remaining : Number(payload.amount);
        let isMinorExact = Number.isFinite(rawAmount) && rawAmount > 0;
        try {
          if (isMinorExact) toMinorUnits(rawAmount, digits);
        } catch {
          isMinorExact = false;
        }
        if (!isMinorExact) {
          throw new AppError(
            'Supplier installment payment must be positive and accurate to the currency minor unit (INVALID_AMOUNT)',
            'INVALID_AMOUNT',
            400,
          );
        }
        const amount = this.roundCurrency(rawAmount, digits);
        const epsilon = 10 ** -digits / 2;
        if (amount > remaining + epsilon)
          throw new AppError('Payment exceeds installment remaining amount', 'INSTALLMENT_OVERPAYMENT', 400);
        if (invoiceRemainingForInstallment != null && amount > invoiceRemainingForInstallment + epsilon) {
          throw new AppError(
            'مبلغ القسط يتجاوز المتبقي المستحق على فاتورة المورد بعد المرتجعات والمدفوعات',
            'PURCHASE_SCHEDULE_EXCEEDS_INVOICE',
            400,
          );
        }
        if (amount > Number(supplier.balance || 0) + epsilon)
          throw new AppError('Payment exceeds supplier payable balance', 'SUPPLIER_OVERPAYMENT', 400);
        const paidAmount = this.roundCurrency(Number(installment.paid_amount || 0) + amount, digits);
        const status = paidAmount >= Number(installment.amount || 0) - epsilon ? 'paid' : 'partial';
        const paymentChannel = payload.paymentChannel || 'cash';
        if (paymentChannel === 'cash' && payload.cashSource === 'main_treasury' && auth.role === 'cashier') {
          throw new AppError(
            'الصرف من الخزينة الرئيسية متاح للإدارة أو المدير فقط؛ يجب السداد من درج ورديتك المفتوحة',
            'MAIN_TREASURY_PAYOUT_FORBIDDEN',
            403,
          );
        }
        let openShiftQuery = db
          .selectFrom('cashier_shifts')
          .select(['id', 'branch_id', 'location_id'])
          .where('opened_by', '=', auth.userId)
          .where('status', '=', 'open')
          .where(this.tenantPredicate(auth))
          .orderBy('id', 'desc');
        if (paymentChannel === 'cash' && payload.cashSource !== 'main_treasury') {
          openShiftQuery = openShiftQuery.forUpdate();
        }
        const openShift = (await openShiftQuery.executeTakeFirst()) as OpenCashierShiftRow | undefined;
        if (paymentChannel === 'cash' && auth.role === 'cashier' && !openShift?.id) {
          throw new AppError('يجب فتح وردية كاشير أولاً قبل سداد قسط مورد نقداً', 'OPEN_SHIFT_REQUIRED', 400);
        }
        // INV-DRAWER-NO-NEGATIVE-SUPPLIER-PAYOUT: enforce live drawer cash
        // sufficiency before allowing a cash-drawer installment payout.
        const { cashSource: resolvedCashSource, requiresDrawerCheck } = resolveSupplierCashSource({
          paymentChannel,
          requestedCashSource: payload.cashSource,
          hasOpenShift: Boolean(openShift?.id),
        });
        if (requiresDrawerCheck && openShift?.id) {
          if (
            payload.branchId != null &&
            openShift.branch_id != null &&
            Number(payload.branchId) !== Number(openShift.branch_id)
          ) {
            throw new AppError('فرع سداد القسط لا يطابق فرع الوردية المفتوحة الحالية', 'DRAWER_BRANCH_MISMATCH', 400);
          }
          if (
            payload.locationId != null &&
            openShift.location_id != null &&
            Number(payload.locationId) !== Number(openShift.location_id)
          ) {
            throw new AppError('موقع سداد القسط لا يطابق موقع الوردية المفتوحة الحالية', 'DRAWER_BRANCH_MISMATCH', 400);
          }
          if (this.cashDrawerService) {
            const expectedCash = await this.cashDrawerService.computeShiftExpectedCash(Number(openShift.id), auth, trx);
            assertCashDrawerSufficientForPayout({
              amount,
              expectedCash,
              digits,
              blindBalance: auth.role === 'cashier',
            });
          }
        }
        const linkToShiftDrawer = resolvedCashSource === 'cash_drawer' && Boolean(openShift?.id);
        const scope = normalizePurchaseScope({
          branchId: payload.branchId ?? openShift?.branch_id ?? undefined,
          locationId: payload.locationId ?? openShift?.location_id ?? undefined,
        });
        const branchId = scope.branchId;
        const locationId = scope.locationId;
        const note =
          normalizeOptionalNote(payload.note) ||
          `دفعة مجدولة للمورد ${supplier.name || supplierId} - دفعة ${installment.installment_no}`;
        const treasuryReferenceType = linkToShiftDrawer ? 'cashier_shift' : 'supplier_payment_schedule';
        const treasuryReferenceId = linkToShiftDrawer ? Number(openShift!.id) : installmentId;
        await db
          .updateTable('supplier_payment_schedules')
          .set({
            paid_amount: paidAmount,
            status,
            paid_at: status === 'paid' ? sql`NOW()` : installment.paid_at,
            updated_by: auth.userId,
            updated_at: sql`NOW()`,
          })
          .where('id', '=', installmentId)
          .where(this.tenantPredicate(auth))
          .execute();
        // Liquidation 2 [P3b]: the installment settlement lands on
        // the purchase itself in the same transaction, so
        // purchases.paid_amount is the single settled-amount truth
        // every reader (open bills, allocation, returns) can trust
        // without re-summing schedules.
        if (installment.purchase_id) {
          await trx
            .updateTable('purchases')
            .set({ paid_amount: sql<number>`COALESCE(paid_amount, 0) + ${amount}` })
            .where('id', '=', Number(installment.purchase_id))
            .where('tenant_id', '=', tenantScope.tenantId)
            .execute();
        }
        const insertedLog = await db
          .insertInto('supplier_payment_schedule_logs')
          .values({
            schedule_id: installmentId,
            supplier_id: supplierId,
            amount,
            payment_channel: paymentChannel,
            ...(payload.cashSource ? { cash_source: resolvedCashSource } : {}),
            instapay_address: normalizeInstapayAddress(payload.paymentChannel, payload.instapayAddress),
            note,
            created_by: auth.userId,
            created_by_name: auth.username || '',
            ...this.tenantFields(auth),
          })
          .returning('id')
          .executeTakeFirstOrThrow();
        await this.financeService.addSupplierLedgerEntry(
          trx,
          supplierId,
          -amount,
          'supplier_payment_schedule',
          `دفعة مورد مجدولة - ${note}`,
          'supplier_payment_schedule',
          installmentId,
          auth,
          branchId,
          locationId,
        );
        const treasurySourceSuffix = linkToShiftDrawer
          ? ` - مرتبطة بالوردية SHIFT-${openShift!.id}`
          : resolvedCashSource === 'main_treasury' && payload.cashSource === 'main_treasury'
            ? ' - الخزينة الرئيسية'
            : '';
        await this.financeService.addTreasuryTransaction(
          trx,
          'supplier_payment_schedule',
          -amount,
          `دفعة مورد مجدولة - ${note}${treasurySourceSuffix}`,
          treasuryReferenceType,
          treasuryReferenceId,
          auth,
          branchId,
          locationId,
          paymentChannel,
          // The journal credits 1111 for this source; the treasury row must match.
          paymentChannel === 'cash' && payload.cashSource === 'main_treasury'
            ? { chartAccountId: await requireMainTreasuryAccountId(trx, tenantScope.tenantId) }
            : undefined,
        );
        const posting = await this.accountingPosting.postSupplierPaymentScheduleSettlement(
          trx,
          Number(insertedLog.id),
          auth,
        );
        if (!posting.journalEntryId)
          throw new AppError(
            `Supplier schedule settlement ${insertedLog.id} has no journal entry`,
            'LEDGER_POSTING_MISSING',
            500,
          );
        if (idempotencyKey) {
          await this.idempotency.commitOperation(
            trx,
            {
              tenantId: tenantScope.tenantId,
              accountId: tenantScope.accountId,
              idempotencyKey,
              operationType,
            },
            { purchaseId, supplierId },
            String(insertedLog.id),
          );
        }
      });
      return purchaseId ? this.listForPurchase(purchaseId, auth) : this.listForSupplier(supplierId, auth);
    } catch (error) {
      if (idempotencyKey) {
        if (error instanceof AppError && error.statusCode < 500) {
          await this.idempotency
            .recordFailure(
              { tenantId: tenantScope.tenantId, accountId: tenantScope.accountId, idempotencyKey, operationType },
              error.code,
            )
            .catch(() => undefined);
        } else {
          await this.db
            .updateTable('operation_executions')
            .set({ status: 'recovery_required', updated_at: sql`CURRENT_TIMESTAMP` })
            .where('tenant_id', '=', tenantScope.tenantId)
            .where('account_id', '=', tenantScope.accountId)
            .where('idempotency_key', '=', idempotencyKey)
            .where('operation_type', '=', operationType)
            .where('status', '=', 'processing')
            .where('document_id', 'is', null)
            .execute()
            .catch(() => undefined);
        }
      }
      throw error;
    }
  }
}
