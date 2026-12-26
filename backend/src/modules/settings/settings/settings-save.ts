import { sql, type Kysely } from '../../../database/kysely';
import type { Database } from '../../../database/database.types';
import type { AuditService } from '../../../core/audit/audit.service';
import type { AuthCacheService } from '../../../core/auth/services/auth-cache.service';
import type { AuthContext } from '../../../core/auth/interfaces/auth-context.interface';
import type { TenantScope } from '../../../core/auth/utils/tenant-boundary';
import type { RawBuilder } from 'kysely';
import { AppError } from '../../../common/errors/app-error';
import { lockAccountingPeriod } from '../../accounting/accounting-period-lock';
import { tenantBaseCurrency } from '../../accounting/accounting-currency';
import { isValidTimezone } from '../../../common/utils/tenant-timezone.util';
import { getIndustryProfile, normalizeIndustryProfileKey } from '../../../core/tenant/industry-profiles';
import { PROTECTED_MODULE_KEYS } from '../settings-module-entitlement.engine';
import { grantVerticalPermissionsToTenantAdmins } from '../../../core/auth/constants/vertical-permissions';
import { FEATURE_TO_MODULE_MAP } from '../../../core/tenant/feature-module-map';
import { evaluateActivitySwitch, intersectModulePatchWithPlan } from './activity-switch-eligibility';
import { assertNoSecretWriteKeys, filterSettingsWritePayload } from './settings-write-allowlist';
import { assertProductionLocationSetting } from './production-location-setting';
import { hashManagerPin, isBcryptHash, MANAGER_PIN_SETTING_KEYS } from '../../../common/utils/manager-approval';
import { VAN_REP_DISCOUNT_CAP_SETTING_KEYS } from '../../../common/utils/rep-settings.slice';
import {
  ACTIVATION_SETTING_KEYS,
  ARCHIVE_RETENTION_SETTING_KEYS,
} from '../../../core/tenant-transfer/protected-setting-keys';

