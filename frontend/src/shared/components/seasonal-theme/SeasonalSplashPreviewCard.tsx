import {
  getSeasonalThemeDefinition,
  type SeasonalThemeId,
} from '@/lib/seasonal-theme';
import { SeasonalEmblem, SeasonalGeometricPattern } from './SeasonalPatterns';

interface SeasonalSplashPreviewCardProps {
  theme: SeasonalThemeId;
  customGreetingAr?: string | null;
  customGreetingEn?: string | null;
  isEn?: boolean;
  compact?: boolean;
}

/**
 * Interactive visual preview of the unified Electron + SaaS Boot Splash screen
 * so administrators and users can inspect each seasonal theme before publishing.
 */
export function SeasonalSplashPreviewCard({
  theme,
  customGreetingAr,
  customGreetingEn,
  isEn = false,
  compact = false,
}: SeasonalSplashPreviewCardProps) {
  const def = getSeasonalThemeDefinition(theme);
  const isSeasonal = theme !== 'default';
  const greeting = isSeasonal
    ? isEn
      ? customGreetingEn?.trim() || def.defaultGreetingEn
      : customGreetingAr?.trim() || def.defaultGreetingAr
    : '';

  return (
    <div
      data-surface-swatch="true"
      style={{
        position: 'relative',
        borderRadius: '14px',
        overflow: 'hidden',
        backgroundColor: def.palette.splashWindowBg,
        backgroundImage: def.palette.splashGradient,
        border: `1px solid ${isSeasonal ? def.palette.splashCardBorder : '#cbd5e1'}`,
        padding: compact ? '18px 16px' : '24px 22px',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        minHeight: compact ? '210px' : '248px',
        boxSizing: 'border-box',
      }}
    >
      {/* Top Executive Accent Bar */}
      <div
        style={{
          position: 'absolute',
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
          theme={theme}
          opacity={0.075}
          color={def.palette.metallic}
        />
      ) : null}

      {/* Inner Splash Card Mirror */}
      <div
        data-surface-swatch="true"
        style={{
          position: 'relative',
          zIndex: 3,
          width: 'min(360px, 100%)',
          borderRadius: '14px',
          background: def.palette.splashCardBg,
          border: `1px solid ${def.palette.splashCardBorder}`,
          padding: compact ? '16px 18px' : '20px 22px',
          textAlign: 'center',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: '10px',
          boxShadow: isSeasonal
            ? '0 14px 36px rgba(0, 0, 0, 0.38)'
            : '0 8px 22px rgba(15, 23, 42, 0.08)',
        }}
      >
        {isSeasonal && greeting ? (
          <div
            data-surface-swatch="true"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              padding: '4px 11px',
              borderRadius: '999px',
              background: def.palette.darkPillBg,
              border: `1px solid ${def.palette.darkPillBorder}`,
              color: def.palette.darkPillText,
              fontSize: '0.7rem',
              fontWeight: 700,
              maxWidth: '100%',
            }}
          >
            <SeasonalEmblem theme={theme} size={13} color={def.palette.metallic} />
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {greeting}
            </span>
          </div>
        ) : null}

        <div
          data-surface-swatch="true"
          style={{
            width: '44px',
            height: '44px',
            borderRadius: '12px',
            background: isSeasonal ? 'rgba(255, 255, 255, 0.06)' : '#f8fafc',
            border: `1px solid ${def.palette.splashCardBorder}`,
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <svg width="26" height="26" viewBox="0 0 100 100" fill="none" aria-hidden="true">
            <path
              d="M 22 22 H 78 L 46 72 H 78 V 84 H 22 L 54 34 H 22 Z"
              fill={isSeasonal ? def.palette.metallic : '#170e5e'}
            />
          </svg>
        </div>

        <div>
          <div
            style={{
              fontSize: '0.95rem',
              fontWeight: 800,
              color: def.palette.splashTitleColor,
              lineHeight: 1.25,
            }}
          >
            Z-ERP Enterprise
          </div>
          <div
            style={{
              fontSize: '0.7rem',
              color: def.palette.splashMutedColor,
              marginTop: '2px',
            }}
          >
            {isEn ? 'Splash & Boot Preview (Electron + Web)' : 'معاينة شاشة الفتح الموحدة (Electron + الويب)'}
          </div>
        </div>

        <div style={{ width: '100%', display: 'flex', flexDirection: 'column', gap: '5px' }}>
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              fontSize: '0.68rem',
              color: def.palette.splashMutedColor,
              fontWeight: 600,
            }}
          >
            <span>{isEn ? 'Initializing workspace...' : 'تهيئة المنظومة...'}</span>
            <span style={{ fontFamily: 'monospace', color: isSeasonal ? def.palette.darkPillText : '#170e5e' }}>
              72%
            </span>
          </div>
          <div
            style={{
              width: '100%',
              height: '6px',
              borderRadius: '999px',
              background: isSeasonal ? 'rgba(255, 255, 255, 0.1)' : '#e2e8f0',
              overflow: 'hidden',
            }}
          >
            <div
              className="seasonal-sheen-line"
              style={{
                width: '72%',
                height: '100%',
                borderRadius: '999px',
                background: def.palette.splashProgressGradient,
              }}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
