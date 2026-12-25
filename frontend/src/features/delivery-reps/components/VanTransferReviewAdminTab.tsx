import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from '@/shared/components/system-alert';
import { vanAdminOpsApi } from '../api/van-sales/van-sales-admin-ops';
import { formatVanDateTime } from '../utils/van-clock';

const CHANNEL_LABELS: Record<string, string> = {
  instapay: 'إنستاباي',
  vodafone_cash: 'فودافون كاش',
  bank_transfer: 'تحويل بنكي',
  card: 'كارت / شبكة',
  wallet: 'محفظة إلكترونية',
};

export function VanTransferReviewAdminTab() {
  const qc = useQueryClient();
  const [status, setStatus] = useState('pending');
  const q = useQuery({ queryKey: ['van-transfer-reviews', status], queryFn: () => vanAdminOpsApi.listPendingTransferReviews(status) });
  const confirm = useMutation({
    mutationFn: (v: { kind: 'sale' | 'collection'; id: number }) => vanAdminOpsApi.confirmTransferReview(v.kind, v.id),
    onSuccess: () => { qc.invalidateQueries({ queryKey: ['van-transfer-reviews'] }); toast.success('تم تأكيد مطابقة التحويل'); },
    onError: (e: Error) => toast.error(e.message || 'حدث خطأ'),
  });
  const items = q.data?.items ?? [];
  return (
    <div dir="rtl" style={{ background: '#fff', border: '1px solid #e2e8f0', borderRadius: 12, padding: 16 }}>
      <h3 style={{ margin: '0 0 4px' }}>مراجعة التحويلات تحت المراجعة</h3>
      <p style={{ color: '#64748b', fontSize: 12.5, marginTop: 0 }}>
        مبالغ الكارت والمحفظة وإنستاباي والبنك المعلقة لحد ما المحاسب يطابقها مع كشف الحساب. المعلّق: {items.length} · الإجمالي {(q.data?.pendingTotal ?? 0).toFixed(2)} ج.م
      </p>
      <div style={{ display: 'flex', gap: 6, marginBottom: 10 }}>
        {[['pending', 'تحت المراجعة'], ['confirmed', 'تمت مراجعتها'], ['all', 'الكل']].map(([v, label]) => (
          <button key={v} type="button" onClick={() => setStatus(v)} style={{ padding: '6px 14px', borderRadius: 8, border: '1px solid #cbd5e1', fontWeight: 700, cursor: 'pointer', background: status === v ? '#170e5e' : '#f8fafc', color: status === v ? '#fff' : '#334155' }}>{label}</button>
        ))}
      </div>
      {q.isLoading && <p>جاري التحميل…</p>}
      {q.isError && <p style={{ color: '#dc2626' }}>تعذر جلب التحويلات</p>}
      {!q.isLoading && items.length === 0 && <p>لا توجد تحويلات تحت المراجعة</p>}
      {items.map((it) => {
        const channelLabel = it.paymentChannel ? (CHANNEL_LABELS[it.paymentChannel] || it.paymentChannel) : '';
        return (
          <div key={`${it.kind}-${it.id}`} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, borderTop: '1px solid #f1f5f9', padding: '8px 0', flexWrap: 'wrap' }}>
            <div style={{ fontSize: 12.5 }}>
              <strong>{it.amount.toFixed(2)} ج.م</strong> · {it.kind === 'sale' ? 'فاتورة' : 'تحصيل'} {it.docNo ?? `#${it.id}`} · {it.customerName ?? '—'} · المندوب {it.repName ?? '—'}
              <div style={{ color: '#64748b', marginTop: 2 }}>
                {channelLabel} {it.transferReference ? `· مرجع ${it.transferReference}` : '· بدون مرجع'}
                {it.createdAt ? ` · ${formatVanDateTime(it.createdAt)}` : ''}
              </div>
            </div>
            {it.transferReviewStatus === 'confirmed' ? (
              <span style={{ color: '#15803d', fontWeight: 800, fontSize: 12.5 }}>تمت المطابقة ✓</span>
            ) : (
              <button type="button" disabled={confirm.isPending} onClick={() => confirm.mutate({ kind: it.kind, id: it.id })}
                style={{ background: '#170e5e', color: '#fff', border: 'none', borderRadius: 8, padding: '7px 14px', fontWeight: 700, cursor: 'pointer' }}>
                تأكيد المطابقة
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}
