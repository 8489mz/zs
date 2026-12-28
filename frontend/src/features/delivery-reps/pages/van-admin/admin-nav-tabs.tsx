import { useTranslation } from 'react-i18next';
import type { Dispatch, SetStateAction } from 'react';
import { TruckIcon, UsersIcon, SlidersIcon, FileTextIcon, CreditCardIcon, CheckCircleIcon, CheckShieldIcon, MapPinIcon } from '@/shared/components/icons/AppIcons';
import type { SetURLSearchParams } from 'react-router-dom';
import type { VanDamagedSwapRecord, VanFieldReturnRecord, VanLoadRequisitionRecord } from '../../api/van-sales.api';
import type { DeliveryRep } from '../../hooks/useVanSalesAdmin';
import type { VanAdminTabKey } from './van-admin-types';
import { resolveCountBadge } from '@/shared/utils/count-badge';

export interface AdminNavTabsProps {
  activeTab: VanAdminTabKey;
  pendingRequisitions: VanLoadRequisitionRecord[];
  pendingReturns: VanFieldReturnRecord[];
  pendingSwaps: VanDamagedSwapRecord[];
  pendingShortagesCount: number;
  setActiveTab: Dispatch<SetStateAction<VanAdminTabKey>>;
  setSearchParams: SetURLSearchParams;
  suspicionEventsCount: number;
  isRepsLoading: boolean;
  vanDrivers: DeliveryRep[];
  // Week-1 feature lock: Pre-Sales is hidden until an admin
  // explicitly enables it in settings (default off server-side).
  preSalesEnabled?: boolean;
}

interface NavTabItem {
  key: VanAdminTabKey;
  label: string;
  count?: number | string;
  badgeBg?: string;
  badgeColor?: string;
  icon: React.ReactNode;
}

