import { Field } from '@/shared/ui/field';
import { UploadIcon } from '@/shared/components/icons/AppIcons';
import { useTranslation } from 'react-i18next';

interface Step1Props {
  form: any;
  updateField: (key: any, value: string) => void;
  extraData: any;
  updateExtra: (key: any, value: string) => void;
  onNext: () => void;
  onOpenImportPackage?: () => void;
}

export function Step1Welcome({ form, updateField, extraData, updateExtra, onNext, onOpenImportPackage }: Step1Props) {
  const { t } = useTranslation();
  
  const sizes = ['1-10', '11-50', '51-200', '201-500', '500+'];

  const isValid = form.storeName && extraData.role && form.adminUsername && form.adminPassword && form.adminPassword.length >= 8;

  return (
    <div className="wizard-step-content">
      <div className="wizard-header">
        <h2>{t('firstRun.step1.welcome')}</h2>
        <p>{t('firstRun.step1.desc')}</p>
      </div>

      {onOpenImportPackage && (
        <div
          style={{
            background: '#ffffff',
            border: '1px solid #cbd5e1',
            borderInlineStart: '3px solid #170e5e',
            borderRadius: '10px',
            padding: '10px 14px',
            marginBottom: '16px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '12px',
            flexWrap: 'wrap',
          }}
        >
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: '0.82rem', fontWeight: 800, color: '#0f172a' }}>
              هل لديك منشأة بالفعل على السحابة أو جهاز آخر؟
            </div>
            <div style={{ fontSize: '0.73rem', color: '#64748b', marginTop: '2px' }}>
              استورد حزمة البيانات (.zsbak) مباشرة لتشغيل منشأتك بكامل حساباتها أوفلاين خلال ثوانٍ.
            </div>
          </div>
          <button
            type="button"
            onClick={onOpenImportPackage}
            style={{
              background: '#ffffff',
              color: '#170e5e',
              border: '1px solid #170e5e',
              borderRadius: '8px',
              padding: '7px 14px',
              fontSize: '0.78rem',
              fontWeight: 700,
              cursor: 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              flexShrink: 0,
            }}
          >
            <UploadIcon size={14} />
            <span>استيراد حزمة (.zsbak)</span>
          </button>
        </div>
      )}

      <div className="wizard-form-grid">

        <Field label={t('firstRun.step1.companyName')}>
          <input 
            value={form.storeName} 
            onChange={(e) => updateField('storeName', e.target.value)} 
            placeholder={t('firstRun.step1.companyNamePlaceholder')} 
          />
        </Field>
        <Field label={t('firstRun.step1.role')}>
          <input 
            value={extraData.role} 
            onChange={(e) => updateExtra('role', e.target.value)} 
            placeholder={t('firstRun.step1.rolePlaceholder')} 
          />
        </Field>
      </div>

      <div className="wizard-form-grid single-col" style={{ marginBottom: 12 }}>
        <Field label={t('firstRun.step1.companySize')}>
          <div className="size-pills">
            {sizes.map((s) => (
              <div 
                key={s} 
                className={`size-pill ${extraData.companySize === s ? 'selected' : ''}`}
                onClick={() => updateExtra('companySize', s)}
              >
                {s}
              </div>
            ))}
          </div>
        </Field>
      </div>

      <div className="wizard-form-grid" style={{ marginTop: 24, padding: '24px 0', borderTop: '1px dashed #e2e8f0' }}>
        <Field label={t('firstRun.step1.adminUsername')}>
          <input 
            value={form.adminUsername} 
            onChange={(e) => updateField('adminUsername', e.target.value)} 
            dir="ltr"
            placeholder="admin" 
          />
        </Field>
        <Field label={t('firstRun.step1.adminPassword')}>
          <input 
            type="password"
            className="input secure-password-field"
            value={form.adminPassword} 
            onChange={(e) => updateField('adminPassword', e.target.value)} 
            dir="ltr"
            placeholder="••••••••" 
            autoComplete="new-password"
            data-lpignore="true"
            data-1p-ignore="true"
            data-form-type="other"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
          />
        </Field>
        <div style={{ gridColumn: 'span 2', fontSize: 12, color: 'var(--muted)', textAlign: 'right' }}>
          {t('firstRun.step1.adminHint')}
        </div>
      </div>

      <div className="wizard-footer">
        <div style={{ flex: 1, textAlign: 'center' }}>
          <button 
            className="btn-wizard-next" 
            onClick={onNext}
            disabled={!isValid}
            style={{
              background: '#170e5e',
              color: '#ffffff',
              padding: '12px 32px',
              borderRadius: '8px',
              fontWeight: 800,
              fontSize: '15px',
              border: 'none',
              cursor: isValid ? 'pointer' : 'not-allowed',
              opacity: isValid ? 1 : 0.5,
              boxShadow: '0 2px 8px rgba(23, 14, 94, 0.25)',
              transition: 'all 0.15s ease'
            }}
          >
            {t('firstRun.step1.continue')}
          </button>
        </div>
      </div>
    </div>
  );
}
