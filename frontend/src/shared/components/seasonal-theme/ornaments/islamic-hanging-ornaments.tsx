export function RamadanHangingSvg({ side }: { side: 'right' | 'left' }) {
  if (side === 'right') {
    return (
      <svg width="112" height="206" viewBox="0 0 112 206" fill="none" aria-hidden="true">
        <g opacity="0.82">
          <line x1="24" y1="0" x2="24" y2="50" stroke="currentColor" strokeWidth="1.25" />
          <circle cx="24" cy="26" r="2" fill="currentColor" fillOpacity="0.65" />
          <path
            d="M29 53 A12.5 12.5 0 1 0 29 77 A9.8 9.8 0 1 1 29 53 Z"
            fill="currentColor"
            fillOpacity="0.16"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinejoin="round"
          />
          <line x1="24" y1="78" x2="24" y2="104" stroke="currentColor" strokeWidth="1.1" strokeOpacity="0.82" />
          <polygon points="24,104 28.5,111 24,118 19.5,111" fill="currentColor" fillOpacity="0.18" stroke="currentColor" strokeWidth="1.25" />
        </g>
        <g>
          <line x1="72" y1="0" x2="72" y2="66" stroke="currentColor" strokeWidth="1.4" />
          <polygon points="72,26 76.5,31 72,36 67.5,31" fill="currentColor" fillOpacity="0.18" stroke="currentColor" strokeWidth="1.2" />
          <circle cx="72" cy="70" r="3.5" stroke="currentColor" strokeWidth="1.35" />
          <path d="M60 83 C60 76.5 65 73.5 72 73.5 C79 73.5 84 76.5 84 83 Z" fill="currentColor" fillOpacity="0.18" stroke="currentColor" strokeWidth="1.45" />
          <line x1="56" y1="83" x2="88" y2="83" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          <path d="M59 83 L54 132 L61 151 L83 151 L90 132 L85 83 Z" fill="currentColor" fillOpacity="0.12" stroke="currentColor" strokeWidth="1.45" strokeLinejoin="round" />
          <line x1="72" y1="83" x2="72" y2="151" stroke="currentColor" strokeWidth="1.05" strokeOpacity="0.65" />
          <path d="M64 108 L72 97 L80 108 L72 130 Z" fill="currentColor" fillOpacity="0.2" stroke="currentColor" strokeWidth="1.2" />
          <circle cx="72" cy="112" r="3.2" fill="currentColor" fillOpacity="0.72" />
          <line x1="58" y1="151" x2="86" y2="151" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          <path d="M64 151 L72 164 L80 151 Z" fill="currentColor" fillOpacity="0.16" stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" />
          <line x1="72" y1="164" x2="72" y2="184" stroke="currentColor" strokeWidth="1.2" />
          <polygon points="72,184 76,191 72,198 68,191" fill="currentColor" fillOpacity="0.25" stroke="currentColor" strokeWidth="1.25" />
        </g>
      </svg>
    );
  }
  return (
    <svg width="106" height="182" viewBox="0 0 106 182" fill="none" aria-hidden="true">
      <g>
        <line x1="38" y1="0" x2="38" y2="48" stroke="currentColor" strokeWidth="1.35" />
        <circle cx="38" cy="51.5" r="3" stroke="currentColor" strokeWidth="1.3" />
        <path d="M28.5 62 C28.5 56.5 32.5 54.5 38 54.5 C43.5 54.5 47.5 56.5 47.5 62 Z" fill="currentColor" fillOpacity="0.18" stroke="currentColor" strokeWidth="1.4" />
        <line x1="25.5" y1="62" x2="50.5" y2="62" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" />
        <path d="M28 62 L24 104 L30 120 L46 120 L52 104 L48 62 Z" fill="currentColor" fillOpacity="0.12" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
        <line x1="38" y1="62" x2="38" y2="120" stroke="currentColor" strokeWidth="1" strokeOpacity="0.6" />
        <path d="M32 84 L38 75 L44 84 L38 102 Z" fill="currentColor" fillOpacity="0.18" stroke="currentColor" strokeWidth="1.1" />
        <circle cx="38" cy="88" r="2.6" fill="currentColor" fillOpacity="0.68" />
        <path d="M31.5 120 L38 131 L44.5 120 Z" fill="currentColor" fillOpacity="0.16" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
        <line x1="38" y1="131" x2="38" y2="150" stroke="currentColor" strokeWidth="1.15" />
        <polygon points="38,150 41.5,156 38,162 34.5,156" fill="currentColor" fillOpacity="0.24" stroke="currentColor" strokeWidth="1.2" />
      </g>
      <g opacity="0.82">
        <line x1="80" y1="0" x2="80" y2="42" stroke="currentColor" strokeWidth="1.2" />
        <rect x="71" y="46" width="18" height="18" fill="currentColor" fillOpacity="0.14" stroke="currentColor" strokeWidth="1.3" />
        <rect x="71" y="46" width="18" height="18" transform="rotate(45 80 55)" fill="currentColor" fillOpacity="0.14" stroke="currentColor" strokeWidth="1.3" />
        <circle cx="80" cy="55" r="2.5" fill="currentColor" fillOpacity="0.7" />
        <line x1="80" y1="68" x2="80" y2="94" stroke="currentColor" strokeWidth="1.05" />
        <circle cx="80" cy="97" r="2.6" fill="currentColor" fillOpacity="0.25" stroke="currentColor" strokeWidth="1.2" />
      </g>
    </svg>
  );
}