export function AdminNavTabs({
  activeTab,
  pendingRequisitions,
  pendingReturns,
  pendingSwaps,
  pendingShortagesCount,
  setActiveTab,
  setSearchParams,
  suspicionEventsCount,
  isRepsLoading,
  vanDrivers,
  preSalesEnabled = false,
}: AdminNavTabsProps) {
  const { t } = useTranslation();

  const row1Tabs: NavTabItem[] = [
    {
      key: 'trips',
      label: t('delivery_reps.van_sales_admin_management_page.s4', 'رحلات التوزيع'),
      icon: <SlidersIcon size={14} />,
    },
    {
      key: 'financial_ledger',
      label: t('delivery_reps.van_sales_admin_management_page.s5', 'تسويات وحسابات المناديب'),
      count: pendingShortagesCount > 0 ? pendingShortagesCount : undefined,
      badgeBg: '#fee2e2',
      badgeColor: '#dc2626',
      icon: <CreditCardIcon size={14} />,
    },
    {
      key: 'requisitions',
      label: t('delivery_reps.van_sales_admin_management_page.s6', 'أذونات التحميل'),
      count: pendingRequisitions.length > 0 ? pendingRequisitions.length : undefined,
      badgeBg: '#fef3c7',
      badgeColor: '#b45309',
      icon: <TruckIcon size={14} />,
    },
    {
      key: 'vehicle_stock',
      label: 'مخزن السيارة والجرد',
      icon: <TruckIcon size={14} />,
    },
    {
      key: 'van_transfers',
      label: 'مناقلات سيارات الفان',
      icon: <TruckIcon size={14} />,
    },
    // Week-1 lock: no Pre-Sales tab at all while disabled.
    ...(preSalesEnabled
      ? [
          {
            key: 'presales' as const,
            label: t('delivery_reps.van_sales_admin_management_page.s7', 'طلبيات وحجوزات الميدان'),
            icon: <FileTextIcon size={14} />,
          },
        ]
      : []),
    {
      key: 'returns',
      label: t('delivery_reps.van_sales_admin_management_page.s8', 'مرتجعات الميدان'),
      count: pendingReturns.length > 0 ? pendingReturns.length : undefined,
      badgeBg: '#fee2e2',
      badgeColor: '#b91c1c',
      icon: <FileTextIcon size={14} />,
    },
    {
      key: 'damaged_swaps',
      label: t('delivery_reps.van_sales_admin_management_page.s65', "استبدال التالف"),
      count: pendingSwaps.length > 0 ? pendingSwaps.length : undefined,
      badgeBg: '#fef3c7',
      badgeColor: '#b45309',
      icon: <FileTextIcon size={14} />,
    },
    {
      key: 'routes_kpis',
      label: t('delivery_reps.van_sales_admin_management_page.s9', 'خطوط السير والرقابة'),
      icon: <MapPinIcon size={14} />,
    },
  ];

  const row2Tabs: NavTabItem[] = [
    {
      key: 'radar',
      label: t('delivery_reps.van_sales_admin_management_page.s10', 'رادار الشبهات والأمان'),
      count: suspicionEventsCount > 0 ? suspicionEventsCount : undefined,
      badgeBg: '#fee2e2',
      badgeColor: '#dc2626',
      icon: <CheckShieldIcon size={14} />,
    },
    {
      key: 'visits_tracking',
      label: t('delivery_reps.van_sales_admin_management_page.s11', 'التتبع والميدان Live'),
      icon: <MapPinIcon size={14} />,
    },
    {
      key: 'targets',
      label: t('delivery_reps.van_sales_admin_management_page.s12', 'مستهدفات البيع والتارجت'),
      icon: <CheckCircleIcon size={14} />,
    },
    {
      key: 'promotions',
      label: t('delivery_reps.van_sales_admin_management_page.s13', 'عروض وخلطات الأسعار'),
      icon: <SlidersIcon size={14} />,
    },
    {
      key: 'fleet',
      label: t('delivery_reps.van_sales_admin_management_page.s14', 'أسطول وسيارات الفان'),
      icon: <TruckIcon size={14} />,
    },
    {
      key: 'transfer_reviews',
      label: 'مراجعة التحويلات',
      icon: <CreditCardIcon size={14} />,
    },
    {
      key: 'reversals',
      label: 'العمليات العكسية',
      icon: <FileTextIcon size={14} />,
    },
    {
      key: 'customer_locations',
      label: 'مواقع العملاء GPS',
      icon: <MapPinIcon size={14} />,
    },
    {
      key: 'drivers',
      label: t('delivery_reps.van_sales_admin_management_page.s15', 'بيانات مناديب التوزيع'),
      count: resolveCountBadge({ isUnknown: isRepsLoading, count: vanDrivers.length }),
      badgeBg: '#e2e8f0',
      badgeColor: '#334155',
      icon: <UsersIcon size={14} />,
    },
  ];

  const renderTabButton = (tab: NavTabItem) => {
    const isActive = activeTab === tab.key;
    return (
      <button
        key={tab.key}
        type="button"
        onClick={() => {
          setActiveTab(tab.key);
          setSearchParams({ tab: tab.key });
        }}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          gap: '6px',
          minHeight: '36px',
          padding: '6px 12px',
          borderRadius: '8px',
          fontSize: '12.5px',
          fontWeight: 600,
          border: isActive ? '1px solid #170e5e' : '1px solid #cbd5e1',
          background: isActive ? '#170e5e' : '#f8fafc',
          color: isActive ? '#ffffff' : '#1e293b',
          cursor: 'pointer',
          transition: 'none',
          boxSizing: 'border-box',
          whiteSpace: 'nowrap',
          flex: '1 0 auto',
        }}
        onMouseEnter={(e) => {
          if (!isActive) {
            e.currentTarget.style.background = '#f1f5f9';
            e.currentTarget.style.borderColor = '#94a3b8';
          }
        }}
        onMouseLeave={(e) => {
          if (!isActive) {
            e.currentTarget.style.background = '#f8fafc';
            e.currentTarget.style.borderColor = '#cbd5e1';
          }
        }}
      >
        <span style={{ display: 'inline-flex', flexShrink: 0, color: isActive ? '#ffffff' : '#334155' }}>
          {tab.icon}
        </span>
        <span>{tab.label}</span>
        {tab.count !== undefined && (
          <span
            className="van-hub-num"
            style={{
              flexShrink: 0,
              background: isActive
                ? 'rgba(255,255,255,0.22)'
                : tab.badgeBg || '#e2e8f0',
              color: isActive ? '#ffffff' : tab.badgeColor || '#334155',
              fontSize: '12px',
              fontWeight: 700,
              padding: '1px 7px',
              borderRadius: '10px',
              minWidth: '18px',
              textAlign: 'center',
              lineHeight: '16px',
            }}
          >
            {tab.count}
          </span>
        )}
      </button>
    );
  };

  // INV-VAN-ADMIN-TABS-GROUPED (owner 2026-12-27): the 16 flat tabs
  // consolidate into 6 logical groups with the active group's tabs
  // underneath — no function lost, every old ?tab= deep link still
  // lands on its tab (its group is derived), and pending counts
  // aggregate onto the group button so an alert in a closed group
  // is never hidden.
  const allTabs: NavTabItem[] = [...row1Tabs, ...row2Tabs];
  const tabByKey = new Map(allTabs.map((tab) => [tab.key, tab]));
  const groups: { label: string; keys: VanAdminTabKey[] }[] = [
    { label: 'التشغيل اليومي', keys: ['trips', 'requisitions', 'vehicle_stock', 'van_transfers', ...(preSalesEnabled ? (['presales'] as VanAdminTabKey[]) : [])] },
    { label: 'الحسابات والمراجعة', keys: ['financial_ledger', 'transfer_reviews', 'reversals'] },
    { label: 'المرتجعات والتالف', keys: ['returns', 'damaged_swaps'] },
    { label: 'الرقابة والميدان', keys: ['routes_kpis', 'visits_tracking', 'customer_locations', 'radar'] },
    { label: 'البيع والتارجت', keys: ['targets', 'promotions'] },
    { label: 'المناديب والعربيات', keys: ['drivers', 'fleet'] },
  ];
  const activeGroup = groups.find((g) => g.keys.includes(activeTab)) || groups[0];
  const groupCount = (keys: VanAdminTabKey[]) =>
    keys.reduce((sum, key) => {
      const count = tabByKey.get(key)?.count;
      return sum + (typeof count === 'number' ? count : 0);
    }, 0);

  const renderGroupButton = (group: { label: string; keys: VanAdminTabKey[] }) => {
    const isActive = group === activeGroup;
    const count = groupCount(group.keys);
    return (
      <button
        key={group.label}
        type="button"
        onClick={() => {
          const first = group.keys[0];
          setActiveTab(first);
          setSearchParams({ tab: first });
        }}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          gap: '6px',
          minHeight: '38px',
          padding: '6px 12px',
          borderRadius: '9px',
          fontSize: '13px',
          fontWeight: 600,
          border: isActive ? '1px solid #170e5e' : '1px solid #cbd5e1',
          background: isActive ? '#170e5e' : '#f8fafc',
          color: isActive ? '#ffffff' : '#1e293b',
          cursor: 'pointer',
          transition: 'none',
          boxSizing: 'border-box',
          whiteSpace: 'nowrap',
          flex: '1 0 auto',
        }}
      >
        <span>{group.label}</span>
        {count > 0 && (
          <span
            className="van-hub-num"
            style={{
              flexShrink: 0,
              background: isActive ? 'rgba(255,255,255,0.22)' : '#fee2e2',
              color: isActive ? '#ffffff' : '#b91c1c',
              fontSize: '12px',
              fontWeight: 700,
              padding: '1px 7px',
              borderRadius: '10px',
              minWidth: '18px',
              textAlign: 'center',
              lineHeight: '16px',
            }}
          >
            {count}
          </span>
        )}
      </button>
    );
  };

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: '6px',
        background: '#ffffff',
        padding: '8px',
        borderRadius: '12px',
        border: '1px solid #e2e8f0',
        boxShadow: '0 1px 3px rgba(0,0,0,0.02)',
        width: '100%',
        boxSizing: 'border-box',
      }}
    >
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', width: '100%' }}>
        {groups.map(renderGroupButton)}
      </div>
      <div style={{ height: '1px', backgroundColor: '#f1f5f9', margin: '1px 2px' }} />
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px', width: '100%' }}>
        {activeGroup.keys.map((key) => tabByKey.get(key)).filter(Boolean).map((tab) => renderTabButton(tab as NavTabItem))}
      </div>
    </div>
  );
}
