import * as crypto from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { KYSELY_DB } from '../../../database/database.constants';
import { Kysely, sql } from '../../../database/kysely';
import { Database } from '../../../database/database.types';
import { TransactionHelper } from '../../../database/helpers/transaction.helper';
import { AuditService } from '../../../core/audit/audit.service';
import type { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../../core/auth/utils/tenant-boundary';
import { AppError } from '../../../common/errors/app-error';
import {
  DEFAULT_OWNER_ALERT_SETTINGS,
  detectTamperChanges,
  type OwnerAlertSettingsModel,
} from '../engines/owner-alert-rules.engine';
import {
  detectRecipientPrefTamper,
  filterOwnerRecipients,
  isLockedAlertType,
  normalizePrefs,
  normalizeRecipientRole,
  RECIPIENT_ROLE_LABELS_AR,
  sanitizePrefsPayload,
} from '../engines/owner-alert-prefs.engine';
import {
  formatSecurityTamperAlert,
  formatTestAlert,
  type FormatAlertContext,
} from '../engines/owner-alert-formatter.engine';
import type {
  CreateOwnerAlertLinkTokenDto,
  SendOwnerAlertTestDto,
  UpdateOwnerAlertRecipientPrefsDto,
  UpdateOwnerAlertRecipientRoleDto,
  UpdateOwnerAlertSettingsDto,
} from '../dto/owner-alerts.dto';
import { OwnerAlertSettingsCacheService, parseSettingsRow } from './owner-alert-settings-cache.service';
import { OwnerAlertEmitterService } from './owner-alert-emitter.service';
import { OwnerAlertTelegramClientService } from './owner-alert-telegram-client.service';

export interface PosBlockingGatesSnapshot {
  posMaxDiscountThresholdEnabled: boolean;
  posMaxDiscountThresholdType: 'percentage' | 'fixed';
  posMaxDiscountThresholdValue: number;
  posLargeCashRefundThreshold: number;
}

const LINK_TOKEN_TTL_MS = 10 * 60 * 1000;

export function hashOwnerLinkToken(rawToken: string): string {
  return crypto
    .createHash('sha256')
    .update(String(rawToken || '').trim())
    .digest('hex');
}

@Injectable()
export class OwnerAlertManagementService {
  constructor(
    @Inject(KYSELY_DB) private readonly db: Kysely<Database>,
    private readonly tx: TransactionHelper,
    private readonly audit: AuditService,
    private readonly settingsCache: OwnerAlertSettingsCacheService,
    private readonly emitter: OwnerAlertEmitterService,
    private readonly telegramClient: OwnerAlertTelegramClientService,
  ) {}

  async readPosBlockingGates(
    tenantId: string,
    executor: Kysely<Database> = this.db,
  ): Promise<PosBlockingGatesSnapshot> {
    const rows = await executor
      .selectFrom('settings')
      .select(['key', 'value'])
      .where('tenant_id', '=', tenantId)
      .where('key', 'in', [
        'posMaxDiscountThresholdEnabled',
        'posMaxDiscountThresholdType',
        'posMaxDiscountThresholdValue',
        'posLargeCashRefundThreshold',
      ])
      .execute();

    const map = new Map<string, unknown>();
    for (const row of rows) {
      try {
        map.set(row.key, JSON.parse(String(row.value)));
      } catch {
        map.set(row.key, row.value);
      }
    }

    const enabledRaw = map.get('posMaxDiscountThresholdEnabled');
    const typeRaw = String(map.get('posMaxDiscountThresholdType') || 'percentage').trim();
    const discVal = Number(map.get('posMaxDiscountThresholdValue'));
    const refundVal = Number(map.get('posLargeCashRefundThreshold'));

    return {
      posMaxDiscountThresholdEnabled: enabledRaw === true || enabledRaw === 'true',
      posMaxDiscountThresholdType: typeRaw === 'fixed' ? 'fixed' : 'percentage',
      posMaxDiscountThresholdValue: Number.isFinite(discVal) && discVal >= 0 ? discVal : 0,
      posLargeCashRefundThreshold: Number.isFinite(refundVal) && refundVal >= 0 ? refundVal : 500,
    };
  }

  async getOverview(auth: AuthContext): Promise<Record<string, unknown>> {
    const scope = requireTenantScope(auth);
    const [bundle, recipients, posGates, recentLogs] = await Promise.all([
      this.settingsCache.getTenantBundle(scope.tenantId, this.db, { bypassCache: true }),
      this.db
        .selectFrom('owner_alert_recipients')
        .select([
          'id',
          'label',
          'status',
          'recipient_role',
          'telegram_chat_id',
          'telegram_username',
          'telegram_first_name',
          'linked_at',
          'revoked_at',
          'last_error',
          'notification_prefs',
          'created_at',
        ])
        .where('tenant_id', '=', scope.tenantId)
        .where('status', '!=', 'pending_link')
        .orderBy('id', 'desc')
        .limit(30)
        .execute(),
      this.readPosBlockingGates(scope.tenantId),
      this.db
        .selectFrom('owner_alert_outbox')
        .select([
          'id',
          'event_type',
          'severity',
          'telegram_chat_id',
          'status',
          'attempts',
          'last_error',
          'sent_at',
          'created_at',
        ])
        .where('tenant_id', '=', scope.tenantId)
        .orderBy('id', 'desc')
        .limit(20)
        .execute(),
    ]);

    return {
      ok: true,
      botConfigured: this.telegramClient.isBotConfigured(),
      botUsername: this.telegramClient.getBotUsername(),
      currencyCode: bundle.currencyCode,
      currencySymbol: bundle.currencySymbol,
      timeZone: bundle.timeZone,
      settings: bundle.settings,
      posBlockingGates: posGates,
      activeRecipientsCount: bundle.activeRecipients.length,
      recipients: recipients.map((r) => ({
        id: Number(r.id),
        label: r.label,
        status: r.status,
        recipientRole: normalizeRecipientRole(r.recipient_role),
        telegramChatIdMasked: r.telegram_chat_id ? `•••${String(r.telegram_chat_id).slice(-4)}` : null,
        telegramUsername: r.telegram_username,
        telegramFirstName: r.telegram_first_name,
        linkedAt: r.linked_at,
        revokedAt: r.revoked_at,
        lastError: r.last_error,
        notificationPrefs: normalizePrefs(r.notification_prefs),
        createdAt: r.created_at,
      })),
      recentDeliveries: recentLogs.map((row) => ({
        id: Number(row.id),
        eventType: row.event_type,
        severity: row.severity,
        status: row.status,
        attempts: Number(row.attempts || 0),
        lastError: row.last_error,
        sentAt: row.sent_at,
        createdAt: row.created_at,
      })),
    };
  }

  async updateSettings(payload: UpdateOwnerAlertSettingsDto, auth: AuthContext): Promise<Record<string, unknown>> {
    const scope = requireTenantScope(auth);
    const now = new Date();

    const { nextSettings, tamperChanges } = await this.tx.runInTransaction(this.db, async (trx) => {
      const bundle = await this.settingsCache.getTenantBundle(scope.tenantId, trx, { bypassCache: true });
      const before = bundle.settings;

      const merged: OwnerAlertSettingsModel = {
        ...before,
        ...(payload.enabled !== undefined ? { enabled: payload.enabled } : {}),
        ...(payload.alertOnSaleCancel !== undefined ? { alertOnSaleCancel: payload.alertOnSaleCancel } : {}),
        ...(payload.alertOnReturn !== undefined ? { alertOnReturn: payload.alertOnReturn } : {}),
        ...(payload.returnAlertThreshold !== undefined ? { returnAlertThreshold: payload.returnAlertThreshold } : {}),
        ...(payload.alertOnManualDiscount !== undefined
          ? { alertOnManualDiscount: payload.alertOnManualDiscount }
          : {}),
        ...(payload.manualDiscountAlertPct !== undefined
          ? { manualDiscountAlertPct: payload.manualDiscountAlertPct }
          : {}),
        ...(payload.alertOnBelowCost !== undefined ? { alertOnBelowCost: payload.alertOnBelowCost } : {}),
        ...(payload.alertOnNegativeStock !== undefined ? { alertOnNegativeStock: payload.alertOnNegativeStock } : {}),
        ...(payload.negativeStockAlertCost !== undefined
          ? { negativeStockAlertCost: payload.negativeStockAlertCost }
          : {}),
        ...(payload.alertOnShiftShortage !== undefined ? { alertOnShiftShortage: payload.alertOnShiftShortage } : {}),
        ...(payload.shiftShortageAlertThreshold !== undefined
          ? { shiftShortageAlertThreshold: payload.shiftShortageAlertThreshold }
          : {}),
        ...(payload.alertOnShiftCloseDigest !== undefined
          ? { alertOnShiftCloseDigest: payload.alertOnShiftCloseDigest }
          : {}),
        ...(payload.alertOnVelocity !== undefined ? { alertOnVelocity: payload.alertOnVelocity } : {}),
        ...(payload.velocityMaxCancelsPerShift !== undefined
          ? { velocityMaxCancelsPerShift: payload.velocityMaxCancelsPerShift }
          : {}),
        ...(payload.velocityMaxReturnsPerShift !== undefined
          ? { velocityMaxReturnsPerShift: payload.velocityMaxReturnsPerShift }
          : {}),
        ...(payload.velocityMaxDiscountsPerShift !== undefined
          ? { velocityMaxDiscountsPerShift: payload.velocityMaxDiscountsPerShift }
          : {}),
        ...(payload.velocityMaxPriceEditsPerShift !== undefined
          ? { velocityMaxPriceEditsPerShift: payload.velocityMaxPriceEditsPerShift }
          : {}),
        ...(payload.alertOnSaleEdit !== undefined ? { alertOnSaleEdit: payload.alertOnSaleEdit } : {}),
        ...(payload.shiftDigestVarianceOnly !== undefined
          ? { shiftDigestVarianceOnly: payload.shiftDigestVarianceOnly }
          : {}),
        ...(payload.dailyDigestEnabled !== undefined ? { dailyDigestEnabled: payload.dailyDigestEnabled } : {}),
        ...(payload.dailyDigestTime !== undefined ? { dailyDigestTime: payload.dailyDigestTime } : {}),
        ...(payload.morningBriefEnabled !== undefined ? { morningBriefEnabled: payload.morningBriefEnabled } : {}),
        ...(payload.morningBriefTime !== undefined ? { morningBriefTime: payload.morningBriefTime } : {}),
        ...(payload.weeklyPulseEnabled !== undefined ? { weeklyPulseEnabled: payload.weeklyPulseEnabled } : {}),
        ...(payload.weeklyPulseDay !== undefined ? { weeklyPulseDay: payload.weeklyPulseDay } : {}),
        ...(payload.weeklyPulseTime !== undefined ? { weeklyPulseTime: payload.weeklyPulseTime } : {}),
        ...(payload.lateShiftOpenEnabled !== undefined ? { lateShiftOpenEnabled: payload.lateShiftOpenEnabled } : {}),
        ...(payload.expectedOpenTime !== undefined ? { expectedOpenTime: payload.expectedOpenTime } : {}),
        ...(payload.lateOpenGraceMinutes !== undefined ? { lateOpenGraceMinutes: payload.lateOpenGraceMinutes } : {}),
        ...(payload.workingDays !== undefined
          ? { workingDays: Array.from(new Set(payload.workingDays)).sort((a, b) => a - b) }
          : {}),
        ...(payload.workHoursEnd !== undefined ? { workHoursEnd: payload.workHoursEnd } : {}),
        ...(payload.zeroSaleGapEnabled !== undefined ? { zeroSaleGapEnabled: payload.zeroSaleGapEnabled } : {}),
        ...(payload.zeroSaleGapMinutes !== undefined ? { zeroSaleGapMinutes: payload.zeroSaleGapMinutes } : {}),
        ...(payload.stockReplenishAlertEnabled !== undefined
          ? { stockReplenishAlertEnabled: payload.stockReplenishAlertEnabled }
          : {}),
        ...(payload.stockPurchaseAlertEnabled !== undefined
          ? { stockPurchaseAlertEnabled: payload.stockPurchaseAlertEnabled }
          : {}),
        ...(payload.stockImminentAlertEnabled !== undefined
          ? { stockImminentAlertEnabled: payload.stockImminentAlertEnabled }
          : {}),
        ...(payload.stockZeroFastAlertEnabled !== undefined
          ? { stockZeroFastAlertEnabled: payload.stockZeroFastAlertEnabled }
          : {}),
        ...(payload.stockAlertTimeAm !== undefined ? { stockAlertTimeAm: payload.stockAlertTimeAm } : {}),
        ...(payload.stockAlertTimePm !== undefined
          ? { stockAlertTimePm: payload.stockAlertTimePm ? String(payload.stockAlertTimePm).trim() : null }
          : {}),
        ...(payload.stockImminentDaysThreshold !== undefined
          ? { stockImminentDaysThreshold: payload.stockImminentDaysThreshold }
          : {}),
        ...(payload.stockTargetCoverDays !== undefined ? { stockTargetCoverDays: payload.stockTargetCoverDays } : {}),
      };

      const workingDaysStr = merged.workingDays.join(',');

      await sql`
        INSERT INTO owner_alert_settings (
          tenant_id, account_id, enabled,
          alert_on_sale_cancel, alert_on_return, return_alert_threshold,
          alert_on_manual_discount, manual_discount_alert_pct,
          alert_on_below_cost, alert_on_negative_stock, negative_stock_alert_cost,
          alert_on_shift_shortage, shift_shortage_alert_threshold,
          alert_on_shift_close_digest, alert_on_velocity,
          velocity_max_cancels_per_shift, velocity_max_returns_per_shift,
          velocity_max_discounts_per_shift, velocity_max_price_edits_per_shift,
          alert_on_sale_edit, shift_digest_variance_only,
          daily_digest_enabled, daily_digest_time,
          morning_brief_enabled, morning_brief_time,
          weekly_pulse_enabled, weekly_pulse_day, weekly_pulse_time,
          late_shift_open_enabled, expected_open_time, late_open_grace_minutes,
          working_days, work_hours_end,
          zero_sale_gap_enabled, zero_sale_gap_minutes,
          stock_replenish_alert_enabled, stock_purchase_alert_enabled,
          stock_imminent_alert_enabled, stock_zero_fast_alert_enabled,
          stock_alert_time_am, stock_alert_time_pm,
          stock_imminent_days_threshold, stock_target_cover_days,
          updated_by, updated_at
        )
        VALUES (
          ${scope.tenantId}, ${scope.accountId}, ${merged.enabled},
          ${merged.alertOnSaleCancel}, ${merged.alertOnReturn}, ${merged.returnAlertThreshold},
          ${merged.alertOnManualDiscount}, ${merged.manualDiscountAlertPct},
          ${merged.alertOnBelowCost}, ${merged.alertOnNegativeStock}, ${merged.negativeStockAlertCost},
          ${merged.alertOnShiftShortage}, ${merged.shiftShortageAlertThreshold},
          ${merged.alertOnShiftCloseDigest}, ${merged.alertOnVelocity},
          ${merged.velocityMaxCancelsPerShift}, ${merged.velocityMaxReturnsPerShift},
          ${merged.velocityMaxDiscountsPerShift}, ${merged.velocityMaxPriceEditsPerShift},
          ${merged.alertOnSaleEdit}, ${merged.shiftDigestVarianceOnly},
          ${merged.dailyDigestEnabled}, ${merged.dailyDigestTime},
          ${merged.morningBriefEnabled}, ${merged.morningBriefTime},
          ${merged.weeklyPulseEnabled}, ${merged.weeklyPulseDay}, ${merged.weeklyPulseTime},
          ${merged.lateShiftOpenEnabled}, ${merged.expectedOpenTime}, ${merged.lateOpenGraceMinutes},
          ${workingDaysStr}, ${merged.workHoursEnd},
          ${merged.zeroSaleGapEnabled}, ${merged.zeroSaleGapMinutes},
          ${merged.stockReplenishAlertEnabled}, ${merged.stockPurchaseAlertEnabled},
          ${merged.stockImminentAlertEnabled}, ${merged.stockZeroFastAlertEnabled},
          ${merged.stockAlertTimeAm}, ${merged.stockAlertTimePm},
          ${merged.stockImminentDaysThreshold}, ${merged.stockTargetCoverDays},
          ${auth.userId}, ${now}
        )
        ON CONFLICT (tenant_id) DO UPDATE SET
          enabled = EXCLUDED.enabled,
          alert_on_sale_cancel = EXCLUDED.alert_on_sale_cancel,
          alert_on_return = EXCLUDED.alert_on_return,
          return_alert_threshold = EXCLUDED.return_alert_threshold,
          alert_on_manual_discount = EXCLUDED.alert_on_manual_discount,
          manual_discount_alert_pct = EXCLUDED.manual_discount_alert_pct,
          alert_on_below_cost = EXCLUDED.alert_on_below_cost,
          alert_on_negative_stock = EXCLUDED.alert_on_negative_stock,
          negative_stock_alert_cost = EXCLUDED.negative_stock_alert_cost,
          alert_on_shift_shortage = EXCLUDED.alert_on_shift_shortage,
          shift_shortage_alert_threshold = EXCLUDED.shift_shortage_alert_threshold,
          alert_on_shift_close_digest = EXCLUDED.alert_on_shift_close_digest,
          alert_on_velocity = EXCLUDED.alert_on_velocity,
          velocity_max_cancels_per_shift = EXCLUDED.velocity_max_cancels_per_shift,
          velocity_max_returns_per_shift = EXCLUDED.velocity_max_returns_per_shift,
          velocity_max_discounts_per_shift = EXCLUDED.velocity_max_discounts_per_shift,
          velocity_max_price_edits_per_shift = EXCLUDED.velocity_max_price_edits_per_shift,
          alert_on_sale_edit = EXCLUDED.alert_on_sale_edit,
          shift_digest_variance_only = EXCLUDED.shift_digest_variance_only,
          daily_digest_enabled = EXCLUDED.daily_digest_enabled,
          daily_digest_time = EXCLUDED.daily_digest_time,
          morning_brief_enabled = EXCLUDED.morning_brief_enabled,
          morning_brief_time = EXCLUDED.morning_brief_time,
          weekly_pulse_enabled = EXCLUDED.weekly_pulse_enabled,
          weekly_pulse_day = EXCLUDED.weekly_pulse_day,
          weekly_pulse_time = EXCLUDED.weekly_pulse_time,
          late_shift_open_enabled = EXCLUDED.late_shift_open_enabled,
          expected_open_time = EXCLUDED.expected_open_time,
          late_open_grace_minutes = EXCLUDED.late_open_grace_minutes,
          working_days = EXCLUDED.working_days,
          work_hours_end = EXCLUDED.work_hours_end,
          zero_sale_gap_enabled = EXCLUDED.zero_sale_gap_enabled,
          zero_sale_gap_minutes = EXCLUDED.zero_sale_gap_minutes,
          stock_replenish_alert_enabled = EXCLUDED.stock_replenish_alert_enabled,
          stock_purchase_alert_enabled = EXCLUDED.stock_purchase_alert_enabled,
          stock_imminent_alert_enabled = EXCLUDED.stock_imminent_alert_enabled,
          stock_zero_fast_alert_enabled = EXCLUDED.stock_zero_fast_alert_enabled,
          stock_alert_time_am = EXCLUDED.stock_alert_time_am,
          stock_alert_time_pm = EXCLUDED.stock_alert_time_pm,
          stock_imminent_days_threshold = EXCLUDED.stock_imminent_days_threshold,
          stock_target_cover_days = EXCLUDED.stock_target_cover_days,
          updated_by = EXCLUDED.updated_by,
          updated_at = EXCLUDED.updated_at
      `.execute(trx);

      const changes = detectTamperChanges(before, merged);
      const ownerRecipients = filterOwnerRecipients(bundle.activeRecipients);
      // Fire tamper alert strictly to active OWNER recipients whenever protections were weakened/disabled
      if (changes.length > 0 && ownerRecipients.length > 0) {
        const formatCtx: FormatAlertContext = {
          businessName: bundle.businessName,
          currencySymbol: bundle.currencySymbol,
          moneyDigits: bundle.moneyDigits,
          timeZone: bundle.timeZone,
          occurredAt: now,
        };
        const html = formatSecurityTamperAlert(
          {
            actorName: auth.username,
            actionSummary: 'تم تخفيف أو تعطيل قواعد رادار المالك',
            changes,
          },
          formatCtx,
        );
        await this.emitter.fanOutOutboxRows(trx, {
          tenantId: scope.tenantId,
          accountId: scope.accountId,
          recipients: ownerRecipients,
          eventType: 'security_tamper',
          severity: 'critical',
          baseDedupeKey: `tamper:settings:${now.getTime()}`,
          messageHtml: html,
          payloadJson: { actorName: auth.username, changes },
        });
      }

      const savedRow = await trx
        .selectFrom('owner_alert_settings')
        .selectAll()
        .where('tenant_id', '=', scope.tenantId)
        .executeTakeFirst();
      return {
        nextSettings: parseSettingsRow(savedRow as Record<string, unknown> | undefined),
        tamperChanges: changes,
      };
    });

    this.settingsCache.invalidate(scope.tenantId);
    await this.audit.log(
      'تعديل إعدادات رادار المالك',
      tamperChanges.length > 0
        ? `تعديل إعدادات رادار المالك بواسطة ${auth.username} (تنبيه أمان: ${tamperChanges.map((c) => `${c.field}:${c.oldValue}->${c.newValue}`).join(', ')})`
        : `تحديث إعدادات رادار المالك بواسطة ${auth.username}`,
      auth,
    );

    return { ok: true, settings: nextSettings, tamperAlertQueued: tamperChanges.length > 0 };
  }

  async createLinkToken(payload: CreateOwnerAlertLinkTokenDto, auth: AuthContext): Promise<Record<string, unknown>> {
    const scope = requireTenantScope(auth);
    if (!this.telegramClient.isBotConfigured()) {
      throw new AppError(
        'بوت رادار المالك غير مهيأ على الخادم السحابي بعد (OWNER_ALERTS_TELEGRAM_BOT_TOKEN / USERNAME).',
        'OWNER_ALERTS_BOT_NOT_CONFIGURED',
        503,
      );
    }

    const recipientRole = normalizeRecipientRole(payload.recipientRole);
    const defaultLabel =
      recipientRole === 'warehouse_keeper'
        ? 'أمين المخزن'
        : recipientRole === 'purchasing_officer'
          ? 'مسؤول المشتريات'
          : 'هاتف المالك';
    const label = String(payload.label || '').trim() || defaultLabel;
    const rawToken = crypto.randomBytes(24).toString('base64url');
    const tokenHash = hashOwnerLinkToken(rawToken);
    const expiresAt = new Date(Date.now() + LINK_TOKEN_TTL_MS);

    // Clean stale pending links for this tenant to keep table tidy
    await this.db
      .deleteFrom('owner_alert_recipients')
      .where('tenant_id', '=', scope.tenantId)
      .where('status', '=', 'pending_link')
      .where('link_expires_at', '<=', new Date())
      .execute()
      .catch(() => undefined);

    const inserted = await this.db
      .insertInto('owner_alert_recipients')
      .values({
        tenant_id: scope.tenantId,
        account_id: scope.accountId,
        label,
        status: 'pending_link',
        recipient_role: recipientRole,
        telegram_chat_id: null,
        telegram_username: null,
        telegram_first_name: null,
        link_token_hash: tokenHash,
        link_expires_at: expiresAt,
        linked_at: null,
        created_by: auth.userId,
        revoked_by: null,
        revoked_at: null,
        last_error: null,
      })
      .returning(['id', 'label', 'recipient_role', 'link_expires_at'])
      .executeTakeFirstOrThrow();

    return {
      ok: true,
      recipientId: Number(inserted.id),
      label: inserted.label,
      recipientRole: normalizeRecipientRole(inserted.recipient_role),
      deepLinkUrl: this.telegramClient.buildDeepLinkUrl(rawToken),
      expiresAt: inserted.link_expires_at,
      ttlSeconds: Math.floor(LINK_TOKEN_TTL_MS / 1000),
    };
  }

  async revokeRecipient(recipientId: number, auth: AuthContext): Promise<Record<string, unknown>> {
    const scope = requireTenantScope(auth);
    const now = new Date();

    const revokedLabel = await this.tx.runInTransaction(this.db, async (trx) => {
      // Snapshot ALL active recipients BEFORE revoking so BOTH remaining owners AND the removed recipient get the security alert
      const bundle = await this.settingsCache.getTenantBundle(scope.tenantId, trx, { bypassCache: true });
      const target = await trx
        .selectFrom('owner_alert_recipients')
        .select(['id', 'label', 'status', 'recipient_role', 'telegram_chat_id', 'telegram_username'])
        .where('id', '=', recipientId)
        .where('tenant_id', '=', scope.tenantId)
        .forUpdate()
        .executeTakeFirst();

      if (!target) {
        throw new AppError('المستلم غير موجود.', 'OWNER_ALERT_RECIPIENT_NOT_FOUND', 404);
      }

      if (target.status === 'revoked') {
        return target.label;
      }

      await trx
        .updateTable('owner_alert_recipients')
        .set({
          status: 'revoked',
          link_token_hash: null,
          revoked_by: auth.userId,
          revoked_at: now,
          updated_at: now,
        })
        .where('id', '=', recipientId)
        .where('tenant_id', '=', scope.tenantId)
        .execute();

      const notifyList = [...filterOwnerRecipients(bundle.activeRecipients)];
      const targetRole = normalizeRecipientRole(target.recipient_role);
      if (
        targetRole === 'owner' &&
        target.telegram_chat_id &&
        !notifyList.some((r) => r.telegramChatId === String(target.telegram_chat_id))
      ) {
        notifyList.push({
          id: Number(target.id),
          label: String(target.label || 'مستلم'),
          telegramChatId: String(target.telegram_chat_id),
          role: 'owner',
        });
      }

      if (notifyList.length > 0 && target.status !== 'pending_link') {
        const formatCtx: FormatAlertContext = {
          businessName: bundle.businessName,
          currencySymbol: bundle.currencySymbol,
          moneyDigits: bundle.moneyDigits,
          timeZone: bundle.timeZone,
          occurredAt: now,
        };
        const html = formatSecurityTamperAlert(
          {
            actorName: auth.username,
            actionSummary: `تم إلغاء ربط المستلم «${target.label}»${target.telegram_username ? ` (@${target.telegram_username})` : ''}`,
            changes: [
              {
                field: 'recipient',
                labelAr: `المستلم (${target.label})`,
                oldValue: 'نشط',
                newValue: 'ملغي الربط',
              },
            ],
          },
          formatCtx,
        );
        await this.emitter.fanOutOutboxRows(trx, {
          tenantId: scope.tenantId,
          accountId: scope.accountId,
          recipients: notifyList,
          eventType: 'security_tamper',
          severity: 'critical',
          baseDedupeKey: `tamper:revoke:${recipientId}:${now.getTime()}`,
          messageHtml: html,
          payloadJson: { actorName: auth.username, revokedRecipientId: recipientId, label: target.label },
        });
      }

      return target.label;
    });

    this.settingsCache.invalidate(scope.tenantId);
    await this.audit.log(
      'إلغاء ربط مستلم رادار المالك',
      `تم إلغاء ربط مستلم تليجرام «${revokedLabel}» (#${recipientId}) بواسطة ${auth.username}`,
      auth,
    );

    return { ok: true, revokedId: recipientId };
  }

  async sendTestAlert(payload: SendOwnerAlertTestDto, auth: AuthContext): Promise<Record<string, unknown>> {
    const scope = requireTenantScope(auth);
    const bundle = await this.settingsCache.getTenantBundle(scope.tenantId, this.db, { bypassCache: true });
    if (bundle.activeRecipients.length === 0) {
      throw new AppError(
        'يرجى ربط حساب تليجرام واحد نشط على الأقل قبل إرسال تنبيه تجريبي.',
        'NO_ACTIVE_RECIPIENTS',
        400,
      );
    }
    const now = new Date();
    const html = formatTestAlert(auth.username, payload.note, {
      businessName: bundle.businessName,
      currencySymbol: bundle.currencySymbol,
      moneyDigits: bundle.moneyDigits,
      timeZone: bundle.timeZone,
      occurredAt: now,
    });
    const queued = await this.emitter.fanOutOutboxRows(this.db, {
      tenantId: scope.tenantId,
      accountId: scope.accountId,
      recipients: bundle.activeRecipients,
      eventType: 'test_alert',
      severity: 'info',
      baseDedupeKey: `test:${now.getTime()}`,
      messageHtml: html,
      payloadJson: { actorName: auth.username, note: payload.note || '' },
    });
    return { ok: true, queuedCount: queued };
  }

  async updateRecipientPrefs(
    recipientId: number,
    payload: UpdateOwnerAlertRecipientPrefsDto,
    auth: AuthContext,
  ): Promise<Record<string, unknown>> {
    const scope = requireTenantScope(auth);
    const now = new Date();
    const { savedPrefs, tamperChanges, label } = await this.tx.runInTransaction(this.db, async (trx) => {
      const bundle = await this.settingsCache.getTenantBundle(scope.tenantId, trx, { bypassCache: true });
      const target = await trx
        .selectFrom('owner_alert_recipients')
        .select(['id', 'label', 'status', 'recipient_role', 'notification_prefs'])
        .where('id', '=', recipientId)
        .where('tenant_id', '=', scope.tenantId)
        .forUpdate()
        .executeTakeFirst();

      if (!target) {
        throw new AppError('المستلم غير موجود.', 'OWNER_ALERT_RECIPIENT_NOT_FOUND', 404);
      }
      if (target.status === 'revoked') {
        throw new AppError('لا يمكن تعديل تفضيلات مستلم ملغي الربط.', 'OWNER_ALERT_RECIPIENT_REVOKED', 400);
      }

      const targetRole = normalizeRecipientRole(target.recipient_role);
      const { prefs, rejected } = sanitizePrefsPayload(payload?.notificationPrefs, targetRole);
      if (rejected.some((k) => isLockedAlertType(k))) {
        throw new AppError(
          'تنبيه التخريب الصامت (security_tamper) مقفول أمنياً ولا يمكن تعطيله أبداً.',
          'SECURITY_TAMPER_LOCKED',
          400,
        );
      }

      const beforePrefs = normalizePrefs(target.notification_prefs);
      const nextPrefs = Object.keys(prefs).length > 0 ? prefs : null;
      const serialized = nextPrefs ? JSON.stringify(nextPrefs) : null;

      await sql`
        UPDATE owner_alert_recipients
        SET notification_prefs = ${serialized}::jsonb, updated_at = ${now}
        WHERE id = ${recipientId} AND tenant_id = ${scope.tenantId}
      `.execute(trx);

      const changes = detectRecipientPrefTamper(bundle.settings, beforePrefs, nextPrefs, target.label, targetRole);
      const ownerRecipients = filterOwnerRecipients(bundle.activeRecipients);
      if (changes.length > 0 && ownerRecipients.length > 0) {
        const formatCtx: FormatAlertContext = {
          businessName: bundle.businessName,
          currencySymbol: bundle.currencySymbol,
          moneyDigits: bundle.moneyDigits,
          timeZone: bundle.timeZone,
          occurredAt: now,
        };
        const html = formatSecurityTamperAlert(
          {
            actorName: auth.username,
            actionSummary: `تم تعطيل تنبيهات كشف التلاعب للمستلم «${target.label}» من شاشة النظام`,
            changes,
          },
          formatCtx,
        );
        await this.emitter.fanOutOutboxRows(trx, {
          tenantId: scope.tenantId,
          accountId: scope.accountId,
          recipients: ownerRecipients,
          eventType: 'security_tamper',
          severity: 'critical',
          baseDedupeKey: `tamper:recipient_prefs:${recipientId}:${now.getTime()}`,
          messageHtml: html,
          payloadJson: { actorName: auth.username, recipientId, changes },
        });
      }

      return { savedPrefs: nextPrefs, tamperChanges: changes, label: target.label };
    });

    this.settingsCache.invalidate(scope.tenantId);
    await this.audit.log(
      'تعديل تفضيلات مستلم رادار المالك',
      `تحديث تفضيلات الإشعارات للمستلم «${label}» (#${recipientId}) بواسطة ${auth.username}`,
      auth,
    );

    return {
      ok: true,
      recipientId,
      notificationPrefs: savedPrefs,
      tamperAlertQueued: tamperChanges.length > 0,
    };
  }

  async updateRecipientRole(
    recipientId: number,
    payload: UpdateOwnerAlertRecipientRoleDto,
    auth: AuthContext,
  ): Promise<Record<string, unknown>> {
    const scope = requireTenantScope(auth);
    const nextRole = normalizeRecipientRole(payload.recipientRole);
    const now = new Date();

    const { label, beforeRole, tamperQueued } = await this.tx.runInTransaction(this.db, async (trx) => {
      const bundle = await this.settingsCache.getTenantBundle(scope.tenantId, trx, { bypassCache: true });
      const target = await trx
        .selectFrom('owner_alert_recipients')
        .select(['id', 'label', 'status', 'recipient_role', 'notification_prefs'])
        .where('id', '=', recipientId)
        .where('tenant_id', '=', scope.tenantId)
        .forUpdate()
        .executeTakeFirst();

      if (!target) {
        throw new AppError('المستلم غير موجود.', 'OWNER_ALERT_RECIPIENT_NOT_FOUND', 404);
      }
      if (target.status === 'revoked') {
        throw new AppError('لا يمكن تعديل دور مستلم ملغي الربط.', 'OWNER_ALERT_RECIPIENT_REVOKED', 400);
      }

      const prevRole = normalizeRecipientRole(target.recipient_role);
      const { prefs: cleanedPrefs } = sanitizePrefsPayload(normalizePrefs(target.notification_prefs), nextRole);
      const serialized = Object.keys(cleanedPrefs).length > 0 ? JSON.stringify(cleanedPrefs) : null;

      await sql`
        UPDATE owner_alert_recipients
        SET recipient_role = ${nextRole}, notification_prefs = ${serialized}::jsonb, updated_at = ${now}
        WHERE id = ${recipientId} AND tenant_id = ${scope.tenantId}
      `.execute(trx);

      let queued = false;
      const ownerRecipients = filterOwnerRecipients(bundle.activeRecipients);
      if (prevRole === 'owner' && nextRole !== 'owner' && ownerRecipients.length > 0) {
        const formatCtx: FormatAlertContext = {
          businessName: bundle.businessName,
          currencySymbol: bundle.currencySymbol,
          moneyDigits: bundle.moneyDigits,
          timeZone: bundle.timeZone,
          occurredAt: now,
        };
        const html = formatSecurityTamperAlert(
          {
            actorName: auth.username,
            actionSummary: `تم تغيير دور المستلم «${target.label}» من مالك إلى دور مقيّد`,
            changes: [
              {
                field: 'recipient_role',
                labelAr: `دور المستلم (${target.label})`,
                oldValue: RECIPIENT_ROLE_LABELS_AR[prevRole],
                newValue: RECIPIENT_ROLE_LABELS_AR[nextRole],
              },
            ],
          },
          formatCtx,
        );
        await this.emitter.fanOutOutboxRows(trx, {
          tenantId: scope.tenantId,
          accountId: scope.accountId,
          recipients: ownerRecipients,
          eventType: 'security_tamper',
          severity: 'critical',
          baseDedupeKey: `tamper:recipient_role:${recipientId}:${now.getTime()}`,
          messageHtml: html,
          payloadJson: { actorName: auth.username, recipientId, prevRole, nextRole },
        });
        queued = true;
      }

      return { label: target.label, beforeRole: prevRole, tamperQueued: queued };
    });

    this.settingsCache.invalidate(scope.tenantId);
    await this.audit.log(
      'تعديل دور مستلم رادار المالك',
      `تغيير دور المستلم «${label}» (#${recipientId}) من ${beforeRole} إلى ${nextRole} بواسطة ${auth.username}`,
      auth,
    );

    return { ok: true, recipientId, recipientRole: nextRole, tamperAlertQueued: tamperQueued };
  }

  getDefaults(): OwnerAlertSettingsModel {
    return { ...DEFAULT_OWNER_ALERT_SETTINGS };
  }
}
