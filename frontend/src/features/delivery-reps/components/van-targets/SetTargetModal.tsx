import { useTranslation } from 'react-i18next';
import { StandardDialog } from '@/shared/components/StandardDialog';
import { Button } from '@/shared/ui/button';
import { CurrencySymbol } from '@/shared/ui/currency-symbol';
import { DecimalTextInput, parseDecimalInput } from '@/shared/ui/decimal-input';
import type { RepTargetSummary } from '../../api/van-sales.api';

interface SetTargetModalProps {
  rep: RepTargetSummary;
  selectedMonth: string;
  targetAmountInput: string;
  setTargetAmountInput: (v: string) => void;
  collectionTargetInput: string;
  setCollectionTargetInput: (v: string) => void;
  visitsTargetInput: string;
  setVisitsTargetInput: (v: string) => void;
  salesCommRateInput: string;
  setSalesCommRateInput: (v: string) => void;
  collectionCommRateInput: string;
  setCollectionCommRateInput: (v: string) => void;
  targetBonusRateInput: string;
  setTargetBonusRateInput: (v: string) => void;
  isSaving: boolean;
  onSave: () => void;
  onClose: () => void;
}

const fieldStyle: React.CSSProperties = {
  width: '100%',
  padding: '7px 10px',
  borderRadius: '8px',
  border: '1px solid #cbd5e1',
  fontSize: '13px',
  fontWeight: 700,
  boxSizing: 'border-box',
};

const commFieldStyle: React.CSSProperties = {
  width: '100%',
  padding: '6px 8px',
  borderRadius: '6px',
  border: '1px solid #c4b5fd',
  fontSize: '12.5px',
  fontWeight: 700,
  boxSizing: 'border-box',
};

