import { useTranslation } from 'react-i18next';
import type { Dispatch, SetStateAction } from 'react';
import type { SupervisorCustomerRouteItem } from '../../api/van-sales.api';
import { MapPinIcon, SlidersIcon, CreditCardIcon } from '@/shared/components/icons/AppIcons';

export type RoutesKpiSectionKey = 'visits' | 'scheduling' | 'debt' | 'transfers';

export interface RoutesKpiSectionTabsProps {
  activeSection: RoutesKpiSectionKey;
  setActiveSection: Dispatch<SetStateAction<RoutesKpiSectionKey>>;
  fieldVisits: unknown[];
  customerRoutes: SupervisorCustomerRouteItem[];
}

export function RoutesKpiSectionTabs({
  activeSection,
  setActiveSection,
  fieldVisits,
  customerRoutes,
}: RoutesKpiSectionTabsProps) {
  const { t: __t } = useTranslation();

  const items: Array<{
    key: Exclude<RoutesKpiSectionKey, 'transfers'>;
    label: string;
    count?: number;
    icon: React.ReactNode;
  }> = [
    {
      key: 'visits',
      label: __t('delivery_reps.van_routes_kpi_admin_tab.s29_clean', 'سجل الزيارات وأسباب الرفض'),
      count: fieldVisits.length,
      icon: <MapPinIcon size={14} />,
    },
    {
      key: 'scheduling',
      label: __t('delivery_reps.van_routes_kpi_admin_tab.s30_clean', 'تخصيص خطوط السير والمناديب'),
      count: customerRoutes.length,
      icon: <SlidersIcon size={14} />,
    },
    {
      key: 'debt',
      label: 'مديونية العملاء على المناديب',
      icon: <CreditCardIcon size={14} />,
    },
  ];

  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: '4px',
        borderBottom: '2px solid #e2e8f0',
        paddingBottom: '0',
        overflowX: 'auto',
      }}
    >
      {items.map((item) => {
        const active = activeSection === item.key;
        return (
          <button
            key={item.key}
            type="button"
            onClick={() => setActiveSection(item.key)}
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: '7px',
              padding: '9px 16px',
              marginBottom: '-2px',
              border: 'none',
              borderBottom: active ? '2px solid #170e5e' : '2px solid transparent',
              background: active ? '#f8fafc' : 'transparent',
              borderRadius: '8px 8px 0 0',
              fontSize: '13px',
              fontWeight: 600,
              color: active ? '#170e5e' : '#64748b',
              cursor: 'pointer',
              whiteSpace: 'nowrap',
              transition: 'none',
              boxSizing: 'border-box',
            }}
          >
            <span style={{ display: 'inline-flex', color: active ? '#170e5e' : '#94a3b8' }}>
              {item.icon}
            </span>
            <span>{item.label}</span>
            {item.count !== undefined && (
              <span
                className="van-hub-num"
                style={{
                  fontSize: '11.5px',
                  fontWeight: 700,
                  padding: '1px 7px',
                  borderRadius: '999px',
                  background: active ? '#eef2ff' : '#f1f5f9',
                  color: active ? '#170e5e' : '#475569',
                }}
              >
                {item.count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
