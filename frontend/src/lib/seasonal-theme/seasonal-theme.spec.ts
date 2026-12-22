import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applySeasonalThemeToDocument,
  getCurrentSeasonalThemeState,
  initSeasonalThemeEarly,
  isRemoteConfigActiveAt,
  readCachedRemoteSeasonalConfig,
  resolveOfflineCalendarSeason,
  resolveSeasonalThemeState,
  SEASONAL_THEME_PREVIEW_KEY,
  SEASONAL_THEME_REMOTE_CACHE_KEY,
  SEASONAL_THEME_USE_ORIGINAL_KEY,
  SEASONAL_THEMES,
  setAdminPreviewTheme,
  setUseOriginalThemePref,
  type SeasonalThemeRemoteConfig,
} from './index';

describe('Seasonal Theme Priority Engine & Calendar', () => {
  const ramadanDate = new Date(2026, 2, 1, 12, 0, 0); // 2026-03-01 (inside Ramadan 2026)
  const eidFitrDate = new Date(2026, 2, 21, 12, 0, 0); // 2026-03-21
  const eidAdhaDate = new Date(2026, 4, 28, 12, 0, 0); // 2026-05-28
  const hijriNewYearDate = new Date(2026, 5, 17, 12, 0, 0); // 2026-06-17
  const newYearDecDate = new Date(2026, 11, 28, 12, 0, 0); // 2026-12-28
  const newYearJanDate = new Date(2027, 0, 3, 12, 0, 0); // 2027-01-03
  const ordinaryDate = new Date(2026, 7, 15, 12, 0, 0); // 2026-08-15 (outside all windows)

  beforeEach(() => {
    window.localStorage.clear();
    document.documentElement.removeAttribute('data-seasonal-theme');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('activates each offline calendar season inside its window and stays default outside windows', () => {
    expect(resolveOfflineCalendarSeason(ramadanDate)).toBe('ramadan');
    expect(resolveOfflineCalendarSeason(eidFitrDate)).toBe('eid_fitr');
    expect(resolveOfflineCalendarSeason(eidAdhaDate)).toBe('eid_adha');
    expect(resolveOfflineCalendarSeason(hijriNewYearDate)).toBe('hijri_new_year');
    expect(resolveOfflineCalendarSeason(newYearDecDate)).toBe('new_year');
    expect(resolveOfflineCalendarSeason(newYearJanDate)).toBe('new_year');
    expect(resolveOfflineCalendarSeason(ordinaryDate)).toBeNull();
    expect(resolveOfflineCalendarSeason(new Date(2026, 11, 24, 12, 0, 0))).toBeNull();
    expect(resolveOfflineCalendarSeason(new Date(2027, 0, 6, 12, 0, 0))).toBeNull();
  });

  it('gives User Override (useOriginalTheme) strict top priority over preview, remote config, and calendar', () => {
    const remoteConfig: SeasonalThemeRemoteConfig = {
      activeTheme: 'eid_fitr',
      startsAt: '2026-01-01',
      endsAt: '2026-12-31',
      customGreetingAr: 'تهنئة مخصصة',
    };

    const resolved = resolveSeasonalThemeState({
      useOriginalTheme: true,
      adminPreviewTheme: 'eid_adha',
      remoteConfig,
      now: ramadanDate,
    });

    expect(resolved.effectiveTheme).toBe('default');
    expect(resolved.source).toBe('user_original');
    expect(resolved.hasActiveSeason).toBe(true);
    expect(resolved.scheduledTheme).toBe('eid_fitr');
    expect(resolved.greetingAr).toBe('');
  });

  it('gives Admin Preview priority over active remote config and offline calendar when user did not opt out', () => {
    const remoteConfig: SeasonalThemeRemoteConfig = {
      activeTheme: 'ramadan',
      startsAt: '2026-01-01',
      endsAt: '2026-12-31',
    };

    const resolved = resolveSeasonalThemeState({
      useOriginalTheme: false,
      adminPreviewTheme: 'new_year',
      remoteConfig,
      now: ramadanDate,
    });

    expect(resolved.effectiveTheme).toBe('new_year');
    expect(resolved.source).toBe('admin_preview');
    expect(resolved.greetingAr).toContain('عام جديد سعيد');
  });

  it('uses active Remote Config over Offline Calendar and applies custom greetings', () => {
    const remoteConfig: SeasonalThemeRemoteConfig = {
      activeTheme: 'eid_adha',
      startsAt: '2026-08-10',
      endsAt: '2026-08-20',
      customGreetingAr: 'عيد أضحى مبارك من إدارة المنصة',
      customGreetingEn: 'Happy Eid Al-Adha from Platform',
    };

    const resolved = resolveSeasonalThemeState({
      useOriginalTheme: false,
      adminPreviewTheme: null,
      remoteConfig,
      now: ordinaryDate,
    });

    expect(resolved.effectiveTheme).toBe('eid_adha');
    expect(resolved.source).toBe('remote_config');
    expect(resolved.greetingAr).toBe('عيد أضحى مبارك من إدارة المنصة');
    expect(resolved.greetingEn).toBe('Happy Eid Al-Adha from Platform');
  });

  it('never activates a remote season outside its [startsAt, endsAt] window', () => {
    const futureConfig: SeasonalThemeRemoteConfig = {
      activeTheme: 'ramadan',
      startsAt: '2026-09-01',
      endsAt: '2026-09-30',
    };
    const expiredConfig: SeasonalThemeRemoteConfig = {
      activeTheme: 'ramadan',
      startsAt: '2026-07-01',
      endsAt: '2026-07-31',
    };
    const invertedConfig: SeasonalThemeRemoteConfig = {
      activeTheme: 'ramadan',
      startsAt: '2026-09-20',
      endsAt: '2026-08-01',
    };

    expect(isRemoteConfigActiveAt(futureConfig, ordinaryDate)).toBeNull();
    expect(isRemoteConfigActiveAt(expiredConfig, ordinaryDate)).toBeNull();
    expect(isRemoteConfigActiveAt(invertedConfig, ordinaryDate)).toBeNull();

    const resolved = resolveSeasonalThemeState({
      useOriginalTheme: false,
      adminPreviewTheme: null,
      remoteConfig: futureConfig,
      now: ordinaryDate,
    });

    expect(resolved.effectiveTheme).toBe('default');
    expect(resolved.source).toBe('default');
    expect(resolved.hasActiveSeason).toBe(false);
  });

  it('falls back to offline calendar when remote config is null or none', () => {
    const resolved = resolveSeasonalThemeState({
      useOriginalTheme: false,
      adminPreviewTheme: null,
      remoteConfig: { activeTheme: 'none', startsAt: null, endsAt: null },
      now: hijriNewYearDate,
    });

    expect(resolved.effectiveTheme).toBe('hijri_new_year');
    expect(resolved.source).toBe('offline_calendar');
    expect(resolved.greetingAr).toBe('عام هجري سعيد — عام خير وبركة');
  });

  it('recovers safely when cached localStorage remote JSON is corrupted', () => {
    window.localStorage.setItem(SEASONAL_THEME_REMOTE_CACHE_KEY, '{corrupted-json');
    expect(readCachedRemoteSeasonalConfig()).toBeNull();

    const state = getCurrentSeasonalThemeState(ordinaryDate);
    expect(state.effectiveTheme).toBe('default');
    expect(state.source).toBe('default');
  });

  it('applies and clears data-seasonal-theme attribute and syncs Electron IPC on toggle', () => {
    const updateStateMock = vi.fn().mockResolvedValue({});
    (window as unknown as { electronSeasonalTheme?: unknown }).electronSeasonalTheme = {
      updateState: updateStateMock,
    };

    const previewState = setAdminPreviewTheme('ramadan');
    expect(previewState.effectiveTheme).toBe('ramadan');
    expect(document.documentElement.getAttribute('data-seasonal-theme')).toBe('ramadan');
    expect(window.localStorage.getItem(SEASONAL_THEME_PREVIEW_KEY)).toBe('ramadan');
    expect(updateStateMock).toHaveBeenCalledWith({
      adminPreviewTheme: 'ramadan',
      useOriginalTheme: false,
    });

    const originalState = setUseOriginalThemePref(true);
    expect(originalState.effectiveTheme).toBe('default');
    expect(document.documentElement.hasAttribute('data-seasonal-theme')).toBe(false);
    expect(window.localStorage.getItem(SEASONAL_THEME_USE_ORIGINAL_KEY)).toBe('1');
    expect(updateStateMock).toHaveBeenCalledWith({ useOriginalTheme: true });

    initSeasonalThemeEarly(ramadanDate);
    expect(document.documentElement.hasAttribute('data-seasonal-theme')).toBe(false);

    applySeasonalThemeToDocument('eid_fitr');
    expect(document.documentElement.getAttribute('data-seasonal-theme')).toBe('eid_fitr');

    delete (window as unknown as { electronSeasonalTheme?: unknown }).electronSeasonalTheme;
  });

  it('enforces cultural guidelines and official Arabic greetings for all 5 seasons', () => {
    expect(SEASONAL_THEMES).toHaveLength(6);
    const byId = Object.fromEntries(SEASONAL_THEMES.map((t) => [t.id, t]));
    expect(byId.ramadan.defaultGreetingAr).toBe('رمضان كريم — تقبّل الله طاعاتكم');
    expect(byId.eid_fitr.defaultGreetingAr).toBe('عيد فطر مبارك — كل عام وأنتم بخير');
    expect(byId.eid_adha.defaultGreetingAr).toBe('عيد أضحى مبارك — عساكم من عواده');
    expect(byId.hijri_new_year.defaultGreetingAr).toBe('عام هجري سعيد — عام خير وبركة');
    expect(byId.new_year.defaultGreetingAr).toBe(
      'عام جديد سعيد — نتمنى لكم عاماً حافلاً بالنجاح والنمو',
    );

    const serializedNewYear = JSON.stringify(byId.new_year).toLowerCase();
    for (const forbidden of ['christmas', 'santa', 'xmas', 'كريسماس', 'بابا نويل']) {
      expect(serializedNewYear).not.toContain(forbidden);
    }
  });
});
