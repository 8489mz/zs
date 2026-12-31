import { useTranslation } from 'react-i18next';
import type {
  VanReportCustodyRow,
  VanReportItemRow,
  VanReportTripRow,
  VanReportVisitRow,
} from '../../api/van-reports.api';
import {
  TRIP_STATUS_LABELS,
  VISIT_RESULT_LABELS,
  formatDayKey,
  labelOf,
  money,
  qty,
} from './reports-format';
import { SimpleTable, sub, td } from './tab-tables';

export function VisitsTable({ rows }: { rows: VanReportVisitRow[] }) {
  const { t, i18n } = useTranslation();
  const isEn = i18n.language === 'en';
  return (
    <SimpleTable
      empty={rows.length === 0}
      colWidths={['12%', '22%', '16%', '12%', '22%', '16%']}
      columns={[
        t('delivery_reps.van_reports.col_day', 'اليوم'),
        t('delivery_reps.van_reports.col_customer', 'العميل'),
        t('delivery_reps.van_reports.col_rep', 'المندوب'),
        t('delivery_reps.van_reports.col_result', 'النتيجة'),
        t('delivery_reps.van_reports.col_reason', 'السبب'),
        t('delivery_reps.van_reports.col_route', 'خط السير'),
      ]}
    >
      {rows.map((row, index) => (
        <tr key={`${row.repId}-${row.customerId}-${row.day}-${index}`}>
          <td style={td}>{formatDayKey(row.day, isEn)}</td>
          <td style={td}>{row.customerName}</td>
          <td style={td}>{row.repName}</td>
          <td style={td}>{labelOf(VISIT_RESULT_LABELS, row.result)}</td>
          <td style={td}>{row.reason || '—'}</td>
          <td style={td}>{row.route || '—'}</td>
        </tr>
      ))}
    </SimpleTable>
  );
}

export function TripsTable({ rows }: { rows: VanReportTripRow[] }) {
  const { t, i18n } = useTranslation();
  const isEn = i18n.language === 'en';
  return (
    <SimpleTable
      empty={rows.length === 0}
      colWidths={['10%', '13%', '11%', '10%', '9%', '13%', '11%', '12%', '11%']}
      columns={[
        t('delivery_reps.van_reports.col_trip', 'الرحلة'),
        t('delivery_reps.van_reports.col_rep', 'المندوب'),
        t('delivery_reps.van_reports.col_status', 'الحالة'),
        t('delivery_reps.van_reports.col_cash_collected', 'الكاش المحصّل'),
        t('delivery_reps.van_reports.expenses', 'المصروفات'),
        t('delivery_reps.van_reports.col_handover', 'الكاش المتوقع تسليمه'),
        t('delivery_reps.van_reports.col_shortage_overage', 'العجز / الزيادة'),
        t('delivery_reps.van_reports.vehicle', 'العربية'),
        t('delivery_reps.van_reports.warehouse', 'المخزن'),
      ]}
    >
      {rows.map((row) => (
        <tr key={row.id}>
          <td style={td}>
            <strong>#{row.id}</strong>
            <span style={sub}>{formatDayKey(row.businessDay, isEn)}</span>
          </td>
          <td style={td}>{row.repName}</td>
          <td style={td}>
            {labelOf(TRIP_STATUS_LABELS, row.status)}
            {row.settlementStatus && <span style={sub}>{labelOf(TRIP_STATUS_LABELS, row.settlementStatus)}</span>}
          </td>
          <td style={td}>{money(row.cashCollected)}</td>
          <td style={td}>{money(row.expenses)}</td>
          <td style={td}>
            <strong>{money(row.expectedCashToHandOver)}</strong>
            {row.expenseReimbursementDue > 0 && (
              <span style={{ ...sub, color: '#92400e', fontWeight: 700 }}>
                {t('delivery_reps.van_reports.reimbursement_due_short', 'مستحق للمندوب')}: {money(row.expenseReimbursementDue)}
              </span>
            )}
          </td>
          <td style={td}>
            <span style={{ color: '#b91c1c', fontWeight: 700 }}>{money(row.shortage)}</span>
            <span style={{ ...sub, color: '#15803d', fontWeight: 700 }}>
              {t('delivery_reps.van_reports.overage', 'الزيادة')}: {money(row.overage)}
            </span>
          </td>
          <td style={td}>{row.vehicleName || '—'}</td>
          <td style={td}>{row.warehouseName || '—'}</td>
        </tr>
      ))}
    </SimpleTable>
  );
}

