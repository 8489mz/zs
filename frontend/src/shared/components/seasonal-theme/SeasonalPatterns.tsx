import { useId, type CSSProperties } from 'react';
import type { SeasonalThemeId } from '@/lib/seasonal-theme';

interface SeasonalPatternProps {
  theme: SeasonalThemeId;
  opacity?: number;
  color?: string;
  className?: string;
  style?: CSSProperties;
  includeDefaultPattern?: boolean;
}

/**
 * Lightweight, pure geometric inline SVG watermark layer (0 external images, 0 Canvas).
 * Opacity stays restrained (0.04–0.085) for executive minimalist enterprise aesthetics.
 * Strictly zero Christmas symbols, zero cartoons, zero AI sparkles.
 */
export function SeasonalGeometricPattern({
  theme,
  opacity = 0.065,
  color = 'currentColor',
  className,
  style,
  includeDefaultPattern = false,
}: SeasonalPatternProps) {
  const uid = useId().replace(/:/g, '');
  if (theme === 'default' && !includeDefaultPattern) return null;

  const patternId = `zs-seasonal-pat-${theme}-${uid}`;

  return (
    <svg
      aria-hidden="true"
      className={className}
      width="100%"
      height="100%"
      style={{
        position: 'absolute',
        inset: 0,
        width: '100%',
        height: '100%',
        pointerEvents: 'none',
        opacity,
        color,
        ...style,
      }}
    >
      <defs>
        {theme === 'default' && (
          <pattern id={patternId} width="56" height="56" patternUnits="userSpaceOnUse">
            <path d="M 56 0 L 0 0 0 56" fill="none" stroke="currentColor" strokeWidth="0.65" strokeOpacity="0.72" />
            <line x1="-3" y1="0" x2="3" y2="0" stroke="currentColor" strokeWidth="1.2" />
            <line x1="0" y1="-3" x2="0" y2="3" stroke="currentColor" strokeWidth="1.2" />
          </pattern>
        )}

        {theme === 'ramadan' && (
          <pattern id={patternId} width="64" height="64" patternUnits="userSpaceOnUse">
            <path
              d="M32 4 L40 24 L60 32 L40 40 L32 60 L24 40 L4 32 L24 24 Z"
              fill="none"
              stroke="currentColor"
              strokeWidth="0.9"
            />
            <polygon
              points="32,14 44.7,19.3 50,32 44.7,44.7 32,50 19.3,44.7 14,32 19.3,19.3"
              fill="none"
              stroke="currentColor"
              strokeWidth="0.7"
            />
            <circle cx="32" cy="32" r="5" fill="none" stroke="currentColor" strokeWidth="0.7" />
          </pattern>
        )}

        {theme === 'eid_fitr' && (
          <pattern id={patternId} width="56" height="56" patternUnits="userSpaceOnUse">
            <rect
              x="16"
              y="16"
              width="24"
              height="24"
              fill="none"
              stroke="currentColor"
              strokeWidth="0.8"
            />
            <rect
              x="16"
              y="16"
              width="24"
              height="24"
              transform="rotate(45 28 28)"
              fill="none"
              stroke="currentColor"
              strokeWidth="0.8"
            />
            <circle cx="28" cy="28" r="18" fill="none" stroke="currentColor" strokeWidth="0.55" />
            <circle cx="28" cy="28" r="3.5" fill="none" stroke="currentColor" strokeWidth="0.75" />
          </pattern>
        )}

        {theme === 'eid_adha' && (
          <pattern id={patternId} width="60" height="60" patternUnits="userSpaceOnUse">
            <path
              d="M30 2 L58 30 L30 58 L2 30 Z"
              fill="none"
              stroke="currentColor"
              strokeWidth="0.8"
            />
            <path
              d="M15 15 H45 V45 H15 Z"
              fill="none"
              stroke="currentColor"
              strokeWidth="0.7"
            />
            <path
              d="M30 12 L42 30 L30 48 L18 30 Z"
              fill="none"
              stroke="currentColor"
              strokeWidth="0.7"
            />
            <circle cx="30" cy="30" r="4" fill="none" stroke="currentColor" strokeWidth="0.75" />
          </pattern>
        )}

        {theme === 'hijri_new_year' && (
          <pattern id={patternId} width="64" height="64" patternUnits="userSpaceOnUse">
            <polygon
              points="32,6 50.4,13.6 58,32 50.4,50.4 32,58 13.6,50.4 6,32 13.6,13.6"
              fill="none"
              stroke="currentColor"
              strokeWidth="0.8"
            />
            <circle cx="32" cy="32" r="16" fill="none" stroke="currentColor" strokeWidth="0.65" />
            <circle cx="32" cy="32" r="8" fill="none" stroke="currentColor" strokeWidth="0.65" />
            <line x1="0" y1="32" x2="64" y2="32" stroke="currentColor" strokeWidth="0.35" />
            <line x1="32" y1="0" x2="32" y2="64" stroke="currentColor" strokeWidth="0.35" />
          </pattern>
        )}

        {theme === 'new_year' && (
          <pattern id={patternId} width="64" height="64" patternUnits="userSpaceOnUse">
            <line x1="0" y1="64" x2="64" y2="0" stroke="currentColor" strokeWidth="0.7" />
            <line x1="0" y1="32" x2="32" y2="0" stroke="currentColor" strokeWidth="0.5" />
            <line x1="32" y1="64" x2="64" y2="32" stroke="currentColor" strokeWidth="0.5" />
            <rect
              x="22"
              y="22"
              width="20"
              height="20"
              transform="rotate(45 32 32)"
              fill="none"
              stroke="currentColor"
              strokeWidth="0.6"
            />
          </pattern>
        )}
      </defs>
      <rect width="100%" height="100%" fill={`url(#${patternId})`} />
    </svg>
  );
}

