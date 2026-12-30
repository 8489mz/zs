import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { KYSELY_DB } from '../../../database/database.constants';
import { Kysely, sql } from '../../../database/kysely';
import { Database } from '../../../database/database.types';
import { isDesktopRuntimeMode } from '../../../config/app-mode';
import { escapeHtml } from '../../../common/utils/escape-html';
import { TelegramAlertsService } from '../../../core/alerts/telegram-alerts.service';
import { AccountingIntegrityService } from './accounting-integrity.service';
import { roundMoney } from '../../../common/utils/money-minor-units.engine';

export interface TenantIntegrityFinding {
  tenantId: string;
  tenantLabel: string;
  kind: 'drift' | 'error';
  failingChecks: Array<{ code: string; count: number; details?: string[] }>;
  errorMessage?: string;
}

export interface IntegrityGuardianTickResult {
  status: 'completed' | 'skipped_before_hour' | 'skipped_running' | 'skipped_locked' | 'skipped_already_ran';
  dateUtc: string;
  checkedTenants: number;
  failedTenants: number;
  errorTenants: number;
  alertSent: boolean;
  findings: TenantIntegrityFinding[];
}

/**
 * Nightly sequential accounting integrity guardian.
 *
 * Runs once per UTC day after `INTEGRITY_GUARD_UTC_HOUR` (default 02:00 UTC,
 * safely before the 03:00 UTC daily backup and 04:15 UTC restore drill).
 * Uses a PostgreSQL session advisory lock on a dedicated connection plus a
 * persisted UTC date marker in `settings` to prevent duplicate runs, scans
 * active tenants strictly sequentially through `AccountingIntegrityService`,
 * stays completely silent when every tenant passes, and sends a single
 * non-blocking Telegram alert only when drift or scan errors are detected.
 */
