import React from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/shared/ui/button';
import { CopyIcon, SendIcon } from '@/shared/components/icons/AppIcons';

interface VanReceiptWhatsAppCardProps {
  targetPhone: string;
  onTargetPhoneChange: (phone: string) => void;
  onCopyReceiptText: () => void;
  onWhatsAppShare: () => void;
}

/** WhatsApp share card of the van receipt modal (extracted to keep
 * VanSalesReceiptModal under the frontend file-size cap). */
export const VanReceiptWhatsAppCard: React.FC<VanReceiptWhatsAppCardProps> = ({
  targetPhone,
  onTargetPhoneChange,
  onCopyReceiptText,
  onWhatsAppShare,
}) => {
  const { t } = useTranslation();
  return (
    <div
      style={{
        backgroundColor: '#f0fdf4',
        border: '1px solid #86efac',
        borderRadius: '10px',
        padding: '6px 8px',
        marginTop: '6px',
        textAlign: 'right',
        boxSizing: 'border-box',
      }}
    >
      <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
        <input
          type="tel"
          inputMode="tel"
          placeholder={t('delivery_reps.van_sales_receipt_modal.s35', "رقم هاتف العميل (مثال: 01012345678)...")}
          value={targetPhone}
          onChange={(e) => onTargetPhoneChange(e.target.value)}
          style={{
            flex: 1,
            minWidth: 0,
            height: '34px',
            padding: '0 8px',
            borderRadius: '7px',
            border: '1px solid #86efac',
            backgroundColor: '#ffffff',
            fontSize: '12.5px',
            fontWeight: 700,
            color: '#0f172a',
            direction: 'ltr',
            textAlign: 'right',
            boxSizing: 'border-box',
          }}
        />
        <Button
          type="button"
          variant="primary"
          onClick={onWhatsAppShare}
          style={{
            height: '34px',
            backgroundColor: '#16a34a',
            borderColor: '#15803d',
            color: '#ffffff',
            fontSize: '11.5px',
            fontWeight: 800,
            padding: '0 10px',
            borderRadius: '7px',
            display: 'inline-flex',
            alignItems: 'center',
            gap: '4px',
            whiteSpace: 'nowrap',
          }}
        >
          <SendIcon size={13} color="#ffffff" />
          <span>{t('delivery_reps.van_sales_receipt_modal.s36', "إرسال واتساب")}</span>
        </Button>
        <button
          type="button"
          onClick={onCopyReceiptText}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: '3px',
            height: '34px',
            padding: '0 8px',
            fontSize: '11px',
            fontWeight: 700,
            color: '#15803d',
            backgroundColor: '#ffffff',
            border: '1px solid #bbf7d0',
            borderRadius: '7px',
            cursor: 'pointer',
            whiteSpace: 'nowrap',
            flexShrink: 0,
          }}
          title={t('delivery_reps.van_sales_receipt_modal.s32', "نسخ نص الفاتورة للحافظة لمشاركتها بأي وسيلة")}
        >
          <CopyIcon size={12} color="#15803d" />
          <span>{t('delivery_reps.van_sales_receipt_modal.s33', "نسخ")}</span>
        </button>
      </div>
    </div>
  );
};
