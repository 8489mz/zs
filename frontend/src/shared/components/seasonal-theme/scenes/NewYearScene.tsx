import type { CSSProperties } from 'react';

interface SceneProps {
  compact?: boolean;
}

function CrystalSnowflakeSvg({ size, variant }: { size: number; variant: 0 | 1 | 2 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" fill="none" aria-hidden="true" style={{ display: 'block' }}>
      <g stroke="currentColor" strokeWidth={variant === 2 ? '1.35' : '1.6'} strokeLinecap="round" strokeLinejoin="round">
        {[0, 60, 120].map((angle) => (
          <g key={angle} transform={`rotate(${angle} 24 24)`}>
            <line x1="24" y1="4" x2="24" y2="44" />
            <polyline points="20,10 24,14 28,10" />
            <polyline points="20,38 24,34 28,38" />
            {variant !== 2 && (
              <>
                <polyline points="18.5,15.5 24,19.5 29.5,15.5" strokeOpacity="0.78" />
                <polyline points="18.5,32.5 24,28.5 29.5,32.5" strokeOpacity="0.78" />
              </>
            )}
          </g>
        ))}
        {variant === 0 && (
          <polygon
            points="24,18 29.2,21 29.2,27 24,30 18.8,27 18.8,21"
            fill="currentColor"
            fillOpacity="0.22"
            strokeWidth="1.25"
          />
        )}
        {variant === 1 && <circle cx="24" cy="24" r="3.4" fill="currentColor" fillOpacity="0.3" />}
      </g>
    </svg>
  );
}

/**
 * New Year Executive Winter Luxury scene:
 * Crisp 6-fold geometric crystal snowflakes drifting smoothly on the GPU compositor
 * in champagne gold & frost silver + sleek architectural corner light facets.
 * STRICTLY ZERO Christmas symbols (no trees, Santa, bells, stockings, red/green, or cartoon snow).
 */
export function NewYearScene({ compact = false }: SceneProps) {
  const flakes: Array<{
    left: string;
    size: number;
    dur: string;
    delay: string;
    opacity: number;
    drift: string;
    staticTop: string;
    gold: boolean;
    variant: 0 | 1 | 2;
  }> = compact
    ? [
        { left: '7%', size: 22, dur: '11s', delay: '-2s', opacity: 0.74, drift: '14px', staticTop: '24%', gold: false, variant: 0 },
        { left: '21%', size: 14, dur: '14s', delay: '-7s', opacity: 0.52, drift: '-10px', staticTop: '62%', gold: true, variant: 2 },
        { left: '78%', size: 20, dur: '12s', delay: '-5s', opacity: 0.7, drift: '-14px', staticTop: '34%', gold: false, variant: 1 },
        { left: '90%', size: 15, dur: '15s', delay: '-9s', opacity: 0.58, drift: '10px', staticTop: '72%', gold: true, variant: 2 },
        { left: '48%', size: 13, dur: '16s', delay: '-11s', opacity: 0.36, drift: '8px', staticTop: '14%', gold: false, variant: 2 },
      ]
    : [
        { left: '5%', size: 36, dur: '13s', delay: '-2.5s', opacity: 0.78, drift: '22px', staticTop: '22%', gold: false, variant: 0 },
        { left: '13%', size: 22, dur: '16s', delay: '-8.2s', opacity: 0.6, drift: '-18px', staticTop: '55%', gold: true, variant: 1 },
        { left: '22%', size: 28, dur: '14.5s', delay: '-11.4s', opacity: 0.68, drift: '16px', staticTop: '76%', gold: false, variant: 0 },
        { left: '31%', size: 18, dur: '18s', delay: '-5.0s', opacity: 0.46, drift: '-12px', staticTop: '32%', gold: true, variant: 2 },
        { left: '42%', size: 16, dur: '19s', delay: '-13.6s', opacity: 0.34, drift: '14px', staticTop: '16%', gold: false, variant: 2 },
        { left: '56%', size: 18, dur: '17.5s', delay: '-3.8s', opacity: 0.38, drift: '-14px', staticTop: '82%', gold: true, variant: 2 },
        { left: '67%', size: 24, dur: '15s', delay: '-9.6s', opacity: 0.6, drift: '18px', staticTop: '64%', gold: false, variant: 1 },
        { left: '76%', size: 34, dur: '12.8s', delay: '-6.1s', opacity: 0.76, drift: '-22px', staticTop: '40%', gold: false, variant: 0 },
        { left: '84%', size: 22, dur: '16.5s', delay: '-14.0s', opacity: 0.64, drift: '16px', staticTop: '78%', gold: true, variant: 1 },
        { left: '92%', size: 30, dur: '13.8s', delay: '-1.4s', opacity: 0.72, drift: '-18px', staticTop: '18%', gold: false, variant: 0 },
      ];

  return (
    <div className="zs-scene-layer zs-scene-new-year" aria-hidden="true">
      <svg
        width={compact ? '110' : '260'}
        height={compact ? '110' : '260'}
        viewBox="0 0 260 260"
        fill="none"
        style={{
          position: 'absolute',
          top: 0,
          left: 0,
          color: 'var(--seasonal-motif-primary, #d5b97b)',
          opacity: 0.34,
        }}
      >
        <line x1="0" y1="180" x2="180" y2="0" stroke="currentColor" strokeWidth="1.25" />
        <line x1="0" y1="120" x2="120" y2="0" stroke="currentColor" strokeWidth="1" strokeOpacity="0.65" />
        <line x1="0" y1="230" x2="230" y2="0" stroke="currentColor" strokeWidth="0.85" strokeOpacity="0.4" />
      </svg>

      <svg
        width={compact ? '110' : '260'}
        height={compact ? '110' : '260'}
        viewBox="0 0 260 260"
        fill="none"
        style={{
          position: 'absolute',
          top: 0,
          right: 0,
          color: 'var(--seasonal-motif-secondary, #cbd5e1)',
          opacity: 0.32,
        }}
      >
        <line x1="260" y1="180" x2="80" y2="0" stroke="currentColor" strokeWidth="1.25" />
        <line x1="260" y1="120" x2="140" y2="0" stroke="currentColor" strokeWidth="1" strokeOpacity="0.65" />
        <line x1="260" y1="230" x2="30" y2="0" stroke="currentColor" strokeWidth="0.85" strokeOpacity="0.4" />
      </svg>

      {flakes.map((f, idx) => {
        const flakeStyle: CSSProperties & Record<string, string | number> = {
          position: 'absolute',
          top: compact ? '-28px' : '-48px',
          left: f.left,
          color: f.gold
            ? 'var(--seasonal-motif-primary, #d5b97b)'
            : 'var(--seasonal-motif-secondary, #e2e8f0)',
          opacity: f.opacity,
          animationDuration: f.dur,
          animationDelay: f.delay,
          '--zs-snow-drift': f.drift,
          '--zs-snow-fall-dist': compact ? '300px' : '114vh',
          '--zs-static-top': f.staticTop,
        };
        return (
          <div key={idx} className="zs-snowflake-fall" style={flakeStyle}>
            <CrystalSnowflakeSvg size={f.size} variant={f.variant} />
          </div>
        );
      })}
    </div>
  );
}
