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

export interface ActiveOwnerRecipient {
  id: number;
  label: string;
  telegramChatId: string;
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
  };
}

@Injectable()
export class OwnerAlertSettingsCacheService {
  private readonly cache = new Map<string, CachedOwnerAlertTenantBundle>();

  constructor(@Inject(KYSELY_DB) private readonly db: Kysely<Database>) {}

  invalidate(tenantId: string): void {
    this.cache.delete(tenantId);
  }

  clearAll(): void {
    this.cache.clear();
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
        .select(['id', 'label', 'telegram_chat_id'])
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
