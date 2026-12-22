interface SceneProps {
  compact?: boolean;
}

function MishkahLampSvg({ width, glowId }: { width: number; glowId: string }) {
  const height = Math.round(width * 1.48);
  return (
    <svg
      width={width}
      height={height}
      viewBox="0 0 64 95"
      fill="none"
      aria-hidden="true"
      style={{ display: 'block', overflow: 'visible' }}
    >
      <defs>
        <radialGradient id={glowId} cx="50%" cy="56%" r="50%">
          <stop offset="0%" stopColor="var(--seasonal-motif-glow, #fed7aa)" stopOpacity="0.88" />
          <stop offset="58%" stopColor="var(--seasonal-motif-primary, #dfb074)" stopOpacity="0.3" />
          <stop offset="100%" stopColor="var(--seasonal-motif-primary, #dfb074)" stopOpacity="0" />
        </radialGradient>
      </defs>
      <circle cx="32" cy="54" r="28" fill={`url(#${glowId})`} className="zs-motif-glow" />
      <circle cx="32" cy="5" r="3" stroke="currentColor" strokeWidth="1.4" />
      <line x1="32" y1="8" x2="17" y2="38" stroke="currentColor" strokeWidth="1" strokeOpacity="0.78" />
      <line x1="32" y1="8" x2="32" y2="28" stroke="currentColor" strokeWidth="1" strokeOpacity="0.78" />
      <line x1="32" y1="8" x2="47" y2="38" stroke="currentColor" strokeWidth="1" strokeOpacity="0.78" />
      <path
        d="M22 25 H42 L39 36 C48 41 51 52 46 63 C42 71 38 74 37 79 H27 C26 74 22 71 18 63 C13 52 16 41 25 36 Z"
        stroke="currentColor"
        strokeWidth="1.6"
        fill={`url(#${glowId})`}
        fillOpacity="0.46"
      />
      <path d="M18 52 H46" stroke="currentColor" strokeWidth="1.15" strokeOpacity="0.75" />
      <polygon points="32,45 38,52 32,59 26,52" stroke="currentColor" strokeWidth="1.2" fill="currentColor" fillOpacity="0.24" />
      <path d="M24 79 H40 L43 85 H21 Z" stroke="currentColor" strokeWidth="1.4" fill="currentColor" fillOpacity="0.2" />
      <circle cx="32" cy="90" r="2" fill="currentColor" />
    </svg>
  );
}

/**
 * Eid Al-Adha dignified architectural scene: burnished copper-gold skyline of domes,
 * slender minarets, and pointed arches along the horizon + hanging Mamluk mishkah lamps.
 * Strictly dignified royal enterprise luxury — zero cartoon illustrations.
 */
export function EidAdhaScene({ compact = false }: SceneProps) {
  const lamps = compact
    ? [
        { side: 'left' as const, offset: '6%', cord: 18, size: 28, dur: '7.0s', delay: '0s', id: 'adha-c1' },
        { side: 'right' as const, offset: '6%', cord: 26, size: 26, dur: '7.6s', delay: '-1.6s', id: 'adha-c2' },
      ]
    : [
        { side: 'left' as const, offset: '7%', cord: 82, size: 58, dur: '7.2s', delay: '0s', id: 'adha-1' },
        { side: 'left' as const, offset: '16.5%', cord: 40, size: 40, dur: '6.3s', delay: '-2.0s', id: 'adha-2' },
        { side: 'right' as const, offset: '7%', cord: 74, size: 58, dur: '7.8s', delay: '-1.1s', id: 'adha-3' },
        { side: 'right' as const, offset: '16.5%', cord: 112, size: 40, dur: '6.6s', delay: '-3.1s', id: 'adha-4' },
      ];

  return (
    <div className="zs-scene-layer zs-scene-eid-adha" aria-hidden="true">
      {lamps.map((l) => (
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
            color: 'var(--seasonal-motif-primary, #dfb074)',
            animationDuration: l.dur,
            animationDelay: l.delay,
          }}
        >
          <div
            style={{
              width: '1.4px',
              height: `${l.cord}px`,
              background: 'linear-gradient(180deg, transparent 0%, currentColor 100%)',
              opacity: 0.72,
            }}
          />
          <MishkahLampSvg width={l.size} glowId={`zs-mk-${l.id}`} />
        </div>
      ))}

      <svg
        viewBox="0 0 1440 320"
        preserveAspectRatio="xMidYMax slice"
        style={{
          position: 'absolute',
          bottom: 0,
          left: 0,
          right: 0,
          width: '100%',
          height: compact ? '40%' : '36%',
          color: 'var(--seasonal-motif-primary, #dfb074)',
          opacity: compact ? 0.56 : 0.64,
        }}
      >
        <defs>
          <linearGradient id="zs-adha-skyline-fill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="currentColor" stopOpacity="0.22" />
            <stop offset="100%" stopColor="currentColor" stopOpacity="0.04" />
          </linearGradient>
        </defs>
        <path
          d="M72 320 V116 L84 82 L96 116 V320 M68 148 H100 M68 192 H100"
          fill="url(#zs-adha-skyline-fill)"
          stroke="currentColor"
          strokeWidth="1.6"
        />
        <path d="M84 82 V64 M80 68 A6 6 0 1 0 88 68" stroke="currentColor" strokeWidth="1.4" fill="none" />
        <path
          d="M116 320 V222 C116 154 176 112 224 94 C272 112 332 154 332 222 V320 Z"
          fill="url(#zs-adha-skyline-fill)"
          stroke="currentColor"
          strokeWidth="1.8"
        />
        <path d="M224 94 V72 M218 76 A7 7 0 1 0 230 76" stroke="currentColor" strokeWidth="1.5" fill="none" />
        <path
          d="M168 320 V248 C168 220 194 202 224 192 C254 202 280 220 280 248 V320"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.2"
          strokeOpacity="0.65"
        />
        <path
          d="M1344 320 V116 L1356 82 L1368 116 V320 M1340 148 H1372 M1340 192 H1372"
          fill="url(#zs-adha-skyline-fill)"
          stroke="currentColor"
          strokeWidth="1.6"
        />
        <path d="M1356 82 V64 M1352 68 A6 6 0 1 0 1360 68" stroke="currentColor" strokeWidth="1.4" fill="none" />
        <path
          d="M1108 320 V222 C1108 154 1168 112 1216 94 C1264 112 1324 154 1324 222 V320 Z"
          fill="url(#zs-adha-skyline-fill)"
          stroke="currentColor"
          strokeWidth="1.8"
        />
        <path d="M1216 94 V72 M1210 76 A7 7 0 1 0 1222 76" stroke="currentColor" strokeWidth="1.5" fill="none" />
        <path
          d="M1160 320 V248 C1160 220 1186 202 1216 192 C1246 202 1272 220 1272 248 V320"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.2"
          strokeOpacity="0.65"
        />
        <path
          d="M0 320 V268 C22 252 44 252 66 268 V320 M332 320 V268 C362 248 394 248 424 268 V320 M424 320 V268 C454 248 486 248 516 268 V320 M924 320 V268 C954 248 986 248 1016 268 V320 M1016 320 V268 C1046 248 1078 248 1108 268 V320 M1374 320 V268 C1396 252 1418 252 1440 268 V320"
          fill="url(#zs-adha-skyline-fill)"
          stroke="currentColor"
          strokeWidth="1.35"
          strokeOpacity="0.72"
        />
      </svg>
    </div>
  );
}
