export type {
  ActiveSeasonalThemeId,
  RemoteSeasonalThemeValue,
  ResolvedSeasonalThemeState,
  SeasonalThemeDefinition,
  SeasonalThemeId,
  SeasonalThemePalette,
  SeasonalThemeRemoteConfig,
  SeasonalThemeResolutionInput,
  SeasonalThemeResolutionSource,
} from './types';

export {
  ACTIVE_SEASONAL_THEME_IDS,
  ALL_SEASONAL_THEME_IDS,
  SEASONAL_THEMES,
  SEASONAL_THEME_MAP,
  getSeasonalThemeDefinition,
  normalizeActiveSeasonalThemeId,
  normalizeRemoteThemeValue,
  normalizeSeasonalThemeId,
} from './presets';

export {
  OFFLINE_SEASONAL_CALENDAR_WINDOWS,
  resolveOfflineCalendarSeason,
  toLocalCalendarDateKey,
  type OfflineSeasonWindow,
} from './calendar';

export {
  isRemoteConfigActiveAt,
  resolveSeasonalThemeState,
} from './resolver';

export {
  SEASONAL_THEME_EVENT,
  SEASONAL_THEME_PREVIEW_KEY,
  SEASONAL_THEME_REMOTE_CACHE_KEY,
  SEASONAL_THEME_USE_ORIGINAL_KEY,
  applyElectronSnapshotToLocal,
  applySeasonalThemeToDocument,
  fetchAndSyncRemoteSeasonalTheme,
  getCurrentSeasonalThemeState,
  initSeasonalThemeEarly,
  readAdminPreviewTheme,
  readCachedRemoteSeasonalConfig,
  readUseOriginalThemePref,
  sanitizeRemoteConfig,
  saveCachedRemoteSeasonalConfig,
  setAdminPreviewTheme,
  setUseOriginalThemePref,
  type ElectronSeasonalThemeBridge,
  type ElectronSeasonalThemeSnapshot,
} from './storage';
