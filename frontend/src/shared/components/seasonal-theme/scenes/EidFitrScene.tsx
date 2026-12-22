interface SceneProps {
  compact?: boolean;
}

function MedallionSvg({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" fill="none" aria-hidden="true" style={{ display: 'block' }}>
      <circle cx="24" cy="24" r="21" stroke="currentColor" strokeWidth="1.2" strokeOpacity="0.48" />
      <rect
        x="11"
        y="11"
        width="26"
        height="26"
        stroke="currentColor"
        strokeWidth="1.5"
        fill="currentColor"
        fillOpacity="0.16"
      />
      <rect
        x="11"
        y="11"
        width="26"
        height="26"
        transform="rotate(45 24 24)"
        stroke="currentColor"
        strokeWidth="1.5"
        fill="currentColor"
        fillOpacity="0.16"
      />
      <circle cx="24" cy="24" r="6.5" stroke="currentColor" strokeWidth="1.4" fill="currentColor" fillOpacity="0.28" />
      <circle cx="24" cy="24" r="2.2" fill="var(--seasonal-motif-glow, #fef3c7)" />
    </svg>
  );
}

/**
 * Eid Al-Fitr executive scene: suspended golden 8-point medallions, corner festoon arches,
 * luminous Shawwal crescent, and floating geometric festive ribbons (zero cartoons).
 */
export function EidFitrScene({ compact = false }: SceneProps) {
  const medallions = compact
    ? [
        { side: 'left' as const, offset: '6%', cord: 20, size: 28, dur: '6.2s', delay: '0s' },
        { side: 'right' as const, offset: '6%', cord: 28, size: 26, dur: '6.8s', delay: '-1.4s' },
      ]
    : [
        { side: 'left' as const, offset: '5.5%', cord: 86, size: 52, dur: '6.4s', delay: '0s' },
        { side: 'left' as const, offset: '14.5%', cord: 44, size: 36, dur: '5.6s', delay: '-1.6s' },
        { side: 'left' as const, offset: '22%', cord: 112, size: 28, dur: '7.1s', delay: '-2.8s' },
        { side: 'right' as const, offset: '5.5%', cord: 72, size: 50, dur: '6.9s', delay: '-0.8s' },
        { side: 'right' as const, offset: '14.5%', cord: 118, size: 36, dur: '6.0s', delay: '-2.2s' },
        { side: 'right' as const, offset: '22%', cord: 48, size: 28, dur: '6.6s', delay: '-3.4s' },
      ];

  const ribbons = compact
    ? [
        { top: '68%', left: '8%', size: 15, dur: '7.5s', delay: '0s', rot: 18 },
        { top: '70%', right: '8%', size: 15, dur: '8.2s', delay: '-2s', rot: -20 },
      ]
    : [
        { top: '42%', left: '8%', size: 22, dur: '7.8s', delay: '0s', rot: 15 },
        { top: '64%', left: '14%', size: 18, dur: '8.8s', delay: '-2.1s', rot: -24 },
        { top: '78%', left: '7%', size: 24, dur: '9.4s', delay: '-4.2s', rot: 32 },
        { top: '44%', right: '8%', size: 22, dur: '8.2s', delay: '-1.3s', rot: -18 },
        { top: '66%', right: '14%', size: 18, dur: '9.0s', delay: '-3.1s', rot: 22 },
        { top: '79%', right: '7%', size: 24, dur: '8.6s', delay: '-5.0s', rot: -30 },
      ];

  return (
    <div className="zs-scene-layer zs-scene-eid-fitr" aria-hidden="true">
      <svg
        width="100%"
        height={compact ? '56' : '124'}
        viewBox="0 0 1200 124"
        preserveAspectRatio="none"
        style={{
          position: 'absolute',
          top: 0,
          left: 0,
          right: 0,
          color: 'var(--seasonal-motif-primary, #e6c677)',
          opacity: 0.45,
        }}
      >
        <path d="M0 0 Q 170 98 360 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeDasharray="4 4" />
        <path d="M1200 0 Q 1030 98 840 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeDasharray="4 4" />
      </svg>

      {medallions.map((m, i) => (
        <div
          key={i}
          className="zs-lantern-sway"
          style={{
            position: 'absolute',
            top: 0,
            [m.side]: m.offset,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            color: 'var(--seasonal-motif-primary, #e6c677)',
            animationDuration: m.dur,
            animationDelay: m.delay,
          }}
        >
          <div
            style={{
              width: '1.3px',
              height: `${m.cord}px`,
              background: 'linear-gradient(180deg, transparent 0%, currentColor 100%)',
              opacity: 0.72,
            }}
          />
          <MedallionSvg size={m.size} />
        </div>
      ))}

      {!compact && (
        <div
          className="zs-motif-float"
          style={{
            position: 'absolute',
            bottom: '10%',
            left: '21%',
            color: 'var(--seasonal-motif-secondary, #6ee7b7)',
            opacity: 0.58,
          }}
        >
          <svg width="56" height="56" viewBox="0 0 64 64" fill="none">
            <path
              d="M37 8A23 23 0 1 0 56 42 18 18 0 0 1 37 8Z"
              stroke="currentColor"
              strokeWidth="1.8"
              fill="currentColor"
              fillOpacity="0.16"
            />
          </svg>
        </div>
      )}

      {ribbons.map((r, i) => (
        <div
          key={i}
          className="zs-motif-float"
          style={{
            position: 'absolute',
            top: r.top,
            left: r.left,
            right: r.right,
            color: i % 2 === 0 ? 'var(--seasonal-motif-primary, #e6c677)' : 'var(--seasonal-motif-secondary, #6ee7b7)',
            opacity: 0.72,
            animationDuration: r.dur,
            animationDelay: r.delay,
          }}
        >
          <svg
            width={r.size}
            height={r.size}
            viewBox="0 0 24 24"
            fill="none"
            style={{ transform: `rotate(${r.rot}deg)` }}
          >
            {i % 2 === 0 ? (
              <polygon
                points="12,2 22,12 12,22 2,12"
                stroke="currentColor"
                strokeWidth="1.5"
                fill="currentColor"
                fillOpacity="0.2"
              />
            ) : (
              <path d="M4 18 C8 10, 16 14, 20 6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
            )}
          </svg>
        </div>
      ))}

      <svg
        width={compact ? '100' : '220'}
        height={compact ? '84' : '180'}
        viewBox="0 0 220 180"
        fill="none"
        style={{
          position: 'absolute',
          bottom: 0,
          right: 0,
          color: 'var(--seasonal-motif-primary, #e6c677)',
          opacity: 0.28,
        }}
      >
        <path d="M220 180 V36 C162 46 116 94 102 180" stroke="currentColor" strokeWidth="1.4" />
        <path d="M220 180 V74 C178 82 146 118 136 180" stroke="currentColor" strokeWidth="1.1" />
      </svg>
    </div>
  );
}
