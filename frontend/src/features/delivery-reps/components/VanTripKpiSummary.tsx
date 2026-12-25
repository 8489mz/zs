import { CurrencySymbol } from '@/shared/ui/currency-symbol';
export function VanTripKpiSummary({ trip, expensesTotal }: { trip: any; expensesTotal: number }) {
  const cards: Array<[string, number, string]> = [
    ['البضاعة المحملة', trip.loadedAmount, '#1e293b'],
    ['المبيعات الميدانية', trip.salesAmount, '#0f172a'],
    ['الكاش المحصل', trip.cashCollected, '#15803d'],
    ['إجمالي المرتجعات', trip.returnsAmount, '#b91c1c'],
    ['مصروفات الرحلة', expensesTotal, '#b91c1c'],
    ['عجز / زيادة الوردية', trip.variance, trip.variance < 0 ? '#dc2626' : '#16a34a'],
  ];
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(6, 1fr)', gap: '10px' }}>
      {cards.map(([label, value, color]) => (
        <div key={label} style={{ background: '#f8fafc', padding: '10px 12px', borderRadius: '8px', border: '1px solid #e2e8f0' }}>
          <span style={{ fontSize: '11px', color: '#64748b', display: 'block' }}>{label}</span>
          <strong style={{ fontSize: '14px', color }}>{Number(value || 0).toFixed(2)} <CurrencySymbol /></strong>
        </div>
      ))}
    </div>
  );
}
