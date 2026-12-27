import { CurrencySymbol } from '@/shared/ui/currency-symbol';
import type { VanDayCashKpi } from '../api/van-sales.api';

export function VanDayCashCards({ dayKpi, loading }: { dayKpi?: VanDayCashKpi; loading: boolean }) {
  const cards: [string, number | undefined][] = [
    ['إجمالي مبيعات نقطة البيع اليوم', dayKpi?.posSalesTotal],
    ['رصيد أول اليوم (وردية الكاشير)', dayKpi?.openingCash],
    ['إجمالي نقدية اليوم', dayKpi?.dayCashTotal],
  ];

  return (
    <>
      <div className="van-hub-kpi-grid-3">
        {cards.map(([label, value]) => (
          <div key={label} className="van-hub-kpi-card">
            <span className="van-hub-kpi-label" style={{ color: '#334155' }}>
              {label}
            </span>
            <span className="van-hub-kpi-value" style={{ color: '#0f172a' }}>
              {loading || value == null ? '—' : Number(value).toFixed(2)}{' '}
              <span className="van-hub-kpi-unit" style={{ color: '#475569' }}>
                <CurrencySymbol />
              </span>
            </span>
          </div>
        ))}
      </div>
      {dayKpi?.reps?.length ? (
        <div className="van-hub-closing-card">
          <strong className="van-hub-closing-title">ملخص إغلاق اليوم</strong>
          <table className="van-hub-closing-table">
            <thead>
              <tr>
                <th>المندوب</th>
                <th>المبيعات</th>
                <th>كاش</th>
                <th>آجل</th>
                <th>تحويل</th>
                <th>باقي العربية</th>
              </tr>
            </thead>
            <tbody>
              {dayKpi.reps.map((r) => (
                <tr key={r.repName}>
                  <td>{r.repName}</td>
                  <td>{r.sales.toFixed(2)}</td>
                  <td>{r.cash.toFixed(2)}</td>
                  <td>{r.credit.toFixed(2)}</td>
                  <td>{r.transfer.toFixed(2)}</td>
                  <td>{r.remainingVehicle.toFixed(2)}</td>
                </tr>
              ))}
              <tr className="van-hub-closing-total">
                <td>الإجمالي</td>
                {(['sales', 'cash', 'credit', 'transfer', 'remainingVehicle'] as const).map((k) => (
                  <td key={k}>{dayKpi.reps!.reduce((a, r) => a + r[k], 0).toFixed(2)}</td>
                ))}
              </tr>
            </tbody>
          </table>
        </div>
      ) : null}
    </>
  );
}
