import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { systemConfirm, toast } from '@/shared/components/system-alert';
import { vanAdminOpsApi } from '../api/van-sales/van-sales-admin-ops';
import { vanSalesApi } from '../api/van-sales.api';
import { formatVanDateTime } from '../utils/van-clock';

const SOURCE_LABELS: Record<string, string> = {
  visit: 'بداية زيارة',
  store_visit: 'تسجيل وصول محل',
  field_visit: 'زيارة ميدانية',
  sale: 'فاتورة بيع',
  collection: 'تحصيل',
  gps_learned: 'متعلم من GPS',
  manual: 'مدخل يدويًا من الإدارة',
};

/**
 * Manager GPS view: search the customer by name (or code/phone),
 * see the confirmed learned location and EVERY observation point
 * grouped by day, filterable by date / trip / rep. Points are
 * visit/sale instants only — there is no continuous live tracking.
 */
export function VanCustomerLocationAdminTab() {
  const [search, setSearch] = useState('');
  const [customerId, setCustomerId] = useState<number | null>(null);
  const [dateFilter, setDateFilter] = useState('');
  const [tripFilter, setTripFilter] = useState('');
  const [repFilter, setRepFilter] = useState('');
  const [gpsFilter, setGpsFilter] = useState('all');
  const qc = useQueryClient();

  const searchQ = useQuery({
    queryKey: ['van-customer-location-search', search.trim()],
    queryFn: () => vanSalesApi.getSupervisorCustomerRoutes({ search: search.trim() }),
    enabled: customerId == null,
    staleTime: 15_000,
  });

  const q = useQuery({
    queryKey: ['van-customer-location', customerId],
    queryFn: () => vanAdminOpsApi.getCustomerLocation(customerId as number),
    enabled: customerId != null,
  });
  const reset = useMutation({
    mutationFn: () => vanAdminOpsApi.resetCustomerLocation(customerId as number),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['van-customer-location', customerId] });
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

  const inputStyle = { height: 34, border: '1px solid #cbd5e1', borderRadius: 8, padding: '0 10px' } as const;

  return (
    <div dir="rtl" style={{ background: '#fff', border: '1px solid #e2e8f0', borderRadius: 12, padding: 16 }}>
      <h3 style={{ margin: '0 0 4px' }}>مكان العميل المتعلم من GPS</h3>
      <p style={{ color: '#64748b', fontSize: 12.5, marginTop: 0 }}>
        ابحث باسم العميل لعرض مكانه المؤكد وكل نقاط الزيارات والبيع المسجلة، وتصفيره لو اتعلم غلط. النقاط لحظات
        زيارة وبيع فقط — مفيش تتبع مباشر مستمر للمندوب.
      </p>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <input
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setCustomerId(null);
          }}
          placeholder="ابحث باسم العميل أو الكود أو التليفون"
          style={{ ...inputStyle, minWidth: 260 }}
        />
        {customerId != null && (
          <button
            type="button"
            onClick={() => {
              setCustomerId(null);
              setSearch('');
            }}
            style={{ background: '#f1f5f9', border: '1px solid #cbd5e1', borderRadius: 8, padding: '0 14px', fontWeight: 700, cursor: 'pointer' }}
          >
            عميل تاني
          </button>
        )}
      </div>

      {customerId == null && (
        <div style={{ display: 'flex', gap: 6, marginTop: 10 }}>
          {[['all', 'الكل'], ['learned', 'مكان متعلم'], ['pending', 'لسه بيتعلم']].map(([v, label]) => (
            <button key={v} type="button" onClick={() => setGpsFilter(v)} style={{ padding: '6px 14px', borderRadius: 8, border: '1px solid #cbd5e1', fontWeight: 700, cursor: 'pointer', background: gpsFilter === v ? '#170e5e' : '#f8fafc', color: gpsFilter === v ? '#fff' : '#334155' }}>{label}</button>
          ))}
        </div>
      )}
      {customerId == null && (
        <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 4 }}>
          {searchQ.isLoading && <p style={{ fontSize: 12.5, color: '#64748b' }}>جاري البحث…</p>}
          {(searchQ.data || []).filter((c: any) => gpsFilter === 'all' || (gpsFilter === 'learned' ? c.gpsLat != null : c.gpsLat == null)).slice(0, 100).map((c: any) => (
            <button
              key={c.customerId}
              type="button"
              onClick={() => setCustomerId(Number(c.customerId))}
              style={{
                textAlign: 'right',
                background: '#f8fafc',
                border: '1px solid #e2e8f0',
                borderRadius: 8,
                padding: '7px 10px',
                cursor: 'pointer',
                fontSize: 12.5,
              }}
            >
              <strong>{c.customerName}</strong>
              <span style={{ color: '#64748b' }}>
                {' '}
                · كود {c.customerCode || c.customerId}
                {c.customerPhone ? ` · ${c.customerPhone}` : ''}
                {c.route ? ` · ${c.route}` : ''} ·{' '}
                {c.gpsLat != null && c.gpsLng != null
                  ? c.gpsLocationSource === 'manual'
                    ? 'موقع محدد ✓'
                    : 'مكان متعلم ✓'
                  : Number(c.gpsObservationCount || 0) > 0
                    ? `لسه بيتعلم (${c.gpsObservationCount} نقطة)`
                    : 'لسه بيتعلم'}
              </span>
            </button>
          ))}
          {searchQ.data && searchQ.data.length === 0 && (
            <p style={{ fontSize: 12.5, color: '#64748b' }}>مفيش عميل بالاسم ده</p>
          )}
        </div>
      )}

      {q.isLoading && <p>جاري التحميل…</p>}
      {q.isError && <p style={{ color: '#dc2626' }}>تعذر جلب مكان العميل</p>}
      {d && (
        <div style={{ fontSize: 13, marginTop: 12 }}>
          <p style={{ fontWeight: 800, margin: '0 0 4px' }}>{d.customerName || `عميل #${d.customerId}`}</p>
          {d.confirmedLat != null && d.confirmedLng != null ? (
            <p style={{ margin: '0 0 4px' }}>
              المكان المؤكد: {d.confirmedLat.toFixed(6)}, {d.confirmedLng.toFixed(6)} (
              {SOURCE_LABELS[d.source || ''] || d.source || 'مصدر غير معروف'})
              {' '}
              <a href={`https://www.google.com/maps?q=${d.confirmedLat},${d.confirmedLng}`} target="_blank" rel="noreferrer">
                فتح على الخريطة
              </a>
            </p>
          ) : (
            <p style={{ margin: '0 0 4px' }}>لسه مفيش مكان مؤكد لهذا العميل — التعلم بيحتاج نقاط متكررة من أيام مختلفة</p>
          )}
          <p style={{ margin: '0 0 8px' }}>
            كل النقاط المرصودة: {d.observationCount}
            {filtered.length !== observations.length ? ` · المعروض بعد الفلترة: ${filtered.length}` : ''}
          </p>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 10 }}>
            <label style={{ fontSize: 12 }}>
              اليوم{' '}
              <input type="date" value={dateFilter} onChange={(e) => setDateFilter(e.target.value)} style={inputStyle} />
            </label>
            <label style={{ fontSize: 12 }}>
              الرحلة{' '}
              <select value={tripFilter} onChange={(e) => setTripFilter(e.target.value)} style={inputStyle}>
                <option value="">كل الرحلات</option>
                {tripOptions.map((tripId) => (
                  <option key={tripId} value={tripId}>
                    رحلة #{tripId}
                  </option>
                ))}
              </select>
            </label>
            <label style={{ fontSize: 12 }}>
              المندوب{' '}
              <select value={repFilter} onChange={(e) => setRepFilter(e.target.value)} style={inputStyle}>
                <option value="">كل المناديب</option>
                {repOptions.map(([id, name]) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
          </div>

          {groupedByDay.map(([day, points]) => (
            <div key={day} style={{ marginBottom: 10 }}>
              <div style={{ fontWeight: 800, fontSize: 12.5, color: '#170e5e' }}>
                {day} · {points.length} نقطة
              </div>
              {points.map((o) => (
                <div key={o.id} style={{ color: '#475569', fontSize: 12 }}>
                  {o.lat.toFixed(6)}, {o.lng.toFixed(6)} · {SOURCE_LABELS[o.source] || o.source}
                  {o.repName ? ` · ${o.repName}` : ''}
                  {o.tripId != null ? ` · رحلة #${o.tripId}` : ''}
                  {o.saleId != null ? ` · فاتورة #${o.saleId}` : ''} ·{' '}
                  {formatVanDateTime(o.observedAt)}{' '}
                  <a href={`https://www.google.com/maps?q=${o.lat},${o.lng}`} target="_blank" rel="noreferrer">
                    خريطة
                  </a>
                </div>
              ))}
            </div>
          ))}
          {filtered.length === 0 && <p style={{ fontSize: 12.5, color: '#64748b' }}>مفيش نقاط مطابقة للفلترة</p>}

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
              )
                reset.mutate();
            }}
            style={{ marginTop: 12, background: '#fff', color: '#dc2626', border: '1px solid #fecaca', borderRadius: 8, padding: '7px 14px', fontWeight: 700, cursor: 'pointer' }}
          >
            تصفير المكان المتعلم
          </button>
        </div>
      )}
    </div>
  );
}
