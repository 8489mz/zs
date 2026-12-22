export const ACTIVE_SEASONAL_THEME_IDS = ['ramadan', 'eid_fitr', 'eid_adha', 'hijri_new_year', 'new_year'] as const;

export type ActiveSeasonalThemeId = (typeof ACTIVE_SEASONAL_THEME_IDS)[number];
export type RemoteSeasonalThemeValue = ActiveSeasonalThemeId | 'none';

export const ALLOWED_REMOTE_SEASONAL_THEMES = ['none', ...ACTIVE_SEASONAL_THEME_IDS] as const;

export const SEASONAL_THEME_SETTING_KEY = 'platform_seasonal_theme_config';

export interface StoredSeasonalThemeConfig {
  activeTheme: RemoteSeasonalThemeValue;
  startsAt: string | null;
  endsAt: string | null;
  customGreetingAr: string | null;
  customGreetingEn: string | null;
  updatedAt: string | null;
  updatedBy?: number | null;
}

export interface PublicSeasonalThemeResponse {
  activeTheme: RemoteSeasonalThemeValue;
  startsAt: string | null;
  endsAt: string | null;
  customGreetingAr: string | null;
  customGreetingEn: string | null;
  updatedAt: string | null;
}

const ACTIVE_SET = new Set<string>(ACTIVE_SEASONAL_THEME_IDS);

export function normalizeRemoteSeasonalThemeValue(value: unknown): RemoteSeasonalThemeValue {
  if (typeof value !== 'string') return 'none';
  const cleaned = value.trim().toLowerCase();
  if (cleaned === 'none' || cleaned === 'default' || cleaned === '') return 'none';
  return ACTIVE_SET.has(cleaned) ? (cleaned as ActiveSeasonalThemeId) : 'none';
}

export function sanitizeSeasonalGreeting(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/[\r\n\t<>]+/g, ' ').trim();
  if (!cleaned) return null;
  return cleaned.slice(0, 140);
}

export function normalizeSeasonalDateString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const parsed = Date.parse(`${trimmed}T00:00:00.000Z`);
    return Number.isNaN(parsed) ? null : trimmed;
  }
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) return null;
  return new Date(parsed).toISOString();
}

export function createEmptySeasonalThemeConfig(): StoredSeasonalThemeConfig {
  return {
    activeTheme: 'none',
    startsAt: null,
    endsAt: null,
    customGreetingAr: null,
    customGreetingEn: null,
    updatedAt: null,
    updatedBy: null,
  };
}

export function parseStoredSeasonalThemeConfig(rawValue: unknown): StoredSeasonalThemeConfig {
  if (!rawValue) return createEmptySeasonalThemeConfig();
  let parsed: unknown = rawValue;
  if (typeof rawValue === 'string') {
    try {
      parsed = JSON.parse(rawValue);
    } catch {
      return createEmptySeasonalThemeConfig();
    }
  }
  if (!parsed || typeof parsed !== 'object') {
    return createEmptySeasonalThemeConfig();
  }
  const obj = parsed as Record<string, unknown>;
  return {
    activeTheme: normalizeRemoteSeasonalThemeValue(obj.activeTheme),
    startsAt: normalizeSeasonalDateString(obj.startsAt),
    endsAt: normalizeSeasonalDateString(obj.endsAt),
    customGreetingAr: sanitizeSeasonalGreeting(obj.customGreetingAr),
    customGreetingEn: sanitizeSeasonalGreeting(obj.customGreetingEn),
    updatedAt: typeof obj.updatedAt === 'string' && obj.updatedAt.trim() ? obj.updatedAt.trim() : null,
    updatedBy: typeof obj.updatedBy === 'number' && Number.isFinite(obj.updatedBy) ? obj.updatedBy : null,
  };
}

export function toPublicSeasonalThemeResponse(config: StoredSeasonalThemeConfig): PublicSeasonalThemeResponse {
  return {
    activeTheme: config.activeTheme,
    startsAt: config.startsAt,
    endsAt: config.endsAt,
    customGreetingAr: config.customGreetingAr,
    customGreetingEn: config.customGreetingEn,
    updatedAt: config.updatedAt,
  };
}
