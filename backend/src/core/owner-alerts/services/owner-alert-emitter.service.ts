import { Inject, Injectable, Logger } from '@nestjs/common';
import { KYSELY_DB } from '../../../database/database.constants';
import { Kysely, sql } from '../../../database/kysely';
import { Database } from '../../../database/database.types';
import {
  isCloudSaasOwnerAlertsRuntime,
  OwnerAlertPort,
  type NegativeStockAlertInput,
  type CashGovernanceAlertInput,
  type OwnerAlertDbHandle,
  type OwnerAlertEventType,
  type OwnerAlertSeverity,
  type OwnerAlertShiftVelocitySummary,
  type SaleCancelledAlertInput,
  type SaleDiscountOrCostAlertInput,
  type SaleReturnAlertInput,
  type ShiftCloseAlertInput,
  type VanRadarAlertInput,
  type VelocityPostCommitInput,
} from '../../../common/utils/owner-alert.port';
import { buildOutboxDedupeKey, evaluateManualDiscountAndPriceEdit } from '../engines/owner-alert-rules.engine';
import {
  formatBelowCostAlert,
  formatManualDiscountAlert,
  formatNegativeStockAlert,
  formatSaleCancelledAlert,
  formatSaleReturnAlert,
  formatShiftCloseDigestAlert,
  formatShiftShortageAlert,
  formatVanRadarAlert,
  formatVelocitySpikeAlert,
  type FormatAlertContext,
} from '../engines/owner-alert-formatter.engine';
import {
  OwnerAlertSettingsCacheService,
  type ActiveOwnerRecipient,
  type CachedOwnerAlertTenantBundle,
} from './owner-alert-settings-cache.service';
import { OwnerAlertVelocityService } from './owner-alert-velocity.service';
import { selectRecipientsForAlert, type OwnerAlertPrefKey } from '../engines/owner-alert-prefs.engine';
import { checkTenantOperational } from '../../auth/utils/portal-tenant-status';
import { tenantHasFeature } from '../../auth/services/plan-feature.service';

@Injectable()
export class OwnerAlertEmitterService extends OwnerAlertPort {
  private readonly logger = new Logger(OwnerAlertEmitterService.name);
  private readonly activeShiftCache = new Map<string, { shiftId: number | null; cachedAt: number }>();

  constructor(
    @Inject(KYSELY_DB) private readonly db: Kysely<Database>,
    private readonly settingsCache: OwnerAlertSettingsCacheService,
    private readonly velocity: OwnerAlertVelocityService,
  ) {
    super();
  }

  /**
   * Executes outbox work safely inside an existing transaction using SAVEPOINT sp_owner_alert
   * so any unexpected DB error (e.g. missing table in minimal PGlite test harness) NEVER aborts
   * the caller's business transaction (PostgreSQL 25P02 protection).
   */
  async runSafelyInTransaction(trx: OwnerAlertDbHandle, work: () => Promise<void>): Promise<void> {
    const isTrx = Boolean((trx as { isTransaction?: boolean })?.isTransaction);
    if (!isTrx) {
      try {
        await work();
      } catch (err) {
        this.logger.warn(`Owner alert enqueue skipped (non-tx): ${err instanceof Error ? err.message : String(err)}`);
      }
      return;
    }

    try {
      await sql`SAVEPOINT sp_owner_alert`.execute(trx);
      try {
        await work();
        await sql`RELEASE SAVEPOINT sp_owner_alert`.execute(trx);
      } catch (innerErr) {
        await sql`ROLLBACK TO SAVEPOINT sp_owner_alert`.execute(trx).catch(() => undefined);
        await sql`RELEASE SAVEPOINT sp_owner_alert`.execute(trx).catch(() => undefined);
        this.logger.warn(
          `Owner alert enqueue rolled back savepoint safely: ${innerErr instanceof Error ? innerErr.message : String(innerErr)}`,
        );
      }
    } catch (outerErr) {
      this.logger.warn(
        `Owner alert savepoint unavailable: ${outerErr instanceof Error ? outerErr.message : String(outerErr)}`,
      );
    }
  }

