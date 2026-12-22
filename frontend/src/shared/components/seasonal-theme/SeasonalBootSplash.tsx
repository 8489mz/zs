import {
  getCurrentSeasonalThemeState,
  getSeasonalThemeDefinition,
} from '@/lib/seasonal-theme';
import { SeasonalEmblem, SeasonalGeometricPattern } from './SeasonalPatterns';

/**
 * Unified SaaS Web Boot Splash Loader — matches Electron's seasonal splash identity
 * instantaneously using synchronous localStorage/calendar resolution (zero FOUC, zero external images).
 */
export function SeasonalBootSplash() {
  const state = getCurrentSeasonalThemeState();
  const def = getSeasonalThemeDefinition(state.effectiveTheme);
  const isSeasonal = state.effectiveTheme !== 'default';
  const greeting = state.greetingAr;

  return (
    <div
      id="app-preloader-root"
      data-seasonal-theme={isSeasonal ? state.effectiveTheme : undefined}
      style={{
        position: 'fixed',
        inset: 0,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: def.palette.splashWindowBg,
        backgroundImage: def.palette.splashGradient,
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
          zIndex: 2,
        }}
      />

      {isSeasonal ? (
        <SeasonalGeometricPattern
          theme={state.effectiveTheme}
          opacity={0.07}
          color={def.palette.metallic}
        />
      ) : null}

      <div
        className="app-preloader-card"
        style={{
          position: 'relative',
          zIndex: 3,
          width: 'min(420px, 92vw)',
          borderRadius: '20px',
          background: def.palette.splashCardBg,
          border: `1px solid ${def.palette.splashCardBorder}`,
          boxShadow: isSeasonal
            ? '0 24px 60px rgba(0, 0, 0, 0.45)'
            : '0 10px 30px rgba(15, 23, 42, 0.08)',
          padding: '30px 28px 24px',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          textAlign: 'center',
          gap: '14px',
        }}
      >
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
            width: '66px',
            height: '66px',
            borderRadius: '16px',
            background: isSeasonal ? 'rgba(255, 255, 255, 0.06)' : '#f8fafc',
            border: `1.5px solid ${def.palette.splashCardBorder}`,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <img
            src="/logo.png"
            alt="Z-ERP"
            className="app-preloader-img"
            style={{ width: '40px', height: '40px', objectFit: 'contain', borderRadius: '10px' }}
            onError={(e) => {
              (e.currentTarget as HTMLElement).style.display = 'none';
            }}
          />
        </div>

        <div>
          <div
            style={{
              fontSize: '1.2rem',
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
            height: '5px',
            borderRadius: '999px',
            background: isSeasonal ? 'rgba(255, 255, 255, 0.1)' : '#e2e8f0',
            overflow: 'hidden',
          }}
        >
          <div
            className="seasonal-sheen-line"
            style={{
              width: '58%',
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
