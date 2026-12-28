import { useTranslation } from 'react-i18next';
import { useMemo, useState } from 'react';
import { CurrencySymbol } from '@/shared/ui/currency-symbol';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Button } from '@/shared/ui/button';
import { RefreshCwIcon } from '@/shared/components/icons/AppIcons';
import { toast } from '@/shared/components/system-alert';
import {
  vanSalesApi,
  type VanTripSummary,
  type OpenTripsCashKpi,
  type AllTripsCashKpi,
  type VanDayCashKpi,
  type TripAdminDetails,
} from '../api/van-sales.api';
import { AdminSettleTripModal } from './AdminSettleTripModal';
import { resolveCountBadge } from '@/shared/utils/count-badge';
import { formatVanDateTime } from '../utils/van-clock';
import { stripInternalTxTag } from '../utils/van-note-display.utils';
import { vanRepColor } from '../utils/van-rep-color';
import { VanTripDetailsModal } from './van-trips/VanTripDetailsModal';
import { VanTripsKpiRibbon } from './van-trips/VanTripsKpiRibbon';

function formatSalePaymentMethod(s: { paymentMethod: string }): string {
  return s.paymentMethod === 'cash'
    ? 'نقدي'
    : s.paymentMethod === 'instapay'
      ? 'إنستاباي'
      : s.paymentMethod === 'vodafone_cash'
        ? 'فودافون كاش'
        : s.paymentMethod === 'card'
          ? 'بطاقة'
          : s.paymentMethod === 'split'
            ? 'مجزأ'
            : 'آجل';
}

