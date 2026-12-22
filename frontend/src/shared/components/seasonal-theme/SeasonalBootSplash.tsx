import {
  getCurrentSeasonalThemeState,
  getSeasonalThemeDefinition,
} from '@/lib/seasonal-theme';
import { SeasonalAmbientScene } from './SeasonalAmbientScene';
import { SeasonalEmblem, SeasonalGeometricPattern } from './SeasonalPatterns';

const DEFAULT_PRECISION_BG =
  'radial-gradient(ellipse 78% 52% at 50% 0%, rgba(37, 99, 235, 0.09) 0%, rgba(23, 14, 94, 0.04) 38%, transparent 72%), linear-gradient(180deg, #ffffff 0%, #f8fafc 52%, #edf2f8 100%)';

/**
 * Unified SaaS Web Boot Splash Loader — matches Electron's seasonal splash identity
 * and Option A Executive Light Precision default instantaneously (zero FOUC, zero external images).
 */
export function SeasonalBootSplash() {
  const state = getCurrentSeasonalThemeState();
  const def = getSeasonalThemeDefinition(state.effectiveTheme);
  const isSeasonal = state.effectiveTheme !== 'default';
  const greeting = state.greetingAr;

  return (
    <div
      id="app-preloader-root"
      className={isSeasonal ? 'zs-dark-splash-surface' : undefined}
      data-preview-theme={state.effectiveTheme}
      data-seasonal-theme={isSeasonal ? state.effectiveTheme : undefined}
      style={{
        position: 'fixed',
        inset: 0,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: def.palette.splashWindowBg,
        backgroundImage: isSeasonal ? def.palette.splashGradient : DEFAULT_PRECISION_BG,
        direction: 'rtl',
        userSelect: 'none',
        zIndex: 99999,
        padding: '16px',
        overflow: 'hidden',
      }}
    >
      <div
        style={{
          position: 'fixed',
          top: 0,
          left: 0,
          right: 0,
          height: '3px',
          background: isSeasonal
            ? def.palette.splashProgressGradient
            : 'linear-gradient(90deg, #170e5e 0%, #2563eb 50%, #170e5e 100%)',
          zIndex: 4,
        }}
      />

      <SeasonalGeometricPattern
        theme={state.effectiveTheme}
        includeDefaultPattern
        opacity={isSeasonal ? 0.08 : 0.048}
        color={isSeasonal ? def.palette.metallic : '#170e5e'}
      />

      <SeasonalAmbientScene theme={state.effectiveTheme} variant="full" includeDefaultScene />

      <div
        className="app-preloader-card"
        style={{
          position: 'relative',
          zIndex: 5,
          width: 'min(440px, 92vw)',
          borderRadius: '22px',
          background: isSeasonal ? def.palette.splashCardBg : 'rgba(255, 255, 255, 0.94)',
          backdropFilter: 'blur(10px)',
          border: `1px solid ${isSeasonal ? def.palette.splashCardBorder : 'rgba(23, 14, 94, 0.11)'}`,
          boxShadow: isSeasonal
            ? '0 24px 60px rgba(0, 0, 0, 0.45)'
            : '0 20px 48px -12px rgba(23, 14, 94, 0.13), 0 1px 2px rgba(15, 23, 42, 0.04)',
          padding: '32px 30px 24px',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          textAlign: 'center',
          gap: '14px',
          overflow: 'hidden',
        }}
      >
        {/* Top Integrated Card Accent Line */}
        <div
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            right: 0,
            height: '3px',
            background: isSeasonal
              ? def.palette.splashProgressGradient
              : 'linear-gradient(90deg, transparent 0%, #170e5e 28%, #2563eb 50%, #170e5e 72%, transparent 100%)',
          }}
        />

        {isSeasonal && greeting ? (
          <div
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '7px',
              padding: '5px 13px',
              borderRadius: '999px',
              background: def.palette.darkPillBg,
              border: `1px solid ${def.palette.darkPillBorder}`,
              color: def.palette.darkPillText,
              fontSize: '0.76rem',
              fontWeight: 700,
              lineHeight: 1.4,
            }}
          >
            <SeasonalEmblem theme={state.effectiveTheme} size={15} color={def.palette.metallic} />
            <span>{greeting}</span>
          </div>
        ) : null}

        <div
          style={{
            width: '70px',
            height: '70px',
            borderRadius: '18px',
            background: isSeasonal
              ? 'rgba(255, 255, 255, 0.06)'
              : 'linear-gradient(145deg, #211776 0%, #170e5e 52%, #1d4ed8 100%)',
            border: `1.5px solid ${isSeasonal ? def.palette.splashCardBorder : 'rgba(255, 255, 255, 0.24)'}`,
            boxShadow: isSeasonal
              ? '0 8px 20px -4px rgba(0, 0, 0, 0.28)'
              : '0 14px 28px -8px rgba(23, 14, 94, 0.36), 0 0 0 5px rgba(23, 14, 94, 0.06)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <svg width="38" height="38" viewBox="0 0 100 100" fill="none" aria-hidden="true">
            <path
              d="M 22 22 H 78 L 46 72 H 78 V 84 H 22 L 54 34 H 22 Z"
              fill={isSeasonal ? def.palette.metallic : '#ffffff'}
            />
          </svg>
        </div>

        <div>
          <div
            style={{
              fontSize: '1.25rem',
              fontWeight: 800,
              color: def.palette.splashTitleColor,
              letterSpacing: '-0.01em',
            }}
          >
            Z-ERP Enterprise
          </div>
          <div
            style={{
              fontSize: '0.78rem',
              fontWeight: 500,
              color: def.palette.splashMutedColor,
              marginTop: '4px',
            }}
          >
            جاري تجهيز بيئة العمل الموحدة...
          </div>
        </div>

        <div
          style={{
            width: '100%',
            height: '6px',
            borderRadius: '999px',
            background: isSeasonal ? 'rgba(255, 255, 255, 0.1)' : '#eef2f7',
            border: `1px solid ${isSeasonal ? 'rgba(255,255,255,0.12)' : '#dbe3ee'}`,
            overflow: 'hidden',
          }}
        >
          <div
            className="seasonal-sheen-line"
            style={{
              width: '62%',
              height: '100%',
              borderRadius: '999px',
              background: def.palette.splashProgressGradient,
            }}
          />
        </div>
      </div>
    </div>
  );
}