  async fanOutOutboxRows(
    executor: OwnerAlertDbHandle,
    params: {
      tenantId: string;
      accountId: string;
      recipients: ActiveOwnerRecipient[];
      eventType: OwnerAlertEventType;
      severity: OwnerAlertSeverity;
      baseDedupeKey: string;
      messageHtml: string;
      payloadJson: Record<string, unknown>;
    },
  ): Promise<number> {
    if (!params.recipients.length) return 0;
    let inserted = 0;
    const serializedPayload = JSON.stringify(params.payloadJson);
    for (const recipient of params.recipients) {
      const dedupeKey = buildOutboxDedupeKey(params.baseDedupeKey, recipient.telegramChatId);
      const res = await sql`
        INSERT INTO owner_alert_outbox (
          tenant_id, account_id, recipient_id, telegram_chat_id,
          event_type, severity, dedupe_key, message_html, payload_json,
          status, attempts, max_attempts, next_attempt_at
        )
        VALUES (
          ${params.tenantId}, ${params.accountId}, ${recipient.id > 0 ? recipient.id : null}, ${recipient.telegramChatId},
          ${params.eventType}, ${params.severity}, ${dedupeKey}, ${params.messageHtml}, ${serializedPayload}::jsonb,
          'pending', 0, 5, NOW()
        )
        ON CONFLICT (tenant_id, dedupe_key) DO NOTHING
      `.execute(executor);
      inserted += Number(res.numAffectedRows ?? 0);
    }
    return inserted;
  }

  private buildFormatCtx(
    bundle: CachedOwnerAlertTenantBundle,
    moneyDigits?: number,
    occurredAt?: Date,
  ): FormatAlertContext {
    return {
      businessName: bundle.businessName,
      currencySymbol: bundle.currencySymbol,
      moneyDigits: moneyDigits === 3 ? 3 : bundle.moneyDigits,
      timeZone: bundle.timeZone,
      occurredAt: occurredAt || new Date(),
    };
  }

  private async resolveActiveBundle(
    trx: OwnerAlertDbHandle,
    tenantId: string,
  ): Promise<CachedOwnerAlertTenantBundle | null> {
    if (!isCloudSaasOwnerAlertsRuntime()) return null;
    if (!this.settingsCache.mightBeActive(tenantId)) return null;
    const bundle = await this.settingsCache.getTenantBundle(tenantId, trx);
    if (!bundle.settings.enabled || bundle.activeRecipients.length === 0) return null;
    // INV-CORE4-TENANT-OPERATIONAL: suspended/expired tenants enqueue
    // nothing, and a plan without ownerAlerts enqueues nothing either.
    // Returning null (never throwing) keeps the caller's business
    // transaction untouched.
    const operational = await checkTenantOperational(trx as never, undefined, tenantId);
    if (operational.blocked) return null;
    if (!(await tenantHasFeature(trx as never, tenantId, 'ownerAlerts'))) return null;
    return bundle;
  }

  /**
   * Zero-DB fast path: when the tenant bundle is already cached and NO active recipient wants any of
   * these alert types, the caller skips before opening a SAVEPOINT or touching the outbox.
   */
  private nobodyWantsAny(tenantId: string, keySets: ReadonlyArray<readonly OwnerAlertPrefKey[]>): boolean {
    const cached = this.settingsCache.peekFreshBundle(tenantId);
    if (!cached) return false;
    if (!cached.settings.enabled) return true;
    return keySets.every(
      (keys) => selectRecipientsForAlert(cached.settings, cached.activeRecipients, keys).length === 0,
    );
  }

