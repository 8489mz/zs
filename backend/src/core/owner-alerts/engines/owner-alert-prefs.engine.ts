import type { OwnerAlertSettingsModel } from './owner-alert-rules.engine';

/**
 * Owner Radar notification preference & recipient-role RBAC engine (pure, no I/O).
 *
 * Effective switch for (recipient, key) = isPrefAllowedForRole(recipient.role, key)
 *   AND (recipient.prefs[key] ?? tenant default).
 * `security_tamper` is locked ON for `owner` recipients only and can never be disabled.
 * `warehouse_keeper` and `purchasing_officer` are strictly isolated from financial/fraud alerts
 * and queries across keyboard, webhook commands, callback queries, and outbox fan-out.
 */

export const OWNER_ALERT_RECIPIENT_ROLES = ['owner', 'warehouse_keeper', 'purchasing_officer'] as const;

export type OwnerAlertRecipientRole = (typeof OWNER_ALERT_RECIPIENT_ROLES)[number];

export const RECIPIENT_ROLE_LABELS_AR: Record<OwnerAlertRecipientRole, string> = {
  owner: 'المالك (كامل الصلاحيات)',
  warehouse_keeper: 'أمين مخزن (كشف التحميل فقط)',
  purchasing_officer: 'مسؤول مشتريات (النواقص والطلبات فقط)',
};

const RECIPIENT_ROLE_SET = new Set<string>(OWNER_ALERT_RECIPIENT_ROLES);

export function isOwnerAlertRecipientRole(value: unknown): value is OwnerAlertRecipientRole {
  return typeof value === 'string' && RECIPIENT_ROLE_SET.has(value);
}

export function normalizeRecipientRole(value: unknown): OwnerAlertRecipientRole {
  return isOwnerAlertRecipientRole(value) ? value : 'owner';
}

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
  'stock_replenish',
  'stock_purchase_needed',
  'stock_imminent_out',
  'van_radar',
] as const;

export type OwnerAlertPrefKey = (typeof OWNER_ALERT_PREF_KEYS)[number];

/** Locked alert type: never part of the preference map, delivered to `owner` recipients only. */
export const LOCKED_ALERT_TYPES = ['security_tamper'] as const;

export type OwnerAlertPrefs = Partial<Record<OwnerAlertPrefKey, boolean>>;

export interface OwnerAlertPrefMeta {
  key: OwnerAlertPrefKey;
  labelAr: string;
  group: 'fraud' | 'shift' | 'reports' | 'ops' | 'stock';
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
  { key: 'van_radar', labelAr: 'رادار مناديب الفان (شبهات ميدانية)', group: 'fraud', tamperSensitive: true },
  { key: 'shift_shortage', labelAr: 'عجز الوردية', group: 'shift', tamperSensitive: true },
  { key: 'shift_digest', labelAr: 'ملخص الوردية (Z-Report)', group: 'shift', tamperSensitive: false },
  { key: 'daily_digest', labelAr: 'الملخص التنفيذي اليومي', group: 'reports', tamperSensitive: false },
  { key: 'morning_brief', labelAr: 'موجز السيولة الصباحي', group: 'reports', tamperSensitive: false },
  { key: 'weekly_pulse', labelAr: 'نبض الأسبوع', group: 'reports', tamperSensitive: false },
  { key: 'late_shift_open', labelAr: 'تأخر فتح الوردية', group: 'ops', tamperSensitive: false },
  { key: 'zero_sale_gap', labelAr: 'سكون الكاشير', group: 'ops', tamperSensitive: false },
  { key: 'stock_replenish', labelAr: 'تزويد المحل', group: 'stock', tamperSensitive: false },
  { key: 'stock_purchase_needed', labelAr: 'طلبات الشراء من الموردين', group: 'stock', tamperSensitive: false },
  { key: 'stock_imminent_out', labelAr: 'نواقص وشيكة النفاد', group: 'stock', tamperSensitive: false },
];

const PREF_KEY_SET = new Set<string>(OWNER_ALERT_PREF_KEYS);

const WAREHOUSE_KEEPER_PREFS = new Set<OwnerAlertPrefKey>(['stock_replenish']);
const PURCHASING_OFFICER_PREFS = new Set<OwnerAlertPrefKey>(['stock_purchase_needed', 'stock_imminent_out']);

export function isOwnerAlertPrefKey(value: unknown): value is OwnerAlertPrefKey {
  return typeof value === 'string' && PREF_KEY_SET.has(value);
}

export function isLockedAlertType(value: unknown): boolean {
  return typeof value === 'string' && (LOCKED_ALERT_TYPES as readonly string[]).includes(value);
}

export function prefMetaFor(key: OwnerAlertPrefKey): OwnerAlertPrefMeta {
  return OWNER_ALERT_PREF_META.find((m) => m.key === key) as OwnerAlertPrefMeta;
}

