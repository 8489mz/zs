import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { Button } from '@/shared/ui/button';
import { StandardDialog, StandardDialogFooter } from '@/shared/components/StandardDialog';
import { formatCurrency } from '@/lib/format';
import { CheckCircleIcon } from '@/shared/components/icons/AppIcons';

interface CreatedOrder {
  id: number;
  docNo?: string;
  orderNumber?: string;
  supplierId: number;
  supplierName?: string;
  total: number;
  itemsCount: number;
}

interface SmartReorderSuccessModalProps {
  orders: CreatedOrder[] | null;
  skippedAlreadyInDraftCount?: number;
  onClose: () => void;
}

export function SmartReorderSuccessModal({
  orders,
  skippedAlreadyInDraftCount = 0,
  onClose,
}: SmartReorderSuccessModalProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();

  return (
    <StandardDialog
      open={Boolean(orders)}
      onClose={onClose}
      title={t('purchases.smart_reorder.smart_reorder_success_modal.s0', 'تم توليد مسودات أوامر الشراء بنجاح')}
      subtitle={t('purchases.smart_reorder.smart_reorder_success_modal.s1', 'تم حفظ مسودات أوامر الشراء (PO) في سجل أوامر الشراء بنجاح. يمكنك مراجعتها واعتمادها من هناك.')}
      maxWidth="600px"
      minHeight="auto"
      footerActions={
        <StandardDialogFooter
          onCancel={onClose}
          cancelLabel={t('purchases.smart_reorder.smart_reorder_success_modal.s2', 'البقاء في مقترح الطلب')}
          onSubmit={() => navigate('/purchases/orders')}
          submitLabel={t('purchases.smart_reorder.smart_reorder_success_modal.s3', 'الانتقال لسجل أوامر الشراء (PO)')}
        />
      }
    >
      <div style={{ direction: 'rtl' }}>
        <div style={{ display: 'flex', justifyContent: 'center', marginBottom: '16px' }}>
          <CheckCircleIcon size={48} color="#16a34a" />
        </div>

        {skippedAlreadyInDraftCount > 0 ? (
          <div
            style={{
              padding: '10px 14px',
              background: '#fffbeb',
              border: '1px solid #fde68a',
              borderRadius: '10px',
              color: '#92400e',
              fontSize: '12.5px',
              fontWeight: 600,
              marginBottom: '12px',
            }}
          >
            تم تخطي {skippedAlreadyInDraftCount} صنف لأنه مدرج بالفعل ضمن مسودة أمر شراء مفتوحة لنفس المخزن (منع التكرار).
          </div>
        ) : null}

        <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
          {(orders || []).map((ord) => (
            <div
              key={ord.id}
              style={{
                background: '#f8fafc',
                border: '1px solid #e2e8f0',
                borderRadius: '10px',
                padding: '12px 16px',
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
              }}
            >
              <div>
                <strong>{t('purchases.smart_reorder.smart_reorder_success_modal.s4', 'أمر شراء #')}{ord.orderNumber || ord.docNo || ord.id}</strong>
                <div style={{ fontSize: '12px', color: '#64748b' }}>
                  {t('purchases.smart_reorder.smart_reorder_success_modal.s5', 'المورد:')} {ord.supplierName || '—'} · {ord.itemsCount} {t('purchases.smart_reorder.smart_reorder_success_modal.s6', 'أصناف')}
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                <strong style={{ color: '#170e5e' }}>{formatCurrency(ord.total)}</strong>
                <Button
                  variant="secondary"
                  style={{ fontSize: '12px', padding: '4px 10px' }}
                  onClick={() => navigate('/purchases/orders')}
                >
                  {t('purchases.smart_reorder.smart_reorder_success_modal.s7', 'معاينة في أوامر الشراء')}
                </Button>
              </div>
            </div>
          ))}
        </div>
      </div>
    </StandardDialog>
  );
}
