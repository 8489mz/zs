import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { StandardDialog } from '@/shared/components/StandardDialog';
import { Button } from '@/shared/ui/button';
import { formatCurrency } from '@/lib/format';
import { useVanWaiversAuditReport } from '../../hooks/useVanShortageCase';

interface WaiversAuditModalProps {
  open: boolean;
  onClose: () => void;
}

export function WaiversAuditModal({ open, onClose }: WaiversAuditModalProps) {
  const navigate = useNavigate();
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [onlySoloOverride, setOnlySoloOverride] = useState(false);

  const query = useVanWaiversAuditReport(
    open
      ? {
          dateFrom: dateFrom || undefined,
          dateTo: dateTo || undefined,
          onlySoloOverride: onlySoloOverride || undefined,
        }
      : undefined,
  );

  const summary = query.data?.summary;
  const items = query.data?.items || [];

  return (
    <StandardDialog
      open={open}
      onClose={onClose}
      compact
      maxWidth="1040px"
      minHeight="min(540px, 85vh)"
      title="تقرير الرقابة على إعفاءات وتصحيحات العجز"
      subtitle="مراجعة كل الإعفاءات الإدارية، حالات الاعتماد المنفرد، البنود بلا مرفق دليل، وما تم عكسه وتصحيحه كتحويل."
      footerActions={
        <Button type="button" variant="secondary" onClick={onClose}>
          إغلاق
        </Button>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }} dir="rtl">
        {/* Filters */}
        <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'center' }}>
          <input
            type="date"
            value={dateFrom}
            onChange={(e) => setDateFrom(e.target.value)}
            style={{ height: '32px', border: '1px solid #cbd5e1', borderRadius: '6px', padding: '0 8px', fontSize: '12px' }}
          />
          <input
            type="date"
            value={dateTo}
            onChange={(e) => setDateTo(e.target.value)}
            style={{ height: '32px', border: '1px solid #cbd5e1', borderRadius: '6px', padding: '0 8px', fontSize: '12px' }}
          />
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12px', fontWeight: 700, color: '#92400e', cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={onlySoloOverride}
              onChange={(e) => setOnlySoloOverride(e.target.checked)}
            />
            <span>اعتماد منفرد فقط</span>
          </label>
        </div>

        {/* Summary KPI Strip */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: '8px' }}>
          <div style={{ padding: '10px 12px', borderRadius: '8px', backgroundColor: '#f8fafc', border: '1px solid #e2e8f0' }}>
            <div style={{ fontSize: '11px', color: '#64748b', fontWeight: 700 }}>إعفاءات سارية (خسارة)</div>
            <div style={{ fontSize: '16px', fontWeight: 800, color: '#b91c1c', fontFamily: 'monospace' }}>
              {summary ? formatCurrency(summary.activeWaivedTotal) : '—'}
            </div>
          </div>
          <div style={{ padding: '10px 12px', borderRadius: '8px', backgroundColor: '#fffbeb', border: '1px solid #fde68a' }}>
            <div style={{ fontSize: '11px', color: '#92400e', fontWeight: 700 }}>حالات الاعتماد المنفرد</div>
            <div style={{ fontSize: '16px', fontWeight: 800, color: '#92400e', fontFamily: 'monospace' }}>
              {summary ? `${summary.soloOverrideCount} (${formatCurrency(summary.soloOverrideTotal)})` : '—'}
            </div>
          </div>
          <div style={{ padding: '10px 12px', borderRadius: '8px', backgroundColor: '#f8fafc', border: '1px solid #e2e8f0' }}>
            <div style={{ fontSize: '11px', color: '#475569', fontWeight: 700 }}>إعفاءات بدون دليل مرفق</div>
            <div style={{ fontSize: '16px', fontWeight: 800, color: '#334155', fontFamily: 'monospace' }}>
              {summary ? summary.withoutEvidenceCount : '—'}
            </div>
          </div>
          <div style={{ padding: '10px 12px', borderRadius: '8px', backgroundColor: '#f0fdf4', border: '1px solid #bbf7d0' }}>
            <div style={{ fontSize: '11px', color: '#166534', fontWeight: 700 }}>تم عكسها / تصحيحها كتحويل</div>
            <div style={{ fontSize: '16px', fontWeight: 800, color: '#166534', fontFamily: 'monospace' }}>
              {summary ? summary.reversedOrCorrectedCount : '—'}
            </div>
          </div>
        </div>

        {/* Fixed-height table */}
        <div className="thin-scrollbar" style={{ height: '300px', minHeight: '300px', maxHeight: '300px', overflowY: 'auto', overflowX: 'auto', border: '1px solid #e2e8f0', borderRadius: '8px' }}>
          {query.isLoading ? (
            <div style={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#64748b', fontSize: '13px' }}>
              جاري تحميل تقرير الإعفاءات...
            </div>
          ) : items.length === 0 ? (
            <div style={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#64748b', fontSize: '13px' }}>
              لا توجد إعفاءات أو تصحيحات مطابقة في الفترة المحددة.
            </div>
          ) : (
            <table style={{ width: '100%', minWidth: '780px', borderCollapse: 'collapse', fontSize: '12px' }}>
              <thead>
                <tr style={{ backgroundColor: '#f8fafc', borderBottom: '1px solid #e2e8f0', color: '#475569' }}>
                  <th style={{ padding: '8px', textAlign: 'right' }}>البند / الرحلة</th>
                  <th style={{ padding: '8px', textAlign: 'right' }}>المندوب</th>
                  <th style={{ padding: '8px', textAlign: 'left' }}>المبلغ</th>
                  <th style={{ padding: '8px', textAlign: 'right' }}>المسوّي / المعتمد</th>
                  <th style={{ padding: '8px', textAlign: 'right' }}>الرقابة والدليل</th>
                  <th style={{ padding: '8px', textAlign: 'right' }}>السبب</th>
                  <th style={{ padding: '8px', textAlign: 'center' }}>التتبع</th>
                </tr>
              </thead>
              <tbody>
                {items.map((it: any) => (
                  <tr key={it.id} style={{ borderBottom: '1px solid #f1f5f9' }}>
                    <td style={{ padding: '7px 8px', fontFamily: 'monospace', fontWeight: 700 }}>
                      #{it.id} {it.tripId ? `• رحلة #${it.tripId}` : ''}
                    </td>
                    <td style={{ padding: '7px 8px', fontWeight: 700 }}>{it.repName}</td>
                    <td style={{ padding: '7px 8px', textAlign: 'left', fontFamily: 'monospace', fontWeight: 800, color: '#b91c1c' }}>
                      {formatCurrency(it.amount)}
                    </td>
                    <td style={{ padding: '7px 8px', fontSize: '11px' }}>
                      <div>سوّى: {it.tripSettlerName || '-'}</div>
                      <div>اعتمد: <strong>{it.approverName || '-'}</strong></div>
                    </td>
                    <td style={{ padding: '7px 8px' }}>
                      <div style={{ display: 'flex', gap: '4px', flexWrap: 'wrap' }}>
                        {it.isSoloOverride && (
                          <span style={{ fontSize: '10.5px', padding: '1px 6px', borderRadius: '4px', backgroundColor: '#fef3c7', color: '#92400e', fontWeight: 700 }}>
                            اعتماد منفرد
                          </span>
                        )}
                        {it.wasReversed && (
                          <span style={{ fontSize: '10.5px', padding: '1px 6px', borderRadius: '4px', backgroundColor: '#dcfce7', color: '#166534', fontWeight: 700 }}>
                            تم التصحيح
                          </span>
                        )}
                        {!it.hasEvidence && !it.wasReversed && (
                          <span style={{ fontSize: '10.5px', padding: '1px 6px', borderRadius: '4px', backgroundColor: '#f1f5f9', color: '#64748b', fontWeight: 700 }}>
                            بلا دليل
                          </span>
                        )}
                      </div>
                    </td>
                    <td style={{ padding: '7px 8px', maxWidth: '200px', fontSize: '11px', color: '#334155' }}>
                      {String(it.notes || '-').slice(0, 90)}
                    </td>
                    <td style={{ padding: '7px 8px', textAlign: 'center' }}>
                      <button
                        type="button"
                        onClick={() => {
                          onClose();
                          navigate(`/delivery-reps/shortages/${it.id}`);
                        }}
                        style={{
                          border: '1px solid #c7d2fe',
                          backgroundColor: '#eef2ff',
                          color: '#170e5e',
                          borderRadius: '6px',
                          padding: '3px 8px',
                          fontSize: '11px',
                          fontWeight: 700,
                          cursor: 'pointer',
                        }}
                      >
                        ملف العجز
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </StandardDialog>
  );
}
