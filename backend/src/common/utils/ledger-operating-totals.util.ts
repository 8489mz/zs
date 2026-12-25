import { type Kysely, sql } from '../../database/kysely';
import { Database } from '../../database/database.types';
import { applyReportScopeFilter, type ReportScopeFilterQuery } from './report-scope-filter.util';
import type { MoneyDigits } from './money-minor-units.engine';

/*
 * Operating expenses and other income that are posted in the general ledger
 * but have no row in the `expenses` table (payroll, damaged stock, count and
 * cash variances, depreciation, trip settlement ...). Profit reports read the
 * `expenses` table, so without this they overstate net profit.
 *
 * Allowlist only: expense/expense_reversal (already in `expenses`), sale and
 * sales_return (already revenue/COGS), closing entries and late import costs
 * must never be added here.
 */
const LEDGER_ONLY_SOURCE_TYPES = [
  'hr_payroll_accrual',
  'hr_end_of_service_settlement',
  'damaged_stock',
  'food_waste',
  'stock_count',
  'stock_count_chunk',
  'inventory_adjustment',
  'inventory_cost_revaluation',
  'negative_stock_cogs_variance',
  'manufacturing_work_order',
  'manufacturing_unbuild_order',
  'purchase',
  'purchase_reversal',
  'purchase_cancel',
  'purchase_return',
  'supplier_bill',
  'cashier_shift_variance',
  'cashier_shift_variance_adj',
  'cash_drawer_cash_in',
  'cash_drawer_cash_out',
  'cash_drawer_movement_reversal',
  'depreciation',
  'van_trip_settlement',
  'van_damaged_swap',
  'rep_shortage_waiver',
  'delivery_rep_settlement',
  'delivery_rep_prepaid_variance',
  'installment_interest_accrual',
  'forex_revaluation',
  'marketplace_settlement',
  'pdc_cheque_bounce',
  'pdc_cheque_payable_bounce',
  'pdc_cheque_collect',
  'pdc_cheque_clear',
  'pdc_cheque_restore',
  'manual',
  'manual_reversal',
];

// Same two-digit-compatible rounding as the reports helpers.
const toMoney = (value: number, digits: MoneyDigits) => Number(Number(value || 0).toFixed(digits));

export type LedgerOperatingTotals = {
  /** Net debit on expense accounts. */
  expenses: number;
  /** Net credit on 71xx accounts. */
  otherIncome: number;
  /** expenses - otherIncome: the amount to deduct from operating profit. */
  net: number;
};

/**
 * Import shipping/customs/transport fees have an `expenses` row AND are
 * capitalised into product cost, so counting the row would deduct them twice.
 * Same exclusion as the import profit report.
 */
export function excludeImportCapitalizedExpenses(alias = 'expenses') {
  const ref = (column: string) => sql.ref(`${alias}.${column}`);
  return sql<boolean>`not exists (
    select 1 from import_shipments ish
    where ish.tenant_id = ${ref('tenant_id')}
      and ${ref('id')} in (ish.shipping_expense_id, ish.customs_expense_id, ish.transport_expense_id)
  )`;
}

export async function fetchLedgerOperatingTotals(args: {
  db: Kysely<Database>;
  tenantId: string;
  fromDate: Date;
  toDate: Date;
  query: ReportScopeFilterQuery;
  digits?: MoneyDigits;
}): Promise<LedgerOperatingTotals> {
  const { db, tenantId, fromDate, toDate, query, digits = 2 } = args;
  const isExpense = sql<boolean>`(a.account_type in ('expense', 'contra_expense') or a.account_group = 'operating_expenses')`;
  const isOtherIncome = sql<boolean>`(a.account_type = 'revenue' and a.code like '71%')`;

  const rows = await applyReportScopeFilter(
    (db as any)
      .selectFrom('journal_entry_lines as l')
      .innerJoin('journal_entries as je', (join: any) =>
        join.onRef('je.id', '=', 'l.journal_entry_id').onRef('je.tenant_id', '=', 'l.tenant_id'),
      )
      .innerJoin('accounting_accounts as a', (join: any) =>
        join.onRef('a.id', '=', 'l.account_id').onRef('a.tenant_id', '=', 'l.tenant_id'),
      )
      .select([
        sql<number>`coalesce(sum(case when ${isExpense} then l.debit - l.credit else 0 end), 0)`.as('ledger_expenses'),
        sql<number>`coalesce(sum(case when ${isOtherIncome} then l.credit - l.debit else 0 end), 0)`.as(
          'ledger_income',
        ),
      ])
      .where('je.status', '=', 'posted')
      .where('je.source_type', 'in', LEDGER_ONLY_SOURCE_TYPES)
      .where(sql<boolean>`(${isExpense} or ${isOtherIncome})`)
      // Account 6900 from inventory adjustments is the final issue already
      // counted from stock movements (operating materials).
      .where(sql<boolean>`not (je.source_type = 'inventory_adjustment' and a.code = '6900')`)
      .where('je.entry_date', '>=', fromDate)
      .where('je.entry_date', '<=', toDate)
      .where(sql<boolean>`${sql.ref('je.tenant_id')} = ${tenantId}`)
      .where(sql<boolean>`${sql.ref('l.tenant_id')} = ${tenantId}`),
    query,
    'je',
  ).execute();

  const row = (rows as Array<{ ledger_expenses?: unknown; ledger_income?: unknown }>)[0];
  const expenses = toMoney(Number(row?.ledger_expenses || 0), digits);
  const otherIncome = toMoney(Number(row?.ledger_income || 0), digits);
  return { expenses, otherIncome, net: toMoney(expenses - otherIncome, digits) };
}
