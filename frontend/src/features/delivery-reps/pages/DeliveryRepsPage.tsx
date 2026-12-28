import { useTranslation } from 'react-i18next';
import { useEffect, useState } from 'react';
import { Link, Navigate, useSearchParams } from 'react-router-dom';
import { PageHeader } from '@/shared/components/page-header';
import { FormSection } from '@/shared/components/form-section';
import { UsersIcon, TruckIcon, SlidersIcon } from '@/shared/components/icons/AppIcons';
import { useSettingsQuery } from '@/shared/hooks/use-catalog-queries';
import { useHasAnyPermission } from '@/shared/hooks/use-permission';
import { useLinkedRepMe } from '../hooks/useVanSalesAdmin';
import { DeliveryRepsList } from '../components/DeliveryRepsList';
import { DeliveryRepOrders } from '../components/DeliveryRepOrders';
import { DeliveryRepSettlements } from '../components/DeliveryRepSettlements';
import { DeliveryRepPerformance } from '../components/DeliveryRepPerformance';
import { FleetVehiclesTab } from '../components/FleetVehiclesTab';

export default function DeliveryRepsPage() {
  const { t } = useTranslation();
  const [searchParams, setSearchParams] = useSearchParams();
  const { data: settings } = useSettingsQuery();
  const canManageVanAdmin = useHasAnyPermission('deliveryRepsAdmin');
  const linkedMeQuery = useLinkedRepMe();
  const linkedRepId = linkedMeQuery.data?.linkedRepId ?? null;
  const isRestrictedLinkedRep = linkedRepId !== null && !canManageVanAdmin;

  const isVanSalesActive = Boolean(
    settings?.vanSalesModuleEnabled === true ||
      (settings?.deliveryFleetModuleEnabled === true &&
        (settings?.activityType === 'wholesale_van' || settings?.businessIndustry === 'wholesale_van')),
  );

  const rawTab = searchParams.get('tab');
  const mainTab = isRestrictedLinkedRep
    ? 'couriers'
    : isVanSalesActive
      ? 'couriers'
      : ((rawTab as 'couriers' | 'fleet') || 'couriers');

  const [selectedRepId, setSelectedRepId] = useState<number | null>(null);
  const [activeSubTab, setActiveSubTab] = useState<'orders' | 'settlements' | 'performance'>('performance');

  useEffect(() => {
    if (isRestrictedLinkedRep && linkedRepId !== null && selectedRepId !== linkedRepId) {
      setSelectedRepId(linkedRepId);
    }
  }, [isRestrictedLinkedRep, linkedRepId, selectedRepId]);

  // Legacy deep links (?tab=fleet / ?tab=trips) redirect cleanly to the unified Van Sales hub
  // instead of rendering duplicate screens when Van Sales mode is active.
  if (isVanSalesActive && !isRestrictedLinkedRep && canManageVanAdmin && (rawTab === 'fleet' || rawTab === 'trips')) {
    return <Navigate to={`/inventory/van-sales?tab=${rawTab}`} replace />;
  }

  const setMainTab = (tab: 'couriers' | 'fleet') => {
    if (isRestrictedLinkedRep && tab !== 'couriers') return;
    setSearchParams((prev) => {
      const p = new URLSearchParams(prev);
      p.set('tab', tab);
      return p;
    });
  };

  const retailTabs = [
    {
      key: 'couriers' as const,
      label: t('delivery_reps.delivery_reps_page.s2', 'مناديب التوصيل والدليفري'),
      subtitle: t('delivery_reps.delivery_reps_page.s3', 'طلبات الدليفري والتسويات'),
      icon: <UsersIcon size={16} />,
    },
    ...(!isRestrictedLinkedRep
      ? [
          {
            key: 'fleet' as const,
            label: t('delivery_reps.delivery_reps_page.s4', 'مركبات وأسطول التوصيل'),
            subtitle: t('delivery_reps.delivery_reps_page.s5', 'السيارات والدراجات وتعيين السائقين'),
            icon: <TruckIcon size={16} />,
          },
        ]
      : []),
  ];

  const shortcutLinkStyle: React.CSSProperties = {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '6px',
    padding: '7px 12px',
    borderRadius: '8px',
    border: '1px solid #cbd5e1',
    background: '#ffffff',
    color: '#1e293b',
    fontSize: '12.5px',
    fontWeight: 700,
    textDecoration: 'none',
    whiteSpace: 'nowrap',
  };

  return (
    <main
      dir="rtl"
      className="document-prototype-column"
      style={{
        maxWidth: '1280px',
        width: 'min(100%, 1280px)',
        margin: '0 auto',
        display: 'flex',
        flexDirection: 'column',
        gap: '16px',
        padding: '16px 0',
      }}
    >
      <PageHeader
        title={
          isVanSalesActive
            ? t('delivery_reps.delivery_reps_page.s0', 'إدارة المناديب وأسطول التوزيع')
            : t('delivery_reps.delivery_reps_page.s0_retail', 'إدارة مناديب التوصيل والدليفري')
        }
        description={
          isVanSalesActive
            ? t('delivery_reps.delivery_reps_page.s1_clean', 'ملفات المناديب، مؤشرات الأداء اليومية، المستحقات النقدية، وسجل التوريدات والطلبات.')
            : t('delivery_reps.delivery_reps_page.s1_retail', 'إدارة كباتن التوصيل، متابعة طلبات الدليفري المسندة، تسوية العهد النقدية، واحتساب العمولات.')
        }
        actions={
          isVanSalesActive && !isRestrictedLinkedRep && canManageVanAdmin ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
              <Link to="/inventory/van-sales?tab=trips" style={shortcutLinkStyle}>
                <SlidersIcon size={14} color="#170e5e" />
                رحلات وورديات مبيعات الفان ↗
              </Link>
              <Link to="/inventory/van-sales?tab=fleet" style={shortcutLinkStyle}>
                <TruckIcon size={14} color="#170e5e" />
                أسطول وسيارات الفان ↗
              </Link>
            </div>
          ) : undefined
        }
      />

      {/* Show top switcher ONLY in non-van retail delivery mode (avoids duplicating Van Sales Hub tabs) */}
      {!isVanSalesActive && retailTabs.length > 1 && (
        <div
          style={{
            display: 'flex',
            gap: '8px',
            background: '#ffffff',
            padding: '6px',
            borderRadius: '12px',
            border: '1px solid #e2e8f0',
            boxShadow: '0 1px 2px rgba(0,0,0,0.03)',
          }}
        >
          {retailTabs.map((tab) => {
            const isActive = mainTab === tab.key;
            return (
              <button
                key={tab.key}
                type="button"
                onClick={() => setMainTab(tab.key)}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  padding: '9px 18px',
                  borderRadius: '8px',
                  fontSize: '13px',
                  fontWeight: 600,
                  border: isActive ? '1px solid #170e5e' : '1px solid transparent',
                  background: isActive ? '#170e5e' : 'transparent',
                  color: isActive ? '#ffffff' : '#475569',
                  cursor: 'pointer',
                  transition: 'none',
                  boxSizing: 'border-box',
                }}
              >
                {tab.icon}
                <div style={{ textAlign: 'start' }}>
                  <span style={{ display: 'block', lineHeight: 1.2 }}>{tab.label}</span>
                  <span
                    style={{
                      fontSize: '10.5px',
                      color: isActive ? 'rgba(255,255,255,0.75)' : '#94a3b8',
                      display: 'block',
                      lineHeight: 1.2,
                      marginTop: '2px',
                    }}
                  >
                    {tab.subtitle}
                  </span>
                </div>
              </button>
            );
          })}
        </div>
      )}

      {/* Delivery Couriers & Rep Profile / Daily Dues */}
      {mainTab === 'couriers' && (
        <div className="two-column-layout">
          <FormSection title={t('delivery_reps.delivery_reps_page.s8', 'قائمة المناديب')}>
            <div style={{ overflow: 'hidden', margin: '-16px' }}>
              <DeliveryRepsList
                selectedRepId={selectedRepId}
                onSelectRep={(id) => {
                  setSelectedRepId(id);
                  setActiveSubTab('performance');
                }}
                readOnly={isRestrictedLinkedRep}
              />
            </div>
          </FormSection>

          <FormSection
            title={
              selectedRepId
                ? t('delivery_reps.delivery_reps_page.s9', 'تفاصيل المندوب')
                : t('delivery_reps.delivery_reps_page.s10', 'طلبات المندوب وتسوية الحساب')
            }
          >
            <div style={{ minHeight: '500px' }}>
              {!selectedRepId ? (
                <div
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    justifyContent: 'center',
                    height: '400px',
                    color: '#64748b',
                    padding: '40px',
                    textAlign: 'center',
                    gap: '10px',
                  }}
                >
                  <strong style={{ fontSize: '16px', color: '#0f172a' }}>
                    {t('delivery_reps.delivery_reps_page.s11', 'اختر مندوباً من القائمة')}
                  </strong>
                  <p style={{ margin: 0, fontSize: '13px', color: '#64748b', maxWidth: '360px', lineHeight: 1.5 }}>
                    {t(
                      'delivery_reps.delivery_reps_page.s12',
                      'اختر مندوباً لعرض لوحة مؤشرات الأداء، متابعة الطلبات المسندة، وتسوية العهد المالية وسجل التوريدات.',
                    )}
                  </p>
                </div>
              ) : (
                <div>
                  <div
                    className="delivery-rep-tabs"
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: '6px',
                      padding: '4px',
                      background: '#f1f5f9',
                      borderRadius: '10px',
                      marginBottom: '20px',
                      overflowX: 'auto',
                      WebkitOverflowScrolling: 'touch',
                      scrollbarWidth: 'none',
                      maxWidth: '100%',
                    }}
                  >
                    {(
                      [
                        ['performance', t('delivery_reps.delivery_reps_page.s13', 'لوحة الأداء')],
                        ['orders', t('delivery_reps.delivery_reps_page.s14', 'الطلبات وتسوية الحساب')],
                        ['settlements', t('delivery_reps.delivery_reps_page.s15', 'سجل التوريدات')],
                      ] as const
                    ).map(([key, label]) => (
                      <button
                        key={key}
                        type="button"
                        onClick={() => setActiveSubTab(key)}
                        style={{
                          padding: '6px 16px',
                          background: activeSubTab === key ? '#170e5e' : 'transparent',
                          border: 'none',
                          borderRadius: '7px',
                          color: activeSubTab === key ? '#ffffff' : '#475569',
                          fontWeight: 600,
                          cursor: 'pointer',
                          fontSize: '13px',
                          whiteSpace: 'nowrap',
                          flexShrink: 0,
                          userSelect: 'none',
                          transition: 'none',
                        }}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  {activeSubTab === 'performance' && <DeliveryRepPerformance repId={selectedRepId} />}
                  {activeSubTab === 'orders' && <DeliveryRepOrders repId={selectedRepId} />}
                  {activeSubTab === 'settlements' && <DeliveryRepSettlements repId={selectedRepId} />}
                </div>
              )}
            </div>
          </FormSection>
        </div>
      )}

      {/* Retail-only Fleet tab (Van Sales mode redirects to /inventory/van-sales?tab=fleet) */}
      {!isVanSalesActive && mainTab === 'fleet' && <FleetVehiclesTab />}
    </main>
  );
}
