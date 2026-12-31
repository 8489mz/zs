import { Fragment, useState } from 'react';
import { CurrencySymbol } from '@/shared/ui/currency-symbol';
import { MapPinIcon } from '@/shared/components/icons/AppIcons';
import { formatVanDateTime, formatVanTime } from '../../utils/van-clock';
import type { TripAdminDetails } from '../../api/van-sales.api';
import { normalizeReclassifiableChannel } from '../VanReclassifyCollectionModal';

interface VanTripSalesTabPaneProps {
  sales: TripAdminDetails['sales'];
  vanTimezone?: string;
  formatPaymentMethod: (s: { paymentMethod: string }) => string;
  onOpenMaps: (lat: number, lng: number) => void;
  canReclassifySales?: boolean;
  onReclassifySale?: (sale: TripAdminDetails['sales'][number], currentChannel: string) => void;
}

export function VanTripSalesTabPane({
  sales,
  vanTimezone,
  formatPaymentMethod,
  onOpenMaps,
  canReclassifySales = false,
  onReclassifySale,
}: VanTripSalesTabPaneProps) {
  const [expandedSaleId, setExpandedSaleId] = useState<number | null>(null);

  return (
    <div style={{ border: '1px solid #e2e8f0', borderRadius: '10px', overflow: 'hidden', background: '#ffffff' }}>
      <div
        className="thin-scrollbar"
        style={{
          height: '335px',
          minHeight: '335px',
          maxHeight: '335px',
          overflowY: 'auto',
          overflowX: 'auto',
          boxSizing: 'border-box',
        }}
      >
        {sales.length === 0 ? (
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
            لم يتم تسجيل فواتير مبيعات ميدانية في هذه الرحلة.
          </div>
        ) : (
          <table style={{ width: '100%', minWidth: 680, borderCollapse: 'collapse', textAlign: 'right', fontSize: '12px' }}>
            <thead>
              <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', color: '#475569' }}>
                <th style={{ padding: '9px 12px', fontWeight: 700 }}>رقم الفاتورة</th>
                <th style={{ padding: '9px 12px', fontWeight: 700 }}>العميل</th>
                <th style={{ padding: '9px 12px', fontWeight: 700, textAlign: 'center' }}>طريقة الدفع</th>
                <th style={{ padding: '9px 12px', fontWeight: 700, textAlign: 'center' }}>القيمة</th>
                <th style={{ padding: '9px 12px', fontWeight: 700 }}>الوقت</th>
                <th style={{ padding: '9px 12px', fontWeight: 700, textAlign: 'center' }}>موقع GPS</th>
              </tr>
            </thead>
            <tbody>
              {sales.map((s) => (
                <Fragment key={s.id}>
                  <tr
                    style={{ borderBottom: '1px solid #f1f5f9', cursor: 'pointer' }}
                    onClick={() => setExpandedSaleId(expandedSaleId === s.id ? null : s.id)}
                  >
                    <td style={{ padding: '8px 12px', fontFamily: 'monospace', fontWeight: 700, whiteSpace: 'nowrap' }}>
                      {expandedSaleId === s.id ? '▾ ' : '▸ '}
                      {s.docNo}
                    </td>
                    <td style={{ padding: '8px 12px', fontWeight: 600 }}>
                      <div>{s.customerName}</div>
                      {s.isCreditOverridden && (
                        <span
                          style={{
                            fontSize: '10px',
                            backgroundColor: '#fff7ed',
                            color: '#c2410c',
                            border: '1px solid #fed7aa',
                            padding: '1px 5px',
                            borderRadius: '4px',
                            fontWeight: 700,
                            display: 'inline-block',
                            marginTop: '2px',
                          }}
                        >
                          اعتماد استثنائي بالـ PIN: {s.creditOverrideReason || 'موافقة المشرف'}
                        </span>
                      )}
                    </td>
                    <td style={{ padding: '8px 12px', textAlign: 'center' }} onClick={(e) => e.stopPropagation()}>
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap', justifyContent: 'center' }}>
                        <span
                          style={{
                            fontSize: '11px',
                            padding: '2px 8px',
                            borderRadius: '6px',
                            background: s.paymentMethod === 'cash' ? '#dcfce7' : '#eff6ff',
                            color: s.paymentMethod === 'cash' ? '#15803d' : '#1d4ed8',
                            fontWeight: 700,
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {formatPaymentMethod(s)}
                        </span>
                        {canReclassifySales &&
                          onReclassifySale &&
                          s.status !== 'cancelled' &&
                          (() => {
                            const eligibleCh = normalizeReclassifiableChannel(s.paymentMethod, s.paymentChannel);
                            if (!eligibleCh) return null;
                            return (
                              <button
                                type="button"
                                onClick={() => onReclassifySale(s, eligibleCh)}
                                style={{
                                  background: '#ffffff',
                                  color: '#170e5e',
                                  border: '1px solid #cbd5e1',
                                  borderRadius: '6px',
                                  padding: '2px 7px',
                                  fontSize: '10.5px',
                                  fontWeight: 700,
                                  cursor: 'pointer',
                                  whiteSpace: 'nowrap',
                                }}
                              >
                                تغيير القناة
                              </button>
                            );
                          })()}
                      </div>
                    </td>
                    <td className="van-hub-num" style={{ padding: '8px 12px', textAlign: 'center', fontWeight: 800, whiteSpace: 'nowrap' }}>
                      {s.total.toFixed(2)} <CurrencySymbol />
                    </td>
                    <td className="van-hub-num" style={{ padding: '8px 12px', fontSize: '11.5px', color: '#64748b', whiteSpace: 'nowrap' }}>
                      {formatVanTime(s.createdAt, vanTimezone)}
                      {s.receivedAt && (
                        <div style={{ fontSize: '10px', color: '#b45309', fontWeight: 700 }}>
                          وصلت السيرفر: {formatVanDateTime(s.receivedAt, vanTimezone)}
                        </div>
                      )}
                    </td>
                    <td
                      style={{ padding: '8px 12px', textAlign: 'center' }}
                      onClick={(e) => e.stopPropagation()}
                    >
                      {s.deliveryGpsLat && s.deliveryGpsLng ? (
                        <div style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', flexWrap: 'wrap', justifyContent: 'center' }}>
                          <button
                            type="button"
                            title={`${s.deliveryGpsLat.toFixed(5)}, ${s.deliveryGpsLng.toFixed(5)}`}
                            onClick={() => onOpenMaps(s.deliveryGpsLat!, s.deliveryGpsLng!)}
                            style={{
                              display: 'inline-flex',
                              alignItems: 'center',
                              gap: '3px',
                              background: '#eff6ff',
                              color: '#1d4ed8',
                              border: '1px solid #bfdbfe',
                              borderRadius: '999px',
                              padding: '2px 8px',
                              fontSize: '11px',
                              fontWeight: 700,
                              cursor: 'pointer',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            <MapPinIcon size={11} />
                            خريطة
                          </button>
                          {s.geofenceStatus === 'within_range' ? (
                            <span
                              style={{
                                fontSize: '10.5px',
                                fontWeight: 700,
                                color: '#15803d',
                                backgroundColor: '#dcfce7',
                                padding: '1px 6px',
                                borderRadius: '999px',
                                border: '1px solid #bbf7d0',
                                whiteSpace: 'nowrap',
                              }}
                            >
                              ضمن النطاق ({s.distanceMeters}م)
                            </span>
                          ) : s.geofenceStatus === 'out_of_range' ? (
                            <span
                              style={{
                                fontSize: '10.5px',
                                fontWeight: 700,
                                color: '#b91c1c',
                                backgroundColor: '#fee2e2',
                                padding: '1px 6px',
                                borderRadius: '999px',
                                border: '1px solid #fecaca',
                                whiteSpace: 'nowrap',
                              }}
                            >
                              خارج النطاق ({s.distanceMeters}م)
                            </span>
                          ) : null}
                        </div>
                      ) : (
                        <span style={{ fontSize: '11px', color: '#94a3b8' }}>بدون GPS</span>
                      )}
                    </td>
                  </tr>
                  {expandedSaleId === s.id && (
                    <tr style={{ background: '#f8fafc' }}>
                      <td colSpan={6} style={{ padding: '8px 16px' }}>
                        {(s.items || []).length === 0
                          ? 'لا توجد أصناف مسجلة'
                          : (s.items || []).map((item, idx) => (
                              <div
                                key={idx}
                                style={{
                                  display: 'flex',
                                  justifyContent: 'space-between',
                                  padding: '4px 0',
                                  borderBottom: '1px dashed #e2e8f0',
                                  fontSize: '12px',
                                }}
                              >
                                <span style={{ fontWeight: 700 }}>{item.name}</span>
                                <span className="van-hub-num">
                                  {item.qty} × {item.unitPrice.toFixed(2)} = <strong>{item.lineTotal.toFixed(2)}</strong>
                                </span>
                              </div>
                            ))}
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
