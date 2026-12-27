import { Inject, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { desktopIntervalMs } from '../../config/scheduler-eligibility';
import { Kysely, sql } from 'kysely';
import { KYSELY_DB } from '../../database/database.constants';
import { Database } from '../../database/database.types';
import {
  IDEMPOTENCY_MAX_RESPONSE_PAYLOAD_BYTES,
  IDEMPOTENCY_PRUNE_RETENTION_DAYS,
} from '../idempotency/idempotency.service';
import { MARKETPLACE_WEBHOOK_PURGE_BATCH, MARKETPLACE_WEBHOOK_RETENTION_DAYS } from '../../config/http-limits';
import { runWithoutTenantScope } from '../tenant/tenant-scope.storage';
import { schedulersDisabled } from '../../common/utils/schedulers-disabled.util';

/**
 * Automatic database maintenance service.
 * Runs on every application startup to keep the embedded PostgreSQL healthy.
 *
 * Performs:
 * 1. Cleanup of expired sessions
 * 2. Cleanup of old idempotency records (operation_executions)
 * 3. Cleanup of stale rate-limit rows
 * 4. Cleanup of very old audit logs (configurable retention)
 * 5. VACUUM ANALYZE on high-churn tables
 */
@Injectable()
export class DatabaseMaintenanceService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(DatabaseMaintenanceService.name);

  /** How many days to keep completed operation_executions before pruning */
  private readonly executionRetentionDays: number;

  /** Age in hours after which oversized (>64 KiB) committed response_payloads are compacted */
  private readonly executionPayloadCompactHours: number;

  /** How many days to keep audit_logs before pruning */
  private readonly auditRetentionDays: number;

  /** Whether maintenance is enabled (disabled for lan_client mode) */
  private readonly enabled: boolean;

  private startupTimer: NodeJS.Timeout | null = null;
  private intervalTimer: NodeJS.Timeout | null = null;

  constructor(@Inject(KYSELY_DB) private readonly db: Kysely<Database>) {
    this.executionRetentionDays = Math.max(
      1,
      Math.floor(Number(process.env.OPERATION_EXECUTION_RETENTION_DAYS) || IDEMPOTENCY_PRUNE_RETENTION_DAYS),
    );
    this.executionPayloadCompactHours = Math.max(
      1,
      Math.floor(Number(process.env.OPERATION_EXECUTION_PAYLOAD_COMPACT_HOURS) || 24),
    );
    this.auditRetentionDays = Math.max(1, Math.floor(Number(process.env.AUDIT_LOG_RETENTION_DAYS) || 365));
    this.enabled = process.env.ELECTRON_RUNTIME_MODE !== 'lan_client';
  }

  async onApplicationBootstrap(): Promise<void> {
    if (schedulersDisabled()) return;
    if (!this.enabled) {
      this.logger.log('Database maintenance skipped (lan_client mode).');
      return;
    }

    // Run quick cleanup in the background without delaying startup
    this.startupTimer = setTimeout(() => {
      this.runFastCleanup().catch((err) => {
        this.logger.error('Quick database cleanup failed', err);
      });
    }, 5000); // 5s after app is fully up and responsive
    if (typeof this.startupTimer?.unref === 'function') {
      this.startupTimer.unref();
    }

    // Run periodic cleanup every 10 minutes in background
    this.intervalTimer = setInterval(
      () => {
        this.runFastCleanup().catch((err) => {
          this.logger.error('Periodic database cleanup failed', err);
        });
      },
      desktopIntervalMs(10 * 60 * 1000, 60 * 60 * 1000),
    );
    if (typeof this.intervalTimer?.unref === 'function') {
      this.intervalTimer.unref();
    }
  }

  onModuleDestroy(): void {
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
  }

  /**
   * Fast, non-blocking cleanup of stale temporary rows (sessions, rate limits, old executions).
   * Runs in milliseconds and does not lock tables or perform heavy I/O.
   */
  /**
   * Delete one bounded batch of expired terminal marketplace webhook
   * events. Mirrors marketplaceWebhookRetentionEligible in the engine:
   * processed >90d since processed_at, rejected >90d since
   * received_at; pending/unresolved are never touched.
   */
  async purgeMarketplaceWebhookEvents(now: Date = new Date()): Promise<number> {
    return runWithoutTenantScope('cron:db-maintenance:marketplace-webhook-purge', async () => {
      const cutoff = new Date(now.getTime() - MARKETPLACE_WEBHOOK_RETENTION_DAYS * 24 * 60 * 60 * 1000);
      const eligible = await this.db
        .selectFrom('marketplace_webhook_events')
        .select('id')
        .where((eb) =>
          eb.or([
            eb.and([
              eb('status', '=', 'processed'),
              eb('processed_at', 'is not', null),
              eb('processed_at', '<', cutoff),
            ]),
            eb.and([eb('status', '=', 'rejected'), eb('received_at', '<', cutoff)]),
          ]),
        )
        .orderBy('id', 'asc')
        .limit(MARKETPLACE_WEBHOOK_PURGE_BATCH)
        .execute();
      if (!eligible.length) return 0;
      const res = await this.db
        .deleteFrom('marketplace_webhook_events')
        .where(
          'id',
          'in',
          eligible.map((r) => r.id),
        )
        .executeTakeFirst();
      return Number(res.numDeletedRows || 0);
    });
  }

  async runFastCleanup(): Promise<Record<string, unknown>> {
    return runWithoutTenantScope('cron:db-maintenance:fast-cleanup', async () => {
      const startTime = Date.now();
      const results: Record<string, unknown> = {};

      // 1. Cleanup expired sessions
      try {
        const res = await this.db.deleteFrom('sessions').where('expires_at', '<', new Date()).executeTakeFirst();
        const count = Number(res.numDeletedRows || 0);
        results.expiredSessionsCleaned = count;
        if (count > 0) this.logger.log(`Cleaned ${count} expired sessions.`);
      } catch (err) {
        this.logger.warn('Failed to cleanup expired sessions', err);
      }

      // 1b. Marketplace webhook retention: terminal rows only
      // ('processed'/'rejected' past the retention window), bounded
      // batch. 'pending'/'unresolved' evidence is never auto-deleted.
      try {
        const purged = await this.purgeMarketplaceWebhookEvents();
        results.marketplaceWebhookEventsPurged = purged;
        if (purged > 0) this.logger.log(`Purged ${purged} expired marketplace webhook events.`);
      } catch (err) {
        this.logger.warn('Failed to purge marketplace webhook events', err);
      }

      // 2. Cleanup old operation_executions (completed more than N days ago)
      try {
        const cutoffDays = this.executionRetentionDays;
        const res = await sql`
        DELETE FROM operation_executions
        WHERE status IN ('committed', 'failed')
          AND completed_at IS NOT NULL
          AND completed_at < NOW() - MAKE_INTERVAL(days => ${cutoffDays})
      `.execute(this.db);
        const count = Number(res.numAffectedRows || 0);
        results.oldExecutionsCleaned = count;
        if (count > 0) this.logger.log(`Cleaned ${count} old operation_executions (>${cutoffDays} days).`);
      } catch (err) {
        this.logger.warn('Failed to cleanup old operation_executions', err);
      }

      // 2b. Compact oversized legacy response_payload (>64 KiB) on committed rows past the 24h replay window.
      // Preserves idempotency_key, request_hash, status, and document_id for the full retention window.
      try {
        const compactHours = this.executionPayloadCompactHours;
        const res = await sql`
        UPDATE operation_executions
        SET response_payload = json_build_object(
              'ok', true,
              'documentId', document_id,
              '_idempotencyPayloadTruncated', true,
              '_compactedByMaintenance', true
            )::text,
            updated_at = NOW()
        WHERE status = 'committed'
          AND response_payload IS NOT NULL
          AND octet_length(response_payload) > ${IDEMPOTENCY_MAX_RESPONSE_PAYLOAD_BYTES}
          AND COALESCE(completed_at, updated_at) < NOW() - MAKE_INTERVAL(hours => ${compactHours})
      `.execute(this.db);
        const count = Number(res.numAffectedRows || 0);
        results.oversizedExecutionPayloadsCompacted = count;
        if (count > 0) {
          this.logger.log(
            `Compacted ${count} oversized operation_executions payloads (>${IDEMPOTENCY_MAX_RESPONSE_PAYLOAD_BYTES}B, >${compactHours}h).`,
          );
        }
      } catch (err) {
        this.logger.warn('Failed to compact oversized operation_executions payloads', err);
      }

      // 3. Cleanup stale rate-limit rows
      try {
        const res = await sql`
        DELETE FROM auth_rate_limits
        WHERE reset_at < NOW() - INTERVAL '1 hour'
      `.execute(this.db);
        const count = Number(res.numAffectedRows || 0);
        results.staleRateLimitsCleaned = count;
        if (count > 0) this.logger.log(`Cleaned ${count} stale rate-limit rows.`);
      } catch (err) {
        this.logger.warn('Failed to cleanup stale rate-limit rows', err);
      }

      // 4. Cleanup stale abandoned carts (>30 days old and unrecovered)
      try {
        const res = await sql`
        DELETE FROM storefront_abandoned_carts
        WHERE created_at < NOW() - INTERVAL '30 days'
          AND recovered = false
      `.execute(this.db);
        const count = Number(res.numAffectedRows || 0);
        results.staleAbandonedCartsCleaned = count;
        if (count > 0) this.logger.log(`Cleaned ${count} stale abandoned carts (>30 days).`);
      } catch (err) {
        this.logger.warn('Failed to cleanup stale abandoned carts', err);
      }

      // 5. Cleanup expired online order reservations (24h for COD, 30m for card/online)
      try {
        const nowMs = Date.now();
        const onlineCutoff = new Date(nowMs - 30 * 60 * 1000);
        const expiredOrders = await this.db
          .selectFrom('online_orders')
          .select([
            'id',
            'tenant_id',
            'order_number',
            'payment_method',
            'stock_reserved',
            'stock_reserved_at',
            'created_at',
            'items_json',
            'coupon_code',
            'reserved_branch_id',
            'reserved_location_id',
            'branch_id',
            'account_id',
          ])
          // INV-SF-REAPER-UNRESERVED-EXPIRY: no stock_reserved filter — the
          // same blind spot as the storefront reaper: placement stores
          // stock_reserved = false when "allow ordering without stock" is ON,
          // so requiring a reservation hid every such order from this sweeper.
          .where('status', '=', 'pending')
          .where('payment_status', '!=', 'paid')
          .where('sale_id', 'is', null)
          // D-SF-12: the engine falls back to created_at when stock_reserved_at is NULL —
          // the selector must do the same, or NULL-timestamp rows can never be reaped.
          .where(sql<boolean>`COALESCE(stock_reserved_at, created_at) < ${onlineCutoff}`)
          .orderBy(sql`COALESCE(stock_reserved_at, created_at)`, 'asc')
          .limit(50)
          .execute();

        let reapedCount = 0;
        for (const ord of expiredOrders) {
          // Enforce 24h window for Cash-on-Delivery, 30m for online/card payments
          const timeoutMs = ord.payment_method === 'cod' ? 24 * 60 * 60 * 1000 : 30 * 60 * 1000;
          const currentCutoff = new Date(nowMs - timeoutMs);
          // D-SF-12: fall back to created_at like the engine does, or a NULL
          // stock_reserved_at row skips the check here but can never be selected above.
          const reservedAt = ord.stock_reserved_at || ord.created_at;
          if (reservedAt && new Date(reservedAt).getTime() > currentCutoff.getTime()) {
            continue; // Order was refreshed or is COD within 24h window
          }

          try {
            await this.db.transaction().execute(async (trx) => {
              const locked = await trx
                .updateTable('online_orders')
                .set({
                  stock_reserved: false,
                  status: 'cancelled',
                  payment_status: 'failed',
                  customer_notes: sql`CONCAT(COALESCE(customer_notes, ''), ' [تم إلغاء الطلب تلقائياً لانتهاء مهلة حجز المخزون والسداد]')`,
                  updated_at: new Date(),
                })
                .where('id', '=', ord.id)
                .where(sql<boolean>`tenant_id = ${ord.tenant_id}`)
                // INV-SF-REAPER-UNRESERVED-EXPIRY: no stock_reserved filter —
                // see the candidate select above.
                .where('status', '=', 'pending')
                .where('payment_status', '!=', 'paid')
                .where('sale_id', 'is', null)
                .where(sql<boolean>`COALESCE(stock_reserved_at, created_at) <= ${currentCutoff}`)
                .executeTakeFirst();

              if (Number(locked?.numUpdatedRows || 0) === 0) return;

              let items: any[] = [];
              try {
                items = typeof ord.items_json === 'string' ? JSON.parse(ord.items_json) : ord.items_json;
              } catch {}
              // INV-SF-REAPER-UNRESERVED-EXPIRY: release stock ONLY when the
              // order actually reserved it — an unreserved order holds
              // nothing to release.
              if (ord.stock_reserved && Array.isArray(items) && items.length > 0) {
                const releaseItems = items
                  .map((it) => ({
                    productId: Number(it.productId ?? it.id),
                    qty: Number(it.quantity ?? it.qty ?? 1),
                  }))
                  .filter((it) => it.productId > 0 && it.qty > 0);

                if (releaseItems.length > 0) {
                  const { releaseLocationStock } = await import('../../common/utils/location-stock-ledger');
                  await releaseLocationStock(trx, {
                    tenantId: ord.tenant_id,
                    accountId: ord.account_id,
                    branchId: ord.reserved_branch_id ?? ord.branch_id,
                    locationId: ord.reserved_location_id,
                    items: releaseItems,
                  });
                }
              }

              if (ord.coupon_code) {
                await trx
                  .updateTable('storefront_coupons')
                  .set({ times_used: sql`GREATEST(times_used - 1, 0)`, updated_at: new Date() })
                  .where(sql<boolean>`tenant_id = ${ord.tenant_id}`)
                  .where('code', '=', String(ord.coupon_code).toUpperCase())
                  .execute();
              }
              reapedCount++;
            });
          } catch (err) {
            // D-SF-12: a per-order failure must name the order + error — an
            // empty catch here used to swallow it and retry forever in silence.
            this.logger.warn(`Failed to reap expired online order ${ord.order_number}`, err);
          }
        }
        results.expiredReservationsReaped = reapedCount;
        if (reapedCount > 0) this.logger.log(`Reaped ${reapedCount} expired online order reservations.`);
      } catch (err) {
        this.logger.warn('Failed to reap expired online order reservations', err);
      }

      const durationMs = Date.now() - startTime;
      results.durationMs = durationMs;
      DatabaseMaintenanceService._lastResults = {
        ...results,
        type: 'fast_cleanup',
        completedAt: new Date().toISOString(),
      };

      return results;
    });
  }

  /**
   * Full database maintenance & optimization (VACUUM ANALYZE + Deep Cleanup).
   * Intended to be triggered manually from the UI or periodically.
   */
  async runFullOptimization(): Promise<Record<string, unknown>> {
    return runWithoutTenantScope('cron:db-maintenance:full-optimization', async () => {
      const startTime = Date.now();
      this.logger.log('Starting full database optimization & VACUUM...');

      const results = await this.runFastCleanup();

      // Cleanup very old audit logs (beyond retention period)
      try {
        const cutoffDays = this.auditRetentionDays;
        const res = await sql`
        DELETE FROM audit_logs
        WHERE created_at < NOW() - MAKE_INTERVAL(days => ${cutoffDays})
      `.execute(this.db);
        const count = Number(res.numAffectedRows || 0);
        results.oldAuditLogsCleaned = count;
        if (count > 0) this.logger.log(`Cleaned ${count} old audit_logs (>${cutoffDays} days).`);
      } catch (err) {
        this.logger.warn('Failed to cleanup old audit_logs', err);
      }

      // VACUUM ANALYZE on high-churn tables to reclaim space and rebuild index statistics
      const tablesToVacuum = [
        'sessions',
        'operation_executions',
        'auth_rate_limits',
        'audit_logs',
        'products',
        'sales',
        'sale_items',
        'customers',
        'suppliers',
        'customer_ledger',
        'supplier_ledger',
        'location_products',
        'online_orders',
        'storefront_abandoned_carts',
      ];

      let vacuumedCount = 0;
      for (const table of tablesToVacuum) {
        try {
          await sql.raw(`VACUUM ANALYZE ${table}`).execute(this.db);
          vacuumedCount++;
        } catch (err) {
          this.logger.warn(`VACUUM ANALYZE ${table} skipped: ${(err as Error).message}`);
        }
      }
      results.tablesVacuumed = vacuumedCount;
      this.logger.log(`VACUUM ANALYZE completed on ${vacuumedCount}/${tablesToVacuum.length} tables.`);

      const durationMs = Date.now() - startTime;
      results.durationMs = durationMs;
      this.logger.log(`Full optimization completed in ${(durationMs / 1000).toFixed(1)}s.`);

      DatabaseMaintenanceService._lastResults = {
        ...results,
        type: 'full_optimization',
        completedAt: new Date().toISOString(),
      };

      return results;
    });
  }

  /** Last maintenance results (accessible by the health controller) */
  static _lastResults: Record<string, unknown> | null = null;

  getLastResults(): Record<string, unknown> | null {
    return DatabaseMaintenanceService._lastResults;
  }
}
