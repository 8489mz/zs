import { useTranslation } from 'react-i18next';
import { AlertTriangleIcon } from '@/shared/components/icons/AppIcons';

interface AdminSettleOfflineSyncConfirmProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
}

/**
 * INV-VAN-ADMIN-SETTLE-OFFLINE-SYNC-CONFIRM: the admin must confirm
 * the driver's device is online and every offline transaction has
 * synced before the settlement can be submitted — a trip settled
 * while offline sales/collections still sit on the device would
 * close on incomplete money. UI gate only; no backend change.
 */
export function AdminSettleOfflineSyncConfirm({ checked, onChange }: AdminSettleOfflineSyncConfirmProps) {
  const { t } = useTranslation();
  return (
    <label
      dir="rtl"
      style={{
        display: 'flex',
        alignItems: 'flex-start',
        gap: '8px',
        background: '#fffbeb',
        border: '1px solid #fde68a',
        borderRadius: '8px',
        padding: '8px 10px',
        fontSize: '12px',
        fontWeight: 700,
        color: '#92400e',
        cursor: 'pointer',
      }}
    >
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        style={{ accentColor: '#170e5e', marginTop: '2px' }}
        aria-label={t(
          'van.adminSettle.offlineSyncConfirm',
          'أؤكد أن جهاز المندوب متصل بالإنترنت وتمت مزامنة كل المعاملات غير المتصلة (الأوفلاين) قبل التسوية',
        )}
      />
      <AlertTriangleIcon size={15} color="#b45309" />
      <span>
        {t(
          'van.adminSettle.offlineSyncWarning',
          'تنبيه: قبل التسوية تأكد أن جهاز المندوب متصل بالإنترنت وتمت مزامنة كل المعاملات غير المتصلة (الأوفلاين) — التسوية قبل المزامنة تُغلق الرحلة على أموال ناقصة.',
        )}{' '}
        {t(
          'van.adminSettle.offlineSyncConfirm',
          'أؤكد أن جهاز المندوب متصل بالإنترنت وتمت مزامنة كل المعاملات غير المتصلة (الأوفلاين) قبل التسوية',
        )}
      </span>
    </label>
  );
}
