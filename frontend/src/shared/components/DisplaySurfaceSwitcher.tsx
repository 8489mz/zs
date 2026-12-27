import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CheckIcon, MonitorIcon, RotateCcwIcon } from '@/shared/components/icons/AppIcons';
import {
  DISPLAY_SURFACE_THEMES,
  getDisplaySurfaceThemePreset,
  type DisplaySurfaceTheme,
} from '@/lib/theme';
import { useDisplaySurfaceTheme } from '@/shared/hooks/use-display-surface-theme';
import { DisplaySurfaceThemeSwatch } from '@/shared/components/DisplaySurfaceThemeSwatch';
import { toast } from '@/shared/components/system-alert';

export interface DisplaySurfaceSwitcherProps {
  variant?: 'toolbar' | 'pos';
  onFocusSearch?: () => void;
}

export function DisplaySurfaceSwitcher({
  variant = 'toolbar',
  onFocusSearch,
}: DisplaySurfaceSwitcherProps) {
  const { t, i18n } = useTranslation();
  const isEn = Boolean(i18n.language && i18n.language.startsWith('en'));
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const {
    tenantDefaultTheme,
    effectiveTheme,
    isDeviceOverridden,
    setDeviceTheme,
  } = useDisplaySurfaceTheme();

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpen(false);
        onFocusSearch?.();
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open, onFocusSearch]);

  const activePreset = getDisplaySurfaceThemePreset(effectiveTheme);
  const tenantDefaultPreset = getDisplaySurfaceThemePreset(tenantDefaultTheme);
  const isEnhanced = effectiveTheme !== 'standard';
  const isToolbar = variant === 'toolbar';

  const handleSelect = (theme: DisplaySurfaceTheme) => {
    setDeviceTheme(theme);
    const chosen = getDisplaySurfaceThemePreset(theme);
    toast.success(
      isEn
        ? `Display clarity set to "${chosen.shortLabelEn}" on this device`
        : `تم تطبيق نمط «${chosen.shortLabelAr}» على هذا الجهاز فقط`,
    );
    setOpen(false);
    onFocusSearch?.();
  };

  const handleFollowTenantDefault = () => {
    setDeviceTheme(null);
    toast.info(
      isEn
        ? `Following workspace default (${tenantDefaultPreset.shortLabelEn})`
        : `تمت استعادة افتراضي المنشأة (${tenantDefaultPreset.shortLabelAr})`,
    );
    setOpen(false);
    onFocusSearch?.();
  };

  return (
    <div ref={containerRef} style={{ position: 'relative', display: 'inline-flex' }}>
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t('pos.display_surface_theme.trigger_label', 'وضوح وتباين الشاشة')}
        title={
          isEn
            ? `Display clarity & contrast (${activePreset.shortLabelEn})`
            : `وضوح وتباين الشاشة (${activePreset.shortLabelAr})`
        }
        style={{
          position: 'relative',
          width: isToolbar ? '36px' : '34px',
          height: isToolbar ? '32px' : '34px',
          borderRadius: '8px',
          background: open || isEnhanced ? 'var(--color-primary-light, rgba(23, 12, 92, 0.08))' : '#ffffff',
          border: open || isEnhanced ? '1.5px solid var(--primary, #170e5e)' : '1px solid #cbd5e1',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          color: open || isEnhanced ? 'var(--primary, #170e5e)' : '#334155',
          cursor: 'pointer',
          boxSizing: 'border-box',
          flexShrink: 0,
        }}
      >
        <MonitorIcon size={15} />
        {isEnhanced && (
          <span
            aria-hidden="true"
            style={{
              position: 'absolute',
              top: '4px',
              insetInlineEnd: '4px',
              width: '6px',
              height: '6px',
              borderRadius: '999px',
              background: 'var(--primary, #170e5e)',
            }}
          />
        )}
      </button>

      {open && (
        <div
          role="menu"
          className="pos-display-surface-popover"
          data-surface-swatch="true"
          style={{
            position: 'absolute',
            top: 'calc(100% + 6px)',
            left: isEn ? 'auto' : 0,
            right: isEn ? 0 : 'auto',
            zIndex: 1220,
            width: '304px',
            maxWidth: 'calc(100vw - 20px)',
            background: '#ffffff',
            border: '1.5px solid #94a3b8',
            borderRadius: '12px',
            boxShadow: '0 14px 32px rgba(15, 23, 42, 0.18)',
            padding: '12px',
            display: 'flex',
            flexDirection: 'column',
            gap: '7px',
            direction: isEn ? 'ltr' : 'rtl',
            textAlign: isEn ? 'left' : 'right',
            boxSizing: 'border-box',
          }}
        >
          <div style={{ paddingBottom: '7px', borderBottom: '1px solid #cbd5e1' }}>
            <div style={{ fontSize: '13px', fontWeight: 800, color: '#0f172a' }}>
              {t('pos.display_surface_theme.title', 'وضوح وتباين الشاشة')}
            </div>
            <div style={{ fontSize: '12px', color: '#475569', marginTop: '3px', lineHeight: 1.4 }}>
              {isEn
                ? 'Washed-out or older monitor? Try High Contrast — saved on this device only.'
                : 'شاشتك باهتة أو قديمة؟ جرّب «تباين عالٍ» — يُحفظ لهذا الجهاز فقط دون التأثير على باقي الأجهزة.'}
            </div>
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
            {DISPLAY_SURFACE_THEMES.map((preset) => {
              const isSelected = effectiveTheme === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={isSelected}
                  data-surface-swatch="true"
                  onClick={() => handleSelect(preset.id)}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '9px',
                    width: '100%',
                    padding: '8px 9px',
                    borderRadius: '8px',
                    border: isSelected ? '1.5px solid var(--primary, #170e5e)' : '1px solid #cbd5e1',
                    background: isSelected ? 'var(--color-primary-light, rgba(23, 12, 92, 0.08))' : '#ffffff',
                    cursor: 'pointer',
                    textAlign: isEn ? 'left' : 'right',
                    whiteSpace: 'normal',
                    boxSizing: 'border-box',
                  }}
                >
                  <DisplaySurfaceThemeSwatch preset={preset} size="sm" />
                  <div style={{ minWidth: 0, flex: 1, display: 'flex', flexDirection: 'column', gap: '2px', whiteSpace: 'normal' }}>
                    <span style={{ fontSize: '12.5px', fontWeight: 700, color: '#0f172a' }}>
                      {isEn ? preset.labelEn : preset.labelAr}
                    </span>
                    <span style={{ fontSize: '12px', color: '#475569', lineHeight: 1.35, whiteSpace: 'normal' }}>
                      {isEn ? preset.descriptionEn : preset.descriptionAr}
                    </span>
                  </div>
                  {isSelected && (
                    <span
                      data-surface-swatch="true"
                      style={{
                        width: '18px',
                        height: '18px',
                        borderRadius: '999px',
                        background: 'var(--primary, #170e5e)',
                        color: '#ffffff',
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        flexShrink: 0,
                      }}
                    >
                      <CheckIcon size={11} color="#ffffff" strokeWidth={3} />
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          {isDeviceOverridden && (
            <button
              type="button"
              data-surface-swatch="true"
              onClick={handleFollowTenantDefault}
              style={{
                marginTop: '2px',
                padding: '7px 9px',
                borderRadius: '7px',
                border: '1px solid #cbd5e1',
                background: '#f1f5f9',
                color: '#1e293b',
                fontSize: '12px',
                fontWeight: 700,
                cursor: 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: '6px',
                width: '100%',
                boxSizing: 'border-box',
              }}
            >
              <RotateCcwIcon size={13} />
              <span>
                {isEn
                  ? `Follow store default (${tenantDefaultPreset.shortLabelEn})`
                  : `اتّباع افتراضي المنشأة (${tenantDefaultPreset.shortLabelAr})`}
              </span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
