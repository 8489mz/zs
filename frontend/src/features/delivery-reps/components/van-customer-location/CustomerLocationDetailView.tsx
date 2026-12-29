import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { systemConfirm, toast } from '@/shared/components/system-alert';
import { MapPinIcon } from '@/shared/components/icons/AppIcons';
import { vanAdminOpsApi } from '../../api/van-sales/van-sales-admin-ops';
import { formatVanDateTime } from '../../utils/van-clock';

const SOURCE_LABELS: Record<string, string> = {
  visit: 'بداية زيارة',
  store_visit: 'تسجيل وصول محل',
  field_visit: 'زيارة ميدانية',
  sale: 'فاتورة بيع',
  collection: 'تحصيل',
  gps_learned: 'متعلم من GPS',
  manual: 'مدخل يدويًا من الإدارة',
};

const filterControlStyle: React.CSSProperties = {
  width: '150px',
  height: '34px',
  border: '1px solid #cbd5e1',
  borderRadius: '8px',
  padding: '0 10px',
  fontSize: '12px',
  color: '#0f172a',
  background: '#ffffff',
  boxSizing: 'border-box',
};

export function CustomerLocationDetailView({
  customerId,
  onBack,
}: {
  customerId: number;
  onBack: () => void;
}) {
  const [dateFilter, setDateFilter] = useState('');
  const [tripFilter, setTripFilter] = useState('');
  const [repFilter, setRepFilter] = useState('');
  const qc = useQueryClient();

  const q = useQuery({
    queryKey: ['van-customer-location', customerId],
    queryFn: () => vanAdminOpsApi.getCustomerLocation(customerId),
  });

  const reset = useMutation({
    mutationFn: () => vanAdminOpsApi.resetCustomerLocation(customerId),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['van-customer-location', customerId] });
      qc.invalidateQueries({ queryKey: ['van-customer-location-search'] });
      toast.success('تم تصفير المكان المتعلم، التعلم هيبدأ من جديد');
    },
    onError: (e: Error) => toast.error(e.message || 'حدث خطأ'),
  });

  const d = q.data;
  const observations = useMemo(() => d?.observations || [], [d]);

  const repOptions = useMemo(() => {
    const map = new Map<string, string>();
    observations.forEach((o) => {
      if (o.repId != null) map.set(String(o.repId), o.repName || `مندوب #${o.repId}`);
    });
    return Array.from(map.entries());
  }, [observations]);

  const tripOptions = useMemo(
    () => Array.from(new Set(observations.map((o) => o.tripId).filter((x): x is number => x != null))),
    [observations],
  );

  const filtered = observations.filter((o) => {
    if (dateFilter && !o.observedAt.startsWith(dateFilter)) return false;
    if (tripFilter && String(o.tripId ?? '') !== tripFilter) return false;
    if (repFilter && String(o.repId ?? '') !== repFilter) return false;
    return true;
  });

  const groupedByDay = useMemo(() => {
    const groups = new Map<string, typeof filtered>();
    filtered.forEach((o) => {
      const day = o.observedAt.slice(0, 10);
      const list = groups.get(day) || [];
      list.push(o);
      groups.set(day, list);
    });
    return Array.from(groups.entries());
  }, [filtered]);

  if (q.isLoading) {
    return <p style={{ padding: '24px', textAlign: 'center', color: '#64748b' }}>جاري التحميل…</p>;
  }
  if (q.isError || !d) {
    return <p style={{ padding: '24px', textAlign: 'center', color: '#dc2626' }}>تعذر جلب مكان العميل</p>;
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '12px', marginTop: '12px', fontSize: '13px' }}>
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: '10px',
          background: '#f8fafc',
          border: '1px solid #e2e8f0',
          borderRadius: '10px',
          padding: '12px 14px',
        }}
      >
        <div>
          <div style={{ fontWeight: 800, fontSize: '14px', color: '#0f172a' }}>
            {d.customerName || `عميل #${d.customerId}`}
          </div>
          {d.confirmedLat != null && d.confirmedLng != null ? (
            <div style={{ marginTop: '4px', fontSize: '12.5px', color: '#15803d', fontWeight: 600 }}>
              المكان المؤكد: <span dir="ltr">{d.confirmedLat.toFixed(6)}, {d.confirmedLng.toFixed(6)}</span> (
              {SOURCE_LABELS[d.source || ''] || d.source || 'مصدر غير معروف'}){' '}
              <a
                href={`https://www.google.com/maps?q=${d.confirmedLat},${d.confirmedLng}`}
                target="_blank"
                rel="noreferrer"
                style={{ color: '#1d4ed8', fontWeight: 700, textDecoration: 'none', marginInlineStart: '6px' }}
              >
                فتح على الخريطة ↗
              </a>
            </div>
          ) : (
            <div style={{ marginTop: '4px', fontSize: '12px', color: '#92400e', fontWeight: 600 }}>
              لا يوجد موقع مؤكد لهذا العميل بعد — يتطلب التثبيت عدة زيارات متطابقة عبر أيام مختلفة.
            </div>
          )}
          <div style={{ marginTop: '3px', fontSize: '11.5px', color: '#64748b' }}>
            كل النقاط المرصودة: {d.observationCount}
            {filtered.length !== observations.length ? ` · المعروض بعد الفلترة: ${filtered.length}` : ''}
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <button
            type="button"
            onClick={onBack}
            style={{
              height: '34px',
              background: '#ffffff',
              border: '1px solid #cbd5e1',
              borderRadius: '8px',
              padding: '0 14px',
              fontSize: '12.5px',
              fontWeight: 700,
              color: '#1e293b',
              cursor: 'pointer',
            }}
          >
            العودة لقائمة العملاء
          </button>
          <button
            type="button"
            disabled={reset.isPending}
            onClick={async () => {
              if (
                await systemConfirm({
                  title: 'تصفير مكان العميل',
                  message: 'هيتمسح المكان المتعلم وكل النقاط، والتعلم يبدأ من جديد. متأكد؟',
                  confirmText: 'تصفير',
                  cancelText: 'إلغاء',
                  variant: 'danger',
                })
              ) {
                reset.mutate();
              }
            }}
            style={{
              height: '34px',
              background: '#ffffff',
              color: '#dc2626',
              border: '1px solid #fecaca',
              borderRadius: '8px',
              padding: '0 14px',
              fontSize: '12.5px',
              fontWeight: 700,
              cursor: 'pointer',
            }}
          >
            تصفير المكان المتعلم
          </button>
        </div>
      </div>

      {/* Horizontal Filter Bar */}
      <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap', alignItems: 'center' }}>
        <input
          type="date"
          aria-label="تصفية باليوم"
          value={dateFilter}
          onChange={(e) => setDateFilter(e.target.value)}
          style={filterControlStyle}
        />
        <select
          aria-label="تصفية بالرحلة"
          value={tripFilter}
          onChange={(e) => setTripFilter(e.target.value)}
          style={filterControlStyle}
        >
          <option value="">كل الرحلات</option>
          {tripOptions.map((tripId) => (
            <option key={tripId} value={tripId}>
              رحلة #{tripId}
            </option>
          ))}
        </select>
        <select
          aria-label="تصفية بالمندوب"
          value={repFilter}
          onChange={(e) => setRepFilter(e.target.value)}
          style={filterControlStyle}
        >
          <option value="">كل المناديب</option>
          {repOptions.map(([id, name]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
      </div>

      {/* Observations Grouped by Day */}
      {groupedByDay.length === 0 ? (
        <div style={{ padding: '24px', textAlign: 'center', color: '#64748b', fontSize: '12.5px' }}>
          لا توجد نقاط رصد مطابقة للفلاتر المحددة.
        </div>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
          {groupedByDay.map(([day, points]) => (
            <div key={day} style={{ border: '1px solid #e2e8f0', borderRadius: '10px', overflow: 'hidden' }}>
              <div style={{ padding: '7px 12px', background: '#f8fafc', borderBottom: '1px solid #e2e8f0', fontWeight: 800, fontSize: '12px', color: '#170e5e' }}>
                {day} · {points.length} نقطة
              </div>
              <div style={{ display: 'flex', flexDirection: 'column' }}>
                {points.map((o) => (
                  <div
                    key={o.id}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      flexWrap: 'wrap',
                      gap: '8px',
                      padding: '8px 12px',
                      borderBottom: '1px solid #f1f5f9',
                      fontSize: '12px',
                      color: '#334155',
                    }}
                  >
                    <div>
                      <strong>{SOURCE_LABELS[o.source] || o.source}</strong>
                      {o.repName ? ` · ${o.repName}` : ''}
                      {o.tripId != null ? ` · رحلة #${o.tripId}` : ''}
                      {o.saleId != null ? ` · فاتورة #${o.saleId}` : ''} ·{' '}
                      <span style={{ color: '#64748b' }}>{formatVanDateTime(o.observedAt)}</span>
                    </div>
                    <a
                      href={`https://www.google.com/maps?q=${o.lat},${o.lng}`}
                      target="_blank"
                      rel="noreferrer"
                      title={`${o.lat.toFixed(6)}, ${o.lng.toFixed(6)}`}
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '4px',
                        padding: '2px 8px',
                        borderRadius: '999px',
                        background: '#eff6ff',
                        color: '#1d4ed8',
                        border: '1px solid #bfdbfe',
                        fontSize: '11px',
                        fontWeight: 700,
                        textDecoration: 'none',
                      }}
                    >
                      <MapPinIcon size={11} />
                      خريطة
                    </a>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
