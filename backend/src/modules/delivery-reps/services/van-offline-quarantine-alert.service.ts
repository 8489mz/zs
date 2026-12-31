import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Kysely } from '../../../database/kysely';
import { KYSELY_DB } from '../../../database/database.constants';
import { Database } from '../../../database/database.types';
import { TelegramAlertsService } from '../../../core/alerts/telegram-alerts.service';
import { escapeHtml } from '../../../common/utils/escape-html';
import type { ReportOfflineQuarantineDto } from '../dto/van-driver-field.dto';

export interface QuarantineDriverIdentity {
  tenantId: string;
  accountId?: string;
  repId: number;
  name?: string;
}

export interface ReportOfflineQuarantineResult {
  ok: true;
  notified: boolean;
  deduplicated: boolean;
}

const OPERATION_LABELS: Record<ReportOfflineQuarantineDto['operationType'], string> = {
  sale: 'فاتورة بيع ميدانية',
  collection: 'تحصيل نقدي من عميل',
  return: 'مرتجع ميداني',
  load_requisition: 'إذن تحميل بضاعة',
};

@Injectable()
export class VanOfflineQuarantineAlertService {
  // 24h, not 1h: a quarantined item stays quarantined until a human
  // resolves it, and every retry re-reports it — hourly repeats
  // (2026-12-29 18:58 + 2026-12-30 04:40, same collection) train
  // everyone to ignore the alert. Once a day until resolved.
  static readonly DEDUP_TTL_MS = 24 * 60 * 60 * 1000;
  static readonly MAX_CACHE_ENTRIES = 2000;

  private readonly logger = new Logger(VanOfflineQuarantineAlertService.name);
  private readonly sentAtByKey = new Map<string, number>();

  constructor(
    @Optional() private readonly telegramAlerts?: TelegramAlertsService,
    @Optional() @Inject(KYSELY_DB) private readonly db?: Kysely<Database>,
  ) {}

  private async persistOpenQuarantineRow(
    driver: QuarantineDriverIdentity,
    dto: ReportOfflineQuarantineDto,
    rawReason: string,
    now: number,
    dedupTtlMs: number,
  ): Promise<{ recentlyAlertedInDb: boolean; dbAlertedAtMs: number | null }> {
    if (!this.db) return { recentlyAlertedInDb: false, dbAlertedAtMs: null };
    const anyDb = this.db as any;
    const tenantId = String(driver.tenantId || '').trim();
    const clientTxId = String(dto.clientTxId || '').trim();
    if (!tenantId || !clientTxId) return { recentlyAlertedInDb: false, dbAlertedAtMs: null };
    try {
      const existing = await anyDb
        .selectFrom('van_quarantine_resolutions')
        .select(['id', 'status', 'created_at'])
        .where('tenant_id', '=', tenantId)
        .where('client_tx_id', '=', clientTxId)
        .executeTakeFirst();
      const amountNum = Number(dto.amount);
      const safeAmount = Number.isFinite(amountNum) && amountNum >= 0 ? amountNum : 0;
      const customerId = dto.customerId && Number(dto.customerId) > 0 ? Number(dto.customerId) : null;
      if (existing) {
        if (existing.status !== 'quarantined_open') {
          return { recentlyAlertedInDb: true, dbAlertedAtMs: null };
        }
        const prevTs = existing.created_at ? new Date(existing.created_at).getTime() : NaN;
        const recentlyAlertedInDb = Number.isFinite(prevTs) && now - prevTs < dedupTtlMs;
        await anyDb
          .updateTable('van_quarantine_resolutions')
          .set({
            reason: rawReason,
            offline_doc_no: dto.docNo ? String(dto.docNo).trim().slice(0, 128) : null,
            amount: safeAmount,
            customer_id: customerId,
            ...(recentlyAlertedInDb ? {} : { created_at: new Date(now) }),
          })
          .where('tenant_id', '=', tenantId)
          .where('id', '=', existing.id)
          .execute();
        return { recentlyAlertedInDb, dbAlertedAtMs: Number.isFinite(prevTs) ? prevTs : null };
      }
      await anyDb
        .insertInto('van_quarantine_resolutions')
        .values({
          tenant_id: tenantId,
          account_id: driver.accountId || null,
          client_tx_id: clientTxId,
          offline_doc_no: dto.docNo ? String(dto.docNo).trim().slice(0, 128) : null,
          rep_id: driver.repId,
          customer_id: customerId,
          amount: safeAmount,
          payment_channel: dto.operationType,
          resolution: 'quarantined_open',
          matched_payment_id: null,
          matched_receipt_no: null,
          reason: rawReason,
          authorized_by_id: null,
          authorized_by_name: driver.name ? String(driver.name).trim().slice(0, 120) : null,
          status: 'quarantined_open',
          created_at: new Date(now),
        })
        .onConflict((oc: any) => oc.columns(['tenant_id', 'client_tx_id']).doNothing())
        .execute();
      return { recentlyAlertedInDb: false, dbAlertedAtMs: null };
    } catch {
      // Non-blocking: admin visibility persistence must never fail the alert path.
      return { recentlyAlertedInDb: false, dbAlertedAtMs: null };
    }
  }

