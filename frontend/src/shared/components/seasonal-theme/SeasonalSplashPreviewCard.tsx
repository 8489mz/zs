import {
  getSeasonalThemeDefinition,
  type SeasonalThemeId,
} from '@/lib/seasonal-theme';
import { SeasonalAmbientScene } from './SeasonalAmbientScene';
import { SeasonalEmblem, SeasonalGeometricPattern } from './SeasonalPatterns';

interface SeasonalSplashPreviewCardProps {
  theme: SeasonalThemeId;
  customGreetingAr?: string | null;
  customGreetingEn?: string | null;
  isEn?: boolean;
  compact?: boolean;
}

const DEFAULT_PRECISION_BG =
  'radial-gradient(ellipse 78% 52% at 50% 0%, rgba(37, 99, 235, 0.09) 0%, rgba(23, 14, 94, 0.04) 38%, transparent 72%), linear-gradient(180deg, #ffffff 0%, #f8fafc 52%, #edf2f8 100%)';

/**
 * Interactive visual preview of the unified Electron + SaaS Boot Splash screen
 * (including Executive Light Precision default and all 5 animated seasonal scenes).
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
      data-preview-theme={theme}
      className={isSeasonal ? 'zs-dark-splash-surface' : undefined}
      style={{
        position: 'relative',
        borderRadius: '14px',
        overflow: 'hidden',
        backgroundColor: def.palette.splashWindowBg,
        backgroundImage: isSeasonal ? def.palette.splashGradient : DEFAULT_PRECISION_BG,
        border: `1px solid ${isSeasonal ? def.palette.splashCardBorder : 'rgba(23, 14, 94, 0.14)'}`,
        padding: compact ? '18px 16px' : '26px 22px',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        minHeight: compact ? '224px' : '268px',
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
          zIndex: 4,
        }}
      />

      <SeasonalGeometricPattern
        theme={theme}
        includeDefaultPattern
        opacity={isSeasonal ? 0.08 : 0.048}
        color={isSeasonal ? def.palette.metallic : '#170e5e'}
      />

      <SeasonalAmbientScene theme={theme} variant="preview" includeDefaultScene />

      {/* Inner Splash Card Mirror */}
      <div
        data-surface-swatch="true"
        style={{
          position: 'relative',
          zIndex: 5,
          width: 'min(368px, 100%)',
          borderRadius: '15px',
          background: isSeasonal ? def.palette.splashCardBg : 'rgba(255, 255, 255, 0.94)',
          backdropFilter: 'blur(8px)',
          border: `1px solid ${isSeasonal ? def.palette.splashCardBorder : 'rgba(23, 14, 94, 0.11)'}`,
          padding: compact ? '16px 18px' : '20px 22px',
          textAlign: 'center',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          gap: '10px',
          overflow: 'hidden',
          boxShadow: isSeasonal
            ? '0 14px 36px rgba(0, 0, 0, 0.38)'
            : '0 14px 32px -8px rgba(23, 14, 94, 0.14)',
        }}
      >
        <div
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            right: 0,
            height: '2.5px',
            background: isSeasonal
              ? def.palette.splashProgressGradient
              : 'linear-gradient(90deg, transparent 0%, #170e5e 28%, #2563eb 50%, #170e5e 72%, transparent 100%)',
          }}
        />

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
            width: '48px',
            height: '48px',
            borderRadius: '13px',
            background: isSeasonal
              ? 'rgba(255, 255, 255, 0.06)'
              : 'linear-gradient(145deg, #211776 0%, #170e5e 52%, #1d4ed8 100%)',
            border: `1px solid ${isSeasonal ? def.palette.splashCardBorder : 'rgba(255, 255, 255, 0.24)'}`,
            boxShadow: isSeasonal
              ? 'none'
              : '0 8px 18px -6px rgba(23, 14, 94, 0.36), 0 0 0 3px rgba(23, 14, 94, 0.06)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <svg width="26" height="26" viewBox="0 0 100 100" fill="none" aria-hidden="true">
            <path
              d="M 22 22 H 78 L 46 72 H 78 V 84 H 22 L 54 34 H 22 Z"
              fill={isSeasonal ? def.palette.metallic : '#ffffff'}
            />
          </svg>
        </div>

        <div>
          <div
            style={{
              fontSize: '0.96rem',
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
              background: isSeasonal ? 'rgba(255, 255, 255, 0.1)' : '#eef2f7',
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

        <div
          style={{
            width: '100%',
            display: 'grid',
            gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
            gap: '5px',
          }}
        >
          {[
            { label: isEn ? 'Engine' : 'المحرك', state: 'done' },
            { label: isEn ? 'Database' : 'البيانات', state: 'active' },
            { label: isEn ? 'Workspace' : 'الواجهة', state: 'pending' },
          ].map((step) => (
            <div
              key={step.label}
              data-surface-swatch="true"
              style={{
                padding: '3px 5px',
                borderRadius: '6px',
                fontSize: '0.62rem',
                fontWeight: 700,
                background:
                  step.state === 'done'
                    ? isSeasonal
                      ? 'rgba(16, 185, 129, 0.14)'
                      : '#ecfdf5'
                    : step.state === 'active'
                      ? isSeasonal
                        ? def.palette.darkPillBg
                        : '#eef2ff'
                      : isSeasonal
                        ? 'rgba(255, 255, 255, 0.05)'
                        : '#f8fafc',
                border: `1px solid ${
                  step.state === 'done'
                    ? isSeasonal
                      ? 'rgba(16, 185, 129, 0.34)'
                      : '#a7f3d0'
                    : step.state === 'active'
                      ? isSeasonal
                        ? def.palette.darkPillBorder
                        : '#c7d2fe'
                      : isSeasonal
                        ? 'rgba(255, 255, 255, 0.1)'
                        : '#e2e8f0'
                }`,
                color:
                  step.state === 'done'
                    ? isSeasonal
                      ? '#a7f3d0'
                      : '#065f46'
                    : step.state === 'active'
                      ? isSeasonal
                        ? def.palette.darkPillText
                        : '#170e5e'
                      : def.palette.splashMutedColor,
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              }}
            >
              {step.label}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
