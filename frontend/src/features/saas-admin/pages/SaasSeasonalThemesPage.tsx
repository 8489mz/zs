import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PageHeader } from '@/shared/components/page-header';
import { Button } from '@/shared/ui/button';
import { CustomSelect } from '@/shared/ui/custom-select';
import { toast } from '@/shared/components/system-alert';
import { CheckShieldIcon, RefreshCwIcon, SlidersIcon } from '@/shared/components/icons/AppIcons';
import {
  getSeasonalThemeDefinition,
  SEASONAL_THEMES,
  type RemoteSeasonalThemeValue,
  type SeasonalThemeId,
} from '@/lib/seasonal-theme';
import { SeasonalThemePreviewSection } from '@/shared/components/seasonal-theme/SeasonalThemePreviewSection';
import { SeasonalSplashPreviewCard } from '@/shared/components/seasonal-theme/SeasonalSplashPreviewCard';
import { useSaasSeasonalTheme } from '@/features/saas-admin/hooks/useSaasSeasonalTheme';

function toDateInputValue(raw: string | null | undefined): string {
  if (!raw) return '';
  const match = raw.match(/^\d{4}-\d{2}-\d{2}/);
  return match ? match[0] : '';
}

export function SaasSeasonalThemesPage() {
  const { i18n } = useTranslation();
  const isEn = i18n.language === 'en';
  const { config, isLoading, isSaving, saveConfig } = useSaasSeasonalTheme();

  const [activeTheme, setActiveTheme] = useState<RemoteSeasonalThemeValue>('none');
  const [startsAt, setStartsAt] = useState('');
  const [endsAt, setEndsAt] = useState('');
  const [customGreetingAr, setCustomGreetingAr] = useState('');
  const [customGreetingEn, setCustomGreetingEn] = useState('');

  useEffect(() => {
    if (!config) return;
    setActiveTheme(config.activeTheme || 'none');
    setStartsAt(toDateInputValue(config.startsAt));
    setEndsAt(toDateInputValue(config.endsAt));
    setCustomGreetingAr(config.customGreetingAr || '');
    setCustomGreetingEn(config.customGreetingEn || '');
  }, [config]);

  const themeOptions = [
    {
      value: 'none',
      label: isEn ? 'Auto / None (Offline calendar fallback)' : 'تلقائي / بدون تفعيل مركزي (الاعتماد على التقويم المدمج)',
    },
    ...SEASONAL_THEMES.filter((item) => item.id !== 'default').map((item) => ({
      value: item.id,
      label: isEn ? item.nameEn : item.nameAr,
    })),
  ];

  const selectedPreviewId: SeasonalThemeId = activeTheme === 'none' ? 'default' : activeTheme;
  const selectedDef = getSeasonalThemeDefinition(selectedPreviewId);

  const handleSave = async () => {
    if (startsAt && endsAt && startsAt > endsAt) {
      toast.error(
        isEn
          ? 'Start date must be before or equal to end date.'
          : 'تاريخ البداية يجب أن يسبق أو يساوي تاريخ النهاية.',
      );
      return;
    }

    try {
      await saveConfig({
        activeTheme,
        startsAt: startsAt.trim() || undefined,
        endsAt: endsAt.trim() || undefined,
        customGreetingAr: customGreetingAr.trim() || undefined,
        customGreetingEn: customGreetingEn.trim() || undefined,
      });
      toast.success(
        isEn
          ? 'Seasonal theme published across SaaS Web and online Electron clients.'
          : 'تم نشر إعداد الثيم الموسمي بنجاح لنسخ الـ SaaS ونسخ Electron المتصلة.',
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : '';
      toast.error(
        msg ||
          (isEn
            ? 'Could not save seasonal theme settings.'
            : 'تعذر حفظ إعدادات الثيم الموسمي.'),
      );
    }
  };

  const handleDeactivate = async () => {
    try {
      setActiveTheme('none');
      setStartsAt('');
      setEndsAt('');
      setCustomGreetingAr('');
      setCustomGreetingEn('');
      await saveConfig({ activeTheme: 'none' });
      toast.info(
        isEn
          ? 'Central seasonal override cleared.'
          : 'تم إلغاء التفعيل المركزي للثيم الموسمي.',
      );
    } catch {
      toast.error(isEn ? 'Failed to clear seasonal override.' : 'تعذر إلغاء التفعيل المركزي.');
    }
  };

  return (
    <div className="page-shell stack gap-16" dir={isEn ? 'ltr' : 'rtl'}>
      <PageHeader
        title={isEn ? 'Seasonal Executive Themes' : 'الثيمات الموسمية وشاشة الفتح'}
        description={
          isEn
            ? 'Central real-time control for Ramadan, Eid Al-Fitr, Eid Al-Adha, Hijri New Year & New Year across Cloud SaaS and Electron without shipping a new build.'
            : 'التحكم المركزي اللحظي للمواسم الخمسة (رمضان، عيد الفطر، عيد الأضحى، العام الهجري، والعام الميلادي الجديد) عبر الـ SaaS ونسخ Electron بدون بناء تحديث جديد.'
        }
      />

      {/* Central Remote Config Card + Selected Season Splash Preview (2-Column Enterprise Grid) */}
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(360px, 1fr))',
          gap: '16px',
          alignItems: 'start',
        }}
      >
        <div
          style={{
            background: '#ffffff',
            border: '1px solid #e2e8f0',
            borderRadius: '14px',
            padding: '18px 20px',
            display: 'flex',
            flexDirection: 'column',
            gap: '14px',
            boxShadow: '0 1px 3px rgba(15, 23, 42, 0.03)',
          }}
        >
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '8px',
              borderBottom: '1px solid #f1f5f9',
              paddingBottom: '10px',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
              <SlidersIcon size={16} color="#170e5e" />
              <strong style={{ fontSize: '0.95rem', fontWeight: 800, color: '#0f172a' }}>
                {isEn ? 'Central Broadcast Schedule (Remote Config)' : 'جدولة التفعيل المركزي (Remote Config)'}
              </strong>
            </div>
            {config?.updatedAt ? (
              <span style={{ fontSize: '0.72rem', color: '#64748b' }}>
                {isEn ? 'Updated:' : 'آخر تحديث:'} {config.updatedAt.slice(0, 10)}
              </span>
            ) : null}
          </div>

          <div className="field">
            <label style={{ fontSize: '0.8rem', fontWeight: 700, color: '#334155', marginBottom: '6px', display: 'block' }}>
              {isEn ? 'Active Seasonal Theme' : 'الموسم المفعّل مركزياً'}
            </label>
            <CustomSelect
              value={activeTheme}
              onChange={(val) => setActiveTheme((val as RemoteSeasonalThemeValue) || 'none')}
              options={themeOptions}
              disabled={isLoading || isSaving}
            />
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' }}>
            <div className="field">
              <label style={{ fontSize: '0.78rem', fontWeight: 700, color: '#334155', marginBottom: '4px', display: 'block' }}>
                {isEn ? 'Start Date (Optional)' : 'تاريخ البداية (اختياري)'}
              </label>
              <input
                type="date"
                value={startsAt}
                disabled={activeTheme === 'none' || isSaving}
                onChange={(e) => setStartsAt(e.target.value)}
                style={{
                  width: '100%',
                  padding: '8px 10px',
                  borderRadius: '8px',
                  border: '1px solid #cbd5e1',
                  fontSize: '0.82rem',
                }}
              />
            </div>

            <div className="field">
              <label style={{ fontSize: '0.78rem', fontWeight: 700, color: '#334155', marginBottom: '4px', display: 'block' }}>
                {isEn ? 'End Date (Optional)' : 'تاريخ النهاية (اختياري)'}
              </label>
              <input
                type="date"
                value={endsAt}
                disabled={activeTheme === 'none' || isSaving}
                onChange={(e) => setEndsAt(e.target.value)}
                style={{
                  width: '100%',
                  padding: '8px 10px',
                  borderRadius: '8px',
                  border: '1px solid #cbd5e1',
                  fontSize: '0.82rem',
                }}
              />
            </div>
          </div>

          <div className="field">
            <label style={{ fontSize: '0.78rem', fontWeight: 700, color: '#334155', marginBottom: '4px', display: 'block' }}>
              {isEn ? 'Custom Arabic Greeting (Optional)' : 'نص التهنئة بالعربية (اختياري — يُستخدم النص الرسمي عند الترك فارغاً)'}
            </label>
            <input
              type="text"
              maxLength={140}
              value={customGreetingAr}
              disabled={activeTheme === 'none' || isSaving}
              placeholder={selectedDef.defaultGreetingAr || 'رمضان كريم — تقبّل الله طاعاتكم'}
              onChange={(e) => setCustomGreetingAr(e.target.value)}
              style={{
                width: '100%',
                padding: '8px 10px',
                borderRadius: '8px',
                border: '1px solid #cbd5e1',
                fontSize: '0.82rem',
              }}
            />
          </div>

          <div className="field">
            <label style={{ fontSize: '0.78rem', fontWeight: 700, color: '#334155', marginBottom: '4px', display: 'block' }}>
              {isEn ? 'Custom English Greeting (Optional)' : 'نص التهنئة بالإنجليزية (اختياري)'}
            </label>
            <input
              type="text"
              maxLength={140}
              dir="ltr"
              value={customGreetingEn}
              disabled={activeTheme === 'none' || isSaving}
              placeholder={selectedDef.defaultGreetingEn || 'Ramadan Kareem'}
              onChange={(e) => setCustomGreetingEn(e.target.value)}
              style={{
                width: '100%',
                padding: '8px 10px',
                borderRadius: '8px',
                border: '1px solid #cbd5e1',
                fontSize: '0.82rem',
              }}
            />
          </div>

          <div
            style={{
              padding: '10px 12px',
              borderRadius: '9px',
              background: '#f8fafc',
              border: '1px solid #e2e8f0',
              fontSize: '0.76rem',
              color: '#475569',
              display: 'flex',
              alignItems: 'flex-start',
              gap: '8px',
              lineHeight: 1.5,
            }}
          >
            <CheckShieldIcon size={15} color="#170e5e" style={{ flexShrink: 0, marginTop: '2px' }} />
            <span>
              {isEn
                ? 'Priority invariant: any user can immediately revert to the original theme on their device without affecting other accounts. POS screens and thermal/A4 receipts remain untouched.'
                : 'قاعدة الأولوية والحماية: يحتفظ كل مستخدم بزر فوري للرجوع إلى الثيم الأصلي على جهازه دائماً، ولا تتأثر شاشة نقاط البيع أو قوالب الفواتير الحرارية (58mm/80mm) وA4.'}
            </span>
          </div>

          <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', paddingTop: '4px' }}>
            <Button
              type="button"
              onClick={() => void handleSave()}
              disabled={isLoading || isSaving}
            >
              {isSaving
                ? isEn
                  ? 'Publishing...'
                  : 'جاري الحفظ والنشر...'
                : isEn
                  ? 'Save & Publish Globally'
                  : 'حفظ ونشر الإعداد المركزي'}
            </Button>

            <Button
              type="button"
              variant="secondary"
              disabled={isLoading || isSaving || activeTheme === 'none'}
              onClick={() => void handleDeactivate()}
            >
              <RefreshCwIcon size={14} />
              <span>{isEn ? 'Clear Override' : 'إلغاء التفعيل المركزي'}</span>
            </Button>
          </div>
        </div>

        {/* Selected Schedule Splash Preview Card */}
        <div
          style={{
            background: '#ffffff',
            border: '1px solid #e2e8f0',
            borderRadius: '14px',
            padding: '18px 20px',
            display: 'flex',
            flexDirection: 'column',
            gap: '12px',
            boxShadow: '0 1px 3px rgba(15, 23, 42, 0.03)',
          }}
        >
          <div style={{ borderBottom: '1px solid #f1f5f9', paddingBottom: '10px' }}>
            <strong style={{ fontSize: '0.95rem', fontWeight: 800, color: '#0f172a', display: 'block' }}>
              {isEn ? 'Published Splash Screen Preview' : 'معاينة شاشة الفتح للموسم المختار للنشر'}
            </strong>
            <span style={{ fontSize: '0.76rem', color: '#64748b' }}>
              {isEn
                ? 'Exact appearance rendered on Electron Splash and SaaS Boot Screen'
                : 'الشكل الفعلي المعتمد في شاشة الفتح بـ Electron وشاشة التحميل في الويب'}
            </span>
          </div>
          <SeasonalSplashPreviewCard
            theme={selectedPreviewId}
            customGreetingAr={customGreetingAr}
            customGreetingEn={customGreetingEn}
            isEn={isEn}
          />
          <div style={{ fontSize: '0.76rem', color: '#475569', lineHeight: 1.55 }}>
            <strong style={{ color: '#0f172a' }}>{isEn ? selectedDef.nameEn : selectedDef.nameAr}:</strong>{' '}
            {isEn ? selectedDef.descriptionEn : selectedDef.descriptionAr}
          </div>
        </div>
      </div>

      {/* Live Interactive Preview Switcher for All 6 Themes */}
      <SeasonalThemePreviewSection
        isEn={isEn}
        customGreetingAr={customGreetingAr}
        customGreetingEn={customGreetingEn}
      />
    </div>
  );
}