  private pruneCache(now: number, dedupTtlMs: number): void {
    for (const [key, ts] of this.sentAtByKey.entries()) {
      if (now - ts >= dedupTtlMs) {
        this.sentAtByKey.delete(key);
      }
    }
    while (this.sentAtByKey.size >= VanOfflineQuarantineAlertService.MAX_CACHE_ENTRIES) {
      const oldestKey = this.sentAtByKey.keys().next().value;
      if (oldestKey === undefined) break;
      this.sentAtByKey.delete(oldestKey);
    }
  }

  async reportQuarantine(
    driver: QuarantineDriverIdentity,
    dto: ReportOfflineQuarantineDto,
    options?: { now?: number; dedupTtlMs?: number },
  ): Promise<ReportOfflineQuarantineResult> {
    const now = options?.now ?? Date.now();
    const dedupTtlMs = options?.dedupTtlMs ?? VanOfflineQuarantineAlertService.DEDUP_TTL_MS;
    const tenantId = String(driver.tenantId || '').trim();
    const clientTxId = String(dto.clientTxId || '').trim();
    const dedupKey = `${tenantId}::${clientTxId}`;

    const rawReason = String(dto.errorMessage || 'تعذر ترحيل العملية الأوفلاين')
      .trim()
      .slice(0, 240);
    const { recentlyAlertedInDb, dbAlertedAtMs } = await this.persistOpenQuarantineRow(
      driver,
      dto,
      rawReason,
      now,
      dedupTtlMs,
    );

    const lastSentAt = this.sentAtByKey.get(dedupKey);
    if (recentlyAlertedInDb || (lastSentAt !== undefined && now - lastSentAt < dedupTtlMs)) {
      if (recentlyAlertedInDb && lastSentAt === undefined && dbAlertedAtMs !== null) {
        this.sentAtByKey.set(dedupKey, dbAlertedAtMs);
      }
      return { ok: true, notified: false, deduplicated: true };
    }

    this.pruneCache(now, dedupTtlMs);
    this.sentAtByKey.set(dedupKey, now);

    const opLabel = OPERATION_LABELS[dto.operationType] || dto.operationType;
    const safeReason = escapeHtml(rawReason);
    const safeDocNo = dto.docNo ? escapeHtml(String(dto.docNo).trim().slice(0, 128)) : '';
    const safeRepName = escapeHtml(
      String(driver.name || 'غير محدد')
        .trim()
        .slice(0, 120),
    );
    const safeTenant = escapeHtml(tenantId);
    const safeTxId = escapeHtml(clientTxId);

    this.logger.warn(
      `[VanQuarantine] tenant=${tenantId} rep=${driver.repId} tx=${clientTxId} type=${dto.operationType} status=${dto.httpStatus ?? 'n/a'} reason=${rawReason}`,
    );

    if (!this.telegramAlerts) {
      return { ok: true, notified: false, deduplicated: false };
    }

    const lines = [
      `المنشأة: <code>${safeTenant}</code>`,
      `المندوب: ${safeRepName} (#${driver.repId})`,
      `العملية: ${escapeHtml(opLabel)} (<code>${escapeHtml(dto.operationType)}</code>)`,
      `معرّف العملية: <code>${safeTxId}</code>`,
      ...(safeDocNo ? [`رقم المستند: <code>${safeDocNo}</code>`] : []),
      `سبب الحجر: ${safeReason}`,
    ];

    try {
      await this.telegramAlerts.sendIncidentAlert(
        'حجر عملية أوفلاين متعثرة في الفان (Quarantine)',
        lines.join('\n'),
        'warning',
        {
          tenantId: safeTenant,
          repId: driver.repId,
          clientTxId: safeTxId,
          operationType: dto.operationType,
          docNo: safeDocNo || null,
          httpStatus: dto.httpStatus ?? null,
          attempts: dto.attempts ?? null,
          quarantineReason: dto.quarantineReason ?? null,
        },
      );
      return { ok: true, notified: true, deduplicated: false };
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.logger.warn(`[VanQuarantine] Telegram notification skipped/failed: ${errMsg}`);
      return { ok: true, notified: false, deduplicated: false };
    }
  }
}
