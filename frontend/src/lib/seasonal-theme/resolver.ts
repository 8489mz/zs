import { resolveOfflineCalendarSeason } from './calendar';
import {
  getSeasonalThemeDefinition,
  normalizeActiveSeasonalThemeId,
  normalizeSeasonalThemeId,
} from './presets';
import type {
  ActiveSeasonalThemeId,
  ResolvedSeasonalThemeState,
  SeasonalThemeId,
  SeasonalThemeRemoteConfig,
  SeasonalThemeResolutionInput,
  SeasonalThemeResolutionSource,
} from './types';

function parseDateBound(raw: string | null | undefined, endOfDay: boolean): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  // Support date-only YYYY-MM-DD cleanly across timezones
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const [y, m, d] = trimmed.split('-').map(Number);
    const dt = endOfDay
      ? new Date(y, m - 1, d, 23, 59, 59, 999)
      : new Date(y, m - 1, d, 0, 0, 0, 0);
    return Number.isNaN(dt.getTime()) ? null : dt.getTime();
  }
  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? null : parsed;
}

export function isRemoteConfigActiveAt(
  config: SeasonalThemeRemoteConfig | null | undefined,
  now: Date = new Date(),
): ActiveSeasonalThemeId | null {
  if (!config) return null;
  const active = normalizeActiveSeasonalThemeId(config.activeTheme);
  if (!active) return null;

  const nowMs = now.getTime();
  if (Number.isNaN(nowMs)) return null;

  const startsAtMs = parseDateBound(config.startsAt, false);
  const endsAtMs = parseDateBound(config.endsAt, true);

  if (startsAtMs !== null && endsAtMs !== null && startsAtMs > endsAtMs) {
    return null;
  }
  if (startsAtMs !== null && nowMs < startsAtMs) {
    return null;
  }
  if (endsAtMs !== null && nowMs > endsAtMs) {
    return null;
  }
  return active;
}

function cleanGreeting(value: string | null | undefined): string {
  if (typeof value !== 'string') return '';
  return value.replace(/[\r\n\t<>]+/g, ' ').trim().slice(0, 140);
}

/**
 * Strict Theme Resolution Priority:
 * 1. User preference to use original theme (`useOriginalTheme === true`) -> 'default' (beats ALL)
 * 2. Local admin live preview (`adminPreviewTheme`)
 * 3. Active central remote config (`remoteConfig` within its [startsAt, endsAt] window)
 * 4. Built-in offline fallback calendar (2026–2030)
 * 5. 'default'
 */
export function resolveSeasonalThemeState(
  input: SeasonalThemeResolutionInput,
): ResolvedSeasonalThemeState {
  const now = input.now ?? new Date();
  const normalizedPreview = input.adminPreviewTheme
    ? normalizeSeasonalThemeId(input.adminPreviewTheme)
    : null;
  const remoteActive = isRemoteConfigActiveAt(input.remoteConfig, now);
  const offlineSeason = resolveOfflineCalendarSeason(now);

  // Underlying scheduled theme (ignoring user's "original" opt-out and admin preview)
  const scheduledTheme: SeasonalThemeId = remoteActive ?? offlineSeason ?? 'default';

  let effectiveTheme: SeasonalThemeId = 'default';
  let source: SeasonalThemeResolutionSource = 'default';

  if (input.useOriginalTheme) {
    effectiveTheme = 'default';
    source = 'user_original';
  } else if (normalizedPreview) {
    effectiveTheme = normalizedPreview;
    source = 'admin_preview';
  } else if (remoteActive) {
    effectiveTheme = remoteActive;
    source = 'remote_config';
  } else if (offlineSeason) {
    effectiveTheme = offlineSeason;
    source = 'offline_calendar';
  }

  const def = getSeasonalThemeDefinition(effectiveTheme);
  const useRemoteGreetings =
    source === 'remote_config' && effectiveTheme !== 'default' && input.remoteConfig;
  const customAr = useRemoteGreetings ? cleanGreeting(input.remoteConfig?.customGreetingAr) : '';
  const customEn = useRemoteGreetings ? cleanGreeting(input.remoteConfig?.customGreetingEn) : '';

  const hasActiveSeason =
    scheduledTheme !== 'default' || (normalizedPreview !== null && normalizedPreview !== 'default');

  return {
    effectiveTheme,
    scheduledTheme,
    source,
    useOriginalTheme: Boolean(input.useOriginalTheme),
    adminPreviewTheme: normalizedPreview,
    greetingAr: effectiveTheme === 'default' ? '' : customAr || def.defaultGreetingAr,
    greetingEn: effectiveTheme === 'default' ? '' : customEn || def.defaultGreetingEn,
    hasActiveSeason,
    remoteConfig: input.remoteConfig ?? null,
  };
}