interface SeasonalEmblemProps {
  theme: SeasonalThemeId;
  size?: number;
  color?: string;
  className?: string;
  style?: CSSProperties;
}

/**
 * Refined single-weight minimalist line emblems for each season.
 * Ramadan: crescent + geometric lantern outline
 * Eid Fitr: 8-point geometric Islamic star crest
 * Eid Adha: architectural geometric arch & diamond crest (dignified, zero cartoons)
 * Hijri New Year: fine crescent inside geometric ring
 * New Year: executive geometric precision emblem (zero Christmas symbols, zero AI sparkles)
 */
export function SeasonalEmblem({
  theme,
  size = 18,
  color = 'currentColor',
  className,
  style,
}: SeasonalEmblemProps) {
  if (theme === 'ramadan') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke={color}
        strokeWidth="1.65"
        strokeLinecap="round"
        strokeLinejoin="round"
        className={className}
        style={style}
        aria-hidden="true"
      >
        <path d="M12.2 3.5a7.5 7.5 0 1 0 7.6 10.6 5.9 5.9 0 0 1-7.6-10.6Z" />
        <line x1="17.5" y1="3" x2="17.5" y2="5.2" />
        <path d="M15.4 7.4h4.2l.8 4.1-2.9 2.2-2.9-2.2.8-4.1Z" />
        <path d="M16.2 7.4a1.3 1.3 0 0 1 2.6 0" />
      </svg>
    );
  }

  if (theme === 'eid_fitr') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke={color}
        strokeWidth="1.65"
        strokeLinecap="round"
        strokeLinejoin="round"
        className={className}
        style={style}
        aria-hidden="true"
      >
        <rect x="6" y="6" width="12" height="12" />
        <rect x="6" y="6" width="12" height="12" transform="rotate(45 12 12)" />
        <circle cx="12" cy="12" r="2.2" />
      </svg>
    );
  }

  if (theme === 'eid_adha') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke={color}
        strokeWidth="1.65"
        strokeLinecap="round"
        strokeLinejoin="round"
        className={className}
        style={style}
        aria-hidden="true"
      >
        <path d="M4.5 20V11.5C4.5 7.2 8 4.4 12 2.8c4 1.6 7.5 4.4 7.5 8.7V20" />
        <line x1="3" y1="20" x2="21" y2="20" />
        <polygon points="12,7.8 15.2,12 12,16.2 8.8,12" />
        <circle cx="12" cy="12" r="1.2" />
      </svg>
    );
  }

  if (theme === 'hijri_new_year') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke={color}
        strokeWidth="1.65"
        strokeLinecap="round"
        strokeLinejoin="round"
        className={className}
        style={style}
        aria-hidden="true"
      >
        <polygon points="12,2.5 18.7,5.3 21.5,12 18.7,18.7 12,21.5 5.3,18.7 2.5,12 5.3,5.3" />
        <path d="M13.5 7.5a4.8 4.8 0 1 0 3.2 7.5 3.8 3.8 0 0 1-3.2-7.5Z" />
      </svg>
    );
  }

  if (theme === 'new_year') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke={color}
        strokeWidth="1.65"
        strokeLinecap="round"
        strokeLinejoin="round"
        className={className}
        style={style}
        aria-hidden="true"
      >
        <line x1="12" y1="2.5" x2="12" y2="21.5" />
        <line x1="3.8" y1="7.2" x2="20.2" y2="16.8" />
        <line x1="20.2" y1="7.2" x2="3.8" y2="16.8" />
        <polyline points="9.6,5 12,7.2 14.4,5" />
        <polyline points="9.6,19 12,16.8 14.4,19" />
      </svg>
    );
  }

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke={color}
      strokeWidth="1.65"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      style={style}
      aria-hidden="true"
    >
      <rect x="4" y="4" width="16" height="16" rx="3" />
      <path d="M8.5 8.5h7l-7 7h7" />
    </svg>
  );
}
