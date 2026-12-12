import { Inject, Injectable } from '@nestjs/common';
import { KYSELY_DB } from '../../../database/database.constants';
import { Kysely, sql } from '../../../database/kysely';
import { Database } from '../../../database/database.types';
import type { OwnerAlertDbHandle } from '../../../common/utils/owner-alert.port';
import { getTenantTimezone } from '../../../common/utils/tenant-timezone.util';
import {
  DEFAULT_OWNER_ALERT_SETTINGS,
  type OwnerAlertSettingsModel,
  type SilentPresetPreviousSnapshot,
} from '../engines/owner-alert-rules.engine';
import { resolveCurrencySymbol } from '../engines/owner-alert-formatter.engine';
import {
  normalizePrefs,
  normalizeRecipientRole,
  type OwnerAlertPrefs,
  type OwnerAlertRecipientRole,
} from '../engines/owner-alert-prefs.engine';

export interface ActiveOwnerRecipient {
  id: number;
  label: string;
  telegramChatId: string;
  role: OwnerAlertRecipientRole;
  /** Per-recipient overrides of the tenant defaults (null = follow tenant defaults). */
  prefs?: OwnerAlertPrefs | null;
}

export interface CachedOwnerAlertTenantBundle {
  settings: OwnerAlertSettingsModel;
  activeRecipients: ActiveOwnerRecipient[];
  businessName: string;
  currencyCode: string;
  currencySymbol: string;
  moneyDigits: 2 | 3;
  timeZone: string;
  cachedAt: number;
}

const CACHE_TTL_MS = 60_000;
const MAX_CACHED_TENANTS = 2_000;

const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export function parseHhmm(value: unknown, fallback: string): string {
  const text = String(value ?? '').trim();
  return HHMM_RE.test(text) ? text : fallback;
}

export function parseOptionalHhmm(value: unknown, fallback: string | null): string | null {
  if (value === null || value === '') return null;
  if (value === undefined) return fallback;
  const text = String(value).trim();
  if (!text) return null;
  return HHMM_RE.test(text) ? text : fallback;
}

export function parseWorkingDays(value: unknown, fallback: number[]): number[] {
  const days = String(value ?? '')
    .split(',')
    .map((part) => Number(part.trim()))
    .filter((n) => Number.isInteger(n) && n >= 0 && n <= 6);
  const unique = Array.from(new Set(days)).sort((a, b) => a - b);
  return unique.length > 0 ? unique : fallback;
}

