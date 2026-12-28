import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { NEGATIVE_REASON_LABELS } from './van-routes-kpi-consts';
import type { SupervisorRouteKpiSummary } from '../../api/van-sales.api';
import { VanOsmMap } from '../VanOsmMap';
import { formatVanDateTime, formatVanTime } from '../../utils/van-clock';

export interface RoutesKpiVisitsProps {
  fieldVisits: any[];
  isVisitsLoading: boolean;
  kpiData: SupervisorRouteKpiSummary | undefined;
}

export function RoutesKpiVisits({
  fieldVisits,
  isVisitsLoading,
  kpiData,
}: RoutesKpiVisitsProps) {
  const { t: __t } = useTranslation();
  const [repFilter, setRepFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'positive' | 'negative'>('all');
  const [tripFilter, setTripFilter] = useState('');
  const [customerFilter, setCustomerFilter] = useState('');
  const [focusedPointIdx, setFocusedPointIdx] = useState<number | null>(null);
  const repOptions = useMemo(() => {
    const map = new Map<string, string>();
    fieldVisits.forEach((v) => {
      if (v.repId != null) map.set(String(v.repId), v.repName || `مندوب #${v.repId}`);
    });
    return Array.from(map.entries());
  }, [fieldVisits]);
  const tripOptions = useMemo(
    () => Array.from(new Set(fieldVisits.map((v) => v.tripId).filter((x) => x != null))),
    [fieldVisits],
  );
  const visibleVisits = fieldVisits.filter((v) => {
    if (repFilter && String(v.repId ?? '') !== repFilter) return false;
    if (statusFilter === 'positive' && v.visitType !== 'positive') return false;
    if (statusFilter === 'negative' && v.visitType === 'positive') return false;
    if (tripFilter && String(v.tripId ?? '') !== tripFilter) return false;
    if (customerFilter && !String(v.customerName || '').includes(customerFilter.trim())) return false;
    return true;
  });
  // Route line: visit/sale GPS points connected in time order.
  // Instants only — no continuous live tracking exists or is implied.
  const routePoints = useMemo(
    () =>
      visibleVisits
        .filter((v) => v.gpsLat != null && v.gpsLng != null)
        .slice()
        .sort((a, b) => new Date(a.visitedAt).getTime() - new Date(b.visitedAt).getTime()),
    [visibleVisits],
  );
  const routeMapPoints = useMemo(
    () =>
      routePoints.map((v) => ({
        lat: Number(v.gpsLat),
        lng: Number(v.gpsLng),
        label: v.customerName || 'عميل',
        detail: v.visitType === 'positive' ? (v.saleDocNo ? `فاتورة #${v.saleDocNo}` : 'بيع') : (NEGATIVE_REASON_LABELS[v.negativeReason] || 'زيارة سلبية'),
        timeLabel: formatVanTime(v.visitedAt),
        kind: (v.visitType === 'positive' ? 'sale' : 'visit') as 'sale' | 'visit',
      })),
    [routePoints],
  );
  const mapsRouteUrl =
    routePoints.length >= 2
      ? `https://www.google.com/maps/dir/${routePoints
          .slice(0, 10)
          .map((v) => `${v.gpsLat},${v.gpsLng}`)
          .join('/')}`
      : null;
  const filterSelectStyle: React.CSSProperties = {
    width: '155px',
    height: '34px',
    border: '1px solid #cbd5e1',
    borderRadius: '8px',
    padding: '0 10px',
    fontSize: '12.5px',
    color: '#0f172a',
    background: '#ffffff',
    boxSizing: 'border-box',
    flexShrink: 0,
  };
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
      {/* Negative Reasons Breakdown Cards */}
      {kpiData?.negativeReasonsBreakdown && (
        <div
          style={{
            background: '#ffffff',
            borderRadius: '12px',
            padding: '14px 18px',
            border: '1px solid #e2e8f0',
          }}
        >
          <h4 style={{ margin: '0 0 10px', fontSize: '13px', fontWeight: 800, color: '#0f172a' }}>
            {__t('delivery_reps.van_routes_kpi_admin_tab.s50', __t('delivery_reps.van_routes_kpi_admin_tab.s50', "تحليل أسباب عدم الشراء (أسباب الزيارات السلبية):"))}
          </h4>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: '10px' }}>
            {Object.entries(kpiData.negativeReasonsBreakdown).map(([reason, count]) => (
              <div
                key={reason}
                style={{
                  background: '#f8fafc',
                  borderRadius: '8px',
                  padding: '10px 12px',
                  border: '1px solid #e2e8f0',
                }}
              >
                <span style={{ fontSize: '11px', color: '#64748b', display: 'block' }}>
                  {NEGATIVE_REASON_LABELS[reason] || reason}
                </span>
                <span style={{ fontSize: '16px', fontWeight: 800, color: '#0f172a', display: 'block', marginTop: '2px' }}>
                  {count} <span style={{ fontSize: '11px', color: '#94a3b8' }}>{__t('delivery_reps.van_routes_kpi_admin_tab.s51', __t('delivery_reps.van_routes_kpi_admin_tab.s51', "زيارة"))}</span>
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Filters: rep / status / trip / customer — Single Horizontal Row */}
      <div
        style={{
          background: '#ffffff',
          borderRadius: '12px',
          padding: '10px 14px',
          border: '1px solid #e2e8f0',
          display: 'flex',
          gap: '8px',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
        }}
      >
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center', flex: '1 1 520px', minWidth: 0 }}>
          <select aria-label="تصفية حسب المندوب" value={repFilter} onChange={(e) => setRepFilter(e.target.value)} style={filterSelectStyle}>
            <option value="">كل المناديب</option>
            {repOptions.map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
          <select
            aria-label="تصفية حسب حالة الزيارة"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as 'all' | 'positive' | 'negative')}
            style={{ ...filterSelectStyle, width: '145px' }}
          >
            <option value="all">كل الحالات</option>
            <option value="positive">إيجابية (تم البيع)</option>
            <option value="negative">سلبية (لم يشترِ)</option>
          </select>
          <select aria-label="تصفية حسب الرحلة" value={tripFilter} onChange={(e) => setTripFilter(e.target.value)} style={{ ...filterSelectStyle, width: '135px' }}>
            <option value="">كل الرحلات</option>
            {tripOptions.map((tripId) => (
              <option key={String(tripId)} value={String(tripId)}>
                رحلة #{String(tripId)}
              </option>
            ))}
          </select>
          <input
            value={customerFilter}
            onChange={(e) => setCustomerFilter(e.target.value)}
            placeholder="بحث باسم العميل..."
            style={{
              height: '34px',
              border: '1px solid #cbd5e1',
              borderRadius: '8px',
              padding: '0 10px',
              fontSize: '12.5px',
              color: '#0f172a',
              background: '#ffffff',
              boxSizing: 'border-box',
              flex: '1 1 180px',
              minWidth: '160px',
              maxWidth: '280px',
              width: 'auto',
            }}
          />
        </div>
        <span className="van-hub-num" style={{ fontSize: '12px', color: '#475569', fontWeight: 700, whiteSpace: 'nowrap', flexShrink: 0 }}>
          المعروض {visibleVisits.length} من {fieldVisits.length} زيارة
        </span>
      </div>

      {/* Route line over visit/sale GPS instants, in time order */}
      {routeMapPoints.length > 0 && (
        <div style={{ background: '#ffffff', borderRadius: '12px', padding: '14px 18px', border: '1px solid #e2e8f0' }}>
          <h4 style={{ margin: '0 0 4px', fontSize: '13px', fontWeight: 800, color: '#0f172a' }}>
            خط سير النقاط المسجلة ({routePoints.length} نقطة بالترتيب الزمني)
          </h4>
          <p style={{ margin: '0 0 8px', fontSize: 11.5, color: '#64748b' }}>
            الخط بيوصل لحظات الزيارة والبيع المسجلة بالترتيب — اضغط على أي نقطة مرقمة لتحديدها.
            {mapsRouteUrl ? (
              <>
                {' '}
                <a href={mapsRouteUrl} target="_blank" rel="noreferrer">
                  فتح المسار على خرائط جوجل
                </a>
              </>
            ) : null}
          </p>
          <VanOsmMap
            points={routeMapPoints}
            activeIndex={focusedPointIdx !== null && focusedPointIdx < routeMapPoints.length ? focusedPointIdx : routeMapPoints.length - 1}
            onSelectPoint={(idx) => setFocusedPointIdx(idx)}
            height={340}
            title="خريطة خط السير"
          />
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 8 }}>
            {routePoints.map((v, i) => {
              const isSelected = (focusedPointIdx ?? routePoints.length - 1) === i;
              return (
                <button
                  key={v.id ?? i}
                  type="button"
                  onClick={() => setFocusedPointIdx(i)}
                  style={{
                    fontSize: 11,
                    background: isSelected ? '#170e5e' : '#f1f5f9',
                    color: isSelected ? '#ffffff' : '#0f172a',
                    border: isSelected ? '1px solid #170e5e' : '1px solid #e2e8f0',
                    borderRadius: 6,
                    padding: '3px 8px',
                    fontWeight: 700,
                    cursor: 'pointer',
                  }}
                >
                  {i + 1}. {v.customerName || 'عميل'} · {formatVanTime(v.visitedAt)}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Visits Table */}
      <div
        style={{
          background: '#ffffff',
          borderRadius: '12px',
          border: '1px solid #e2e8f0',
          overflowX: 'auto',
          boxShadow: '0 1px 3px rgba(0,0,0,0.02)',
        }}
      >
        {isVisitsLoading ? (
          <div style={{ padding: '50px', textAlign: 'center', color: '#94a3b8' }}>{__t('delivery_reps.van_routes_kpi_admin_tab.s52', __t('delivery_reps.van_routes_kpi_admin_tab.s52', "جاري تحميل الزيارات..."))}</div>
        ) : visibleVisits.length === 0 ? (
          <div style={{ padding: '50px', textAlign: 'center', color: '#64748b', fontSize: '13px' }}>
            {__t('delivery_reps.van_routes_kpi_admin_tab.s53', __t('delivery_reps.van_routes_kpi_admin_tab.s53', "لا توجد زيارات ميدانية مسجلة خلال الفترة المحددة."))}
          </div>
        ) : (
          <table style={{ width: '100%', minWidth: 860, borderCollapse: 'collapse', textAlign: 'right', fontSize: '12px' }}>
            <thead>
              <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', color: '#475569' }}>
                <th style={{ padding: '10px 14px', fontWeight: 700 }}>{__t('delivery_reps.van_routes_kpi_admin_tab.s54', __t('delivery_reps.van_routes_kpi_admin_tab.s54', "المحل / العميل"))}</th>
                <th style={{ padding: '10px 14px', fontWeight: 700 }}>{__t('delivery_reps.van_routes_kpi_admin_tab.s55', __t('delivery_reps.van_routes_kpi_admin_tab.s55', "خط السير"))}</th>
                <th style={{ padding: '10px 14px', fontWeight: 700 }}>{__t('delivery_reps.van_routes_kpi_admin_tab.s56', __t('delivery_reps.van_routes_kpi_admin_tab.s56', "المندوب"))}</th>
                <th style={{ padding: '10px 14px', fontWeight: 700, textAlign: 'center' }}>{__t('delivery_reps.van_routes_kpi_admin_tab.s57', __t('delivery_reps.van_routes_kpi_admin_tab.s57', "النتيجة"))}</th>
                <th style={{ padding: '10px 14px', fontWeight: 700 }}>{__t('delivery_reps.van_routes_kpi_admin_tab.s58', __t('delivery_reps.van_routes_kpi_admin_tab.s58', "السبب / الفاتورة"))}</th>
                <th style={{ padding: '10px 14px', fontWeight: 700, textAlign: 'center' }}>{__t('delivery_reps.van_routes_kpi_admin_tab.s59', __t('delivery_reps.van_routes_kpi_admin_tab.s59', "النطاق الجغرافي (Geofence)"))}</th>
                <th style={{ padding: '10px 14px', fontWeight: 700 }}>{__t('delivery_reps.van_routes_kpi_admin_tab.s60', __t('delivery_reps.van_routes_kpi_admin_tab.s60', "تاريخ التأجيل"))}</th>
                <th style={{ padding: '10px 14px', fontWeight: 700 }}>{__t('delivery_reps.van_routes_kpi_admin_tab.s61', __t('delivery_reps.van_routes_kpi_admin_tab.s61', "توقيت الزيارة"))}</th>
              </tr>
            </thead>
            <tbody>
              {visibleVisits.map((v) => (
                <tr key={v.id} style={{ borderBottom: '1px solid #f1f5f9' }}>
                  <td style={{ padding: '10px 14px' }}>
                    <div style={{ fontWeight: 800, color: '#0f172a' }}>{v.customerName}</div>
                    <div style={{ fontSize: '11px', color: '#64748b' }}>{v.customerPhone || __t('delivery_reps.van_routes_kpi_admin_tab.s62', __t('delivery_reps.van_routes_kpi_admin_tab.s62', "بدون هاتف"))}</div>
                  </td>
                  <td style={{ padding: '10px 14px', color: '#334155' }}>
                    {v.route || __t('delivery_reps.van_routes_kpi_admin_tab.s63', __t('delivery_reps.van_routes_kpi_admin_tab.s63', "عام"))}
                  </td>
                  <td style={{ padding: '10px 14px', fontWeight: 600, color: '#0f172a' }}>
                    {v.repName}
                  </td>
                  <td style={{ padding: '10px 14px', textAlign: 'center' }}>
                    <span
                      style={{
                        fontSize: '11px',
                        fontWeight: 700,
                        padding: '2px 8px',
                        borderRadius: '10px',
                        background: v.visitType === 'positive' ? '#dcfce7' : '#fee2e2',
                        color: v.visitType === 'positive' ? '#15803d' : '#b91c1c',
                      }}
                    >
                      {v.visitType === 'positive' ? __t('delivery_reps.van_routes_kpi_admin_tab.s64', __t('delivery_reps.van_routes_kpi_admin_tab.s64', "إيجابية (تم البيع)")) : __t('delivery_reps.van_routes_kpi_admin_tab.s65', __t('delivery_reps.van_routes_kpi_admin_tab.s65', "سلبية (لم يشترِ)"))}
                    </span>
                  </td>
                  <td style={{ padding: '10px 14px' }}>
                    {v.visitType === 'positive' ? (
                      <span style={{ color: '#15803d', fontWeight: 700 }}>{__t('delivery_reps.van_routes_kpi_admin_tab.s66', __t('delivery_reps.van_routes_kpi_admin_tab.s66', "فاتورة #"))}{v.saleDocNo || __t('delivery_reps.van_routes_kpi_admin_tab.s67', __t('delivery_reps.van_routes_kpi_admin_tab.s67', "مكتملة"))}</span>
                    ) : (
                      <span style={{ color: '#b91c1c' }}>
                        {NEGATIVE_REASON_LABELS[v.negativeReason] || v.negativeReason || __t('delivery_reps.van_routes_kpi_admin_tab.s68', __t('delivery_reps.van_routes_kpi_admin_tab.s68', "بدون سبب"))}
                      </span>
                    )}
                    {v.notes && <div style={{ fontSize: '11px', color: '#64748b' }}>{v.notes}</div>}
                  </td>
                  <td style={{ padding: '10px 14px', textAlign: 'center' }}>
                    <div style={{ display: 'inline-flex', flexDirection: 'column', gap: '3px', alignItems: 'center' }}>
                      {v.geofenceStatus === 'within_range' ? (
                        <span
                          style={{
                            fontSize: '10.5px',
                            fontWeight: 700,
                            padding: '2px 7px',
                            borderRadius: '6px',
                            backgroundColor: '#dcfce7',
                            color: '#15803d',
                            border: '1px solid #bbf7d0',
                          }}
                        >
                          {__t('delivery_reps.van_routes_kpi_admin_tab.s69', __t('delivery_reps.van_routes_kpi_admin_tab.s69', "ضمن النطاق ("))}{v.distanceMeters}{__t('delivery_reps.van_routes_kpi_admin_tab.s70', __t('delivery_reps.van_routes_kpi_admin_tab.s70', "م)"))}
                        </span>
                      ) : v.geofenceStatus === 'out_of_range' ? (
                        <span
                          style={{
                            fontSize: '10.5px',
                            fontWeight: 700,
                            padding: '2px 7px',
                            borderRadius: '6px',
                            backgroundColor: '#fee2e2',
                            color: '#b91c1c',
                            border: '1px solid #fecaca',
                          }}
                        >
                          {__t('delivery_reps.van_routes_kpi_admin_tab.s71', __t('delivery_reps.van_routes_kpi_admin_tab.s71', "خارج النطاق ("))}{v.distanceMeters}{__t('delivery_reps.van_routes_kpi_admin_tab.s72', __t('delivery_reps.van_routes_kpi_admin_tab.s72', "م)"))}
                        </span>
                      ) : v.gpsLat && v.gpsLng ? (
                        <span style={{ fontSize: '10px', color: '#64748b' }}>{__t('delivery_reps.van_routes_kpi_admin_tab.s73', __t('delivery_reps.van_routes_kpi_admin_tab.s73', "مسجل GPS (بدون إحداثيات محل)"))}</span>
                      ) : (
                        <span style={{ fontSize: '10.5px', color: '#94a3b8' }}>—</span>
                      )}
                      {v.gpsLat && v.gpsLng && (
                        <a
                          href={`https://www.google.com/maps?q=${v.gpsLat},${v.gpsLng}`}
                          target="_blank"
                          rel="noreferrer"
                          style={{ fontSize: '10.5px', color: '#2563eb', fontWeight: 700, textDecoration: 'none' }}
                        >
                          {__t('delivery_reps.van_routes_kpi_admin_tab.s74', __t('delivery_reps.van_routes_kpi_admin_tab.s74', "فتح موقع المندوب"))}
                        </a>
                      )}
                    </div>
                  </td>
                  <td style={{ padding: '10px 14px', fontSize: '11.5px', color: '#475569' }}>
                    {v.postponedToDate ? v.postponedToDate : '—'}
                  </td>
                  <td style={{ padding: '10px 14px', fontSize: '11px', color: '#64748b' }}>
                    {formatVanDateTime(v.visitedAt)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
