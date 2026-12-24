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
    border: '1.5px solid #86efac',
    borderRadius: '12px',
    padding: '8px 10px',
    marginTop: '8px',
    textAlign: 'right',
    boxSizing: 'border-box',
  }}
>
  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: '6px' }}>
    <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
      <SendIcon size={16} color="#15803d" />
      <span style={{ fontSize: '13px', fontWeight: 800, color: '#166534' }}>
        {t('delivery_reps.van_sales_receipt_modal.s31', "مشاركة الفاتورة للعميل عبر واتساب")}
      </span>
    </div>
    <button
      type="button"
      onClick={onCopyReceiptText}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: '4px',
        padding: '4px 8px',
        fontSize: '11px',
        fontWeight: 700,
        color: '#15803d',
        backgroundColor: '#ffffff',
        border: '1px solid #bbf7d0',
        borderRadius: '6px',
        cursor: 'pointer',
      }}
      title={t('delivery_reps.van_sales_receipt_modal.s32', "نسخ نص الفاتورة للحافظة لمشاركتها بأي وسيلة")}
    >
      <CopyIcon size={12} color="#15803d" />
      <span>{t('delivery_reps.van_sales_receipt_modal.s33', "نسخ النص")}</span>
    </button>
  </div>

  <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
    <input
      type="tel"
      inputMode="tel"
      placeholder={t('delivery_reps.van_sales_receipt_modal.s35', "رقم هاتف العميل (مثال: 01012345678)...")}
      value={targetPhone}
      onChange={(e) => onTargetPhoneChange(e.target.value)}
      style={{
        flex: 1,
        height: '38px',
        padding: '0 10px',
        borderRadius: '8px',
        border: '1px solid #86efac',
        backgroundColor: '#ffffff',
        fontSize: '13px',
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
        height: '38px',
        backgroundColor: '#16a34a',
        borderColor: '#15803d',
        color: '#ffffff',
        fontSize: '12.5px',
        fontWeight: 800,
        padding: '0 14px',
        borderRadius: '8px',
        display: 'inline-flex',
        alignItems: 'center',
        gap: '6px',
        whiteSpace: 'nowrap',
        boxShadow: '0 2px 6px rgba(22, 163, 74, 0.25)',
      }}
    >
      <SendIcon size={14} color="#ffffff" />
      <span>{t('delivery_reps.van_sales_receipt_modal.s36', "إرسال واتساب")}</span>
    </Button>
  </div>
</div>
  );
};
