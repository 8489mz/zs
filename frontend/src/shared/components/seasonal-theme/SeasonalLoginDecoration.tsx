import { useTranslation } from 'react-i18next';
import { getSeasonalThemeDefinition } from '@/lib/seasonal-theme';
import { useSeasonalTheme } from '@/shared/hooks/use-seasonal-theme';
import { RotateCcwIcon } from '@/shared/components/icons/AppIcons';
import { SeasonalAmbientScene } from './SeasonalAmbientScene';
import { SeasonalEmblem, SeasonalGeometricPattern } from './SeasonalPatterns';

/**
 * Background geometric SVG pattern + lightweight expressive ambient scene
 * for the login screen when a seasonal theme is active.
 */
export function SeasonalLoginBackdrop() {
  const { state } = useSeasonalTheme();
  if (state.effectiveTheme === 'default') return null;

  return (
    <div
      className="seasonal-pattern-layer"
      style={{
        position: 'absolute',
        inset: 0,
        pointerEvents: 'none',
        zIndex: 1,
        overflow: 'hidden',
      }}
    >
      <SeasonalGeometricPattern
        theme={state.effectiveTheme}
        opacity={0.055}
        color="var(--seasonal-pattern-color, #170c5c)"
      />
      <SeasonalAmbientScene theme={state.effectiveTheme} variant="login" />
    </div>
  );
}

/**
 * Dignified executive greeting crest rendered on the login branding hero
 * along with an immediate button to switch back to the original theme.
 */
export function SeasonalLoginGreetingBanner() {
  const { i18n } = useTranslation();
  const isEn = i18n.language === 'en';
  const { state, setUseOriginal } = useSeasonalTheme();

  if (state.effectiveTheme === 'default') {
    if (!state.hasActiveSeason || !state.useOriginalTheme) {
      return null;
    }
    const scheduledDef = getSeasonalThemeDefinition(state.scheduledTheme);
    return (
      <div className="seasonal-login-greeting" style={{ marginBottom: '18px' }}>
        <button
          type="button"
          onClick={() => setUseOriginal(false)}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: '6px',
            padding: '5px 12px',
            borderRadius: '999px',
            background: '#ffffff',
            border: '1px solid #cbd5e1',
            color: '#334155',
            fontSize: '12px',
            fontWeight: 700,
            cursor: 'pointer',
          }}
        >
          <SeasonalEmblem theme={state.scheduledTheme} size={14} color={scheduledDef.palette.accent} />
          <span>{isEn ? `Enable ${scheduledDef.nameEn} theme` : `تفعيل ثيم ${scheduledDef.nameAr}`}</span>
        </button>
      </div>
    );
  }

  const def = getSeasonalThemeDefinition(state.effectiveTheme);
  const greeting = isEn ? state.greetingEn : state.greetingAr;

  return (
    <div
      className="seasonal-login-greeting"
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        flexWrap: 'wrap',
        justifyContent: 'center',
        gap: '10px',
        padding: '7px 14px',
        borderRadius: '999px',
        background: 'var(--seasonal-pill-bg)',
        border: '1px solid var(--seasonal-pill-border)',
        color: 'var(--seasonal-pill-text)',
        fontSize: '12.5px',
        fontWeight: 700,
        marginBottom: '20px',
        maxWidth: '100%',
      }}
    >
      <SeasonalEmblem theme={state.effectiveTheme} size={16} color={def.palette.metallic} />
      <span>{greeting || (isEn ? def.nameEn : def.nameAr)}</span>
      <button
        type="button"
        onClick={() => setUseOriginal(true)}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: '4px',
          padding: '2px 8px',
          borderRadius: '999px',
          background: 'var(--seasonal-pill-action-bg)',
          border: '1px solid var(--seasonal-pill-border)',
          color: 'var(--seasonal-pill-action-text)',
          fontSize: '11px',
          fontWeight: 700,
          cursor: 'pointer',
        }}
        title={isEn ? 'Switch to original theme' : 'الرجوع للثيم الأصلي'}
      >
        <RotateCcwIcon size={11} />
        <span>{isEn ? 'Original' : 'الرجوع للأصلي'}</span>
      </button>
    </div>
  );
}
