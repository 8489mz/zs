import type { OwnerAlertSettingsModel } from './owner-alert-rules.engine';

/**
 * Owner Radar notification preference engine (pure, no I/O).
 *
 * Effective switch for (recipient, key) = recipient.prefs[key] ?? tenant default.
 * `security_tamper` is NOT a preference: it is locked ON for every recipient and can never be
 * disabled from the web screen or from Telegram.
 */

export const OWNER_ALERT_PREF_KEYS = [
  'sale_cancelled',
  'sale_edited',
  'manual_discount',
  'below_cost',
  'cash_return',
  'stock_adjustment',
  'shift_digest',
  'shift_shortage',
  'velocity',
  'daily_digest',
  'morning_brief',
  'weekly_pulse',
  'late_shift_open',
  'zero_sale_gap',
] as const;

export type OwnerAlertPrefKey = (typeof OWNER_ALERT_PREF_KEYS)[number];

/** Locked alert type: never part of the preference map. */
export const LOCKED_ALERT_TYPES = ['security_tamper'] as const;

export type OwnerAlertPrefs = Partial<Record<OwnerAlertPrefKey, boolean>>;

export interface OwnerAlertPrefMeta {
  key: OwnerAlertPrefKey;
  labelAr: string;
  group: 'fraud' | 'shift' | 'reports' | 'ops';
  /** Disabling this one weakens fraud detection (stealth-sabotage guard). */
  tamperSensitive: boolean;
}

export const OWNER_ALERT_PREF_META: readonly OwnerAlertPrefMeta[] = [
  { key: 'sale_cancelled', labelAr: 'إلغاء فاتورة', group: 'fraud', tamperSensitive: true },
  { key: 'sale_edited', labelAr: 'تعديل فاتورة', group: 'fraud', tamperSensitive: true },
  { key: 'manual_discount', labelAr: 'خصم يدوي فوق الحد', group: 'fraud', tamperSensitive: true },
  { key: 'below_cost', labelAr: 'بيع تحت التكلفة / تعديل السعر', group: 'fraud', tamperSensitive: true },
  { key: 'cash_return', labelAr: 'مرتجع / استبدال نقدي', group: 'fraud', tamperSensitive: true },
  { key: 'stock_adjustment', labelAr: 'تعديل مخزون / تالف', group: 'fraud', tamperSensitive: true },
  { key: 'velocity', labelAr: 'تكرار العمليات بالوردية', group: 'fraud', tamperSensitive: true },
  { key: 'shift_shortage', labelAr: 'عجز الوردية', group: 'shift', tamperSensitive: true },
  { key: 'shift_digest', labelAr: 'ملخص الوردية (Z-Report)', group: 'shift', tamperSensitive: false },
  { key: 'daily_digest', labelAr: 'الملخص التنفيذي اليومي', group: 'reports', tamperSensitive: false },
  { key: 'morning_brief', labelAr: 'موجز السيولة الصباحي', group: 'reports', tamperSensitive: false },
  { key: 'weekly_pulse', labelAr: 'نبض الأسبوع', group: 'reports', tamperSensitive: false },
  { key: 'late_shift_open', labelAr: 'تأخر فتح الوردية', group: 'ops', tamperSensitive: false },
  { key: 'zero_sale_gap', labelAr: 'سكون الكاشير', group: 'ops', tamperSensitive: false },
];

const PREF_KEY_SET = new Set<string>(OWNER_ALERT_PREF_KEYS);

export function isOwnerAlertPrefKey(value: unknown): value is OwnerAlertPrefKey {
  return typeof value === 'string' && PREF_KEY_SET.has(value);
}

export function isLockedAlertType(value: unknown): boolean {
  return typeof value === 'string' && (LOCKED_ALERT_TYPES as readonly string[]).includes(value);
}

export function prefMetaFor(key: OwnerAlertPrefKey): OwnerAlertPrefMeta {
  return OWNER_ALERT_PREF_META.find((m) => m.key === key) as OwnerAlertPrefMeta;
}

