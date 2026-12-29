import { AppError } from '../../../common/errors/app-error';

/**
 * Week-1 van feature lock: Pre-Sales (booking + delivery), BOGO
 * free-bonus promotions and automatic commission payout ship
 * DISABLED for a new van client. Each feature is a tenant setting
 * that defaults to off — a missing row, an unparseable value, or
 * anything other than an explicit true reads as off — and only a
 * tenant admin turning the setting on (van admin settings dialog)
 * enables it. The backend gates are authoritative; the UI merely
 * hides what the backend would refuse.
 */
export const VAN_FEATURE_SETTING_KEYS = {
  preSales: 'vanPreSalesEnabled',
  bogo: 'vanBogoEnabled',
  autoCommission: 'vanAutoCommissionEnabled',
} as const;

export type VanFeatureKey = keyof typeof VAN_FEATURE_SETTING_KEYS;

export interface VanFeatureFlags {
  preSales: boolean;
  bogo: boolean;
  autoCommission: boolean;
}

export const VAN_FEATURE_DISABLED_MESSAGES: Record<VanFeatureKey, string> = {
  preSales:
    'البيع المسبق (Pre-Sales) غير مفعّل لهذه الشركة حالياً — يتم البيع والتسليم من سيارة المندوب مباشرة. يمكن للإدارة تفعيله من إعدادات الفان.',
  bogo: 'عروض البونص المجاني (BOGO) غير مفعّلة لهذه المنشأة حالياً — صرف البونص العيني غير متاح إلا بعد تفعيل العروض من إعدادات الفان.',
  autoCommission:
    'صرف العمولة التلقائي غير مفعّل لهذه الشركة حالياً — تُراجَع العمولات يدوياً وتُسجَّل من دفتر المندوب المالي. يمكن للإدارة تفعيله من إعدادات الفان.',
};

function parseSettingBoolean(value: unknown): boolean {
  if (value == null || String(value).trim() === '') return false;
  let parsed: unknown = value;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      parsed = value;
    }
  }
  return parsed === true || parsed === 'true' || parsed === 1 || parsed === '1';
}

/** All three week-1 flags for a tenant; missing rows read as off. */
export async function getVanFeatureFlags(queryable: any, tenantId: string): Promise<VanFeatureFlags> {
  const keys = Object.values(VAN_FEATURE_SETTING_KEYS);
  let rows: Array<{ key: string; value: unknown }> = [];
  try {
    rows = await queryable
      .selectFrom('settings')
      .select(['key', 'value'])
      .where('tenant_id', '=', tenantId)
      .where('key', 'in', keys)
      .execute();
  } catch {
    // A settings read failure must fail closed (features off), never
    // silently enable a locked week-1 feature.
    rows = [];
  }
  const byKey = new Map(rows.map((row) => [row.key, row.value]));
  return {
    preSales: parseSettingBoolean(byKey.get(VAN_FEATURE_SETTING_KEYS.preSales)),
    bogo: parseSettingBoolean(byKey.get(VAN_FEATURE_SETTING_KEYS.bogo)),
    autoCommission: parseSettingBoolean(byKey.get(VAN_FEATURE_SETTING_KEYS.autoCommission)),
  };
}

export async function isVanFeatureEnabled(queryable: any, tenantId: string, feature: VanFeatureKey): Promise<boolean> {
  const flags = await getVanFeatureFlags(queryable, tenantId);
  return flags[feature];
}

/** Refuse a locked week-1 feature with a clear, specific message. */
export async function assertVanFeatureEnabled(queryable: any, tenantId: string, feature: VanFeatureKey): Promise<void> {
  if (!(await isVanFeatureEnabled(queryable, tenantId, feature))) {
    throw new AppError(VAN_FEATURE_DISABLED_MESSAGES[feature], 'VAN_FEATURE_DISABLED', 403);
  }
}
