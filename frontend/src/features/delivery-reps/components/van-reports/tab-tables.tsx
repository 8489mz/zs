import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type {
  VanReportCollectionRow,
  VanReportReturnRow,
  VanReportSaleRow,
} from '../../api/van-reports.api';
import {
  PAYMENT_CHANNEL_LABELS,
  PAYMENT_TYPE_LABELS,
  REFUND_METHOD_LABELS,
  RETURN_REASON_LABELS,
  RETURN_STATUS_LABELS,
  formatDayTime,
  labelOf,
  money,
} from './reports-format';

const th: React.CSSProperties = {
  fontSize: '11.5px',
  fontWeight: 700,
  color: '#475569',
  textAlign: 'start',
  padding: '7px 6px',
  borderBottom: '1px solid #e2e8f0',
  background: '#f8fafc',
  whiteSpace: 'normal',
  lineHeight: 1.35,
};

export const td: React.CSSProperties = {
  fontSize: '12px',
  color: '#0f172a',
  padding: '7px 6px',
  borderBottom: '1px solid #f1f5f9',
  verticalAlign: 'top',
  wordBreak: 'break-word',
  overflowWrap: 'anywhere',
  lineHeight: 1.45,
};

export const sub: React.CSSProperties = { display: 'block', fontSize: '11px', color: '#64748b', marginTop: '2px' };

export function SimpleTable({
  columns,
  colWidths,
  children,
  empty,
}: {
  columns: string[];
  colWidths?: string[];
  minWidth?: string | number;
  children: ReactNode;
  empty: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div style={{ overflowX: 'hidden', minWidth: 0, width: '100%' }}>
      <table
        style={{
          width: '100%',
          borderCollapse: 'collapse',
          tableLayout: colWidths && colWidths.length === columns.length ? 'fixed' : 'auto',
        }}
      >
        {colWidths && colWidths.length === columns.length && (
          <colgroup>
            {colWidths.map((w, idx) => (
              <col key={idx} style={{ width: w }} />
            ))}
          </colgroup>
        )}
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
          {empty ? (
            <tr>
              <td style={{ ...td, textAlign: 'center', color: '#64748b', padding: '28px 10px' }} colSpan={columns.length}>
                {t('delivery_reps.van_reports.no_data', 'لا توجد بيانات في الفترة المختارة')}
              </td>
            </tr>
          ) : (
            children
          )}
        </tbody>
      </table>
    </div>
  );
}

export function SalesTable({ rows, timezone }: { rows: VanReportSaleRow[]; timezone: string }) {
  const { t, i18n } = useTranslation();
  const isEn = i18n.language === 'en';
  return (
    <SimpleTable
      empty={rows.length === 0}
      minWidth="740px"
      colWidths={['15%', '17%', '13%', '9%', '10%', '24%', '12%']}
      columns={[
        t('delivery_reps.van_reports.col_invoice', 'الفاتورة'),
        t('delivery_reps.van_reports.col_customer', 'العميل'),
        t('delivery_reps.van_reports.col_rep', 'المندوب'),
        t('delivery_reps.van_reports.col_payment_type', 'نوع الدفع'),
        t('delivery_reps.van_reports.col_total', 'الإجمالي'),
        t('delivery_reps.van_reports.col_legs', 'التقسيمة'),
        t('delivery_reps.van_reports.col_route', 'خط السير'),
      ]}
    >
      {rows.map((row) => (
        <tr key={row.id}>
          <td style={td}>
            <strong>{row.invoiceNumber || `#${row.id}`}</strong>
            <span style={sub}>{formatDayTime(row.createdAt, timezone, isEn)}</span>
          </td>
          <td style={td}>{row.customerName}</td>
          <td style={td}>{row.repName}</td>
          <td style={td}>{labelOf(PAYMENT_TYPE_LABELS, row.paymentType)}</td>
          <td style={td}>
            <strong>{money(row.total)}</strong>
          </td>
          <td style={td}>
            {t('delivery_reps.van_reports.cash', 'نقدي')} {money(row.cashLeg)} • {t('delivery_reps.van_reports.credit', 'آجل')}{' '}
            {money(row.creditLeg)} • {t('delivery_reps.van_reports.electronic', 'إلكتروني')} {money(row.electronicLeg)}
            {row.unverifiedSplit && (
              <span style={{ ...sub, color: '#92400e', fontWeight: 700 }}>
                {t('delivery_reps.van_reports.unverified_split', 'تقسيمة دفع غير مثبتة')}
              </span>
            )}
          </td>
          <td style={td}>{row.route || '—'}</td>
        </tr>
      ))}
    </SimpleTable>
  );
}

