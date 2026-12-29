import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { isCloudOnlySchedulerEligible } from '../../config/scheduler-eligibility';
import { SystemErrorIncidentService } from './system-error-incident.service';

const RETRY_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
const DIGEST_INTERVAL_MS = 4 * 60 * 60 * 1000; // 4 hours
const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 hours

/**
 * Cloud-SaaS-only worker that:
 *  1. Retries pending system error Telegram notifications every 5 minutes
 *     (outbox recovery if Telegram was temporarily unreachable).
 *  2. Sends a consolidated 4-hour digest for suppressed repeat occurrences
 *     (strictly silent when 0 suppressed occurrences exist).
 *  3. Enforces 90-day issue retention and 14-day Electron receipt retention.
 */
@Injectable()
export class SystemErrorDigestSchedulerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SystemErrorDigestSchedulerService.name);
  private retryTimer: NodeJS.Timeout | null = null;
  private lastDigestAt = 0;
  private lastPruneAt = 0;
  private isTickRunning = false;

  constructor(private readonly incidentService: SystemErrorIncidentService) {}

  onModuleInit(): void {
    if (process.env.NODE_ENV === 'test' || process.env.DISABLE_SCHEDULERS === 'true') return;
    if (!isCloudOnlySchedulerEligible('system-error-digest-worker')) return;

    this.lastDigestAt = Date.now();
    this.lastPruneAt = Date.now();
    this.logger.log('Starting System Error Telemetry retry/digest worker (Cloud SaaS only)...');

    this.retryTimer = setInterval(() => {
      void this.tick();
    }, RETRY_INTERVAL_MS);
    if (typeof this.retryTimer.unref === 'function') {
      this.retryTimer.unref();
    }
  }

  onModuleDestroy(): void {
    if (this.retryTimer) {
      clearInterval(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private async tick(): Promise<void> {
    if (this.isTickRunning) return;
    this.isTickRunning = true;
    try {
      await this.incidentService.processPendingRetries();

      const now = Date.now();
      if (now - this.lastDigestAt >= DIGEST_INTERVAL_MS) {
        this.lastDigestAt = now;
        await this.incidentService.sendSuppressedDigest();
      }
      if (now - this.lastPruneAt >= PRUNE_INTERVAL_MS) {
        this.lastPruneAt = now;
        await this.incidentService.pruneOldRecords();
      }
    } catch (err) {
      this.logger.warn(`System error digest tick failed: ${(err as Error)?.message || err}`);
    } finally {
      this.isTickRunning = false;
    }
  }
}
