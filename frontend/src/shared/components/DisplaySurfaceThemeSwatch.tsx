import { CheckIcon } from '@/shared/components/icons/AppIcons';
import {
  DISPLAY_SURFACE_THEMES,
  type DisplaySurfaceTheme,
  type DisplaySurfaceThemePreset,
} from '@/lib/theme';

export function DisplaySurfaceThemeSwatch({
  preset,
  size = 'md',
}: {
  preset: DisplaySurfaceThemePreset;
  size?: 'sm' | 'md';
}) {
  const width = size === 'sm' ? '34px' : '40px';
  const height = size === 'sm' ? '26px' : '30px';
  return (
    <span
      aria-hidden="true"
      data-surface-swatch="true"
      style={{
        width,
        height,
        borderRadius: '7px',
        background: preset.preview.canvas,
        border: `1.5px solid ${preset.preview.border}`,
        padding: '3px',
        display: 'inline-flex',
        flexDirection: 'column',
        justifyContent: 'space-between',
        gap: '2px',
        flexShrink: 0,
        boxSizing: 'border-box',
      }}
    >
      <span
        data-surface-swatch="true"
        style={{
          display: 'block',
          height: '5px',
          borderRadius: '2px',
          background: preset.preview.elevated,
          border: `1px solid ${preset.preview.border}`,
        }}
      />
      <span
        data-surface-swatch="true"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '2px',
          flex: 1,
          borderRadius: '3px',
          background: preset.preview.panel,
          border: `1px solid ${preset.preview.border}`,
          padding: '0 3px',
        }}
      >
        <span
          data-surface-swatch="true"
          style={{
            display: 'block',
            width: '55%',
            height: '3px',
            borderRadius: '2px',
            background: preset.preview.text,
            opacity: 0.78,
          }}
        />
        <span
          data-surface-swatch="true"
          style={{
            display: 'block',
            width: '25%',
            height: '4px',
            borderRadius: '2px',
            background: 'var(--primary, #170c5c)',
          }}
        />
      </span>
    </span>
  );
}

export function DisplaySurfaceThemeGrid({
  value,
  onChange,
  isEn = false,
  disabled = false,
  compact = false,
}: {
  value: DisplaySurfaceTheme;
  onChange: (theme: DisplaySurfaceTheme) => void;
  isEn?: boolean;
  disabled?: boolean;
  compact?: boolean;
}) {
  return (
    <div
      role="radiogroup"
      aria-label={isEn ? 'Display surface clarity' : 'وضوح العرض وتباين الخلفية'}
      style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
        gap: compact ? '6px' : '8px',
      }}
    >
      {DISPLAY_SURFACE_THEMES.map((preset) => {
        const isSelected = value === preset.id;
        return (
          <button
            key={preset.id}
            type="button"
            role="radio"
            aria-checked={isSelected}
            disabled={disabled}
            data-surface-swatch="true"
            onClick={() => onChange(preset.id)}
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: compact ? '8px' : '10px',
              padding: compact ? '7px 8px' : '8px 10px',
              borderRadius: '8px',
              border: isSelected ? '1.5px solid var(--primary, #170e5e)' : '1px solid #cbd5e1',
              background: isSelected ? 'var(--color-primary-light, rgba(23, 12, 92, 0.08))' : '#ffffff',
              cursor: disabled ? 'not-allowed' : 'pointer',
              opacity: disabled ? 0.65 : 1,
              textAlign: isEn ? 'left' : 'right',
              whiteSpace: 'normal',
              boxSizing: 'border-box',
              minWidth: 0,
              width: '100%',
            }}
          >
            <DisplaySurfaceThemeSwatch preset={preset} size={compact ? 'sm' : 'md'} />
            <div style={{ minWidth: 0, flex: 1, display: 'flex', flexDirection: 'column', gap: '2px', whiteSpace: 'normal' }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '4px' }}>
                <span
                  style={{
                    fontSize: compact ? '11.5px' : '12px',
                    fontWeight: 700,
                    color: '#0f172a',
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                  }}
                >
                  {isEn ? preset.shortLabelEn : preset.shortLabelAr}
                </span>
                {isSelected && (
                  <span
                    data-surface-swatch="true"
                    style={{
                      width: '16px',
                      height: '16px',
                      borderRadius: '999px',
                      background: 'var(--primary, #170e5e)',
                      color: '#ffffff',
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      flexShrink: 0,
                    }}
                  >
                    <CheckIcon size={10} color="#ffffff" strokeWidth={3} />
                  </span>
                )}
              </div>
              <span
                style={{
                  fontSize: '10.5px',
                  fontWeight: 500,
                  color: '#475569',
                  lineHeight: 1.35,
                  whiteSpace: 'normal',
                  overflowWrap: 'break-word',
                  display: '-webkit-box',
                  WebkitLineClamp: 2,
                  WebkitBoxOrient: 'vertical',
                  overflow: 'hidden',
                }}
              >
                {isEn ? preset.descriptionEn : preset.descriptionAr}
              </span>
            </div>
          </button>
        );
      })}
    </div>
  );
}
