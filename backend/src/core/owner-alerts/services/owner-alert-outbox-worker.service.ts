import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { isCloudOnlySchedulerEligible } from '../../../config/scheduler-eligibility';
import { KYSELY_DB } from '../../../database/database.constants';
import { Kysely, sql } from '../../../database/kysely';
import { Database } from '../../../database/database.types';
import { isCloudSaasOwnerAlertsRuntime } from '../../../common/utils/owner-alert.port';
import { computeNextRetryDelayMs } from '../engines/owner-alert-rules.engine';
import { OwnerAlertTelegramClientService } from './owner-alert-telegram-client.service';
import { OwnerAlertSettingsCacheService } from './owner-alert-settings-cache.service';
import { checkTenantOperational } from '../../auth/utils/portal-tenant-status';
import { runWithoutTenantScope } from '../../tenant/tenant-scope.storage';

interface ClaimedOutboxRow {
  id: number;
  tenant_id: string;
  recipient_id: number | null;
  telegram_chat_id: string;
  message_html: string;
  attempts: number;
  max_attempts: number;
}

export interface OutboxWorkerTickSummary {
  claimed: number;
  sent: number;
  retried: number;
  blocked: number;
  deadLettered: number;
}

/**
 * Cloud-SaaS-only transactional outbox relay worker.
 * Polls `owner_alert_outbox` every 5 seconds using `FOR UPDATE SKIP LOCKED`,
 * dispatches Telegram messages outside the DB transaction, respects `429 retry_after`,
 * marks `403 blocked_by_user` recipients automatically, and prunes rows older than 30 days.
 */
