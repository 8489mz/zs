import { useTranslation } from 'react-i18next';
import { getSeasonalThemeDefinition } from '@/lib/seasonal-theme';
import { useSeasonalTheme } from '@/shared/hooks/use-seasonal-theme';
import { XIcon } from '@/shared/components/icons/AppIcons';
import { SeasonalEmblem } from './SeasonalPatterns';

/**
 * Restrained topbar seasonal greeting pill with a lightweight inline dismiss (×) icon.
 * Once dismissed, the pill disappears completely from the topbar without leaving a
 * persistent re-enable button; users can re-enable from the account menu or Settings.
 * Never rendered inside POS routes (GlobalAppToolbar is hidden in POS).
 */
export function SeasonalTopbarGreeting() {
  const { i18n } = useTranslation();
  const isEn = i18n.language === 'en';
  const { state, setUseOriginal } = useSeasonalTheme();

  if (state.effectiveTheme === 'default') {
    return null;
  }

  const def = getSeasonalThemeDefinition(state.effectiveTheme);
  const greeting = isEn ? state.greetingEn : state.greetingAr;
  const dismissLabel = isEn ? 'Hide seasonal theme' : 'إخفاء المظهر الموسمي';

  return (
    <div className="seasonal-topbar-pill" title={greeting || (isEn ? def.nameEn : def.nameAr)}>
      <SeasonalEmblem theme={state.effectiveTheme} size={14} color={def.palette.metallic} />
      <span className="seasonal-topbar-greeting-text">
        {greeting || (isEn ? def.nameEn : def.nameAr)}
      </span>
      <button
        type="button"
        className="seasonal-topbar-dismiss-btn"
        onClick={() => setUseOriginal(true)}
        title={dismissLabel}
        aria-label={dismissLabel}
      >
        <XIcon size={12} />
      </button>
    </div>
  );
}
