import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { MapPinIcon, SearchIcon } from '@/shared/components/icons/AppIcons';
import { vanSalesApi } from '../api/van-sales.api';
import { CustomerLocationDetailView } from './van-customer-location/CustomerLocationDetailView';
import { VanPaginationBar } from './VanPaginationBar';

const PAGE_SIZE = 20;

/**
 * Manager GPS view: organized paginated table of customer GPS learning states
 * with search + filter bar in one horizontal row, plus drill-down observation log.
 */
export function VanCustomerLocationAdminTab() {
  const [search, setSearch] = useState('');
  const [customerId, setCustomerId] = useState<number | null>(null);
  const [gpsFilter, setGpsFilter] = useState<'all' | 'learned' | 'pending'>('all');
  const [page, setPage] = useState(1);

  const searchQ = useQuery({
    queryKey: ['van-customer-location-search', search.trim()],
    queryFn: () => vanSalesApi.getSupervisorCustomerRoutes({ search: search.trim() }),
    enabled: customerId == null,
    staleTime: 15_000,
  });

  const allCustomers = useMemo(() => searchQ.data || [], [searchQ.data]);

  const counts = useMemo(() => {
    const learned = allCustomers.filter((c) => c.gpsLat != null && c.gpsLng != null).length;
    return {
      all: allCustomers.length,
      learned,
      pending: allCustomers.length - learned,
    };
  }, [allCustomers]);

  const filteredCustomers = useMemo(() => {
    return allCustomers.filter((c) => {
      const hasCoords = c.gpsLat != null && c.gpsLng != null;
      if (gpsFilter === 'learned') return hasCoords;
      if (gpsFilter === 'pending') return !hasCoords;
      return true;
    });
  }, [allCustomers, gpsFilter]);

  const totalPages = Math.max(1, Math.ceil(filteredCustomers.length / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const startIdx = (safePage - 1) * PAGE_SIZE;
  const pagedCustomers = filteredCustomers.slice(startIdx, startIdx + PAGE_SIZE);

  return (
    <div
      dir="rtl"
      style={{
        background: '#ffffff',
        border: '1px solid #e2e8f0',
        borderRadius: '12px',
        padding: '16px',
        display: 'flex',
        flexDirection: 'column',
        gap: '12px',
      }}
    >
      <div>
        <h3 style={{ margin: '0 0 4px', fontSize: '15px', fontWeight: 800, color: '#0f172a' }}>
          مواقع العملاء المتعلمة عبر GPS
        </h3>
        <p style={{ color: '#64748b', fontSize: '12.5px', margin: 0 }}>
          ابحث باسم العميل لعرض موقعه المؤكد وسجل نقاط الزيارات والبيع، مع إمكانية إعادة التعيين عند الحاجة. تُسجَّل النقاط عند الزيارة والبيع فقط — لا يوجد تتبع مباشر مستمر للمندوب.
        </p>
      </div>

      {/* Unified Horizontal Search + Filter Bar */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: '10px',
        }}
      >
        <div style={{ position: 'relative', flex: '1 1 260px', maxWidth: '420px', minWidth: '200px' }}>
          <SearchIcon
            size={15}
            style={{
              position: 'absolute',
              right: '10px',
              top: '50%',
              transform: 'translateY(-50%)',
              color: '#94a3b8',
              pointerEvents: 'none',
            }}
          />
          <input
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setCustomerId(null);
              setPage(1);
            }}
            placeholder="ابحث باسم العميل أو الكود أو التليفون"
            style={{
              width: '100%',
              height: '36px',
              border: '1px solid #cbd5e1',
              borderRadius: '8px',
              padding: '0 32px 0 10px',
              fontSize: '12.5px',
              color: '#0f172a',
              boxSizing: 'border-box',
            }}
          />
        </div>

        {customerId == null ? (
          <div style={{ display: 'inline-flex', gap: '4px', background: '#f1f5f9', padding: '3px', borderRadius: '9px' }}>
            {(
              [
                ['all', 'الكل', counts.all],
                ['learned', 'موقع مؤكد', counts.learned],
                ['pending', 'قيد التعلّم', counts.pending],
              ] as const
            ).map(([v, label, count]) => {
              const active = gpsFilter === v;
              return (
                <button
                  key={v}
                  type="button"
                  onClick={() => {
                    setGpsFilter(v);
                    setPage(1);
                  }}
                  style={{
                    height: '30px',
                    padding: '0 12px',
                    borderRadius: '7px',
                    border: active ? '1px solid #170e5e' : '1px solid transparent',
                    fontSize: '12px',
                    fontWeight: 600,
                    cursor: 'pointer',
                    background: active ? '#170e5e' : 'transparent',
                    color: active ? '#ffffff' : '#334155',
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: '6px',
                    whiteSpace: 'nowrap',
                    transition: 'none',
                  }}
                >
                  <span>{label}</span>
                  <span
                    aria-hidden="true"
                    className="van-hub-num"
                    style={{
                      fontSize: '11px',
                      fontWeight: 700,
                      padding: '0 6px',
                      borderRadius: '999px',
                      background: active ? 'rgba(255,255,255,0.22)' : '#e2e8f0',
                      color: active ? '#ffffff' : '#475569',
                    }}
                  >
                    {count}
                  </span>
                </button>
              );
            })}
          </div>
        ) : (
          <button
            type="button"
            onClick={() => {
              setCustomerId(null);
              setSearch('');
            }}
            style={{
              height: '36px',
              background: '#f1f5f9',
              border: '1px solid #cbd5e1',
              borderRadius: '8px',
              padding: '0 14px',
              fontSize: '12.5px',
              fontWeight: 700,
              cursor: 'pointer',
            }}
          >
            عميل تاني
          </button>
        )}
      </div>

      {/* Organized Customers GPS Table */}
      {customerId == null ? (
        <>
          <div style={{ overflowX: 'auto', border: '1px solid #e2e8f0', borderRadius: '10px' }}>
            {searchQ.isLoading ? (
              <div style={{ padding: '40px', textAlign: 'center', color: '#64748b', fontSize: '13px' }}>
                جاري تحميل مواقع العملاء…
              </div>
            ) : filteredCustomers.length === 0 ? (
              <div style={{ padding: '40px', textAlign: 'center', color: '#64748b', fontSize: '13px' }}>
                لا يوجد عملاء مطابقون للبحث أو الفلتر المحدد.
              </div>
            ) : (
              <table style={{ width: '100%', minWidth: 680, borderCollapse: 'collapse', textAlign: 'right', fontSize: '12.5px' }}>
                <thead>
                  <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', color: '#475569' }}>
                    <th style={{ padding: '9px 14px', fontWeight: 700 }}>اسم العميل</th>
                    <th style={{ padding: '9px 12px', fontWeight: 700, width: '110px' }}>الكود</th>
                    <th style={{ padding: '9px 12px', fontWeight: 700, width: '210px' }}>العربية / المندوب</th>
                    <th style={{ padding: '9px 12px', fontWeight: 700, textAlign: 'center', width: '165px' }}>حالة الموقع</th>
                    <th style={{ padding: '9px 14px', fontWeight: 700, textAlign: 'center', width: '170px' }}>إجراء / الخريطة</th>
                  </tr>
                </thead>
                <tbody>
                  {pagedCustomers.map((c) => {
                    const hasCoords = c.gpsLat != null && c.gpsLng != null;
                    const obsCount = Number(c.gpsObservationCount || 0);
                    const repDisplay =
                      c.assignedRepNames && c.assignedRepNames.length > 0
                        ? c.assignedRepNames.join('، ')
                        : c.assignedRepName || '';

                    return (
                      <tr key={c.customerId} style={{ borderBottom: '1px solid #f1f5f9' }}>
                        <td style={{ padding: '9px 14px' }}>
                          <button
                            type="button"
                            onClick={() => setCustomerId(Number(c.customerId))}
                            style={{
                              background: 'none',
                              border: 'none',
                              padding: 0,
                              cursor: 'pointer',
                              textAlign: 'right',
                              fontWeight: 800,
                              fontSize: '13px',
                              color: '#0f172a',
                            }}
                          >
                            {c.customerName}
                          </button>
                          {c.customerPhone ? (
                            <div style={{ fontSize: '11px', color: '#64748b', direction: 'ltr', textAlign: 'right' }}>
                              {c.customerPhone}
                            </div>
                          ) : null}
                        </td>
                        <td className="van-hub-num" style={{ padding: '9px 12px', fontFamily: 'monospace', color: '#475569' }}>
                          {c.customerCode || c.customerId}
                        </td>
                        <td style={{ padding: '9px 12px', color: '#334155' }}>
                          <div style={{ fontWeight: 600 }}>{c.route || '—'}</div>
                          {repDisplay ? <div style={{ fontSize: '11px', color: '#64748b' }}>{repDisplay}</div> : null}
                        </td>
                        <td style={{ padding: '9px 12px', textAlign: 'center' }}>
                          {hasCoords ? (
                            <span
                              style={{
                                display: 'inline-block',
                                padding: '2px 9px',
                                borderRadius: '999px',
                                fontSize: '11.5px',
                                fontWeight: 700,
                                background: '#dcfce7',
                                color: '#15803d',
                                border: '1px solid #bbf7d0',
                                whiteSpace: 'nowrap',
                              }}
                            >
                              {c.gpsLocationSource === 'manual' ? 'موقع محدد' : 'موقع مؤكد'}
                            </span>
                          ) : (
                            <span
                              style={{
                                display: 'inline-block',
                                padding: '2px 9px',
                                borderRadius: '999px',
                                fontSize: '11.5px',
                                fontWeight: 700,
                                background: obsCount > 0 ? '#fef3c7' : '#f1f5f9',
                                color: obsCount > 0 ? '#92400e' : '#475569',
                                border: `1px solid ${obsCount > 0 ? '#fcd34d' : '#cbd5e1'}`,
                                whiteSpace: 'nowrap',
                              }}
                            >
                              {obsCount > 0 ? `قيد التعلّم (${obsCount} نقطة)` : 'قيد التعلّم'}
                            </span>
                          )}
                        </td>
                        <td style={{ padding: '9px 14px', textAlign: 'center' }}>
                          <div style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', justifyContent: 'center' }}>
                            <button
                              type="button"
                              onClick={() => setCustomerId(Number(c.customerId))}
                              style={{
                                padding: '4px 10px',
                                borderRadius: '7px',
                                border: '1px solid #cbd5e1',
                                background: '#ffffff',
                                color: '#1e293b',
                                fontSize: '11.5px',
                                fontWeight: 700,
                                cursor: 'pointer',
                                whiteSpace: 'nowrap',
                              }}
                            >
                              التفاصيل
                            </button>
                            {hasCoords && (
                              <a
                                href={`https://www.google.com/maps?q=${c.gpsLat},${c.gpsLng}`}
                                target="_blank"
                                rel="noreferrer"
                                style={{
                                  display: 'inline-flex',
                                  alignItems: 'center',
                                  gap: '3px',
                                  padding: '4px 9px',
                                  borderRadius: '7px',
                                  background: '#eff6ff',
                                  color: '#1d4ed8',
                                  border: '1px solid #bfdbfe',
                                  fontSize: '11.5px',
                                  fontWeight: 700,
                                  textDecoration: 'none',
                                  whiteSpace: 'nowrap',
                                }}
                              >
                                <MapPinIcon size={12} />
                                الخريطة
                              </a>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>

          <VanPaginationBar
            page={safePage}
            totalPages={totalPages}
            totalItems={filteredCustomers.length}
            pageSize={PAGE_SIZE}
            itemLabel="عميل"
            onPageChange={setPage}
          />
        </>
      ) : (
        <CustomerLocationDetailView
          customerId={customerId}
          onBack={() => setCustomerId(null)}
        />
      )}
    </div>
  );
}
