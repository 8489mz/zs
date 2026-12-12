import { Inject, Injectable } from '@nestjs/common';
import { KYSELY_DB } from '../../../database/database.constants';
import { Kysely, sql } from '../../../database/kysely';
import { Database } from '../../../database/database.types';
import { TransactionHelper } from '../../../database/helpers/transaction.helper';
import { AuditService } from '../../../core/audit/audit.service';
import { AuthCacheService } from '../../../core/auth/services/auth-cache.service';
import type { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import { requireTenantScope } from '../../../core/auth/utils/tenant-boundary';
import { AppError } from '../../../common/errors/app-error';
import { invalidateTenantSettingsMapCache } from '../../../common/utils/tenant-settings-map-cache';
import type { ApplySilentMonitoringPresetDto } from '../dto/owner-alerts.dto';
import type { SilentPresetPreviousSnapshot } from '../engines/owner-alert-rules.engine';
import { formatPresetChangeAlert } from '../engines/owner-alert-formatter.engine';
import { filterOwnerRecipients } from '../engines/owner-alert-prefs.engine';
import { OwnerAlertManagementService } from './owner-alert-management.service';
import { OwnerAlertSettingsCacheService } from './owner-alert-settings-cache.service';
import { OwnerAlertEmitterService } from './owner-alert-emitter.service';

/**
 * Strictly safe operational cashier permissions that the Silent Monitoring Preset may grant
 * when the owner explicitly opts in. NEVER includes admin, accounting, reports, profit,
 * settings, users, delete, inventory write-offs, or `canEditInvoices`.
 */
export const SILENT_PRESET_SAFE_CASHIER_PERMS = ['canDiscount', 'canEditPrice', 'returns'] as const;

export const SILENT_PRESET_FORBIDDEN_PERMS = new Set<string>([
  'canEditInvoices',
  'canDelete',
  'accounting',
  'reports',
  'canViewProfit',
  'settings',
  'canManageSettings',
  'canEditUsers',
  'canManageUsers',
  'canManageBackups',
  'canAdjustInventory',
  'audit',
]);

@Injectable()
export class OwnerAlertPresetService {
  constructor(
    @Inject(KYSELY_DB) private readonly db: Kysely<Database>,
    private readonly tx: TransactionHelper,
    private readonly audit: AuditService,
    private readonly authCache: AuthCacheService,
    private readonly management: OwnerAlertManagementService,
    private readonly settingsCache: OwnerAlertSettingsCacheService,
    private readonly emitter: OwnerAlertEmitterService,
  ) {}

  async previewSilentMonitoringPreset(auth: AuthContext): Promise<Record<string, unknown>> {
    const scope = requireTenantScope(auth);
    const [bundle, posGates, cashierRows] = await Promise.all([
      this.settingsCache.getTenantBundle(scope.tenantId, this.db, { bypassCache: true }),
      this.management.readPosBlockingGates(scope.tenantId),
      this.db
        .selectFrom('users')
        .select(['id'])
        .where('tenant_id', '=', scope.tenantId)
        .where('role', '=', 'cashier')
        .where('is_active', '=', true)
        .execute(),
    ]);

    return {
      ok: true,
      canApply: bundle.activeRecipients.length > 0,
      activeRecipientsCount: bundle.activeRecipients.length,
      presetActive: bundle.settings.silentMonitoringPresetActive,
      canRevert: Boolean(bundle.settings.previousGatesSnapshot),
      previousSnapshot: bundle.settings.previousGatesSnapshot,
      activeCashiersCount: cashierRows.length,
      current: {
        discountHardCapEnabled: posGates.posMaxDiscountThresholdEnabled,
        discountHardCapType: posGates.posMaxDiscountThresholdType,
        discountHardCapValue: posGates.posMaxDiscountThresholdValue,
        cashRefundHardCap: posGates.posLargeCashRefundThreshold,
        manualDiscountAlertPct: bundle.settings.manualDiscountAlertPct,
        returnAlertThreshold: bundle.settings.returnAlertThreshold,
      },
      recommended: {
        discountHardCapPct: 40,
        cashRefundHardCap: 2000,
        manualDiscountAlertPct: 10,
        returnAlertThreshold: 200,
        safeCashierPerms: [...SILENT_PRESET_SAFE_CASHIER_PERMS],
        lockedProtections: [
          'إلغاء الفاتورة المرحّلة يبقى محمياً برمز المدير (PIN) مع تنبيه فوري',
          'البيع تحت التكلفة يبقى محمياً برمز المدير (PIN) مع تنبيه حرج فوري',
          'تعديل الفواتير السابقة والمحاسبة والأرباح والصلاحيات وإعدادات التنبيهات تبقى مقفولة عن الكاشير',
        ],
      },
    };
  }

  async applySilentMonitoringPreset(
    payload: ApplySilentMonitoringPresetDto,
    auth: AuthContext,
  ): Promise<Record<string, unknown>> {
    const scope = requireTenantScope(auth);
    const discountHardCapPct = Number(payload.discountHardCapPct ?? 40);
    const cashRefundHardCap = Number(payload.cashRefundHardCap ?? 2000);
    const manualDiscountAlertPct = Number(payload.manualDiscountAlertPct ?? 10);
    const returnAlertThreshold = Number(payload.returnAlertThreshold ?? 200);
    const grantCashierPerms = Boolean(payload.grantSafeCashierOperationalPerms);
    const now = new Date();

    const updatedCashierIds: number[] = [];

    await this.tx.runInTransaction(this.db, async (trx) => {
      const bundle = await this.settingsCache.getTenantBundle(scope.tenantId, trx, { bypassCache: true });
      if (bundle.activeRecipients.length === 0) {
        throw new AppError(
          'لا يمكن تفعيل «وضع المراقبة الصامتة» قبل ربط حساب تليجرام نشط واحد على الأقل للمالك.',
          'SILENT_PRESET_REQUIRES_TELEGRAM',
          400,
        );
      }

      const currentGates = await this.management.readPosBlockingGates(scope.tenantId, trx);
      // Preserve the very first snapshot if preset was already active so revert always returns to original baseline
      const snapshot: SilentPresetPreviousSnapshot = bundle.settings.previousGatesSnapshot || {
        capturedAt: now.toISOString(),
        posMaxDiscountThresholdEnabled: currentGates.posMaxDiscountThresholdEnabled,
        posMaxDiscountThresholdType: currentGates.posMaxDiscountThresholdType,
        posMaxDiscountThresholdValue: currentGates.posMaxDiscountThresholdValue,
        posLargeCashRefundThreshold: currentGates.posLargeCashRefundThreshold,
        manualDiscountAlertPct: bundle.settings.manualDiscountAlertPct,
        returnAlertThreshold: bundle.settings.returnAlertThreshold,
      };

      const settingPairs: Array<{ key: string; value: unknown }> = [
        { key: 'posMaxDiscountThresholdEnabled', value: true },
        { key: 'posMaxDiscountThresholdType', value: 'percentage' },
        { key: 'posMaxDiscountThresholdValue', value: discountHardCapPct },
        { key: 'posLargeCashRefundThreshold', value: cashRefundHardCap },
      ];

      for (const pair of settingPairs) {
        await sql`
          INSERT INTO settings (key, value, tenant_id, account_id)
          VALUES (${pair.key}, ${JSON.stringify(pair.value)}, ${scope.tenantId}, ${scope.accountId})
          ON CONFLICT (tenant_id, key)
          DO UPDATE SET value = EXCLUDED.value, account_id = EXCLUDED.account_id
        `.execute(trx);
      }

      await sql`
        INSERT INTO owner_alert_settings (
          tenant_id, account_id, enabled,
          silent_monitoring_preset_active, previous_gates_snapshot,
          manual_discount_alert_pct, return_alert_threshold,
          alert_on_sale_cancel, alert_on_return, alert_on_manual_discount,
          alert_on_below_cost, alert_on_negative_stock, alert_on_shift_shortage,
          alert_on_shift_close_digest, alert_on_velocity,
          updated_by, updated_at
        )
        VALUES (
          ${scope.tenantId}, ${scope.accountId}, TRUE,
          TRUE, ${JSON.stringify(snapshot)}::jsonb,
          ${manualDiscountAlertPct}, ${returnAlertThreshold},
          TRUE, TRUE, TRUE,
          TRUE, TRUE, TRUE,
          TRUE, TRUE,
          ${auth.userId}, ${now}
        )
        ON CONFLICT (tenant_id) DO UPDATE SET
          enabled = TRUE,
          silent_monitoring_preset_active = TRUE,
          previous_gates_snapshot = COALESCE(owner_alert_settings.previous_gates_snapshot, EXCLUDED.previous_gates_snapshot),
          manual_discount_alert_pct = EXCLUDED.manual_discount_alert_pct,
          return_alert_threshold = EXCLUDED.return_alert_threshold,
          alert_on_sale_cancel = TRUE,
          alert_on_return = TRUE,
          alert_on_manual_discount = TRUE,
          alert_on_below_cost = TRUE,
          alert_on_negative_stock = TRUE,
          alert_on_shift_shortage = TRUE,
          alert_on_shift_close_digest = TRUE,
          alert_on_velocity = TRUE,
          updated_by = EXCLUDED.updated_by,
          updated_at = EXCLUDED.updated_at
      `.execute(trx);

      if (grantCashierPerms) {
        const cashiers = await trx
          .selectFrom('users')
          .select(['id', 'permissions_json'])
          .where('tenant_id', '=', scope.tenantId)
          .where('role', '=', 'cashier')
          .where('is_active', '=', true)
          .forUpdate()
          .execute();

        for (const cashier of cashiers) {
          let currentPerms: string[] = [];
          try {
            const parsed =
              typeof cashier.permissions_json === 'string'
                ? JSON.parse(cashier.permissions_json)
                : cashier.permissions_json;
            if (Array.isArray(parsed)) currentPerms = parsed.map(String);
          } catch {
            currentPerms = [];
          }
          const permSet = new Set(currentPerms);
          let changed = false;
          for (const key of SILENT_PRESET_SAFE_CASHIER_PERMS) {
            if (!SILENT_PRESET_FORBIDDEN_PERMS.has(key) && !permSet.has(key)) {
              permSet.add(key);
              changed = true;
            }
          }
          if (changed) {
            await trx
              .updateTable('users')
              .set({ permissions_json: JSON.stringify([...permSet]) })
              .where('id', '=', Number(cashier.id))
              .where('tenant_id', '=', scope.tenantId)
              .execute();
            updatedCashierIds.push(Number(cashier.id));
          }
        }
      }

      const summaryLines = [
        `حد المنع في الكاشير للخصم/السعر (Hard Cap): ${discountHardCapPct}%`,
        `حد التنبيه الصامت للخصم/السعر (Soft Alert): ${manualDiscountAlertPct}%`,
        `حد المنع للمرتجع النقدي (Hard Cap): ${cashRefundHardCap} ${bundle.currencySymbol}`,
        `حد التنبيه الصامت للمرتجع (Soft Alert): ${returnAlertThreshold} ${bundle.currencySymbol}`,
        ...(grantCashierPerms
          ? [
              `تم تحديث صلاحيات التشغيل (خصم/سعر/مرتجع) لعدد ${updatedCashierIds.length} كاشير مع إبقاء الصلاحيات الإدارية والمحاسبية وتعديل الفواتير مقفولة`,
            ]
          : ['لم يتم تعديل صلاحيات المستخدمين الحاليين']),
      ];

      const html = formatPresetChangeAlert(
        { actorName: auth.username, mode: 'applied', summaryLines },
        {
          businessName: bundle.businessName,
          currencySymbol: bundle.currencySymbol,
          moneyDigits: bundle.moneyDigits,
          timeZone: bundle.timeZone,
          occurredAt: now,
        },
      );
      const ownerRecipients = filterOwnerRecipients(bundle.activeRecipients);
      if (ownerRecipients.length > 0) {
        await this.emitter.fanOutOutboxRows(trx, {
          tenantId: scope.tenantId,
          accountId: scope.accountId,
          recipients: ownerRecipients,
          eventType: 'preset_applied',
          severity: 'info',
          baseDedupeKey: `preset:apply:${now.getTime()}`,
          messageHtml: html,
          payloadJson: { discountHardCapPct, cashRefundHardCap, manualDiscountAlertPct, returnAlertThreshold },
        });
      }
    });

    invalidateTenantSettingsMapCache(scope.tenantId);
    this.settingsCache.invalidate(scope.tenantId);
    for (const uid of updatedCashierIds) {
      this.authCache.invalidateUserSessions(uid);
    }

    await this.audit.log(
      'تفعيل وضع المراقبة الصامتة',
      `فعّل ${auth.username} وضع المراقبة الصامتة (سقف خصم ${discountHardCapPct}% / تنبيه ${manualDiscountAlertPct}%، سقف مرتجع ${cashRefundHardCap} / تنبيه ${returnAlertThreshold})`,
      auth,
    );

    return {
      ok: true,
      presetActive: true,
      updatedCashiersCount: updatedCashierIds.length,
    };
  }

  async revertSilentMonitoringPreset(auth: AuthContext): Promise<Record<string, unknown>> {
    const scope = requireTenantScope(auth);
    const now = new Date();

    await this.tx.runInTransaction(this.db, async (trx) => {
      const bundle = await this.settingsCache.getTenantBundle(scope.tenantId, trx, { bypassCache: true });
      const snap = bundle.settings.previousGatesSnapshot;
      if (!snap) {
        throw new AppError('لا توجد لقطة إعدادات سابقة للاستعادة.', 'SILENT_PRESET_NO_SNAPSHOT', 400);
      }

      const restorePairs: Array<{ key: string; value: unknown }> = [
        { key: 'posMaxDiscountThresholdEnabled', value: Boolean(snap.posMaxDiscountThresholdEnabled) },
        { key: 'posMaxDiscountThresholdType', value: snap.posMaxDiscountThresholdType || 'percentage' },
        { key: 'posMaxDiscountThresholdValue', value: Number(snap.posMaxDiscountThresholdValue ?? 0) },
        { key: 'posLargeCashRefundThreshold', value: Number(snap.posLargeCashRefundThreshold ?? 500) },
      ];
      for (const pair of restorePairs) {
        await sql`
          INSERT INTO settings (key, value, tenant_id, account_id)
          VALUES (${pair.key}, ${JSON.stringify(pair.value)}, ${scope.tenantId}, ${scope.accountId})
          ON CONFLICT (tenant_id, key)
          DO UPDATE SET value = EXCLUDED.value, account_id = EXCLUDED.account_id
        `.execute(trx);
      }

      await trx
        .updateTable('owner_alert_settings')
        .set({
          silent_monitoring_preset_active: false,
          previous_gates_snapshot: null,
          manual_discount_alert_pct: snap.manualDiscountAlertPct,
          return_alert_threshold: snap.returnAlertThreshold,
          updated_by: auth.userId,
          updated_at: now,
        })
        .where('tenant_id', '=', scope.tenantId)
        .execute();

      const ownerRecipients = filterOwnerRecipients(bundle.activeRecipients);
      if (ownerRecipients.length > 0) {
        const html = formatPresetChangeAlert(
          {
            actorName: auth.username,
            mode: 'reverted',
            summaryLines: [
              `تمت استعادة سقف خصم الكاشير إلى: ${snap.posMaxDiscountThresholdValue ?? 0}${snap.posMaxDiscountThresholdType === 'fixed' ? '' : '%'}`,
              `تمت استعادة حد المرتجع النقدي إلى: ${snap.posLargeCashRefundThreshold ?? 500} ${bundle.currencySymbol}`,
            ],
          },
          {
            businessName: bundle.businessName,
            currencySymbol: bundle.currencySymbol,
            moneyDigits: bundle.moneyDigits,
            timeZone: bundle.timeZone,
            occurredAt: now,
          },
        );
        await this.emitter.fanOutOutboxRows(trx, {
          tenantId: scope.tenantId,
          accountId: scope.accountId,
          recipients: ownerRecipients,
          eventType: 'preset_applied',
          severity: 'info',
          baseDedupeKey: `preset:revert:${now.getTime()}`,
          messageHtml: html,
          payloadJson: { mode: 'reverted' },
        });
      }
    });

    invalidateTenantSettingsMapCache(scope.tenantId);
    this.settingsCache.invalidate(scope.tenantId);

    await this.audit.log(
      'استعادة حدود المراقبة السابقة',
      `استعاد ${auth.username} حدود الكاشير السابقة قبل وضع المراقبة الصامتة`,
      auth,
    );
    return { ok: true, presetActive: false };
  }
}