  /**
   * Van owner radar (INV-VAN-OWNER-RADAR-TELEGRAM): every recorded
   * VAN_SUSPICION_* event fans out to owner recipients who keep the
   * van_radar pref on. Dedupe bucket = rep + event code per 15
   * minutes, so a rep hammering one gate floods neither Telegram nor
   * the outbox; the audit log still keeps every single event.
   */
  async enqueueVanRadar(trx: OwnerAlertDbHandle, input: VanRadarAlertInput): Promise<void> {
    if (
      !isCloudSaasOwnerAlertsRuntime() ||
      !this.settingsCache.mightBeActive(input.tenantId) ||
      this.nobodyWantsAny(input.tenantId, [['van_radar']])
    ) {
      return;
    }
    await this.runSafelyInTransaction(trx, async () => {
      const bundle = await this.resolveActiveBundle(trx, input.tenantId);
      if (!bundle) return;
      const recipients = selectRecipientsForAlert(bundle.settings, bundle.activeRecipients, ['van_radar']);
      if (recipients.length === 0) return;
      const ctx = this.buildFormatCtx(bundle, input.moneyDigits, input.occurredAt);
      const bucket = Math.floor(Date.now() / (15 * 60 * 1000));
      await this.fanOutOutboxRows(trx, {
        tenantId: input.tenantId,
        accountId: input.accountId,
        recipients,
        eventType: 'van_radar',
        severity: input.severity === 'critical' ? 'critical' : input.severity === 'high' ? 'warning' : 'info',
        baseDedupeKey: `van_radar:${input.repId}:${input.eventCode}:${bucket}`,
        messageHtml: formatVanRadarAlert(input, ctx),
        payloadJson: {
          eventCode: input.eventCode,
          repId: input.repId,
          repName: input.repName,
          customerName: input.customerName ?? null,
          amountInvolved: input.amountInvolved ?? null,
          wasBlocked: input.wasBlocked,
        },
      });
    });
  }

  async enqueueSaleCancelled(trx: OwnerAlertDbHandle, input: SaleCancelledAlertInput): Promise<void> {
    if (
      !isCloudSaasOwnerAlertsRuntime() ||
      !this.settingsCache.mightBeActive(input.tenantId) ||
      this.nobodyWantsAny(input.tenantId, [['sale_cancelled']])
    ) {
      return;
    }
    await this.runSafelyInTransaction(trx, async () => {
      const bundle = await this.resolveActiveBundle(trx, input.tenantId);
      if (!bundle) return;
      const recipients = selectRecipientsForAlert(bundle.settings, bundle.activeRecipients, ['sale_cancelled']);
      if (recipients.length === 0) return;
      const ctx = this.buildFormatCtx(bundle, input.moneyDigits, input.occurredAt);
      const html = formatSaleCancelledAlert(input, ctx);
      await this.fanOutOutboxRows(trx, {
        tenantId: input.tenantId,
        accountId: input.accountId,
        recipients,
        eventType: 'sale_cancelled',
        severity: input.postCloseCancel ? 'critical' : 'warning',
        baseDedupeKey: `sale_cancel:${input.saleId}`,
        messageHtml: html,
        payloadJson: {
          saleId: input.saleId,
          docNo: input.docNo,
          total: input.total,
          postCloseCancel: input.postCloseCancel,
          actorName: input.actorName,
        },
      });
    });
  }

