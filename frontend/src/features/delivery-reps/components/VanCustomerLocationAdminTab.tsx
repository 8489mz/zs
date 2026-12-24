import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { systemConfirm, toast } from '@/shared/components/system-alert';
import { vanAdminOpsApi } from '../api/van-sales/van-sales-admin-ops';

export function VanCustomerLocationAdminTab() {
  const [input, setInput] = useState('');
  const [customerId, setCustomerId] = useState<number | null>(null);
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ['van-customer-location', customerId],
    queryFn: () => vanAdminOpsApi.getCustomerLocation(customerId as number),
    enabled: customerId != null,
  });
  const reset = useMutation({
    mutationFn: () => vanAdminOpsApi.resetCustomerLocation(customerId as number),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['van-customer-location', customerId] }); toast.success('تم تصفير المكان المتعلم، التعلم هيبدأ من جديد'); },
    onError: (e: Error) => toast.error(e.message || 'حدث خطأ'),
  });
  const d = q.data;
  return (
    <div dir="rtl" style={{ background: '#fff', border: '1px solid #e2e8f0', borderRadius: 12, padding: 16 }}>
      <h3 style={{ margin: '0 0 4px' }}>مكان العميل المتعلم من GPS</h3>
      <p style={{ color: '#64748b', fontSize: 12.5, marginTop: 0 }}>ادخل رقم العميل لعرض مكانه المؤكد ونقاط الزيارات، وتصفيره لو اتعلم غلط.</p>
      <div style={{ display: 'flex', gap: 8 }}>
        <input type="number" value={input} onChange={(e) => setInput(e.target.value)} placeholder="رقم العميل"
          style={{ height: 34, border: '1px solid #cbd5e1', borderRadius: 8, padding: '0 10px' }} />
        <button type="button" onClick={() => setCustomerId(Number(input) || null)}
          style={{ background: '#170e5e', color: '#fff', border: 'none', borderRadius: 8, padding: '0 16px', fontWeight: 700, cursor: 'pointer' }}>عرض المكان</button>
      </div>
      {q.isLoading && <p>جاري التحميل…</p>}
      {q.isError && <p style={{ color: '#dc2626' }}>تعذر جلب مكان العميل</p>}
      {d && (
        <div style={{ fontSize: 13, marginTop: 12 }}>
          {d.confirmedLat != null && d.confirmedLng != null ? (
            <p>المكان المؤكد: {d.confirmedLat.toFixed(6)}, {d.confirmedLng.toFixed(6)} ({d.source ?? ''})
              {' '}<a href={`https://www.google.com/maps?q=${d.confirmedLat},${d.confirmedLng}`} target="_blank" rel="noreferrer">فتح على الخريطة</a></p>
          ) : <p>لسه مفيش مكان مؤكد لهذا العميل</p>}
          <p>نقاط مرصودة: {d.observationCount}</p>
          {d.observations.slice(0, 10).map((o) => (
            <div key={o.id} style={{ color: '#475569', fontSize: 12 }}>
              {o.lat.toFixed(6)}, {o.lng.toFixed(6)} · {o.source} · {new Date(o.observedAt).toLocaleString('ar-EG-u-nu-latn')}
            </div>
          ))}
          <button type="button" disabled={reset.isPending}
            onClick={async () => { if (await systemConfirm({ title: 'تصفير مكان العميل', message: 'هيتمسح المكان المتعلم وكل النقاط، والتعلم يبدأ من جديد. متأكد؟', confirmText: 'تصفير', cancelText: 'إلغاء', variant: 'danger' })) reset.mutate(); }}
            style={{ marginTop: 12, background: '#fff', color: '#dc2626', border: '1px solid #fecaca', borderRadius: 8, padding: '7px 14px', fontWeight: 700, cursor: 'pointer' }}>
            تصفير المكان المتعلم
          </button>
        </div>
      )}
    </div>
  );
}
