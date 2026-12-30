import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { vanSalesApi } from '../../api/van-sales.api';
import { toast } from '@/shared/components/system-alert';

/**
 * INV-VAN-QUARANTINED-DUPLICATE-RESOLUTION: admin review queue for
 * rep declarations (skip-as-duplicate / posted-second). Confirm
 * closes; reject of a skip charges the rep a cash-shortage claim.
 */
export function QuarantineResolutionsPanel() {
  const queryClient = useQueryClient();
  const [busyId, setBusyId] = useState<number | null>(null);
  const { data } = useQuery({
    queryKey: ['van-quarantine-resolutions'],
    queryFn: () => vanSalesApi.listQuarantineResolutions(),
  });
  const rows = data?.resolutions || [];
  if (rows.length === 0) return null;

  const decide = async (id: number, decision: 'confirm' | 'reject') => {
    setBusyId(id);
    try {
      await vanSalesApi.decideQuarantineResolution(id, { decision });
      toast.success(decision === 'confirm' ? 'اعتُمد إقرار المندوب وأُغلقت العملية' : 'رُفض الإقرار وتحوّل المبلغ لمطالبة عجز على المندوب');
      await queryClient.invalidateQueries({ queryKey: ['van-quarantine-resolutions'] });
      await queryClient.invalidateQueries({ queryKey: ['van-rep-financial-ledger'] });
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : 'تعذر تنفيذ القرار');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <section
      dir="rtl"
      style={{
        backgroundColor: '#fffbeb',
        border: '1px solid #fde68a',
        borderRadius: '12px',
        padding: '12px',
        display: 'flex',
        flexDirection: 'column',
        gap: '8px',
      }}
    >
      <div style={{ fontWeight: 800, fontSize: '13px', color: '#92400e' }}>
        إقرارات عمليات محجورة بانتظار مراجعة الإدارة ({rows.length})
      </div>
      {rows.map((row: any) => (
        <div
          key={row.id}
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: '8px',
            alignItems: 'center',
            justifyContent: 'space-between',
            backgroundColor: '#ffffff',
            border: '1px solid #fde68a',
            borderRadius: '8px',
            padding: '8px 10px',
            fontSize: '12px',
          }}
        >
          <div style={{ minWidth: 0 }}>
            <div style={{ fontWeight: 700 }}>
              {row.resolution === 'closed_duplicate' ? 'تخطّي كمكررة' : 'دفعة ثانية حقيقية'} — {row.offlineDocNo || row.clientTxId}
              {' ← '}السند المسجل {row.matchedReceiptNo || '—'}
            </div>
            <div style={{ color: '#64748b' }}>
              المندوب {row.repName || row.repId} • العميل {row.customerName || row.customerId} • المبلغ {Number(row.amount).toLocaleString('ar-EG-u-nu-latn')} • {row.reason}
            </div>
          </div>
          <div style={{ display: 'flex', gap: '6px', flexShrink: 0 }}>
            <button
              type="button"
              disabled={busyId === row.id}
              onClick={() => void decide(Number(row.id), 'confirm')}
              style={{ backgroundColor: '#166534', color: '#fff', border: 'none', borderRadius: '7px', padding: '6px 12px', fontWeight: 700, cursor: 'pointer' }}
            >
              اعتماد الإقرار
            </button>
            {row.resolution === 'closed_duplicate' && (
              <button
                type="button"
                disabled={busyId === row.id}
                onClick={() => void decide(Number(row.id), 'reject')}
                style={{ backgroundColor: '#ffffff', color: '#991b1b', border: '1px solid #dc2626', borderRadius: '7px', padding: '6px 12px', fontWeight: 700, cursor: 'pointer' }}
              >
                رفض — مطالبة عجز
              </button>
            )}
          </div>
        </div>
      ))}
    </section>
  );
}
