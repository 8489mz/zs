interface SceneProps {
  compact?: boolean;
}

/**
 * Default Enterprise Theme (Executive Light Precision):
 * Subtle royal-navy architectural engineering arcs, fine diagonals, and corner brackets.
 * Calm, institutional, GPU-only slow orbit with zero clutter.
 */
export function DefaultPrecisionScene({ compact = false }: SceneProps) {
  const ringLarge = compact ? 170 : 400;
  const ringSmall = compact ? 130 : 320;

  return (
    <div className="zs-scene-layer zs-scene-default-precision" aria-hidden="true">
      {/* Top-Left Concentric Engineering Ring */}
      <div
        style={{
          position: 'absolute',
          top: compact ? '-56px' : '-92px',
          left: compact ? '-48px' : '-68px',
          width: `${ringLarge}px`,
          height: `${ringLarge}px`,
          color: '#170e5e',
          opacity: compact ? 0.14 : 0.12,
        }}
      >
        <svg width="100%" height="100%" viewBox="0 0 420 420" fill="none">
          <g className="zs-orbit-default" style={{ transformOrigin: '210px 210px' }}>
            <circle cx="210" cy="210" r="192" stroke="currentColor" strokeWidth="1" strokeDasharray="4 8" />
            <circle cx="210" cy="210" r="146" stroke="#2563eb" strokeWidth="1.2" strokeOpacity="0.7" />
            <circle cx="210" cy="64" r="4" fill="#2563eb" />
            <circle cx="356" cy="210" r="3" fill="#170e5e" />
          </g>
          <circle cx="210" cy="210" r="96" stroke="currentColor" strokeWidth="0.9" strokeOpacity="0.55" />
        </svg>
      </div>

      {/* Bottom-Right Precision Compass Arc */}
      <div
        style={{
          position: 'absolute',
          bottom: compact ? '-52px' : '-92px',
          right: compact ? '-44px' : '-68px',
          width: `${ringSmall}px`,
          height: `${ringSmall}px`,
          color: '#170e5e',
          opacity: compact ? 0.13 : 0.11,
        }}
      >
        <svg width="100%" height="100%" viewBox="0 0 340 340" fill="none">
          <g className="zs-orbit-default-rev" style={{ transformOrigin: '170px 170px' }}>
            <circle cx="170" cy="170" r="154" stroke="currentColor" strokeWidth="1.1" strokeDasharray="6 8" />
            <circle cx="170" cy="170" r="112" stroke="#2563eb" strokeWidth="1.1" strokeOpacity="0.65" />
            <circle cx="170" cy="58" r="3.5" fill="#2563eb" />
          </g>
        </svg>
      </div>

      {/* Subtle Diagonal Hairlines */}
      {!compact && (
        <svg
          width="100%"
          height="100%"
          viewBox="0 0 1440 860"
          preserveAspectRatio="none"
          style={{ position: 'absolute', inset: 0, color: '#170e5e', opacity: 0.065 }}
        >
          <line x1="0" y1="680" x2="540" y2="140" stroke="currentColor" strokeWidth="1.1" />
          <line x1="900" y1="720" x2="1440" y2="180" stroke="#2563eb" strokeWidth="1.1" />
        </svg>
      )}

      {/* Corner Registration Brackets */}
      <svg
        width={compact ? '22' : '34'}
        height={compact ? '22' : '34'}
        viewBox="0 0 36 36"
        fill="none"
        style={{
          position: 'absolute',
          top: compact ? '12px' : '24px',
          right: compact ? '12px' : '26px',
          color: '#170e5e',
          opacity: 0.2,
        }}
      >
        <path d="M4 2 H34 V32" stroke="currentColor" strokeWidth="1.5" />
      </svg>
      <svg
        width={compact ? '22' : '34'}
        height={compact ? '22' : '34'}
        viewBox="0 0 36 36"
        fill="none"
        style={{
          position: 'absolute',
          bottom: compact ? '12px' : '24px',
          left: compact ? '12px' : '26px',
          color: '#170e5e',
          opacity: 0.2,
        }}
      >
        <path d="M32 34 H2 V4" stroke="currentColor" strokeWidth="1.5" />
      </svg>
    </div>
  );
}