export function CollectionsTable({ rows, timezone }: { rows: VanReportCollectionRow[]; timezone: string }) {
  const { t, i18n } = useTranslation();
  const isEn = i18n.language === 'en';
  return (
    <SimpleTable
      empty={rows.length === 0}
      minWidth="620px"
      colWidths={['18%', '27%', '20%', '17%', '18%']}
      columns={[
        t('delivery_reps.van_reports.col_date', 'التاريخ'),
        t('delivery_reps.van_reports.col_customer', 'العميل'),
        t('delivery_reps.van_reports.col_rep', 'المندوب'),
        t('delivery_reps.van_reports.col_channel', 'قناة الدفع'),
        t('delivery_reps.van_reports.col_amount', 'المبلغ'),
      ]}
    >
      {rows.map((row) => (
        <tr key={row.id}>
          <td style={td}>{formatDayTime(row.createdAt, timezone, isEn)}</td>
          <td style={td}>{row.customerName}</td>
          <td style={td}>{row.repName}</td>
          <td style={td}>{labelOf(PAYMENT_CHANNEL_LABELS, row.paymentChannel)}</td>
          <td style={td}>
            <strong>{money(row.amount)}</strong>
          </td>
        </tr>
      ))}
    </SimpleTable>
  );
}

export interface ReturnsTableProps {
  rows: VanReportReturnRow[];
  timezone: string;
  canManageReturns: boolean;
  busyReturnId: number | null;
  onApprove: (row: VanReportReturnRow) => void;
  onReject: (row: VanReportReturnRow) => void;
}

export function ReturnsTable({ rows, timezone, canManageReturns, busyReturnId, onApprove, onReject }: ReturnsTableProps) {
  const { t, i18n } = useTranslation();
  const isEn = i18n.language === 'en';
  const actionBtn = (tone: string, bg: string): React.CSSProperties => ({
    height: '28px',
    padding: '0 10px',
    borderRadius: '7px',
    border: `1px solid ${tone}`,
    background: bg,
    color: tone,
    fontSize: '11.5px',
    fontWeight: 700,
    cursor: 'pointer',
    whiteSpace: 'nowrap',
  });
  return (
    <SimpleTable
      empty={rows.length === 0}
      minWidth="780px"
      colWidths={['14%', '15%', '12%', '11%', '12%', '14%', '10%', '12%']}
      columns={[
        t('delivery_reps.van_reports.col_date', 'التاريخ'),
        t('delivery_reps.van_reports.col_customer', 'العميل'),
        t('delivery_reps.van_reports.col_rep', 'المندوب'),
        t('delivery_reps.van_reports.col_status', 'الحالة'),
        t('delivery_reps.van_reports.col_refund_method', 'طريقة الرد'),
        t('delivery_reps.van_reports.col_reason', 'السبب'),
        t('delivery_reps.van_reports.col_amount', 'المبلغ'),
        t('delivery_reps.van_reports.col_actions', 'إجراءات'),
      ]}
    >
      {rows.map((row) => {
        const pending = row.status === 'pending_approval' || row.status === 'pending';
        return (
          <tr key={`${row.source ?? 'field'}-${row.id}`}>
            <td style={td}>
              {formatDayTime(row.createdAt, timezone, isEn)}
              {row.source === 'invoice' && (
                <span style={sub}>{t('delivery_reps.van_reports.invoice_return', 'مرتجع فاتورة')}</span>
              )}
              {row.approvedAt && (
                <span style={sub}>
                  {t('delivery_reps.van_reports.approved_at', 'اعتُمد')}: {formatDayTime(row.approvedAt, timezone, isEn)}
                </span>
              )}
            </td>
            <td style={td}>{row.customerName}</td>
            <td style={td}>{row.repName}</td>
            <td style={td}>{labelOf(RETURN_STATUS_LABELS, row.status)}</td>
            <td style={td}>{labelOf(REFUND_METHOD_LABELS, row.refundMethod)}</td>
            <td style={td}>{labelOf(RETURN_REASON_LABELS, row.reason)}</td>
            <td style={td}>
              <strong>{money(row.totalAmount)}</strong>
            </td>
            <td style={td}>
              {pending && canManageReturns ? (
                <span style={{ display: 'inline-flex', gap: '6px' }}>
                  <button type="button" style={actionBtn('#15803d', '#f0fdf4')} disabled={busyReturnId === row.id} onClick={() => onApprove(row)}>
                    {t('delivery_reps.van_reports.approve', 'اعتماد')}
                  </button>
                  <button type="button" style={actionBtn('#b91c1c', '#fef2f2')} disabled={busyReturnId === row.id} onClick={() => onReject(row)}>
                    {t('delivery_reps.van_reports.reject', 'رفض')}
                  </button>
                </span>
              ) : pending ? (
                <Link to="/inventory/van-sales?tab=returns" style={{ color: '#170e5e', fontWeight: 700, fontSize: '12px' }}>
                  {t('delivery_reps.van_reports.open_returns_screen', 'فتح شاشة المرتجعات')}
                </Link>
              ) : (
                '—'
              )}
            </td>
          </tr>
        );
      })}
    </SimpleTable>
  );
}

