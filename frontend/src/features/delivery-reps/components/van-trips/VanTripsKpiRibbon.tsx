import { useTranslation } from 'react-i18next';
import { useState } from 'react';
import { CurrencySymbol } from '@/shared/ui/currency-symbol';
import { VanDayCashCards } from '../VanDayCashCards';
import type { AllTripsCashKpi, OpenTripsCashKpi, VanDayCashKpi } from '../../api/van-sales.api';

interface VanTripsKpiRibbonProps {
  kpi?: OpenTripsCashKpi;
  allTripsKpi?: AllTripsCashKpi;
  dayKpi?: VanDayCashKpi;
  isLoading: boolean;
}

export function VanTripsKpiRibbon({
  kpi,
  allTripsKpi,
  dayKpi,
  isLoading,
}: VanTripsKpiRibbonProps) {
  const { t: __t } = useTranslation();
  const [showClosingSummary, setShowClosingSummary] = useState(false);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
      {/* Single Clean Row of 4 Primary Open-Trips KPI Cards */}
      <div className="van-hub-kpi-grid-4">
        <div className="van-hub-kpi-card">
          <span className="van-hub-kpi-label" style={{ color: '#334155' }}>
            {__t('delivery_reps.van_trips_tab.s0', 'إجمالي مبيعات سيارات الفان (الرحلات المفتوحة فقط)')}
          </span>
          <span className="van-hub-kpi-value" style={{ color: '#0f172a' }}>
            {isLoading || !kpi ? '—' : kpi.salesAmount.toFixed(2)}{' '}
            <span className="van-hub-kpi-unit" style={{ color: '#475569' }}><CurrencySymbol /></span>
          </span>
        </div>

        <div className="van-hub-kpi-card">
          <span className="van-hub-kpi-label" style={{ color: '#15803d' }}>
            {__t('delivery_reps.van_trips_tab.s1', 'إجمالي النقدية المحصلة (كاش) (الرحلات المفتوحة فقط)')}
          </span>
          <span className="van-hub-kpi-value" style={{ color: '#166534' }}>
            {isLoading || !kpi ? '—' : kpi.cashCollected.toFixed(2)}{' '}
            <span className="van-hub-kpi-unit" style={{ color: '#15803d' }}><CurrencySymbol /></span>
          </span>
        </div>

        <div className="van-hub-kpi-card">
          <span className="van-hub-kpi-label" style={{ color: '#3730a3' }}>
            {__t('delivery_reps.van_trips_tab.s2', 'إجمالي البضاعة المشحونة بالفان (الرحلات المفتوحة فقط)')}
          </span>
          <span className="van-hub-kpi-value" style={{ color: '#1e1b4b' }}>
            {isLoading || !kpi ? '—' : kpi.loadedAmount.toFixed(2)}{' '}
            <span className="van-hub-kpi-unit" style={{ color: '#4338ca' }}><CurrencySymbol /></span>
          </span>
        </div>

        <div className="van-hub-kpi-card">
          <span className="van-hub-kpi-label" style={{ color: '#b45309' }}>
            {__t('delivery_reps.van_trips_tab.s3', 'السيارات في خط السير الآن')}
          </span>
          <span className="van-hub-kpi-value" style={{ color: '#92400e' }}>
            {kpi?.openTripsCount ?? '—'}{' '}
            <span className="van-hub-kpi-unit" style={{ fontSize: '12.5px', color: '#b45309' }}>
              {__t('delivery_reps.van_trips_tab.s4', 'رحلات مفتوحة')}
            </span>
          </span>
        </div>
      </div>

      {/* Collapsible Secondary Summary: Day Closing + All-Trips Totals (Hidden by Default) */}
      <div>
        <button
          type="button"
          aria-expanded={showClosingSummary}
          onClick={() => setShowClosingSummary((prev) => !prev)}
          style={{
            width: '100%',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '9px 14px',
            borderRadius: '10px',
            border: '1px solid #cbd5e1',
            background: '#ffffff',
            color: '#1e293b',
            fontSize: '12.5px',
            fontWeight: 700,
            cursor: 'pointer',
            boxSizing: 'border-box',
          }}
        >
          <span>
            {showClosingSummary
              ? 'إخفاء ملخص إغلاق اليوم وإجماليات كل الرحلات'
              : 'عرض ملخص إغلاق اليوم وإجماليات كل الرحلات'}
          </span>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', color: '#475569' }}>
            {!showClosingSummary && allTripsKpi && (
              <span className="van-hub-num" style={{ fontSize: '12px', fontWeight: 600 }}>
                كل الرحلات: {allTripsKpi.salesAmount.toFixed(2)} <CurrencySymbol />
              </span>
            )}
            <span aria-hidden="true" style={{ fontSize: '11px', fontWeight: 800 }}>
              {showClosingSummary ? '▲' : '▼'}
            </span>
          </span>
        </button>

        {showClosingSummary && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', marginTop: '12px' }}>
            {/* INV-MONEY-4-INDICATORS (4d): all-trips totals beside open-only cards */}
            <div className="van-hub-kpi-grid-2">
              <div className="van-hub-kpi-card">
                <span className="van-hub-kpi-label" style={{ color: '#334155' }}>
                  {__t('delivery_reps.van_trips_tab.s115', 'إجمالي مبيعات سيارات الفان (كل الرحلات)')}
                </span>
                <span className="van-hub-kpi-value" style={{ color: '#0f172a' }}>
                  {isLoading || !allTripsKpi ? '—' : allTripsKpi.salesAmount.toFixed(2)}{' '}
                  <span className="van-hub-kpi-unit" style={{ color: '#475569' }}><CurrencySymbol /></span>
                </span>
                <span className="van-hub-kpi-sub">
                  {isLoading || !allTripsKpi
                    ? '—'
                    : `${allTripsKpi.settledTripsCount} رحلة مغلقة من أصل ${allTripsKpi.tripsCount}`}
                </span>
              </div>

              <div className="van-hub-kpi-card">
                <span className="van-hub-kpi-label" style={{ color: '#15803d' }}>
                  {__t('delivery_reps.van_trips_tab.s116', 'إجمالي النقدية المحصلة (كاش) (كل الرحلات)')}
                </span>
                <span className="van-hub-kpi-value" style={{ color: '#166534' }}>
                  {isLoading || !allTripsKpi ? '—' : allTripsKpi.cashCollected.toFixed(2)}{' '}
                  <span className="van-hub-kpi-unit" style={{ color: '#15803d' }}><CurrencySymbol /></span>
                </span>
              </div>
            </div>

            <VanDayCashCards dayKpi={dayKpi} loading={isLoading} />
          </div>
        )}
      </div>
    </div>
  );
}