@Injectable()
export class OwnerAlertOutboxWorkerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OwnerAlertOutboxWorkerService.name);
  private intervalTimer: NodeJS.Timeout | null = null;
  private isProcessing = false;
  private lastCleanupAtMs = 0;

  private static readonly POLL_INTERVAL_MS = 5_000;
  private static readonly BATCH_SIZE = 25;
  private static readonly CLEANUP_INTERVAL_MS = 24 * 60 * 60 * 1000;

  constructor(
    @Inject(KYSELY_DB) private readonly db: Kysely<Database>,
    private readonly telegramClient: OwnerAlertTelegramClientService,
    private readonly settingsCache: OwnerAlertSettingsCacheService,
  ) {}

  isWorkerEnabled(): boolean {
    if (process.env.NODE_ENV === 'test') return false;
    if (process.env.DISABLE_SCHEDULERS === 'true') return false;
    if (!isCloudSaasOwnerAlertsRuntime()) return false;
    return true;
  }

  onModuleInit(): void {
    if (!isCloudOnlySchedulerEligible('owner-alert-outbox-worker')) return; // desktop: cloud-only scheduler stays off
    if (!this.isWorkerEnabled()) return;
    this.logger.log('Starting Owner Alerts Telegram outbox worker (interval: 5s, Cloud SaaS only)...');
    this.intervalTimer = setInterval(() => {
      this.processBatch().catch((err) => {
        this.logger.warn(`Owner alerts outbox tick error: ${err instanceof Error ? err.message : String(err)}`);
      });
    }, OwnerAlertOutboxWorkerService.POLL_INTERVAL_MS);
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

  async processBatch(options?: { nowMs?: number }): Promise<OutboxWorkerTickSummary> {
    const empty: OutboxWorkerTickSummary = { claimed: 0, sent: 0, retried: 0, blocked: 0, deadLettered: 0 };
    if (this.isProcessing) return empty;
    if (!this.telegramClient.getBotToken()) return empty;

    this.isProcessing = true;
    try {
      return await runWithoutTenantScope('worker:owner-alert-outbox:process-batch', async () => {
        const nowMs = options?.nowMs ?? Date.now();
        const nowDate = new Date(nowMs);

        // Recover any rows stuck in `processing` for > 5 minutes (e.g. crash mid-HTTP call)
        await sql`
        UPDATE owner_alert_outbox
        SET status = 'pending', next_attempt_at = ${nowDate}
        WHERE status = 'processing' AND next_attempt_at <= ${new Date(nowMs - 5 * 60 * 1000)}
      `
          .execute(this.db)
          .catch(() => undefined);

        // Atomically claim next due batch via FOR UPDATE SKIP LOCKED
        const claimed = await this.db.transaction().execute(async (trx) => {
          const rowsRes = await sql<ClaimedOutboxRow>`
          SELECT id, tenant_id, recipient_id, telegram_chat_id, message_html, attempts, max_attempts
          FROM owner_alert_outbox
          WHERE status = 'pending' AND next_attempt_at <= ${nowDate}
          ORDER BY next_attempt_at ASC, id ASC
          LIMIT ${OwnerAlertOutboxWorkerService.BATCH_SIZE}
          FOR UPDATE SKIP LOCKED
        `.execute(trx);

          const rows = rowsRes.rows || [];
          if (rows.length === 0) return [];

          const ids = rows.map((r) => Number(r.id));
          await trx
            .updateTable('owner_alert_outbox')
            .set({
              status: 'processing',
              next_attempt_at: nowDate,
            })
            .where('id', 'in', ids)
            .execute();
          return rows;
        });

        const summary: OutboxWorkerTickSummary = {
          claimed: claimed.length,
          sent: 0,
          retried: 0,
          blocked: 0,
          deadLettered: 0,
        };

        for (const row of claimed) {
          // INV-CORE4-TENANT-OPERATIONAL: an alert queued before the
          // tenant was suspended/expired must not dispatch after it.
          const operational = await checkTenantOperational(this.db as never, undefined, row.tenant_id);
          if (operational.blocked) {
            await this.db
              .updateTable('owner_alert_outbox')
              .set({
                status: 'failed_permanent',
                attempts: Number(row.attempts || 0) + 1,
                last_error: `tenant_not_operational: ${operational.code || 'TENANT_NOT_ALLOWED'}`,
              })
              .where('id', '=', Number(row.id))
              .where('tenant_id', '=', row.tenant_id)
              .execute();
            summary.blocked += 1;
            continue;
          }
          const result = await this.telegramClient.sendHtmlMessage(row.telegram_chat_id, row.message_html);
          const nextAttempts = Number(row.attempts || 0) + 1;

          if (result.ok) {
            await this.db
              .updateTable('owner_alert_outbox')
              .set({
                status: 'sent',
                attempts: nextAttempts,
                sent_at: new Date(),
                last_error: null,
              })
              .where('id', '=', Number(row.id))
              .execute();
            summary.sent += 1;
            continue;
          }

          if (result.kind === 'blocked_by_user') {
            await this.db
              .updateTable('owner_alert_outbox')
              .set({
                status: 'failed_permanent',
                attempts: nextAttempts,
                last_error: `blocked_by_user: ${result.message}`,
              })
              .where('id', '=', Number(row.id))
              .execute();
            if (row.recipient_id) {
              await this.db
                .updateTable('owner_alert_recipients')
                .set({
                  status: 'blocked_by_user',
                  last_error: result.message,
                  updated_at: new Date(),
                })
                .where('id', '=', Number(row.recipient_id))
                .where('tenant_id', '=', row.tenant_id)
                .where('status', '=', 'active')
                .execute()
                .catch(() => undefined);
              this.settingsCache.invalidate(row.tenant_id);
            }
            summary.blocked += 1;
            continue;
          }

          if (result.kind === 'permanent_error') {
            await this.db
              .updateTable('owner_alert_outbox')
              .set({
                status: 'failed_permanent',
                attempts: nextAttempts,
                last_error: result.message,
              })
              .where('id', '=', Number(row.id))
              .execute();
            summary.deadLettered += 1;
            continue;
          }

          const maxAttempts = Math.max(1, Number(row.max_attempts || 5));
          if (nextAttempts >= maxAttempts) {
            await this.db
              .updateTable('owner_alert_outbox')
              .set({
                status: 'dead_letter',
                attempts: nextAttempts,
                last_error: result.message,
              })
              .where('id', '=', Number(row.id))
              .execute();
            summary.deadLettered += 1;
          } else {
            const delayMs =
              result.kind === 'rate_limited' ? result.retryAfterSeconds * 1000 : computeNextRetryDelayMs(nextAttempts);
            await this.db
              .updateTable('owner_alert_outbox')
              .set({
                status: 'pending',
                attempts: nextAttempts,
                next_attempt_at: new Date(Date.now() + delayMs),
                last_error: result.message,
              })
              .where('id', '=', Number(row.id))
              .execute();
            summary.retried += 1;
          }
        }

        if (nowMs - this.lastCleanupAtMs >= OwnerAlertOutboxWorkerService.CLEANUP_INTERVAL_MS) {
          this.lastCleanupAtMs = nowMs;
          await this.cleanupOldRows().catch(() => undefined);
        }

        return summary;
      });
    } finally {
      this.isProcessing = false;
    }
  }

  async cleanupOldRows(retentionDays = 30): Promise<number> {
    return runWithoutTenantScope('worker:owner-alert-outbox:cleanup', async () => {
      const cutoff = new Date(Date.now() - Math.max(1, retentionDays) * 24 * 60 * 60 * 1000);
      const res = await this.db
        .deleteFrom('owner_alert_outbox')
        .where('status', 'in', ['sent', 'dead_letter', 'failed_permanent'])
        .where('created_at', '<', cutoff)
        .executeTakeFirst();
      return Number(res?.numDeletedRows || 0);
    });
  }
}
