'use strict';

/**
 * Electron Main-Process Offline Seasonal Calendar & Priority Resolver
 * Keeps exact parity with frontend/src/lib/seasonal-theme/{calendar,resolver}.ts
 * so Electron splash opens instantly with zero React/Backend dependency.
 */

const ACTIVE_SEASONAL_THEMES = ['ramadan', 'eid_fitr', 'eid_adha', 'hijri_new_year', 'new_year'];
const ALL_SEASONAL_THEMES = ['default', ...ACTIVE_SEASONAL_THEMES];

const ACTIVE_SET = new Set(ACTIVE_SEASONAL_THEMES);
const ALL_SET = new Set(ALL_SEASONAL_THEMES);

const OFFLINE_CALENDAR_WINDOWS = [
  // 2026
  { theme: 'new_year', start: '2025-12-25', end: '2026-01-05' },
  { theme: 'ramadan', start: '2026-02-18', end: '2026-03-19' },
  { theme: 'eid_fitr', start: '2026-03-20', end: '2026-03-24' },
  { theme: 'eid_adha', start: '2026-05-26', end: '2026-05-31' },
  { theme: 'hijri_new_year', start: '2026-06-16', end: '2026-06-19' },
  { theme: 'new_year', start: '2026-12-25', end: '2027-01-05' },
  // 2027
  { theme: 'ramadan', start: '2027-02-08', end: '2027-03-08' },
  { theme: 'eid_fitr', start: '2027-03-09', end: '2027-03-13' },
  { theme: 'eid_adha', start: '2027-05-16', end: '2027-05-21' },
  { theme: 'hijri_new_year', start: '2027-06-06', end: '2027-06-09' },
  { theme: 'new_year', start: '2027-12-25', end: '2028-01-05' },
  // 2028
  { theme: 'ramadan', start: '2028-01-28', end: '2028-02-25' },
  { theme: 'eid_fitr', start: '2028-02-26', end: '2028-03-01' },
  { theme: 'eid_adha', start: '2028-05-04', end: '2028-05-09' },
  { theme: 'hijri_new_year', start: '2028-05-25', end: '2028-05-28' },
  { theme: 'new_year', start: '2028-12-25', end: '2029-01-05' },
  // 2029
  { theme: 'ramadan', start: '2029-01-16', end: '2029-02-13' },
  { theme: 'eid_fitr', start: '2029-02-14', end: '2029-02-18' },
  { theme: 'eid_adha', start: '2029-04-23', end: '2029-04-28' },
  { theme: 'hijri_new_year', start: '2029-05-14', end: '2029-05-17' },
  { theme: 'new_year', start: '2029-12-25', end: '2030-01-05' },
  // 2030
  { theme: 'ramadan', start: '2030-01-06', end: '2030-02-03' },
  { theme: 'eid_fitr', start: '2030-02-04', end: '2030-02-08' },
  { theme: 'eid_adha', start: '2030-04-13', end: '2030-04-18' },
  { theme: 'hijri_new_year', start: '2030-05-03', end: '2030-05-06' },
  { theme: 'new_year', start: '2030-12-25', end: '2031-01-05' },
];

function normalizeThemeId(value) {
  if (typeof value !== 'string') return null;
  const cleaned = value.trim().toLowerCase();
  if (cleaned === 'none') return 'default';
  return ALL_SET.has(cleaned) ? cleaned : null;
}

function normalizeActiveThemeId(value) {
  if (typeof value !== 'string') return null;
  const cleaned = value.trim().toLowerCase();
  return ACTIVE_SET.has(cleaned) ? cleaned : null;
}

function toLocalDateKey(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function resolveOfflineCalendarSeason(now = new Date()) {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) return null;
  const dateKey = toLocalDateKey(now);
  for (const w of OFFLINE_CALENDAR_WINDOWS) {
    if (dateKey >= w.start && dateKey <= w.end) {
      return w.theme;
    }
  }
  const month = now.getMonth() + 1;
  const day = now.getDate();
  if ((month === 12 && day >= 25) || (month === 1 && day <= 5)) {
    return 'new_year';
  }
  return null;
}

function parseDateBound(raw, endOfDay) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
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

function isRemoteConfigActiveAt(remoteConfig, now = new Date()) {
  if (!remoteConfig || typeof remoteConfig !== 'object') return null;
  const active = normalizeActiveThemeId(remoteConfig.activeTheme);
  if (!active) return null;
  const nowMs = now.getTime();
  if (Number.isNaN(nowMs)) return null;
  const startsAtMs = parseDateBound(remoteConfig.startsAt, false);
  const endsAtMs = parseDateBound(remoteConfig.endsAt, true);
  if (startsAtMs !== null && endsAtMs !== null && startsAtMs > endsAtMs) return null;
  if (startsAtMs !== null && nowMs < startsAtMs) return null;
  if (endsAtMs !== null && nowMs > endsAtMs) return null;
  return active;
}

function cleanGreeting(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\r\n\t<>]+/g, ' ').trim().slice(0, 140);
}

/**
 * Priority:
 * 1. useOriginalTheme === true -> 'default' (user_original)
 * 2. adminPreviewTheme -> adminPreviewTheme (admin_preview)
 * 3. Active remoteConfig within window -> remoteConfig.activeTheme (remote_config)
 * 4. Offline calendar fallback -> calendar theme (offline_calendar)
 * 5. 'default'
 */
function resolveElectronSeasonalTheme(state, now = new Date()) {
  const safe = state && typeof state === 'object' ? state : {};
  const useOriginalTheme = safe.useOriginalTheme === true;
  const adminPreviewTheme = normalizeThemeId(safe.adminPreviewTheme);
  const remoteActive = isRemoteConfigActiveAt(safe.remoteConfig, now);
  const offlineSeason = resolveOfflineCalendarSeason(now);

  let effectiveTheme = 'default';
  let source = 'default';

  if (useOriginalTheme) {
    effectiveTheme = 'default';
    source = 'user_original';
  } else if (adminPreviewTheme) {
    effectiveTheme = adminPreviewTheme;
    source = 'admin_preview';
  } else if (remoteActive) {
    effectiveTheme = remoteActive;
    source = 'remote_config';
  } else if (offlineSeason) {
    effectiveTheme = offlineSeason;
    source = 'offline_calendar';
  }

  const customGreetingAr =
    source === 'remote_config' && effectiveTheme !== 'default'
      ? cleanGreeting(safe.remoteConfig && safe.remoteConfig.customGreetingAr)
      : '';
  const customGreetingEn =
    source === 'remote_config' && effectiveTheme !== 'default'
      ? cleanGreeting(safe.remoteConfig && safe.remoteConfig.customGreetingEn)
      : '';

  return {
    effectiveTheme,
    source,
    useOriginalTheme,
    adminPreviewTheme,
    customGreetingAr,
    customGreetingEn,
  };
}

module.exports = {
  ACTIVE_SEASONAL_THEMES,
  ALL_SEASONAL_THEMES,
  OFFLINE_CALENDAR_WINDOWS,
  cleanGreeting,
  isRemoteConfigActiveAt,
  normalizeActiveThemeId,
  normalizeThemeId,
  resolveElectronSeasonalTheme,
  resolveOfflineCalendarSeason,
};