/** Tolerant JSONB parse: drops unknown keys (incl. `security_tamper`) and non-boolean values. */
export function normalizePrefs(raw: unknown): OwnerAlertPrefs | null {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const out: OwnerAlertPrefs = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (isOwnerAlertPrefKey(key) && typeof val === 'boolean') out[key] = val;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** Tenant-wide default for a preference key (the switch the owner sets on the web screen). */
export function orgDefaultFor(settings: OwnerAlertSettingsModel, key: OwnerAlertPrefKey): boolean {
  switch (key) {
    case 'sale_cancelled':
      return settings.alertOnSaleCancel;
    case 'sale_edited':
      return settings.alertOnSaleEdit;
    case 'manual_discount':
      return settings.alertOnManualDiscount;
    case 'below_cost':
      return settings.alertOnBelowCost;
    case 'cash_return':
      return settings.alertOnReturn;
    case 'stock_adjustment':
      return settings.alertOnNegativeStock;
    case 'shift_digest':
      return settings.alertOnShiftCloseDigest;
    case 'shift_shortage':
      return settings.alertOnShiftShortage;
    case 'velocity':
      return settings.alertOnVelocity;
    case 'daily_digest':
      return settings.dailyDigestEnabled;
    case 'morning_brief':
      return settings.morningBriefEnabled;
    case 'weekly_pulse':
      return settings.weeklyPulseEnabled;
    case 'late_shift_open':
      return settings.lateShiftOpenEnabled;
    case 'zero_sale_gap':
      return settings.zeroSaleGapEnabled;
  }
}

export function isPrefEnabled(
  settings: OwnerAlertSettingsModel,
  prefs: OwnerAlertPrefs | null | undefined,
  key: OwnerAlertPrefKey,
): boolean {
  const own = prefs?.[key];
  return typeof own === 'boolean' ? own : orgDefaultFor(settings, key);
}

/** Recipients that want EVERY listed key (e.g. an invoice edit needs `sale_edited` + `manual_discount`). */
export function selectRecipientsForAlert<R extends { prefs?: OwnerAlertPrefs | null }>(
  settings: OwnerAlertSettingsModel,
  recipients: readonly R[],
  keys: readonly OwnerAlertPrefKey[],
): R[] {
  if (recipients.length === 0 || keys.length === 0) return [];
  return recipients.filter((r) => keys.every((k) => isPrefEnabled(settings, r.prefs, k)));
}

export type PrefToggleResult =
  | { ok: true; prefs: OwnerAlertPrefs; value: boolean }
  | { ok: false; reason: 'locked' | 'unknown_key' };

/** Flips (or sets) one preference; `security_tamper` and unknown keys are rejected. */
export function applyPrefToggle(
  settings: OwnerAlertSettingsModel,
  current: OwnerAlertPrefs | null | undefined,
  key: string,
  desired?: boolean,
): PrefToggleResult {
  if (isLockedAlertType(key)) return { ok: false, reason: 'locked' };
  if (!isOwnerAlertPrefKey(key)) return { ok: false, reason: 'unknown_key' };
  const value = typeof desired === 'boolean' ? desired : !isPrefEnabled(settings, current, key);
  return { ok: true, prefs: { ...(current || {}), [key]: value }, value };
}

/** Validates a full prefs payload coming from the web; rejects locked/unknown keys. */
export function sanitizePrefsPayload(input: unknown): { prefs: OwnerAlertPrefs; rejected: string[] } {
  const prefs: OwnerAlertPrefs = {};
  const rejected: string[] = [];
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    for (const [key, val] of Object.entries(input as Record<string, unknown>)) {
      if (isLockedAlertType(key) || !isOwnerAlertPrefKey(key) || typeof val !== 'boolean') {
        rejected.push(key);
        continue;
      }
      prefs[key] = val;
    }
  }
  return { prefs, rejected };
}

export interface PrefTamperChange {
  field: string;
  labelAr: string;
  oldValue: string;
  newValue: string;
}

/** Fraud-detection switches turned OFF for a recipient (before -> after) => tamper alert payload. */
export function detectRecipientPrefTamper(
  settings: OwnerAlertSettingsModel,
  before: OwnerAlertPrefs | null | undefined,
  after: OwnerAlertPrefs | null | undefined,
  recipientLabel: string,
): PrefTamperChange[] {
  const changes: PrefTamperChange[] = [];
  for (const meta of OWNER_ALERT_PREF_META) {
    if (!meta.tamperSensitive) continue;
    if (isPrefEnabled(settings, before, meta.key) && !isPrefEnabled(settings, after, meta.key)) {
      changes.push({
        field: `recipient_pref:${meta.key}`,
        labelAr: `${meta.labelAr} (المستلم: ${recipientLabel})`,
        oldValue: 'مفعّل',
        newValue: 'معطّل',
      });
    }
  }
  return changes;
}
