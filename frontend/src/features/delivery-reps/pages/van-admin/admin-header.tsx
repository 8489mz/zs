import { useTranslation } from 'react-i18next';
import type { Dispatch, SetStateAction } from 'react';
import { PageHeader } from '@/shared/components/page-header';
import { Button } from '@/shared/ui/button';
import { Link } from 'react-router-dom';
import { BarChartIcon, ShieldCheckIcon, SlidersIcon } from '@/shared/components/icons/AppIcons';
import type { VanAdminTabKey } from './van-admin-types';

export interface AdminHeaderProps {
  activeTab: VanAdminTabKey;
  setIsSettingsModalOpen: Dispatch<SetStateAction<boolean>>;
  onOpenDiscountOtpModal?: () => void;
}

export function AdminHeader({ activeTab, setIsSettingsModalOpen, onOpenDiscountOtpModal }: AdminHeaderProps) {
  const { t } = useTranslation();
  return (
    <PageHeader
      title={t('delivery_reps.van_sales_admin_management_page.s0', 'مركز إدارة سيارات التوزيع وأسطول الفان (Van Sales & Fleet)')}
      description={t('delivery_reps.van_sales_admin_management_page.s1', 'المنظومة المؤسسية لإدارة سيارات التوزيع، ورديات البيع الميداني، وجرد المستودعات المتنقلة')}
      actions={
        <div
          data-active-tab={activeTab}
          style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}
        >
          <Link
            to="/inventory/van-sales/reports"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              fontWeight: 700,
              fontSize: '12.5px',
              backgroundColor: '#ffffff',
              border: '1px solid #cbd5e1',
              color: '#1e293b',
              borderRadius: '8px',
              padding: '7px 12px',
              textDecoration: 'none',
              whiteSpace: 'nowrap',
            }}
          >
            <BarChartIcon size={15} color="#170e5e" />
            {t('delivery_reps.van_reports.title', 'تقارير التوزيع والفان')}
          </Link>
          {onOpenDiscountOtpModal && (
            <Button
              variant="primary"
              onClick={onOpenDiscountOtpModal}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                fontWeight: 700,
                fontSize: '12.5px',
                backgroundColor: '#170e5e',
                border: '1px solid #170e5e',
                color: '#ffffff',
                whiteSpace: 'nowrap',
              }}
            >
              <ShieldCheckIcon size={15} color="#ffffff" />
              كود خصم (OTP)
            </Button>
          )}
          <Button
            variant="secondary"
            onClick={() => setIsSettingsModalOpen(true)}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '6px',
              fontWeight: 700,
              fontSize: '12.5px',
              backgroundColor: '#ffffff',
              border: '1px solid #cbd5e1',
              color: '#1e293b',
              whiteSpace: 'nowrap',
            }}
          >
            <SlidersIcon size={15} color="#170e5e" />
            {t('delivery_reps.van_sales_admin_management_page.s2', 'إعدادات التصفية والرقابة')}
          </Button>
        </div>
      }
    />
  );
}
