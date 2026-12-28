import { CurrencySymbol } from '@/shared/ui/currency-symbol';
import { Button } from '@/shared/ui/button';
import { SlidersIcon } from '@/shared/components/icons/AppIcons';
import { vanRepColor } from '../../utils/van-rep-color';
import type { RepTargetSummary } from '../../api/van-sales.api';

function MiniProgressRow({ label, rate, color }: { label: string; rate: number; color: string }) {
  const clamped = Math.min(100, Math.max(0, Number(rate || 0)));
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '2px', width: '100%' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '10.5px', fontWeight: 700, color: '#475569' }}>
        <span>{label}</span>
        <span className="van-hub-num" style={{ color }}>{Number(rate || 0).toFixed(1)}%</span>
      </div>
      <div style={{ width: '100%', height: '5px', backgroundColor: '#f1f5f9', borderRadius: '4px', overflow: 'hidden' }}>
        <div style={{ width: `${clamped}%`, height: '100%', backgroundColor: color, borderRadius: '4px' }} />
      </div>
    </div>
  );
}

interface RepTargetsTableProps {
  targets: RepTargetSummary[];
  isLoading: boolean;
  autoCommissionEnabled: boolean;
  onOpenSetTarget: (rep: RepTargetSummary) => void;
  onOpenSettleCommission: (rep: RepTargetSummary) => void;
}