export function parseSettingsRow(row: Record<string, unknown> | undefined): OwnerAlertSettingsModel {
  if (!row) return { ...DEFAULT_OWNER_ALERT_SETTINGS };
  let snapshot: SilentPresetPreviousSnapshot | null = null;
  if (row.previous_gates_snapshot) {
    try {
      snapshot =
        typeof row.previous_gates_snapshot === 'string'
          ? (JSON.parse(row.previous_gates_snapshot) as SilentPresetPreviousSnapshot)
          : (row.previous_gates_snapshot as SilentPresetPreviousSnapshot);
    } catch {
      snapshot = null;
    }
  }
  const num = (val: unknown, fallback: number) => {
    const parsed = Number(val);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
  };
  const intVal = (val: unknown, fallback: number) => {
    const parsed = Number(val);
    return Number.isInteger(parsed) && parsed >= 1 ? parsed : fallback;
  };
  return {
    enabled: Boolean(row.enabled),
    silentMonitoringPresetActive: Boolean(row.silent_monitoring_preset_active),
    previousGatesSnapshot: snapshot,
    alertOnSaleCancel: row.alert_on_sale_cancel !== false,
    alertOnReturn: row.alert_on_return !== false,
    returnAlertThreshold: num(row.return_alert_threshold, DEFAULT_OWNER_ALERT_SETTINGS.returnAlertThreshold),
    alertOnManualDiscount: row.alert_on_manual_discount !== false,
    manualDiscountAlertPct: num(row.manual_discount_alert_pct, DEFAULT_OWNER_ALERT_SETTINGS.manualDiscountAlertPct),
    alertOnBelowCost: row.alert_on_below_cost !== false,
    alertOnNegativeStock: row.alert_on_negative_stock !== false,
    negativeStockAlertCost: num(row.negative_stock_alert_cost, DEFAULT_OWNER_ALERT_SETTINGS.negativeStockAlertCost),
    alertOnShiftShortage: row.alert_on_shift_shortage !== false,
    shiftShortageAlertThreshold: num(
      row.shift_shortage_alert_threshold,
      DEFAULT_OWNER_ALERT_SETTINGS.shiftShortageAlertThreshold,
    ),
    alertOnShiftCloseDigest: row.alert_on_shift_close_digest !== false,
    alertOnVelocity: row.alert_on_velocity !== false,
    velocityMaxCancelsPerShift: intVal(
      row.velocity_max_cancels_per_shift,
      DEFAULT_OWNER_ALERT_SETTINGS.velocityMaxCancelsPerShift,
    ),
    velocityMaxReturnsPerShift: intVal(
      row.velocity_max_returns_per_shift,
      DEFAULT_OWNER_ALERT_SETTINGS.velocityMaxReturnsPerShift,
    ),
    velocityMaxDiscountsPerShift: intVal(
      row.velocity_max_discounts_per_shift,
      DEFAULT_OWNER_ALERT_SETTINGS.velocityMaxDiscountsPerShift,
    ),
    velocityMaxPriceEditsPerShift: intVal(
      row.velocity_max_price_edits_per_shift,
      DEFAULT_OWNER_ALERT_SETTINGS.velocityMaxPriceEditsPerShift,
    ),
    alertOnSaleEdit: row.alert_on_sale_edit !== false,
    shiftDigestVarianceOnly: row.shift_digest_variance_only === true,
    dailyDigestEnabled: row.daily_digest_enabled === true,
    dailyDigestTime: parseHhmm(row.daily_digest_time, DEFAULT_OWNER_ALERT_SETTINGS.dailyDigestTime),
    morningBriefEnabled: row.morning_brief_enabled === true,
    morningBriefTime: parseHhmm(row.morning_brief_time, DEFAULT_OWNER_ALERT_SETTINGS.morningBriefTime),
    weeklyPulseEnabled: row.weekly_pulse_enabled === true,
    weeklyPulseDay: (() => {
      const day = Number(row.weekly_pulse_day);
      return Number.isInteger(day) && day >= 0 && day <= 6 ? day : DEFAULT_OWNER_ALERT_SETTINGS.weeklyPulseDay;
    })(),
    weeklyPulseTime: parseHhmm(row.weekly_pulse_time, DEFAULT_OWNER_ALERT_SETTINGS.weeklyPulseTime),
    lateShiftOpenEnabled: row.late_shift_open_enabled === true,
    expectedOpenTime: parseHhmm(row.expected_open_time, DEFAULT_OWNER_ALERT_SETTINGS.expectedOpenTime),
    lateOpenGraceMinutes: (() => {
      const grace = Number(row.late_open_grace_minutes);
      return Number.isInteger(grace) && grace >= 0 ? grace : DEFAULT_OWNER_ALERT_SETTINGS.lateOpenGraceMinutes;
    })(),
    workingDays: parseWorkingDays(row.working_days, DEFAULT_OWNER_ALERT_SETTINGS.workingDays),
    workHoursEnd: parseHhmm(row.work_hours_end, DEFAULT_OWNER_ALERT_SETTINGS.workHoursEnd),
    zeroSaleGapEnabled: row.zero_sale_gap_enabled === true,
    zeroSaleGapMinutes: intVal(row.zero_sale_gap_minutes, DEFAULT_OWNER_ALERT_SETTINGS.zeroSaleGapMinutes),
    stockReplenishAlertEnabled: row.stock_replenish_alert_enabled === true,
    stockPurchaseAlertEnabled: row.stock_purchase_alert_enabled === true,
    stockImminentAlertEnabled: row.stock_imminent_alert_enabled === true,
    stockZeroFastAlertEnabled: row.stock_zero_fast_alert_enabled === true,
    stockAlertTimeAm: parseHhmm(row.stock_alert_time_am, DEFAULT_OWNER_ALERT_SETTINGS.stockAlertTimeAm),
    stockAlertTimePm: parseOptionalHhmm(row.stock_alert_time_pm, DEFAULT_OWNER_ALERT_SETTINGS.stockAlertTimePm),
    stockImminentDaysThreshold: intVal(
      row.stock_imminent_days_threshold,
      DEFAULT_OWNER_ALERT_SETTINGS.stockImminentDaysThreshold,
    ),
    stockTargetCoverDays: Math.max(
      2,
      Math.min(14, intVal(row.stock_target_cover_days, DEFAULT_OWNER_ALERT_SETTINGS.stockTargetCoverDays)),
    ),
  };
}

@Injectable()
export class OwnerAlertSettingsCacheService {
  private readonly cache = new Map<string, CachedOwnerAlertTenantBundle>();
  private readonly invalidationListeners: Array<(tenantId: string | null) => void> = [];

  constructor(@Inject(KYSELY_DB) private readonly db: Kysely<Database>) {}

  /** Lets dependent in-memory caches (Telegram chat context) drop entries the moment settings change. */
  onInvalidate(listener: (tenantId: string | null) => void): void {
    this.invalidationListeners.push(listener);
  }