export function CustodyTable({ rows }: { rows: VanReportCustodyRow[] }) {
  const { t } = useTranslation();
  return (
    <div style={{ marginTop: '16px' }}>
      <div style={{ fontSize: '13px', fontWeight: 800, color: '#0f172a', padding: '0 2px 8px' }}>
        {t('delivery_reps.van_reports.custody_title', 'عهدة البضاعة لكل عربية')}
      </div>
      <SimpleTable
        empty={rows.length === 0}
        colWidths={['15%', '7.5%', '7.5%', '7.5%', '7.5%', '8%', '7.5%', '7.5%', '8%', '8%', '8%', '8%']}
        columns={[
          t('delivery_reps.van_reports.vehicle', 'العربية'),
          t('delivery_reps.van_reports.custody_opening', 'افتتاحي'),
          t('delivery_reps.van_reports.custody_loaded', 'محمّل'),
          t('delivery_reps.van_reports.custody_sold', 'مباع'),
          t('delivery_reps.van_reports.custody_returned', 'مرتجع'),
          t('delivery_reps.van_reports.custody_swap_out', 'استبدال خارج'),
          t('delivery_reps.van_reports.custody_unloaded', 'مفرّغ'),
          t('delivery_reps.van_reports.custody_adjustment', 'تسويات'),
          t('delivery_reps.van_reports.custody_expected', 'المتوقع'),
          t('delivery_reps.van_reports.custody_actual', 'الفعلي'),
          t('delivery_reps.van_reports.custody_variance', 'الفرق'),
          t('delivery_reps.van_reports.custody_damaged', 'تالف لموقع الحجر'),
        ]}
      >
        {rows.map((row) => (
          <tr key={row.locationId}>
            <td style={td}>
              <strong>{row.vehicleName}</strong>
            </td>
            <td style={td}>{qty(row.openingQty)}</td>
            <td style={td}>{qty(row.loadedQty)}</td>
            <td style={td}>{qty(row.soldQty)}</td>
            <td style={td}>{qty(row.returnedQty)}</td>
            <td style={td}>{qty(row.swapOutQty)}</td>
            <td style={td}>{qty(row.unloadedQty)}</td>
            <td style={td}>{qty(row.adjustmentQty)}</td>
            <td style={td}>
              <strong>{qty(row.expectedQty)}</strong>
            </td>
            <td style={td}>{qty(row.actualQty)}</td>
            <td style={{ ...td, color: row.varianceQty === 0 ? '#15803d' : '#b91c1c', fontWeight: 700 }}>{qty(row.varianceQty)}</td>
            <td style={{ ...td, color: row.damagedToQuarantineQty > 0 ? '#b45309' : undefined, fontWeight: row.damagedToQuarantineQty > 0 ? 700 : undefined }}>
              {qty(row.damagedToQuarantineQty)}
            </td>
          </tr>
        ))}
      </SimpleTable>
    </div>
  );
}

export function ItemsTable({ rows }: { rows: VanReportItemRow[] }) {
  const { t } = useTranslation();
  return (
    <SimpleTable
      empty={rows.length === 0}
      colWidths={['26%', '14%', '12%', '12%', '12%', '12%', '12%']}
      columns={[
        t('delivery_reps.van_reports.col_item', 'الصنف'),
        t('delivery_reps.van_reports.col_rep_vehicle', 'المندوب / العربية'),
        t('delivery_reps.van_reports.custody_opening', 'افتتاحي'),
        t('delivery_reps.van_reports.custody_loaded', 'محمّل'),
        t('delivery_reps.van_reports.custody_sold', 'مباع'),
        t('delivery_reps.van_reports.custody_returned', 'مرتجع'),
        t('delivery_reps.van_reports.col_remaining', 'المتبقي'),
      ]}
    >
      {rows.map((row, index) => (
        <tr key={`${row.productId}-${row.vehicleName}-${index}`}>
          <td style={td}>
            <strong>{row.productName}</strong>
            <span style={sub}>{row.unitName}</span>
          </td>
          <td style={td}>
            {row.repName}
            {row.vehicleName && <span style={sub}>{row.vehicleName}</span>}
          </td>
          <td style={td}>{qty(row.openingQty)}</td>
          <td style={td}>{qty(row.loadedQty)}</td>
          <td style={td}>
            <strong>{qty(row.soldQty)}</strong>
          </td>
          <td style={td}>{qty(row.returnedQty)}</td>
          <td style={td}>
            <strong>{qty(row.remainingQty)}</strong>
          </td>
        </tr>
      ))}
    </SimpleTable>
  );
}
