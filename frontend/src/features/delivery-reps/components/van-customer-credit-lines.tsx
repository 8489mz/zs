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
    <span dir="rtl" style={{ display: 'contents', fontSize: '10.5px', lineHeight: 1.5 }}>
      <span>
        {t('van.customerCredit.ownShare', 'مديونيته معك')}: <strong>{view.ownShare.toFixed(2)}</strong>{' '}
        <CurrencySymbol />
      </span>{' '}
      <span>
        {t('van.customerCredit.totalDebt', 'إجمالي مديونية العميل')}:{' '}
        {view.totalKnown ? (
          <>
            <strong>{Number(view.totalDebt).toFixed(2)}</strong> <CurrencySymbol />
          </>
        ) : (
          <strong>{t('van.customerCredit.unconfirmed', 'غير مؤكد')}</strong>
        )}
      </span>{' '}
      <span>
        {t('van.customerCredit.available', 'المتاح من سقف الائتمان')}:{' '}
        {view.unlimited ? (
          <strong>{t('van.customerCredit.unlimited', 'ائتمان غير محدود')}</strong>
        ) : view.availableCredit === null ? (
          <strong>{t('van.customerCredit.unconfirmed', 'غير مؤكد')}</strong>
        ) : (
          <>
            <strong>{view.availableCredit.toFixed(2)}</strong> <CurrencySymbol />
          </>
        )}
      </span>
    </span>
  );
}