export function EidFitrHangingSvg({ side }: { side: 'right' | 'left' }) {
  if (side === 'right') {
    return (
      <svg width="112" height="200" viewBox="0 0 112 200" fill="none" aria-hidden="true">
        <g opacity="0.82">
          <line x1="24" y1="0" x2="24" y2="46" stroke="currentColor" strokeWidth="1.25" />
          <path d="M30 49 A13 13 0 1 0 30 75 A10 10 0 1 1 30 49 Z" fill="currentColor" fillOpacity="0.16" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
          <rect x="27" y="59" width="6" height="6" stroke="currentColor" strokeWidth="1.05" />
          <rect x="27" y="59" width="6" height="6" transform="rotate(45 30 62)" stroke="currentColor" strokeWidth="1.05" />
          <line x1="24" y1="76" x2="24" y2="104" stroke="currentColor" strokeWidth="1.1" />
          <circle cx="24" cy="107" r="2.6" fill="currentColor" fillOpacity="0.25" stroke="currentColor" strokeWidth="1.2" />
        </g>
        <g>
          <line x1="72" y1="0" x2="72" y2="62" stroke="currentColor" strokeWidth="1.4" />
          <circle cx="72" cy="30" r="2.6" fill="currentColor" fillOpacity="0.65" />
          <rect x="56" y="70" width="32" height="32" fill="currentColor" fillOpacity="0.12" stroke="currentColor" strokeWidth="1.45" />
          <rect x="56" y="70" width="32" height="32" transform="rotate(45 72 86)" fill="currentColor" fillOpacity="0.12" stroke="currentColor" strokeWidth="1.45" />
          <circle cx="72" cy="86" r="9.5" stroke="currentColor" strokeWidth="1.15" strokeOpacity="0.8" />
          <circle cx="72" cy="86" r="3" fill="currentColor" fillOpacity="0.7" />
          <line x1="72" y1="108" x2="72" y2="148" stroke="currentColor" strokeWidth="1.25" />
          <polygon points="72,148 80,162 72,176 64,162" fill="currentColor" fillOpacity="0.18" stroke="currentColor" strokeWidth="1.35" />
          <circle cx="72" cy="162" r="2.6" fill="currentColor" fillOpacity="0.7" />
        </g>
      </svg>
    );
  }
  return (
    <svg width="106" height="176" viewBox="0 0 106 176" fill="none" aria-hidden="true">
      <g>
        <line x1="38" y1="0" x2="38" y2="48" stroke="currentColor" strokeWidth="1.35" />
        <path d="M46 52 A19 19 0 1 0 46 88 A14.8 14.8 0 1 1 46 52 Z" fill="currentColor" fillOpacity="0.16" stroke="currentColor" strokeWidth="1.45" strokeLinejoin="round" />
        <rect x="41" y="65" width="9" height="9" fill="currentColor" fillOpacity="0.16" stroke="currentColor" strokeWidth="1.15" />
        <rect x="41" y="65" width="9" height="9" transform="rotate(45 45.5 69.5)" fill="currentColor" fillOpacity="0.16" stroke="currentColor" strokeWidth="1.15" />
        <line x1="38" y1="90" x2="38" y2="132" stroke="currentColor" strokeWidth="1.2" />
        <polygon points="38,132 43.5,141 38,150 32.5,141" fill="currentColor" fillOpacity="0.2" stroke="currentColor" strokeWidth="1.25" />
      </g>
      <g opacity="0.82">
        <line x1="80" y1="0" x2="80" y2="46" stroke="currentColor" strokeWidth="1.2" />
        <polygon points="80,46 87,58 80,70 73,58" fill="currentColor" fillOpacity="0.16" stroke="currentColor" strokeWidth="1.25" />
        <circle cx="80" cy="58" r="2.2" fill="currentColor" fillOpacity="0.65" />
        <line x1="80" y1="70" x2="80" y2="96" stroke="currentColor" strokeWidth="1.05" />
        <circle cx="80" cy="99" r="2.3" stroke="currentColor" strokeWidth="1.15" />
      </g>
    </svg>
  );
}

