import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { KYSELY_DB } from '../../../database/database.constants';
import { Kysely, sql } from '../../../database/kysely';
import { Database } from '../../../database/database.types';
import { isCloudSaasOwnerAlertsRuntime, type OwnerAlertEventType } from '../../../common/utils/owner-alert.port';
import { tenantDayStartInstant } from '../../../common/utils/tenant-timezone.util';
import {
  computeDueScheduledItems,
  computeNextCheckDelayMs,
  evaluateZeroSaleGap,
  getLocalClock,
  type ScheduledItemKind,
} from '../engines/owner-alert-schedule.engine';
import { selectRecipientsForAlert } from '../engines/owner-alert-prefs.engine';
import {
  formatDailyDigest,
  formatLateShiftOpenAlert,
  formatMorningBrief,
  formatWeeklyPulse,
  formatZeroSaleGapAlert,
} from '../engines/owner-alert-digest-formatter.engine';
import type { FormatAlertContext } from '../engines/owner-alert-formatter.engine';
import { buildOutboxDedupeKey } from '../engines/owner-alert-rules.engine';
import {
  OwnerAlertSettingsCacheService,
  type ActiveOwnerRecipient,
  type CachedOwnerAlertTenantBundle,
} from './owner-alert-settings-cache.service';
import { OwnerAlertReportQueriesService } from './owner-alert-report-queries.service';
import { OwnerAlertEmitterService } from './owner-alert-emitter.service';

export interface SchedulerTickSummary {
  scannedTenants: number;
  processedTenants: number;
  queuedRows: number;
}

const POLL_INTERVAL_MS = 30_000;
const DEFAULT_BATCH_LIMIT = 10;
const MAX_NEXT_CHECK_ENTRIES = 5_000;

/**
 * Cloud-SaaS-only staggered scheduler for Owner Radar:
 *  - Scheduled reports: Daily Digest, Morning Brief, Weekly Pulse
 *  - Smart operational alerts: Late Shift Open, Zero-Sale Gap (with anchor-based cooldown)
 *
 * Processes at most `DEFAULT_BATCH_LIMIT` (10) due tenants per 30s tick using a cursor +
 * per-tenant `nextCheckAtMs` map so large SaaS fleets never spike the database simultaneously.
 * All deliveries pass through `owner_alert_outbox` with `ON CONFLICT DO NOTHING` deduplication.
 */
