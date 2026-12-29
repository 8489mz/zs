import React, { useMemo, useState } from 'react';
import { CurrencySymbol } from '@/shared/ui/currency-symbol';
import { MapPinIcon } from '@/shared/components/icons/AppIcons';
import { formatVanTime, formatVisitDurationAr } from '../utils/van-clock';
import { formatGpsMissingReasonAr } from '../utils/van-gps-cache';
import type { TripAdminDetails } from '../api/van-sales/van-sales-types-c';

type TripVisit = NonNullable<TripAdminDetails['visits']>[number];
type VisitFilter = 'all' | 'with_sale' | 'no_sale';

/**
 * Store visits tab pane inside the supervisor trip detail modal.
 * Includes quick sale filter (الكل / بها بيع / بدون بيع) and compact
 * GPS/map badges instead of repeating long raw coordinate text on every row.
 */
export const VanTripVisitsSection: React.FC<{
  visits: TripVisit[];
  vanTimezone?: string;
}> = ({ visits, vanTimezone }) => {
  const [filter, setFilter] = useState<VisitFilter>('all');

  const counts = useMemo(() => {
    const withSale = visits.filter((v) => v.hasSale).length;
    return {
      all: visits.length,
      withSale,
      noSale: visits.length - withSale,
    };
  }, [visits]);

  const visibleVisits = useMemo(() => {
    if (filter === 'with_sale') return visits.filter((v) => v.hasSale);
    if (filter === 'no_sale') return visits.filter((v) => !v.hasSale);
    return visits;
  }, [visits, filter]);

  const filterButtons: Array<{ key: VisitFilter; label: string; count: number }> = [
    { key: 'all', label: 'الكل', count: counts.all },
    { key: 'with_sale', label: 'بها بيع', count: counts.withSale },
    { key: 'no_sale', label: 'بدون بيع', count: counts.noSale },
  ];

  return (
    <div style={{ border: '1px solid #e2e8f0', borderRadius: '10px', overflow: 'hidden', background: '#ffffff' }}>
      <div
        style={{
          padding: '8px 12px',
          background: '#f8fafc',
          borderBottom: '1px solid #e2e8f0',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: '8px',
        }}
      >
        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '4px' }}>
          {filterButtons.map((btn) => {
            const active = filter === btn.key;
            return (
              <button
                key={btn.key}
                type="button"
                onClick={() => setFilter(btn.key)}
                style={{
                  height: '28px',
                  padding: '0 10px',
                  borderRadius: '7px',
                  border: active ? '1px solid #170e5e' : '1px solid #cbd5e1',
                  background: active ? '#170e5e' : '#ffffff',
                  color: active ? '#ffffff' : '#334155',
                  fontSize: '12px',
                  fontWeight: 600,
                  cursor: 'pointer',
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: '5px',
                  whiteSpace: 'nowrap',
                  transition: 'none',
                }}
              >
                <span>{btn.label}</span>
                <span
                  className="van-hub-num"
                  style={{
                    fontSize: '11px',
                    fontWeight: 700,
                    padding: '0 5px',
                    borderRadius: '999px',
                    background: active ? 'rgba(255,255,255,0.22)' : '#f1f5f9',
                    color: active ? '#ffffff' : '#475569',
                  }}
                >
                  {btn.count}
                </span>
              </button>
            );
          })}
        </div>
        <span style={{ fontSize: '11px', color: '#64748b' }}>وقت الوصول والمدة بتوقيت الشركة</span>
      </div>

      <div
        className="thin-scrollbar"
        style={{
          height: '335px',
          minHeight: '335px',
          maxHeight: '335px',
          overflowY: 'auto',
          boxSizing: 'border-box',
        }}
      >
        {visibleVisits.length === 0 ? (
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              height: '100%',
              minHeight: '335px',
              color: '#64748b',
              fontSize: '12.5px',
              fontWeight: 600,
            }}
          >
            {visits.length === 0 ? 'لا توجد زيارات محطات مسجلة على هذه الرحلة بعد.' : 'لا توجد زيارات مطابقة لهذا الفلتر.'}
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column' }}>
            {visibleVisits.map((v) => {
              const gpsBadge =
                v.gpsReason === 'rep_gps_missing'
                  ? {
                      text: 'بدون GPS',
                      title: `بدون GPS من التليفون${v.gpsMissingReason ? ` (${formatGpsMissingReasonAr(v.gpsMissingReason)})` : ''}`,
                      bg: '#fee2e2',
                      color: '#b91c1c',
                      border: '#fecaca',
                    }
                  : v.gpsReason === 'shop_unmapped'
                    ? {
                        text: 'قيد التعلّم',
                        title: 'تم تسجيل GPS المندوب — موقع المحل قيد التعلّم',
                        bg: '#fef3c7',
                        color: '#92400e',
                        border: '#fcd34d',
                      }
                    : {
                        text:
                          v.geofenceDistanceMeters != null
                            ? `داخل النطاق (${Math.round(v.geofenceDistanceMeters)}م)`
                            : 'داخل النطاق',
                        title: 'داخل النطاق الجغرافي للمحل',
                        bg: '#dcfce7',
                        color: '#15803d',
                        border: '#bbf7d0',
                      };

              return (
                <div
                  key={v.id}
                  style={{
                    padding: '9px 14px',
                    borderBottom: '1px solid #f1f5f9',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: '10px',
                    flexWrap: 'wrap',
                    fontSize: '12px',
                  }}
                >
                  <div style={{ minWidth: 0, flex: '1 1 260px' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                      <strong style={{ color: '#0f172a', fontSize: '12.5px' }}>
                        {v.customerName || `عميل #${v.customerId}`}
                      </strong>
                      <span
                        title={gpsBadge.title}
                        style={{
                          fontSize: '10.5px',
                          fontWeight: 700,
                          padding: '1px 7px',
                          borderRadius: '999px',
                          background: gpsBadge.bg,
                          color: gpsBadge.color,
                          border: `1px solid ${gpsBadge.border}`,
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {gpsBadge.text}
                      </span>
                      {v.checkInLat != null && v.checkInLng != null && (
                        <a
                          href={`https://www.google.com/maps?q=${v.checkInLat},${v.checkInLng}`}
                          target="_blank"
                          rel="noreferrer"
                          title={`عرض الموقع على الخريطة (${Number(v.checkInLat).toFixed(5)}, ${Number(v.checkInLng).toFixed(5)})`}
                          aria-label={`خريطة زيارة ${v.customerName || v.customerId}`}
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: '3px',
                            fontSize: '10.5px',
                            fontWeight: 700,
                            padding: '1px 7px',
                            borderRadius: '999px',
                            background: '#eff6ff',
                            color: '#1d4ed8',
                            border: '1px solid #bfdbfe',
                            textDecoration: 'none',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          <MapPinIcon size={11} />
                          خريطة
                        </a>
                      )}
                    </div>
                    <div className="van-hub-num" style={{ color: '#64748b', fontSize: '11px', marginTop: '3px' }}>
                      وصول {formatVanTime(v.checkInAt, vanTimezone)}
                      {v.checkOutAt
                        ? ` — مغادرة ${formatVanTime(v.checkOutAt, vanTimezone)}`
                        : ' — متواجد لدى العميل حالياً'}
                      {' • '}المدة{' '}
                      {formatVisitDurationAr(v.dwellTimeSeconds, v.dwellKnown !== false, v.isStillOpen)}
                    </div>
                  </div>

                  <div style={{ textAlign: 'end', flexShrink: 0 }}>
                    {v.hasSale ? (
                      <span
                        className="van-hub-num"
                        style={{
                          display: 'inline-block',
                          padding: '2px 9px',
                          borderRadius: '999px',
                          background: '#dcfce7',
                          color: '#15803d',
                          border: '1px solid #bbf7d0',
                          fontWeight: 800,
                          fontSize: '11.5px',
                        }}
                      >
                        بيع {Number(v.saleAmount || 0).toFixed(2)} <CurrencySymbol />
                      </span>
                    ) : (
                      <span
                        style={{
                          display: 'inline-block',
                          padding: '2px 9px',
                          borderRadius: '999px',
                          background: '#fef2f2',
                          color: '#b91c1c',
                          border: '1px solid #fecaca',
                          fontWeight: 700,
                          fontSize: '11.5px',
                        }}
                      >
                        بدون بيع{v.noSaleReason ? ` — ${v.noSaleReason}` : ''}
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
};
