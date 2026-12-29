import { useTranslation } from 'react-i18next';
import type { VanReportRepRow } from '../../api/van-reports.api';
import { money, ratePct } from './reports-format';

export interface RepsTableProps {
  reps: VanReportRepRow[];
  totals: VanReportRepRow;
  selectedRepId: number | undefined;
  onSelectRep: (repId: number | undefined) => void;
}

const th: React.CSSProperties = {
  fontSize: '11.5px',
  fontWeight: 700,
  color: '#475569',
  textAlign: 'start',
  padding: '9px 7px',
  borderBottom: '1px solid #e2e8f0',
  background: '#f8fafc',
  whiteSpace: 'normal',
  lineHeight: 1.35,
};

const td: React.CSSProperties = {
  fontSize: '12px',
  color: '#0f172a',
  padding: '9px 7px',
  borderBottom: '1px solid #f1f5f9',
  verticalAlign: 'top',
  whiteSpace: 'normal',
  wordBreak: 'break-word',
  overflowWrap: 'anywhere',
  lineHeight: 1.45,
};

const sub: React.CSSProperties = {
  display: 'block',
  fontSize: '11px',
  color: '#64748b',
  marginTop: '2px',
  lineHeight: 1.5,
  whiteSpace: 'normal',
  overflowWrap: 'anywhere',
};

function Num({ value }: { value: string }) {
  return (
    <bdi dir="ltr" style={{ unicodeBidi: 'isolate', display: 'inline-block' }}>
      {value}
    </bdi>
  );
}

function RepCells({ row, isTotal }: { row: VanReportRepRow; isTotal?: boolean }) {
  const { t } = useTranslation();
  return (
    <>
      <td style={td}>
        <strong>
          <Num value={money(row.netSalesInclTax)} />
        </strong>
        <span style={sub}>
          {t('delivery_reps.van_reports.before_tax', 'قبل الضريبة')} <Num value={money(row.netBeforeTax)} />
        </span>
        <span style={sub}>
          {t('delivery_reps.van_reports.tax', 'الضريبة')} <Num value={money(row.taxAmount)} /> • {row.invoiceCount}{' '}
          {t('delivery_reps.van_reports.invoice_unit', 'فاتورة')}
        </span>
        {row.unverifiedSplitAmount > 0 && (
          <span style={{ ...sub, color: '#92400e', fontWeight: 700 }}>
            {t('delivery_reps.van_reports.unverified_split', 'تقسيمة دفع غير مثبتة')}: <Num value={money(row.unverifiedSplitAmount)} />
          </span>
        )}
      </td>
      <td style={td}>
        {t('delivery_reps.van_reports.cash', 'نقدي')} <Num value={money(row.cashSales)} />
        <span style={sub}>
          {t('delivery_reps.van_reports.credit', 'آجل')} <Num value={money(row.creditSales)} />
        </span>
        <span style={sub}>
          {t('delivery_reps.van_reports.electronic', 'إلكتروني')} <Num value={money(row.electronicSales)} />
        </span>
      </td>
      <td style={td}>
        <Num value={money(row.approvedReturns)} /> <span style={{ color: '#64748b' }}>({ratePct(row.returnsPct)})</span>
        {row.pendingReturnsCount > 0 && (
          <span style={{ ...sub, color: '#92400e', fontWeight: 700 }}>
            {t('delivery_reps.van_reports.pending_count', 'قيد الاعتماد')}: {row.pendingReturnsCount}
          </span>
        )}
      </td>
      <td style={td}>
        <Num value={money(row.creditCollections)} />
        <span style={sub}>
          {t('delivery_reps.van_reports.cash', 'نقدي')} <Num value={money(row.creditCollectionsCash)} /> /{' '}
          {t('delivery_reps.van_reports.electronic', 'إلكتروني')} <Num value={money(row.creditCollectionsElectronic)} />
        </span>
        <span style={{ ...sub, color: row.netCreditMovement > 0 ? '#b91c1c' : '#15803d', fontWeight: 700 }}>
          {t('delivery_reps.van_reports.net_credit_movement', 'صافي حركة الآجل')}: <Num value={money(row.netCreditMovement)} />
        </span>
        {row.swapPriceDiff !== 0 && (
          <span style={sub}>
            {t('delivery_reps.van_reports.swap_price_diff', 'فرق سعر الاستبدال')}: <Num value={money(row.swapPriceDiff)} />
          </span>
        )}
      </td>
      <td style={td}>
        <strong>
          <Num value={money(row.expectedCashToHandOver)} />
        </strong>
        <span style={sub}>
          {t('delivery_reps.van_reports.expenses', 'المصروفات')} <Num value={money(row.expenses)} />
          {row.expenseReimbursementDue > 0 && (
            <>
              {' • '}
              {t('delivery_reps.van_reports.reimbursement_due_short', 'مستحق للمندوب')} <Num value={money(row.expenseReimbursementDue)} />
            </>
          )}
        </span>
        {!isTotal && !row.hasSettledTrip && (
          <span style={sub}>{t('delivery_reps.van_reports.no_settled_trip', 'لا رحلة مسوّاة في الفترة')}</span>
        )}
      </td>
      <td style={td}>
        <span style={{ color: '#b91c1c', fontWeight: 700 }}>
          <Num value={money(row.shortage)} />
        </span>
        <span style={{ ...sub, color: '#15803d', fontWeight: 700 }}>
          {t('delivery_reps.van_reports.overage', 'الزيادة')}: <Num value={money(row.overage)} />
        </span>
      </td>
      <td style={td}>
        <strong>{row.visits.total}</strong>
        <span style={sub}>
          {t('delivery_reps.van_reports.visit_sale', 'بيع')} {row.visits.sale} •{' '}
          {t('delivery_reps.van_reports.visit_collection', 'تحصيل فقط')} {row.visits.collectionOnly} •{' '}
          {t('delivery_reps.van_reports.visit_negative', 'سلبية')} {row.visits.negative}
        </span>
        <span style={sub}>
          {t('delivery_reps.van_reports.sale_rate', 'نسبة البيع')} {ratePct(row.visits.saleRate)} •{' '}
          {t('delivery_reps.van_reports.productive_rate', 'المنتجة')} {ratePct(row.visits.productiveRate)}
        </span>
      </td>
    </>
  );
}

