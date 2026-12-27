import { Inject, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy, Optional } from '@nestjs/common';
import { KYSELY_DB } from '../../../database/database.constants';
import { Kysely, sql } from '../../../database/kysely';
import { Database } from '../../../database/database.types';
import { escapeHtml } from '../../../common/utils/escape-html';
import { TelegramAlertsService } from '../../../core/alerts/telegram-alerts.service';
import { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { AccountingPostingService } from '../accounting-posting.service';
import { AccountingTenantFoundationService } from '../accounting-tenant-foundation.service';
import { runWithoutTenantScope } from '../../../core/tenant/tenant-scope.storage';
import { checkRecoveryGate } from './accounting-recovery-gate';
import { schedulersDisabled } from '../../../common/utils/schedulers-disabled.util';

/**
 * حارسان دوريّان على الدفاتر: أن تكون **أسس كل منشأة مكتملة**، وأن لا يبقى **قيدٌ فاشل** بلا
 * إعادة محاولة.
 *
 * ## لماذا
 *
 * جولة حِمل على الإنتاج (24 سبتمبر 2026) كشفت منشأةً بـ2,281 فاتورة وصفر قيد محاسبي. السبب
 * سلسلة من ثلاث حلقات، كل واحدة وحدها تبدو صغيرة:
 *
 *  1. الهجرة 106 زرعت حسابين في **كل** منشأة، فأبطلت فحص `accounts.count === 0` الذي كان يقرر
 *     «هل أزرع شجرة الحسابات؟» — فلم تُزرع لأحد بعدها.
 *  2. صفُّ `accounting_settings` موجود لكن كل أعمدته `NULL`، فأبطل فحص `!settingsRow`.
 *  3. فشل الترحيل كان يُبتلع في `catch { logger.error }`.
 *
 * الحلقتان الأوليان أُصلحتا في `accounting-tenant-foundation.service.ts` (اكتمالٌ بدل وجود)،
 * لكن الإصلاح هناك كسول: لا يعمل إلا عند أول ترحيل. وهذا يعني أن منشأةً معطوبة تظل معطوبة حتى
 * تبيع. فهذا العامل **يمرّ على كل المنشآت عند الإقلاع** ويصلحها قبل أن يكتشفها عميل.
 *
 * والحلقة الثالثة صارت صفاً في `accounting_posting_failures`. وصفٌّ لا أحد يعيد محاولته هو سطر
 * سجلٍّ آخر بثوب أفخم — فهنا من يعيد المحاولة.
 */
@Injectable()
export class AccountingRecoveryService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(AccountingRecoveryService.name);
  private retryTimer: NodeJS.Timeout | null = null;
  private isRetrying = false;

  /** إعادة المحاولة سريعة عمداً: الفترة المحاسبية قد تُقفل، وقيدٌ متأخر لا يُرحَّل في شهره. */
  private static readonly RETRY_INTERVAL_MS = 5 * 60 * 1000;
  private static readonly RETRY_BATCH = 50;
  static readonly ALERT_ATTEMPT_THRESHOLD = 3;
  static readonly MAX_AUTO_RETRY_ATTEMPTS = 10;
  private static readonly MAX_ALERTED_IDS = 5000;
  private static readonly PERMANENT_ERROR_PREFIX = 'No retry handler for source type';
  private readonly alertedFailureIds = new Set<number>();

  constructor(
    @Inject(KYSELY_DB) private readonly db: Kysely<Database>,
    private readonly foundation: AccountingTenantFoundationService,
    private readonly posting: AccountingPostingService,
    @Optional() private readonly telegramAlerts?: TelegramAlertsService,
  ) {}

  onApplicationBootstrap(): void {
    if (schedulersDisabled()) return;
    setTimeout(() => {
      this.repairAllTenantFoundations().catch((error) => {
        this.logger.error(`Foundation sweep failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }, 20_000);

    this.retryTimer = setInterval(() => {
      this.retryFailedPostings().catch((error) => {
        this.logger.warn(`Journal retry pass failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }, AccountingRecoveryService.RETRY_INTERVAL_MS);
    this.retryTimer.unref?.(); // INV-CORE6-INTERVAL-GUARD
  }

  onModuleDestroy(): void {
    if (this.retryTimer) {
      clearInterval(this.retryTimer);
      this.retryTimer = null;
    }
  }

  /**
   * يمرّ على كل منشأة ويضمن أن أسسها المحاسبية مكتملة.
   *
   * المرور كسول من حيث الأثر: `ensureForScope` لا يكتب شيئاً لمنشأة مكتملة أصلاً، فالتكلفة
   * استعلاما قراءة لكل منشأة عند الإقلاع.
   */
  async repairAllTenantFoundations(): Promise<{ checked: number; repaired: number; failed: number }> {
    const tenants = await this.db.selectFrom('tenants').select(['id', 'slug']).execute();
    let repaired = 0;
    let failed = 0;

    for (const tenant of tenants) {
      const tenantId = String(tenant.id);
      try {
        const before = await this.countAccounts(tenantId);
        await this.foundation.ensureForScope(this.db, {
          tenantId,
          accountId: await this.resolveAccountId(tenantId),
        });
        const after = await this.countAccounts(tenantId);
        if (after > before) {
          repaired += 1;
          this.logger.warn(
            `Accounting foundation repaired for tenant "${tenant.slug || tenantId}": ` +
              `chart of accounts went from ${before} to ${after}. This tenant could not post a journal before now.`,
          );
        }
      } catch (error) {
        failed += 1;
        this.logger.error(
          `Accounting foundation could not be repaired for tenant "${tenant.slug || tenantId}": ` +
            (error instanceof Error ? error.message : String(error)),
        );
      }
    }

    if (repaired > 0 || failed > 0) {
      this.logger.warn(`Foundation sweep: ${tenants.length} checked, ${repaired} repaired, ${failed} still broken.`);
    }
    return { checked: tenants.length, repaired, failed };
  }

  /** يعيد ترحيل القيود التي فشلت، الأقدم محاولةً أولاً. */
  async retryFailedPostings(): Promise<{ attempted: number; recovered: number }> {
    if (this.isRetrying) return { attempted: 0, recovered: 0 };
    this.isRetrying = true;
    try {
      const permanentPattern = `${AccountingRecoveryService.PERMANENT_ERROR_PREFIX}%`;
      // All-tenant scheduler fetch: each row is then replayed inside its
      // own tenant scope (systemAuthFor(row.tenant_id) below).
      const pending = await runWithoutTenantScope('accounting-recovery:fetch-failed-postings', () =>
        this.db
          .selectFrom('accounting_posting_failures')
          .select(['id', 'tenant_id', 'account_id', 'source_type', 'source_id', 'attempts'])
          .where('resolved_at', 'is', null)
          .where('attempts', '<', AccountingRecoveryService.MAX_AUTO_RETRY_ATTEMPTS)
          .where(sql<boolean>`error_message NOT LIKE ${permanentPattern}`)
          .where(
            sql<boolean>`(
              attempts < ${AccountingRecoveryService.ALERT_ATTEMPT_THRESHOLD}
              OR (attempts < 6 AND last_attempt_at <= NOW() - INTERVAL '30 minutes')
              OR (attempts >= 6 AND last_attempt_at <= NOW() - INTERVAL '6 hours')
            )`,
          )
          .orderBy('attempts', 'asc')
          .orderBy('first_failed_at', 'asc')
          .orderBy('last_attempt_at', 'asc')
          .limit(AccountingRecoveryService.RETRY_BATCH)
          .execute(),
      );

      let recovered = 0;
      for (const row of pending) {
        const auth = this.systemAuthFor(String(row.tenant_id), String(row.account_id));
        try {
          await this.db.transaction().execute(async (trx) => {
            // Recheck first: a 23505 inside this transaction aborts it,
            // so a handler's own catch-and-look-up-existing cannot run
            // here — the look-up would die with "current transaction
            // is aborted". The worker must therefore establish that no
            // ACTIVE journal exists before calling the handler; the
            // handler's catch stays only as a backstop for a race
            // against a poster on another connection, and a lost race
            // converges on the next pass when this check finds the
            // journal. An active journal is the ground truth that the
            // failure is moot, for every source type alike.
            // INV-CLOSURE-BATCH2-A1-RECOVERY-GATE: the central
            // mandatory gate runs before ANY replay handler, for
            // every source type: a cancelled, bounced, deleted,
            // missing or already-posted (duplicate) source is
            // rejected, logged with its reason, and resolved
            // permanently — never replayed into the books. An
            // unknown source type is not waved through either: it
            // falls to the switch default and keeps failing loudly.
            const gate = await checkRecoveryGate(
              trx,
              String(row.tenant_id),
              String(row.source_type),
              Number(row.source_id),
            );
            if (!gate.ok && gate.permanent) {
              this.logger.warn(
                `Accounting recovery gate rejected ${row.source_type} ${row.source_id} ` +
                  `for tenant ${row.tenant_id}: ${gate.reason}`,
              );
              const gateMessage = gate.reason.startsWith('cancelled:')
                ? `Cancelled document: recovery skipped permanently (${gate.reason})`
                : `Recovery gate rejected permanently: ${gate.reason}`;
              await sql`
                UPDATE accounting_posting_failures
                SET resolved_at = NOW(), last_attempt_at = NOW(),
                    error_message = ${gateMessage.slice(0, 2000)}
                WHERE id = ${Number(row.id)}
                  AND tenant_id = ${String(row.tenant_id)}
              `.execute(trx);
              return;
            }
            // A retry handler may only replay a post method that takes
            // (queryable, sourceId, auth) and is idempotent on replay
            // (SELECT guard, dedup_key, or a 23505 catch returning the
            // existing journal). Methods that need a payload the
            // failure row does not store — an amount, a payment
            // channel, a revision, a return-items list — are
            // deliberately NOT here: replaying them from the id alone
            // would invent the missing payload. Neither are stateful
            // replays (sale_edit, whose reverse-then-repost belongs
            // to the remediation engine). An excluded type keeps
            // failing loudly in the default branch below; that is the
            // signal to add a real handler, not to widen this switch
            // with a guessed call.
            let handlerResult:
              { posted?: boolean; journalEntryId?: number | null; hasFinancialImpact?: boolean } | undefined;
            switch (row.source_type) {
              case 'sale':
                handlerResult = await this.posting.postSale(trx, Number(row.source_id), auth);
                break;
              case 'purchase':
                handlerResult = await this.posting.postPurchase(trx, Number(row.source_id), auth);
                break;
              case 'sales_return':
              case 'sale_return':
                handlerResult = await this.posting.postSalesReturn(trx, Number(row.source_id), auth);
                break;
              case 'purchase_return':
                handlerResult = await this.posting.postPurchaseReturn(trx, Number(row.source_id), auth);
                break;
              case 'expense':
                handlerResult = await this.posting.postExpense(trx, Number(row.source_id), auth);
                break;
              case 'customer_payment':
                handlerResult = await this.posting.postCustomerPayment(trx, Number(row.source_id), auth);
                break;
              case 'supplier_payment':
                handlerResult = await this.posting.postSupplierPayment(trx, Number(row.source_id), auth);
                break;
              case 'stock_count':
                handlerResult = await this.posting.postStockCount(trx, Number(row.source_id), auth);
                break;
              case 'inventory_adjustment':
                handlerResult = await this.posting.postInventoryAdjustment(trx, Number(row.source_id), auth);
                break;
              case 'damaged_stock':
                handlerResult = await this.posting.postDamagedStock(trx, Number(row.source_id), auth);
                break;
              case 'shift_variance':
              case 'cashier_shift_variance':
                handlerResult = await this.posting.postCashierShiftVariance(trx, Number(row.source_id), auth);
                break;
              case 'food_waste':
                handlerResult = await this.posting.postFoodWaste(trx, Number(row.source_id), auth);
                break;
              case 'hr_payroll_accrual':
                handlerResult = await this.posting.postPayrollAccrual(trx, Number(row.source_id), auth);
                break;
              case 'hr_employee_loan_disbursement':
                handlerResult = await this.posting.postEmployeeLoanDisbursement(trx, Number(row.source_id), auth);
                break;
              case 'hr_employee_loan_repayment':
                handlerResult = await this.posting.postEmployeeLoanManualRepayment(trx, Number(row.source_id), auth);
                break;
              case 'manufacturing_work_order':
                handlerResult = await this.posting.postManufacturingWorkOrder(trx, Number(row.source_id), auth);
                break;
              case 'supplier_payment_schedule_settlement':
                handlerResult = await this.posting.postSupplierPaymentScheduleSettlement(
                  trx,
                  Number(row.source_id),
                  auth,
                );
                break;
              case 'trade_in':
                handlerResult = {
                  journalEntryId: await this.posting.postTradeInCashPurchase(trx, Number(row.source_id), auth),
                };
                break;
              case 'customer_installment_interest':
                handlerResult = await this.posting.postCustomerInstallmentInterest(trx, Number(row.source_id), auth);
                break;
              case 'hr_end_of_service_settlement':
                // No treasury account is stored on the failure row;
                // null lets the method resolve its own fallback.
                handlerResult = await this.posting.postEndOfServiceSettlement(trx, Number(row.source_id), null, auth);
                break;
              case 'pdc_cheque_receive':
                handlerResult = await this.posting.postPdcChequeReceive(trx, Number(row.source_id), auth);
                break;
              case 'pdc_cheque_deposit':
                handlerResult = await this.posting.postPdcChequeDeposit(trx, Number(row.source_id), auth);
                break;
              case 'pdc_cheque_issue':
                handlerResult = await this.posting.postPdcChequeIssue(trx, Number(row.source_id), auth);
                break;
              case 'pdc_cheque_payable_bounce':
                handlerResult = await this.posting.postPdcChequePayableBounce(trx, Number(row.source_id), auth);
                break;
              default:
                throw new Error(`No retry handler for source type "${row.source_type}"`);
            }
            // INV-RECOVERY-UNPOSTED-FAILURE-STAYS-OPEN: a handler
            // returning without throwing is NOT proof of posting —
            // several post methods return posted:false with a null
            // journal (missing/invalid document) or hand back a
            // manually reversed journal as if it were live. The
            // failure resolves only when an ACTIVE posted journal
            // covers the source (equivalent source types included,
            // e.g. an edited sale's sale_edit journal), or the
            // handler explicitly reports no financial impact.
            // Otherwise this throws, the attempt is counted with
            // the reason recorded, and the row stays visible and
            // retryable instead of vanishing unposted.
            if (handlerResult?.hasFinancialImpact !== false) {
              const activeJournal = await this.findActiveRecoveryJournal(
                trx,
                String(row.tenant_id),
                String(row.source_type),
                Number(row.source_id),
              );
              if (!activeJournal) {
                const returnedId = Number(handlerResult?.journalEntryId || 0);
                throw new Error(
                  returnedId > 0
                    ? `JOURNAL_SOURCE_REVERSED: ${row.source_type} ${row.source_id} handler returned journal ${returnedId} but no active posted journal covers the source (reversed or unposted); failure stays open for review`
                    : `RECOVERY_HANDLER_POSTED_NOTHING: ${row.source_type} ${row.source_id} handler returned without an active posted journal; failure stays open for retry`,
                );
              }
            }
            await sql`
              UPDATE accounting_posting_failures
              SET resolved_at = NOW(), last_attempt_at = NOW()
              WHERE id = ${Number(row.id)}
                AND tenant_id = ${String(row.tenant_id)}
            `.execute(trx);
          });
          recovered += 1;
          this.alertedFailureIds.delete(Number(row.id));
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          // Handler-level cancelled guard (DOCUMENT_CANCELLED) is
          // permanent too: resolve, do not count an attempt or alert.
          if ((error as { code?: unknown })?.code === 'DOCUMENT_CANCELLED') {
            await sql`
              UPDATE accounting_posting_failures
              SET resolved_at = NOW(), last_attempt_at = NOW(),
                  error_message = 'Cancelled document: recovery skipped permanently'
              WHERE id = ${Number(row.id)}
                AND tenant_id = ${String(row.tenant_id)}
            `.execute(this.db);
            continue;
          }
          const nextAttempts = Number(row.attempts || 0) + 1;
          const isPermanent = this.isPermanentRetryFailure(message);
          await sql`
            UPDATE accounting_posting_failures
            SET attempts = attempts + 1, last_attempt_at = NOW(), error_message = ${message.slice(0, 2000)}
            WHERE id = ${Number(row.id)}
              AND tenant_id = ${String(row.tenant_id)}
          `.execute(this.db);

          if (isPermanent || nextAttempts >= AccountingRecoveryService.ALERT_ATTEMPT_THRESHOLD) {
            this.notifyStuckPostingNonBlocking({
              failureId: Number(row.id),
              tenantId: String(row.tenant_id),
              sourceType: String(row.source_type),
              sourceId: Number(row.source_id),
              attempts: nextAttempts,
              isPermanent,
              errorMessage: message,
            });
          }
        }
      }

      if (pending.length > 0) {
        this.logger.warn(`Journal retry: ${pending.length} attempted, ${recovered} recovered.`);
      }
      return { attempted: pending.length, recovered };
    } finally {
      this.isRetrying = false;
    }
  }

  private async findActiveRecoveryJournal(
    trx: Kysely<Database>,
    tenantId: string,
    sourceType: string,
    sourceId: number,
  ): Promise<{ id: number } | undefined> {
    const equivalents: Record<string, string[]> = {
      sale: ['sale', 'sale_edit'],
      sales_return: ['sales_return', 'return'],
      sale_return: ['sales_return', 'return'],
      expense: ['expense', 'treasury_expense'],
      shift_variance: ['cashier_shift_variance'],
      stock_count: ['stock_count', 'stock_count_chunk'],
    };
    const sourceTypes = equivalents[sourceType] ?? [sourceType];
    return trx
      .selectFrom('journal_entries')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('source_type', 'in', sourceTypes)
      .where('source_id', '=', sourceId)
      .where('status', '=', 'posted')
      .where('reversed_by_entry_id', 'is', null)
      .executeTakeFirst() as Promise<{ id: number } | undefined>;
  }

  private isPermanentRetryFailure(message: string): boolean {
    return message.startsWith(AccountingRecoveryService.PERMANENT_ERROR_PREFIX);
  }

  private notifyStuckPostingNonBlocking(params: {
    failureId: number;
    tenantId: string;
    sourceType: string;
    sourceId: number;
    attempts: number;
    isPermanent: boolean;
    errorMessage: string;
  }): void {
    if (!this.telegramAlerts) return;
    if (this.alertedFailureIds.has(params.failureId)) return;

    try {
      if (this.alertedFailureIds.size >= AccountingRecoveryService.MAX_ALERTED_IDS) {
        const oldest = this.alertedFailureIds.values().next().value;
        if (oldest !== undefined) {
          this.alertedFailureIds.delete(oldest);
        }
      }
      this.alertedFailureIds.add(params.failureId);

      const cleanReason = params.errorMessage
        .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
        .replace(/\b\d{8,10}:[A-Za-z0-9_-]{30,}\b/g, '[REDACTED_TOKEN]')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 260);
      const kindLabel = params.isPermanent
        ? 'خطأ دائم (بلا معالج إعادة محاولة)'
        : `تعثر متكرر (${params.attempts} محاولات)`;
      const title = `قيد محاسبي عالق (${escapeHtml(params.sourceType)} #${params.sourceId})`;
      const body = [
        `المنشأة: <code>${escapeHtml(params.tenantId)}</code>`,
        `المصدر: <code>${escapeHtml(params.sourceType)}</code> — رقم: <code>${params.sourceId}</code>`,
        `الحالة: <b>${escapeHtml(kindLabel)}</b>`,
        `السبب: <code>${escapeHtml(cleanReason)}</code>`,
        `الصف محفوظ في <code>accounting_posting_failures</code> (معرّف <code>${params.failureId}</code>) للمراجعة ولم يُحذف.`,
      ].join('\n');

      const pending = this.telegramAlerts.sendIncidentAlert(title, body, params.isPermanent ? 'critical' : 'warning', {
        failureId: params.failureId,
        tenantId: escapeHtml(params.tenantId),
        sourceType: escapeHtml(params.sourceType),
        sourceId: params.sourceId,
        attempts: params.attempts,
        permanent: params.isPermanent,
      });
      void Promise.resolve(pending).catch(() => undefined);
    } catch {
      // non-blocking
    }
  }

  private async countAccounts(tenantId: string): Promise<number> {
    const row = await this.db
      .selectFrom('accounting_accounts')
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst();
    return Number(row?.count || 0);
  }

  /** نطاق الحساب كما تكتبه بقية المنظومة (`<tenant>:main` حيث وُجد، وإلا معرّف المنشأة). */
  private async resolveAccountId(tenantId: string): Promise<string> {
    const existing = await this.db
      .selectFrom('accounting_accounts')
      .select(['account_id'])
      .where('tenant_id', '=', tenantId)
      .limit(1)
      .executeTakeFirst();
    if (existing?.account_id) return String(existing.account_id);

    const settings = await this.db
      .selectFrom('accounting_settings')
      .select(['account_id'])
      .where('tenant_id', '=', tenantId)
      .limit(1)
      .executeTakeFirst();
    if (settings?.account_id) return String(settings.account_id);

    return `${tenantId}:main`;
  }

  /**
   * سياق نظامي للترحيل المؤجَّل. لا مستخدم وراءه، فـ`userId` صفر — والترحيل نفسه لا يقرأ من
   * السياق إلا نطاق المنشأة، وهو ما يمنع أي تسرّب بين المستأجرين.
   */
  private systemAuthFor(tenantId: string, accountId: string): AuthContext {
    return {
      userId: 0,
      sessionId: 'accounting-recovery',
      username: 'system',
      role: 'admin',
      permissions: ['accounting'],
      tenantId,
      accountId,
    } as AuthContext;
  }
}
