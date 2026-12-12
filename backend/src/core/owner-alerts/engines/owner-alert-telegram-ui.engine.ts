import { escapeHtml } from '../../../common/utils/escape-html';
import {
  OWNER_ALERT_PREF_META,
  isPrefEnabled,
  type OwnerAlertPrefKey,
  type OwnerAlertPrefs,
} from './owner-alert-prefs.engine';
import type { OwnerAlertSettingsModel } from './owner-alert-rules.engine';
import type { OwnerAlertQueryType, ChatRecipientContext } from '../services/owner-alert-query-cache.service';
import type { TelegramInlineButton, TelegramReplyMarkup } from '../services/owner-alert-telegram-client.service';

export const TG_BTN_SALES_TODAY = '📊 مبيعات اليوم';
export const TG_BTN_CASH_SHIFT = '💵 الخزنة والوردية';
export const TG_BTN_RADAR_TODAY = '🚨 رادار اليوم';
export const TG_BTN_STOCK_LOW = '📦 نواقص المخزن';
export const TG_BTN_CREDIT_SUPPLIERS = '💳 الآجل والموردين';
export const TG_BTN_MY_PREFS = '⚙️ إشعاراتي';
export const TG_BTN_SWITCH_BRANCH = '🏢 تبديل الفرع';

const BUTTON_TO_QUERY: Record<string, OwnerAlertQueryType> = {
  [TG_BTN_SALES_TODAY]: 'sales_today',
  [TG_BTN_CASH_SHIFT]: 'cash_shift',
  [TG_BTN_RADAR_TODAY]: 'radar_today',
  [TG_BTN_STOCK_LOW]: 'stock_low',
  [TG_BTN_CREDIT_SUPPLIERS]: 'credit_suppliers',
};

const VALID_QUERY_TYPES = new Set<string>(Object.values(BUTTON_TO_QUERY));

export function resolveQueryTypeFromButton(text: string): OwnerAlertQueryType | null {
  return BUTTON_TO_QUERY[String(text || '').trim()] ?? null;
}

export function isValidQueryType(value: string): value is OwnerAlertQueryType {
  return VALID_QUERY_TYPES.has(value);
}

/** Persistent Reply Keyboard attached on `/start` link success and `/menu`. */
export function buildMainReplyKeyboard(hasMultipleBranches: boolean): TelegramReplyMarkup {
  const rows: Array<Array<{ text: string }>> = [
    [{ text: TG_BTN_SALES_TODAY }, { text: TG_BTN_CASH_SHIFT }],
    [{ text: TG_BTN_RADAR_TODAY }, { text: TG_BTN_STOCK_LOW }],
    [{ text: TG_BTN_CREDIT_SUPPLIERS }, { text: TG_BTN_MY_PREFS }],
  ];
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

/** Inline preferences menu: grouped clearly with ✅/❌ per key + locked security_tamper row. */
export function buildPrefsInlineMarkup(
  recipientId: number,
  settings: OwnerAlertSettingsModel,
  prefs: OwnerAlertPrefs | null | undefined,
): { inline_keyboard: TelegramInlineButton[][] } {
  const rows: TelegramInlineButton[][] = [];
  const groups: Array<{ id: 'fraud' | 'shift' | 'reports' | 'ops'; header: string }> = [
    { id: 'fraud', header: '── تنبيهات كشف التلاعب ──' },
    { id: 'shift', header: '── الورديات والخزنة ──' },
    { id: 'reports', header: '── التقارير المجدولة ──' },
    { id: 'ops', header: '── تنبيهات التشغيل الذكية ──' },
  ];

  for (const grp of groups) {
    rows.push([{ text: grp.header, callback_data: 'p:noop' }]);
    const items = OWNER_ALERT_PREF_META.filter((m) => m.group === grp.id);
    for (let i = 0; i < items.length; i += 2) {
      const pair = items.slice(i, i + 2).map((item) => {
        const on = isPrefEnabled(settings, prefs, item.key);
        return {
          text: `${on ? '✅' : '❌'} ${item.labelAr}`,
          callback_data: `p:t:${recipientId}:${item.key}`,
        };
      });
      rows.push(pair);
    }
  }

  // Always show locked tamper-protection notice (non-disableable)
  rows.push([{ text: '🔒 تنبيه التخريب الصامت (مقفول أمنياً)', callback_data: 'p:locked' }]);
  return { inline_keyboard: rows };
}

export function buildPrefsMenuText(businessName: string, recipientLabel: string): string {
  return [
    '<b>⚙️ إعدادات إشعاراتي — رادار المالك</b>',
    `<b>المنشأة:</b> ${escapeHtml(businessName)}`,
    `<b>الجهاز:</b> ${escapeHtml(recipientLabel)}`,
    '━━━━━━━━━━━━━━━━━',
    'اضغط على أي تنبيه لتفعيله (✅) أو إيقافه (❌) لهذا الجهاز فقط.',
    '<i>ملاحظة: تنبيه التخريب الصامت (تعديل قواعد الحماية) مقفول أمنياً ولا يمكن تعطيله أبداً.</i>',
  ].join('\n');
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