@Injectable()
export class OwnerAlertSchedulerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OwnerAlertSchedulerService.name);
  private intervalTimer: NodeJS.Timeout | null = null;
  private isRunning = false;
  private cursorTenantId = '';
  private readonly nextCheckAtMs = new Map<string, number>();

  constructor(
    @Inject(KYSELY_DB) private readonly db: Kysely<Database>,
    private readonly settingsCache: OwnerAlertSettingsCacheService,
    private readonly reportQueries: OwnerAlertReportQueriesService,
    private readonly emitter: OwnerAlertEmitterService,
  ) {
    // Re-evaluate a tenant promptly when its settings are updated
    this.settingsCache.onInvalidate((tenantId) => {
      if (tenantId === null) {
        this.nextCheckAtMs.clear();
      } else {
        this.nextCheckAtMs.delete(tenantId);
      }
    });
  }

  isSchedulerEnabled(): boolean {
    if (process.env.NODE_ENV === 'test') return false;
    if (process.env.DISABLE_SCHEDULERS === 'true') return false;
    if (!isCloudSaasOwnerAlertsRuntime()) return false;
    return true;
  }

  onModuleInit(): void {
    if (!this.isSchedulerEnabled()) return;
    this.logger.log(
      `Starting Owner Radar staggered scheduler (interval: ${POLL_INTERVAL_MS / 1000}s, batch: ${DEFAULT_BATCH_LIMIT})...`,
    );
    this.intervalTimer = setInterval(() => {
      this.runTick().catch((err) => {
        this.logger.warn(`Owner Radar scheduler tick failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    }, POLL_INTERVAL_MS);
    if (typeof this.intervalTimer?.unref === 'function') {
      this.intervalTimer.unref();
    }
  }

  onModuleDestroy(): void {
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
  }

  resetCursor(): void {
    this.cursorTenantId = '';
    this.nextCheckAtMs.clear();
  }

  async runTick(options?: { now?: Date; maxTenants?: number }): Promise<SchedulerTickSummary> {
    const empty: SchedulerTickSummary = { scannedTenants: 0, processedTenants: 0, queuedRows: 0 };
    if (!isCloudSaasOwnerAlertsRuntime()) return empty;
    if (this.isRunning) return empty;

    this.isRunning = true;
    try {
      const now = options?.now ?? new Date();
      const nowMs = now.getTime();
      const batchLimit = Math.max(1, Math.min(50, options?.maxTenants ?? DEFAULT_BATCH_LIMIT));

      const candidates = await this.fetchCandidateTenants(batchLimit * 3);
      if (candidates.length === 0) return empty;

      const summary: SchedulerTickSummary = { scannedTenants: candidates.length, processedTenants: 0, queuedRows: 0 };

      for (const row of candidates) {
        if (summary.processedTenants >= batchLimit) break;
        const tenantId = String(row.tenant_id);
        const accountId = String(row.account_id || tenantId);
        const dueAt = this.nextCheckAtMs.get(tenantId) ?? 0;
        if (dueAt > nowMs) continue;

        summary.processedTenants += 1;
        this.cursorTenantId = tenantId;

        try {
          const queued = await this.processTenant(tenantId, accountId, now);
          summary.queuedRows += queued;
        } catch (err) {
          this.logger.warn(
            `Owner Radar scheduler tenant ${tenantId} error: ${err instanceof Error ? err.message : String(err)}`,
          );
          // Back off 2 minutes on transient error so one broken tenant never stalls the queue
          this.setNextCheck(tenantId, nowMs + 120_000);
        }
      }

      return summary;
    } finally {
      this.isRunning = false;
    }
  }

  private async fetchCandidateTenants(limit: number): Promise<Array<{ tenant_id: string; account_id: string }>> {
    const baseFilter = sql`
      enabled = TRUE AND (
        daily_digest_enabled OR morning_brief_enabled OR weekly_pulse_enabled
        OR late_shift_open_enabled OR zero_sale_gap_enabled
      )
    `;

    const firstPass = await sql<{ tenant_id: string; account_id: string }>`
      SELECT tenant_id, account_id
      FROM owner_alert_settings
      WHERE ${baseFilter} AND tenant_id > ${this.cursorTenantId}
      ORDER BY tenant_id ASC
      LIMIT ${limit}
    `.execute(this.db);

    if (firstPass.rows.length > 0 || !this.cursorTenantId) {
      if (firstPass.rows.length < limit) this.cursorTenantId = '';
      return firstPass.rows;
    }

    // Wrap around from the beginning when cursor reached the end
    this.cursorTenantId = '';
    const wrapped = await sql<{ tenant_id: string; account_id: string }>`
      SELECT tenant_id, account_id
      FROM owner_alert_settings
      WHERE ${baseFilter}
      ORDER BY tenant_id ASC
      LIMIT ${limit}
    `.execute(this.db);
    return wrapped.rows;
  }

  private async processTenant(tenantId: string, accountId: string, now: Date): Promise<number> {
    const bundle = await this.settingsCache.getTenantBundle(tenantId, this.db);
    const clock = getLocalClock(now, bundle.timeZone);
    const nextDelayMs = computeNextCheckDelayMs(bundle.settings, clock);
    this.setNextCheck(tenantId, now.getTime() + nextDelayMs);

    if (!bundle.settings.enabled || bundle.activeRecipients.length === 0) return 0;

    const dueItems = computeDueScheduledItems(bundle.settings, clock);
    if (dueItems.length === 0) return 0;

    let queuedTotal = 0;
    const formatCtx: FormatAlertContext = {
      businessName: bundle.businessName,
      currencySymbol: bundle.currencySymbol,
      moneyDigits: bundle.moneyDigits,
      timeZone: bundle.timeZone,
      occurredAt: now,
    };

    for (const item of dueItems) {
      const recipients = selectRecipientsForAlert(bundle.settings, bundle.activeRecipients, [item.kind]);
      if (recipients.length === 0) continue;

      if (item.kind === 'zero_sale_gap') {
        queuedTotal += await this.handleZeroSaleGap(tenantId, accountId, bundle, recipients, formatCtx, now);
        continue;
      }

      // Skip running the report query if every target recipient already has this dedupe key
      if (await this.allRecipientsAlreadyQueued(tenantId, item.dedupeBase, recipients)) {
        continue;
      }

      if (item.kind === 'late_shift_open') {
        const dayStart = tenantDayStartInstant(clock.dateKey, bundle.timeZone);
        const opened = await this.reportQueries.hasShiftOpenedSince(tenantId, dayStart);
        if (opened) continue;
        const html = formatLateShiftOpenAlert(
          {
            dateKey: clock.dateKey,
            expectedOpenTime: bundle.settings.expectedOpenTime,
            graceMinutes: bundle.settings.lateOpenGraceMinutes,
          },
          formatCtx,
        );
        queuedTotal += await this.enqueueScheduled(
          tenantId,
          accountId,
          recipients,
          'late_shift_open',
          'warning',
          item.dedupeBase,
          html,
          { dateKey: clock.dateKey, expectedOpenTime: bundle.settings.expectedOpenTime },
        );
        continue;
      }

      queuedTotal += await this.handleScheduledReport(
        item.kind,
        item.dedupeBase,
        tenantId,
        accountId,
        bundle,
        recipients,
        clock.dateKey,
        formatCtx,
        now,
      );
    }

    return queuedTotal;
  }

  private async handleScheduledReport(
    kind: Exclude<ScheduledItemKind, 'late_shift_open' | 'zero_sale_gap'>,
    dedupeBase: string,
    tenantId: string,
    accountId: string,
    bundle: CachedOwnerAlertTenantBundle,
    recipients: ActiveOwnerRecipient[],
    dateKey: string,
    formatCtx: FormatAlertContext,
    now: Date,
  ): Promise<number> {
    if (kind === 'daily_digest') {
      const data = await this.reportQueries.dailyDigest(tenantId, bundle.timeZone, dateKey, now);
      const html = formatDailyDigest(data, formatCtx);
      return this.enqueueScheduled(tenantId, accountId, recipients, 'daily_digest', 'info', dedupeBase, html, {
        dateKey,
        netSales: data.netSales,
      });
    }

    if (kind === 'morning_brief') {
      const data = await this.reportQueries.morningBrief(tenantId, bundle.timeZone, dateKey);
      const html = formatMorningBrief(data, formatCtx);
      return this.enqueueScheduled(tenantId, accountId, recipients, 'morning_brief', 'info', dedupeBase, html, {
        dateKey,
        suppliersDueToday: data.suppliersDueToday.total,
      });
    }

    const data = await this.reportQueries.weeklyPulse(tenantId, bundle.timeZone, dateKey, now);
    const html = formatWeeklyPulse(data, formatCtx);
    return this.enqueueScheduled(tenantId, accountId, recipients, 'weekly_pulse', 'info', dedupeBase, html, {
      fromDateKey: data.fromDateKey,
      toDateKey: data.toDateKey,
      weekTotal: data.weekTotal,
    });
  }

  private async handleZeroSaleGap(
    tenantId: string,
    accountId: string,
    bundle: CachedOwnerAlertTenantBundle,
    recipients: ActiveOwnerRecipient[],
    formatCtx: FormatAlertContext,
    now: Date,
  ): Promise<number> {
    const openShifts = await this.reportQueries.openShiftActivity(tenantId, now);
    let queued = 0;
    for (const shift of openShifts) {
      const decision = evaluateZeroSaleGap(shift, bundle.settings.zeroSaleGapMinutes, now);
      if (!decision.shouldAlert) continue;
      if (await this.allRecipientsAlreadyQueued(tenantId, decision.dedupeBase, recipients)) continue;

      const html = formatZeroSaleGapAlert(
        {
          shiftId: shift.shiftId,
          cashierName: shift.cashierName,
          gapMinutes: decision.gapMinutes,
          thresholdMinutes: bundle.settings.zeroSaleGapMinutes,
          anchorAt: decision.anchorAt,
          anchorIsLastSale: decision.anchorIsLastSale,
        },
        formatCtx,
      );
      queued += await this.enqueueScheduled(
        tenantId,
        accountId,
        recipients,
        'zero_sale_gap',
        'warning',
        decision.dedupeBase,
        html,
        { shiftId: shift.shiftId, gapMinutes: decision.gapMinutes },
      );
    }
    return queued;
  }

  private async allRecipientsAlreadyQueued(
    tenantId: string,
    baseDedupeKey: string,
    recipients: ActiveOwnerRecipient[],
  ): Promise<boolean> {
    const keys = recipients.map((r) => buildOutboxDedupeKey(baseDedupeKey, r.telegramChatId));
    const res = await this.db
      .selectFrom('owner_alert_outbox')
      .select('dedupe_key')
      .where('tenant_id', '=', tenantId)
      .where('dedupe_key', 'in', keys)
      .execute();
    return res.length >= keys.length;
  }

  private enqueueScheduled(
    tenantId: string,
    accountId: string,
    recipients: ActiveOwnerRecipient[],
    eventType: OwnerAlertEventType,
    severity: 'info' | 'warning',
    baseDedupeKey: string,
    messageHtml: string,
    payloadJson: Record<string, unknown>,
  ): Promise<number> {
    return this.emitter.fanOutOutboxRows(this.db, {
      tenantId,
      accountId,
      recipients,
      eventType,
      severity,
      baseDedupeKey,
      messageHtml,
      payloadJson,
    });
  }

  private setNextCheck(tenantId: string, atMs: number): void {
    this.nextCheckAtMs.delete(tenantId);
    this.nextCheckAtMs.set(tenantId, atMs);
    if (this.nextCheckAtMs.size > MAX_NEXT_CHECK_ENTRIES) {
      const oldest = this.nextCheckAtMs.keys().next().value;
      if (oldest !== undefined) this.nextCheckAtMs.delete(oldest);
    }
  }
}
