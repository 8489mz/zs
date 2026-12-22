import {
  getSeasonalThemeDefinition,
  SEASONAL_THEMES,
  type SeasonalThemeId,
} from '@/lib/seasonal-theme';
import { useSeasonalTheme } from '@/shared/hooks/use-seasonal-theme';
import { RotateCcwIcon, SlidersIcon } from '@/shared/components/icons/AppIcons';
import { toast } from '@/shared/components/system-alert';
import { SeasonalEmblem } from './SeasonalPatterns';
import { SeasonalSplashPreviewCard } from './SeasonalSplashPreviewCard';

interface SeasonalThemePreviewSectionProps {
  isEn?: boolean;
  compact?: boolean;
  customGreetingAr?: string | null;
  customGreetingEn?: string | null;
}

function getSourceLabel(source: string, isEn: boolean): string {
  switch (source) {
    case 'user_original':
      return isEn ? 'User override (Original)' : 'اختيار المستخدم (الأصلي)';
    case 'admin_preview':
      return isEn ? 'Local live preview' : 'معاينة محلية حية';
    case 'remote_config':
      return isEn ? 'Central platform schedule' : 'تفعيل مركزي من المنصة';
    case 'offline_calendar':
      return isEn ? 'Offline seasonal calendar' : 'التقويم الموسمي المدمج';
    default:
      return isEn ? 'Standard enterprise theme' : 'الثيم المؤسسي القياسي';
  }
}

