import { useTranslation } from 'react-i18next';
import { CurrencySymbol } from '@/shared/ui/currency-symbol';
import {
  vanCustomerCreditView,
  type VanCustomerCreditFields,
} from '../utils/van-customer-credit';

/**
 * Own share vs total customer debt, before confirmation. Never names
 * which other rep holds the rest of the debt.
 */
export function VanCustomerCreditLines({ customer }: { customer: VanCustomerCreditFields }) {
  const { t } = useTranslation();
  const view = vanCustomerCreditView(customer);
  return (
    <span dir="rtl" style={{ display: 'contents', fontSize: '11px', lineHeight: 1.45 }}>
      <span style={{ whiteSpace: 'nowrap' }}>
        {t('van.customerCredit.ownShare', 'مديونيته معك')}:{' '}
        <strong style={{ whiteSpace: 'nowrap' }}>
          {view.ownShare.toFixed(2)} <CurrencySymbol />
        </strong>
      </span>{' '}
      <span style={{ whiteSpace: 'nowrap' }}>
        {t('van.customerCredit.totalDebt', 'إجمالي المديونية')}:{' '}
        {view.totalKnown ? (
          <strong style={{ whiteSpace: 'nowrap' }}>
            {Number(view.totalDebt).toFixed(2)} <CurrencySymbol />
          </strong>
        ) : (
          <strong>{t('van.customerCredit.unconfirmed', 'غير مؤكد')}</strong>
        )}
      </span>{' '}
      <span style={{ whiteSpace: 'nowrap' }}>
        {t('van.customerCredit.available', 'المتاح من السقف')}:{' '}
        {view.unlimited ? (
          <strong>{t('van.customerCredit.unlimited', 'ائتمان غير محدود')}</strong>
        ) : view.availableCredit === null ? (
          <strong>{t('van.customerCredit.unconfirmed', 'غير مؤكد')}</strong>
        ) : (
          <strong style={{ whiteSpace: 'nowrap' }}>
            {view.availableCredit.toFixed(2)} <CurrencySymbol />
          </strong>
        )}
      </span>
    </span>
  );
}
