interface SceneProps {
  compact?: boolean;
}

/**
 * Hijri New Year scene: serene celestial astrolabe rings rotating slowly on the GPU,
 * crisp Hijri crescent moon, meridian orbital arcs, and calm guiding stars.
 */
export function HijriNewYearScene({ compact = false }: SceneProps) {
  const astrolabeSize = compact ? 160 : 340;
  const secondarySize = compact ? 110 : 240;

  const stars = compact
    ? [
        { top: '18%', right: '14%', size: 8, delay: '0s' },
        { top: '76%', left: '12%', size: 8, delay: '-1.7s' },
      ]
    : [
        { top: '14%', right: '16%', size: 12, delay: '0s' },
        { top: '28%', right: '9%', size: 9, delay: '-1.3s' },
        { top: '62%', left: '10%', size: 11, delay: '-2.2s' },
        { top: '78%', left: '20%', size: 9, delay: '-3.1s' },
        { top: '74%', right: '25%', size: 10, delay: '-2.6s' },
      ];

  return (
    <div className="zs-scene-layer zs-scene-hijri" aria-hidden="true">
      <div
        style={{
          position: 'absolute',
          top: compact ? '-32px' : '-38px',
          left: compact ? '-32px' : '2%',
          width: `${astrolabeSize}px`,
          height: `${astrolabeSize}px`,
          color: 'var(--seasonal-motif-primary, #ccb06a)',
          opacity: 0.8,
        }}
      >
        <svg width="100%" height="100%" viewBox="0 0 320 320" fill="none">
          <g className="zs-orbit-cw" style={{ transformOrigin: '160px 160px' }}>
            <circle cx="160" cy="160" r="142" stroke="currentColor" strokeWidth="1.2" strokeDasharray="3 7" />
            <circle cx="160" cy="160" r="128" stroke="currentColor" strokeWidth="1.5" strokeOpacity="0.65" />
            <line x1="160" y1="18" x2="160" y2="34" stroke="currentColor" strokeWidth="1.6" />
            <line x1="160" y1="286" x2="160" y2="302" stroke="currentColor" strokeWidth="1.6" />
            <line x1="18" y1="160" x2="34" y2="160" stroke="currentColor" strokeWidth="1.6" />
            <line x1="286" y1="160" x2="302" y2="160" stroke="currentColor" strokeWidth="1.6" />
          </g>
          <g className="zs-orbit-ccw" style={{ transformOrigin: '160px 160px' }}>
            <circle cx="160" cy="160" r="98" stroke="currentColor" strokeWidth="1.15" strokeOpacity="0.55" />
            <polygon
              points="160,66 226,94 254,160 226,226 160,254 94,226 66,160 94,94"
              stroke="currentColor"
              strokeWidth="1.25"
              strokeOpacity="0.62"
            />
            <circle cx="160" cy="112" r="48" stroke="currentColor" strokeWidth="0.9" strokeOpacity="0.42" />
            <circle cx="208" cy="160" r="4.5" fill="currentColor" />
            <circle cx="112" cy="160" r="3" fill="currentColor" fillOpacity="0.7" />
          </g>
          <path
            d="M170 112 A46 46 0 1 0 202 186 A36 36 0 0 1 170 112 Z"
            fill="currentColor"
            fillOpacity="0.24"
            stroke="currentColor"
            strokeWidth="2.1"
            strokeLinejoin="round"
          />
        </svg>
      </div>

      <div
        style={{
          position: 'absolute',
          bottom: compact ? '-34px' : '-46px',
          right: compact ? '-34px' : '2%',
          width: `${secondarySize}px`,
          height: `${secondarySize}px`,
          color: 'var(--seasonal-motif-secondary, #5eead4)',
          opacity: 0.44,
        }}
      >
        <svg width="100%" height="100%" viewBox="0 0 240 240" fill="none">
          <g className="zs-orbit-ccw" style={{ transformOrigin: '120px 120px' }}>
            <circle cx="120" cy="120" r="106" stroke="currentColor" strokeWidth="1.2" strokeDasharray="6 6" />
            <circle cx="120" cy="120" r="78" stroke="currentColor" strokeWidth="1.1" />
            <rect
              x="65"
              y="65"
              width="110"
              height="110"
              transform="rotate(45 120 120)"
              stroke="currentColor"
              strokeWidth="1.1"
              strokeOpacity="0.7"
            />
          </g>
        </svg>
      </div>

      {!compact && (
        <svg
          width="100%"
          height="100%"
          viewBox="0 0 1200 720"
          preserveAspectRatio="none"
          style={{
            position: 'absolute',
            inset: 0,
            color: 'var(--seasonal-motif-primary, #ccb06a)',
            opacity: 0.18,
          }}
        >
          <path d="M-80 620 Q 520 180 1280 80" stroke="currentColor" strokeWidth="1.2" fill="none" />
          <path d="M-60 660 Q 560 240 1280 150" stroke="currentColor" strokeWidth="0.9" strokeDasharray="4 6" fill="none" />
        </svg>
      )}

      {stars.map((s, idx) => (
        <div
          key={idx}
          className="zs-motif-twinkle"
          style={{
            position: 'absolute',
            top: s.top,
            left: s.left,
            right: s.right,
            color: 'var(--seasonal-motif-primary, #e8d59e)',
            animationDelay: s.delay,
          }}
        >
          <svg width={s.size} height={s.size} viewBox="0 0 16 16" fill="none">
            <polygon points="8,1 10,6 15,8 10,10 8,15 6,10 1,8 6,6" fill="currentColor" fillOpacity="0.78" />
          </svg>
        </div>
      ))}
    </div>
  );
}