export function EidAdhaHangingSvg({ side }: { side: 'right' | 'left' }) {
  if (side === 'right') {
    return (
      <svg width="112" height="202" viewBox="0 0 112 202" fill="none" aria-hidden="true">
        <g opacity="0.82">
          <line x1="24" y1="0" x2="24" y2="48" stroke="currentColor" strokeWidth="1.25" />
          <path d="M29 51 A12.5 12.5 0 1 0 29 75 A9.8 9.8 0 1 1 29 51 Z" fill="currentColor" fillOpacity="0.16" stroke="currentColor" strokeWidth="1.4" />
          <line x1="24" y1="76" x2="24" y2="104" stroke="currentColor" strokeWidth="1.1" />
          <polygon points="24,104 28,111 24,118 20,111" fill="currentColor" fillOpacity="0.2" stroke="currentColor" strokeWidth="1.2" />
        </g>
        <g>
          <line x1="72" y1="0" x2="72" y2="58" stroke="currentColor" strokeWidth="1.4" />
          <polygon points="72,24 76,29 72,34 68,29" fill="currentColor" fillOpacity="0.18" stroke="currentColor" strokeWidth="1.2" />
          <path d="M72 58 C84 67 89 80 89 98 L89 126 L72 140 L55 126 L55 98 C55 80 60 67 72 58 Z" fill="currentColor" fillOpacity="0.13" stroke="currentColor" strokeWidth="1.45" strokeLinejoin="round" />
          <rect x="62" y="88" width="20" height="20" fill="currentColor" fillOpacity="0.14" stroke="currentColor" strokeWidth="1.2" />
          <rect x="62" y="88" width="20" height="20" transform="rotate(45 72 98)" fill="currentColor" fillOpacity="0.14" stroke="currentColor" strokeWidth="1.2" />
          <circle cx="72" cy="98" r="2.8" fill="currentColor" fillOpacity="0.72" />
          <line x1="72" y1="140" x2="72" y2="170" stroke="currentColor" strokeWidth="1.25" />
          <polygon points="72,170 77,179 72,188 67,179" fill="currentColor" fillOpacity="0.22" stroke="currentColor" strokeWidth="1.3" />
        </g>
      </svg>
    );
  }
  return (
    <svg width="106" height="178" viewBox="0 0 106 178" fill="none" aria-hidden="true">
      <g>
        <line x1="38" y1="0" x2="38" y2="48" stroke="currentColor" strokeWidth="1.35" />
        <circle cx="38" cy="51" r="2.6" stroke="currentColor" strokeWidth="1.25" />
        <path d="M45 55 A18 18 0 1 0 45 89 A14 14 0 1 1 45 55 Z" fill="currentColor" fillOpacity="0.16" stroke="currentColor" strokeWidth="1.45" strokeLinejoin="round" />
        <line x1="38" y1="90" x2="38" y2="132" stroke="currentColor" strokeWidth="1.2" />
        <polygon points="38,132 44,142 38,152 32,142" fill="currentColor" fillOpacity="0.2" stroke="currentColor" strokeWidth="1.3" />
      </g>
      <g opacity="0.82">
        <line x1="80" y1="0" x2="80" y2="44" stroke="currentColor" strokeWidth="1.2" />
        <polygon points="80,44 90,54 90,68 80,78 70,68 70,54" fill="currentColor" fillOpacity="0.13" stroke="currentColor" strokeWidth="1.3" />
        <circle cx="80" cy="61" r="2.5" fill="currentColor" fillOpacity="0.7" />
        <line x1="80" y1="78" x2="80" y2="100" stroke="currentColor" strokeWidth="1.05" />
      </g>
    </svg>
  );
}
