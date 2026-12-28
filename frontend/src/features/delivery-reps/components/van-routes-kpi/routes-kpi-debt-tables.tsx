import { Fragment } from 'react';
import { CurrencySymbol } from '@/shared/ui/currency-symbol';
import { formatVanDateTime } from '../../utils/van-clock';
import type { CustomerRepBalanceItem, SupervisorCustomerRouteItem } from '../../api/van-sales.api';

export interface DebtCustomerRow extends SupervisorCustomerRouteItem {
  repBalances: CustomerRepBalanceItem[];
}

export interface DebtRepRow {
  repId: number;
  repName: string;
  totalDebt: number;
  customers: Array<{
    customerId: number;
    customerName: string;
    customerCode: string;
    balance: number;
    lastSaleAt?: string | null;
    lastCollectionAt?: string | null;
  }>;
}

const money = (v: number) =>
  Number(v || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function DebtCustomersTable({
  rows,
  expandedCustomerId,
  onToggleExpand,
}: {
  rows: DebtCustomerRow[];
  expandedCustomerId: number | null;
  onToggleExpand: (id: number) => void;
}) {
  return (
    <table style={{ width: '100%', minWidth: 640, borderCollapse: 'collapse', textAlign: 'right', fontSize: '12.5px' }}>
      <thead>
        <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', color: '#475569' }}>
          <th style={{ padding: '9px 12px', fontWeight: 700 }}>العميل</th>
          <th style={{ padding: '9px 12px', fontWeight: 700, width: '120px' }}>الكود</th>
          <th style={{ padding: '9px 12px', fontWeight: 700, textAlign: 'center', width: '130px' }}>عدد المناديب</th>
          <th style={{ padding: '9px 12px', fontWeight: 700, textAlign: 'center', width: '170px' }}>إجمالي المديونية</th>
          <th style={{ padding: '9px 12px', fontWeight: 700, textAlign: 'center', width: '120px' }}>تفاصيل</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((c) => {
          const expanded = expandedCustomerId === c.customerId;
          return (
            <Fragment key={c.customerId}>
              <tr
                style={{ borderBottom: '1px solid #f1f5f9', cursor: 'pointer', background: expanded ? '#f8fafc' : '#ffffff' }}
                onClick={() => onToggleExpand(c.customerId)}
              >
                <td style={{ padding: '9px 12px', fontWeight: 800, color: '#0f172a' }}>{c.customerName}</td>
                <td className="van-hub-num" style={{ padding: '9px 12px', fontFamily: 'monospace', color: '#475569' }}>
                  {c.customerCode || '—'}
                </td>
                <td className="van-hub-num" style={{ padding: '9px 12px', textAlign: 'center', color: '#334155', fontWeight: 700 }}>
                  {c.repBalances.length} مندوب
                </td>
                <td
                  className="van-hub-num"
                  style={{
                    padding: '9px 12px',
                    textAlign: 'center',
                    fontWeight: 800,
                    color: Number(c.balance || 0) > 0 ? '#b91c1c' : '#15803d',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {money(Number(c.balance || 0))} <CurrencySymbol />
                </td>
                <td style={{ padding: '9px 12px', textAlign: 'center' }}>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onToggleExpand(c.customerId);
                    }}
                    style={{
                      padding: '4px 10px',
                      borderRadius: '6px',
                      border: '1px solid #cbd5e1',
                      background: '#ffffff',
                      color: '#1e293b',
                      fontSize: '11.5px',
                      fontWeight: 700,
                      cursor: 'pointer',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {expanded ? 'إخفاء ▲' : 'تفاصيل ▼'}
                  </button>
                </td>
              </tr>
              {expanded && (
                <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0' }}>
                  <td colSpan={5} style={{ padding: '10px 16px' }}>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                      {c.repBalances.map((rb) => {
                        const pct = Math.min(
                          100,
                          Math.abs(Number(c.balance || 0)) > 0
                            ? (Math.abs(Number(rb.balance || 0)) / Math.abs(Number(c.balance || 0))) * 100
                            : 0,
                        );
                        return (
                          <div
                            key={`${c.customerId}-${rb.repId}`}
                            style={{
                              display: 'flex',
                              justifyContent: 'space-between',
                              alignItems: 'center',
                              gap: '12px',
                              padding: '8px 12px',
                              background: '#ffffff',
                              border: '1px solid #e2e8f0',
                              borderRadius: '8px',
                              flexWrap: 'wrap',
                            }}
                          >
                            <div>
                              <strong style={{ color: '#0f172a', fontSize: '12.5px' }}>{rb.repName}</strong>
                              <div style={{ fontSize: '11px', color: '#64748b', marginTop: '2px' }}>
                                آخر بيع: {rb.lastSaleAt ? formatVanDateTime(rb.lastSaleAt) : '—'} • آخر تحصيل:{' '}
                                {rb.lastCollectionAt ? formatVanDateTime(rb.lastCollectionAt) : '—'}
                              </div>
                            </div>
                            <div style={{ minWidth: '130px' }}>
                              <strong className="van-hub-num" style={{ color: '#be123c', display: 'block', textAlign: 'end', whiteSpace: 'nowrap' }}>
                                {money(Number(rb.balance || 0))} <CurrencySymbol />
                              </strong>
                              <div style={{ height: '5px', background: '#fee2e2', borderRadius: '3px', marginTop: '3px' }}>
                                <div style={{ height: '5px', borderRadius: '3px', background: '#be123c', width: `${pct}%` }} />
                              </div>
                            </div>
                          </div>
                        );
                      })}
                      {Number(c.unassignedBalance || 0) !== 0 && (
                        <div
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            padding: '7px 12px',
                            background: '#fffbeb',
                            border: '1px solid #fde68a',
                            borderRadius: '8px',
                            fontSize: '12px',
                            color: '#92400e',
                          }}
                        >
                          <span>غير موزعة على مندوب (رصيد افتتاحي/قديم)</span>
                          <strong className="van-hub-num">
                            {money(Number(c.unassignedBalance || 0))} <CurrencySymbol />
                          </strong>
                        </div>
                      )}
                    </div>
                  </td>
                </tr>
              )}
            </Fragment>
          );
        })}
      </tbody>
    </table>
  );
}