/** Strict RBAC gate: which notification keys a recipient role is allowed to receive or toggle. */
export function isPrefAllowedForRole(role: OwnerAlertRecipientRole, key: OwnerAlertPrefKey): boolean {
  if (role === 'owner') return true;
  if (role === 'warehouse_keeper') return WAREHOUSE_KEEPER_PREFS.has(key);
  if (role === 'purchasing_officer') return PURCHASING_OFFICER_PREFS.has(key);
  return false;
}

/** Strict RBAC gate: which Telegram instant queries a recipient role may execute. */
export function isQueryAllowedForRole(
  role: OwnerAlertRecipientRole,
  queryType: 'sales_today' | 'cash_shift' | 'radar_today' | 'stock_low' | 'credit_suppliers',
): boolean {
  if (role === 'owner') return true;
  return queryType === 'stock_low';
}

/** Security tamper & silent-monitoring alerts belong strictly to `owner` recipients. */
export function canReceiveSecurityTamper(role: OwnerAlertRecipientRole | undefined): boolean {
  return normalizeRecipientRole(role) === 'owner';
}

export function filterOwnerRecipients<R extends { role?: OwnerAlertRecipientRole }>(recipients: readonly R[]): R[] {
  return recipients.filter((r) => canReceiveSecurityTamper(r.role));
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
    case 'stock_replenish':
      return settings.stockReplenishAlertEnabled;
    case 'stock_purchase_needed':
      return settings.stockPurchaseAlertEnabled;
    case 'stock_imminent_out':
      return settings.stockImminentAlertEnabled;
    case 'van_radar':
      // No tenant column: the master owner-alerts switch plus the
      // per-recipient pref govern van radar. Default ON for owner
      // recipients (warehouse/purchasing roles never receive it).
      return true;
  }
}

export function isPrefEnabled(
  settings: OwnerAlertSettingsModel,
  prefs: OwnerAlertPrefs | null | undefined,
  key: OwnerAlertPrefKey,
  role: OwnerAlertRecipientRole = 'owner',
): boolean {
  if (!isPrefAllowedForRole(role, key)) return false;
  const own = prefs?.[key];
  return typeof own === 'boolean' ? own : orgDefaultFor(settings, key);
}

/** Recipients whose role allows AND whose effective prefs enable EVERY listed key. */
export function selectRecipientsForAlert<R extends { prefs?: OwnerAlertPrefs | null; role?: OwnerAlertRecipientRole }>(
  settings: OwnerAlertSettingsModel,
  recipients: readonly R[],
  keys: readonly OwnerAlertPrefKey[],
): R[] {
  if (recipients.length === 0 || keys.length === 0) return [];
  return recipients.filter((r) => {
    const role = normalizeRecipientRole(r.role);
    return keys.every((k) => isPrefEnabled(settings, r.prefs, k, role));
  });
}

export type PrefToggleResult =
  | { ok: true; prefs: OwnerAlertPrefs; value: boolean }
  | { ok: false; reason: 'locked' | 'unknown_key' | 'role_forbidden' };

/** Flips (or sets) one preference; rejects `security_tamper`, unknown keys, and role-forbidden keys. */
export function applyPrefToggle(
  settings: OwnerAlertSettingsModel,
  current: OwnerAlertPrefs | null | undefined,
  key: string,
  desired?: boolean,
  role: OwnerAlertRecipientRole = 'owner',
): PrefToggleResult {
  if (isLockedAlertType(key)) return { ok: false, reason: 'locked' };
  if (!isOwnerAlertPrefKey(key)) return { ok: false, reason: 'unknown_key' };
  if (!isPrefAllowedForRole(role, key)) return { ok: false, reason: 'role_forbidden' };
  const value = typeof desired === 'boolean' ? desired : !isPrefEnabled(settings, current, key, role);
  return { ok: true, prefs: { ...(current || {}), [key]: value }, value };
}

/** Validates a full prefs payload coming from the web; rejects locked/unknown/role-forbidden keys. */
export function sanitizePrefsPayload(
  input: unknown,
  role: OwnerAlertRecipientRole = 'owner',
): { prefs: OwnerAlertPrefs; rejected: string[] } {
  const prefs: OwnerAlertPrefs = {};
  const rejected: string[] = [];
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    for (const [key, val] of Object.entries(input as Record<string, unknown>)) {
      if (isLockedAlertType(key) || !isOwnerAlertPrefKey(key) || typeof val !== 'boolean') {
        rejected.push(key);
        continue;
      }
      if (!isPrefAllowedForRole(role, key)) {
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

/** Fraud-detection switches turned OFF for an `owner` recipient (before -> after) => tamper alert payload. */
export function detectRecipientPrefTamper(
  settings: OwnerAlertSettingsModel,
  before: OwnerAlertPrefs | null | undefined,
  after: OwnerAlertPrefs | null | undefined,
  recipientLabel: string,
  role: OwnerAlertRecipientRole = 'owner',
): PrefTamperChange[] {
  if (role !== 'owner') return [];
  const changes: PrefTamperChange[] = [];
  for (const meta of OWNER_ALERT_PREF_META) {
    if (!meta.tamperSensitive) continue;
    if (isPrefEnabled(settings, before, meta.key, role) && !isPrefEnabled(settings, after, meta.key, role)) {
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
