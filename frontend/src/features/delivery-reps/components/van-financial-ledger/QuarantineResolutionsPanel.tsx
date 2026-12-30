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
        عمليات أوفلاين محجورة وإقرارات بانتظار مراجعة الإدارة ({rows.length})
      </div>
      {rows.map((row: any) => {
        const isOpenQuarantine = row.status === 'quarantined_open';
        return (
        <div
          key={row.id}
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: '8px',
            alignItems: 'center',
            justifyContent: 'space-between',
            backgroundColor: '#ffffff',
            border: isOpenQuarantine ? '1px solid #fecaca' : '1px solid #fde68a',
            borderRadius: '8px',
            padding: '8px 10px',
            fontSize: '12px',
          }}
        >
          <div style={{ minWidth: 0, flex: '1 1 260px' }}>
            <div style={{ fontWeight: 700, color: isOpenQuarantine ? '#991b1b' : '#0f172a' }}>
              {isOpenQuarantine
                ? `محجورة حالياً على موبايل المندوب — ${row.offlineDocNo || row.clientTxId}`
                : `${row.resolution === 'closed_duplicate' ? 'تخطّي كمكررة' : 'دفعة ثانية حقيقية'} — ${row.offlineDocNo || row.clientTxId} ← السند المسجل ${row.matchedReceiptNo || '—'}`}
            </div>
            <div style={{ color: '#64748b', marginTop: '2px' }}>
              المندوب {row.repName || row.repId}
              {row.customerName || row.customerId ? ` • العميل ${row.customerName || row.customerId}` : ''}
              {Number(row.amount) > 0 ? ` • المبلغ ${Number(row.amount).toLocaleString('ar-EG-u-nu-latn')}` : ''}
              {row.reason ? ` • ${row.reason}` : ''}
            </div>
          </div>
          {isOpenQuarantine ? (
            <span
              style={{
                backgroundColor: '#fee2e2',
                color: '#991b1b',
                borderRadius: '999px',
                padding: '3px 10px',
                fontSize: '11px',
                fontWeight: 700,
                whiteSpace: 'nowrap',
              }}
            >
              عالقة على موبايل المندوب
            </span>
          ) : (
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
          )}
        </div>
        );
      })}
    </section>
  );
}