export function SetTargetModal({
  rep,
  selectedMonth,
  targetAmountInput,
  setTargetAmountInput,
  collectionTargetInput,
  setCollectionTargetInput,
  visitsTargetInput,
  setVisitsTargetInput,
  salesCommRateInput,
  setSalesCommRateInput,
  collectionCommRateInput,
  setCollectionCommRateInput,
  targetBonusRateInput,
  setTargetBonusRateInput,
  isSaving,
  onSave,
  onClose,
}: SetTargetModalProps) {
  const { t: __t } = useTranslation();
  const parsedSales = parseDecimalInput(targetAmountInput);
  const parsedCol = parseDecimalInput(collectionTargetInput);
  const parsedVisits = parseDecimalInput(visitsTargetInput);
  const salesNum = parsedSales.ok && parsedSales.value ? parsedSales.value : 0;
  const colNum = parsedCol.ok && parsedCol.value ? parsedCol.value : 0;
  const visitsNum = parsedVisits.ok && parsedVisits.value ? parsedVisits.value : 0;

  return (
    <StandardDialog
      open={true}
      onClose={onClose}
      compact
      title="تحديد مستهدفات ونسب عمولات المندوب"
      subtitle={`المندوب: ${rep.repName} • شهر: ${selectedMonth}`}
      maxWidth="540px"
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }} dir="rtl">
        <div
          style={{
            backgroundColor: '#f8fafc',
            padding: '10px 12px',
            borderRadius: '8px',
            border: '1px solid #e2e8f0',
            display: 'flex',
            flexDirection: 'column',
            gap: '4px',
          }}
        >
          <div style={{ fontSize: '12px', color: '#334155' }}>
            <strong>{__t('delivery_reps.van_rep_targets_admin_tab.s44', 'المبيعات الفعلية حتى اليوم:')}</strong>{' '}
            {rep.actualSales.toFixed(2)} <CurrencySymbol />
          </div>
          {rep.actualCollections !== undefined && rep.actualCollections > 0 && (
            <div style={{ fontSize: '12px', color: '#334155' }}>
              <strong>{__t('delivery_reps.van_rep_targets_admin_tab.s45', 'التحصيل الفعلي (سندات القبض):')}</strong>{' '}
              {rep.actualCollections.toFixed(2)} <CurrencySymbol />
            </div>
          )}
          <div style={{ fontSize: '11.5px', color: '#64748b' }}>
            {__t('delivery_reps.van_rep_targets_admin_tab.s46', 'أيام العمل المتبقية بالشهر (باستثناء الجمع والعطلات):')}{' '}
            <strong>
              {rep.remainingWorkingDays} {__t('delivery_reps.van_rep_targets_admin_tab.s47', 'يوم')}
            </strong>
          </div>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '10px' }}>
          <div>
            <label style={{ display: 'block', fontSize: '12px', fontWeight: 700, color: '#334155', marginBottom: '4px' }}>
              {__t('delivery_reps.van_rep_targets_admin_tab.s48', 'مستهدف المبيعات')} <span style={{ color: '#dc2626' }}>*</span>
            </label>
            <DecimalTextInput
              placeholder="50000"
              value={targetAmountInput}
              onValueChange={setTargetAmountInput}
              style={{ ...fieldStyle, fontWeight: 800 }}
            />
          </div>

          <div>
            <label style={{ display: 'block', fontSize: '12px', fontWeight: 700, color: '#334155', marginBottom: '4px' }}>
              {__t('delivery_reps.van_rep_targets_admin_tab.s49', 'مستهدف التحصيل')}
            </label>
            <DecimalTextInput
              placeholder="40000"
              value={collectionTargetInput}
              onValueChange={setCollectionTargetInput}
              style={fieldStyle}
            />
          </div>

          <div>
            <label style={{ display: 'block', fontSize: '12px', fontWeight: 700, color: '#334155', marginBottom: '4px' }}>
              {__t('delivery_reps.van_rep_targets_admin_tab.s50', 'مستهدف الزيارات')}
            </label>
            <DecimalTextInput
              allowDecimal={false}
              placeholder="150"
              value={visitsTargetInput}
              onValueChange={setVisitsTargetInput}
              style={fieldStyle}
            />
          </div>
        </div>

        {/* Commission Rates */}
        <div style={{ backgroundColor: '#faf5ff', padding: '10px 12px', borderRadius: '10px', border: '1px solid #e9d5ff' }}>
          <div style={{ fontSize: '12px', fontWeight: 800, color: '#5b21b6', marginBottom: '8px' }}>
            {__t('delivery_reps.van_rep_targets_admin_tab.s51', 'معادلة احتساب العمولات والحوافز للمندوب (%)')}
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: '8px' }}>
            <div>
              <label style={{ display: 'block', fontSize: '11px', fontWeight: 700, color: '#4c1d95', marginBottom: '3px' }}>
                {__t('delivery_reps.van_rep_targets_admin_tab.s52', 'عمولة المبيعات (%)')}
              </label>
              <DecimalTextInput value={salesCommRateInput} onValueChange={setSalesCommRateInput} style={commFieldStyle} />
            </div>
            <div>
              <label style={{ display: 'block', fontSize: '11px', fontWeight: 700, color: '#4c1d95', marginBottom: '3px' }}>
                {__t('delivery_reps.van_rep_targets_admin_tab.s53', 'عمولة التحصيل (%)')}
              </label>
              <DecimalTextInput value={collectionCommRateInput} onValueChange={setCollectionCommRateInput} style={commFieldStyle} />
            </div>
            <div>
              <label style={{ display: 'block', fontSize: '11px', fontWeight: 700, color: '#4c1d95', marginBottom: '3px' }}>
                {__t('delivery_reps.van_rep_targets_admin_tab.s54', 'مكافأة تحقيق التارجت (%)')}
              </label>
              <DecimalTextInput value={targetBonusRateInput} onValueChange={setTargetBonusRateInput} style={commFieldStyle} />
            </div>
          </div>
        </div>

        {/* Live Daily Pacing Preview */}
        {rep.remainingWorkingDays > 0 && (salesNum > 0 || colNum > 0 || visitsNum > 0) && (
          <div style={{ backgroundColor: '#f8fafc', padding: '10px 12px', borderRadius: '10px', border: '1px solid #cbd5e1', fontSize: '12px' }}>
            <div style={{ fontWeight: 800, color: '#170e5e', marginBottom: '6px' }}>
              المطلوب تحقيقه يومياً خلال الأيام المتبقية ({rep.remainingWorkingDays} يوم عمل):
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(130px, 1fr))', gap: '8px' }}>
              {salesNum > 0 && (
                <div>
                  <span style={{ fontSize: '11px', color: '#64748b', display: 'block' }}>مبيعات / يوم</span>
                  <strong style={{ fontSize: '12.5px', color: '#2563eb' }}>
                    {Math.ceil(Math.max(0, (salesNum - rep.actualSales) / rep.remainingWorkingDays)).toLocaleString()}{' '}
                    <CurrencySymbol />
                  </strong>
                </div>
              )}
              {colNum > 0 && (
                <div>
                  <span style={{ fontSize: '11px', color: '#64748b', display: 'block' }}>تحصيل / يوم</span>
                  <strong style={{ fontSize: '12.5px', color: '#0369a1' }}>
                    {Math.ceil(Math.max(0, (colNum - (rep.actualCollections || 0)) / rep.remainingWorkingDays)).toLocaleString()}{' '}
                    <CurrencySymbol />
                  </strong>
                </div>
              )}
              {visitsNum > 0 && (
                <div>
                  <span style={{ fontSize: '11px', color: '#64748b', display: 'block' }}>زيارات / يوم</span>
                  <strong style={{ fontSize: '12.5px', color: '#7c3aed' }}>
                    {Math.ceil(Math.max(0, (visitsNum - (rep.actualVisits || 0)) / rep.remainingWorkingDays)).toLocaleString()} زيارة / يوم
                  </strong>
                </div>
              )}
            </div>
          </div>
        )}

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '4px' }}>
          <Button variant="secondary" onClick={onClose}>
            {__t('delivery_reps.van_rep_targets_admin_tab.s63', 'إلغاء')}
          </Button>
          <Button
            variant="primary"
            disabled={isSaving}
            onClick={onSave}
            style={{ backgroundColor: '#170e5e', color: '#ffffff' }}
          >
            {isSaving
              ? __t('delivery_reps.van_rep_targets_admin_tab.s64', 'جاري الحفظ...')
              : __t('delivery_reps.van_rep_targets_admin_tab.s65', 'حفظ المستهدفات ونسب العمولة')}
          </Button>
        </div>
      </div>
    </StandardDialog>
  );
}