  async enqueueSaleReturn(trx: OwnerAlertDbHandle, input: SaleReturnAlertInput): Promise<void> {
    if (
      !isCloudSaasOwnerAlertsRuntime() ||
      !this.settingsCache.mightBeActive(input.tenantId) ||
      this.nobodyWantsAny(input.tenantId, [['cash_return']])
    ) {
      return;
    }
    await this.runSafelyInTransaction(trx, async () => {
      const bundle = await this.resolveActiveBundle(trx, input.tenantId);
      if (!bundle) return;
      const recipients = selectRecipientsForAlert(bundle.settings, bundle.activeRecipients, ['cash_return']);
      if (recipients.length === 0) return;
      if (Number(input.refundTotal || 0) + 0.0001 < bundle.settings.returnAlertThreshold) return;
      const ctx = this.buildFormatCtx(bundle, input.moneyDigits, input.occurredAt);
      const html = formatSaleReturnAlert(input, ctx);
      const kindKey = input.isExchange ? 'exchange_refund' : 'sale_return';
      await this.fanOutOutboxRows(trx, {
        tenantId: input.tenantId,
        accountId: input.accountId,
        recipients,
        eventType: 'return_above_threshold',
        severity: 'warning',
        baseDedupeKey: `${kindKey}:${input.returnId}`,
        messageHtml: html,
        payloadJson: {
          returnId: input.returnId,
          docNo: input.docNo,
          saleId: input.saleId,
          refundTotal: input.refundTotal,
          isExchange: Boolean(input.isExchange),
          actorName: input.actorName,
        },
      });
    });
  }

  async enqueueSaleDiscountAndCost(trx: OwnerAlertDbHandle, input: SaleDiscountOrCostAlertInput): Promise<void> {
    const discountKeys: OwnerAlertPrefKey[] = input.isEdit ? ['sale_edited', 'manual_discount'] : ['manual_discount'];
    const costKeys: OwnerAlertPrefKey[] = input.isEdit ? ['sale_edited', 'below_cost'] : ['below_cost'];
    const hasPotentialEvent =
      input.manualHeaderDiscount > 0.0001 ||
      input.lineDiscountTotal > 0.0001 ||
      input.manualPriceReductions.length > 0 ||
      input.belowCostLines.length > 0;
    if (
      !hasPotentialEvent ||
      !isCloudSaasOwnerAlertsRuntime() ||
      !this.settingsCache.mightBeActive(input.tenantId) ||
      this.nobodyWantsAny(input.tenantId, [discountKeys, costKeys])
    ) {
      return;
    }

    await this.runSafelyInTransaction(trx, async () => {
      const bundle = await this.resolveActiveBundle(trx, input.tenantId);
      if (!bundle) return;
      const discountRecipients = selectRecipientsForAlert(bundle.settings, bundle.activeRecipients, discountKeys);
      const costRecipients = selectRecipientsForAlert(bundle.settings, bundle.activeRecipients, costKeys);
      if (discountRecipients.length === 0 && costRecipients.length === 0) return;
      const ctx = this.buildFormatCtx(bundle, input.moneyDigits, input.occurredAt);
      const stampSuffix = input.isEdit ? `:edit:${(input.occurredAt || new Date()).getTime()}` : '';

      if (discountRecipients.length > 0) {
        const evalResult = evaluateManualDiscountAndPriceEdit(
          input,
          bundle.settings.manualDiscountAlertPct,
          ctx.moneyDigits,
        );
        if (evalResult.triggered) {
          const html = formatManualDiscountAlert(
            {
              docNo: input.docNo,
              isEdit: input.isEdit,
              total: input.total,
              actorName: input.actorName,
              approvedByName: input.approvedByName,
              branchName: input.branchName,
              evalResult,
            },
            ctx,
          );
          await this.fanOutOutboxRows(trx, {
            tenantId: input.tenantId,
            accountId: input.accountId,
            recipients: discountRecipients,
            eventType: 'manual_discount_above_pct',
            severity: 'warning',
            baseDedupeKey: `manual_discount:${input.saleId}${stampSuffix}`,
            messageHtml: html,
            payloadJson: {
              saleId: input.saleId,
              docNo: input.docNo,
              isEdit: Boolean(input.isEdit),
              totalReduction: evalResult.totalManualReductionAmount,
              effectivePct: evalResult.effectivePct,
              hasPriceEdits: evalResult.hasPriceEdits,
              actorName: input.actorName,
            },
          });
        }
      }

      if (costRecipients.length > 0 && input.belowCostLines.length > 0) {
        const html = formatBelowCostAlert(
          {
            docNo: input.docNo,
            isEdit: input.isEdit,
            actorName: input.actorName,
            approvedByName: input.approvedByName,
            branchName: input.branchName,
            lines: input.belowCostLines,
          },
          ctx,
        );
        await this.fanOutOutboxRows(trx, {
          tenantId: input.tenantId,
          accountId: input.accountId,
          recipients: costRecipients,
          eventType: 'sale_below_cost',
          severity: 'critical',
          baseDedupeKey: `below_cost:${input.saleId}${stampSuffix}`,
          messageHtml: html,
          payloadJson: {
            saleId: input.saleId,
            docNo: input.docNo,
            isEdit: Boolean(input.isEdit),
            lineCount: input.belowCostLines.length,
            totalLoss: input.belowCostLines.reduce((s, l) => s + l.lossAmount, 0),
            actorName: input.actorName,
          },
        });
      }
    });
  }