export function DebtRepsTable({
  rows,
  expandedRepId,
  onToggleExpand,
}: {
  rows: DebtRepRow[];
  expandedRepId: number | null;
  onToggleExpand: (id: number) => void;
}) {
  return (
    <table style={{ width: '100%', minWidth: 580, borderCollapse: 'collapse', textAlign: 'right', fontSize: '12.5px' }}>
      <thead>
        <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0', color: '#475569' }}>
          <th style={{ padding: '9px 12px', fontWeight: 700 }}>المندوب</th>
          <th style={{ padding: '9px 12px', fontWeight: 700, textAlign: 'center', width: '150px' }}>عدد العملاء</th>
          <th style={{ padding: '9px 12px', fontWeight: 700, textAlign: 'center', width: '180px' }}>إجمالي المديونية</th>
          <th style={{ padding: '9px 12px', fontWeight: 700, textAlign: 'center', width: '120px' }}>تفاصيل</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => {
          const expanded = expandedRepId === r.repId;
          return (
            <Fragment key={r.repId}>
              <tr
                style={{ borderBottom: '1px solid #f1f5f9', cursor: 'pointer', background: expanded ? '#f8fafc' : '#ffffff' }}
                onClick={() => onToggleExpand(r.repId)}
              >
                <td style={{ padding: '9px 12px', fontWeight: 800, color: '#0f172a' }}>{r.repName}</td>
                <td className="van-hub-num" style={{ padding: '9px 12px', textAlign: 'center', color: '#334155', fontWeight: 700 }}>
                  {r.customers.length} عميل مديون
                </td>
                <td className="van-hub-num" style={{ padding: '9px 12px', textAlign: 'center', fontWeight: 800, color: '#b91c1c', whiteSpace: 'nowrap' }}>
                  {money(r.totalDebt)} <CurrencySymbol />
                </td>
                <td style={{ padding: '9px 12px', textAlign: 'center' }}>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onToggleExpand(r.repId);
                    }}
                    style={{
                      padding: '4px 10px',
                      borderRadius: '6px',
                      border: '1px solid #cbd5e1',
                      background: '#ffffff',
                      color: '#1e293b',
                      fontSize: '11.5px',
                      fontWeight: 700,
                      cursor: 'pointer',
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {expanded ? 'إخفاء ▲' : 'تفاصيل ▼'}
                  </button>
                </td>
              </tr>
              {expanded && (
                <tr style={{ background: '#f8fafc', borderBottom: '1px solid #e2e8f0' }}>
                  <td colSpan={4} style={{ padding: '10px 16px' }}>
                    <table style={{ width: '100%', borderCollapse: 'collapse', background: '#ffffff', border: '1px solid #e2e8f0', borderRadius: '8px', fontSize: '12px' }}>
                      <thead>
                        <tr style={{ background: '#f1f5f9', color: '#475569' }}>
                          <th style={{ padding: '7px 10px', textAlign: 'right' }}>العميل</th>
                          <th style={{ padding: '7px 10px', textAlign: 'right' }}>الكود</th>
                          <th style={{ padding: '7px 10px', textAlign: 'right' }}>آخر بيع / تحصيل</th>
                          <th style={{ padding: '7px 10px', textAlign: 'center' }}>المديونية</th>
                        </tr>
                      </thead>
                      <tbody>
                        {r.customers.map((c) => (
                          <tr key={`${r.repId}-${c.customerId}`} style={{ borderTop: '1px solid #f1f5f9' }}>
                            <td style={{ padding: '7px 10px', fontWeight: 700, color: '#0f172a' }}>{c.customerName}</td>
                            <td style={{ padding: '7px 10px', fontFamily: 'monospace', color: '#64748b' }}>{c.customerCode || '—'}</td>
                            <td style={{ padding: '7px 10px', fontSize: '11px', color: '#64748b' }}>
                              آخر بيع: {c.lastSaleAt ? formatVanDateTime(c.lastSaleAt) : '—'} • آخر تحصيل:{' '}
                              {c.lastCollectionAt ? formatVanDateTime(c.lastCollectionAt) : '—'}
                            </td>
                            <td className="van-hub-num" style={{ padding: '7px 10px', textAlign: 'center', fontWeight: 800, color: '#be123c', whiteSpace: 'nowrap' }}>
                              {money(c.balance)} <CurrencySymbol />
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </td>
                </tr>
              )}
            </Fragment>
          );
        })}
      </tbody>
    </table>
  );
}