export function RepsTable({ reps, totals, selectedRepId, onSelectRep }: RepsTableProps) {
  const { t } = useTranslation();
  const columns = [
    t('delivery_reps.van_reports.col_rep', 'المندوب'),
    t('delivery_reps.van_reports.card_net_sales', 'صافي البيع شامل الضريبة'),
    t('delivery_reps.van_reports.col_payment_mix', 'نقدي / آجل / إلكتروني'),
    t('delivery_reps.van_reports.col_returns', 'المرتجع المعتمد'),
    t('delivery_reps.van_reports.credit_collections', 'تحصيل الآجل'),
    t('delivery_reps.van_reports.col_handover', 'الكاش المتوقع تسليمه'),
    t('delivery_reps.van_reports.col_shortage_overage', 'العجز / الزيادة'),
    t('delivery_reps.van_reports.card_visits', 'أداء الزيارات'),
  ];

  return (
    <div style={{ background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '12px', overflowX: 'hidden', minWidth: 0 }}>
      <div style={{ padding: '12px 14px 4px', fontSize: '13.5px', fontWeight: 800, color: '#0f172a' }}>
        {t('delivery_reps.van_reports.reps_table_title', 'ملخص المناديب')}
        <span style={{ display: 'block', fontSize: '11.5px', fontWeight: 600, color: '#64748b', marginTop: '2px' }}>
          {t('delivery_reps.van_reports.reps_table_hint', 'اضغط على مندوب لفلترة التبويبات التفصيلية به، واضغط مرة أخرى للإلغاء')}
        </span>
      </div>
      <table style={{ width: '100%', borderCollapse: 'collapse', tableLayout: 'fixed' }}>
        <colgroup>
          <col style={{ width: '12%' }} />
          <col style={{ width: '14%' }} />
          <col style={{ width: '12%' }} />
          <col style={{ width: '10%' }} />
          <col style={{ width: '15%' }} />
          <col style={{ width: '12%' }} />
          <col style={{ width: '10%' }} />
          <col style={{ width: '15%' }} />
        </colgroup>
        <thead>
          <tr>
            {columns.map((column) => (
              <th key={column} style={th}>
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {reps.map((rep) => {
            const selected = selectedRepId === rep.repId;
            return (
              <tr
                key={rep.repId}
                onClick={() => onSelectRep(selected ? undefined : rep.repId)}
                style={{ cursor: 'pointer', background: selected ? '#eef2ff' : undefined }}
                title={t('delivery_reps.van_reports.filter_by_rep', 'فلترة التبويبات بهذا المندوب')}
              >
                <td style={td}>
                  <strong style={{ fontSize: '12.5px' }}>{rep.repName}</strong>
                  <span style={sub}>
                    {rep.tripCount} {t('delivery_reps.van_reports.trip_unit', 'رحلة')}
                  </span>
                  {rep.hasOpenTrip && (
                    <span
                      style={{
                        display: 'inline-block',
                        marginTop: '4px',
                        background: '#fef3c7',
                        color: '#92400e',
                        borderRadius: '8px',
                        padding: '1px 8px',
                        fontSize: '10.5px',
                        fontWeight: 700,
                      }}
                    >
                      {t('delivery_reps.van_reports.open_trip_badge', 'رحلة مفتوحة / قيد التسوية')}
                    </span>
                  )}
                </td>
                <RepCells row={rep} />
              </tr>
            );
          })}
          {reps.length === 0 && (
            <tr>
              <td style={{ ...td, textAlign: 'center', color: '#64748b', padding: '28px 10px' }} colSpan={8}>
                {t('delivery_reps.van_reports.no_data', 'لا توجد بيانات في الفترة المختارة')}
              </td>
            </tr>
          )}
        </tbody>
        <tfoot>
          <tr style={{ background: '#eef2ff', fontWeight: 700, borderTop: '2px solid #c7d2fe' }}>
            <td style={td}>
              <strong>{t('delivery_reps.van_reports.total_row', 'الإجمالي')}</strong>
              <span style={sub}>
                {totals.tripCount} {t('delivery_reps.van_reports.trip_unit', 'رحلة')}
              </span>
            </td>
            <RepCells row={totals} isTotal />
          </tr>
        </tfoot>
      </table>
    </div>
  );
}