  async enqueueNegativeStock(trx: OwnerAlertDbHandle, input: NegativeStockAlertInput): Promise<void> {
    if (
      !isCloudSaasOwnerAlertsRuntime() ||
      !this.settingsCache.mightBeActive(input.tenantId) ||
      this.nobodyWantsAny(input.tenantId, [['stock_adjustment']])
    ) {
      return;
    }
    await this.runSafelyInTransaction(trx, async () => {
      const bundle = await this.resolveActiveBundle(trx, input.tenantId);
      if (!bundle) return;
      const recipients = selectRecipientsForAlert(bundle.settings, bundle.activeRecipients, ['stock_adjustment']);
      if (recipients.length === 0) return;
      if (Number(input.totalCost || 0) + 0.0001 < bundle.settings.negativeStockAlertCost) return;
      const ctx = this.buildFormatCtx(bundle, input.moneyDigits, input.occurredAt);
      const html = formatNegativeStockAlert(input, ctx);
      await this.fanOutOutboxRows(trx, {
        tenantId: input.tenantId,
        accountId: input.accountId,
        recipients,
        eventType: 'negative_stock_adjustment',
        severity: 'warning',
        baseDedupeKey: `neg_stock:${input.sourceKind}:${input.referenceId}`,
        messageHtml: html,
        payloadJson: {
          sourceKind: input.sourceKind,
          referenceId: input.referenceId,
          productId: input.productId,
          qtyDeducted: input.qtyDeducted,
          totalCost: input.totalCost,
          actorName: input.actorName,
        },
      });
    });
  }

