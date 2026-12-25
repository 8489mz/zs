import { useTranslation } from 'react-i18next';
import { AlertTriangleIcon, BuildingIcon, CreditCardIcon, ScaleIcon } from '@/shared/components/icons/AppIcons';
import { formatCurrency } from '@/lib/format';

export function CashDrawerReviewExecutiveSummary({
  compactView,
  handoverCash,
  dynamicVariance,
  electronicDiff,
}: {
  compactView: boolean;
  handoverCash: number;
  dynamicVariance: number;
  electronicDiff: number;
}) {
  const { t } = useTranslation();
  return (
    <div style={{
      display: 'grid',
      gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
      gap: compactView ? '8px' : '12px',
    }}>
      <div style={{
        background: '#ffffff',
        border: '1px solid #e2e8f0',
        borderTop: '2.5px solid #16a34a',
        borderRadius: '8px',
        padding: compactView ? '8px 12px' : '12px 16px',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        boxShadow: '0 1px 2px rgba(0,0,0,0.02)',
      }}>
        <div>
          <div style={{ fontSize: compactView ? '0.74rem' : '0.78rem', color: '#64748b', fontWeight: 600 }}>{t('cash_drawer.cash_drawer_review_dialog.s62', "النقدية المستلمة للخزينة:")}</div>
          <div style={{ fontSize: compactView ? '1.15rem' : '1.25rem', fontWeight: 800, color: '#15803d', marginTop: '1px' }}>
            {formatCurrency(handoverCash)}
          </div>
        </div>
        <div style={{ background: '#f0fdf4', padding: compactView ? '7px' : '10px', borderRadius: '7px', color: '#16a34a', display: 'flex' }}>
          <BuildingIcon size={compactView ? 18 : 22} />
        </div>
      </div>

      <div style={{
        background: '#ffffff',
        border: '1px solid #e2e8f0',
        borderTop: `2.5px solid ${dynamicVariance < 0 ? '#dc2626' : '#16a34a'}`,
        borderRadius: '8px',
        padding: compactView ? '8px 12px' : '12px 16px',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        boxShadow: '0 1px 2px rgba(0,0,0,0.02)',
      }}>
        <div>
          <div style={{ fontSize: compactView ? '0.74rem' : '0.78rem', color: '#64748b', fontWeight: 600 }}>{t('cash_drawer.cash_drawer_review_dialog.s63', "فارق نقدية الدرج:")}</div>
          <div style={{ fontSize: compactView ? '1.15rem' : '1.25rem', fontWeight: 800, color: dynamicVariance < 0 ? '#dc2626' : '#15803d', marginTop: '1px' }}>
            {formatCurrency(dynamicVariance)} <span style={{ fontSize: '0.74rem', fontWeight: 700, color: dynamicVariance < 0 ? '#dc2626' : '#15803d' }}>{dynamicVariance < 0 ? t('cash_drawer.cash_drawer_review_dialog.s64', "(عجز)") : dynamicVariance > 0 ? t('cash_drawer.cash_drawer_review_dialog.s65', "(زيادة)") : t('cash_drawer.cash_drawer_review_dialog.s66', "(مطابق)")}</span>
          </div>
        </div>
        <div style={{ background: dynamicVariance < 0 ? '#fef2f2' : '#f0fdf4', padding: compactView ? '7px' : '10px', borderRadius: '7px', color: dynamicVariance < 0 ? '#dc2626' : '#16a34a', display: 'flex' }}>
          <ScaleIcon size={compactView ? 18 : 22} />
        </div>
      </div>

      <div style={{
        background: '#ffffff',
        border: '1px solid #e2e8f0',
        borderTop: `2.5px solid ${electronicDiff < 0 ? '#dc2626' : '#16a34a'}`,
        borderRadius: '8px',
        padding: compactView ? '8px 12px' : '12px 16px',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        boxShadow: '0 1px 2px rgba(0,0,0,0.02)',
      }}>
        <div>
          <div style={{ fontSize: compactView ? '0.74rem' : '0.78rem', color: '#64748b', fontWeight: 600 }}>{t('cash_drawer.cash_drawer_review_dialog.s67', "فارق المدفوعات الإلكترونية:")}</div>
          <div style={{ fontSize: compactView ? '1.15rem' : '1.25rem', fontWeight: 800, color: electronicDiff < 0 ? '#dc2626' : '#15803d', marginTop: '1px' }}>
            {formatCurrency(electronicDiff)} <span style={{ fontSize: '0.74rem', fontWeight: 700, color: electronicDiff < 0 ? '#dc2626' : '#15803d' }}>{electronicDiff < 0 ? t('cash_drawer.cash_drawer_review_dialog.s68', "(عجز)") : electronicDiff > 0 ? t('cash_drawer.cash_drawer_review_dialog.s69', "(زيادة)") : t('cash_drawer.cash_drawer_review_dialog.s70', "(مطابق)")}</span>
          </div>
        </div>
        <div style={{ background: electronicDiff < 0 ? '#fef2f2' : '#f0fdf4', padding: compactView ? '7px' : '10px', borderRadius: '7px', color: electronicDiff < 0 ? '#dc2626' : '#16a34a', display: 'flex' }}>
          <CreditCardIcon size={compactView ? 18 : 22} />
        </div>
      </div>
    </div>
  );
}