export function VanTripsTab() {
  const { t: __t } = useTranslation();
  const queryClient = useQueryClient();
  const [tripStatusFilter, setTripStatusFilter] = useState<string>('');
  const [selectedTripId, setSelectedTripId] = useState<number | null>(null);
  const [settlingTripId, setSettlingTripId] = useState<number | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);

  // INV-MONEY-4-INDICATORS (4b): server-side open-trips KPI rides on the envelope.
  const {
    data: tripsData,
    isLoading: isTripsLoading,
    isError: isTripsError,
    refetch: refetchTrips,
  } = useQuery<{
    trips: VanTripSummary[];
    kpi: OpenTripsCashKpi;
    allTripsKpi: AllTripsCashKpi;
    dayKpi: VanDayCashKpi;
    timezone?: string;
  }>({
    queryKey: ['van-sales-admin-trips', tripStatusFilter],
    queryFn: () => vanSalesApi.listAdminTrips({ status: tripStatusFilter || undefined }),
    refetchInterval: 25000,
  });

  const trips: VanTripSummary[] = tripsData?.trips ?? [];
  const vanTimezone = tripsData?.timezone;

  // INV-VAN-TRIP-DETAILS-DIALOG-FRESH: always refetch on dialog open so
  // reopened dialogs never show cached pre-dispatch loaded amounts.
  const { data: rawTripDetails, isLoading: isDetailsLoading } = useQuery<TripAdminDetails>({
    queryKey: ['van-trip-admin-details', selectedTripId],
    queryFn: () => vanSalesApi.getTripDetails(selectedTripId!),
    enabled: Boolean(selectedTripId),
    refetchOnMount: 'always',
  });

  const tripDetails = useMemo<TripAdminDetails | undefined>(() => {
    if (!rawTripDetails) return undefined;
    return {
      ...rawTripDetails,
      collections: (rawTripDetails.collections || []).map((c) => ({
        ...c,
        note: stripInternalTxTag(c.note),
      })),
    };
  }, [rawTripDetails]);

  const handleManualRefresh = async () => {
    setIsRefreshing(true);
    try {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['van-sales-admin-trips'] }),
        refetchTrips(),
      ]);
      await new Promise((r) => setTimeout(r, 450));
      toast.success('تم تحديث رحلات التوزيع بنجاح');
    } catch {
      toast.error('حدث خطأ أثناء تحديث البيانات');
    } finally {
      setIsRefreshing(false);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }} dir="rtl">
      <VanTripsKpiRibbon
        kpi={tripsData?.kpi}
        allTripsKpi={tripsData?.allTripsKpi}
        dayKpi={tripsData?.dayKpi}
        isLoading={isTripsLoading}
        allTripsSalesLabel={__t('delivery_reps.van_trips_tab.s115', 'إجمالي مبيعات سيارات الفان (كل الرحلات)')}
        allTripsCashLabel={__t('delivery_reps.van_trips_tab.s116', 'إجمالي النقدية المحصلة (كاش) (كل الرحلات)')}
      />

      {/* Filters Bar */}
      <div
        style={{
          background: '#ffffff',
          padding: '10px 16px',
          borderRadius: '12px',
          border: '1px solid #cbd5e1',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: '12px',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <span style={{ fontSize: '12.5px', fontWeight: 700, color: '#334155' }}>
            {__t('delivery_reps.van_trips_tab.s5', 'تصفية حسب الحالة:')}
          </span>
          <div style={{ display: 'flex', gap: '6px' }}>
            {[
              { label: __t('delivery_reps.van_trips_tab.s6', 'كافة الرحلات'), value: '' },
              { label: __t('delivery_reps.van_trips_tab.s7', 'مفتوحة بالشارع'), value: 'open' },
              { label: __t('delivery_reps.van_trips_tab.s8', 'تمت التصفية والإغلاق'), value: 'settled' },
            ].map((f) => (
              <button
                key={f.value}
                type="button"
                onClick={() => setTripStatusFilter(f.value)}
                style={{
                  padding: '6px 12px',
                  borderRadius: '7px',
                  fontSize: '12.5px',
                  fontWeight: 600,
                  border: tripStatusFilter === f.value ? '1px solid #170e5e' : '1px solid #cbd5e1',
                  cursor: 'pointer',
                  background: tripStatusFilter === f.value ? '#170e5e' : '#f8fafc',
                  color: tripStatusFilter === f.value ? '#ffffff' : '#1e293b',
                  transition: 'none',
                }}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>

        <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
          <span className="van-hub-num" style={{ fontSize: '12.5px', color: '#475569', fontWeight: 700 }}>
            {__t('delivery_reps.van_trips_tab.s9', 'إجمالي السجلات:')}{' '}
            {resolveCountBadge({ isUnknown: isTripsLoading || isTripsError, count: trips.length })}
          </span>
          <Button
            variant="secondary"
            disabled={isRefreshing}
            style={{
              fontSize: '12.5px',
              color: '#1e293b',
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
              cursor: isRefreshing ? 'wait' : 'pointer',
              opacity: isRefreshing ? 0.75 : 1,
            }}
            onClick={handleManualRefresh}
            title={__t('delivery_reps.van_trips_tab.s10', 'تحديث قائمة رحلات التوزيع من السيرفر')}
          >
            <RefreshCwIcon
              size={13}
              className={isRefreshing ? 'spin-animation' : undefined}
              style={isRefreshing ? { animation: 'spin 0.75s linear infinite' } : undefined}
            />
            {isRefreshing
              ? __t('delivery_reps.van_trips_tab.s11', 'جارٍ التحديث...')
              : __t('delivery_reps.van_trips_tab.s12', 'تحديث')}
          </Button>
        </div>
      </div>

      {/* Trips Table */}
      <div className="van-hub-table-card">
        {isTripsLoading ? (
          <div style={{ padding: '60px', textAlign: 'center', color: '#475569', fontWeight: 700 }}>
            {__t('delivery_reps.van_trips_tab.s13', 'جاري تحميل رحلات التوزيع...')}
          </div>
        ) : trips.length === 0 ? (
          <div style={{ padding: '60px', textAlign: 'center', color: '#475569', fontWeight: 600 }}>
            {__t('delivery_reps.van_trips_tab.s14', 'لا توجد رحلات توزيع مسجلة مطابقة للفلاتر.')}
          </div>
        ) : (
          <table className="van-hub-trips-table">
            <colgroup>
              <col style={{ width: '3.5%' }} />
              <col style={{ width: '12.5%' }} />
              <col style={{ width: '8%' }} />
              <col style={{ width: '8%' }} />
              <col style={{ width: '8.5%' }} />
              <col style={{ width: '7.5%' }} />
              <col style={{ width: '7.5%' }} />
              <col style={{ width: '7.5%' }} />
              <col style={{ width: '6.5%' }} />
              <col style={{ width: '14%' }} />
              <col style={{ width: '16.5%' }} />
            </colgroup>
            <thead>
              <tr>
                <th style={{ textAlign: 'center' }}>#</th>
                <th>{__t('delivery_reps.van_trips_tab.s15', 'المندوب والمركبة')}</th>
                <th>{__t('delivery_reps.van_trips_tab.s16', 'الوردية والعداد')}</th>
                <th>{__t('delivery_reps.van_trips_tab.s17', 'المستودع')}</th>
                <th style={{ textAlign: 'center' }}>{__t('delivery_reps.van_trips_tab.s18', 'الحالة')}</th>
                <th style={{ textAlign: 'center' }}>{__t('delivery_reps.van_trips_tab.s19', 'المحمّل')}</th>
                <th style={{ textAlign: 'center' }}>{__t('delivery_reps.van_trips_tab.s20', 'المبيعات')}</th>
                <th style={{ textAlign: 'center' }}>{__t('delivery_reps.van_trips_tab.s21', 'المحصّل')}</th>
                <th style={{ textAlign: 'center' }}>{__t('delivery_reps.van_trips_tab.s22', 'عجز / زيادة')}</th>
                <th>{__t('delivery_reps.van_trips_tab.s23', 'التاريخ والتوقيت')}</th>
                <th style={{ textAlign: 'center' }}>{__t('delivery_reps.van_trips_tab.s24', 'الإجراءات')}</th>
              </tr>
            </thead>
            <tbody>
              {trips.map((t) => (
                <tr key={t.id}>
                  <td className="van-hub-num" style={{ fontWeight: 800, color: '#0f172a', textAlign: 'center' }}>
                    #{t.id}
                  </td>
                  <td>
                    <div
                      style={{
                        fontWeight: 800,
                        color: vanRepColor(t.repId).fg,
                        background: vanRepColor(t.repId).bg,
                        borderRadius: '6px',
                        padding: '2px 8px',
                        display: 'inline-block',
                        fontSize: '12.5px',
                        whiteSpace: 'nowrap',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        maxWidth: '100%',
                      }}
                    >
                      {t.repName}
                    </div>
                    <div style={{ display: 'flex', gap: '4px', alignItems: 'center', marginTop: '3px', flexWrap: 'wrap' }}>
                      {t.vehiclePlate ? (
                        <span
                          style={{
                            fontSize: '12px',
                            background: '#f0f9ff',
                            color: '#0369a1',
                            border: '1px solid #bae6fd',
                            padding: '0 5px',
                            borderRadius: '4px',
                            fontWeight: 700,
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {t.vehiclePlate}
                        </span>
                      ) : null}
                      <span
                        title={t.vanLocationName}
                        style={{
                          fontSize: '12px',
                          color: '#475569',
                          fontWeight: 500,
                          whiteSpace: 'nowrap',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          maxWidth: '100%',
                        }}
                      >
                        {t.vanLocationName}
                      </span>
                    </div>
                  </td>
                  <td>
                    <div style={{ fontWeight: 700, color: '#1e293b', fontSize: '12.5px', whiteSpace: 'nowrap' }}>
                      {t.shiftName || __t('delivery_reps.van_trips_tab.s25', 'وردية أساسية')}
                    </div>
                    {t.startOdometer !== undefined && (
                      <div className="van-hub-num" style={{ fontSize: '12px', color: '#475569', fontWeight: 600, whiteSpace: 'nowrap', marginTop: '2px' }}>
                        {__t('delivery_reps.van_trips_tab.s26', 'عداد:')} {t.startOdometer} {t.endOdometer ? `← ${t.endOdometer}` : ''}
                      </div>
                    )}
                  </td>
                  <td title={t.sourceWarehouseName} style={{ color: '#334155', fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    {t.sourceWarehouseName}
                  </td>
                  <td style={{ textAlign: 'center' }}>
                    <span
                      style={{
                        display: 'inline-block',
                        padding: '3px 8px',
                        borderRadius: '10px',
                        fontSize: '12px',
                        fontWeight: 700,
                        background: t.status === 'open' ? '#dcfce7' : '#f1f5f9',
                        color: t.status === 'open' ? '#166534' : '#334155',
                        border: `1px solid ${t.status === 'open' ? '#86efac' : '#cbd5e1'}`,
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {t.status === 'open'
                        ? __t('delivery_reps.van_trips_tab.s27', 'نشطة بالشارع')
                        : __t('delivery_reps.van_trips_tab.s28', 'تمت التصفية')}
                    </span>
                  </td>
                  <td className="van-hub-num" style={{ textAlign: 'center', fontWeight: 700, color: '#1e293b', whiteSpace: 'nowrap' }}>
                    {t.loadedAmount.toFixed(2)} <CurrencySymbol />
                  </td>
                  <td className="van-hub-num" style={{ textAlign: 'center', fontWeight: 800, color: '#0f172a', whiteSpace: 'nowrap' }}>
                    {t.salesAmount.toFixed(2)} <CurrencySymbol />
                  </td>
                  <td className="van-hub-num" style={{ textAlign: 'center', fontWeight: 800, color: '#15803d', whiteSpace: 'nowrap' }}>
                    {t.cashCollected.toFixed(2)} <CurrencySymbol />
                  </td>
                  <td className="van-hub-num" style={{ textAlign: 'center', fontWeight: 800, whiteSpace: 'nowrap' }}>
                    {t.variance === 0 ? (
                      <span style={{ color: '#475569' }}>0.00</span>
                    ) : t.variance < 0 ? (
                      <span style={{ color: '#dc2626' }}>{t.variance.toFixed(2)}</span>
                    ) : (
                      <span style={{ color: '#1d4ed8' }}>+{t.variance.toFixed(2)}</span>
                    )}
                  </td>
                  <td className="van-hub-num" style={{ fontSize: '12px', color: '#334155', fontWeight: 600, lineHeight: 1.45 }}>
                    <div style={{ whiteSpace: 'nowrap' }}>
                      {__t('delivery_reps.van_trips_tab.s29', 'بدء:')} {formatVanDateTime(t.openedAt, vanTimezone)}
                    </div>
                    {t.closedAt && (
                      <div style={{ color: '#475569', fontWeight: 500, whiteSpace: 'nowrap' }}>
                        {__t('delivery_reps.van_trips_tab.s30', 'إغلاق:')} {formatVanDateTime(t.closedAt, vanTimezone)}
                      </div>
                    )}
                  </td>
                  <td data-testid="van-trip-actions" style={{ textAlign: 'center', overflow: 'visible' }}>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '5px', width: '100%', minWidth: '164px' }}>
                      <Button
                        variant="secondary"
                        style={{ fontSize: '12px', padding: '4px 6px', minHeight: '32px', whiteSpace: 'nowrap', width: '100%', color: '#1e293b' }}
                        onClick={() => setSelectedTripId(t.id)}
                      >
                        {__t('delivery_reps.van_trips_tab.s31', 'تفاصيل ↗')}
                      </Button>
                      {t.status !== 'settled' ? (
                        <Button
                          variant="primary"
                          style={{ fontSize: '12px', padding: '4px 6px', minHeight: '32px', whiteSpace: 'nowrap', width: '100%', backgroundColor: '#170e5e', color: '#ffffff' }}
                          onClick={() => setSettlingTripId(t.id)}
                        >
                          تسوية وإغلاق
                        </Button>
                      ) : (
                        <span aria-hidden="true" />
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <VanTripDetailsModal
        tripId={selectedTripId}
        tripDetails={tripDetails}
        isLoading={isDetailsLoading}
        fallbackTimezone={vanTimezone}
        formatPaymentMethod={formatSalePaymentMethod}
        onClose={() => setSelectedTripId(null)}
        onStartSettle={(id) => setSettlingTripId(id)}
      />

      <AdminSettleTripModal
        tripId={settlingTripId}
        onClose={() => setSettlingTripId(null)}
        onSettled={() => {
          void refetchTrips();
        }}
      />
    </div>
  );
}