  async enqueueShiftCloseAndShortage(trx: OwnerAlertDbHandle, input: ShiftCloseAlertInput): Promise<void> {
    if (
      !isCloudSaasOwnerAlertsRuntime() ||
      !this.settingsCache.mightBeActive(input.tenantId) ||
      this.nobodyWantsAny(input.tenantId, [['shift_shortage'], ['shift_digest']])
    ) {
      return;
    }
    await this.runSafelyInTransaction(trx, async () => {
      const bundle = await this.resolveActiveBundle(trx, input.tenantId);
      if (!bundle) return;
      const shortageRecipients = selectRecipientsForAlert(bundle.settings, bundle.activeRecipients, ['shift_shortage']);
      const digestRecipients = selectRecipientsForAlert(bundle.settings, bundle.activeRecipients, ['shift_digest']);
      if (shortageRecipients.length === 0 && digestRecipients.length === 0) return;
      const ctx = this.buildFormatCtx(bundle, input.moneyDigits, input.occurredAt);
      const stampIso = input.occurredAt.toISOString();
      const velocitySummary = this.velocity.peekShiftSummary(input.tenantId, input.openerUserId, input.shiftId);

      const shortageMagnitude = Math.max(
        input.cashVariance < 0 ? Math.abs(input.cashVariance) : 0,
        input.totalCombinedVariance < 0 ? Math.abs(input.totalCombinedVariance) : 0,
      );
      if (
        shortageRecipients.length > 0 &&
        shortageMagnitude > 0.0001 &&
        shortageMagnitude + 0.0001 >= bundle.settings.shiftShortageAlertThreshold
      ) {
        const html = formatShiftShortageAlert(input, ctx);
        await this.fanOutOutboxRows(trx, {
          tenantId: input.tenantId,
          accountId: input.accountId,
          recipients: shortageRecipients,
          eventType: 'shift_shortage',
          severity: 'critical',
          baseDedupeKey: `shift_shortage:${input.shiftId}:${input.stage}:${stampIso}`,
          messageHtml: html,
          payloadJson: {
            shiftId: input.shiftId,
            docNo: input.docNo,
            stage: input.stage,
            cashVariance: input.cashVariance,
            electronicDelta: input.electronicVariance.totalElectronicDelta,
            totalCombinedVariance: input.totalCombinedVariance,
          },
        });
      }

      const hasAnyVariance =
        Math.abs(Number(input.cashVariance || 0)) > 0.0001 ||
        Math.abs(Number(input.totalCombinedVariance || 0)) > 0.0001;
      if (digestRecipients.length > 0 && (!bundle.settings.shiftDigestVarianceOnly || hasAnyVariance)) {
        const html = formatShiftCloseDigestAlert(input, velocitySummary, bundle.settings.manualDiscountAlertPct, ctx);
        await this.fanOutOutboxRows(trx, {
          tenantId: input.tenantId,
          accountId: input.accountId,
          recipients: digestRecipients,
          eventType: 'shift_close_digest',
          severity: 'info',
          baseDedupeKey: `shift_digest:${input.shiftId}:${input.stage}:${stampIso}`,
          messageHtml: html,
          payloadJson: {
            shiftId: input.shiftId,
            docNo: input.docNo,
            stage: input.stage,
            cashVariance: input.cashVariance,
            totalCombinedVariance: input.totalCombinedVariance,
            shiftDiscountTotal: input.shiftDiscountTotal,
            shiftDiscountPct: input.shiftDiscountPct,
            velocity: velocitySummary,
          },
        });
      }
    });
  }