  invalidate(tenantId: string): void {
    this.cache.delete(tenantId);
    for (const listener of this.invalidationListeners) listener(tenantId);
  }

  clearAll(): void {
    this.cache.clear();
    for (const listener of this.invalidationListeners) listener(null);
  }

  /** Fresh cached bundle or `undefined` (never touches the database). */
  peekFreshBundle(tenantId: string): CachedOwnerAlertTenantBundle | undefined {
    const existing = this.cache.get(tenantId);
    if (existing && Date.now() - existing.cachedAt < CACHE_TTL_MS) return existing;
    return undefined;
  }

  /**
   * Returns a cached bundle if fresh (0 DB queries), or loads via the provided
   * queryable handle (`trx` when inside a transaction so PGlite never deadlocks).
   */
  async getTenantBundle(
    tenantId: string,
    executor: OwnerAlertDbHandle = this.db,
    options?: { bypassCache?: boolean },
  ): Promise<CachedOwnerAlertTenantBundle> {
    const now = Date.now();
    if (!options?.bypassCache) {
      const existing = this.cache.get(tenantId);
      if (existing && now - existing.cachedAt < CACHE_TTL_MS) {
        return existing;
      }
    }

    const [settingsRow, recipientRows, tenantRow, currencyRow, timeZone] = await Promise.all([
      executor.selectFrom('owner_alert_settings').selectAll().where('tenant_id', '=', tenantId).executeTakeFirst(),
      executor
        .selectFrom('owner_alert_recipients')
        .select(['id', 'label', 'telegram_chat_id', 'recipient_role', 'notification_prefs'])
        .where('tenant_id', '=', tenantId)
        .where('status', '=', 'active')
        .where('telegram_chat_id', 'is not', null)
        .orderBy('id', 'asc')
        .execute(),
      executor
        .selectFrom('tenants')
        .select(['business_name', 'slug'])
        .where('id', '=', tenantId)
        .executeTakeFirst()
        .catch(() => undefined),
      executor
        .selectFrom('settings')
        .select('value')
        .where('tenant_id', '=', tenantId)
        .where('key', '=', 'currency')
        .executeTakeFirst()
        .catch(() => undefined),
      getTenantTimezone(executor as Kysely<Database>, tenantId).catch(() => 'Africa/Cairo'),
    ]);

    let currencyCode = 'EGP';
    if (currencyRow?.value) {
      try {
        currencyCode = String(JSON.parse(String(currencyRow.value)) || 'EGP');
      } catch {
        currencyCode = String(currencyRow.value || 'EGP');
      }
    }
    currencyCode = currencyCode.trim().toUpperCase() || 'EGP';
    const moneyDigits: 2 | 3 = ['KWD', 'BHD', 'OMR', 'JOD', 'TND', 'LYD', 'IQD'].includes(currencyCode) ? 3 : 2;

    const bundle: CachedOwnerAlertTenantBundle = {
      settings: parseSettingsRow(settingsRow as Record<string, unknown> | undefined),
      activeRecipients: recipientRows
        .filter((r) => Boolean(r.telegram_chat_id))
        .map((r) => ({
          id: Number(r.id),
          label: String(r.label || 'المالك'),
          telegramChatId: String(r.telegram_chat_id),
          role: normalizeRecipientRole(r.recipient_role),
          prefs: normalizePrefs(r.notification_prefs),
        })),
      businessName: String(tenantRow?.business_name || tenantRow?.slug || tenantId),
      currencyCode,
      currencySymbol: resolveCurrencySymbol(currencyCode),
      moneyDigits,
      timeZone,
      cachedAt: now,
    };

    if (!options?.bypassCache) {
      if (this.cache.size >= MAX_CACHED_TENANTS) {
        const oldestKey = this.cache.keys().next().value;
        if (oldestKey) this.cache.delete(oldestKey);
      }
      this.cache.set(tenantId, bundle);
    }

    return bundle;
  }

  /**
   * Checks if tenant is known-disabled in cache without touching the database.
   * Returns `false` when cached as disabled or with 0 active recipients;
   * returns `true` if enabled OR not yet cached (cold lookup).
   */
  mightBeActive(tenantId: string): boolean {
    const existing = this.cache.get(tenantId);
    if (!existing) return true;
    if (Date.now() - existing.cachedAt >= CACHE_TTL_MS) return true;
    return existing.settings.enabled && existing.activeRecipients.length > 0;
  }

  /** Helper used to verify if tables exist in minimal PGlite harnesses */
  async hasSchemaTable(executor: OwnerAlertDbHandle): Promise<boolean> {
    const res = await sql<{ tbl: string | null }>`select to_regclass('public.owner_alert_outbox')::text as tbl`.execute(
      executor,
    );
    return Boolean(res.rows?.[0]?.tbl);
  }
}