export function CashDrawerReviewNegativeBanner({ expectedCash }: { expectedCash: number }) {
  return (
    <div
      role="alert"
      style={{
        background: '#fef2f2',
        border: '1px solid #fecaca',
        borderRadius: '8px',
        padding: '9px 14px',
        display: 'flex',
        alignItems: 'flex-start',
        gap: '8px',
        fontSize: '0.82rem',
        color: '#7f1d1d',
        lineHeight: 1.5,
      }}
    >
      <AlertTriangleIcon size={17} color="#dc2626" style={{ flexShrink: 0, marginTop: '2px' }} />
      <div>
        <strong style={{ color: '#991b1b' }}>
          لا يمكن اعتماد إغلاق وردية برصيد نقدية متوقع سالب ({formatCurrency(expectedCash)}):
        </strong>{' '}
        ارفض الإغلاق لإعادة فتح الوردية، ثم ألغِ المصروف المسجّل خطأ على الدرج وأعد تسجيله من «الخزينة الرئيسية» أو غذِّ الدرج من الخزينة قبل إعادة الإغلاق.
      </div>
    </div>
  );
}

interface CashDrawerReviewSafeSweepBarProps {
  declaredCash: number;
  sweepToSafe: boolean;
  onSweepToSafeChange: (checked: boolean) => void;
  retainedCashInput: string;
  onRetainedCashChange: (value: string) => void;
  isRetainedInvalid: boolean;
  computedSweepAmount: number;
  disabled: boolean;
}

export function CashDrawerReviewSafeSweepBar({
  declaredCash,
  sweepToSafe,
  onSweepToSafeChange,
  retainedCashInput,
  onRetainedCashChange,
  isRetainedInvalid,
  computedSweepAmount,
  disabled,
}: CashDrawerReviewSafeSweepBarProps) {
  return (
    <div
      style={{
        gridColumn: '1 / -1',
        background: sweepToSafe ? '#f0fdf4' : '#ffffff',
        border: `1px solid ${sweepToSafe ? '#bbf7d0' : '#e2e8f0'}`,
        borderRadius: '8px',
        padding: '8px 12px',
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '10px',
        fontSize: '0.8rem',
      }}
    >
      <label
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: '7px',
          fontWeight: 700,
          color: '#0f172a',
          cursor: disabled ? 'not-allowed' : 'pointer',
          margin: 0,
        }}
      >
        <input
          type="checkbox"
          checked={sweepToSafe}
          onChange={(e) => onSweepToSafeChange(e.target.checked)}
          disabled={disabled}
          style={{ width: '15px', height: '15px', accentColor: '#170e5e' }}
        />
        <BuildingIcon size={14} color="#170e5e" />
        <span>توريد النقدية المعدودة للخزينة الرئيسية (1111) عند الاعتماد</span>
      </label>

      {sweepToSafe ? (
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '10px' }}>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', margin: 0, color: '#475569', fontWeight: 600 }}>
            <span>عهدة متروكة بالدرج:</span>
            <input inputMode="decimal"
              type="number"
              min="0"
              step="0.01"
              value={retainedCashInput}
              onChange={(e) => onRetainedCashChange(e.target.value)}
              disabled={disabled}
              style={{ width: '96px', padding: '3px 8px', fontSize: '0.8rem', fontWeight: 700, textAlign: 'center' }}
            />
          </label>
          {isRetainedInvalid ? (
            <span style={{ color: '#b91c1c', fontWeight: 700 }}>
              قيمة العهدة أكبر من المعدود ({formatCurrency(declaredCash)})
            </span>
          ) : (
            <span style={{ color: '#15803d', fontWeight: 800 }}>
              يُورَّد للخزينة: {formatCurrency(computedSweepAmount)}
            </span>
          )}
        </div>
      ) : null}
    </div>
  );
}