  recordPostCommitVelocity(input: VelocityPostCommitInput): void {
    if (!isCloudSaasOwnerAlertsRuntime()) return;
    if (!this.settingsCache.mightBeActive(input.tenantId)) return;

    void (async () => {
      try {
        const bundle = await this.settingsCache.getTenantBundle(input.tenantId, this.db);
        if (!bundle.settings.enabled) return;
        const velocityRecipients = selectRecipientsForAlert(bundle.settings, bundle.activeRecipients, ['velocity']);
        if (velocityRecipients.length === 0) {
          return;
        }
        const limit =
          input.kind === 'cancel'
            ? bundle.settings.velocityMaxCancelsPerShift
            : input.kind === 'return'
              ? bundle.settings.velocityMaxReturnsPerShift
              : input.kind === 'price_edit'
                ? bundle.settings.velocityMaxPriceEditsPerShift
                : input.kind === 'discount'
                  ? bundle.settings.velocityMaxDiscountsPerShift
                  : bundle.settings.velocityMaxCancelsPerShift;

        const resolvedShiftId =
          input.shiftId !== undefined
            ? input.shiftId
            : await this.resolveOpenShiftIdCached(input.tenantId, input.userId);
        const rec = this.velocity.recordEvent({
          tenantId: input.tenantId,
          userId: input.userId,
          shiftId: resolvedShiftId,
          kind: input.kind,
          amount: input.amount,
          limit,
        });

        if (rec.crossedMilestone === null) return;

        const ctx = this.buildFormatCtx(bundle, input.moneyDigits, input.occurredAt);
        const html = formatVelocitySpikeAlert(
          {
            kind: input.kind,
            count: rec.count,
            limit,
            cumulativeAmount: rec.cumulativeAmount,
            username: input.username,
            shiftLabel: resolvedShiftId ? `وردية #${resolvedShiftId}` : 'اليوم الحالي',
            latestDocNo: input.docNo,
            branchName: input.branchName,
          },
          ctx,
        );

        await this.fanOutOutboxRows(this.db, {
          tenantId: input.tenantId,
          accountId: input.accountId,
          recipients: velocityRecipients,
          eventType: 'shift_velocity_spike',
          severity: 'warning',
          baseDedupeKey: `velocity:${input.kind}:${input.userId}:${rec.shiftKey}:${rec.crossedMilestone}`,
          messageHtml: html,
          payloadJson: {
            kind: input.kind,
            userId: input.userId,
            username: input.username,
            shiftKey: rec.shiftKey,
            count: rec.count,
            limit,
            cumulativeAmount: rec.cumulativeAmount,
          },
        });
      } catch (err) {
        this.logger.warn(`Velocity spike check failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    })();
  }

  private async resolveOpenShiftIdCached(tenantId: string, userId: number): Promise<number | null> {
    if (!userId || userId <= 0) return null;
    const key = `${tenantId}:${userId}`;
    const now = Date.now();
    const cached = this.activeShiftCache.get(key);
    if (cached && now - cached.cachedAt < 60_000) return cached.shiftId;
    const row = await this.db
      .selectFrom('cashier_shifts')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('opened_by', '=', userId)
      .where('status', '=', 'open')
      .orderBy('id', 'desc')
      .executeTakeFirst()
      .catch(() => undefined);
    const shiftId = row?.id ? Number(row.id) : null;
    if (this.activeShiftCache.size >= 5_000) {
      const oldest = this.activeShiftCache.keys().next().value;
      if (oldest) this.activeShiftCache.delete(oldest);
    }
    this.activeShiftCache.set(key, { shiftId, cachedAt: now });
    return shiftId;
  }

  consumeShiftVelocitySummary(tenantId: string, userId: number, shiftId: number): OwnerAlertShiftVelocitySummary {
    this.activeShiftCache.delete(`${tenantId}:${userId}`);
    return this.velocity.consumeShiftSummary(tenantId, userId, shiftId);
  }

  async enqueueCashGovernanceAlert(trx: OwnerAlertDbHandle, input: CashGovernanceAlertInput): Promise<void> {
    const prefKeys: readonly OwnerAlertPrefKey[] =
      input.kind === 'rep_shortage_waiver' ? ['van_radar', 'shift_shortage'] : ['shift_shortage'];
    if (
      !isCloudSaasOwnerAlertsRuntime() ||
      !this.settingsCache.mightBeActive(input.tenantId) ||
      this.nobodyWantsAny(input.tenantId, [prefKeys])
    ) {
      return;
    }
    await this.runSafelyInTransaction(trx, async () => {
      const bundle = await this.resolveActiveBundle(trx, input.tenantId);
      if (!bundle) return;
      const recipients = selectRecipientsForAlert(bundle.settings, bundle.activeRecipients, prefKeys);
      if (recipients.length === 0) return;
      const escapeHtml = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      const digits = input.moneyDigits ?? 2;
      const messageHtml =
        `<b>${escapeHtml(input.titleAr)}</b>\n` +
        `المنفّذ: ${escapeHtml(input.actorName)}\n` +
        `المبلغ: ${Number(input.amount || 0).toFixed(digits)}\n` +
        `${escapeHtml(input.detailsAr)}`;
      await this.fanOutOutboxRows(trx, {
        tenantId: input.tenantId,
        accountId: input.accountId,
        recipients,
        eventType: input.kind,
        severity: input.severity ?? 'warning',
        baseDedupeKey: input.dedupeKey,
        messageHtml,
        payloadJson: {
          kind: input.kind,
          amount: input.amount,
          actorName: input.actorName,
          titleAr: input.titleAr,
          detailsAr: input.detailsAr,
        },
      });
    });
  }
}
