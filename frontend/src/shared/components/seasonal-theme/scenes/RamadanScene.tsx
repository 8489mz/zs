interface SceneProps {
  compact?: boolean;
}

function OrnateLanternSvg({ width, glowId }: { width: number; glowId: string }) {
  const height = Math.round(width * 1.65);
  return (
    <svg
      width={width}
      height={height}
      viewBox="0 0 64 106"
      fill="none"
      aria-hidden="true"
      style={{ display: 'block', overflow: 'visible' }}
    >
      <defs>
        <radialGradient id={glowId} cx="50%" cy="54%" r="50%">
          <stop offset="0%" stopColor="var(--seasonal-motif-glow, #fde68a)" stopOpacity="0.92" />
          <stop offset="55%" stopColor="var(--seasonal-motif-primary, #d4a84f)" stopOpacity="0.34" />
          <stop offset="100%" stopColor="var(--seasonal-motif-primary, #d4a84f)" stopOpacity="0" />
        </radialGradient>
      </defs>
      <circle cx="32" cy="57" r="28" fill={`url(#${glowId})`} className="zs-motif-glow" />
      <circle cx="32" cy="6" r="3.5" stroke="currentColor" strokeWidth="1.5" />
      <path
        d="M32 10 C25 14 20 20 18 27 H46 C44 20 39 14 32 10 Z"
        stroke="currentColor"
        strokeWidth="1.5"
        fill="currentColor"
        fillOpacity="0.16"
      />
      <path d="M15 27 H49 L46 32 H18 Z" stroke="currentColor" strokeWidth="1.4" fill="currentColor" fillOpacity="0.2" />
      <path
        d="M19 32 L14 57 L20 82 H44 L50 57 L45 32 Z"
        stroke="currentColor"
        strokeWidth="1.6"
        fill={`url(#${glowId})`}
        fillOpacity="0.46"
      />
      <path d="M25 32 L22 57 L26 82 M39 32 L42 57 L38 82" stroke="currentColor" strokeWidth="1" strokeOpacity="0.7" />
      <path d="M32 39 L40 57 L32 75 L24 57 Z" stroke="currentColor" strokeWidth="1.15" strokeOpacity="0.86" />
      <path
        d="M32 47 C35 52 36 56 32 63 C28 56 29 52 32 47 Z"
        fill="var(--seasonal-motif-glow, #fde68a)"
        className="zs-motif-glow"
      />
      <path d="M17 82 H47 L42 88 H22 Z" stroke="currentColor" strokeWidth="1.4" fill="currentColor" fillOpacity="0.2" />
      <path d="M28 88 L32 98 L36 88" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" />
      <circle cx="32" cy="101" r="2" fill="currentColor" />
    </svg>
  );
}

function EightPointStar({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="6" y="6" width="12" height="12" stroke="currentColor" strokeWidth="1.35" fill="currentColor" fillOpacity="0.22" />
      <rect
        x="6"
        y="6"
        width="12"
        height="12"
        transform="rotate(45 12 12)"
        stroke="currentColor"
        strokeWidth="1.35"
        fill="currentColor"
        fillOpacity="0.22"
      />
    </svg>
  );
}

/**
 * Ramadan executive scene: hanging geometric lanterns with gentle pendulum sway,
 * warm inner glow, golden crescent moon, and 8-point Islamic stars.
 */
export function RamadanScene({ compact = false }: SceneProps) {
  const scale = compact ? 0.52 : 1;
  const lanterns = compact
    ? [
        { side: 'left' as const, offset: '6%', cord: 22, size: 30, dur: '6.6s', delay: '0s', id: 'ram-c1' },
        { side: 'right' as const, offset: '6%', cord: 32, size: 28, dur: '7.2s', delay: '-1.4s', id: 'ram-c2' },
      ]
    : [
        { side: 'left' as const, offset: '6%', cord: 96, size: 60, dur: '6.8s', delay: '0s', id: 'ram-1' },
        { side: 'left' as const, offset: '15.5%', cord: 44, size: 42, dur: '5.8s', delay: '-1.9s', id: 'ram-2' },
        { side: 'right' as const, offset: '6%', cord: 78, size: 58, dur: '7.4s', delay: '-0.8s', id: 'ram-3' },
        { side: 'right' as const, offset: '15.5%', cord: 126, size: 40, dur: '6.2s', delay: '-2.7s', id: 'ram-4' },
      ];

  const stars = compact
    ? [
        { top: '16%', left: '22%', size: 10, delay: '0s' },
        { top: '20%', right: '22%', size: 9, delay: '-1.5s' },
        { top: '76%', left: '11%', size: 9, delay: '-2.4s' },
      ]
    : [
        { top: '10%', left: '25%', size: 15, delay: '0s' },
        { top: '28%', left: '11%', size: 11, delay: '-1.4s' },
        { top: '38%', right: '11%', size: 12, delay: '-2.1s' },
        { top: '68%', left: '9%', size: 14, delay: '-3.0s' },
        { top: '72%', right: '9%', size: 13, delay: '-1.8s' },
      ];

  return (
    <div className="zs-scene-layer zs-scene-ramadan" aria-hidden="true">
      <div
        className="zs-motif-float"
        style={{
          position: 'absolute',
          top: compact ? '10%' : '10%',
          right: compact ? '18%' : '23%',
          color: 'var(--seasonal-motif-primary, #e4be6a)',
          opacity: 0.88,
        }}
      >
        <svg width={Math.round(78 * scale)} height={Math.round(78 * scale)} viewBox="0 0 80 80" fill="none">
          <path
            d="M46 10A29 29 0 1 0 70 53 23 23 0 0 1 46 10Z"
            fill="currentColor"
            fillOpacity="0.22"
            stroke="currentColor"
            strokeWidth="2.1"
            strokeLinejoin="round"
          />
          <path
            d="M43.5 16A24 24 0 1 0 62 52 20 20 0 0 1 43.5 16Z"
            stroke="currentColor"
            strokeWidth="0.9"
            strokeOpacity="0.55"
          />
        </svg>
      </div>

      {lanterns.map((l) => (
        <div
          key={l.id}
          className="zs-lantern-sway"
          style={{
            position: 'absolute',
            top: 0,
            [l.side]: l.offset,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            color: 'var(--seasonal-motif-primary, #e4be6a)',
            animationDuration: l.dur,
            animationDelay: l.delay,
          }}
        >
          <div
            style={{
              width: '1.5px',
              height: `${l.cord}px`,
              background: 'linear-gradient(180deg, transparent 0%, currentColor 100%)',
              opacity: 0.72,
            }}
          />
          <OrnateLanternSvg width={l.size} glowId={`zs-lg-${l.id}`} />
        </div>
      ))}

      {stars.map((s, idx) => (
        <div
          key={idx}
          className="zs-motif-twinkle"
          style={{
            position: 'absolute',
            top: s.top,
            left: s.left,
            right: s.right,
            color: 'var(--seasonal-motif-secondary, #f5dca0)',
            animationDelay: s.delay,
          }}
        >
          <EightPointStar size={s.size} />
        </div>
      ))}
    </div>
  );
}