export function SeasonalThemePreviewSection({
  isEn = false,
  compact = false,
  customGreetingAr,
  customGreetingEn,
}: SeasonalThemePreviewSectionProps) {
  const { state, setUseOriginal, setPreviewTheme } = useSeasonalTheme();
  const activeDef = getSeasonalThemeDefinition(state.effectiveTheme);

  const handleSelectPreview = (themeId: SeasonalThemeId) => {
    setPreviewTheme(themeId);
    const chosen = getSeasonalThemeDefinition(themeId);
    toast.success(
      isEn
        ? `Live preview active: ${chosen.nameEn}`
        : `تم تفعيل المعاينة الحية: «${chosen.nameAr}»`,
    );
  };

  const handleClearPreview = () => {
    setPreviewTheme(null);
    toast.info(
      isEn
        ? 'Live preview ended — restored automatic seasonal resolution'
        : 'تم إنهاء المعاينة والعودة للحل التلقائي للموسم',
    );
  };

  const handleToggleOriginal = () => {
    const nextOriginal = !state.useOriginalTheme;
    setUseOriginal(nextOriginal);
    toast.info(
      nextOriginal
        ? isEn
          ? 'Switched to the original enterprise theme on this device'
          : 'تم الرجوع إلى الثيم المؤسسي الأصلي على هذا الجهاز'
        : isEn
          ? 'Seasonal theme enabled on this device'
          : 'تم تفعيل الثيم الموسمي على هذا الجهاز',
    );
  };

  const previewGreetingAr =
    state.source === 'remote_config' ? state.greetingAr : customGreetingAr;
  const previewGreetingEn =
    state.source === 'remote_config' ? state.greetingEn : customGreetingEn;

  return (
    <div
      style={{
        marginTop: compact ? '6px' : 0,
        padding: compact ? '12px 14px' : '16px 18px',
        borderRadius: '12px',
        background: '#ffffff',
        border: '1px solid #e2e8f0',
        display: 'flex',
        flexDirection: 'column',
        gap: '12px',
        boxShadow: '0 1px 3px rgba(0, 0, 0, 0.02)',
      }}
    >
      {/* Header Row */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '10px',
          flexWrap: 'wrap',
          borderBottom: '1px solid #f1f5f9',
          paddingBottom: '10px',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
          <span
            style={{
              width: '3px',
              height: '16px',
              borderRadius: '2px',
              background: '#170e5e',
              display: 'inline-block',
              flexShrink: 0,
            }}
          />
          <div>
            <strong style={{ fontSize: '0.9rem', fontWeight: 800, color: '#0f172a', display: 'block' }}>
              {isEn ? 'Seasonal Executive Themes & Splash Preview' : 'معاينة الثيمات الموسمية وشاشة الفتح'}
            </strong>
            <span style={{ fontSize: '0.74rem', color: '#64748b' }}>
              {isEn
                ? 'Live preview for all 5 seasons + instant switch back to original theme (POS & receipts unaffected)'
                : 'تبديل ومعاينة فورية للمواسم الخمسة وشاشة الفتح — دون أي تأثير على شاشة الكاشير أو قوالب الطباعة'}
            </span>
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <button
            type="button"
            onClick={handleToggleOriginal}
            style={{
              padding: '6px 12px',
              borderRadius: '8px',
              border: state.useOriginalTheme ? '1px solid #170e5e' : '1px solid #cbd5e1',
              background: state.useOriginalTheme ? '#170e5e' : '#f8fafc',
              color: state.useOriginalTheme ? '#ffffff' : '#0f172a',
              fontSize: '0.76rem',
              fontWeight: 700,
              cursor: 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              whiteSpace: 'nowrap',
            }}
          >
            <RotateCcwIcon size={13} />
            <span>
              {state.useOriginalTheme
                ? isEn
                  ? 'Enable Seasonal Theme'
                  : 'تفعيل الثيم الموسمي'
                : isEn
                  ? 'Return to Original Theme'
                  : 'الرجوع للثيم الأصلي'}
            </span>
          </button>

          {state.adminPreviewTheme ? (
            <button
              type="button"
              onClick={handleClearPreview}
              style={{
                padding: '6px 10px',
                borderRadius: '8px',
                border: '1px solid #cbd5e1',
                background: '#ffffff',
                color: '#475569',
                fontSize: '0.74rem',
                fontWeight: 600,
                cursor: 'pointer',
                whiteSpace: 'nowrap',
              }}
            >
              {isEn ? 'Exit Preview' : 'إنهاء المعاينة'}
            </button>
          ) : null}
        </div>
      </div>

      {/* Status Bar */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '10px',
          flexWrap: 'wrap',
          padding: '8px 12px',
          borderRadius: '9px',
          background: '#f8fafc',
          border: '1px solid #e2e8f0',
          fontSize: '0.76rem',
        }}
      >
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', color: '#0f172a', fontWeight: 700 }}>
          <SeasonalEmblem theme={state.effectiveTheme} size={16} color={activeDef.palette.accent} />
          <span>
            {isEn ? `Active: ${activeDef.nameEn}` : `الثيم الفعّال حالياً: ${activeDef.nameAr}`}
          </span>
        </div>
        <span
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: '5px',
            padding: '2px 9px',
            borderRadius: '999px',
            background: '#ffffff',
            border: '1px solid #cbd5e1',
            color: '#475569',
            fontSize: '0.7rem',
            fontWeight: 600,
          }}
        >
          <SlidersIcon size={11} />
          <span>{getSourceLabel(state.source, isEn)}</span>
        </span>
      </div>

      {/* 6 Theme Selection Grid */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fill, minmax(158px, 1fr))',
          gap: '8px',
        }}
      >
        {SEASONAL_THEMES.map((preset) => {
          const isSelected = state.effectiveTheme === preset.id;
          return (
            <button
              key={preset.id}
              type="button"
              data-surface-swatch="true"
              onClick={() => handleSelectPreview(preset.id)}
              style={{
                textAlign: isEn ? 'left' : 'right',
                padding: '10px 11px',
                borderRadius: '10px',
                border: isSelected ? `1.5px solid ${preset.palette.accent}` : '1px solid #e2e8f0',
                background: isSelected ? '#f8fafc' : '#ffffff',
                cursor: 'pointer',
                display: 'flex',
                flexDirection: 'column',
                gap: '6px',
                boxSizing: 'border-box',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' }}>
                <span
                  data-surface-swatch="true"
                  style={{
                    width: '28px',
                    height: '28px',
                    borderRadius: '8px',
                    background: preset.palette.splashGradient,
                    border: `1px solid ${preset.palette.splashCardBorder}`,
                    display: 'inline-flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    color: preset.id === 'default' ? '#170e5e' : preset.palette.metallic,
                    flexShrink: 0,
                  }}
                >
                  <SeasonalEmblem theme={preset.id} size={15} />
                </span>
                <span
                  style={{
                    display: 'inline-flex',
                    gap: '4px',
                    alignItems: 'center',
                  }}
                >
                  <span
                    data-surface-swatch="true"
                    style={{
                      width: '10px',
                      height: '10px',
                      borderRadius: '50%',
                      background: preset.palette.accent,
                      border: '1px solid rgba(15, 23, 42, 0.16)',
                    }}
                  />
                  <span
                    data-surface-swatch="true"
                    style={{
                      width: '10px',
                      height: '10px',
                      borderRadius: '50%',
                      background: preset.palette.metallic,
                      border: '1px solid rgba(15, 23, 42, 0.16)',
                    }}
                  />
                </span>
              </div>
              <strong style={{ fontSize: '0.78rem', fontWeight: 700, color: '#0f172a', lineHeight: 1.3 }}>
                {isEn ? preset.nameEn : preset.nameAr}
              </strong>
              <span style={{ fontSize: '0.69rem', color: '#64748b', lineHeight: 1.35 }}>
                {isSelected
                  ? isEn
                    ? 'Active now'
                    : 'مفعّل حالياً'
                  : isEn
                    ? 'Click to preview'
                    : 'اضغط للمعاينة الحية'}
              </span>
            </button>
          );
        })}
      </div>

      {/* Live Splash Preview Card */}
      <SeasonalSplashPreviewCard
        theme={state.effectiveTheme}
        customGreetingAr={previewGreetingAr}
        customGreetingEn={previewGreetingEn}
        isEn={isEn}
        compact={compact}
      />
    </div>
  );
}