export function RepTargetsTable({
  targets,
  isLoading,
  autoCommissionEnabled,
  onOpenSetTarget,
  onOpenSettleCommission,
}: RepTargetsTableProps) {
  return (
    <div className="van-hub-table-card">
      {isLoading ? (
        <div style={{ padding: '60px', textAlign: 'center', color: '#64748b', fontWeight: 700 }}>
          جاري احتساب مستهدفات ومبيعات وعمولات المناديب...
        </div>
      ) : targets.length === 0 ? (
        <div style={{ padding: '60px', textAlign: 'center', color: '#64748b', fontWeight: 600 }}>
          لا يوجد مناديب مسجلين بالنظام حالياً.
        </div>
      ) : (
        <table style={{ width: '100%', minWidth: 900, borderCollapse: 'collapse', textAlign: 'right', fontSize: '12px', tableLayout: 'fixed' }}>
          <colgroup>
            <col style={{ width: '13%' }} />
            <col style={{ width: '7.5%' }} />
            <col style={{ width: '10.5%' }} />
            <col style={{ width: '10.5%' }} />
            <col style={{ width: '16.5%' }} />
            <col style={{ width: '9.5%' }} />
            <col style={{ width: '6.5%' }} />
            <col style={{ width: '8.5%' }} />
            <col style={{ width: '9.5%' }} />
            <col style={{ width: '8%' }} />
          </colgroup>
          <thead>
            <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', color: '#475569' }}>
              <th style={{ padding: '9px 8px', fontWeight: 700 }}>مندوب التوزيع</th>
              <th style={{ padding: '9px 6px', fontWeight: 700 }}>المركبة</th>
              <th style={{ padding: '9px 6px', fontWeight: 700, textAlign: 'center' }}>مستهدف الشهر</th>
              <th style={{ padding: '9px 6px', fontWeight: 700, textAlign: 'center' }}>المبيعات</th>
              <th style={{ padding: '9px 8px', fontWeight: 700, textAlign: 'center' }}>نسب الإنجاز (مبيعات / تحصيل / زيارات)</th>
              <th style={{ padding: '9px 6px', fontWeight: 700, textAlign: 'center' }}>المتبقي</th>
              <th style={{ padding: '9px 6px', fontWeight: 700, textAlign: 'center' }}>أيام متبقية</th>
              <th style={{ padding: '9px 6px', fontWeight: 700, textAlign: 'center' }}>المطلوب يومياً</th>
              <th style={{ padding: '9px 6px', fontWeight: 700, textAlign: 'center' }}>العمولة</th>
              <th style={{ padding: '9px 6px', fontWeight: 700, textAlign: 'center' }}>الإجراءات</th>
            </tr>
          </thead>
          <tbody>
            {targets.map((t) => {
              const repStyle = vanRepColor(t.repId);
              const salesRate = t.achievementRate || 0;
              const salesColor = salesRate >= 100 ? '#16a34a' : salesRate >= 70 ? '#2563eb' : salesRate >= 40 ? '#d97706' : '#dc2626';

              return (
                <tr key={t.repId} style={{ borderBottom: '1px solid #f1f5f9' }}>
                  <td style={{ padding: '9px 8px' }}>
                    <span
                      style={{
                        display: 'inline-block',
                        background: repStyle.bg,
                        color: repStyle.fg,
                        fontWeight: 800,
                        fontSize: '12px',
                        borderRadius: '6px',
                        padding: '2px 7px',
                        maxWidth: '100%',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {t.repName}
                    </span>
                    {t.phone && (
                      <div style={{ fontSize: '10.5px', color: '#64748b', direction: 'ltr', textAlign: 'right', marginTop: '2px' }}>
                        {t.phone}
                      </div>
                    )}
                  </td>
                  <td style={{ padding: '9px 6px' }}>
                    {t.vehiclePlate ? (
                      <span style={{ fontSize: '10.5px', background: '#f1f5f9', color: '#334155', padding: '1px 6px', borderRadius: '4px', border: '1px solid #e2e8f0', fontWeight: 700 }}>
                        {t.vehiclePlate}
                      </span>
                    ) : (
                      <span style={{ fontSize: '11px', color: '#94a3b8' }}>بدون سيارة</span>
                    )}
                  </td>
                  <td className="van-hub-num" style={{ padding: '9px 6px', textAlign: 'center', fontSize: '11.5px', whiteSpace: 'nowrap' }}>
                    {t.targetAmount > 0 ? (
                      <div style={{ fontWeight: 800, color: '#0f172a' }}>
                        {Math.round(t.targetAmount).toLocaleString()} <CurrencySymbol />
                      </div>
                    ) : (
                      <span style={{ fontSize: '11px', color: '#94a3b8' }}>غير محدد</span>
                    )}
                    {t.collectionTarget ? (
                      <div style={{ fontSize: '10px', color: '#0369a1', fontWeight: 600 }}>تحصيل: {Math.round(t.collectionTarget).toLocaleString()}</div>
                    ) : null}
                    {t.visitsTarget ? (
                      <div style={{ fontSize: '10px', color: '#7c3aed', fontWeight: 600 }}>زيارات: {t.visitsTarget.toLocaleString()}</div>
                    ) : null}
                  </td>
                  <td className="van-hub-num" style={{ padding: '9px 6px', textAlign: 'center', fontSize: '11.5px', whiteSpace: 'nowrap' }}>
                    <div style={{ fontWeight: 800, color: '#15803d' }}>
                      {t.actualSales % 1 === 0 ? Math.round(t.actualSales).toLocaleString() : t.actualSales.toFixed(2)} <CurrencySymbol />
                    </div>
                    {t.collectionTarget ? (
                      <div style={{ fontSize: '10px', color: '#0284c7', fontWeight: 600 }}>محصل: {Math.round(t.actualCollections || 0).toLocaleString()}</div>
                    ) : null}
                    {t.visitsTarget ? (
                      <div style={{ fontSize: '10px', color: '#6d28d9', fontWeight: 600 }}>زار: {(t.actualVisits || 0).toLocaleString()}</div>
                    ) : null}
                  </td>
                  <td style={{ padding: '8px 10px' }}>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '5px' }}>
                      <MiniProgressRow label="المبيعات" rate={salesRate} color={t.targetAmount > 0 ? salesColor : '#94a3b8'} />
                      <MiniProgressRow label="التحصيل" rate={t.collectionAchievementRate ?? 0} color={t.collectionTarget ? '#0284c7' : '#94a3b8'} />
                      <MiniProgressRow label="الزيارات" rate={t.visitsAchievementRate ?? 0} color={t.visitsTarget ? '#7c3aed' : '#94a3b8'} />
                    </div>
                  </td>
                  <td className="van-hub-num" style={{ padding: '9px 6px', textAlign: 'center', fontSize: '11.5px', whiteSpace: 'nowrap' }}>
                    {t.targetAmount > 0 ? (
                      t.isTargetAchieved ? (
                        <span style={{ fontSize: '10.5px', color: '#16a34a', fontWeight: 800, background: '#f0fdf4', padding: '2px 6px', borderRadius: '4px', border: '1px solid #bbf7d0' }}>
                          تم الإنجاز
                        </span>
                      ) : (
                        <div style={{ color: '#b91c1c', fontWeight: 700 }}>
                          {Math.round(t.remainingTarget).toLocaleString()} <CurrencySymbol />
                        </div>
                      )
                    ) : (
                      <span style={{ color: '#94a3b8' }}>—</span>
                    )}
                  </td>
                  <td className="van-hub-num" style={{ padding: '9px 6px', textAlign: 'center', fontWeight: 700, color: '#475569' }}>
                    {t.remainingWorkingDays} <span style={{ fontSize: '10.5px', color: '#94a3b8' }}>يوم</span>
                  </td>
                  <td className="van-hub-num" style={{ padding: '9px 6px', textAlign: 'center', fontSize: '11.5px', whiteSpace: 'nowrap' }}>
                    {t.isTargetAchieved ? (
                      <span style={{ color: '#16a34a', fontWeight: 800 }}>0</span>
                    ) : t.requiredDailyTarget > 0 ? (
                      <span style={{ color: '#2563eb', fontWeight: 800 }}>
                        {Math.ceil(t.requiredDailyTarget).toLocaleString()} <CurrencySymbol />
                      </span>
                    ) : (
                      <span style={{ color: '#94a3b8' }}>—</span>
                    )}
                  </td>
                  <td className="van-hub-num" style={{ padding: '9px 6px', textAlign: 'center', fontSize: '11px', whiteSpace: 'nowrap' }}>
                    <div style={{ fontWeight: 800, color: '#5b21b6' }}>
                      {Number(t.totalCommissionEarned || 0).toFixed(2)} <CurrencySymbol />
                    </div>
                    {t.isCommissionSettled ? (
                      <span style={{ fontSize: '9.5px', backgroundColor: '#dcfce7', color: '#15803d', padding: '1px 5px', borderRadius: '4px', fontWeight: 700 }}>
                        تم الصرف
                      </span>
                    ) : (t.remainingCommissionPayable || 0) > 0 ? (
                      <div style={{ fontSize: '9.5px', color: '#b45309', fontWeight: 700 }}>
                        مستحق: {Number(t.remainingCommissionPayable).toFixed(2)}
                      </div>
                    ) : null}
                  </td>
                  <td style={{ padding: '9px 6px', textAlign: 'center' }}>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', alignItems: 'center' }}>
                      <Button
                        variant="secondary"
                        style={{ fontSize: '10.5px', padding: '3px 8px', display: 'inline-flex', alignItems: 'center', gap: '3px', whiteSpace: 'nowrap' }}
                        onClick={() => onOpenSetTarget(t)}
                      >
                        <SlidersIcon size={11} />
                        ضبط التارجت
                      </Button>
                      {autoCommissionEnabled && (t.remainingCommissionPayable || 0) > 0 && (
                        <Button
                          variant="primary"
                          style={{ fontSize: '10.5px', padding: '3px 8px', backgroundColor: '#170e5e', color: '#ffffff', whiteSpace: 'nowrap' }}
                          onClick={() => onOpenSettleCommission(t)}
                        >
                          صرف العمولة
                        </Button>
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
  );
}
