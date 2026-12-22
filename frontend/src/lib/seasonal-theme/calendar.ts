import type { ActiveSeasonalThemeId } from './types';

export interface OfflineSeasonWindow {
  theme: ActiveSeasonalThemeId;
  /** Inclusive start date in YYYY-MM-DD (local calendar date) */
  start: string;
  /** Inclusive end date in YYYY-MM-DD (local calendar date) */
  end: string;
}

/**
 * Built-in offline fallback calendar (2026–2030).
 * Used ONLY when a device is offline or no active central remote config applies.
 * Hijri windows are astronomical estimates that can be overridden centrally in real time
 * from Platform Admin without shipping a new build.
 */
export const OFFLINE_SEASONAL_CALENDAR_WINDOWS: readonly OfflineSeasonWindow[] = [
  // ── 2026 ──
  { theme: 'new_year', start: '2025-12-25', end: '2026-01-05' },
  { theme: 'ramadan', start: '2026-02-18', end: '2026-03-19' },
  { theme: 'eid_fitr', start: '2026-03-20', end: '2026-03-24' },
  { theme: 'eid_adha', start: '2026-05-26', end: '2026-05-31' },
  { theme: 'hijri_new_year', start: '2026-06-16', end: '2026-06-19' },
  { theme: 'new_year', start: '2026-12-25', end: '2027-01-05' },

  // ── 2027 ──
  { theme: 'ramadan', start: '2027-02-08', end: '2027-03-08' },
  { theme: 'eid_fitr', start: '2027-03-09', end: '2027-03-13' },
  { theme: 'eid_adha', start: '2027-05-16', end: '2027-05-21' },
  { theme: 'hijri_new_year', start: '2027-06-06', end: '2027-06-09' },
  { theme: 'new_year', start: '2027-12-25', end: '2028-01-05' },

  // ── 2028 ──
  { theme: 'ramadan', start: '2028-01-28', end: '2028-02-25' },
  { theme: 'eid_fitr', start: '2028-02-26', end: '2028-03-01' },
  { theme: 'eid_adha', start: '2028-05-04', end: '2028-05-09' },
  { theme: 'hijri_new_year', start: '2028-05-25', end: '2028-05-28' },
  { theme: 'new_year', start: '2028-12-25', end: '2029-01-05' },

  // ── 2029 ──
  { theme: 'ramadan', start: '2029-01-16', end: '2029-02-13' },
  { theme: 'eid_fitr', start: '2029-02-14', end: '2029-02-18' },
  { theme: 'eid_adha', start: '2029-04-23', end: '2029-04-28' },
  { theme: 'hijri_new_year', start: '2029-05-14', end: '2029-05-17' },
  { theme: 'new_year', start: '2029-12-25', end: '2030-01-05' },

  // ── 2030 ──
  { theme: 'ramadan', start: '2030-01-06', end: '2030-02-03' },
  { theme: 'eid_fitr', start: '2030-02-04', end: '2030-02-08' },
  { theme: 'eid_adha', start: '2030-04-13', end: '2030-04-18' },
  { theme: 'hijri_new_year', start: '2030-05-03', end: '2030-05-06' },
  { theme: 'new_year', start: '2030-12-25', end: '2031-01-05' },
] as const;

export function toLocalCalendarDateKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function resolveOfflineCalendarSeason(now: Date = new Date()): ActiveSeasonalThemeId | null {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) {
    return null;
  }
  const dateKey = toLocalCalendarDateKey(now);
  for (const windowDef of OFFLINE_SEASONAL_CALENDAR_WINDOWS) {
    if (dateKey >= windowDef.start && dateKey <= windowDef.end) {
      return windowDef.theme;
    }
  }
  // Recurring annual Gregorian New Year safety fallback for years beyond 2030
  const month = now.getMonth() + 1;
  const day = now.getDate();
  if ((month === 12 && day >= 25) || (month === 1 && day <= 5)) {
    return 'new_year';
  }
  return null;
}
