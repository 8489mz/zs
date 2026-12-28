import { useMemo, useState } from 'react';
import type { SupervisorCustomerRouteItem } from '../../api/van-sales.api';
import { SearchIcon } from '@/shared/components/icons/AppIcons';
import { VanPaginationBar } from '../VanPaginationBar';
import {
  DebtCustomersTable,
  DebtRepsTable,
  type DebtRepRow,
} from './routes-kpi-debt-tables';

const PAGE_SIZE = 15;

/**
 * Supervisor-only debt split, both ways (customer <-> rep), rendered as an
 * organized paginated table sorted by highest debt first.
 */
export function RoutesKpiDebtByRep({
  customerRoutes,
  isLoading,
}: {
  customerRoutes: SupervisorCustomerRouteItem[];
  isLoading: boolean;
}) {
  const [mode, setMode] = useState<'customers' | 'reps'>('customers');
  const [expandedCustomerId, setExpandedCustomerId] = useState<number | null>(null);
  const [expandedRepId, setExpandedRepId] = useState<number | null>(null);
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);

  const indebtedCustomers = useMemo(
    () =>
      customerRoutes
        .map((c) => ({
          ...c,
          repBalances: (c.repBalances || []).filter((rb) => Number(rb.balance || 0) !== 0),
        }))
        .filter((c) => c.repBalances.length > 0 || Number(c.balance || 0) !== 0)
        .filter(
          (c) =>
            !search.trim() ||
            c.customerName.includes(search.trim()) ||
            (c.customerCode || '').includes(search.trim()) ||
            c.repBalances.some((rb) => rb.repName.includes(search.trim())),
        )
        .sort((a, b) => Number(b.balance || 0) - Number(a.balance || 0)),
    [customerRoutes, search],
  );

  const reps = useMemo<DebtRepRow[]>(() => {
    const byRep = new Map<number, DebtRepRow>();
    for (const c of customerRoutes) {
      for (const rb of c.repBalances || []) {
        if (Number(rb.balance || 0) === 0) continue;
        const entry = byRep.get(Number(rb.repId)) || {
          repId: Number(rb.repId),
          repName: rb.repName,
          totalDebt: 0,
          customers: [],
        };
        entry.totalDebt += Number(rb.balance || 0);
        entry.customers.push({
          customerId: c.customerId,
          customerName: c.customerName,
          customerCode: c.customerCode,
          balance: Number(rb.balance || 0),
          lastSaleAt: rb.lastSaleAt,
          lastCollectionAt: rb.lastCollectionAt,
        });
        byRep.set(Number(rb.repId), entry);
      }
    }
    return Array.from(byRep.values())
      .map((r) => ({ ...r, customers: r.customers.sort((a, b) => b.balance - a.balance) }))
      .filter(
        (r) =>
          !search.trim() ||
          r.repName.includes(search.trim()) ||
          r.customers.some((c) => c.customerName.includes(search.trim())),
      )
      .sort((a, b) => b.totalDebt - a.totalDebt);
  }, [customerRoutes, search]);

  const totalRows = mode === 'customers' ? indebtedCustomers.length : reps.length;
  const totalPages = Math.max(1, Math.ceil(totalRows / PAGE_SIZE));
  const safePage = Math.min(page, totalPages);
  const startIdx = (safePage - 1) * PAGE_SIZE;

  return (
    <div
      dir="rtl"
      style={{
        background: '#ffffff',
        border: '1px solid #e2e8f0',
        borderRadius: '12px',
        padding: '14px 16px',
        display: 'flex',
        flexDirection: 'column',
        gap: '12px',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <strong style={{ fontSize: '14px', color: '#0f172a' }}>مديونية العملاء مقسمة على المناديب</strong>
          <span
            style={{
              fontSize: '11px',
              fontWeight: 600,
              color: '#475569',
              background: '#f1f5f9',
              padding: '2px 8px',
              borderRadius: '999px',
            }}
          >
            الأعلى مديونية أولاً ({totalRows})
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
          <div style={{ display: 'inline-flex', gap: '4px', background: '#f1f5f9', padding: '3px', borderRadius: '8px' }}>
            {(
              [
                ['customers', 'حسب العميل'],
                ['reps', 'حسب المندوب'],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => {
                  setMode(key);
                  setPage(1);
                }}
                style={{
                  height: '28px',
                  padding: '0 12px',
                  borderRadius: '6px',
                  border: mode === key ? '1px solid #170e5e' : '1px solid transparent',
                  background: mode === key ? '#170e5e' : 'transparent',
                  color: mode === key ? '#ffffff' : '#475569',
                  fontSize: '12px',
                  fontWeight: 600,
                  cursor: 'pointer',
                  whiteSpace: 'nowrap',
                  transition: 'none',
                }}
              >
                {label}
              </button>
            ))}
          </div>

          <div style={{ position: 'relative', width: '230px', maxWidth: '100%' }}>
            <SearchIcon
              size={14}
              style={{
                position: 'absolute',
                right: '10px',
                top: '50%',
                transform: 'translateY(-50%)',
                color: '#94a3b8',
                pointerEvents: 'none',
              }}
            />
            <input
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setPage(1);
              }}
              placeholder="ابحث باسم العميل أو المندوب"
              style={{
                width: '100%',
                height: '34px',
                padding: '0 30px 0 10px',
                borderRadius: '8px',
                border: '1px solid #cbd5e1',
                fontSize: '12.5px',
                boxSizing: 'border-box',
              }}
            />
          </div>
        </div>
      </div>

      {isLoading ? (
        <div style={{ padding: '36px', textAlign: 'center', color: '#64748b', fontWeight: 700 }}>
          جاري تحميل المديونيات...
        </div>
      ) : totalRows === 0 ? (
        <div style={{ padding: '36px', textAlign: 'center', color: '#64748b', fontSize: '13px' }}>
          {mode === 'customers' ? 'لا توجد مديونيات على العملاء' : 'لا توجد مديونيات على المناديب'}
        </div>
      ) : (
        <div style={{ overflowX: 'auto', border: '1px solid #e2e8f0', borderRadius: '10px' }}>
          {mode === 'customers' ? (
            <DebtCustomersTable
              rows={indebtedCustomers.slice(startIdx, startIdx + PAGE_SIZE)}
              expandedCustomerId={expandedCustomerId}
              onToggleExpand={(id) => setExpandedCustomerId((prev) => (prev === id ? null : id))}
            />
          ) : (
            <DebtRepsTable
              rows={reps.slice(startIdx, startIdx + PAGE_SIZE)}
              expandedRepId={expandedRepId}
              onToggleExpand={(id) => setExpandedRepId((prev) => (prev === id ? null : id))}
            />
          )}
        </div>
      )}

      <VanPaginationBar
        page={safePage}
        totalPages={totalPages}
        totalItems={totalRows}
        pageSize={PAGE_SIZE}
        itemLabel={mode === 'customers' ? 'عميل' : 'مندوب'}
        onPageChange={setPage}
      />
    </div>
  );
}