@Injectable()
export class AccountingIntegritySchedulerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AccountingIntegritySchedulerService.name);
  private startupTimer: NodeJS.Timeout | null = null;
  private intervalTimer: NodeJS.Timeout | null = null;
  private isRunning = false;

  static readonly SYSTEM_TENANT_ID = '__system__';
  static readonly LAST_RUN_SETTING_KEY = 'accounting_integrity_last_run_utc_date';
  static readonly ADVISORY_LOCK_KEY = 'zsystems:accounting_integrity_nightly_guard';
  static readonly DEFAULT_TARGET_UTC_HOUR = 2;
  private static readonly STARTUP_DELAY_MS = 60_000;
  private static readonly CHECK_INTERVAL_MS = 15 * 60 * 1000;
  private static readonly MAX_ALERT_TENANTS = 20;

  constructor(
    @Inject(KYSELY_DB) private readonly db: Kysely<Database>,
    private readonly accountingIntegrityService: AccountingIntegrityService,
    @Optional() private readonly telegramAlerts?: TelegramAlertsService,
  ) {}

  onModuleInit(): void {
    if (!this.isSchedulerEnabled()) {
      return;
    }

    this.logger.log(
      `Starting Nightly Accounting Integrity Guardian (daily after ${String(this.resolveTargetUtcHour()).padStart(2, '0')}:00 UTC)...`,
    );

    this.startupTimer = setTimeout(() => {
      this.tick().catch((err) => {
        this.logger.warn(
          `Initial nightly accounting integrity tick failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }, AccountingIntegritySchedulerService.STARTUP_DELAY_MS);
    if (typeof this.startupTimer?.unref === 'function') {
      this.startupTimer.unref();
    }

    this.intervalTimer = setInterval(() => {
      this.tick().catch((err) => {
        this.logger.warn(
          `Periodic nightly accounting integrity tick failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }, AccountingIntegritySchedulerService.CHECK_INTERVAL_MS);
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

  isSchedulerEnabled(): boolean {
    if (process.env.NODE_ENV === 'test') return false;
    if (process.env.DISABLE_SCHEDULERS === 'true') return false;
    if (process.env.ACCOUNTING_INTEGRITY_GUARD_ENABLED === 'false') return false;
    if (process.env.IS_ELECTRON === 'true') return false;
    if (process.env.ELECTRON_RUNTIME_MODE === 'lan_client') return false;
    if (isDesktopRuntimeMode(process.env.APP_MODE)) return false;
    return true;
  }

  resolveTargetUtcHour(): number {
    const raw = process.env.INTEGRITY_GUARD_UTC_HOUR;
    if (raw === undefined || raw.trim() === '') {
      return AccountingIntegritySchedulerService.DEFAULT_TARGET_UTC_HOUR;
    }
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 23) {
      return parsed;
    }
    return AccountingIntegritySchedulerService.DEFAULT_TARGET_UTC_HOUR;
  }

  async tick(options?: { now?: Date; force?: boolean }): Promise<IntegrityGuardianTickResult> {
    const now = options?.now ?? new Date();
    const dateUtc = now.toISOString().substring(0, 10);
    const targetUtcHour = this.resolveTargetUtcHour();

    if (!options?.force && now.getUTCHours() < targetUtcHour) {
      return {
        status: 'skipped_before_hour',
        dateUtc,
        checkedTenants: 0,
        failedTenants: 0,
        errorTenants: 0,
        alertSent: false,
        findings: [],
      };
    }

    if (this.isRunning) {
      return {
        status: 'skipped_running',
        dateUtc,
        checkedTenants: 0,
        failedTenants: 0,
        errorTenants: 0,
        alertSent: false,
        findings: [],
      };
    }

    this.isRunning = true;
    try {
      return await this.db.connection().execute(async (conn) => {
        const lockResult = await sql<{ locked: boolean }>`
          SELECT pg_try_advisory_lock(hashtext(${AccountingIntegritySchedulerService.ADVISORY_LOCK_KEY})) AS locked
        `.execute(conn);

        if (!lockResult.rows[0]?.locked) {
          this.logger.debug('Nightly accounting integrity check skipped: advisory lock held by another worker.');
          return {
            status: 'skipped_locked' as const,
            dateUtc,
            checkedTenants: 0,
            failedTenants: 0,
            errorTenants: 0,
            alertSent: false,
            findings: [],
          };
        }

        try {
          const lastRun = await conn
            .selectFrom('settings')
            .select(['value'])
            .where('tenant_id', '=', AccountingIntegritySchedulerService.SYSTEM_TENANT_ID)
            .where('key', '=', AccountingIntegritySchedulerService.LAST_RUN_SETTING_KEY)
            .executeTakeFirst();

          if (!options?.force && lastRun?.value === dateUtc) {
            return {
              status: 'skipped_already_ran' as const,
              dateUtc,
              checkedTenants: 0,
              failedTenants: 0,
              errorTenants: 0,
              alertSent: false,
              findings: [],
            };
          }

          const activeTenants = await conn
            .selectFrom('tenants')
            .select(['id', 'slug', 'business_name', 'status'])
            .where('status', 'in', ['active', 'trial'])
            .orderBy('id', 'asc')
            .execute();

          const findings: TenantIntegrityFinding[] = [];
          let failedTenants = 0;
          let errorTenants = 0;

          // Strictly sequential scan (`for ... of` + `await`): never spawn parallel full-ledger scans.
          for (const tenant of activeTenants) {
            const tenantId = String(tenant.id);
            const tenantLabel = String(tenant.business_name || tenant.slug || tenantId).trim() || tenantId;
            try {
              const report = await this.accountingIntegrityService.runForTenant(tenantId, conn);
              if (!report.passed) {
                failedTenants += 1;
                const failingChecks = report.checks
                  .filter((check) => Number(check.count) > 0)
                  .map((check) => ({
                    code: String(check.code),
                    count: Number(check.count),
                    // Name the account + amount behind the count —
                    // a bare TREASURY_GL_RECONCILIATION=1 (Emad,
                    // 2026-12-27) forced a manual hunt for which
                    // account drifted and by how much.
                    details: (check.samples || [])
                      .map((sample) => this.summarizeCheckSample(sample))
                      .filter((detail): detail is string => Boolean(detail))
                      .slice(0, 5),
                  }));
                findings.push({
                  tenantId,
                  tenantLabel,
                  kind: 'drift',
                  failingChecks,
                });
              }
            } catch (error) {
              errorTenants += 1;
              const rawMessage = error instanceof Error ? error.message : String(error);
              findings.push({
                tenantId,
                tenantLabel,
                kind: 'error',
                failingChecks: [],
                errorMessage: this.sanitizeMessage(rawMessage),
              });
              this.logger.error(`Nightly accounting integrity check failed for tenant "${tenantId}": ${rawMessage}`);
            }
          }

          await conn
            .insertInto('settings')
            .values({
              tenant_id: AccountingIntegritySchedulerService.SYSTEM_TENANT_ID,
              account_id: AccountingIntegritySchedulerService.SYSTEM_TENANT_ID,
              key: AccountingIntegritySchedulerService.LAST_RUN_SETTING_KEY,
              value: dateUtc,
            })
            .onConflict((oc) =>
              oc.columns(['tenant_id', 'key'] as never).doUpdateSet({
                value: dateUtc,
              }),
            )
            .execute();

          let alertSent = false;
          if (findings.length === 0) {
            this.logger.log(
              `Nightly accounting integrity check (${dateUtc}): ${activeTenants.length} active tenant(s) verified — all passed.`,
            );
          } else {
            this.logger.warn(
              `Nightly accounting integrity check (${dateUtc}): ${activeTenants.length} checked, ${failedTenants} drift, ${errorTenants} error(s).`,
            );
            alertSent = this.notifyIntegrityIssuesNonBlocking(dateUtc, activeTenants.length, findings);
          }

          return {
            status: 'completed' as const,
            dateUtc,
            checkedTenants: activeTenants.length,
            failedTenants,
            errorTenants,
            alertSent,
            findings,
          };
        } finally {
          await sql`
            SELECT pg_advisory_unlock(hashtext(${AccountingIntegritySchedulerService.ADVISORY_LOCK_KEY}))
          `
            .execute(conn)
            .catch(() => undefined);
        }
      });
    } finally {
      this.isRunning = false;
    }
  }

  /** `treasury_subledger_vs_gl:1120` + drift -500 -> `حساب 1120، انحراف -500`. */
  private summarizeCheckSample(sample: Record<string, unknown>): string | null {
    // INVENTORY_GL_VALUATION sample shape (2026-12-30 live alert):
    // stock_value/gl_value only, so the alert was a bare
    // INVENTORY_GL_VALUATION=1 with no amount to judge by.
    if (sample.stock_value != null && sample.gl_value != null) {
      const stock = Number(sample.stock_value);
      const gl = Number(sample.gl_value);
      if (Number.isFinite(stock) && Number.isFinite(gl)) {
        const diff = roundMoney(stock - gl, 2);
        return `مخزون ${stock}، دفتري ${gl}، فرق ${diff}`;
      }
    }
    const scope = String(sample.scope || '').trim();
    const driftRaw = sample.drift ?? sample.amount ?? sample.difference;
    const drift = driftRaw == null ? null : Number(driftRaw);
    const account = scope.includes(':') ? scope.split(':').pop()?.trim() : '';
    const parts: string[] = [];
    if (account) parts.push(`حساب ${account}`);
    else if (scope) parts.push(scope);
    if (drift != null && Number.isFinite(drift)) parts.push(`انحراف ${drift}`);
    return parts.length ? parts.join('، ') : null;
  }

  private sanitizeMessage(raw: string): string {
    return String(raw || 'Unknown error')
      .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
      .replace(/\b\d{8,10}:[A-Za-z0-9_-]{30,}\b/g, '[REDACTED_TOKEN]')
      .replace(/postgres(?:ql)?:\/\/[^\s]+/gi, 'postgresql://[REDACTED]')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 200);
  }

  private notifyIntegrityIssuesNonBlocking(
    dateUtc: string,
    checkedTenants: number,
    findings: TenantIntegrityFinding[],
  ): boolean {
    if (!this.telegramAlerts) return false;
    try {
      const visible = findings.slice(0, AccountingIntegritySchedulerService.MAX_ALERT_TENANTS);
      const remaining = findings.length - visible.length;
      const driftCount = findings.filter((item) => item.kind === 'drift').length;
      const errorCount = findings.filter((item) => item.kind === 'error').length;

      const lines = [
        `التاريخ (UTC): <code>${escapeHtml(dateUtc)}</code>`,
        `المنشآت المفحوصة: <b>${checkedTenants}</b> | انحرافات: <b>${driftCount}</b> | أخطاء فحص: <b>${errorCount}</b>`,
        '',
      ];

      for (const item of visible) {
        const label = `<b>${escapeHtml(item.tenantLabel)}</b> (<code>${escapeHtml(item.tenantId)}</code>)`;
        if (item.kind === 'drift') {
          const checkSummary = item.failingChecks
            .map((check) => {
              const detail = check.details?.length ? ` (${check.details.map(escapeHtml).join('؛ ')})` : '';
              return `<code>${escapeHtml(check.code)}</code>=${check.count}${detail}`;
            })
            .join('، ');
          lines.push(`• ${label}: ${checkSummary || '<code>FAILED</code>'}`);
        } else {
          lines.push(`• ${label}: خطأ فحص — <code>${escapeHtml(item.errorMessage || 'Unknown error')}</code>`);
        }
      }

      if (remaining > 0) {
        lines.push(`... و<b>${remaining}</b> منشأة إضافية بها ملاحظات.`);
      }

      const title = `تنبيه الحارس المحاسبي الليلي (${escapeHtml(dateUtc)})`;
      const metadata: Record<string, unknown> = {
        dateUtc: escapeHtml(dateUtc),
        checkedTenants,
        driftCount,
        errorCount,
        findings: visible.slice(0, 10).map((item) => ({
          tenantId: escapeHtml(item.tenantId),
          kind: item.kind,
          checks: item.failingChecks.map(
            (check) =>
              `${escapeHtml(check.code)}:${check.count}${check.details?.length ? ` (${check.details.map(escapeHtml).join('; ')})` : ''}`,
          ),
          ...(item.errorMessage ? { error: escapeHtml(item.errorMessage) } : {}),
        })),
      };

      const pending = this.telegramAlerts.sendIncidentAlert(title, lines.join('\n'), 'critical', metadata);
      void Promise.resolve(pending).catch(() => undefined);
      return true;
    } catch {
      return false;
    }
  }
}