export class SettingsSave {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly audit: AuditService,
    private readonly authCache: AuthCacheService,
    private readonly bound: {
      getSettings: (actor: AuthContext) => Promise<Record<string, unknown>>;
      invalidatePlanFeaturesCache: (tenantId: string | undefined) => void;
      invalidateSettingsCache: (tenantId: string | undefined) => void;
      loadFeatureOverride: (tenantId: string, featureCode: string) => Promise<boolean | null>;
      scope: (actor: AuthContext) => TenantScope;
      tenantPredicate: (actor: AuthContext, alias?: string) => RawBuilder<boolean>;
    },
  ) {}

  private async getSettings(actor: AuthContext): Promise<Record<string, unknown>> {
    return this.bound.getSettings(actor);
  }
  private invalidatePlanFeaturesCache(tenantId: string | undefined): void {
    return this.bound.invalidatePlanFeaturesCache(tenantId);
  }
  private invalidateSettingsCache(tenantId: string | undefined): void {
    return this.bound.invalidateSettingsCache(tenantId);
  }
  private async loadFeatureOverride(tenantId: string, featureCode: string): Promise<boolean | null> {
    return this.bound.loadFeatureOverride(tenantId, featureCode);
  }
  private scope(actor: AuthContext): TenantScope {
    return this.bound.scope(actor);
  }
  private tenantPredicate(actor: AuthContext, alias?: string): RawBuilder<boolean> {
    return this.bound.tenantPredicate(actor, alias);
  }

  async saveSettings(payload: Record<string, unknown>, actor: AuthContext): Promise<Record<string, unknown>> {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload))
      throw new AppError('Settings payload must be an object', 'SETTINGS_INVALID', 400);
    // Archive-retention and activation-license bookkeeping is
    // platform-owned: only the SaaS-admin archive flow writes
    // tenantArchiveRetention (the purge engine trusts it) and only
    // the signed activation flow writes activation.license. An
    // ordinary settings save must never create, move or clear
    // either, so the whole save is refused loudly instead of
    // silently dropping the key.
    for (const key of Object.keys(payload)) {
      if (ARCHIVE_RETENTION_SETTING_KEYS.has(key)) {
        throw new AppError('مفاتيح أرشفة المنشأة لا تُعدَّل من الإعدادات', 'ARCHIVE_RETENTION_SETTING_FORBIDDEN', 400);
      }
      if (ACTIVATION_SETTING_KEYS.has(key)) {
        throw new AppError('ترخيص التفعيل لا يُعدَّل من الإعدادات', 'ACTIVATION_SETTING_FORBIDDEN', 400);
      }
    }
    // Tier A: secrets are refused loudly, whoever sends them; their
    // dedicated masked endpoints own them.
    assertNoSecretWriteKeys(payload);
    const sentKeys = new Set(Object.keys(payload));
    const scope = this.scope(actor);
    const currentBranchIdRaw = String(payload.currentBranchId ?? '').trim();
    const currentLocationIdRaw = String(payload.currentLocationId ?? '').trim();

    const normalizedPayload = { ...payload };

    // INV-TRANSFER-PLACEHOLDER-NEVER-SEEDED: an old client may still
    // send the placeholder number the settings form used to seed for
    // an unset wallet/InstaPay field. It names nobody the tenant
    // configured, so it is stored as empty — never as a payable
    // number. A genuine typed number passes untouched, and the
    // seeded provider name clears with it when no genuine wallet
    // number accompanies it.
    {
      const placeholder = '01018017523';
      const cleanTransfer = (value: unknown): string => {
        const text = String(value ?? '').trim();
        const digits = text.replace(/[^0-9]/g, '');
        const local = digits.startsWith('0020')
          ? `0${digits.slice(4)}`
          : digits.startsWith('20') && digits.length === 12
            ? `0${digits.slice(2)}`
            : digits;
        return text && local !== placeholder ? text : '';
      };
      for (const key of ['instapayAddress', 'walletNumber']) {
        if (key in normalizedPayload) normalizedPayload[key] = cleanTransfer(normalizedPayload[key]);
      }
      if (
        'walletProviderName' in normalizedPayload &&
        String(normalizedPayload.walletProviderName ?? '').trim() === 'فودافون كاش' &&
        !cleanTransfer(normalizedPayload.walletNumber)
      ) {
        normalizedPayload.walletProviderName = '';
      }
    }

    // Only process branch and location if they are provided
    if (currentBranchIdRaw) {
      const currentBranchId = Number(currentBranchIdRaw);
      let branch = null;
      if (Number.isFinite(currentBranchId) && currentBranchId > 0) {
        branch = await this.db
          .selectFrom('branches')
          .select(['id', 'default_stock_location_id'])
          .where('id', '=', currentBranchId)
          .where(this.tenantPredicate(actor))
          .executeTakeFirst();
      }

      if (!branch) {
        // Fallback to the tenant's first active branch if available
        branch = await this.db
          .selectFrom('branches')
          .select(['id', 'default_stock_location_id'])
          .where('is_active', '=', true)
          .where(this.tenantPredicate(actor))
          .orderBy('id', 'asc')
          .executeTakeFirst();
      }

      if (branch) {
        normalizedPayload.currentBranchId = String(branch.id);
        const locationId = currentLocationIdRaw ? Number(currentLocationIdRaw) : branch.default_stock_location_id;

        if (locationId && Number.isFinite(locationId) && locationId > 0) {
          const location = await this.db
            .selectFrom('stock_locations')
            .select(['id'])
            .where('id', '=', locationId)
            .where(this.tenantPredicate(actor))
            .executeTakeFirst();

          if (location) {
            normalizedPayload.currentLocationId = String(location.id);
          } else {
            delete normalizedPayload.currentLocationId;
          }
        }
      } else {
        delete normalizedPayload.currentBranchId;
        delete normalizedPayload.currentLocationId;
      }
    }

    await assertProductionLocationSetting(this.db, this.tenantPredicate(actor), normalizedPayload);

    if ('uiLanguage' in normalizedPayload) {
      normalizedPayload.uiLanguage =
        String(normalizedPayload.uiLanguage || '')
          .trim()
          .toLowerCase() === 'en'
          ? 'en'
          : 'ar';
    }
    if ('displaySurfaceTheme' in normalizedPayload) {
      const candidate = String(normalizedPayload.displaySurfaceTheme ?? '')
        .trim()
        .toLowerCase();
      normalizedPayload.displaySurfaceTheme =
        candidate === 'high-contrast' || candidate === 'soft-slate' || candidate === 'warm-paper'
          ? candidate
          : 'standard';
    }
    if ('defaultBranchIssueMode' in normalizedPayload) {
      normalizedPayload.defaultBranchIssueMode =
        normalizedPayload.defaultBranchIssueMode === 'transfer_to_branch_stock'
          ? 'transfer_to_branch_stock'
          : 'final_issue';
    }
    if ('posDuplicateScanMode' in normalizedPayload) {
      normalizedPayload.posDuplicateScanMode =
        normalizedPayload.posDuplicateScanMode === 'separate_line' ? 'separate_line' : 'merge';
    }
    if ('printMergeIdenticalReceiptItems' in normalizedPayload) {
      normalizedPayload.printMergeIdenticalReceiptItems = normalizedPayload.printMergeIdenticalReceiptItems === true;
    }
    if ('timezone' in normalizedPayload && normalizedPayload.timezone) {
      const tz = String(normalizedPayload.timezone).trim();
      if (!isValidTimezone(tz)) {
        throw new AppError('المنطقة الزمنية المحددة غير صالحة', 'INVALID_TIMEZONE', 400);
      }
      normalizedPayload.timezone = tz;
    }
    // Van reports V1: week_start_day drives the current_week preset.
    // Only saturday/sunday/monday are storable; anything else is
    // refused loudly instead of silently defaulting at read time.
    // Both spellings are accepted and normalized to the stored key.
    for (const key of ['week_start_day', 'weekStartDay']) {
      if (!(key in normalizedPayload)) continue;
      const raw = normalizedPayload[key];
      if (raw === null || raw === undefined || raw === '') continue;
      const candidate = String(raw).trim().toLowerCase();
      if (!['saturday', 'sunday', 'monday'].includes(candidate)) {
        throw new AppError('بداية الأسبوع يجب أن تكون السبت أو الأحد أو الاثنين', 'INVALID_WEEK_START_DAY', 400);
      }
      normalizedPayload.week_start_day = candidate;
      if (key !== 'week_start_day') delete normalizedPayload[key];
    }

    // INV-VAN-REP-DISCOUNT-CAP-RANGE: the tenant rep discount cap is a
    // percent, 0–100. A stored 100 lets a rep discount 100% (free
    // goods, no supervisor PIN), so the save refuses anything outside
    // the range instead of clipping it silently; a non-numeric value
    // fails loudly rather than landing as a stored string the reader
    // then defaults. Absent, null or empty stays untouched (the read
    // path keeps its default). No new ceiling is invented: 100 stays
    // storable. Both spellings of the key are checked.
    for (const key of VAN_REP_DISCOUNT_CAP_SETTING_KEYS) {
      if (!(key in normalizedPayload)) continue;
      const raw = normalizedPayload[key];
      if (raw === null || raw === undefined || raw === '') continue;
      let parsed: unknown = raw;
      if (typeof parsed === 'string') {
        try {
          parsed = JSON.parse(parsed);
        } catch {
          parsed = raw;
        }
      }
      const pct = Number(parsed);
      if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
        throw new AppError('سقف خصم المناديب يجب أن يكون بين 0 و 100%', 'VAN_REP_DISCOUNT_CAP_OUT_OF_RANGE', 400);
      }
    }

    const tenantRow = await this.db
      .selectFrom('tenants')
      .select(['activity_type', 'plan_id', 'extra_features'])
      .where('id', '=', scope.tenantId)
      .executeTakeFirst();

    const rawRequestedActivity = String(normalizedPayload.activityType || normalizedPayload.businessIndustry || '')
      .trim()
      .toLowerCase();

    let effectiveType = tenantRow?.activity_type || 'retail_general';

    // The recorded activity switches only for a switch-eligible
    // actor (initial-setup window, platform, desktop super_admin).
    // A round-tripped read payload carries the normalized profile
    // key, which may differ as a string from a recorded alias —
    // that is not a switch. Only a different normalized profile
    // counts, and a non-eligible flip is stripped by the write
    // allowlist below instead of persisting.
    const eligibility = await evaluateActivitySwitch(this.db, actor, scope.tenantId);
    const explicitlySwitchingActivity = Boolean(
      eligibility.allowed &&
      rawRequestedActivity &&
      normalizeIndustryProfileKey(rawRequestedActivity) !== normalizeIndustryProfileKey(tenantRow?.activity_type),
    );
    if (explicitlySwitchingActivity) {
      const normalizedKey = normalizeIndustryProfileKey(rawRequestedActivity);
      await this.db
        .updateTable('tenants')
        .set({ activity_type: normalizedKey })
        .where('id', '=', scope.tenantId)
        .execute();
      await grantVerticalPermissionsToTenantAdmins(this.db, scope.tenantId, normalizedKey);
      this.authCache.invalidateTenant(scope.tenantId);
      this.invalidatePlanFeaturesCache(scope.tenantId);
      effectiveType = normalizedKey;
      normalizedPayload.activityType = normalizedKey;
      normalizedPayload.businessIndustry = normalizedKey;
    } else if (rawRequestedActivity) {
      // Same profile (or a stripped flip): normalize the identity
      // keys to the recorded profile so an alias never persists.
      const recordedKey = normalizeIndustryProfileKey(tenantRow?.activity_type);
      if ('activityType' in normalizedPayload) normalizedPayload.activityType = recordedKey;
      if ('businessIndustry' in normalizedPayload) normalizedPayload.businessIndustry = recordedKey;
    }

    const profile = getIndustryProfile(effectiveType);

    if (profile.pillar === 'contracting') {
      normalizedPayload.contractingModuleEnabled = true;
      normalizedPayload.crmModuleEnabled = true;
      normalizedPayload.purchasesModuleEnabled = true;
      normalizedPayload.inventoryModuleEnabled = true;
      normalizedPayload.hrModuleEnabled = true;
      normalizedPayload.enableEnterpriseFeatures = true;
      normalizedPayload.fixedAssetsModuleEnabled = true;
      normalizedPayload.taxDeclarationModuleEnabled = true;
      normalizedPayload.maritimeFreightModuleEnabled = false;
      normalizedPayload.posModuleEnabled = false;
      normalizedPayload.requireCashierShiftForSales = false;
    } else if (profile.pillar === 'maritime_freight') {
      normalizedPayload.maritimeFreightModuleEnabled = true;
      normalizedPayload.crmModuleEnabled = true;
      normalizedPayload.purchasesModuleEnabled = true;
      normalizedPayload.hrModuleEnabled = true;
      normalizedPayload.enableEnterpriseFeatures = true;
      normalizedPayload.fixedAssetsModuleEnabled = true;
      normalizedPayload.taxDeclarationModuleEnabled = true;
      normalizedPayload.contractingModuleEnabled = false;
      normalizedPayload.manufacturingModuleEnabled = false;
      normalizedPayload.inventoryModuleEnabled = false;
      normalizedPayload.posModuleEnabled = false;
      normalizedPayload.requireCashierShiftForSales = false;
    } else if (profile.pillar === 'manufacturing') {
      normalizedPayload.manufacturingModuleEnabled = true;
      normalizedPayload.crmModuleEnabled = true;
      normalizedPayload.purchasesModuleEnabled = true;
      normalizedPayload.inventoryModuleEnabled = true;
      normalizedPayload.hrModuleEnabled = true;
      normalizedPayload.enableEnterpriseFeatures = true;
      normalizedPayload.fixedAssetsModuleEnabled = true;
      normalizedPayload.taxDeclarationModuleEnabled = true;
      normalizedPayload.contractingModuleEnabled = false;
      normalizedPayload.maritimeFreightModuleEnabled = false;
      normalizedPayload.posModuleEnabled = false;
      normalizedPayload.requireCashierShiftForSales = false;
    } else if (profile.key === 'import_export' || profile.subVertical === 'import_export') {
      if (explicitlySwitchingActivity) {
        normalizedPayload.contractingModuleEnabled = false;
        normalizedPayload.maritimeFreightModuleEnabled = false;
      }
      normalizedPayload.manufacturingModuleEnabled = false;
      normalizedPayload.importModuleEnabled = true;
      normalizedPayload.inventoryModuleEnabled = true;
      normalizedPayload.purchasesModuleEnabled = true;
      normalizedPayload.enableEnterpriseFeatures = true;
      normalizedPayload.hrModuleEnabled = true;
      normalizedPayload.posModuleEnabled = false;
      normalizedPayload.requireCashierShiftForSales = false;
    } else if (profile.key === 'warehousing' || profile.key === 'wholesale_van') {
      if (explicitlySwitchingActivity) {
        normalizedPayload.contractingModuleEnabled = false;
        normalizedPayload.maritimeFreightModuleEnabled = false;
      }
      normalizedPayload.posModuleEnabled = false;
      normalizedPayload.requireCashierShiftForSales = false;
    } else if (profile.key === 'services') {
      if (explicitlySwitchingActivity) {
        normalizedPayload.contractingModuleEnabled = false;
        normalizedPayload.maritimeFreightModuleEnabled = false;
      }
    } else {
      // Commerce save: a granted maritime/contracting add-on key is
      // preserved as sent/stored. Only a platform actor explicitly
      // switching the tenant activity zeroes the dedicated keys.
      if (explicitlySwitchingActivity) {
        normalizedPayload.contractingModuleEnabled = false;
        normalizedPayload.maritimeFreightModuleEnabled = false;
      }
      normalizedPayload.posModuleEnabled = true;
    }

    // Three-tier write allowlist: computed/platform keys strip,
    // activity identity strips unless switch-eligible, protected
    // module keys strip for non-platform actors (weighted-barcode
    // carve-out survives), foreign activity-scoped changes strip
    // and report, unknown keys strip and audit-log.
    const storedRows = await this.db
      .selectFrom('settings')
      .select(['key', 'value'])
      .where('tenant_id', '=', scope.tenantId)
      .where(this.tenantPredicate(actor))
      .execute()
      .catch(() => [] as Array<{ key: string; value: string }>);
    const storedSettings: Record<string, unknown> = {};
    for (const row of storedRows) {
      try {
        storedSettings[row.key] = JSON.parse(String(row.value));
      } catch {
        storedSettings[row.key] = row.value;
      }
    }
    const isPlatformModuleOperator = eligibility.isPlatformActor || eligibility.isDesktopSuperAdmin;
    const { overriddenKeys, unknownKeys } = filterSettingsWritePayload(normalizedPayload, {
      activityKey: effectiveType,
      stored: storedSettings,
      isPlatformOperator: isPlatformModuleOperator,
      switchEligible: eligibility.allowed,
      sentKeys,
      profile,
    });
    if (unknownKeys.length > 0) {
      await this.audit
        .log(
          'مفاتيح إعدادات غير معروفة',
          `تم تجاهل مفاتيح غير معروفة في حفظ الإعدادات: ${unknownKeys.join(', ')}`,
          actor,
        )
        .catch(() => undefined);
    }

    // After a switch, no paid module beyond the plan: intersect the
    // module switches this save carries with plan + extra features
    // + overrides + identity defaults.
    if (explicitlySwitchingActivity) {
      const moduleKeys = new Set<string>([
        ...Object.values(FEATURE_TO_MODULE_MAP).flat(),
        ...(PROTECTED_MODULE_KEYS as readonly string[]),
        'requireCashierShiftForSales',
      ]);
      const patch: Record<string, boolean> = {};
      for (const key of moduleKeys) {
        if (typeof normalizedPayload[key] === 'boolean') patch[key] = normalizedPayload[key] as boolean;
      }
      const intersected = await intersectModulePatchWithPlan(
        this.db,
        { id: scope.tenantId, plan_id: tenantRow?.plan_id, extra_features: tenantRow?.extra_features },
        profile,
        patch,
        { desktop: eligibility.isDesktopSuperAdmin },
      );
      for (const [key, value] of Object.entries(intersected)) normalizedPayload[key] = value;
    }

    // P10: a super-admin POS override re-applies after the filter
    // and the intersect, because the override is super-admin
    // authority and wins over both.
    const posOverride = await this.loadFeatureOverride(scope.tenantId, 'pos');
    if (posOverride === true) {
      normalizedPayload.posModuleEnabled = true;
      normalizedPayload.requireCashierShiftForSales = true;
    } else if (posOverride === false) {
      normalizedPayload.posModuleEnabled = false;
      normalizedPayload.requireCashierShiftForSales = false;
    }

    // INV-REST-MANAGER-PIN-HASHED: the shared manager PIN is stored as a
    // bcrypt hash, never plaintext (same mechanism as
    // developerMasterPasswordHash). A value that is already a bcrypt hash
    // is left alone, so a settings round-trip (getSettings returns the
    // hash to a settings manager, the client sends the whole object back)
    // never double-hashes it. An empty value clears the PIN, as before.
    for (const key of MANAGER_PIN_SETTING_KEYS) {
      const raw = normalizedPayload[key];
      if (typeof raw === 'string' && raw.trim() && !isBcryptHash(raw.trim())) {
        normalizedPayload[key] = await hashManagerPin(raw.trim());
      }
    }

    await this.db.transaction().execute(async (trx) => {
      if ('currency' in normalizedPayload) {
        await lockAccountingPeriod(trx, scope.tenantId);
        const requested = String(normalizedPayload.currency || '')
          .trim()
          .toUpperCase();
        if (!/^[A-Z]{3}$/.test(requested)) throw new AppError('رمز العملة غير صالح', 'INVALID_CURRENCY', 400);
        const current = await tenantBaseCurrency(trx, scope.tenantId);
        if (requested !== current) {
          const posted = await trx
            .selectFrom('journal_entries')
            .select('id')
            .where('tenant_id', '=', scope.tenantId)
            .where('status', '=', 'posted')
            .limit(1)
            .executeTakeFirst();
          const rate = await trx
            .selectFrom('currency_exchange_rates')
            .select('id')
            .where('tenant_id', '=', scope.tenantId)
            .limit(1)
            .executeTakeFirst();
          if (posted || rate)
            throw new AppError(
              'تغيير عملة الأساس بعد تهيئة أسعار الصرف أو الترحيل يتطلب تحويل دفاتر معتمداً',
              'BASE_CURRENCY_LOCKED',
              400,
            );
        }
        normalizedPayload.currency = requested;
      }
      for (const [key, value] of Object.entries(normalizedPayload)) {
        await sql`insert into settings (key, value, tenant_id, account_id) values (${key}, ${JSON.stringify(value)}, ${scope.tenantId}, ${scope.accountId}) on conflict (tenant_id, key) do update set value = excluded.value, account_id = excluded.account_id`.execute(
          trx,
        );
      }
    });
    this.invalidateSettingsCache(scope.tenantId);
    await this.audit.log('تعديل الإعدادات', `تم تعديل الإعدادات بواسطة ${actor.username}`, actor);
    const saved = await this.getSettings(actor);
    // Feedback truth: the caller learns exactly which sent keys the
    // server overrode, instead of claiming they saved.
    return { ...saved, overriddenKeys };
  }
}
