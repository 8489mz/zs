export type ActiveSeasonalThemeId =
  | 'ramadan'
  | 'eid_fitr'
  | 'eid_adha'
  | 'hijri_new_year'
  | 'new_year';

export type SeasonalThemeId = 'default' | ActiveSeasonalThemeId;

export type RemoteSeasonalThemeValue = SeasonalThemeId | 'none';

export type SeasonalThemeResolutionSource =
  | 'user_original'
  | 'admin_preview'
  | 'remote_config'
  | 'offline_calendar'
  | 'default';

export interface SeasonalThemeRemoteConfig {
  activeTheme: RemoteSeasonalThemeValue;
  startsAt: string | null;
  endsAt: string | null;
  customGreetingAr?: string | null;
  customGreetingEn?: string | null;
  updatedAt?: string | null;
}

export interface SeasonalThemePalette {
  /** Primary rich brand accent used for highlights and badges */
  accent: string;
  /** Darker accent for hover/border depth */
  accentStrong: string;
  /** Metallic/warm secondary accent (gold/copper/champagne) */
  metallic: string;
  /** WCAG AA text color on light pill backgrounds */
  lightPillText: string;
  /** Light pill background */
  lightPillBg: string;
  /** Light pill border */
  lightPillBorder: string;
  /** Dark mode pill text (WCAG AA) */
  darkPillText: string;
  /** Dark mode pill background */
  darkPillBg: string;
  /** Dark mode pill border */
  darkPillBorder: string;
  /** Splash window base background (prevents white flash) */
  splashWindowBg: string;
  /** Splash radial/linear luxury gradient */
  splashGradient: string;
  /** Splash card background */
  splashCardBg: string;
  /** Splash card border */
  splashCardBorder: string;
  /** Splash primary title color */
  splashTitleColor: string;
  /** Splash secondary text color */
  splashMutedColor: string;
  /** Splash progress bar gradient */
  splashProgressGradient: string;
}

export interface SeasonalThemeDefinition {
  id: SeasonalThemeId;
  nameAr: string;
  nameEn: string;
  shortBadgeAr: string;
  shortBadgeEn: string;
  descriptionAr: string;
  descriptionEn: string;
  defaultGreetingAr: string;
  defaultGreetingEn: string;
  palette: SeasonalThemePalette;
}

export interface SeasonalThemeResolutionInput {
  useOriginalTheme: boolean;
  adminPreviewTheme: SeasonalThemeId | null;
  remoteConfig: SeasonalThemeRemoteConfig | null;
  now?: Date;
}

export interface ResolvedSeasonalThemeState {
  effectiveTheme: SeasonalThemeId;
  scheduledTheme: SeasonalThemeId;
  source: SeasonalThemeResolutionSource;
  useOriginalTheme: boolean;
  adminPreviewTheme: SeasonalThemeId | null;
  greetingAr: string;
  greetingEn: string;
  hasActiveSeason: boolean;
  remoteConfig: SeasonalThemeRemoteConfig | null;
}
