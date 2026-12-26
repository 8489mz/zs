import type { ManagerActionInsight, ManagerActionVanSuspicionRow } from './manager-actions.helper';

/** A neutral notice: the sale is legitimate, management only reviews the difference. */
export function oldPriceSaleInsight(alert: ManagerActionVanSuspicionRow): ManagerActionInsight & { rank: number } {
  let details: Record<string, any> = {};
  try {
    details = JSON.parse(String(alert.details || '{}'));
  } catch {
    details = {};
  }
  const repName = String(details.repName || `مندوب #${details.repId || ''}`).trim();
  const difference = Number(details.totalDifference || 0);
  const belowCost = Array.isArray(details.belowCurrentCost) && details.belowCurrentCost.length > 0;
  const belowMinimum = Array.isArray(details.belowCurrentMinimum) && details.belowCurrentMinimum.length > 0;
  return {
    id: `van-old-price-${alert.id}`,
    domain: 'sales',
    severity: 'warning',
    title: 'بيع أوفلاين بسعر قديم قبل التحديث',
    message: `الفاتورة ${details.docNo || ''} للمندوب ${repName}: فرق ${difference} عن السعر الحالي${belowCost ? '، والصافي تحت التكلفة الحالية' : ''}${belowMinimum ? '، وتحت حد البيع الأدنى الحالي' : ''}`,
    actionLabel: 'فتح إدارة الفان',
    actionHref: '/van-sales/management',
    metrics: { auditLogId: String(alert.id), ...details },
    rank: 90,
  };
}
