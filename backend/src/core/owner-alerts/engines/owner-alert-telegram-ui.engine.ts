import { escapeHtml } from '../../../common/utils/escape-html';
import {
  OWNER_ALERT_PREF_META,
  isPrefAllowedForRole,
  isPrefEnabled,
  type OwnerAlertPrefKey,
  type OwnerAlertPrefs,
  type OwnerAlertRecipientRole,
} from './owner-alert-prefs.engine';
import type { OwnerAlertSettingsModel } from './owner-alert-rules.engine';
import type { OwnerAlertQueryType, ChatRecipientContext } from '../services/owner-alert-query-cache.service';
import type { TelegramInlineButton, TelegramReplyMarkup } from '../services/owner-alert-telegram-client.service';

export const TG_BTN_SALES_TODAY = '📊 مبيعات اليوم';
export const TG_BTN_CASH_SHIFT = '💵 الخزنة والوردية';
export const TG_BTN_RADAR_TODAY = '🚨 رادار اليوم';
export const TG_BTN_STOCK_LOW = '📦 نواقص المخزن';
export const TG_BTN_WAREHOUSE_LOAD = '📦 كشف التحميل للمحل';
export const TG_BTN_PURCHASE_STOCK = '📦 النواقص والمشتريات';
export const TG_BTN_CREDIT_SUPPLIERS = '💳 الآجل والموردين';
export const TG_BTN_MY_PREFS = '⚙️ إشعاراتي';
export const TG_BTN_SWITCH_BRANCH = '🏢 تبديل الفرع';

const BUTTON_TO_QUERY: Record<string, OwnerAlertQueryType> = {
  [TG_BTN_SALES_TODAY]: 'sales_today',
  [TG_BTN_CASH_SHIFT]: 'cash_shift',
  [TG_BTN_RADAR_TODAY]: 'radar_today',
  [TG_BTN_STOCK_LOW]: 'stock_low',
  [TG_BTN_WAREHOUSE_LOAD]: 'stock_low',
  [TG_BTN_PURCHASE_STOCK]: 'stock_low',
  [TG_BTN_CREDIT_SUPPLIERS]: 'credit_suppliers',
};

const VALID_QUERY_TYPES = new Set<string>(Object.values(BUTTON_TO_QUERY));

export function resolveQueryTypeFromButton(text: string): OwnerAlertQueryType | null {
  return BUTTON_TO_QUERY[String(text || '').trim()] ?? null;
}

export function isValidQueryType(value: string): value is OwnerAlertQueryType {
  return VALID_QUERY_TYPES.has(value);
}

/** Role-aware persistent Reply Keyboard attached on `/start` link success and `/menu`. */
export function buildMainReplyKeyboard(
  hasMultipleBranches: boolean,
  role: OwnerAlertRecipientRole = 'owner',
): TelegramReplyMarkup {
  let rows: Array<Array<{ text: string }>>;

  if (role === 'warehouse_keeper') {
    // Strictly operational warehouse pickup sheet ONLY — zero financial/sales/prefs buttons
    rows = [[{ text: TG_BTN_WAREHOUSE_LOAD }]];
  } else if (role === 'purchasing_officer') {
    // Strictly purchasing shortages + scoped prefs ONLY — zero sales/cash/radar/credit buttons
    rows = [[{ text: TG_BTN_PURCHASE_STOCK }, { text: TG_BTN_MY_PREFS }]];
  } else {
    rows = [
      [{ text: TG_BTN_SALES_TODAY }, { text: TG_BTN_CASH_SHIFT }],
      [{ text: TG_BTN_RADAR_TODAY }, { text: TG_BTN_STOCK_LOW }],
      [{ text: TG_BTN_CREDIT_SUPPLIERS }, { text: TG_BTN_MY_PREFS }],
    ];
  }

  if (hasMultipleBranches) {
    rows.push([{ text: TG_BTN_SWITCH_BRANCH }]);
  }
  return {
    keyboard: rows,
    resize_keyboard: true,
    is_persistent: true,
  };
}

/** Inline refresh button placed below every instant-query reply. */
export function buildQueryRefreshMarkup(queryType: OwnerAlertQueryType): { inline_keyboard: TelegramInlineButton[][] } {
  return {
    inline_keyboard: [[{ text: '🔄 تحديث', callback_data: `q:r:${queryType}` }]],
  };
}

