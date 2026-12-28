import { useTranslation } from 'react-i18next';
import { StandardDialog } from '@/shared/components/StandardDialog';
import { Button } from '@/shared/ui/button';
import { CurrencySymbol } from '@/shared/ui/currency-symbol';
import { DecimalTextInput } from '@/shared/ui/decimal-input';
import type { RepTargetSummary } from '../../api/van-sales.api';

interface SettleCommissionModalProps {
  rep: RepTargetSummary;
  selectedMonth: string;
  settleAmountInput: string;
  setSettleAmountInput: (v: string) => void;
  settlePaymentMethod: 'cash' | 'bank_transfer';
  setSettlePaymentMethod: (v: 'cash' | 'bank_transfer') => void;
  settleNotesInput: string;
  setSettleNotesInput: (v: string) => void;
  isSubmitting: boolean;
  onConfirm: () => void;
  onClose: () => void;
}

export function SettleCommissionModal({
  rep,
  selectedMonth,
  settleAmountInput,
  setSettleAmountInput,
  settlePaymentMethod,
  setSettlePaymentMethod,
  settleNotesInput,
  setSettleNotesInput,
  isSubmitting,
  onConfirm,
  onClose,
}: SettleCommissionModalProps) {
  const { t: __t } = useTranslation();

  return (
    <StandardDialog
      open={true}
      onClose={onClose}
      compact
      title="صرف وتسوية عمولة المندوب"
      subtitle={`المندوب: ${rep.repName} • شهر: ${selectedMonth}`}
      maxWidth="460px"
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }} dir="rtl">
        <div style={{ backgroundColor: '#f8fafc', padding: '10px 12px', borderRadius: '8px', border: '1px solid #e2e8f0', fontSize: '12px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '4px' }}>
            <span style={{ color: '#64748b' }}>عمولة المبيعات ({rep.salesCommissionRate ?? 1}%):</span>
            <strong>{Number(rep.salesCommissionEarned || 0).toFixed(2)} <CurrencySymbol /></strong>
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '4px' }}>
            <span style={{ color: '#64748b' }}>عمولة التحصيل ({rep.collectionCommissionRate ?? 0.5}%):</span>
            <strong>{Number(rep.collectionCommissionEarned || 0).toFixed(2)} <CurrencySymbol /></strong>
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '4px' }}>
            <span style={{ color: '#64748b' }}>مكافأة تحقيق الهدف ({rep.targetBonusRate ?? 1}%):</span>
            <strong style={{ color: '#15803d' }}>{Number(rep.targetBonusEarned || 0).toFixed(2)} <CurrencySymbol /></strong>
          </div>
          <div style={{ borderTop: '1px solid #cbd5e1', paddingTop: '6px', marginTop: '4px', display: 'flex', justifyContent: 'space-between', fontWeight: 800 }}>
            <span style={{ color: '#170e5e' }}>صافي العمولة المتبقية للصرف:</span>
            <span style={{ color: '#170e5e', fontSize: '13.5px' }}>{Number(rep.remainingCommissionPayable || 0).toFixed(2)} <CurrencySymbol /></span>
          </div>
        </div>

        <div>
          <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 700, color: '#334155', marginBottom: '4px' }}>
            {__t('delivery_reps.van_rep_targets_admin_tab.s70', 'المبلغ المراد صرفه الآن')} <span style={{ color: '#dc2626' }}>*</span>
          </label>
          <DecimalTextInput
            value={settleAmountInput}
            onValueChange={setSettleAmountInput}
            style={{
              width: '100%',
              padding: '8px 10px',
              borderRadius: '8px',
              border: '1px solid #cbd5e1',
              fontSize: '13.5px',
              fontWeight: 800,
              boxSizing: 'border-box',
            }}
          />
        </div>

        <div>
          <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 700, color: '#334155', marginBottom: '4px' }}>
            {__t('delivery_reps.van_rep_targets_admin_tab.s71', 'طريقة الصرف من الخزينة / البنك')}
          </label>
          <select
            value={settlePaymentMethod}
            onChange={(e) => setSettlePaymentMethod(e.target.value as 'cash' | 'bank_transfer')}
            style={{
              width: '100%',
              height: '36px',
              padding: '0 10px',
              borderRadius: '8px',
              border: '1px solid #cbd5e1',
              fontSize: '12.5px',
              color: '#0f172a',
              boxSizing: 'border-box',
            }}
          >
            <option value="cash">{__t('delivery_reps.van_rep_targets_admin_tab.s72', 'صرف نقدي من الخزينة (Cash)')}</option>
            <option value="bank_transfer">{__t('delivery_reps.van_rep_targets_admin_tab.s73', 'تحويل بنكي (Bank Transfer)')}</option>
          </select>
        </div>

        <div>
          <label style={{ display: 'block', fontSize: '12.5px', fontWeight: 700, color: '#334155', marginBottom: '4px' }}>
            {__t('delivery_reps.van_rep_targets_admin_tab.s74', 'بيان / ملاحظات سند الصرف (اختياري)')}
          </label>
          <input
            type="text"
            value={settleNotesInput}
            onChange={(e) => setSettleNotesInput(e.target.value)}
            placeholder={__t('delivery_reps.van_rep_targets_admin_tab.s75', 'مثال: صرف عمولة وحافز مبيعات الشهر...')}
            style={{
              width: '100%',
              padding: '8px 10px',
              borderRadius: '8px',
              border: '1px solid #cbd5e1',
              fontSize: '12.5px',
              boxSizing: 'border-box',
            }}
          />
        </div>

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '4px' }}>
          <Button variant="secondary" onClick={onClose}>
            {__t('delivery_reps.van_rep_targets_admin_tab.s76', 'إلغاء')}
          </Button>
          <Button
            variant="primary"
            disabled={isSubmitting}
            onClick={onConfirm}
            style={{ backgroundColor: '#170e5e', color: '#ffffff' }}
          >
            {isSubmitting
              ? __t('delivery_reps.van_rep_targets_admin_tab.s77', 'جاري الصرف والترحيل...')
              : __t('delivery_reps.van_rep_targets_admin_tab.s78', 'تأكيد صرف العمولة وترحيل القيد')}
          </Button>
        </div>
      </div>
    </StandardDialog>
  );
}
