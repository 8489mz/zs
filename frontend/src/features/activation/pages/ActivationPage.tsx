import { useTranslation } from 'react-i18next';
import { Button } from '@/shared/ui/button';
import { FormSection } from '@/shared/components/form-section';
import { Field } from '@/shared/ui/field';
import { ErrorState } from '@/shared/ui/error-state';
import { CheckIcon, CopyIcon, ShieldCheckIcon } from '@/shared/components/icons/AppIcons';
import { useActivationPageController } from '@/features/activation/hooks/useActivationPageController';

export function ActivationPage() {
  const { t } = useTranslation();
  const {
    activationCode,
    setActivationCode,
    clockRolledBack,
    componentCount,
    copied,
    copyLabel,
    error,
    handleActivate,
    handleCopyMachineId,
    requestCode,
    submitting,
  } = useActivationPageController();

  return (
    <div className="screen-center auth-screen-shell" dir="rtl">
      <FormSection
        title={t('activation.activation_page.s0', 'تفعيل البرنامج')}
        description={t(
          'activation.activation_page.s1',
          'أرسل رمز طلب الجهاز إلى الإدارة عبر واتساب ثم الصق كود التفعيل هنا مرة واحدة فقط.',
        )}
        className="activation-card"
      >
        <div className="stack gap-16">
          {clockRolledBack ? (
            <ErrorState
              title="تاريخ ساعة الجهاز متأخر عن آخر تشغيل"
              hint="اضبط التاريخ والوقت الصحيحين في ويندوز ثم أعد تشغيل البرنامج أو أدخل كود تفعيل جديد."
            />
          ) : null}

          <div
            className="activation-machine-box"
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '12px',
              background: '#f8fafc',
              border: '1px solid #cbd5e1',
              borderRadius: '10px',
              padding: '12px 14px',
            }}
          >
            <div style={{ minWidth: 0, flex: 1 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '4px', flexWrap: 'wrap' }}>
                <strong style={{ color: '#0f172a', fontSize: '13px' }}>
                  {t('activation.activation_page.s2', 'رمز طلب هذا الجهاز')}
                </strong>
                {componentCount >= 2 ? (
                  <span
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '4px',
                      fontSize: '11px',
                      fontWeight: 600,
                      color: '#170e5e',
                      background: '#eef2ff',
                      border: '1px solid #c7d2fe',
                      borderRadius: '999px',
                      padding: '2px 8px',
                    }}
                  >
                    <ShieldCheckIcon size={12} />
                    <span>تطابق مرن ({componentCount} مكونات)</span>
                  </span>
                ) : null}
              </div>
              <div
                className="mono activation-machine-id"
                dir="ltr"
                style={{
                  textAlign: 'left',
                  wordBreak: 'break-all',
                  userSelect: 'all',
                  fontSize: '13px',
                  fontWeight: 700,
                  color: '#0f172a',
                }}
              >
                {requestCode || t('activation.activation_page.s3', 'جارٍ تجهيز الرمز...')}
              </div>
            </div>
            <Button type="button" variant="secondary" disabled={!requestCode} onClick={() => void handleCopyMachineId()}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                {copied ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
                <span>{copyLabel}</span>
              </span>
            </Button>
          </div>

          <Field label={t('activation.activation_page.s4', 'كود التفعيل')}>
            <textarea
              rows={4}
              dir="ltr"
              style={{ textAlign: 'left', fontFamily: 'Consolas, monospace', fontSize: '12.5px' }}
              value={activationCode}
              onChange={(event) => setActivationCode(event.target.value)}
              placeholder={t('activation.activation_page.s5', 'الصق كود التفعيل هنا')}
            />
          </Field>

          {error ? <ErrorState title={t('activation.activation_page.s6', 'فشل التفعيل')} hint={error} /> : null}

          <div className="inline-actions inline-actions-end">
            <Button type="button" onClick={() => void handleActivate()} disabled={submitting || !activationCode.trim()}>
              {submitting ? t('activation.activation_page.s7', 'جارٍ التفعيل...') : t('activation.activation_page.s8', 'تفعيل البرنامج')}
            </Button>
          </div>
        </div>
      </FormSection>
    </div>
  );
}