/** Role-filtered inline preferences menu: only exposes switches allowed for this recipient's role. */
export function buildPrefsInlineMarkup(
  recipientId: number,
  settings: OwnerAlertSettingsModel,
  prefs: OwnerAlertPrefs | null | undefined,
  role: OwnerAlertRecipientRole = 'owner',
): { inline_keyboard: TelegramInlineButton[][] } {
  const rows: TelegramInlineButton[][] = [];
  const groups: Array<{ id: 'fraud' | 'shift' | 'reports' | 'ops' | 'stock'; header: string }> = [
    { id: 'fraud', header: '── تنبيهات كشف التلاعب ──' },
    { id: 'shift', header: '── الورديات والخزنة ──' },
    { id: 'reports', header: '── التقارير المجدولة ──' },
    { id: 'ops', header: '── تنبيهات التشغيل الذكية ──' },
    { id: 'stock', header: '── تنبيهات المخزون والإمداد ──' },
  ];

  for (const grp of groups) {
    const items = OWNER_ALERT_PREF_META.filter((m) => m.group === grp.id && isPrefAllowedForRole(role, m.key));
    if (items.length === 0) continue;
    rows.push([{ text: grp.header, callback_data: 'p:noop' }]);
    for (let i = 0; i < items.length; i += 2) {
      const pair = items.slice(i, i + 2).map((item) => {
        const on = isPrefEnabled(settings, prefs, item.key, role);
        return {
          text: `${on ? '✅' : '❌'} ${item.labelAr}`,
          callback_data: `p:t:${recipientId}:${item.key}`,
        };
      });
      rows.push(pair);
    }
  }

  // Only show locked tamper-protection notice to owners
  if (role === 'owner') {
    rows.push([{ text: '🔒 تنبيه التخريب الصامت (مقفول أمنياً)', callback_data: 'p:locked' }]);
  }
  return { inline_keyboard: rows };
}

export function buildPrefsMenuText(
  businessName: string,
  recipientLabel: string,
  role: OwnerAlertRecipientRole = 'owner',
): string {
  const lines = [
    '<b>⚙️ إعدادات إشعاراتي — رادار المالك</b>',
    `<b>المنشأة:</b> ${escapeHtml(businessName)}`,
    `<b>الجهاز:</b> ${escapeHtml(recipientLabel)}`,
    '━━━━━━━━━━━━━━━━━',
    'اضغط على أي تنبيه لتفعيله (✅) أو إيقافه (❌) لهذا الجهاز فقط.',
  ];
  if (role === 'owner') {
    lines.push('<i>ملاحظة: تنبيه التخريب الصامت (تعديل قواعد الحماية) مقفول أمنياً ولا يمكن تعطيله أبداً.</i>');
  }
  return lines.join('\n');
}

export function buildBranchSwitcherMarkup(
  recipients: readonly ChatRecipientContext[],
  activeRecipientId: number,
): { inline_keyboard: TelegramInlineButton[][] } {
  return {
    inline_keyboard: recipients.map((r) => [
      {
        text: `${r.recipientId === activeRecipientId ? '✅' : '🏢'} ${r.businessName}`,
        callback_data: `b:s:${r.recipientId}`,
      },
    ]),
  };
}

export function buildBranchSwitcherText(activeBusinessName: string): string {
  return [
    '<b>🏢 تبديل المنشأة / الفرع النشط للاستعلام</b>',
    `<b>المنشأة الحالية:</b> ${escapeHtml(activeBusinessName)}`,
    '━━━━━━━━━━━━━━━━━',
    'اختر المنشأة التي ترغب في استعراض تقاريرها وأرقامها الفورية:',
  ].join('\n');
}

export type ParsedCallbackAction =
  | { kind: 'refresh'; queryType: OwnerAlertQueryType }
  | { kind: 'toggle_pref'; recipientId: number; prefKey: OwnerAlertPrefKey }
  | { kind: 'locked_pref' }
  | { kind: 'switch_branch'; recipientId: number }
  | { kind: 'noop' }
  | { kind: 'unknown' };

export function parseTelegramCallbackData(data: string | undefined): ParsedCallbackAction {
  const raw = String(data || '').trim();
  if (!raw || raw === 'p:noop') return { kind: 'noop' };
  if (raw === 'p:locked') return { kind: 'locked_pref' };

  if (raw.startsWith('q:r:')) {
    const queryType = raw.slice(4);
    if (isValidQueryType(queryType)) return { kind: 'refresh', queryType };
    return { kind: 'unknown' };
  }

  if (raw.startsWith('p:t:')) {
    const parts = raw.split(':');
    if (parts.length === 4) {
      const recipientId = Number(parts[2]);
      const prefKey = parts[3];
      if (prefKey === 'security_tamper') return { kind: 'locked_pref' };
      if (Number.isInteger(recipientId) && recipientId > 0) {
        return { kind: 'toggle_pref', recipientId, prefKey: prefKey as OwnerAlertPrefKey };
      }
    }
    return { kind: 'unknown' };
  }

  if (raw.startsWith('b:s:')) {
    const recipientId = Number(raw.slice(4));
    if (Number.isInteger(recipientId) && recipientId > 0) {
      return { kind: 'switch_branch', recipientId };
    }
    return { kind: 'unknown' };
  }

  return { kind: 'unknown' };
}
