import { useTranslation } from 'react-i18next';
import { getSeasonalThemeDefinition } from '@/lib/seasonal-theme';
import { useSeasonalTheme } from '@/shared/hooks/use-seasonal-theme';
import { RotateCcwIcon } from '@/shared/components/icons/AppIcons';
import { SeasonalEmblem } from './SeasonalPatterns';

/**
 * Restrained topbar seasonal greeting pill + instant user toggle to restore the
 * original enterprise theme (or re-enable the active season).
 * Never rendered inside POS routes (GlobalAppToolbar is hidden in POS).
 */
export function SeasonalTopbarGreeting() {
  const { i18n } = useTranslation();
  const isEn = i18n.language === 'en';
  const { state, setUseOriginal } = useSeasonalTheme();

  if (state.effectiveTheme === 'default') {
    if (!state.hasActiveSeason || !state.useOriginalTheme) {
      return null;
    }
    const scheduledDef = getSeasonalThemeDefinition(state.scheduledTheme);
    return (
      <button
        type="button"
        onClick={() => setUseOriginal(false)}
        title={isEn ? `Enable ${scheduledDef.nameEn} theme` : `تفعيل ثيم ${scheduledDef.nameAr}`}
        style={{
          height: '30px',
          display: 'inline-flex',
          alignItems: 'center',
          gap: '5px',
          padding: '0 9px',
          borderRadius: '999px',
          background: '#f8fafc',
          border: '1px solid #cbd5e1',
          color: '#334155',
          fontSize: '11px',
          fontWeight: 700,
          cursor: 'pointer',
          whiteSpace: 'nowrap',
          flexShrink: 0,
        }}
      >
        <SeasonalEmblem theme={state.scheduledTheme} size={13} color={scheduledDef.palette.accent} />
        <span>{isEn ? 'Seasonal Theme' : 'تفعيل الثيم الموسمي'}</span>
      </button>
    );
  }

  const def = getSeasonalThemeDefinition(state.effectiveTheme);
  const greeting = isEn ? state.greetingEn : state.greetingAr;

  return (
    <div className="seasonal-topbar-pill" title={greeting || (isEn ? def.nameEn : def.nameAr)}>
      <SeasonalEmblem theme={state.effectiveTheme} size={14} color={def.palette.metallic} />
      <span className="seasonal-topbar-greeting-text">
        {greeting || (isEn ? def.nameEn : def.nameAr)}
      </span>
      <button
        type="button"
        className="seasonal-topbar-restore-btn"
        onClick={() => setUseOriginal(true)}
        title={isEn ? 'Return to original enterprise theme' : 'الرجوع للثيم الأصلي'}
        aria-label={isEn ? 'Return to original theme' : 'الرجوع للثيم الأصلي'}
      >
        <RotateCcwIcon size={11} />
        <span>{isEn ? 'Original' : 'الأصلي'}</span>
      </button>
    </div>
  );
}
