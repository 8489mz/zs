import { useTranslation } from 'react-i18next';
import type { Dispatch, SetStateAction } from 'react';
import { getGlobalCurrencySymbol } from '@/lib/currencies';
import type { VanActiveTripResponse } from '@/features/delivery-reps/api/van-sales.api';
import { CheckShieldIcon } from '@/shared/components/icons/AppIcons';

export interface TargetMetricsCardProps {
  data: VanActiveTripResponse | undefined;
  isTargetMetricsExpanded: boolean;
  setIsTargetMetricsExpanded: Dispatch<SetStateAction<boolean>>;
}

/*
 * Owner 2026-12-25: ONE targets card only — bottom of اليومية, collapsed.
 * Design + info taken from the old خط السير live counter
 * (VanLiveTargetBoosterWidget, removed): shield header, period chip,
 * achievement badge, progress bar, remaining / required-daily /
 * live-commission boxes, today strip. Collection + visits targets from
 * the old daily card stay as compact side-by-side progress rows.
 */
export function TargetMetricsCard({ data, isTargetMetricsExpanded, setIsTargetMetricsExpanded }: TargetMetricsCardProps) {
  const { t: __t } = useTranslation();
  const metrics = data?.targetMetrics;
  if (!metrics || !((metrics.targetAmount > 0) || ((metrics.collectionTarget ?? 0) > 0) || ((metrics.visitsTarget ?? 0) > 0))) {
    return null;
  }
  const periodLabel = (() => {
    const m = String(metrics.periodMonth || '').match(/^(\d{4})-(\d{2})$/);
    return m ? `${m[2]}-${m[1]}` : String(metrics.periodMonth || '');
  })();
  const rate = Math.min(100, Math.max(0, Number(metrics.achievementRate || 0)));
  const isAchieved = Boolean(metrics.isTargetAchieved || rate >= 100);
  const earnedCommission = Number(metrics.totalCommissionEarned || 0);
  const fmt = (n: number) => Number(n || 0).toLocaleString('ar-EG-u-nu-latn');
  const boxStyle: React.CSSProperties = {
    backgroundColor: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: '8px', padding: '6px 4px', minWidth: 0,
  };
  const miniTarget = (
    label: string, actual: number, target: number, pct: number, achieved: boolean, color: string, unit: string,
  ) => (
    <div style={boxStyle}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '4px' }}>
        <span style={{ fontSize: '11px', fontWeight: 700, color: '#1e293b' }}>{label}</span>
        <span style={{ fontSize: '10.5px', fontWeight: 800, color: achieved ? '#15803d' : color }}>
          {achieved ? 'تم الإنجاز' : `${pct}%`}
        </span>
      </div>
      <div style={{ width: '100%', height: '6px', backgroundColor: '#e2e8f0', borderRadius: '3px', overflow: 'hidden', marginBottom: '4px' }}>
        <div style={{ width: `${Math.min(100, Math.max(0, pct))}%`, height: '100%', backgroundColor: achieved ? '#16a34a' : color, transition: 'width 0.3s ease' }} />
      </div>
      <span style={{ fontSize: '10.5px', color: '#64748b' }}>{fmt(actual)}/{fmt(target)} {unit}</span>
    </div>
  );
  return (
    <div
      dir="rtl"
      style={{
        backgroundColor: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '12px',
        padding: '10px 14px', boxShadow: '0 1px 3px rgba(0, 0, 0, 0.03)', marginBottom: '10px',
      }}
    >
      <div
        onClick={() => setIsTargetMetricsExpanded((prev) => !prev)}
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', cursor: 'pointer', userSelect: 'none', gap: '8px' }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', minWidth: 0 }}>
          <div style={{ width: '28px', height: '28px', borderRadius: '7px', backgroundColor: '#eef2ff', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
            <CheckShieldIcon size={15} color="#170e5e" />
          </div>
          <div style={{ minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'nowrap' }}>
              <span style={{ fontSize: '12.5px', fontWeight: 800, color: '#0f172a', whiteSpace: 'nowrap' }}>
                {__t('delivery_reps.van_live_target_booster_widget.s0', "عداد التارجت والعمولة الحية")}
              </span>
              <span style={{ fontSize: '10.5px', fontWeight: 700, backgroundColor: '#f1f5f9', color: '#475569', padding: '1px 6px', borderRadius: '4px', whiteSpace: 'nowrap' }}>
                {periodLabel}
              </span>
            </div>
            {metrics.targetAmount > 0 && (
              <span style={{ fontSize: '10.5px', color: '#64748b', whiteSpace: 'nowrap' }}>
                {__t('delivery_reps.van_live_target_booster_widget.s1', "مبيعات الشهر:")} {fmt(metrics.actualSalesMTD)} {__t('delivery_reps.van_live_target_booster_widget.s2', "ج.م من أصل")} {fmt(metrics.targetAmount)} {__t('delivery_reps.van_live_target_booster_widget.s3', "ج.م")}
              </span>
            )}
          </div>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
          {metrics.targetAmount > 0 && (
            <div style={{ padding: '3px 8px', borderRadius: '6px', fontSize: '11px', fontWeight: 800, backgroundColor: isAchieved ? '#dcfce7' : '#e0e7ff', color: isAchieved ? '#15803d' : '#3730a3', whiteSpace: 'nowrap' }}>
              {rate.toFixed(1)}% {isAchieved ? __t('delivery_reps.van_live_target_booster_widget.s4', "تم الإنجاز!") : ''}
            </div>
          )}
          <button
            type="button"
            style={{ border: 'none', background: '#eef2ff', color: '#170e5e', borderRadius: '6px', padding: '3px 10px', fontSize: '11px', fontWeight: 700, cursor: 'pointer', whiteSpace: 'nowrap' }}
          >
            {isTargetMetricsExpanded ? 'إخفاء' : 'التفاصيل'}
          </button>
        </div>
      </div>

      {metrics.targetAmount > 0 && (
        <div style={{ marginTop: '8px', marginBottom: '4px' }}>
          <div style={{ width: '100%', height: '7px', backgroundColor: '#e2e8f0', borderRadius: '4px', overflow: 'hidden' }}>
            <div style={{ width: `${rate}%`, height: '100%', backgroundColor: isAchieved ? '#10b981' : '#170e5e', borderRadius: '4px', transition: 'width 0.3s ease' }} />
          </div>
        </div>
      )}

      {isTargetMetricsExpanded && (
        <div style={{ marginTop: '10px', paddingTop: '8px', borderTop: '1px solid #f1f5f9' }}>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: '8px', textAlign: 'center' }}>
            <div style={boxStyle}>
              <span style={{ fontSize: '10px', color: '#64748b', display: 'block' }}>{__t('delivery_reps.van_live_target_booster_widget.s5', "المتبقي للهدف")}</span>
              <span style={{ fontSize: '12px', fontWeight: 800, color: isAchieved ? '#15803d' : '#0f172a' }}>
                {isAchieved ? __t('delivery_reps.van_live_target_booster_widget.s6', "محقق بالكامل") : `${fmt(metrics.remainingTarget)} ج.م`}
              </span>
            </div>
            <div style={boxStyle}>
              <span style={{ fontSize: '10px', color: '#64748b', display: 'block' }}>
                {__t('delivery_reps.van_live_target_booster_widget.s7', "المطلوب يومياً (")}{metrics.remainingWorkingDays} {__t('delivery_reps.van_live_target_booster_widget.s8', "يوم عمل)")}
              </span>
              <span style={{ fontSize: '12px', fontWeight: 800, color: '#170e5e' }}>
                {metrics.remainingWorkingDays > 0 ? `${fmt(metrics.requiredDailyTarget)} ج.م` : __t('delivery_reps.van_live_target_booster_widget.s9', "0 ج.م")}
              </span>
            </div>
            <div style={{ ...boxStyle, backgroundColor: '#f0fdf4', border: '1px solid #bbf7d0' }}>
              <span style={{ fontSize: '10px', color: '#166534', display: 'block' }}>{__t('delivery_reps.van_live_target_booster_widget.s10', "العمولة المستحقة الحية")}</span>
              <span style={{ fontSize: '12.5px', fontWeight: 900, color: '#15803d' }}>
                {earnedCommission > 0 ? `${fmt(earnedCommission)} ج.م` : '—'}
              </span>
            </div>
          </div>

          {(((metrics.collectionTarget ?? 0) > 0) || ((metrics.visitsTarget ?? 0) > 0)) && (
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: '8px', marginTop: '8px' }}>
              {(metrics.collectionTarget ?? 0) > 0 && miniTarget(
                'التحصيل', metrics.actualCollectionsMTD ?? 0, metrics.collectionTarget ?? 0,
                metrics.collectionAchievementRate ?? 0, Boolean(metrics.isCollectionAchieved), '#0284c7', getGlobalCurrencySymbol(),
              )}
              {(metrics.visitsTarget ?? 0) > 0 && miniTarget(
                'الزيارات', metrics.actualVisitsMTD ?? 0, metrics.visitsTarget ?? 0,
                metrics.visitsAchievementRate ?? 0, Boolean(metrics.isVisitsAchieved), '#7c3aed', 'زيارة',
              )}
            </div>
          )}

          {(Number(metrics.todaySales || 0) > 0 || Number(metrics.todayCollections || 0) > 0) && (
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', backgroundColor: '#f8fafc', borderRadius: '6px', padding: '4px 8px', marginTop: '6px', fontSize: '10.5px', color: '#475569' }}>
              <span>
                {__t('delivery_reps.van_live_target_booster_widget.s11', "مبيعات رحلة اليوم:")} <strong>{fmt(Number(metrics.todaySales || 0))} {__t('delivery_reps.van_live_target_booster_widget.s12', "ج.م")}</strong>
              </span>
              <span>
                {__t('delivery_reps.van_live_target_booster_widget.s13', "تحصيلات رحلة اليوم:")} <strong>{fmt(Number(metrics.todayCollections || 0))} {__t('delivery_reps.van_live_target_booster_widget.s14', "ج.م")}</strong>
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
